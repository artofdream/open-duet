"""Stateless JSON-RPC 2.0 handler for POST /api/v1/mcp (BL-192)."""

import json
from typing import Any

from fastapi import Response
from fastapi.responses import JSONResponse

from app.core.logging import get_logger
from app.mcp_gateway import access, handlers, limits
from app.mcp_gateway.tools import TOOLS
from app.services import version_service

logger = get_logger(__name__)

SUPPORTED_PROTOCOLS = ("2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07")
LATEST_PROTOCOL = SUPPORTED_PROTOCOLS[0]


def _rpc_result(req_id: Any, result: dict) -> JSONResponse:
    return JSONResponse(status_code=200, content={"jsonrpc": "2.0", "id": req_id, "result": result})


def _rpc_error(req_id: Any, code: int, message: str, *, status: int = 200) -> JSONResponse:
    return JSONResponse(
        status_code=status,
        content={"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}},
    )


def _tool_error_result(req_id: Any, message: str) -> JSONResponse:
    return _rpc_result(
        req_id,
        {
            "content": [{"type": "text", "text": message}],
            "isError": True,
        },
    )


async def handle_mcp_request(raw_body: bytes, *, runtime, principal) -> Response:
    """Process one JSON-RPC 2.0 MCP HTTP POST body."""
    try:
        payload = json.loads(raw_body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return _rpc_error(None, -32700, "Parse error: invalid JSON body.")

    if not isinstance(payload, dict) or payload.get("jsonrpc") != "2.0":
        return _rpc_error(payload.get("id") if isinstance(payload, dict) else None, -32600, "Invalid JSON-RPC 2.0 request.")

    method = payload.get("method")
    if not isinstance(method, str) or not method:
        return _rpc_error(payload.get("id"), -32600, "Missing or invalid method.")

    req_id = payload.get("id")
    if method.startswith("notifications/") or req_id is None:
        # Notifications carry no id and expect HTTP 202 with an empty body.
        return Response(status_code=202)

    if method == "initialize":
        params = payload.get("params") or {}
        if not isinstance(params, dict):
            return _rpc_error(req_id, -32602, "Invalid params for initialize.")
        requested_version = params.get("protocolVersion")
        negotiated = requested_version if requested_version in SUPPORTED_PROTOCOLS else LATEST_PROTOCOL
        return _rpc_result(
            req_id,
            {
                "protocolVersion": negotiated,
                "capabilities": {"tools": {}},
                "serverInfo": {
                    "name": "Suparagent",
                    "version": version_service.get_current_version(),
                },
            },
        )

    if method == "ping":
        return _rpc_result(req_id, {})

    scopes = principal.scopes if principal else ()

    if method == "tools/list":
        allowed_tools = [tool for tool in TOOLS if access.scopes_allow_tool(scopes, tool["name"])]
        return _rpc_result(req_id, {"tools": allowed_tools})

    if method == "tools/call":
        params = payload.get("params")
        if not isinstance(params, dict) or not isinstance(params.get("name"), str):
            return _rpc_error(req_id, -32602, "Missing tool name in params.")
        tool_name = params["name"]
        tool_args = params.get("arguments", {})

        if not access.scopes_allow_tool(scopes, tool_name):
            return _rpc_error(req_id, -32002, access.scope_refusal(tool_name))

        rate_key = f"session:{principal.session_id}" if principal and principal.session_id else f"kind:{principal.kind if principal else 'anon'}"
        retry_after = limits.tracker.check_rate_limit(rate_key)
        if retry_after is not None:
            return _tool_error_result(
                req_id,
                f"Rate limit exceeded. Retry after {retry_after} seconds.",
            )

        if not await handlers._session_active(
            runtime,
            principal.session_id if principal else None,
            principal.person_id if principal else None,
        ):
            return _rpc_error(req_id, -32001, "Session expired or revoked.")

        try:
            structured = await handlers.dispatch(runtime, principal, tool_name, tool_args)
            serialized = limits.serialize_and_check_size(structured)
            return _rpc_result(
                req_id,
                {
                    "content": [{"type": "text", "text": serialized}],
                    "structuredContent": structured,
                    "isError": False,
                },
            )
        except limits.AuthRevokedError as exc:
            return _rpc_error(req_id, -32001, str(exc))
        except limits.McpToolError as exc:
            return _tool_error_result(req_id, str(exc))
        except Exception:  # noqa: BLE001
            logger.exception("MCP tool call failed unexpectedly", tool=tool_name)
            return _tool_error_result(req_id, "Internal error while running the tool.")

    return _rpc_error(req_id, -32601, f"Method '{method}' not found.")

"""Outward MCP JSON-RPC 2.0 router: POST /api/v1/mcp (BL-192)."""

from fastapi import APIRouter, Depends, Request

from app.auth.middleware import principal_of
from app.mcp_gateway import rpc
from app.routers.threads import get_runtime
from app.services.thread_runtime import ThreadRuntime

router = APIRouter(tags=["MCP Gateway"])


@router.post("/mcp")
async def mcp_endpoint(request: Request, rt: ThreadRuntime = Depends(get_runtime)):
    raw = await request.body()
    principal = principal_of(request.scope)
    return await rpc.handle_mcp_request(raw, runtime=rt, principal=principal)

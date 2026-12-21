"""OAuth 2.1 metadata discovery and authorization routes for external MCP clients (BL-192 phase 2)."""

import html
from urllib.parse import urlencode

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth import request_info
from app.auth.middleware import principal_of
from app.auth.routes import require_admin
from app.db.session import get_db
from app.mcp_gateway import oauth

well_known_router = APIRouter(tags=["MCP OAuth Discovery"])
router = APIRouter(prefix="/mcp/oauth", tags=["MCP OAuth"])

_CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Cache-Control": "no-store",
}


_PAGE_HEADERS = {
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "frame-ancestors 'none'",
}


def _origin_for(request: Request) -> str:
    return request_info.own_origin(request.scope) or str(request.base_url).rstrip("/")


@well_known_router.get("/.well-known/oauth-protected-resource")
@well_known_router.get("/.well-known/oauth-protected-resource/api/v1/mcp")
async def protected_resource_metadata(request: Request):
    origin = _origin_for(request)
    return JSONResponse(
        content={
            "resource": f"{origin}/api/v1/mcp",
            "authorization_servers": [origin],
            "bearer_methods_supported": ["header"],
            "scopes_supported": ["mcp", "mcp_write", "mcp_manage"],
        },
        headers=_CORS_HEADERS,
    )


@well_known_router.get("/.well-known/oauth-authorization-server")
async def authorization_server_metadata(request: Request):
    origin = _origin_for(request)
    return JSONResponse(
        content={
            "issuer": origin,
            "authorization_endpoint": f"{origin}/api/v1/mcp/oauth/authorize",
            "token_endpoint": f"{origin}/api/v1/mcp/oauth/token",
            "registration_endpoint": f"{origin}/api/v1/mcp/oauth/register",
            "response_types_supported": ["code"],
            "grant_types_supported": ["authorization_code"],
            "code_challenge_methods_supported": ["S256"],
            "token_endpoint_auth_methods_supported": ["none"],
            "scopes_supported": ["mcp", "mcp_write", "mcp_manage"],
        },
        headers=_CORS_HEADERS,
    )


@router.options("/register")
@router.options("/token")
async def oauth_preflight():
    return Response(status_code=204, headers=_CORS_HEADERS)


@router.post("/register")
async def oauth_register(request: Request):
    try:
        body = await request.json()
        registered = oauth.register_client(body)
    except ValueError as exc:
        return JSONResponse(status_code=400, content={"error": "invalid_client_metadata", "error_description": str(exc)}, headers=_CORS_HEADERS)
    except Exception:
        return JSONResponse(status_code=400, content={"error": "invalid_client_metadata", "error_description": "Invalid JSON body."}, headers=_CORS_HEADERS)
    return JSONResponse(status_code=201, content=registered, headers=_CORS_HEADERS)


@router.get("/authorize")
async def oauth_authorize_screen(
    client_id: str | None = Query(default=None),
    redirect_uri: str | None = Query(default=None),
    response_type: str | None = Query(default=None),
    code_challenge: str | None = Query(default=None),
    code_challenge_method: str | None = Query(default=None),
    state: str | None = Query(default=None),
    scope: str | None = Query(default="mcp"),
    _: object = Depends(require_admin),
):
    try:
        client = oauth.validate_authorize_params(
            client_id=client_id,
            redirect_uri=redirect_uri,
            response_type=response_type,
            code_challenge=code_challenge,
            code_challenge_method=code_challenge_method,
        )
    except ValueError as exc:
        # Never redirect an error to an unverified redirect_uri (prevents open redirects).
        safe_err = html.escape(str(exc))
        return HTMLResponse(
            status_code=400,
            content=f"<html><body><h1>Authorization Request Error</h1><p>{safe_err}</p></body></html>",
            headers=_PAGE_HEADERS,
        )

    cname = html.escape(client.get("n") or "External MCP client")
    body = (
        "<html><body>"
        f"<h1>Authorize {cname}</h1>"
        f"<p>After approval you will be sent to <code>{html.escape(redirect_uri or '')}</code>.</p>"
        "<form method='post'>"
        f"<input type='hidden' name='client_id' value='{html.escape(client_id or '')}' />"
        f"<input type='hidden' name='redirect_uri' value='{html.escape(redirect_uri or '')}' />"
        f"<input type='hidden' name='code_challenge' value='{html.escape(code_challenge or '')}' />"
        f"<input type='hidden' name='state' value='{html.escape(state or '')}' />"
        f"<label><input type='radio' name='scope' value='mcp' {'checked' if scope not in ('mcp_write', 'mcp_manage') else ''}/> Read only</label><br/>"
        f"<label><input type='radio' name='scope' value='mcp_write' {'checked' if scope == 'mcp_write' else ''}/> Send messages</label><br/>"
        f"<label><input type='radio' name='scope' value='mcp_manage' {'checked' if scope == 'mcp_manage' else ''}/> Manage agents and rooms</label><br/>"
        "<button type='submit'>Approve</button>"
        "</form></body></html>"
    )
    return HTMLResponse(status_code=200, content=body, headers=_PAGE_HEADERS)


@router.post("/authorize")
async def oauth_authorize_approve(
    request: Request,
    db: AsyncSession = Depends(get_db),
    _: object = Depends(require_admin),
):
    ctype = (request.headers.get("content-type") or "").lower()
    if "application/json" in ctype:
        data = await request.json()
    else:
        form = await request.form()
        data = dict(form)
    client_id = str(data.get("client_id") or "")
    redirect_uri = str(data.get("redirect_uri") or "")
    response_type = str(data.get("response_type") or "code")
    code_challenge = str(data.get("code_challenge") or "")
    code_challenge_method = str(data.get("code_challenge_method") or "S256")
    state = data.get("state")
    scope_choice = str(data.get("scope") or "mcp")
    try:
        client = oauth.validate_authorize_params(
            client_id=client_id,
            redirect_uri=redirect_uri,
            response_type=response_type,
            code_challenge=code_challenge,
            code_challenge_method=code_challenge_method,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail={"error": "invalid_request", "error_description": str(exc)}) from None

    principal = principal_of(request.scope)
    if principal is None or not principal.is_admin:
        raise HTTPException(status_code=403, detail={"error": "access_denied", "error_description": "Admin required."})

    code = await oauth.create_authorization_grant(
        db,
        client_id=client_id,
        redirect_uri=redirect_uri,
        code_challenge=code_challenge,
        scope_choice=scope_choice,
        label=client.get("n") or "OAuth MCP Client",
    )
    params = {"code": code}
    if state:
        params["state"] = str(state)
    sep = "&" if "?" in redirect_uri else "?"
    target = f"{redirect_uri}{sep}{urlencode(params)}"
    if "application/json" in ctype:
        return JSONResponse(status_code=200, content={"redirect_to": target, "code": code}, headers={"Cache-Control": "no-store"})
    return RedirectResponse(url=target, status_code=302, headers={"Cache-Control": "no-store"})


@router.post("/token")
async def oauth_token(request: Request, db: AsyncSession = Depends(get_db)):
    ctype = (request.headers.get("content-type") or "").lower()
    try:
        if "application/json" in ctype:
            data = await request.json()
        else:
            data = dict(await request.form())
        if not isinstance(data, dict):
            raise ValueError
    except Exception:
        return JSONResponse(status_code=400, content={"error": "invalid_request", "error_description": "Malformed request body."}, headers=_CORS_HEADERS)

    if data.get("grant_type") != "authorization_code":
        return JSONResponse(
            status_code=400,
            content={"error": "unsupported_grant_type", "error_description": "Only authorization_code is supported."},
            headers=_CORS_HEADERS,
        )
    try:
        token_resp = await oauth.exchange_code(
            db,
            code=str(data.get("code") or ""),
            client_id=str(data.get("client_id") or ""),
            redirect_uri=str(data.get("redirect_uri") or ""),
            code_verifier=str(data.get("code_verifier") or ""),
        )
    except HTTPException as exc:
        return JSONResponse(status_code=exc.status_code, content=exc.detail, headers=_CORS_HEADERS)
    return JSONResponse(status_code=200, content=token_resp, headers=_CORS_HEADERS)

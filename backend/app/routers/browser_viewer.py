"""Watch and take over the browser on this machine (computers/local_browser_viewer.py).

Same lease, heartbeat and single-use ticket flow as the desktop viewer (routers/computer_viewer.py), keyed by
agent: the browser holds under the agent's negative id and writes its hold to the `browser-<agent id>` folder.

Watching and driving are separate. `POST /browser/view` issues a single-use ticket for a watch-only stream: no
lease, no hold (the agent keeps working) and no input is relayed. While such a stream is open it marks the
browser as watched so the resource guard does not end it. `POST /browser/control` takes the lease as before.
"""
import base64
import json
import re
import secrets
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, Depends, Query, Request, Response, WebSocket, WebSocketDisconnect
from pydantic import BaseModel, Field, ValidationError

from app.auth.middleware import principal_of
from app.computers import local_browser_egress
from app.computers import local_browser_viewer as live
from app.computers import screen
from app.computers.local_browser import (
    LocalBrowserError,
    browser_profile_info,
    ensure_local_browser,
    open_sign_in_browser,
    reset_local_browser_profile,
    restart_local_browser,
    share_browser,
)
from app.computers.service import local_browser_enabled
from app.db.models.auth import AuthSession
from app.routers.computer_viewer import identity, viewers
from app.routers.computers import _agent_or_404, _error, get_runtime
from app.services import sign_in_request
from app.services.local_access_policy import LocalAccessDenied, get_local_access_policy, require_local_access
from app.services.thread_runtime import ThreadRuntime

router = APIRouter(tags=["Browser viewer"])


class BrowserControl(BaseModel):
    action: Literal["take", "release"]
    lease_id: str | None = Field(default=None, min_length=64, max_length=64)


class BrowserBeat(BaseModel):
    lease_id: str = Field(min_length=64, max_length=64)


class BrowserStartPayload(BaseModel):
    url: str | None = None
    profile_mode: Literal["persistent", "guest"] | None = None


class BrowserProfileAction(BaseModel):
    action: Literal["switch", "reset", "share", "unshare"]
    mode: Literal["persistent", "guest"] | None = None


class UploadedFileItem(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    data_base64: str


class BrowserUploadPayload(BaseModel):
    files: list[UploadedFileItem] = Field(min_length=1, max_length=20)


MAX_UPLOAD_FILE_BYTES = 25 * 1024 * 1024
MAX_UPLOAD_BODY_BYTES = 60 * 1024 * 1024  # base64 of a few files; nothing beyond this is ever buffered
_SAFE_GUID = re.compile(r"^[A-Za-z0-9_-]{4,128}$")
_SAFE_NAME = re.compile(r"[^A-Za-z0-9._-]+")


async def _close_control_viewers(manager, key: int) -> None:
    """End the streams that held control; watch-only streams keep running."""
    for ident, (cid, ws) in list(manager.active.items()):
        if cid == key and ident not in manager.view_only:
            try:
                await ws.close(code=4410)
            except Exception:  # noqa: BLE001
                pass


def _port(rt: ThreadRuntime, agent_id: int) -> int:
    if not local_browser_enabled():
        raise _error(409, "browser_off", "The browser is off on this machine.")
    port = live.debug_port(live.state_folder(rt.computers.state_dir(), agent_id))
    if port is None:
        raise _error(409, "browser_not_running", "The browser opens when the agent first uses it in a turn. Ask the agent to open a page, then try again.")
    return port


@router.post("/agents/{agent_id}/browser/start", dependencies=[Depends(require_local_access)])
async def browser_start(agent_id: int, payload: BrowserStartPayload | None = None, rt: ThreadRuntime = Depends(get_runtime)):
    if not local_browser_enabled():
        raise _error(409, "browser_off", "The browser is off on this machine.")
    await _agent_or_404(rt, agent_id)
    url = (payload.url if payload and payload.url else "about:blank").strip() or "about:blank"
    if url != "about:blank":
        refusal = local_browser_egress.check_url(url)
        if refusal:
            raise _error(400, "invalid_url", refusal)
    try:
        port = await rt.computers._call(
            ensure_local_browser,
            rt.computers.state_dir(),
            agent_id,
            url,
            payload.profile_mode if payload else None,
        )
    except Exception as exc:
        raise _error(500, "browser_start_failed", f"Failed to start browser: {exc}") from exc
    return {"status": "started", "port": port}


class BrowserSignInPayload(BaseModel):
    url: str = Field(max_length=sign_in_request.SITE_MAX)


@router.post("/agents/{agent_id}/browser/sign-in", dependencies=[Depends(require_local_access)])
async def browser_sign_in(agent_id: int, payload: BrowserSignInPayload, rt: ThreadRuntime = Depends(get_runtime)):
    """Open the agent's own browser profile for the person to sign in (the sign-in card's button)."""
    if not local_browser_enabled():
        raise _error(409, "browser_off", "The browser is off on this machine.")
    await _agent_or_404(rt, agent_id)
    try:
        address, _ = sign_in_request._address(payload.url)
        await rt.computers._call(open_sign_in_browser, rt.computers.state_dir(), agent_id, address)
    except sign_in_request.SignInError as exc:
        raise _error(422, exc.code, str(exc)) from exc
    except LocalBrowserError as exc:
        raise _error(409, "sign_in_unavailable", str(exc)) from exc
    return {"status": "started"}


@router.post("/agents/{agent_id}/browser/restart", dependencies=[Depends(require_local_access)])
async def browser_restart(agent_id: int, payload: BrowserStartPayload | None = None, rt: ThreadRuntime = Depends(get_runtime)):
    if not local_browser_enabled():
        raise _error(409, "browser_off", "The browser is off on this machine.")
    await _agent_or_404(rt, agent_id)
    try:
        port = await rt.computers._call(
            restart_local_browser,
            rt.computers.state_dir(),
            agent_id,
            payload.profile_mode if payload else None,
        )
    except Exception as exc:
        raise _error(500, "browser_start_failed", f"Failed to restart browser: {exc}") from exc
    return {"status": "restarted", "port": port}


@router.get("/agents/{agent_id}/browser/profile", dependencies=[Depends(require_local_access)])
async def get_browser_profile(agent_id: int, rt: ThreadRuntime = Depends(get_runtime)):
    await _agent_or_404(rt, agent_id)
    return await rt.computers._call(browser_profile_info, rt.computers.state_dir(), agent_id)


@router.post("/agents/{agent_id}/browser/profile", dependencies=[Depends(require_local_access)])
async def update_browser_profile(agent_id: int, payload: BrowserProfileAction, rt: ThreadRuntime = Depends(get_runtime)):
    if not local_browser_enabled():
        raise _error(409, "browser_off", "The browser is off on this machine.")
    await _agent_or_404(rt, agent_id)
    if payload.action in ("share", "unshare"):
        try:
            return await rt.computers._call(share_browser, rt.computers.state_dir(), agent_id, payload.action == "share")
        except LocalBrowserError as exc:
            raise _error(409, "browser_share_failed", str(exc)) from exc
    if payload.action == "reset":
        return await rt.computers._call(reset_local_browser_profile, rt.computers.state_dir(), agent_id)
    mode = payload.mode or "persistent"
    port = await rt.computers._call(ensure_local_browser, rt.computers.state_dir(), agent_id, "about:blank", mode)
    return {"mode": mode, "running": True, "port": port}


async def _read_capped_body(request: Request, limit: int) -> bytes:
    """The request body, refusing as soon as it is over `limit` rather than buffering all of it first."""
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > limit:
        raise _error(413, "upload_too_large", "That upload is too large.")
    chunks: list[bytes] = []
    size = 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > limit:
            raise _error(413, "upload_too_large", "That upload is too large.")
        chunks.append(chunk)
    return b"".join(chunks)


@router.post("/agents/{agent_id}/browser/upload", dependencies=[Depends(require_local_access)])
async def upload_browser_files(agent_id: int, request: Request, rt: ThreadRuntime = Depends(get_runtime)):
    if not local_browser_enabled():
        raise _error(409, "browser_off", "The browser is off on this machine.")
    await _agent_or_404(rt, agent_id)
    body = await _read_capped_body(request, MAX_UPLOAD_BODY_BYTES)
    try:
        payload = BrowserUploadPayload.model_validate(json.loads(body))
    except (ValueError, ValidationError) as exc:
        raise _error(422, "invalid_upload", "The upload was not valid.") from exc
    uploads = live.state_folder(rt.computers.state_dir(), agent_id) / "uploads"
    live.prune_folder(uploads, max_age=live.UPLOAD_TTL_SECONDS)
    folder = uploads / secrets.token_hex(8)
    folder.mkdir(parents=True, exist_ok=True)
    paths: list[str] = []
    for item in payload.files:
        safe_name = _SAFE_NAME.sub("_", Path(item.name).name) or "upload.bin"
        dest = folder / safe_name
        # Check the encoded size first: decoding is what allocates.
        if len(item.data_base64) > (MAX_UPLOAD_FILE_BYTES * 4) // 3 + 4:
            raise _error(400, "file_too_large", "Uploaded file exceeds 25 MB limit.")
        try:
            raw = base64.b64decode(item.data_base64, validate=True)
        except ValueError as exc:
            raise _error(400, "invalid_upload", "The upload was not valid.") from exc
        if len(raw) > MAX_UPLOAD_FILE_BYTES:
            raise _error(400, "file_too_large", "Uploaded file exceeds 25 MB limit.")
        dest.write_bytes(raw)
        paths.append(str(dest))
    return {"paths": paths}


@router.get("/agents/{agent_id}/browser/downloads/{guid}", dependencies=[Depends(require_local_access)])
async def download_browser_file(
    agent_id: int,
    guid: str,
    name: str = Query("download"),
    rt: ThreadRuntime = Depends(get_runtime),
):
    await _agent_or_404(rt, agent_id)
    if not _SAFE_GUID.fullmatch(guid):
        raise _error(400, "invalid_download", "Invalid download identifier.")
    downloads_dir = live.state_folder(rt.computers.state_dir(), agent_id) / "downloads"
    target = downloads_dir / guid
    if not target.is_file():
        raise _error(404, "download_not_found", "Downloaded file was not found.")
    safe_name = _SAFE_NAME.sub("_", Path(name).name) or "download"
    return Response(
        content=target.read_bytes(),
        media_type="application/octet-stream",
        headers={"Content-Disposition": f'attachment; filename="{safe_name}"'},
    )


@router.post("/agents/{agent_id}/browser/control", dependencies=[Depends(require_local_access)])
async def browser_control(agent_id: int, payload: BrowserControl, request: Request, rt: ThreadRuntime = Depends(get_runtime)):
    service, key = rt.computers, -agent_id
    await _agent_or_404(rt, agent_id)
    service.expire_control()
    if payload.action == "release":
        released = service.release_control(key, payload.lease_id)
        if released:
            await _close_control_viewers(viewers(service), key)
        return {**service.control.snapshot(key), "released": released}
    if not local_browser_enabled():
        raise _error(409, "browser_off", "The browser is off on this machine.")
    _port(rt, agent_id)
    snapshot, owned, acquired, token = service.control.take(key, payload.lease_id)
    result = {**snapshot, "owned": owned}
    if owned:
        await service._call(service.write_control, key)
        lease = token or payload.lease_id
        try:
            result.update(ticket=viewers(service).issue(key, lease, identity(request)), ticket_expires_in=30)
        except ValueError as exc:
            raise _error(429, "too_many_viewers", str(exc)) from None
        if acquired:
            result["lease_id"] = token
    return result


@router.post("/agents/{agent_id}/browser/view", dependencies=[Depends(require_local_access)])
async def browser_view(agent_id: int, request: Request, start: bool = False, rt: ThreadRuntime = Depends(get_runtime)):
    """A single-use ticket to watch the agent's browser without holding it."""
    service, key = rt.computers, -agent_id
    await _agent_or_404(rt, agent_id)
    if not local_browser_enabled():
        raise _error(409, "browser_off", "The browser is off on this machine.")
    if start:
        await rt.computers._call(ensure_local_browser, rt.computers.state_dir(), agent_id)
    _port(rt, agent_id)
    try:
        ticket = viewers(service).issue(key, "", identity(request), mode="view")
    except ValueError as exc:
        raise _error(429, "too_many_viewers", str(exc)) from None
    return {"ticket": ticket, "ticket_expires_in": 30, "view_only": True}


@router.post("/agents/{agent_id}/browser/control/heartbeat", dependencies=[Depends(require_local_access)])
async def browser_heartbeat(agent_id: int, payload: BrowserBeat, rt: ThreadRuntime = Depends(get_runtime)):
    service, key = rt.computers, -agent_id
    await _agent_or_404(rt, agent_id)
    service.expire_control()
    if not service.control.heartbeat(key, payload.lease_id):
        raise _error(409, "lease_lost", "This view no longer holds control.")
    await service._call(service.write_control, key)
    return Response(status_code=204)


@router.websocket("/agents/{agent_id}/browser/viewer")
async def browser_viewer(websocket: WebSocket, agent_id: int, rt: ThreadRuntime = Depends(get_runtime), policy=Depends(get_local_access_policy)):
    service, key = rt.computers, -agent_id
    manager = viewers(service)
    try:
        policy.authorize(websocket)
        ticket = manager.consume(websocket.query_params.get("ticket", ""), key, identity(websocket))
        if not ticket:
            await websocket.close(code=4403)
            return
        await _agent_or_404(rt, agent_id)
        service.expire_control()
        view_only = ticket.mode == "view"
        if not view_only and not service.control.owns(key, ticket.lease):
            await websocket.close(code=4409)
            return
        port = _port(rt, agent_id)
        ident = manager.reserve(key, websocket)
        if ident is None:
            await websocket.close(code=4429)
            return
    except (LocalAccessDenied, Exception):  # noqa: BLE001  (HTTP errors cannot be sent on a WebSocket)
        await websocket.close(code=1008)
        return
    if view_only:
        manager.view_only.add(ident)
    else:
        service.control.viewer_opened(key, ident)
    principal = principal_of(websocket.scope)
    folder = live.state_folder(service.state_dir(), agent_id)

    def give_up() -> None:
        if not view_only:
            service.release_control(key, ticket.lease)

    async def valid() -> bool:
        service.expire_control()
        if not view_only and not service.control.owns(key, ticket.lease):
            return False
        if principal and principal.session_id:
            async with rt.session() as db:
                session = await db.get(AuthSession, principal.session_id)
                if session is None or session.revoked_at or session.expires_at <= datetime.now(UTC):
                    give_up()
                    return False
        if live.debug_port(folder) != port:  # the browser ended, or restarted on another port
            give_up()
            return False
        if view_only:
            await service._call(screen.mark_watching, folder)  # keeps the resource guard from ending a watched browser
        return True

    try:
        await websocket.accept()
        if view_only:
            await service._call(screen.mark_watching, folder)
        await live.serve(websocket, port, valid, view_only=view_only, download_dir=folder / "downloads")
    except (WebSocketDisconnect, OSError):
        pass
    except Exception:  # noqa: BLE001  (a page that went away mid-stream ends the view, not the app)
        pass
    finally:
        manager.active.pop(ident, None)
        if view_only:
            manager.view_only.discard(ident)
            if not any(cid == key and i in manager.view_only for i, (cid, _) in manager.active.items()):
                await service._call(screen.mark_watching, folder, False)
        else:
            service.control.viewer_closed(key, ident)
        try:
            await websocket.close()
        except Exception:  # noqa: BLE001
            pass

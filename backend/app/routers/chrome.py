"""Chrome extension HTTP routes and WebSocket command channel (BL-184)."""

import asyncio
import contextlib
import json
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request, Response, WebSocket, WebSocketDisconnect
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth import live, people, request_info, store
from app.auth.middleware import principal_of
from app.auth.policy import Principal, allows
from app.chrome.contract import PING_INTERVAL_SECONDS, CommandResultPayload, PresencePayload
from app.chrome.hub import chrome_hub, person_key_for
from app.core.config import settings
from app.db.models.auth import AuthSession
from app.db.session import get_db
from app.routers.threads import get_runtime
from app.services.thread_runtime import ThreadRuntime

router = APIRouter(prefix="/chrome", tags=["Chrome Extension"])


def _principal_identity(principal: Principal | None, rt: ThreadRuntime) -> tuple[str, int]:
    if principal is None:
        return person_key_for(rt.owner_id, None), 0
    return person_key_for(rt.owner_id, principal.person_id), principal.session_id or 0


@router.post("/presence")
async def post_presence(
    payload: PresencePayload,
    request: Request,
    rt: ThreadRuntime = Depends(get_runtime),
):
    principal = principal_of(request.scope)
    if principal is not None and not allows(principal.scopes, "chrome"):
        raise HTTPException(status_code=403, detail={"error_code": "scope_denied", "message": "Requires chrome scope."})
    pkey, sid = _principal_identity(principal, rt)
    tabs = [t.model_dump() for t in payload.tabs]
    chrome_hub.set_presence(pkey, sid, sharing=payload.sharing, tabs=tabs)
    return {"ok": True, "sharing": payload.sharing, "tabs": len(tabs) if payload.sharing else 0}


@router.post("/result", status_code=204)
async def post_result(
    payload: CommandResultPayload,
    request: Request,
    rt: ThreadRuntime = Depends(get_runtime),
):
    principal = principal_of(request.scope)
    if principal is not None and not allows(principal.scopes, "chrome"):
        raise HTTPException(status_code=403, detail={"error_code": "scope_denied", "message": "Requires chrome scope."})
    pkey, sid = _principal_identity(principal, rt)
    chrome_hub.resolve(pkey, sid, payload)
    return Response(status_code=204)


async def _authenticate_ws(websocket: WebSocket, db: AsyncSession, rt: ThreadRuntime) -> tuple[str, int, int | None] | None:
    """Authenticate either from an already-validated HTTP upgrade principal or the first JSON auth message."""
    origin = request_info.header(websocket.scope, b"origin")
    if origin is not None and not request_info.origin_is_trusted(websocket.scope, origin):
        return None
    principal = principal_of(websocket.scope)
    if principal is not None:
        if not allows(principal.scopes, "chrome"):
            return None
        return person_key_for(rt.owner_id, principal.person_id), principal.session_id or 0, principal.person_id

    # Wait briefly for the first message carrying the bearer token (`{"type": "auth", "token": "ods_..."}`).
    try:
        raw = await asyncio.wait_for(websocket.receive_text(), timeout=10.0)
        msg = json.loads(raw)
    except (TimeoutError, json.JSONDecodeError, WebSocketDisconnect, RuntimeError):
        return None
    if not isinstance(msg, dict):
        return None
    token = msg.get("token") or msg.get("bearer")
    if not isinstance(token, str) or not token.strip():
        return None
    if token.lower().startswith("bearer "):
        token = token[7:].strip()

    session = await store.authenticate(db, token.strip(), kind="device")
    if session is None or not allows(session.scopes, "chrome"):
        return None
    if session.person_id is not None and await people.get_active_person(db, session.person_id) is None:
        return None
    return person_key_for(rt.owner_id, session.person_id), session.id, session.person_id


async def _session_still_valid(rt: ThreadRuntime, session_id: int, person_id: int | None) -> bool:
    if session_id <= 0:
        return True
    try:
        async with rt.session() as db:
            rec = await db.get(AuthSession, session_id)
            if rec is None or rec.revoked_at is not None or rec.expires_at <= store.utcnow():
                return False
            if person_id is not None:
                return await people.get_active_person(db, person_id) is not None
            return True
    except Exception:
        return True


@router.websocket("/commands")
async def chrome_commands_ws(
    websocket: WebSocket,
    rt: ThreadRuntime = Depends(get_runtime),
):
    await websocket.accept()
    async with rt.session() as db:
        auth_info = await _authenticate_ws(websocket, db, rt)
    if auth_info is None:
        with contextlib.suppress(Exception):
            await websocket.close(code=4401)
        return
    pkey, sid, person_id = auth_info
    chrome_hub.register_socket(pkey, sid, websocket)
    with contextlib.suppress(Exception):
        await websocket.send_json({"type": "ready", "contract": "chrome-v1"})

    async def ping_loop(stop_evt: asyncio.Event):
        while not stop_evt.is_set():
            await asyncio.sleep(min(PING_INTERVAL_SECONDS, live.RECHECK_SECONDS))
            if stop_evt.is_set() or not await _session_still_valid(rt, sid, person_id):
                stop_evt.set()
                break
            try:
                await websocket.send_json({"type": "ping"})
            except Exception:
                break

    with live.watch(sid) if sid > 0 else contextlib.nullcontext() as live_stop:
        stop_evt = live_stop or asyncio.Event()
        pinger = asyncio.create_task(ping_loop(stop_evt))
        try:
            while not stop_evt.is_set():
                recv_task = asyncio.create_task(websocket.receive_text())
                stop_task = asyncio.create_task(stop_evt.wait())
                done, pending = await asyncio.wait(
                    {recv_task, stop_task},
                    timeout=live.RECHECK_SECONDS,
                    return_when=asyncio.FIRST_COMPLETED,
                )
                for p in pending:
                    p.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await asyncio.gather(*pending, return_exceptions=True)

                if stop_evt.is_set():
                    break
                if recv_task not in done:
                    if not await _session_still_valid(rt, sid, person_id):
                        break
                    continue
                try:
                    raw_msg = recv_task.result()
                except (WebSocketDisconnect, Exception):
                    break
                try:
                    frame: Any = json.loads(raw_msg)
                except json.JSONDecodeError:
                    continue
                if not isinstance(frame, dict):
                    continue
                ftype = frame.get("type")
                if ftype == "presence":
                    with contextlib.suppress(Exception):
                        p = PresencePayload.model_validate(frame.get("payload", {}))
                        chrome_hub.set_presence(pkey, sid, sharing=p.sharing, tabs=[t.model_dump() for t in p.tabs])
                elif ftype == "result":
                    with contextlib.suppress(Exception):
                        res = CommandResultPayload.model_validate(frame.get("payload", {}))
                        chrome_hub.resolve(pkey, sid, res)
        finally:
            stop_evt.set()
            pinger.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await pinger
            chrome_hub.unregister_socket(sid, websocket)
            with contextlib.suppress(Exception):
                await websocket.close(code=4401 if (live_stop is not None and live_stop.is_set()) else 1000)

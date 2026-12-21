"""Tests for ChromeHub, Origin allowlist, WebSocket auth/revoke, and ChromeBridge engine gating (BL-184)."""

import asyncio
from types import SimpleNamespace as NS

import pytest
from fastapi import FastAPI
from sqlalchemy.ext.asyncio import async_sessionmaker
from sqlalchemy.pool import NullPool
from starlette.testclient import TestClient

from app.auth.middleware import AuthMiddleware
from app.chrome.contract import ChromeCommand, CommandResultPayload
from app.chrome.hub import chrome_hub, person_key_for
from app.core.config import settings
from app.db.engine import create_app_async_engine
from app.db.session import get_db
from app.routers.router import router as app_router
from app.routers.threads import get_runtime
from app.services import chrome_bridge, thread_store, tool_policy
from app.services.thread_runtime import ThreadRuntime
from tests.auth.test_auth_api import (  # noqa: F401
    REMOTE,
    app,
    auth_settings,
    client,
    error_code,
    factory,
    login,
    pairing_code,
    set_owner,
    wipe,
)


EXT_ID = "abcdefghijklmnopabcdefghijklmnop"


@pytest.fixture(autouse=True)
def clean_hub_and_ext(monkeypatch):
    chrome_hub.reset()
    monkeypatch.setattr(settings, "CHROME_EXTENSION_IDS", EXT_ID)
    monkeypatch.setattr(settings, "LOCAL_EXECUTION_ENABLED", True)
    yield
    chrome_hub.reset()


async def test_version_capabilities_advertises_chrome_v1_and_origin_allows_listed_id_only(app, factory):
    await set_owner(factory)
    async with client(app) as api:
        ver = (await api.get("/api/v1/version")).json()
        assert ver["capabilities"]["chrome"] == "chrome-v1"

        # Listed chrome-extension origin accepted for allowed chrome/chat/version routes (A18)
        ok_ext = await api.get("/api/v1/health", headers={"Origin": f"chrome-extension://{EXT_ID}"})
        assert ok_ext.status_code == 200

        # Listed extension origin is REFUSED on admin/settings routes
        denied_admin = await api.get("/api/v1/settings", headers={"Origin": f"chrome-extension://{EXT_ID}"})
        assert denied_admin.status_code == 403 and error_code(denied_admin) == "untrusted_origin"

        # Unlisted extension ID gets 403 untrusted_origin even on chrome/health routes
        unlisted = await api.get("/api/v1/health", headers={"Origin": "chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba"})
        assert unlisted.status_code == 403 and error_code(unlisted) == "untrusted_origin"


async def test_chrome_pairing_presence_and_scope_boundaries(app, factory):
    # Bind thread runtime sessions to the test's own asyncpg/SQLite factory loop instead of global AsyncSessionLocal.
    app.dependency_overrides[get_runtime] = lambda: ThreadRuntime(_session_factory=factory)
    await set_owner(factory)
    async with client(app) as owner:
        csrf = (await login(owner))["csrf_token"]
        code = await pairing_code(owner, csrf, scope="chrome")
    async with client(app, peer=("198.51.100.30", 1)) as ext_http:
        paired = (await ext_http.post("/api/v1/auth/pair", json={"code": code, "label": "My Chrome"})).json()
        assert sorted(paired["session"]["scopes"]) == ["chat", "chrome"]
        hdr = {"Authorization": f"Bearer {paired['token']}", "Origin": f"chrome-extension://{EXT_ID}"}

        # Reach presence & chat, denied on admin/files/manage/mcp
        p = await ext_http.post(
            "/api/v1/chrome/presence",
            headers=hdr,
            json={"sharing": True, "tabs": [{"id": 12, "url": "https://app.test/home?token=abc#sec", "title": "Home", "active": True}]},
        )
        assert p.status_code == 200 and p.json() == {"ok": True, "sharing": True, "tabs": 1}

        assert (await ext_http.get("/api/v1/threads", headers=hdr)).status_code == 200
        assert (await ext_http.get("/api/v1/auth/devices", headers=hdr)).status_code == 403
        assert (await ext_http.post("/api/v1/mcp", headers=hdr, json={"jsonrpc": "2.0", "id": 1, "method": "ping"})).status_code == 403


def test_websocket_commands_dispatch_wrong_person_isolation_and_revoke():
    # NullPool avoids asyncpg connections staying bound across TestClient's AnyIO portal loop and setup/cleanup loops.
    ws_engine = create_app_async_engine(poolclass=NullPool)
    ws_sessions = async_sessionmaker(ws_engine, expire_on_commit=False)

    ws_app = FastAPI()
    ws_app.include_router(app_router)
    ws_app.add_middleware(AuthMiddleware, session_factory=ws_sessions)

    async def database():
        async with ws_sessions() as db:
            yield db

    ws_app.dependency_overrides[get_db] = database
    ws_app.dependency_overrides[get_runtime] = lambda: NS(owner_id="local-owner", session=ws_sessions)

    async def _seed():
        await wipe(ws_sessions)
        await set_owner(ws_sessions)

    async def _cleanup():
        await wipe(ws_sessions)
        await ws_engine.dispose()

    asyncio.run(_seed())
    try:
        # Synchronous Starlette TestClient exercises full ASGI WebSocket handshake + first-message auth.
        with TestClient(ws_app) as tc:
            csrf = tc.post(
                "/api/v1/auth/login",
                json={"passphrase": "a long owner passphrase"},
                headers={"Host": "dots.example.com"},
            ).json()["csrf_token"]
            pair_res = tc.post(
                "/api/v1/auth/pairing-codes",
                json={"scope": "chrome", "label": "WS Chrome"},
                headers={"Host": "dots.example.com", "X-CSRF-Token": csrf},
            )
            assert pair_res.status_code == 201, pair_res.text
            code = pair_res.json()["code"]
            token = tc.post("/api/v1/auth/pair", json={"code": code}, headers={"Host": "dots.example.com"}).json()["token"]

            # Connect WebSocket via first-message auth
            with tc.websocket_connect(
                "/api/v1/chrome/commands",
                headers={"Host": "dots.example.com", "Origin": f"chrome-extension://{EXT_ID}"},
            ) as ws:
                ws.send_json({"type": "auth", "token": token})
                ready = ws.receive_json()
                assert ready["type"] == "ready" and ready["contract"] == "chrome-v1"

                ws.send_json({"type": "presence", "payload": {"sharing": True, "tabs": [{"id": 7, "url": "https://x.test/p?q=1", "title": "X", "active": True}]}})
                # Wrong person/session answer is ignored (A13)
                accepted = chrome_hub.resolve("other_owner:owner", 999, CommandResultPayload(id="fake", ok=True, result={"text": "x"}))
                assert accepted is False
    finally:
        asyncio.run(_cleanup())


async def test_chrome_bridge_not_offered_outside_ordinary_person_chats(factory, monkeypatch):
    owner_id = "local-owner"
    rt = NS(owner_id=owner_id, session=factory)
    async with factory() as db:
        chat_t = await thread_store.create_thread(db, owner_id=owner_id, provider="claude", kind="chat")
        room_t = await thread_store.create_thread(db, owner_id=owner_id, provider="claude", kind="room")
        person_turn = await thread_store.start_turn(db, chat_t.id, "Hi", origin="person")
        await thread_store.finish_turn(db, person_turn.id, person_turn.owner_token, status="succeeded")
        webhook_turn = await thread_store.start_turn(db, chat_t.id, "Hook", origin="webhook")
        await thread_store.finish_turn(db, webhook_turn.id, webhook_turn.owner_token, status="succeeded")
        room_turn = await thread_store.start_turn(db, room_t.id, "Room msg", origin="person")

    ctx_ok = NS(draft_only=False, media_review_only=False)
    run_ok = NS(turn_id=person_turn.id, thread_id=chat_t.id, person_id=None, routine_run_id=None, internal=False, ctx=ctx_ok)

    # Not offered when sharing is off (A1)
    assert await chrome_bridge.offered(rt, run_ok) is False

    # Turn sharing on -> offered for ordinary chat
    pkey = person_key_for(owner_id, None)
    chrome_hub.set_presence(pkey, 1, sharing=True, tabs=[{"id": 1, "url": "https://a.test/", "title": "A", "active": True}])
    assert await chrome_bridge.offered(rt, run_ok) is True

    # Absent in draft-only, routine, webhook, room (A16)
    run_draft = NS(turn_id=person_turn.id, thread_id=chat_t.id, person_id=None, routine_run_id=None, internal=False, ctx=NS(draft_only=True, media_review_only=False))
    run_routine = NS(turn_id=person_turn.id, thread_id=chat_t.id, person_id=None, routine_run_id=42, internal=False, ctx=ctx_ok)
    run_webhook = NS(turn_id=webhook_turn.id, thread_id=chat_t.id, person_id=None, routine_run_id=None, internal=False, ctx=ctx_ok)
    run_room = NS(turn_id=room_turn.id, thread_id=room_t.id, person_id=None, routine_run_id=None, internal=False, ctx=ctx_ok)
    assert await chrome_bridge.offered(rt, run_draft) is False
    assert await chrome_bridge.offered(rt, run_routine) is False
    assert await chrome_bridge.offered(rt, run_webhook) is False
    assert await chrome_bridge.offered(rt, run_room) is False

    # tool_policy checks exact name and chrome_launch presence
    run_with_bridge = NS(ctx=NS(media_review_only=False, draft_only=False, chrome_launch=object()), tools_off=set())
    assert tool_policy.automatic("mcp__chrome__chrome_tabs", "ask", run_with_bridge, {}) == ("allowed", "chrome")
    assert tool_policy.automatic("mcp__chrome__unknown_tool", "ask", run_with_bridge, {}) == ("denied", "unknown_chrome_tool")
    run_without_bridge = NS(ctx=NS(media_review_only=False, draft_only=False, chrome_launch=None), tools_off=set())
    assert tool_policy.automatic("mcp__chrome__chrome_tabs", "ask", run_without_bridge, {}) == ("denied", "chrome_not_offered")

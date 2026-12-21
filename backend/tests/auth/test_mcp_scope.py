"""Scope isolation, registry completeness, and OAuth/JSON-RPC tests for POST /api/v1/mcp (BL-192)."""

import base64
import hashlib
from urllib.parse import parse_qs, urlsplit

import pytest

from app.auth import store
from app.mcp_gateway import access, limits, oauth
from app.mcp_gateway.tools import TOOLS
from app.routers.mcp_oauth import well_known_router as mcp_oauth_well_known_router
from tests.auth.test_auth_api import (  # noqa: F401
    REMOTE,
    app as base_app,
    auth_settings,
    client,
    error_code,
    factory,
    login,
    pairing_code,
    set_owner,
)


@pytest.fixture
def app(base_app):
    base_app.include_router(mcp_oauth_well_known_router)
    return base_app


def test_every_registered_tool_has_an_explicit_access_classification():
    # Rule S12: an unclassified tool must fail CI immediately and never be callable.
    assert TOOLS
    for tool in TOOLS:
        level = access.required_level(tool["name"])
        assert level in ("read", "write", "manage"), f"Tool {tool['name']} missing from TOOL_ACCESS"
        assert not tool["name"].startswith("chrome_")


def test_unclassified_tool_and_chrome_tools_are_refused_to_everyone():
    for scopes in (("mcp",), ("mcp", "mcp_write"), ("admin", "mcp", "mcp_write")):
        assert not access.scopes_allow_tool(scopes, "unclassified_tool")
        assert not access.scopes_allow_tool(scopes, "chrome_tabs")
        assert not access.scopes_allow_tool(scopes, "chrome_click")


def test_mcp_scopes_never_widen_to_chat_and_unknown_scope_grants_nothing():
    assert store.parse_scopes(store.scopes_for("mcp")) == ("mcp",)
    assert store.parse_scopes(store.scopes_for("mcp_write")) == ("mcp", "mcp_write")
    assert store.parse_scopes(store.scopes_for("mcp_manage")) == ("mcp", "mcp_write", "mcp_manage")
    assert store.parse_scopes(store.scopes_for("chrome")) == ("chrome", "chat")
    assert store.parse_scopes(store.scopes_for("nonexistent_scope")) == ()


async def test_mcp_token_reaches_mcp_only_and_is_denied_on_all_other_routes(app, factory):
    await set_owner(factory)
    async with client(app) as owner:
        csrf = (await login(owner))["csrf_token"]
        code_read = await pairing_code(owner, csrf, scope="mcp")
        code_chat = await pairing_code(owner, csrf, scope="chat")
    async with client(app, peer=("198.51.100.10", 1)) as mcp_client:
        tok_mcp = (await mcp_client.post("/api/v1/auth/pair", json={"code": code_read})).json()["token"]
        tok_chat = (await mcp_client.post("/api/v1/auth/pair", json={"code": code_chat})).json()["token"]
        hdr_mcp = {"Authorization": f"Bearer {tok_mcp}"}
        hdr_chat = {"Authorization": f"Bearer {tok_chat}"}

        # S1: mcp token denied on chat, manage, files, and admin routes (including approval answers and PATCH /people/me).
        for method, path in (
            ("GET", "/api/v1/threads"),
            ("POST", "/api/v1/threads"),
            ("POST", "/api/v1/threads/1/approvals/abc"),
            ("PATCH", "/api/v1/people/me"),
            ("GET", "/api/v1/agents"),
            ("GET", "/api/v1/threads/1/files"),
            ("GET", "/api/v1/auth/devices"),
            ("POST", "/api/v1/chrome/presence"),
        ):
            r = await mcp_client.request(method, path, headers=hdr_mcp, json={})
            assert r.status_code == 403 and error_code(r) == "scope_denied", (method, path)

        # chat token cannot reach /api/v1/mcp
        denied = await mcp_client.post("/api/v1/mcp", headers=hdr_chat, json={"jsonrpc": "2.0", "id": 1, "method": "ping"})
        assert denied.status_code == 403 and error_code(denied) == "scope_denied"

        # GET /api/v1/mcp is refused cleanly (403/405).
        get_mcp = await mcp_client.get("/api/v1/mcp", headers=hdr_mcp)
        assert get_mcp.status_code in (403, 405)

        # Unauthenticated /mcp returns 401 with WWW-Authenticate resource_metadata header.
        unauth = await mcp_client.post("/api/v1/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "ping"})
        assert unauth.status_code == 401
        assert "oauth-protected-resource/api/v1/mcp" in unauth.headers.get("www-authenticate", "")


@pytest.mark.parametrize("version", ["2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"])
async def test_jsonrpc_protocol_versions_notifications_and_errors(app, factory, version):
    await set_owner(factory)
    async with client(app) as owner:
        csrf = (await login(owner))["csrf_token"]
        code = await pairing_code(owner, csrf, scope="mcp")
    async with client(app, peer=("198.51.100.11", 1)) as mcp_client:
        tok = (await mcp_client.post("/api/v1/auth/pair", json={"code": code})).json()["token"]
        hdr = {"Authorization": f"Bearer {tok}"}

        init = await mcp_client.post(
            "/api/v1/mcp",
            headers=hdr,
            json={"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": version}},
        )
        assert init.status_code == 200
        body = init.json()
        assert body["result"]["protocolVersion"] == version
        assert body["result"]["capabilities"] == {"tools": {}}

        notif = await mcp_client.post(
            "/api/v1/mcp",
            headers=hdr,
            json={"jsonrpc": "2.0", "method": "notifications/initialized"},
        )
        assert notif.status_code == 202

        bad_json = await mcp_client.post("/api/v1/mcp", headers={**hdr, "Content-Type": "application/json"}, content=b"{bad")
        assert bad_json.status_code == 200 and bad_json.json()["error"]["code"] == -32700

        unknown = await mcp_client.post("/api/v1/mcp", headers=hdr, json={"jsonrpc": "2.0", "id": 2, "method": "no/such"})
        assert unknown.status_code == 200 and unknown.json()["error"]["code"] == -32601


async def test_oauth_discovery_dynamic_registration_pkce_and_replay_protection(app, factory):
    oauth.reset_used_codes()
    await set_owner(factory)
    async with client(app) as owner:
        # Discovery routes work unauthenticated
        res_meta = await owner.get("/.well-known/oauth-protected-resource/api/v1/mcp")
        assert res_meta.status_code == 200 and res_meta.json()["resource"].endswith("/api/v1/mcp")
        auth_meta = await owner.get("/.well-known/oauth-authorization-server")
        assert auth_meta.status_code == 200 and "S256" in auth_meta.json()["code_challenge_methods_supported"]

        # Reject invalid redirect URIs (fragment / javascript)
        bad_reg = await owner.post("/api/v1/mcp/oauth/register", json={"redirect_uris": ["javascript:alert(1)"]})
        assert bad_reg.status_code == 400
        bad_frag = await owner.post("/api/v1/mcp/oauth/register", json={"redirect_uris": ["https://app.example/cb#frag"]})
        assert bad_frag.status_code == 400

        # Valid registration
        reg = await owner.post(
            "/api/v1/mcp/oauth/register",
            json={"client_name": "Claude Desktop", "redirect_uris": ["https://claude.ai/api/mcp/auth_callback"]},
        )
        assert reg.status_code == 201
        cid = reg.json()["client_id"]

        # Signed-in owner consent screen refuses unregistered redirect inline (no open redirect!)
        csrf = (await login(owner))["csrf_token"]
        bad_auth = await owner.get(
            "/api/v1/mcp/oauth/authorize",
            params={
                "client_id": cid,
                "redirect_uri": "https://evil.example/steal",
                "response_type": "code",
                "code_challenge": "a" * 43,
                "code_challenge_method": "S256",
            },
            follow_redirects=False,
        )
        assert bad_auth.status_code == 400 and "Location" not in bad_auth.headers

        # Approve consent with PKCE S256
        verifier = "verifier-" + ("x" * 40)
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest()).rstrip(b"=").decode("ascii")
        approved = await owner.post(
            "/api/v1/mcp/oauth/authorize",
            headers={"X-CSRF-Token": csrf, "Content-Type": "application/json"},
            json={
                "client_id": cid,
                "redirect_uri": "https://claude.ai/api/mcp/auth_callback",
                "response_type": "code",
                "code_challenge": challenge,
                "code_challenge_method": "S256",
                "scope": "mcp",
                "state": "xyz",
            },
        )
        assert approved.status_code == 200
        redirect_url = approved.json()["redirect_to"]
        code = parse_qs(urlsplit(redirect_url).query)["code"][0]

        # Wrong verifier fails
        wrong_ver = await owner.post(
            "/api/v1/mcp/oauth/token",
            data={
                "grant_type": "authorization_code",
                "code": code,
                "client_id": cid,
                "redirect_uri": "https://claude.ai/api/mcp/auth_callback",
                "code_verifier": "wrong-verifier-" + ("y" * 35),
            },
        )
        assert wrong_ver.status_code == 400

        # Valid exchange succeeds once
        ok_tok = await owner.post(
            "/api/v1/mcp/oauth/token",
            data={
                "grant_type": "authorization_code",
                "code": code,
                "client_id": cid,
                "redirect_uri": "https://claude.ai/api/mcp/auth_callback",
                "code_verifier": verifier,
            },
        )
        assert ok_tok.status_code == 200
        access_token = ok_tok.json()["access_token"]

        # Replaying the same code fails
        replay = await owner.post(
            "/api/v1/mcp/oauth/token",
            data={
                "grant_type": "authorization_code",
                "code": code,
                "client_id": cid,
                "redirect_uri": "https://claude.ai/api/mcp/auth_callback",
                "code_verifier": verifier,
            },
        )
        assert replay.status_code == 400

        # Token reaches /api/v1/mcp
        listed = await owner.post(
            "/api/v1/mcp",
            headers={"Authorization": f"Bearer {access_token}"},
            json={"jsonrpc": "2.0", "id": 10, "method": "tools/list"},
        )
        assert listed.status_code == 200
        names = [t["name"] for t in listed.json()["result"]["tools"]]
        assert "list_agents" in names and "send_message" not in names

        # Revoking the issued OAuth device returns 401
        devices = (await owner.get("/api/v1/auth/devices")).json()
        oauth_dev = next(d for d in devices if d["label"] == "Claude Desktop")
        assert (await owner.delete(f"/api/v1/auth/devices/{oauth_dev['id']}", headers={"X-CSRF-Token": csrf})).status_code == 204
        revoked_call = await owner.post(
            "/api/v1/mcp",
            headers={"Authorization": f"Bearer {access_token}"},
            json={"jsonrpc": "2.0", "id": 11, "method": "tools/list"},
        )
        assert revoked_call.status_code == 401

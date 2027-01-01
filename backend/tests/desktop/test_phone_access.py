"""Phone access: the desktop app's optional network listener. It runs for real here (on loopback), so
these tests try the doors the way another machine would."""

import socket

import httpx
import pytest
import pytest_asyncio
from fastapi.testclient import TestClient

from app.auth import store
from app.core.config import settings
from app.db.session import AsyncSessionLocal
from app.desktop import account, launch_auth, phone_access, profile, relay_access
from app.desktop.tailscale import TailscaleError
from app.main import app
from tests.desktop.test_launch_auth import HEADERS, KEY, ROUTES, TOKEN


class SignedIn:
    async def require_account(self):
        return {"email": "owner@example.com", "tenantId": "t"}


@pytest.fixture
def desktop(monkeypatch, tmp_path):
    monkeypatch.setattr(
        profile, "_current",
        profile.DesktopProfile(data_dir=tmp_path, origin="http://127.0.0.1:1", encryption_key=KEY),
    )
    monkeypatch.setattr(launch_auth, "_token", TOKEN.encode())
    monkeypatch.setattr(account, "get_manager", SignedIn)
    monkeypatch.setattr(settings, "LOCAL_EXECUTION_ENABLED", True)  # as the desktop profile does


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


@pytest_asyncio.fixture
async def listener(desktop, tmp_path):
    access = phone_access.PhoneAccess(app, tmp_path, port=free_port(), address=lambda: "127.0.0.1")
    await access.start()
    await access.update(enabled=True)
    yield access
    await access.stop()


async def paired(url: str, scope: str) -> dict[str, str]:
    async with AsyncSessionLocal() as db:
        code, _ = await store.create_pairing_code(db, label="Phone", scope=scope)
    async with httpx.AsyncClient(base_url=url) as client:
        response = await client.post("/api/v1/auth/pair", json={"code": code, "label": "Phone"})
    assert response.status_code == 200, response.text
    return {"Authorization": f"Bearer {response.json()['token']}"}


@pytest.mark.asyncio
async def test_off_until_turned_on_and_remembered(desktop, tmp_path):
    port = free_port()
    access = phone_access.PhoneAccess(app, tmp_path, port=port, address=lambda: "127.0.0.1")
    await access.start()
    assert access.state() == {"enabled": False, "keep_awake": False, "remote": False, "relay": False, "url": None, "error": None, "remote_url": None, "remote_error": None, "relay_url": None, "relay_error": None}
    await access.update(enabled=True)
    await access.stop()

    again = phone_access.PhoneAccess(app, tmp_path, port=port, address=lambda: "127.0.0.1")
    await again.start()
    assert again.state()["url"] == f"http://127.0.0.1:{port}"
    await again.update(enabled=False)
    assert again.state()["url"] is None
    async with httpx.AsyncClient() as client:
        with pytest.raises(httpx.ConnectError):
            await client.get(f"http://127.0.0.1:{port}/api/v1/auth/status")
    await again.stop()


@pytest.mark.asyncio
async def test_no_private_network_is_reported_not_served(desktop, tmp_path):
    access = phone_access.PhoneAccess(app, tmp_path, port=free_port(), address=lambda: None)
    await access.start()
    await access.update(enabled=True)
    assert (access.state()["url"], access.state()["error"]) == (None, "no_network")
    await access.stop()


@pytest.mark.asyncio
async def test_a_paired_phone_reaches_chat_and_only_what_its_scope_covers(listener):
    headers = await paired(listener.url, "chat")
    async with httpx.AsyncClient(base_url=listener.url, headers=headers) as client:
        assert (await client.get("/api/v1/auth/status")).json()["desktop"] is True
        session = (await client.get("/api/v1/auth/session")).json()
        assert session["kind"] == "device" and "admin" not in session["scopes"]
        assert (await client.get("/api/v1/threads")).status_code == 200
        assert (await client.post("/api/v1/agents", json={})).status_code == 403  # needs manage
        assert (await client.get("/api/v1/auth/devices")).status_code == 404  # admin: not served at all
        assert (await client.post("/api/v1/auth/pairing-codes", json={})).status_code == 404
        assert (await client.get("/api/v1/phone-access")).status_code == 404
        assert (await client.post("/api/v1/auth/logout")).status_code == 204
        assert (await client.get("/api/v1/threads")).status_code == 401


@pytest.mark.asyncio
async def test_without_a_device_token_only_pairing_answers(listener):
    async with httpx.AsyncClient(base_url=listener.url) as client:
        for headers in ({}, HEADERS, {"Authorization": "Bearer nonsense"}, {"Cookie": "od_session=x"}):
            for method, path in ROUTES:
                if phone_access.is_public(method, path):
                    continue
                response = await client.request(method, path, headers=headers)
                assert response.status_code in (401, 404), (method, path, headers, response.status_code)


@pytest.mark.asyncio
async def test_a_full_access_session_is_useless_over_the_network(listener):
    headers = await paired(listener.url, "admin")
    async with httpx.AsyncClient(base_url=listener.url, headers=headers) as client:
        assert (await client.get("/api/v1/threads")).status_code == 403


@pytest.mark.asyncio
async def test_another_name_or_another_page_is_refused(listener):
    headers = await paired(listener.url, "chat")
    async with httpx.AsyncClient(base_url=listener.url, headers=headers) as client:
        rebound = await client.get("/api/v1/threads", headers={"Host": "attacker.example"})
        assert rebound.status_code == 421
        foreign = await client.get("/api/v1/threads", headers={"Origin": "https://attacker.example"})
        assert foreign.status_code == 403


def test_only_the_app_window_can_switch_it(desktop, monkeypatch, tmp_path):
    access = phone_access.PhoneAccess(app, tmp_path, port=free_port(), address=lambda: None)
    monkeypatch.setattr(app.state, "phone_access", access, raising=False)
    client = TestClient(app)
    assert client.get("/api/v1/phone-access").status_code == 401
    on = client.put("/api/v1/phone-access", json={"enabled": True}, headers=HEADERS)
    assert (on.json()["enabled"], on.json()["error"]) == (True, "no_network")


class FakeTailscale:
    def __init__(self, error: str | None = None) -> None:
        self.error, self.calls = error, []

    async def name(self) -> str:
        if self.error:
            raise TailscaleError(self.error)
        return "mac.example.ts.net"

    async def serve(self, https_port: int, local_port: int) -> None:
        self.calls.append(("serve", https_port, local_port))

    async def unserve(self, https_port: int) -> None:
        self.calls.append(("off", https_port))


class FakeAwake:
    active = False

    def set(self, on: bool) -> None:
        self.active = on


def access_with(tmp_path, tailscale, awake=None):
    return phone_access.PhoneAccess(
        app, tmp_path, port=free_port(), remote_local_port=free_port(), address=lambda: "127.0.0.1",
        tailscale=tailscale, awake=awake or FakeAwake(),
    )


@pytest.mark.asyncio
async def test_the_tailnet_address_serves_a_paired_phone_and_is_taken_down_again(desktop, tmp_path):
    tailscale = FakeTailscale()
    access = access_with(tmp_path, tailscale)
    await access.start()
    await access.update(enabled=True, remote=True)
    assert access.remote_url == f"https://mac.example.ts.net:{access.port}"
    assert tailscale.calls == [("serve", access.port, access.remote_local_port)]
    headers = await paired(access.url, "chat")
    # What `tailscale serve` forwards: loopback, with the tailnet name as Host.
    local = f"http://127.0.0.1:{access.remote_local_port}"
    async with httpx.AsyncClient(base_url=local, headers={**headers, "Host": f"mac.example.ts.net:{access.port}"}) as client:
        assert (await client.get("/api/v1/threads")).status_code == 200
        assert (await client.get("/api/v1/threads", headers={"Host": "attacker.example"})).status_code == 421
        assert (await client.get("/api/v1/auth/devices")).status_code == 404
    await access.update(remote=False)
    assert access.remote_url is None and tailscale.calls[-1] == ("off", access.port)
    await access.stop()
    assert [call[0] for call in tailscale.calls] == ["serve", "off"]  # never turned off twice


@pytest.mark.asyncio
async def test_a_forward_left_by_a_crash_is_removed(desktop, tmp_path):
    (tmp_path / phone_access.SETTINGS_FILE).write_text('{"enabled": false, "served": true}')
    tailscale = FakeTailscale()
    access = access_with(tmp_path, tailscale)
    await access.start()
    await access.sync()
    await access.stop()
    assert tailscale.calls == [("off", access.port)]


@pytest.mark.asyncio
async def test_tailscale_trouble_is_reported_and_the_local_address_keeps_working(desktop, tmp_path):
    access = access_with(tmp_path, FakeTailscale("tailscale_missing"))
    await access.start()
    await access.update(enabled=True, remote=True)
    assert (access.remote_url, access.remote_error) == (None, "tailscale_missing")
    assert access.url is not None and access.error is None
    await access.stop()


@pytest.mark.asyncio
async def test_the_computer_is_kept_awake_only_while_phone_access_is_on(desktop, tmp_path):
    awake = FakeAwake()
    access = access_with(tmp_path, FakeTailscale(), awake)
    await access.start()
    await access.update(keep_awake=True)
    assert not awake.active
    await access.update(enabled=True)
    assert awake.active
    await access.update(enabled=False)
    assert not awake.active
    await access.update(enabled=True)
    await access.stop()
    assert not awake.active


@pytest.mark.parametrize("url,allowed", [
    ("https://suparagent.ai/api/v1/accounts/phone-relay", True),
    ("https://staging.suparagent.ai/api/v1/accounts/phone-relay", True),
    ("http://127.0.0.1:8000/api/v1/accounts/phone-relay", True),
    ("http://suparagent.ai/api/v1/accounts/phone-relay", False),
    ("https://suparagent.ai.attacker.example/x", False),
    ("https://user@suparagent.ai/x", False),
    ("https://suparagent.ai:8443/x", False),
])
def test_the_account_token_goes_only_to_the_hosted_service(url, allowed):
    assert relay_access.trusted(url) is allowed


@pytest.mark.asyncio
async def test_the_relay_gets_its_own_loopback_door_only_while_chosen(desktop, tmp_path):
    made = []

    class Connector:
        url, error = "https://suparagent.ai/p/x", None

        def __init__(self, device, local_url):
            made.append((device, local_url))
            self.closed = False

        async def close(self):
            self.closed = True

    access = phone_access.PhoneAccess(
        app, tmp_path, port=free_port(), address=lambda: None, awake=FakeAwake(), connector=Connector,
    )
    await access.start()
    await access.update(enabled=True, relay=True)
    device, local = made[0]
    assert local.startswith("http://127.0.0.1:") and access.state()["relay_url"] == Connector.url
    async with httpx.AsyncClient(base_url=local) as client:
        assert (await client.get("/api/v1/threads")).status_code == 401
        assert (await client.get("/api/v1/auth/devices")).status_code == 404
    await access.update(relay=False)
    assert access.state()["relay_url"] is None
    async with httpx.AsyncClient(base_url=local) as client:
        with pytest.raises(httpx.ConnectError):
            await client.get("/api/v1/auth/status")
    await access.stop()
    # The same name next time, so paired phones keep their address.
    again = phone_access.PhoneAccess(app, tmp_path, address=lambda: None, awake=FakeAwake(), connector=Connector)
    await again.start()
    assert again.device == device
    await again.stop()

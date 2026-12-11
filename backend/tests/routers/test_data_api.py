"""Tests for the agent workspace data router (DuckDB-backed)."""

from types import SimpleNamespace

from fastapi import FastAPI
import httpx
import pytest

from app.services import agent_store
from app.routers.data import get_runtime, router
from app.services.data_engine import data_engine
from app.services.local_access_policy import require_local_access

OWNER = "owner-data-api-test"


class _Session:
    def __init__(self, db):
        self.db = db

    async def __aenter__(self):
        return self.db

    async def __aexit__(self, *args):
        return False


@pytest.fixture
async def data_client(db_session, tmp_path, monkeypatch):
    """A client for the data router with a real agent and an isolated workspace folder."""
    ws_root = tmp_path / "workspace"
    ws_root.mkdir()
    legacy_root = tmp_path / "legacy"
    legacy_root.mkdir()
    monkeypatch.setattr("app.services.local_claude_runner.workspace_dir", lambda: ws_root)
    monkeypatch.setattr("app.services.data_paths.legacy_agent_dir", lambda agent_id: legacy_root / "agents" / str(int(agent_id)))
    agent = await agent_store.create_agent(db_session, owner_id=OWNER, name="Analyst")
    app = FastAPI()
    app.include_router(router, prefix="/api/v1")
    app.dependency_overrides[require_local_access] = lambda: None
    app.dependency_overrides[get_runtime] = lambda: SimpleNamespace(owner_id=OWNER, session=lambda: _Session(db_session))
    transport = httpx.ASGITransport(app=app)
    try:
        async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1") as client:
            yield client, agent
    finally:
        await data_engine.delete_agent(agent.id)


@pytest.mark.asyncio
async def test_agent_data_starts_empty_and_imports_real_csv(data_client):
    client, agent = data_client
    res = await client.get(f"/api/v1/agents/{agent.id}/data")
    assert res.status_code == 200
    data = res.json()
    assert data["agent_id"] == agent.id
    assert data["tables"] == []

    imp = await client.post(
        f"/api/v1/agents/{agent.id}/data/import",
        json={"table_name": "sales", "csv_content": "item,qty,price\napple,3,1.5\npear,5,2.0\n"},
    )
    assert imp.status_code == 200, imp.text
    imported = imp.json()
    assert imported["agent_id"] == agent.id
    assert [t["name"] for t in imported["tables"]] == ["sales"]
    assert imported["tables"][0]["rowCount"] == 2
    assert [c["name"] for c in imported["tables"][0]["columns"]] == ["item", "qty", "price"]

    listed = (await client.get(f"/api/v1/agents/{agent.id}/data")).json()
    assert [t["name"] for t in listed["tables"]] == ["sales"]

    # Another owner's agent id is not reachable.
    missing = await client.get(f"/api/v1/agents/{agent.id + 9999}/data")
    assert missing.status_code == 404


@pytest.mark.asyncio
async def test_run_agent_data_sql_and_export(data_client):
    client, agent = data_client
    base = f"/api/v1/agents/{agent.id}/data"
    await client.post(f"{base}/import", json={"table_name": "items", "csv_content": "name,value\nalpha,10\nbeta,20\n"})

    sql = "SELECT name, value FROM items ORDER BY value"
    res = await client.post(f"{base}/run", json={"sql": sql, "title": "Items"})
    assert res.status_code == 200, res.text
    body = res.json()
    card = body["card"]
    assert card["status"] == "ready" and card["title"] == "Items"
    assert card["sql"] == sql
    assert body["result"]["rowCount"] == 2
    assert [c["id"] for c in body["sheet"]["cards"]] == [card["id"]]

    # A saved card exports as a real CSV file.
    exp = await client.post(f"{base}/export?download=true", json={"cardId": card["id"], "format": "csv"})
    assert exp.status_code == 200, exp.text
    assert "text/csv" in exp.headers["content-type"]
    assert "name,value" in exp.text and "alpha,10" in exp.text and "beta,20" in exp.text

    # Bad SQL is a 422 (data_types.error_status) with the structured error code, and leaves no stuck card.
    bad = await client.post(f"{base}/run", json={"sql": "SELECT FROM WHERE"})
    assert bad.status_code == 422
    assert bad.json()["detail"]["error_code"] == "sql_error"

    # A table the agent does not have is refused with its name in the message (the same check that stops file reads).
    unknown = await client.post(f"{base}/run", json={"sql": "SELECT * FROM non_existent_table_xyz"})
    assert unknown.status_code == 409
    assert "non_existent_table_xyz" in unknown.json()["detail"]["message"]
    statuses = {c["status"] for c in (await client.get(base)).json()["sheet"]["cards"]}
    assert "running" not in statuses

    # A statement that reads a file is refused, not run.
    refused = await client.post(f"{base}/run", json={"sql": "SELECT * FROM read_csv('/etc/hosts')"})
    assert refused.status_code == 409
    assert refused.json()["detail"]["error_code"] == "write_refused"


@pytest.mark.asyncio
@pytest.mark.parametrize("flag", ["HOST_EXECUTION_DISABLED", "HOSTED_SANDBOX"])
async def test_data_workspace_is_refused_on_a_hosted_server(monkeypatch, flag):
    from app.core.config import settings

    monkeypatch.setattr(settings, flag, True)
    monkeypatch.setattr(settings, "HOSTED_DATA_VIA_BOAT", False)
    app = FastAPI()
    app.include_router(router, prefix="/api/v1")
    app.dependency_overrides[require_local_access] = lambda: None
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1") as client:
        res = await client.get("/api/v1/agents/1/data")
    assert res.status_code == 403
    assert res.json()["detail"]["error_code"] == "hosted_no_data"


# --- hosted: the Data workspace in the account's own sandbox ---------------------------------------------------


@pytest.fixture
async def hosted_client(db_session, tmp_path, monkeypatch):
    """HOST_EXECUTION_DISABLED with HOSTED_DATA_VIA_BOAT on, and a fake sandbox that plays the data helper."""
    from app.core.config import settings
    from app.services import data_remote
    from tests.services.data_remote_fakes import FakeBoxes, StubHelper, no_bootstrap, no_sleep, point_protocol_at

    ws_root = tmp_path / "workspace"
    ws_root.mkdir()
    monkeypatch.setattr("app.services.local_claude_runner.workspace_dir", lambda: ws_root)
    monkeypatch.setattr(settings, "HOST_EXECUTION_DISABLED", True)
    monkeypatch.setattr(settings, "HOSTED_DATA_VIA_BOAT", True)
    point_protocol_at(tmp_path / "box", monkeypatch)
    helper = StubHelper()
    boxes = FakeBoxes(helper)
    data_remote.set_client(data_remote.RemoteDataClient(boxes, user=lambda: "u_1", bootstrap=no_bootstrap, sleep=no_sleep, live_agents=_no_agents))
    agent = await agent_store.create_agent(db_session, owner_id=OWNER, name="Hosted analyst")
    app = FastAPI()
    app.include_router(router, prefix="/api/v1")
    app.dependency_overrides[require_local_access] = lambda: None
    app.dependency_overrides[get_runtime] = lambda: SimpleNamespace(owner_id=OWNER, session=lambda: _Session(db_session))
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1") as client:
            yield SimpleNamespace(client=client, agent=agent, boxes=boxes, helper=helper, ws_root=ws_root)
    finally:
        data_remote.set_client(None)


async def _no_agents():
    return []


async def test_hosted_via_boat_sends_every_endpoint_to_the_sandbox(hosted_client):
    h = hosted_client
    base = f"/api/v1/agents/{h.agent.id}/data"

    empty = (await h.client.get(base)).json()
    assert empty["agent_id"] == h.agent.id and empty["tables"] == []

    imp = await h.client.post(f"{base}/import", json={"table_name": "sales", "csv_content": "item,qty\napple,3\npear,5\n"})
    assert imp.status_code == 200, imp.text
    assert imp.json()["agent_id"] == h.agent.id and imp.json()["rowCount"] == 2

    up = await h.client.post(f"{base}/import", files={"file": ("orders.csv", b"id\n1\n2\n3\n", "text/csv")}, data={"name": "orders"})
    assert up.status_code == 200, up.text
    assert [t["name"] for t in up.json()["tables"]] == ["sales", "orders"]

    page = await h.client.post(f"{base}/page", json={"table": "sales", "limit": 1})
    assert page.status_code == 200 and page.json()["total"] == 2 and len(page.json()["rows"]) == 1
    assert (await h.client.post(f"{base}/page", json={})).status_code == 400  # exactly one of table or cardId

    run = await h.client.post(f"{base}/run", json={"sql": "SELECT * FROM sales", "title": "All sales"})
    assert run.status_code == 200 and run.json()["card"]["id"] == "c_1"
    patched = await h.client.patch(f"{base}/cards/c_1", json={"title": "Renamed", "pinned": True})
    assert patched.json()["card"]["title"] == "Renamed" and patched.json()["card"]["pinned"] is True
    assert (await h.client.post(f"{base}/cancel", json={"cardId": "c_1"})).status_code == 200

    assert (await h.client.get(f"{base}/tables/sales/stats")).json()["rowCount"] == 2
    hist = await h.client.get(f"{base}/tables/sales/histogram", params={"column": "qty", "bins": 5})
    assert hist.json()["column"] == "qty" and hist.json()["bins"] == 5

    exported = await h.client.post(f"{base}/export", json={"table": "sales", "format": "csv"})
    assert exported.status_code == 200 and exported.json()["filename"] == "out.csv" and "content" not in exported.json()
    download = await h.client.post(f"{base}/export", params={"download": "true"}, json={"table": "sales", "format": "csv"})
    assert download.content == b"a,b\n1,2\n" and "text/csv" in download.headers["content-type"]
    assert 'filename="out.csv"' in download.headers["content-disposition"]

    image = await h.client.get(f"{base}/cards/c_1/image", params={"format": "png"})
    assert image.status_code == 200 and image.headers["content-type"] == "image/png" and image.content.startswith(b"\x89PNG")

    assert (await h.client.delete(f"{base}/cards/c_1")).json()["ok"] is True
    assert (await h.client.delete(f"{base}/cards/c_9")).status_code == 404

    # Nothing about the agent's data was created on the control plane's disk.
    assert not any(h.ws_root.rglob("data.duckdb")) and not any(h.ws_root.rglob("sheet.json"))
    # Every request carried this agent's id, and the owner check still applies.
    assert {r.agent_id for r in h.boxes.requests if r.op != "retain_agents"} == {h.agent.id}
    assert (await h.client.get("/api/v1/agents/999999/data")).status_code == 404


async def test_hosted_via_boat_maps_helper_and_sandbox_errors(hosted_client):
    h = hosted_client
    base = f"/api/v1/agents/{h.agent.id}/data"

    bad = await h.client.post(f"{base}/run", json={"sql": "SELEKT boom"})
    assert bad.status_code == 422
    assert bad.json()["detail"]["error_code"] == "sql_error" and bad.json()["detail"]["error"]["line"] == 1

    missing = await h.client.post(f"{base}/page", json={"table": "nope"})
    assert missing.status_code == 404 and missing.json()["detail"]["error_code"] == "table_not_found"

    h.boxes.down = True
    from app.services import data_remote

    data_remote.get_client()._box.clear()
    down = await h.client.get(base)
    assert down.status_code == 503 and down.json()["detail"]["error_code"] == "engine_unavailable"

    too_big = await h.client.post(f"{base}/import", content=b"{}", headers={"content-type": "application/json", "content-length": str(10**9)})
    assert too_big.status_code == 413


async def test_hosted_without_the_flag_is_still_refused_and_local_is_unchanged(data_client, monkeypatch):
    from app.core.config import settings

    client, agent = data_client
    # Not hosted: the local engine answers, as before.
    assert (await client.get(f"/api/v1/agents/{agent.id}/data")).status_code == 200
    # Hosted without HOSTED_DATA_VIA_BOAT: refused on every route, nothing is sent anywhere.
    monkeypatch.setattr(settings, "HOST_EXECUTION_DISABLED", True)
    monkeypatch.setattr(settings, "HOSTED_DATA_VIA_BOAT", False)
    for method, url in (("GET", ""), ("POST", "/page"), ("DELETE", "/cards/c_1")):
        res = await client.request(method, f"/api/v1/agents/{agent.id}/data{url}", json={} if method == "POST" else None)
        assert res.status_code == 403 and res.json()["detail"]["error_code"] == "hosted_no_data", url
    # The flag alone does nothing when the server is not hosted.
    monkeypatch.setattr(settings, "HOST_EXECUTION_DISABLED", False)
    monkeypatch.setattr(settings, "HOSTED_DATA_VIA_BOAT", True)
    assert (await client.get(f"/api/v1/agents/{agent.id}/data")).status_code == 200

"""The control plane's client against the real helper code (app/sandbox_data/handler.py), over the mailbox protocol.

The fake box runs the real shell commands on a temp folder; the helper runs the real data engine on that folder.
Only Boat itself is missing, so this is the closest check available without a live sandbox.
"""

import pytest

handler = pytest.importorskip("app.sandbox_data.handler")

from app.services import data_remote, data_engine as engine_mod  # noqa: E402
from app.services.data_types import DataFailure  # noqa: E402
from tests.services.data_remote_fakes import FakeBoxes, no_bootstrap, no_sleep, point_protocol_at  # noqa: E402


async def _no_agents():
    return []


@pytest.fixture
async def helper_box(tmp_path, monkeypatch):
    point_protocol_at(tmp_path / "box", monkeypatch)
    home = tmp_path / "box" / "work"
    home.mkdir(parents=True)
    boxes = FakeBoxes(lambda request: handler.handle(request, home))
    client = data_remote.RemoteDataClient(boxes, user=lambda: "u_1", bootstrap=no_bootstrap, sleep=no_sleep, live_agents=_no_agents)
    try:
        yield client, boxes, home
    finally:
        await engine_mod.data_engine.delete_agent(41)


async def test_import_query_page_and_export_through_the_real_helper(helper_box):
    client, boxes, home = helper_box
    db = client.for_agent(41)

    assert (await db.sheet())["tables"] == []
    imported = await client.upload_text(41, "item,qty\napple,3\npear,5\n", filename="sales.csv", name="sales")
    assert [t["name"] for t in imported["tables"]] == ["sales"] and imported["tables"][0]["rowCount"] == 2

    # The database and the sheet live in the box's own folder, not anywhere the control plane writes.
    assert (home / "agents" / "41" / "data.duckdb").exists()

    run = await db.run_card({"cardId": None, "title": "Big", "sql": "SELECT item FROM sales WHERE qty > 3", "chart": None, "vegaLite": None, "live": None})
    card_id = run["card"]["id"]
    assert run["card"]["title"] == "Big" and (await db.sheet())["sheet"]["cards"][0]["id"] == card_id

    page = await db.page(table="sales", limit=10)
    assert [row[0] for row in page["rows"]] == ["apple", "pear"]
    card_page = await db.page(card_id=card_id)
    assert [row[0] for row in card_page["rows"]] == ["pear"]

    stats = await db.stats("sales")
    assert {c["name"] for c in stats["columns"]} == {"item", "qty"}

    exported = await db.export({"table": "sales", "format": "csv"})
    assert data_remote.decode_content(exported).decode().splitlines()[0] == "item,qty"

    renamed = await db.patch_card(card_id, {"title": "Renamed"})
    assert renamed["card"]["title"] == "Renamed"
    assert (await db.delete_card(card_id))["ok"] is True

    # The uploaded file and the mailbox are left clean.
    assert list((home.parent / "mailbox" / "uploads").glob("*")) == []
    assert list((home.parent / "mailbox" / "req").glob("*")) == []


async def test_helper_errors_arrive_as_the_same_datafailure(helper_box):
    client, *_ = helper_box
    db = client.for_agent(41)
    with pytest.raises(DataFailure) as bad:
        await db.run_card({"cardId": None, "title": None, "sql": "SELEKT 1", "chart": None, "vegaLite": None, "live": None})
    assert bad.value.code in ("sql_error", "write_refused", "invalid_input")
    with pytest.raises(DataFailure) as missing:
        await db.page(table="nope")
    assert missing.value.code == "table_not_found"

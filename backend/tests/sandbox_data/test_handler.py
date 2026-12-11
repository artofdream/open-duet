"""The handler runs one protocol request on the real data engine and tool code, under a tmp home."""

import asyncio
import base64

import pytest

from app.sandbox_data import handler
from app.services.data_remote_protocol import PROTOCOL_VERSION
from tests.sandbox_data.helpers import LONG_QUERY, ORDERS_CSV, request


@pytest.fixture(autouse=True)
async def clean_state():
    await handler.reset_async()
    yield
    await handler.reset_async()


@pytest.fixture
def csv_file(tmp_path):
    path = tmp_path / "orders.csv"
    path.write_text(ORDERS_CSV, encoding="utf-8")
    return path


async def run(home, op, agent_id=1, **args):
    return await handler.handle_async(request(op, agent_id, **args), home)


async def test_ping_reports_version_protocol_and_home(tmp_path):
    res = await run(tmp_path, "ping")
    assert res.ok and res.result["pong"] is True
    assert res.result["protocol"] == PROTOCOL_VERSION
    assert res.result["version"] == handler.VERSION
    assert res.result["home"] == str(tmp_path.resolve())


async def test_agent_tools_round_trip(tmp_path, csv_file):
    loaded = await run(tmp_path, "data_load", source=str(csv_file), name="orders")
    assert loaded.ok, loaded.error
    assert loaded.result["tables"][0]["name"] == "orders" and loaded.result["tables"][0]["rowCount"] == 4

    described = await run(tmp_path, "data_describe", target="orders")
    assert described.ok and described.result["rowCount"] == 4
    assert {c["name"] for c in described.result["columns"]} == {"region", "amount", "order_date"}

    queried = await run(tmp_path, "data_sql", sql="SELECT region, sum(amount) AS total FROM orders GROUP BY region ORDER BY region")
    assert queried.ok and queried.result["rowCount"] == 3
    assert queried.result["rows"][0][0] == "East"

    created = await run(tmp_path, "data_sql", sql="CREATE TABLE big AS SELECT * FROM orders WHERE amount > 100")
    assert created.ok and created.result["table"] == "big" and created.result["rowCount"] == 2

    shown = await run(tmp_path, "data_show", kind="table", title="Orders", sql="SELECT * FROM orders")
    assert shown.ok and shown.result["id"].startswith("c_") and shown.result["rowCount"] == 4

    exported = await run(tmp_path, "data_export", table="orders", format="csv")
    assert exported.ok and exported.result["bytes"] > 0
    assert (tmp_path / "agents" / "1" / "data.duckdb").exists()
    assert (tmp_path / "agents" / "1" / "sheet.json").exists()


async def test_agents_are_separate_databases(tmp_path, csv_file):
    await run(tmp_path, "data_load", agent_id=1, source=str(csv_file), name="orders")
    other = await run(tmp_path, "list_tables", agent_id=2)
    assert other.ok and other.result["tables"] == []
    assert (tmp_path / "agents" / "2" / "data.duckdb").exists()
    assert (tmp_path / "agents" / "1" / "data.duckdb").exists()


async def test_a_failed_tool_call_carries_the_models_text_and_a_code(tmp_path):
    handler.configure(tmp_path, allow_external=True)  # as the daemon runs: a missing table is a SQL error, not a refusal
    res = await run(tmp_path, "data_sql", sql="SELECT * FROM no_such_table")
    assert not res.ok
    assert res.error["code"] in ("sql_error", "table_not_found")
    assert res.error["text"].startswith(res.error["code"] + ":")
    refused = await run(tmp_path, "data_sql", sql="DROP TABLE x")
    assert not refused.ok and refused.error["code"] == "write_refused"


async def test_external_reads_follow_the_allow_external_flag(tmp_path, csv_file, monkeypatch):
    monkeypatch.delenv(handler.ENV_ALLOW_EXTERNAL, raising=False)
    sql = f"SELECT count(*) AS n FROM read_csv('{csv_file}')"
    guarded = await run(tmp_path, "data_sql", sql=sql)  # no flag anywhere: the guard stays on
    assert not guarded.ok and guarded.error["code"] == "write_refused"

    handler.configure(tmp_path, allow_external=True)
    allowed = await run(tmp_path, "data_sql", sql=sql)  # a later request keeps the setting made for this home
    assert allowed.ok and allowed.result["rows"][0][0] == 4

    handler.configure(tmp_path, allow_external=False)
    assert (await run(tmp_path, "data_sql", sql=sql)).error["code"] == "write_refused"


async def test_the_environment_flag_sets_a_new_homes_default(tmp_path, csv_file, monkeypatch):
    monkeypatch.setenv(handler.ENV_ALLOW_EXTERNAL, "1")
    res = await run(tmp_path, "data_sql", sql=f"SELECT count(*) AS n FROM read_csv('{csv_file}')")
    assert res.ok and res.result["rows"][0][0] == 4


async def test_data_tab_operations(tmp_path):
    imported = await run(tmp_path, "import_csv", table_name="sales", csv_content="item,qty\napple,3\npear,5\nplum,9\n")
    assert imported.ok and imported.result["agent_id"] == 1

    listed = await run(tmp_path, "list_tables")
    assert [t["name"] for t in listed.result["tables"]] == ["sales"]
    assert listed.result["sheet"]["cards"] == [] or "cards" in listed.result["sheet"]

    page = await run(tmp_path, "page", table="sales", limit=2, sort={"column": "qty", "direction": "desc"})
    assert page.ok and [r[0] for r in page.result["rows"]] == ["plum", "pear"]
    filtered = await run(tmp_path, "page", table="sales", filter="app", filterColumn="item")
    assert filtered.ok and [r[0] for r in filtered.result["rows"]] == ["apple"]

    assert (await run(tmp_path, "stats", table="sales")).ok
    hist = await run(tmp_path, "histogram", table="sales", column="qty", bins=3)
    assert hist.ok
    described = await run(tmp_path, "describe", table="sales")
    assert described.ok and described.result["rowCount"] == 3
    resolved = await run(tmp_path, "resolve_table", table="sales")
    assert resolved.ok and "sales" in resolved.result["relation"]

    card = await run(tmp_path, "run", sql="SELECT item, qty FROM sales ORDER BY qty", title="By qty")
    assert card.ok and card.result["card"]["status"] == "ready"
    card_id = card.result["card"]["id"]
    card_page = await run(tmp_path, "page", cardId=card_id)
    assert card_page.ok and len(card_page.result["rows"]) == 3
    assert (await run(tmp_path, "page")).error["code"] == "invalid_input"

    chart = await run(
        tmp_path, "run", sql="SELECT item, qty FROM sales", title="Chart", chart={"type": "bar", "x": "item", "y": "qty", "agg": "sum"}
    )
    assert chart.ok and chart.result["card"]["kind"] == "chart"
    image = await run(tmp_path, "card_image", card_id=chart.result["card"]["id"], format="png")
    assert image.ok and base64.b64decode(image.result["content_b64"])[:8] == b"\x89PNG\r\n\x1a\n"

    patched = await run(tmp_path, "card_patch", card_id=card_id, patch={"title": "Renamed"})
    assert patched.ok and patched.result["card"]["title"] == "Renamed"
    sheet = await run(tmp_path, "sheet")
    assert sheet.ok and any(c["id"] == card_id for c in sheet.result["sheet"]["cards"])

    exported = await run(tmp_path, "export", cardId=card_id, format="csv", inline=True)
    assert exported.ok
    assert base64.b64decode(exported.result["content_b64"]).decode().splitlines()[0] == "item,qty"
    assert not (tmp_path / "agents" / "1").joinpath(exported.result["filename"]).exists()

    deleted = await run(tmp_path, "card_delete", card_id=card_id)
    assert deleted.ok
    assert (await run(tmp_path, "card_delete", card_id=card_id)).error["code"] == "card_not_found"
    assert (await run(tmp_path, "drop_result", name="q_1")).ok


async def test_import_file_loads_a_file_on_the_box_and_removes_it(tmp_path, csv_file):
    res = await run(tmp_path, "import_file", path=str(csv_file), name="uploaded", delete_after=True)
    assert res.ok and res.result["tables"][0]["name"] == "uploaded"
    assert not csv_file.exists()
    missing = await run(tmp_path, "import_file", path=str(tmp_path / "nope.csv"))
    assert not missing.ok and missing.error["code"] == "source_not_found"


async def test_cancel_stops_an_in_flight_request(tmp_path):
    long = request("data_sql", sql=LONG_QUERY)
    task = asyncio.create_task(handler.handle_async(long, tmp_path))
    for _ in range(200):
        if long.id in handler._inflight:
            break
        await asyncio.sleep(0.05)
    await asyncio.sleep(0.3)  # let the statement start
    cancelled = await run(tmp_path, "cancel", request_id=long.id)
    assert cancelled.ok and cancelled.result["cancelled"] == ["request"]
    res = await asyncio.wait_for(task, 20)
    assert not res.ok and res.error["code"] == "cancelled"


async def test_a_request_past_its_timeout_is_stopped(tmp_path):
    res = await handler.handle_async(request("data_sql", sql=LONG_QUERY, timeout_ms=500), tmp_path)
    assert not res.ok and res.error["code"] == "timeout"
    assert (await run(tmp_path, "ping")).ok  # the helper is still usable afterwards


async def test_a_card_run_can_be_cancelled_from_the_panel(tmp_path):
    missing = await run(tmp_path, "cancel", card_id="c_99")
    assert not missing.ok and missing.error["code"] == "card_not_found"
    assert (await run(tmp_path, "cancel", lane="panel")).result["cancelled"] == ["panel"]


async def test_a_result_that_is_too_large_is_refused(tmp_path, monkeypatch):
    await run(tmp_path, "import_csv", table_name="t", csv_content="a\n" + "x" * 200 + "\n")
    monkeypatch.setattr(handler, "MAX_RESPONSE_BYTES", 100)
    res = await run(tmp_path, "list_tables")
    assert not res.ok and res.error["code"] == "output_too_large"


async def test_delete_agent_removes_its_files(tmp_path, csv_file):
    await run(tmp_path, "data_load", source=str(csv_file), name="orders")
    folder = tmp_path / "agents" / "1"
    assert (folder / "data.duckdb").exists()
    assert (await run(tmp_path, "delete_agent")).ok
    assert not (folder / "data.duckdb").exists() and not (folder / "sheet.json").exists()


async def test_unknown_operations_and_bad_arguments_are_refused(tmp_path):
    assert (await run(tmp_path, "format_disk")).error["code"] == "invalid_input"
    bad = await run(tmp_path, "stats")
    assert not bad.ok and bad.error["code"] == "invalid_input"
    assert (await run(tmp_path, "page", offset="x")).error["code"] == "invalid_input"


def test_the_sync_entry_point_works_without_a_running_loop(tmp_path):
    try:
        res = handler.handle(request("ping"), tmp_path)
        assert res.ok and res.result["pong"]
        loaded = handler.handle(request("import_csv", table_name="t", csv_content="a\n1\n"), tmp_path)
        assert loaded.ok
        assert handler.handle(request("list_tables"), tmp_path).result["tables"][0]["name"] == "t"
    finally:
        handler.reset()


async def test_retain_agents_trashes_only_old_unlisted_agent_folders(tmp_path):
    import os
    import time

    old = time.time() - 3600
    agents = tmp_path / "agents"
    for aid in (1, 2, 3):
        folder = agents / str(aid)
        folder.mkdir(parents=True)
        (folder / "data.duckdb").write_text("x")
        if aid != 3:  # 3 was just created
            for path in (folder / "data.duckdb", folder):
                os.utime(path, (old, old))
    (agents / "notes").mkdir()  # not an agent folder
    out = await run(tmp_path, "retain_agents", 0, agent_ids=[1])
    assert out.ok and out.result["moved"] == [2]
    assert (agents / "1").is_dir() and (agents / "3").is_dir() and (agents / "notes").is_dir()
    assert not (agents / "2").exists()
    assert len(list((tmp_path / ".trash" / "agents").glob("2-*"))) == 1


async def test_retain_agents_purges_old_trash_and_rejects_a_bad_list(tmp_path):
    import os
    import time

    stale = tmp_path / ".trash" / "agents" / "9-1"
    stale.mkdir(parents=True)
    long_ago = time.time() - 8 * 24 * 3600
    os.utime(stale, (long_ago, long_ago))
    out = await run(tmp_path, "retain_agents", 0, agent_ids=[])
    assert out.ok and out.result["purged"] == 1 and not stale.exists()
    bad = await run(tmp_path, "retain_agents", 0, agent_ids="all")
    assert not bad.ok and bad.error["code"] == "invalid_input"

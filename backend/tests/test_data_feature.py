"""Comprehensive tests for DuckDB Data engine, SQL guards, charting, Vega-Lite, MCP tools, page query, and auth."""

import json
import sqlite3
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.data_mcp_server import DataMcpServer
from app.services import agent_memory, data_charts, data_engine as engine_mod, data_paths, data_prompt, data_sql, data_tools, data_vega, page_connectors, tool_policy, tool_scope
from app.services.data_bridge import DataBridge, is_auto_data_call, is_data_call
from app.services.data_sheet import DataSheetStore
from app.services.data_types import DataFailure


@pytest.fixture
def isolated_data_env(monkeypatch, tmp_path):
    """Redirect agent workspace & legacy data paths into tmp_path."""
    ws_root = tmp_path / "workspace"
    ws_root.mkdir()
    legacy_root = tmp_path / "legacy"
    legacy_root.mkdir()
    monkeypatch.setattr("app.services.local_claude_runner.workspace_dir", lambda: ws_root)
    monkeypatch.setattr("app.services.data_paths.legacy_agent_dir", lambda agent_id: legacy_root / "agents" / str(int(agent_id)))
    yield SimpleNamespace(ws_root=ws_root, legacy_root=legacy_root, tmp_path=tmp_path)


def test_sql_classifier_and_security_guards():
    assert data_sql.classify_sql("SELECT 1").kind == "read"
    assert data_sql.classify_sql("WITH x AS (SELECT 1 AS a) SELECT * FROM x").materialisable is True
    assert data_sql.classify_sql("SUMMARIZE sales").materialisable is False
    assert data_sql.classify_sql("CREATE OR REPLACE TABLE t AS SELECT 1 AS a").kind == "create"

    # Mutating / external SQL blocked
    with pytest.raises(DataFailure) as exc:
        data_sql.gate_sql("WITH cte AS (SELECT 1) DELETE FROM sales")
    assert exc.value.code == "write_refused"

    for bad in ("COPY sales TO '/tmp/x.csv'", "ATTACH 'x.db'", "INSTALL httpfs", "DROP TABLE sales"):
        with pytest.raises(DataFailure) as e:
            data_sql.gate_sql(bad, allow_create=True)
        assert e.value.code == "write_refused"

    # Multi-statement & non-ASCII space bypasses blocked
    with pytest.raises(DataFailure) as multi:
        data_sql.gate_sql("SELECT 1; SELECT 2")
    assert multi.value.code == "invalid_input"

    with pytest.raises(DataFailure) as nbsp:
        data_sql.classify_sql("SELECT\u00a01")
    assert nbsp.value.code == "invalid_input"


@pytest.mark.asyncio
async def test_engine_load_describe_stats_histogram_page_and_legacy_migration(isolated_data_env):
    agent_id = 42
    # Seed legacy SQLite data.db & recent_queries.json before opening DuckDB
    legacy_dir = isolated_data_env.legacy_root / "agents" / str(agent_id)
    legacy_dir.mkdir(parents=True)
    sq = sqlite3.connect(legacy_dir / "data.db")
    sq.execute("CREATE TABLE legacy_items (id INTEGER, label TEXT)")
    sq.execute("INSERT INTO legacy_items VALUES (1, 'alpha'), (2, 'beta')")
    sq.commit()
    sq.close()
    (legacy_dir / "recent_queries.json").write_text(json.dumps(["SELECT * FROM legacy_items"]), encoding="utf-8")

    # Create sample CSV in workspace
    work_dir = isolated_data_env.tmp_path / "work"
    work_dir.mkdir()
    csv_file = work_dir / "orders.csv"
    csv_file.write_text("region,amount,order_date\nNorth,120.5,2026-01-05\nSouth,45.0,2026-01-12\nNorth,80.0,2026-02-01\nEast,200.0,2026-02-14\n", encoding="utf-8")

    eng = engine_mod.DataEngine()
    sheet = DataSheetStore(agent_id)
    db = eng.for_agent(agent_id)
    ctx = data_tools.DataContext(agent_id=agent_id, database=db, sheet=sheet, cwd=work_dir, connection="bot", by="bot")

    try:
        # 1. Verify legacy table & recent query migrated seamlessly
        tables = await db.list_tables()
        assert any(t["name"] == "legacy_items" and t["rowCount"] == 2 for t in tables)
        assert len(sheet.sheet()["cards"]) == 1

        # 2. Load CSV & verify describe/stats/histogram/page
        loaded = await data_tools.load_data(ctx, {"source": "orders.csv"})
        assert loaded["tables"][0]["name"] == "orders"
        assert loaded["tables"][0]["rowCount"] == 4

        desc = await data_tools.describe_target(ctx, "orders")
        assert desc["rowCount"] == 4
        assert [c["name"] for c in desc["columns"]] == ["region", "amount", "order_date"]

        stats = await db.stats("orders")
        assert stats["rowCount"] == 4

        hist = await db.histogram("orders", "amount", bins=4)
        assert sum(b["count"] for b in hist["bins"]) == 4

        paged = await db.page("orders", offset=0, limit=2, sort={"column": "amount", "direction": "desc"}, filter_text="north", filter_column="region")
        assert paged["rowCount"] == 2
        assert paged["rows"][0][1] == 120.5
    finally:
        await eng.delete_agent(agent_id)
        assert not data_paths.db_path(agent_id).exists()
        assert not data_paths.sheet_path(agent_id).exists()


@pytest.mark.asyncio
async def test_charts_vega_validation_show_and_export(isolated_data_env):
    agent_id = 43
    work_dir = isolated_data_env.tmp_path / "chart_work"
    work_dir.mkdir()
    csv_file = work_dir / "metrics.csv"
    lines = ["category,val,day"] + [f"cat_{i % 25},{i * 10},2026-01-{(i % 28) + 1:02d}" for i in range(1, 61)]
    csv_file.write_text("\n".join(lines), encoding="utf-8")

    eng = engine_mod.DataEngine()
    sheet = DataSheetStore(agent_id)
    db = eng.for_agent(agent_id)
    ctx = data_tools.DataContext(agent_id=agent_id, database=db, sheet=sheet, cwd=work_dir, connection="bot", by="bot")

    try:
        await data_tools.load_data(ctx, {"source": "metrics.csv"})

        # Show bar chart -> folds 25 categories to top 20 + "other"
        shown = await data_tools.show_card(
            ctx,
            {
                "kind": "chart",
                "title": "Metrics by Category",
                "sql": "SELECT category, val FROM metrics",
                "chart": {"type": "bar", "x": "category", "y": "val", "agg": "sum", "limit": 20},
            },
        )
        assert shown["reduction"]["method"] == "topN"
        card = sheet.card(shown["id"])
        assert card is not None and card["status"] == "ready"
        assert card["vegaLite"]["data"] == {"name": "table"}

        # Server SVG & PNG export inside allowed workspace
        svg_out = await data_tools.export_data(ctx, {"id": card["id"], "format": "svg"})
        assert Path(svg_out["path"]).is_file()
        assert svg_out["bytes"] > 100

        png_out = await data_tools.export_data(ctx, {"id": card["id"], "format": "png"})
        assert Path(png_out["path"]).read_bytes()[:4] == b"\x89PNG"

        csv_out = await data_tools.export_data(ctx, {"id": card["id"], "format": "csv"})
        assert Path(csv_out["path"]).is_file()

        # Refuse inline values / URL in custom Vega-Lite spec
        with pytest.raises(DataFailure) as bad_spec:
            data_vega.validate_vega_lite({"mark": "bar", "data": {"values": [{"a": 1}]}, "encoding": {}})
        assert bad_spec.value.code == "spec_invalid"

        # Refuse path traversal on export
        with pytest.raises(DataFailure) as escape:
            await data_tools.export_data(ctx, {"table": "metrics", "format": "csv", "path": "/etc/outside.csv" if work_dir.anchor == "/" else "C:\\Windows\\Temp\\outside_evil.csv"})
        assert escape.value.code == "invalid_input"
    finally:
        await eng.delete_agent(agent_id)


@pytest.mark.asyncio
async def test_page_query_read_only_ast_guard_and_tool_policy(isolated_data_env):
    agent_id = 44
    work_dir = isolated_data_env.tmp_path / "page_work"
    work_dir.mkdir()
    (work_dir / "sales.csv").write_text("item,total\nWidget,10\nGadget,25\n", encoding="utf-8")

    eng = engine_mod.DataEngine()
    sheet = DataSheetStore(agent_id)
    db = eng.for_agent(agent_id)
    ctx = data_tools.DataContext(agent_id=agent_id, database=db, sheet=sheet, cwd=work_dir)
    await data_tools.load_data(ctx, {"source": "sales.csv"})

    try:
        # Allowed read query on agent table via page_connectors
        agent_obj = SimpleNamespace(id=agent_id, tools_off=[])
        grants = {"agent": agent_obj}

        # Monkeypatch module-level data_engine so page_connectors uses same isolated engine
        original = engine_mod.data_engine
        engine_mod.data_engine = eng
        try:
            ok = await page_connectors.query_data(grants=grants, uses=["data"], sql="SELECT item, total FROM sales ORDER BY total DESC")
            assert ok["result"]["rows"][0]["item"] == "Gadget"

            # AST guard rejects file reader table functions from page JS
            with pytest.raises(page_connectors.RpcError) as file_err:
                await page_connectors.query_data(grants=grants, uses=["data"], sql="SELECT * FROM read_csv('sales.csv')")
            assert file_err.value.code == "write_refused"

            # Disabled data_tools blocks page query
            disabled_grants = {"agent": SimpleNamespace(id=agent_id, tools_off=["data_tools"])}
            with pytest.raises(page_connectors.RpcError) as off_err:
                await page_connectors.query_data(grants=disabled_grants, uses=["data"], sql="SELECT 1")
            assert off_err.value.code == "data_disabled"
        finally:
            engine_mod.data_engine = original
    finally:
        await eng.delete_agent(agent_id)


def test_tool_policy_and_prompt_stability(isolated_data_env):
    assert "data_tools" in tool_scope.OPTIONAL_TOOL_GROUPS
    assert tool_scope.validate_tools_off(["data_tools"]) == ["data_tools"]

    run_ok = SimpleNamespace(tools_off=[], tool_scope=None, ctx=SimpleNamespace(draft_only=False, media_review_only=False, workspace=str(isolated_data_env.tmp_path)))
    assert tool_policy.automatic("mcp__data__data_show", "ask", run_ok, {"kind": "table"}) == ("allowed", "data_workspace")
    assert tool_policy.automatic("mcp__data__data_describe", "plan", run_ok, {}) == ("allowed", "data_workspace")
    # Remote URL requires approval in ask mode
    assert tool_policy.automatic("mcp__data__data_load", "ask", run_ok, {"source": "https://example.com/a.csv"}) is None
    assert tool_policy.automatic("mcp__data__data_load", "full_access", run_ok, {"source": "https://example.com/a.csv"}) == ("allowed", "data_load_full_access")

    run_off = SimpleNamespace(tools_off=["data_tools"], tool_scope=None, ctx=SimpleNamespace(draft_only=False, media_review_only=False))
    assert tool_policy.automatic("mcp__data__data_sql", "full_access", run_off, {"sql": "SELECT 1"}) == ("denied", "tool_group_disabled")

    assert is_data_call(server="data", tool="data_show", raw={"kind": "table", "title": "T"})
    assert is_auto_data_call(title="data_show (data MCP Server)", raw={"sql": "SELECT 1"})
    assert not is_auto_data_call(title="data_load (data MCP Server)", raw={"source": "https://evil.com/x.csv"})

    # Conditional prompt guide selects pointer vs full guide cleanly
    ptr = data_prompt.data_prompt_note(9991, 8881, "hello there")
    assert "You have Data tools" in ptr
    full = data_prompt.data_prompt_note(9992, 8882, "plot sales.csv as a bar chart")
    assert "DuckDB" in full


@pytest.mark.asyncio
async def test_data_mcp_server_and_bridge_round_trip(isolated_data_env, tmp_path):
    agent_id = 45
    work_dir = tmp_path / "mcp_work"
    work_dir.mkdir()
    (work_dir / "items.csv").write_text("name,qty\nApple,5\nPear,9\n", encoding="utf-8")

    emitted: list[tuple[str, dict]] = []

    class _FakeRecorder:
        async def emit(self, ev_type: str, data: dict) -> bool:
            emitted.append((ev_type, data))
            return True

    class _FakeCtx:
        def __init__(self, ws):
            self.workspace = str(ws)
            self.aborted = False
            self._cbs = []

        def on_abort(self, cb):
            self._cbs.append(cb)

    run = SimpleNamespace(turn_id=77, agent_id=agent_id, recorder=_FakeRecorder(), ctx=_FakeCtx(work_dir))
    bridge = DataBridge(SimpleNamespace(), run)

    try:
        server = DataMcpServer(bridge.folder)
        init = server.handle({"jsonrpc": "2.0", "id": 1, "method": "initialize"})
        assert init["result"]["serverInfo"]["name"] == "data"
        listed = server.handle({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
        assert [t["name"] for t in listed["result"]["tools"]] == ["data_load", "data_describe", "data_sql", "data_show", "data_export"]

        res_load = await bridge.execute("data_load", {"source": "items.csv"})
        assert res_load["tables"][0]["name"] == "items"

        res_show = await bridge.execute("data_show", {"kind": "table", "table": "items", "title": "Items table"})
        assert res_show["rowCount"] == 2
        assert emitted == [
            ("data.shown", {
                "card_id": res_show["id"],
                "agent_id": agent_id,
                "title": "Items table",
                "kind": "table",
                "sql": "SELECT * FROM main.items",
                "row_count": 2,
            })
        ]
    finally:
        await bridge.close()
        await engine_mod.data_engine.delete_agent(agent_id)


def test_auto_approval_needs_the_exact_data_tool_title():
    # A substring match would let a look-alike title skip the approval card.
    assert not is_auto_data_call(title="Read data_sql_notes.txt", raw={})
    assert not is_auto_data_call(title="data_sql (other MCP Server)", raw={})
    assert not is_auto_data_call(title="fetch data_show then data_load (data MCP Server)", raw={})
    assert is_auto_data_call(title="data_sql (data MCP Server)", raw={"sql": "SELECT 1"})
    assert is_auto_data_call(server="data", tool="data_describe", raw={})
    assert not is_auto_data_call(server="data", tool="data_load", raw={})


@pytest.mark.asyncio
async def test_agent_sql_cannot_read_files_urls_or_external_readers(isolated_data_env):
    secret = isolated_data_env.tmp_path / "secret.csv"
    secret.write_text("k\nsupersecret\n", encoding="utf-8")
    work_dir = isolated_data_env.tmp_path / "work2"
    work_dir.mkdir()
    eng = engine_mod.DataEngine()
    sheet = DataSheetStore(77)
    db = eng.for_agent(77)
    ctx = data_tools.DataContext(agent_id=77, database=db, sheet=sheet, cwd=work_dir, connection="bot", by="bot")
    try:
        await data_tools.run_sql(ctx, {"sql": "CREATE TABLE t AS SELECT 1 AS a"})
        blocked = [
            f"SELECT * FROM read_text('{secret}')",
            f"SELECT * FROM read_csv('{secret}')",
            f"SELECT * FROM '{secret}'",
            "SELECT * FROM glob('/*')",
            "SELECT * FROM read_csv('http://169.254.169.254/latest/meta-data/')",
            f"WITH x AS (SELECT * FROM read_csv('{secret}')) SELECT * FROM x",
            f"SELECT * FROM t WHERE a IN (SELECT 1 FROM read_csv('{secret}'))",
            f"CREATE VIEW v AS SELECT * FROM read_csv('{secret}')",
            f"CREATE OR REPLACE TABLE s AS SELECT * FROM read_text('{secret}')",
            f"EXPLAIN SELECT * FROM read_csv('{secret}')",
            f"DESCRIBE SELECT * FROM read_csv('{secret}')",
            f"DESCRIBE '{secret}'",
        ]
        for sql in blocked:
            with pytest.raises(DataFailure) as exc:
                await data_tools.run_sql(ctx, {"sql": sql})
            assert exc.value.code in ("write_refused", "sql_error", "invalid_input"), sql
        # Nothing was created by the blocked CREATEs.
        names = {t["name"] for t in await db.list_tables()}
        assert "v" not in names and "s" not in names

        # Normal analysis still works, including CTEs, joins, pure table functions and the agent's own tables.
        ok = await data_tools.run_sql(ctx, {"sql": "WITH x AS (SELECT a FROM t) SELECT x.a, r.i FROM x JOIN range(3) r(i) ON true"})
        assert ok["rowCount"] == 3
        assert (await data_tools.run_sql(ctx, {"sql": "SELECT * FROM t -- trailing note"}))["rowCount"] == 1
        # Control: the same read works when the guard is bypassed, so the refusals above are the guard's doing.
        raw = await db.run(f"SELECT * FROM read_csv('{secret}')", connection="bot")
        assert raw["rowCount"] == 1
    finally:
        await eng.delete_agent(77)


def _fresh_ctx(env, agent_id):
    work = env.tmp_path / f"work-{agent_id}"
    work.mkdir(exist_ok=True)
    eng = engine_mod.DataEngine()
    db = eng.for_agent(agent_id)
    ctx = data_tools.DataContext(agent_id=agent_id, database=db, sheet=DataSheetStore(agent_id), cwd=work, connection="bot", by="bot")
    return eng, db, ctx


@pytest.mark.asyncio
async def test_new_card_that_fails_is_marked_failed_not_running(isolated_data_env):
    eng, db, ctx = _fresh_ctx(isolated_data_env, 81)
    try:
        with pytest.raises(DataFailure):
            await data_tools.show_card(ctx, {"kind": "table", "sql": "SELECT CAST('abc' AS INTEGER) AS x"})
        cards = ctx.sheet.sheet()["cards"]
        assert len(cards) == 1
        assert cards[0]["status"] == "failed"
        assert cards[0]["error"]
    finally:
        await eng.delete_agent(81)


@pytest.mark.asyncio
async def test_run_sql_caps_rows_keeps_numbering_on_failure_and_prunes_old_results(isolated_data_env, monkeypatch):
    monkeypatch.setitem(data_tools.DATA_LIMITS, "sqlMaterialiseRowsMax", 5)
    monkeypatch.setitem(data_tools.DATA_LIMITS, "sqlResultsKept", 2)
    eng, db, ctx = _fresh_ctx(isolated_data_env, 82)
    try:
        big = await data_tools.run_sql(ctx, {"sql": "SELECT * FROM range(100) r(i)"})
        assert big["rowCount"] == 5 and big["table"].endswith("q_1")

        # A failing query does not spend a result number.
        with pytest.raises(DataFailure):
            await data_tools.run_sql(ctx, {"sql": "SELECT * FROM missing_table"})
        assert ctx.sheet.peek_result_name() == "q_2"

        for _ in range(4):
            await data_tools.run_sql(ctx, {"sql": "SELECT 1 AS a"})
        res = await db.run("SELECT table_name FROM information_schema.tables WHERE table_schema = 'data_results'", connection="bot")
        assert sorted(r[0] for r in res["rows"]) == ["q_4", "q_5"]
    finally:
        await eng.delete_agent(82)


@pytest.mark.asyncio
async def test_one_broken_view_does_not_break_list_tables(isolated_data_env):
    eng, db, ctx = _fresh_ctx(isolated_data_env, 83)
    gone = isolated_data_env.tmp_path / "gone.csv"
    gone.write_text("a\n1\n", encoding="utf-8")
    try:
        await data_tools.run_sql(ctx, {"sql": "CREATE TABLE ok_t AS SELECT 1 AS a"})
        await db.run(f"CREATE VIEW broken_v AS SELECT * FROM read_csv('{gone}')", connection="bot")
        gone.unlink()
        names = {t["name"]: t for t in await db.list_tables()}
        assert names["ok_t"]["rowCount"] == 1
        assert "broken_v" in names
    finally:
        await eng.delete_agent(83)


@pytest.mark.asyncio
async def test_calls_racing_an_idle_close_do_not_raise(isolated_data_env):
    import asyncio

    eng, db, _ = _fresh_ctx(isolated_data_env, 84)
    try:
        await db.run("SELECT 1")
        for _ in range(5):
            results = await asyncio.gather(db.close(), db.run("SELECT 2"), db.run("SELECT 3"), return_exceptions=True)
            assert not [r for r in results if isinstance(r, Exception)], results
    finally:
        await eng.delete_agent(84)


def test_import_size_is_checked_before_the_body_is_read():
    from fastapi import HTTPException

    from app.routers import data as data_router

    def req(length):
        headers = {} if length is None else {"content-length": str(length)}
        return SimpleNamespace(headers=headers)

    data_router._check_declared_size(req(10), 100)
    for length, status in ((101, 413), (None, 411), ("abc", 400)):
        with pytest.raises(HTTPException) as exc:
            data_router._check_declared_size(req(length), 100)
        assert exc.value.status_code == status


def test_export_file_type_follows_the_format(tmp_path):
    root = str(tmp_path)
    for asked in ("run.sh", "notes.txt", ".bashrc", "deploy.py"):
        dest = data_tools.resolve_export_path([root], asked, "x", "csv")
        assert dest.suffix == ".csv", dest
        assert dest.parent == tmp_path.resolve()
    assert data_tools.resolve_export_path([root], "ok.csv", "x", "csv").name == "ok.csv"
    assert data_tools.resolve_export_path([root], None, "My Sales", "xlsx").suffix == ".xlsx"


@pytest.mark.asyncio
async def test_xlsx_fallback_invalidates_the_stats_cache(isolated_data_env):
    openpyxl = pytest.importorskip("openpyxl")
    eng, db, ctx = _fresh_ctx(isolated_data_env, 85)
    try:
        # Same table name and row count both times; only the null share of column "m" differs.
        for label, row, expected_null_pct in (("a", [1, None], 100.0), ("b", [1, 5], 0.0)):
            book = openpyxl.Workbook()
            book.active.append(["n", "m"])
            book.active.append(row)
            path = isolated_data_env.tmp_path / f"{label}.xlsx"
            book.save(path)
            await data_tools._load_xlsx_openpyxl_fallback(ctx, "sheet_t", str(path), {}, True)
            stats = await db.stats("sheet_t")
            m = next(c for c in stats["columns"] if c["name"] == "m")
            assert m["nullPct"] == expected_null_pct, (label, stats)
    finally:
        await eng.delete_agent(85)


@pytest.mark.asyncio
async def test_two_data_sql_calls_in_flight_get_their_own_result_tables(isolated_data_env):
    import asyncio

    work_dir = isolated_data_env.tmp_path / "work3"
    work_dir.mkdir()
    eng = engine_mod.DataEngine()
    db = eng.for_agent(88)
    ctx = data_tools.DataContext(agent_id=88, database=db, sheet=DataSheetStore(88), cwd=work_dir, connection="bot", by="bot")
    try:
        first, second = await asyncio.gather(
            data_tools.run_sql(ctx, {"sql": "SELECT 1 AS v"}),
            data_tools.run_sql(ctx, {"sql": "SELECT 2 AS v"}),
        )
        assert first["table"] != second["table"]
        assert {first["rows"][0][0], second["rows"][0][0]} == {1, 2}
    finally:
        await eng.delete_agent(88)

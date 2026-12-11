"""Run one data-protocol request against an agent's DuckDB, on the existing data engine and tool code.

    handle(request, home)         sync; blocks until the response is ready; safe to call from any thread
    handle_async(request, home)   the same on the caller's event loop (the daemon uses this)

`home` is the box's work folder. An agent's files live in `<home>/agents/<agent_id>/` (data.duckdb, sheet.json,
data-tmp/), the same layout `data_paths` gives a local server, so a helper and a local server read the same folders.

How the data code is pointed at `home`: `data_paths` and `agent_memory` resolve every path through
`local_claude_runner.workspace_dir()` (looked up on the module at call time). `configure(home)` replaces that one
function, and `data_paths.legacy_agent_dir`, so the data modules run unedited. Inside the helper bundle the same two
modules are tiny stand-ins (see shims/), and the replacement is then redundant but harmless.

The sandbox is the isolation boundary, so file and URL reads are allowed here: with SUPARAGENT_DATA_ALLOW_EXTERNAL=1
(the daemon sets it) the external-read guard `AgentDatabase.check_agent_sql` is turned off. Without it the guard
stays on, which is what a control plane that ran this code itself would want.

Errors: a DataFailure becomes `Response(ok=False, error=DataFailure.to_dict())`. For the agent's tool ops the error
also carries `"text"`: the one-line message the model is shown (code, line, hint, candidates), exactly what
`data_tools.run_data_tool` returns for a failed tool call.
"""

from __future__ import annotations

import asyncio
import base64
import os
import tempfile
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from app.services import data_paths, data_tools, local_claude_runner
from app.services.data_engine import AgentDatabase, data_engine
from app.services.data_remote_protocol import MAX_RESPONSE_BYTES, PANEL_OPS, PROTOCOL_VERSION, TOOL_OPS, Request, Response
from app.services.data_sheet import data_sheets
from app.services.data_types import DataFailure

try:  # written by bundle.build_bundle(); absent in a source checkout
    from app.sandbox_data._version import VERSION
except ImportError:
    VERSION = "dev"

ENV_ALLOW_EXTERNAL = "SUPARAGENT_DATA_ALLOW_EXTERNAL"

# Ops the Data tab needs that data_remote_protocol.OPS does not list (yet): the card store and chart images. The
# daemon accepts them, so a control plane can use them as soon as its own copy of the protocol names them.
EXTRA_OPS = frozenset({"sheet", "card_patch", "card_delete", "card_image"})
ALL_OPS = frozenset(TOOL_OPS) | frozenset(PANEL_OPS) | EXTRA_OPS

_INLINE_EXPORT_MAX = (MAX_RESPONSE_BYTES * 3) // 4 - 4096  # base64 grows by a third


# ---------------------------------------------------------------------------------------------------------------------
# Pointing the data code at `home`
# ---------------------------------------------------------------------------------------------------------------------

_state_lock = threading.Lock()
_home: Path | None = None
_allow_external: bool | None = None
_saved: dict[str, Any] = {}


async def _allow_every_query(self, sql: str, *, connection: str = "bot") -> None:  # noqa: ARG001
    return None


def configure(home: Path | str, *, allow_external: bool | None = None) -> Path:
    """Point the data code at `home`. Idempotent; a different home or an explicit different `allow_external`
    re-points it (call `reset` first to also close what the old home had open). With `allow_external` left out, an
    already configured home keeps its setting and a new one reads SUPARAGENT_DATA_ALLOW_EXTERNAL. Returns the
    resolved home."""
    global _home, _allow_external
    resolved = Path(home).resolve()
    with _state_lock:
        if allow_external is not None:
            allow = allow_external
        elif _home == resolved and _allow_external is not None:
            allow = _allow_external
        else:
            allow = os.environ.get(ENV_ALLOW_EXTERNAL) == "1"
        if _home == resolved and _allow_external == allow:
            return resolved
        _restore_locked()
        resolved.mkdir(parents=True, exist_ok=True)
        _saved["workspace_dir"] = local_claude_runner.workspace_dir
        _saved["legacy_agent_dir"] = data_paths.legacy_agent_dir
        _saved["check_agent_sql"] = AgentDatabase.check_agent_sql

        def workspace_dir() -> Path:
            resolved.mkdir(parents=True, exist_ok=True)
            return resolved

        local_claude_runner.workspace_dir = workspace_dir
        # The old SQLite prototype folder lives under the Desktop profile on a local server; nothing to migrate here.
        data_paths.legacy_agent_dir = lambda agent_id: resolved / ".legacy" / "agents" / str(int(agent_id))
        if allow:
            AgentDatabase.check_agent_sql = _allow_every_query  # type: ignore[method-assign]
        _home, _allow_external = resolved, allow
        return resolved


def _restore_locked() -> None:
    global _home, _allow_external
    if _saved:
        local_claude_runner.workspace_dir = _saved["workspace_dir"]
        data_paths.legacy_agent_dir = _saved["legacy_agent_dir"]
        AgentDatabase.check_agent_sql = _saved["check_agent_sql"]  # type: ignore[method-assign]
        _saved.clear()
    _home = _allow_external = None


async def reset_async() -> None:
    """Close every open database, forget the cached sheets and in-flight bookkeeping, and undo `configure`."""
    await data_engine.close_all()
    data_sheets._stores.clear()  # noqa: SLF001
    data_tools._active_runs.clear()  # noqa: SLF001
    _inflight.clear()
    _agent_locks.clear()
    with _state_lock:
        _restore_locked()


# ---------------------------------------------------------------------------------------------------------------------
# One request
# ---------------------------------------------------------------------------------------------------------------------


@dataclass
class _Inflight:
    ctx: data_tools.DataContext
    lane: str


_inflight: dict[str, _Inflight] = {}

# `data_tools.run_sql` picks the next result name (`q_<n>`) before it runs and spends it after, so two statements of
# one agent in flight together would both write the same result table and each return the other's rows. The bot lane
# already runs one statement at a time per agent, so serializing the ops that name results costs nothing; a lock per
# agent, held for the whole op, keeps the answers apart. (Created lazily: it must belong to the daemon's loop.)
_NAMING_OPS = frozenset({"data_sql", "data_show", "run"})
_agent_locks: dict[int, asyncio.Lock] = {}


def _agent_lock(agent_id: int) -> asyncio.Lock:
    lock = _agent_locks.get(agent_id)
    if lock is None:
        lock = _agent_locks[agent_id] = asyncio.Lock()
    return lock


def _int(args: dict[str, Any], key: str, default: int, low: int, high: int) -> int:
    try:
        value = int(args.get(key, default))
    except (TypeError, ValueError):
        raise DataFailure(code="invalid_input", message=f"{key} must be a whole number.") from None
    return max(low, min(high, value))


def _text(args: dict[str, Any], key: str, *, required: bool = False, limit: int = 100_000) -> str | None:
    value = args.get(key)
    if value is None or value == "":
        if required:
            raise DataFailure(code="invalid_input", message=f"{key} is required.")
        return None
    if not isinstance(value, str) or len(value) > limit:
        raise DataFailure(code="invalid_input", message=f"{key} must be text of at most {limit} characters.")
    return value


def _error(exc: Exception, sql: str | None = None, cancelled: bool = False) -> dict[str, Any]:
    return data_tools.to_data_failure(exc, sql, cancelled).to_dict()


def _context(request: Request, home: Path, lane: str) -> data_tools.DataContext:
    ctx = data_tools.DataContext(
        agent_id=request.agent_id,
        database=data_engine.for_agent(request.agent_id),
        sheet=data_sheets.for_agent(request.agent_id),
        cwd=home,
        connection=lane,
        by="bot" if lane == "bot" else "person",
    )
    _inflight[request.id] = _Inflight(ctx, lane)
    return ctx


async def handle_async(request: Request, home: Path | str) -> Response:
    """Execute one request. Never raises: every failure is a `Response(ok=False, ...)`."""
    sql = request.args.get("sql") if isinstance(request.args.get("sql"), str) else None
    ctx_holder: list[data_tools.DataContext] = []
    try:
        if request.op not in ALL_OPS:
            raise DataFailure(code="invalid_input", message=f"Unknown data operation: {request.op}.")
        work = configure(home)
        coro = _dispatch(request, work, ctx_holder)
        try:
            outcome = await asyncio.wait_for(coro, timeout=request.timeout_ms / 1000)
        except asyncio.TimeoutError:
            _stop(request.id)
            raise DataFailure(code="timeout", message="The data request took too long and was stopped.", sql=sql, retryable=True) from None
        response = outcome if isinstance(outcome, Response) else Response(id=request.id, ok=True, result=outcome)
        if len(response.to_json().encode("utf-8")) > MAX_RESPONSE_BYTES:
            raise DataFailure(
                code="output_too_large",
                message="The result is too large to send back.",
                hint="Aggregate or filter in SQL (GROUP BY, LIMIT) so fewer rows come back.",
            )
        return response
    except asyncio.CancelledError:
        _stop(request.id)
        raise
    except Exception as exc:  # noqa: BLE001
        cancelled = bool(ctx_holder and ctx_holder[0].cancel_event.is_set())
        return Response(id=request.id, ok=False, error=_error(exc, sql, cancelled))
    finally:
        _inflight.pop(request.id, None)


def _stop(request_id: str) -> None:
    inflight = _inflight.get(request_id)
    if inflight is not None:
        inflight.ctx.cancel_event.set()
        try:
            inflight.ctx.database.interrupt(inflight.lane)
        except Exception:  # noqa: BLE001
            pass


RETAIN_MIN_AGE_SECONDS = 10 * 60
TRASH_KEEP_SECONDS = 7 * 24 * 3600


async def _retain_agents(home: Path, agent_ids: Any) -> dict[str, Any]:
    """Move the folder of every agent not in `agent_ids` to `<home>/.trash/agents/<id>-<time>`, and purge trash older
    than a week. Folders touched in the last few minutes are left alone, so an agent that was just created (and not yet
    in the control plane's list) is never swept. A missing or malformed list does nothing."""
    import shutil
    import time

    if not isinstance(agent_ids, list) or not all(isinstance(i, int) and not isinstance(i, bool) for i in agent_ids):
        raise DataFailure(code="invalid_input", message="agent_ids must be a list of integers.")
    live = set(agent_ids)
    now = time.time()
    moved: list[int] = []
    agents = home / "agents"
    trash = home / ".trash" / "agents"
    if agents.is_dir():
        for folder in agents.iterdir():
            if not (folder.is_dir() and folder.name.isdigit()) or int(folder.name) in live:
                continue
            try:
                newest = max([folder.stat().st_mtime] + [f.stat().st_mtime for f in folder.iterdir()])
            except OSError:
                continue
            if now - newest < RETAIN_MIN_AGE_SECONDS:
                continue
            agent_id = int(folder.name)
            await data_engine.delete_agent_handle(agent_id)
            trash.mkdir(parents=True, exist_ok=True)
            try:
                shutil.move(str(folder), str(trash / f"{agent_id}-{int(now)}"))
                moved.append(agent_id)
            except OSError:
                continue
    purged = 0
    if trash.is_dir():
        for old in trash.iterdir():
            try:
                if now - old.stat().st_mtime > TRASH_KEEP_SECONDS:
                    shutil.rmtree(old, ignore_errors=True)
                    purged += 1
            except OSError:
                continue
    return {"moved": sorted(moved), "purged": purged}


async def _dispatch(request: Request, home: Path, ctx_holder: list[data_tools.DataContext]) -> Any:
    op, args = request.op, request.args
    if op == "ping":
        return {"pong": True, "version": VERSION, "protocol": PROTOCOL_VERSION, "pid": os.getpid(), "home": str(home)}
    unavailable = data_engine.unavailable()
    if unavailable is not None:
        raise DataFailure(code="engine_unavailable", message=unavailable)

    if op in TOOL_OPS:
        return await _tool(request, home, ctx_holder)
    if op == "cancel":
        return await _cancel(request)
    if op == "delete_agent":
        await data_engine.delete_agent(request.agent_id)
        return {"ok": True}
    if op == "retain_agents":
        return await _retain_agents(home, args.get("agent_ids"))

    ctx = _context(request, home, "panel")
    ctx_holder.append(ctx)
    db, sheet = ctx.database, ctx.sheet

    if op == "list_tables":
        return {"agent_id": request.agent_id, "sheet": sheet.sheet(), "tables": await db.list_tables()}
    if op == "sheet":
        return {"agent_id": request.agent_id, "sheet": sheet.sheet()}
    if op == "resolve_table":
        return {"relation": await db.resolve_table(_text(args, "table", required=True, limit=300) or "")}
    if op == "describe":
        target = _text(args, "table", limit=20_000) or _text(args, "target", required=True, limit=20_000)
        return await db.describe(target or "", connection="panel", cancel_event=ctx.cancel_event)
    if op == "stats":
        return await db.stats(_text(args, "table", required=True, limit=300) or "")
    if op == "histogram":
        return await db.histogram(
            _text(args, "table", required=True, limit=300) or "",
            _text(args, "column", required=True, limit=300) or "",
            bins=_int(args, "bins", 20, 2, 200),
        )
    if op == "page":
        return await _page(ctx, args)
    if op == "run":
        async with _agent_lock(request.agent_id):
            if ctx.cancel_event.is_set():
                raise DataFailure(code="cancelled", message="The statement was cancelled.")
            return await _run_card(ctx, args)
    if op == "import_csv":
        return await _import_csv(ctx, request, args)
    if op == "import_file":
        return await _import_file(ctx, request, args)
    if op == "export":
        return await _export(ctx, args)
    if op == "drop_result":
        await db.drop_result(_text(args, "name", required=True, limit=100) or "", "panel")
        return {"ok": True}
    if op == "card_patch":
        patch = args.get("patch")
        if not isinstance(patch, dict):
            raise DataFailure(code="invalid_input", message="patch must be an object.")
        card = sheet.update_card(_text(args, "card_id", required=True, limit=40) or "", patch)
        return {"card": card, "sheet": sheet.sheet()}
    if op == "card_delete":
        card_id = _text(args, "card_id", required=True, limit=40) or ""
        if sheet.card(card_id) is None:
            raise DataFailure(code="card_not_found", message=f"No card {card_id} on the sheet.")
        data_tools.cancel_card_run(request.agent_id, card_id)
        await sheet.remove_card(card_id)
        return {"ok": True, "sheet": sheet.sheet()}
    if op == "card_image":
        return await _card_image(ctx, args)
    raise DataFailure(code="invalid_input", message=f"Unknown data operation: {op}.")


# --- the agent's tools ------------------------------------------------------------------------------------------------


async def _tool(request: Request, home: Path, ctx_holder: list[data_tools.DataContext]) -> Response:
    ctx = _context(request, home, "bot")
    ctx_holder.append(ctx)
    if request.op in _NAMING_OPS:
        async with _agent_lock(request.agent_id):
            if ctx.cancel_event.is_set():  # cancelled while it waited its turn
                raise DataFailure(code="cancelled", message="The statement was cancelled.")
            result = await data_tools.run_data_tool(ctx, request.op, request.args)
    else:
        result = await data_tools.run_data_tool(ctx, request.op, request.args)
    if isinstance(result, dict) and "error" in result:
        detail = result.get("detail") if isinstance(result.get("detail"), dict) else {"code": "sql_error", "message": str(result["error"])}
        return Response(id=request.id, ok=False, error={**detail, "text": str(result["error"])})
    return Response(id=request.id, ok=True, result=result)


# --- the Data tab -----------------------------------------------------------------------------------------------------


async def _page(ctx: data_tools.DataContext, args: dict[str, Any]) -> dict[str, Any]:
    table, card_id = _text(args, "table", limit=300), _text(args, "cardId", limit=40)
    if bool(table) == bool(card_id):
        raise DataFailure(code="invalid_input", message="Give exactly one of table or cardId.")
    if card_id:
        card = ctx.sheet.card(card_id)
        if card is None:
            raise DataFailure(code="card_not_found", message=f"No card {card_id} on the sheet.")
        if not card.get("result"):
            err = card.get("error", {}).get("message") if isinstance(card.get("error"), dict) else None
            raise DataFailure(code="invalid_input", message=f"{card['id']} has no result to page" + (f": {err}" if err else "."))
        target = data_tools.result_relation(card["result"])
    else:
        target = await ctx.database.resolve_table(table or "")
    sort = args.get("sort") if isinstance(args.get("sort"), dict) else None
    return await ctx.database.page(
        target,
        offset=_int(args, "offset", 0, 0, 2**31),
        limit=_int(args, "limit", 1024, 1, 1024),
        sort=sort,
        filter_text=_text(args, "filter", limit=200),
        filter_column=_text(args, "filterColumn", limit=300),
    )


async def _run_card(ctx: data_tools.DataContext, args: dict[str, Any]) -> dict[str, Any]:
    sql = _text(args, "sql", required=True)
    card_id = _text(args, "cardId", limit=40)
    existing = ctx.sheet.card(card_id) if card_id else None
    chart = args.get("chart") if isinstance(args.get("chart"), dict) and args.get("chart") else None
    vega = args.get("vegaLite") if isinstance(args.get("vegaLite"), dict) else None
    if chart is None and vega is None and existing:
        chart, vega = existing.get("chart"), existing.get("vegaLite")
    result = await data_tools.show_card(
        ctx,
        {
            "id": card_id,
            "title": _text(args, "title", limit=200),
            "sql": sql,
            "kind": "chart" if (chart or vega) else "table",
            "chart": chart,
            "vegaLite": vega,
            "live": args.get("live"),
        },
    )
    return {"card": ctx.sheet.card(result["id"]), "sheet": ctx.sheet.sheet(), "result": result}


async def _cancel(request: Request) -> dict[str, Any]:
    args = request.args
    cancelled: list[str] = []
    rid = args.get("request_id")
    if isinstance(rid, str) and rid in _inflight:
        _stop(rid)
        cancelled.append("request")
    card_id = _text(args, "card_id", limit=40) or _text(args, "cardId", limit=40)
    if card_id:
        sheet = data_sheets.for_agent(request.agent_id)
        card = sheet.card(card_id)
        if card is None:
            raise DataFailure(code="card_not_found", message=f"No card {card_id} on the sheet.")
        data_tools.cancel_card_run(request.agent_id, card_id)
        if card.get("status") == "running":
            data_engine.for_agent(request.agent_id).interrupt("panel")
            card = sheet.update_card(card["id"], {"status": "failed", "error": {"code": "cancelled", "message": "Cancelled from the Data tab."}})
            cancelled.append("card")
        return {"cancelled": cancelled, "card": card, "sheet": sheet.sheet()}
    lane = args.get("lane")
    if lane in ("bot", "panel", "page"):
        data_engine.for_agent(request.agent_id).interrupt(lane)
        cancelled.append(lane)
    return {"cancelled": cancelled}


async def _import_csv(ctx: data_tools.DataContext, request: Request, args: dict[str, Any]) -> dict[str, Any]:
    name = _text(args, "table_name", required=True, limit=100) or ""
    content = args.get("csv_content")
    if not isinstance(content, str):
        raise DataFailure(code="invalid_input", message="Expected table_name and csv_content.")
    folder = data_paths.tmp_dir(request.agent_id)
    folder.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(suffix=".csv", prefix="import-", dir=folder)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as handle:
            handle.write(content)
        result = await data_tools.load_data(ctx, {"source": tmp_name, "name": name, "kind": "csv", "replace": True})
        return {"agent_id": request.agent_id, **result}
    finally:
        Path(tmp_name).unlink(missing_ok=True)


async def _import_file(ctx: data_tools.DataContext, request: Request, args: dict[str, Any]) -> dict[str, Any]:
    path = _text(args, "path", required=True, limit=4000) or ""
    load: dict[str, Any] = {"source": path, "replace": args.get("replace") is not False}
    name, sheet_name = _text(args, "name", limit=100), _text(args, "sheet", limit=200)
    if name:
        load["name"] = name
    if sheet_name:
        load["sheet"] = sheet_name
    try:
        result = await data_tools.load_data(ctx, load)
    finally:
        if args.get("delete_after"):
            Path(path).expanduser().unlink(missing_ok=True)
    return {"agent_id": request.agent_id, "sheet": ctx.sheet.sheet(), "tables": await ctx.database.list_tables(), **result}


async def _export(ctx: data_tools.DataContext, args: dict[str, Any]) -> dict[str, Any]:
    export_args = {
        "id": _text(args, "cardId", limit=40) or _text(args, "id", limit=40),
        "table": _text(args, "table", limit=300),
        "sql": _text(args, "sql"),
        "format": args.get("format"),
        "theme": "dark" if args.get("theme") == "dark" else "light",
        "path": _text(args, "path", limit=4000),
    }
    result = await data_tools.export_data(ctx, export_args)
    if args.get("inline"):
        path = Path(result["path"])
        size = path.stat().st_size
        if size > _INLINE_EXPORT_MAX:
            raise DataFailure(
                code="output_too_large",
                message=f"The export is {size} bytes, too large to send back inline.",
                hint="Export a smaller selection.",
            )
        result = {**result, "content_b64": base64.b64encode(path.read_bytes()).decode("ascii"), "filename": path.name}
        if not args.get("keep"):
            path.unlink(missing_ok=True)
    return result


async def _card_image(ctx: data_tools.DataContext, args: dict[str, Any]) -> dict[str, Any]:
    card_id = _text(args, "card_id", required=True, limit=40) or ""
    card = ctx.sheet.card(card_id)
    if card is None:
        raise DataFailure(code="card_not_found", message=f"No card {card_id} on the sheet.")
    fmt = "svg" if args.get("format") == "svg" else "png"
    width = _int(args, "width", 0, 0, 4000) or None
    scale = float(args["scale"]) if isinstance(args.get("scale"), (int, float)) else None
    rendered = await data_tools.render_card(
        ctx, card, fmt, theme="dark" if args.get("theme") == "dark" else "light", width=width, scale=scale
    )
    if fmt == "svg":
        return {"format": "svg", "svg": str(rendered)}
    return {"format": "png", "content_b64": base64.b64encode(bytes(rendered)).decode("ascii")}


# ---------------------------------------------------------------------------------------------------------------------
# The sync entry point
# ---------------------------------------------------------------------------------------------------------------------

_loop_lock = threading.Lock()
_loop: asyncio.AbstractEventLoop | None = None


def _background_loop() -> asyncio.AbstractEventLoop:
    """One loop for every sync caller, so the engine's per-database locks always belong to the same loop."""
    global _loop
    with _loop_lock:
        if _loop is None or _loop.is_closed():
            loop = asyncio.new_event_loop()
            threading.Thread(target=loop.run_forever, name="data-helper-loop", daemon=True).start()
            _loop = loop
        return _loop


def handle(request: Request, home: Path | str) -> Response:
    """Execute one request and return its response. Blocks; thread-safe. Do not call from a running event loop
    that you also use `handle_async` on in the same process (they would use different loops); pick one."""
    return asyncio.run_coroutine_threadsafe(handle_async(request, home), _background_loop()).result()


def reset() -> None:
    """Sync `reset_async`, on the same background loop `handle` uses."""
    asyncio.run_coroutine_threadsafe(reset_async(), _background_loop()).result()

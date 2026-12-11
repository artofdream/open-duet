"""Per-agent DuckDB analytical database engine with lane serialization, cancellation, and SQLite migration."""

import asyncio
import datetime
import decimal
import math
import os
import re
import shutil
import sqlite3
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from app.core.logging import get_logger
from app.services import data_paths
from app.services.data_sheet import data_sheets
from app.services.data_sql import check_page_query_ast, gate_sql, inspectable_select, quote_ident, quote_literal, single_statement, table_identifier_parts
from app.services.data_types import DATA_LIMITS, DATA_RESULTS_SCHEMA, DataFailure

logger = get_logger(__name__)

_IDLE_CLOSE_S = 10 * 60.0
_HISTOGRAM_BINS = 20
_SAMPLE_SCAN_ROWS = 1_000
_STATS_CACHE_MAX = 64
_PAGE_LIMIT_MAX = 10 * DATA_LIMITS["pageSize"]
_RESULT_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_PLAIN_IDENT_RE = re.compile(r"^[a-z_][a-z0-9_]*$")
_COMPARABLE_RE = re.compile(
    r"^(?:U?TINYINT|U?SMALLINT|U?INTEGER|U?INT\d*|U?BIGINT|U?HUGEINT|FLOAT|REAL|DOUBLE|DECIMAL|NUMERIC|DATE|TIME|TIMESTAMP)",
    re.IGNORECASE,
)
_NUMERIC_RE = re.compile(
    r"^(?:U?TINYINT|U?SMALLINT|U?INTEGER|U?INT\d*|U?BIGINT|U?HUGEINT|FLOAT|REAL|DOUBLE|DECIMAL|NUMERIC)\b",
    re.IGNORECASE,
)
_TEMPORAL_RE = re.compile(r"^(?:DATE|TIMESTAMP)", re.IGNORECASE)
_SAFE_JS_INT = (1 << 53) - 1


def _box_limits() -> tuple[int, int]:
    """Return conservative (cpus, memory_bytes) so DuckDB never starves or OOMs the backend."""
    cpus = max(1, min(4, os.cpu_count() or 2))
    mem_bytes = 2 * 1024 * 1024 * 1024
    try:
        if hasattr(os, "sysconf") and "SC_PAGE_SIZE" in os.sysconf_names and "SC_PHYS_PAGES" in os.sysconf_names:
            mem_bytes = os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES")
        elif os.name == "nt":
            import ctypes

            class _MemStatus(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("sullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            stat = _MemStatus()
            stat.dwLength = ctypes.sizeof(_MemStatus)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat)):
                mem_bytes = int(stat.ullTotalPhys)
    except Exception:  # noqa: BLE001
        pass
    return cpus, max(256 * 1024 * 1024, mem_bytes)


def _cell_json(value: Any) -> Any:
    """Convert DuckDB Python values into bounded JSON-safe scalars."""
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, int):
        return value if abs(value) <= _SAFE_JS_INT else str(value)
    if isinstance(value, float):
        if math.isfinite(value):
            return value
        return str(value)
    if isinstance(value, decimal.Decimal):
        return str(value)
    if isinstance(value, (datetime.datetime, datetime.date, datetime.time)):
        return value.isoformat().replace("+00:00", "Z") if isinstance(value, datetime.datetime) else value.isoformat()
    if isinstance(value, datetime.timedelta):
        return str(value)
    if isinstance(value, bytes):
        return value.decode("utf-8", errors="replace")
    if isinstance(value, str):
        return value
    return str(value)


def _close_names(wanted: str, names: list[str]) -> list[str]:
    needle = wanted.lower()
    seen: list[str] = []
    for n in names:
        if n not in seen:
            seen.append(n)

    def score(name: str) -> tuple[int, str]:
        low = name.lower()
        if low == needle:
            return (0, low)
        if needle in low or low in needle:
            return (1, low)
        if low.startswith(needle[:2]):
            return (2, low)
        return (3, low)

    return sorted(seen, key=score)[:8]


def _like_pattern(text: str) -> str:
    escaped = text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


def _format_number(value: float) -> str:
    if not math.isfinite(value):
        return str(value)
    if value != 0 and (abs(value) >= 1e6 or abs(value) < 1e-3):
        return f"{value:.3g}"
    return f"{value:,.2f}".rstrip("0").rstrip(".") if abs(value) < 1000 and value % 1 else f"{round(value, 4):,g}"


def _format_epoch(seconds: float, date_only: bool) -> str:
    try:
        dt = datetime.datetime.fromtimestamp(seconds, tz=datetime.UTC)
        return dt.strftime("%Y-%m-%d") if date_only else dt.strftime("%Y-%m-%d %H:%M")
    except Exception:  # noqa: BLE001
        return str(round(seconds, 2))


@dataclass
class _CatalogEntry:
    catalog: str
    schema: str
    name: str
    table_type: str
    qualify_catalog: bool = False

    @property
    def display_name(self) -> str:
        return self.name if self.schema == "main" else f"{self.schema}.{self.name}"


class AgentDatabase:
    """Manages one agent's DuckDB instance, connection lanes, and migrations."""

    def __init__(self, agent_id: int, duckdb_mod: Any, executor: ThreadPoolExecutor) -> None:
        self.agent_id = int(agent_id)
        self._duckdb = duckdb_mod
        self._executor = executor
        self._open_lock = asyncio.Lock()
        self._lane_locks: dict[str, asyncio.Lock] = {
            "bot": asyncio.Lock(),
            "panel": asyncio.Lock(),
            "page": asyncio.Lock(),
        }
        self._instance: Any = None
        self._lanes: dict[str, Any] = {}
        self._reserved: set[str] = set()
        self._idle_handle: asyncio.TimerHandle | None = None
        self._stats_cache: dict[str, dict[str, Any]] = {}
        self._stats_revision = 0
        self._installed_extensions: set[str] = set()

    def _bump_idle(self) -> None:
        if self._idle_handle is not None:
            self._idle_handle.cancel()
            self._idle_handle = None
        try:
            loop = asyncio.get_running_loop()
            self._idle_handle = loop.call_later(_IDLE_CLOSE_S, lambda: asyncio.create_task(self.close()))
        except RuntimeError:
            pass

    def _migrate_legacy_sqlite(self, conn: Any) -> None:
        """One-time copy of tables from legacy SQLite data.db into DuckDB main schema."""
        legacy = data_paths.legacy_sqlite_path(self.agent_id)
        if not legacy.is_file():
            return
        marker = data_paths.agent_data_dir(self.agent_id) / ".sqlite-migrated"
        if marker.exists():
            return
        try:
            sq = sqlite3.connect(f"file:{legacy}?mode=ro", uri=True)
            tables = [
                row[0]
                for row in sq.execute(
                    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
                ).fetchall()
            ]
            for tbl in tables:
                cols_info = sq.execute(f"PRAGMA table_info({quote_ident(tbl)})").fetchall()
                if not cols_info:
                    continue
                col_defs = []
                for col in cols_info:
                    cname = quote_ident(str(col[1]))
                    ctype = str(col[2] or "VARCHAR").strip() or "VARCHAR"
                    col_defs.append(f"{cname} {ctype}")
                existing = conn.execute(
                    "SELECT 1 FROM information_schema.tables WHERE table_schema='main' AND table_name=?",
                    [tbl],
                ).fetchone()
                if existing:
                    continue
                conn.execute(f"CREATE TABLE {quote_ident(tbl)} ({', '.join(col_defs)})")
                rows = sq.execute(f"SELECT * FROM {quote_ident(tbl)}").fetchall()
                if rows:
                    placeholders = ", ".join("?" for _ in cols_info)
                    conn.executemany(f"INSERT INTO {quote_ident(tbl)} VALUES ({placeholders})", rows)
            sq.close()
            marker.write_text("1\n", encoding="utf-8")
        except Exception as exc:  # noqa: BLE001
            logger.warning("legacy sqlite migration skipped", agent_id=self.agent_id, error=str(exc))

    def _open_sync(self) -> None:
        if self._instance is not None:
            return
        folder = data_paths.agent_data_dir(self.agent_id)
        folder.mkdir(parents=True, exist_ok=True)
        tmp = data_paths.tmp_dir(self.agent_id)
        tmp.mkdir(parents=True, exist_ok=True)
        db_file = data_paths.db_path(self.agent_id)
        had_db = db_file.exists()

        cpus, mem_bytes = _box_limits()
        mem_mb = max(256, (mem_bytes // 4) // (1024 * 1024))
        config = {
            "threads": str(cpus),
            "memory_limit": f"{mem_mb}MB",
            "temp_directory": str(tmp),
            "preserve_insertion_order": "false",
        }
        instance = self._duckdb.connect(str(db_file), config=config)
        lanes = {
            "bot": instance.cursor(),
            "panel": instance.cursor(),
            "page": instance.cursor(),
        }
        bot_conn = lanes["bot"]
        bot_conn.execute(f"CREATE SCHEMA IF NOT EXISTS {DATA_RESULTS_SCHEMA}")
        if not had_db:
            self._migrate_legacy_sqlite(bot_conn)

        reserved: set[str] = set()
        try:
            for (kw,) in bot_conn.execute("SELECT keyword_name FROM duckdb_keywords()").fetchall():
                reserved.add(str(kw).lower())
        except Exception:  # noqa: BLE001
            pass

        self._instance = instance
        self._lanes = lanes
        self._reserved = reserved

    async def _ensure_open(self) -> None:
        if self._instance is None:
            async with self._open_lock:
                if self._instance is None:
                    loop = asyncio.get_running_loop()
                    await loop.run_in_executor(self._executor, self._open_sync)
        self._bump_idle()

    def _qualified(self, entry: _CatalogEntry) -> str:
        def part(name: str) -> str:
            return name if (_PLAIN_IDENT_RE.match(name) and name.lower() not in self._reserved) else quote_ident(name)

        prefix = f"{part(entry.catalog)}." if (entry.qualify_catalog or entry.catalog == "temp") else ""
        return f"{prefix}{part(entry.schema)}.{part(entry.name)}"

    def _run_sync(self, lane_name: str, fn, cancel_event: threading.Event | None = None, timeout_ms: int = DATA_LIMITS["sqlTimeoutMs"]):
        conn = self._lanes[lane_name]
        timer: threading.Timer | None = None
        timed_out = False

        def _interrupt() -> None:
            nonlocal timed_out
            timed_out = True
            try:
                conn.interrupt()
            except Exception:  # noqa: BLE001
                pass

        if timeout_ms and timeout_ms > 0:
            timer = threading.Timer(timeout_ms / 1000.0, _interrupt)
            timer.daemon = True
            timer.start()

        watch_stop = threading.Event()
        if cancel_event is not None:
            def _watch() -> None:
                while not watch_stop.wait(0.05):
                    if cancel_event.is_set():
                        try:
                            conn.interrupt()
                        except Exception:  # noqa: BLE001
                            pass
                        return

            watcher = threading.Thread(target=_watch, daemon=True)
            watcher.start()

        try:
            return fn(conn)
        except DataFailure:
            raise
        except Exception as exc:
            if cancel_event is not None and cancel_event.is_set():
                raise DataFailure(code="cancelled", message="The statement was cancelled.") from exc
            if timed_out:
                raise DataFailure(
                    code="timeout",
                    message=f"Statement exceeded {timeout_ms / 1000:.0f}s limit.",
                    retryable=True,
                ) from exc
            msg = str(exc)
            if "interrupt" in msg.lower():
                raise DataFailure(code="cancelled", message="The statement was interrupted.") from exc
            line_match = re.search(r"LINE (\d+):", msg)
            raise DataFailure(
                code="sql_error",
                message=msg,
                line=int(line_match.group(1)) if line_match else None,
            ) from exc
        finally:
            watch_stop.set()
            if timer is not None:
                timer.cancel()

    async def _exec(
        self,
        connection: str,
        fn,
        *,
        extensions: list[str] | None = None,
        timeout_ms: int = DATA_LIMITS["sqlTimeoutMs"],
        cancel_event: threading.Event | None = None,
    ):
        await self._ensure_open()
        lane = connection if connection in self._lane_locks else "bot"
        lock = self._lane_locks[lane]
        async with lock:
            # close() (idle timer, backup, delete_agent) may have run while this call waited for the lane.
            await self._ensure_open()
            if extensions:
                needed = [e for e in extensions if e not in self._installed_extensions]
                if needed:
                    def _load_ext(conn: Any) -> None:
                        for ext in needed:
                            try:
                                conn.execute(f"LOAD {ext}")
                            except Exception:
                                conn.execute(f"INSTALL {ext} FROM core")
                                conn.execute(f"LOAD {ext}")
                            self._installed_extensions.add(ext)

                    loop = asyncio.get_running_loop()
                    await loop.run_in_executor(self._executor, lambda: self._run_sync(lane, _load_ext, cancel_event, 300_000))

            loop = asyncio.get_running_loop()
            return await loop.run_in_executor(self._executor, lambda: self._run_sync(lane, fn, cancel_event, timeout_ms))

    def _read_cursor(self, conn: Any, sql: str, max_rows: int | None = None, params: Any = None) -> dict[str, Any]:
        started = time.monotonic()
        res = conn.execute(sql, params) if params is not None else conn.execute(sql)
        desc = res.description or []
        columns = [{"name": str(d[0]), "type": str(d[1]) if len(d) > 1 and d[1] else "VARCHAR"} for d in desc]

        # DuckDB CREATE/INSERT returns count in row or empty description
        if max_rows is not None and desc:
            fetched = res.fetchmany(max_rows + 1)
            truncated = len(fetched) > max_rows
            raw_rows = fetched[:max_rows]
            # For exact total count on limited reads when not streaming infinite:
            row_count = len(raw_rows) if not truncated else len(fetched)
        else:
            raw_rows = res.fetchall() if desc else []
            row_count = len(raw_rows)
            truncated = False

        rows = [[_cell_json(cell) for cell in r] for r in raw_rows]
        if not desc:
            self._stats_cache.clear()
            self._stats_revision += 1
        return {
            "columns": columns,
            "rows": rows,
            "rowCount": row_count,
            "truncated": truncated,
            "elapsedMs": round((time.monotonic() - started) * 1000),
        }

    async def check_agent_sql(self, sql: str, *, connection: str = "bot") -> None:
        """Refuse agent SQL that reads files, URLs or external readers (allow-list via DuckDB's parser)."""
        target = inspectable_select(sql)
        if target is None:
            return

        def _do(conn: Any) -> None:
            check_page_query_ast(conn, target, page=False)

        await self._exec(connection, _do)

    async def run(
        self,
        sql: str,
        *,
        connection: str = "bot",
        max_rows: int | None = None,
        extensions: list[str] | None = None,
        timeout_ms: int = DATA_LIMITS["sqlTimeoutMs"],
        cancel_event: threading.Event | None = None,
    ) -> dict[str, Any]:
        def _do(conn: Any) -> dict[str, Any]:
            cls_check = sql.lstrip().upper()
            out = self._read_cursor(conn, sql, max_rows=max_rows)
            if not cls_check.startswith(("SELECT", "WITH", "FROM", "PIVOT", "UNPIVOT", "VALUES", "SUMMARIZE", "DESCRIBE", "SHOW", "EXPLAIN")):
                self._stats_cache.clear()
                self._stats_revision += 1
            return out

        return await self._exec(
            connection,
            _do,
            extensions=extensions,
            timeout_ms=timeout_ms,
            cancel_event=cancel_event,
        )

    async def page_query(
        self,
        sql: str,
        params: list[Any] | dict[str, Any] | None = None,
        *,
        max_rows: int = 2000,
        timeout_ms: int = 60_000,
    ) -> dict[str, Any]:
        def _do(conn: Any) -> dict[str, Any]:
            try:
                conn.execute("ROLLBACK")
            except Exception:  # noqa: BLE001
                pass
            conn.execute("BEGIN TRANSACTION READ ONLY")
            try:
                check_page_query_ast(conn, sql)
                return self._read_cursor(conn, sql, max_rows=max_rows, params=params)
            finally:
                try:
                    conn.execute("ROLLBACK")
                except Exception:  # noqa: BLE001
                    pass

        return await self._exec("page", _do, timeout_ms=timeout_ms)

    async def materialise(
        self,
        sql: str,
        name: str,
        *,
        connection: str = "bot",
        timeout_ms: int = DATA_LIMITS["sqlTimeoutMs"],
        cancel_event: threading.Event | None = None,
    ) -> dict[str, Any]:
        if not _RESULT_NAME_RE.match(name):
            raise DataFailure(code="invalid_input", message=f'Result name "{name}" must be a plain identifier.')
        table = f"{DATA_RESULTS_SCHEMA}.{name}"
        _, first_semi = single_statement(sql)
        body = sql[:first_semi].strip()
        create_sql = f"CREATE OR REPLACE TABLE {table} AS {body}"

        def _do(conn: Any) -> dict[str, Any]:
            started = time.monotonic()
            res = conn.execute(create_sql)
            cnt_row = res.fetchone()
            count_val = int(cnt_row[0]) if cnt_row and cnt_row[0] is not None else None
            if count_val is None:
                count_val = int(conn.execute(f"SELECT count(*) FROM {table}").fetchone()[0])
            described = conn.execute(f"DESCRIBE {table}").fetchall()
            columns = [{"name": str(r[0]), "type": str(r[1])} for r in described]
            self._stats_cache.clear()
            self._stats_revision += 1
            return {
                "table": table,
                "columns": columns,
                "rowCount": count_val,
                "elapsedMs": round((time.monotonic() - started) * 1000),
            }

        return await self._exec(connection, _do, timeout_ms=timeout_ms, cancel_event=cancel_event)

    def clear_stats_cache(self) -> None:
        self._stats_cache.clear()
        self._stats_revision += 1

    async def prune_results(self, keep: set[str], newest: int, connection: str = "bot") -> None:
        """Drop `q_<n>` scratch results older than the newest `newest`, except those a card still shows."""
        res = await self.run(
            f"SELECT table_name FROM information_schema.tables WHERE table_schema = '{DATA_RESULTS_SCHEMA}'",
            connection=connection,
        )
        numbered = sorted(
            (int(str(r[0])[2:]), str(r[0])) for r in res["rows"] if re.fullmatch(r"q_\d+", str(r[0]))
        )
        for _, name in numbered[: max(0, len(numbered) - newest)]:
            if name not in keep:
                await self.drop_result(name, connection)

    async def drop_result(self, name: str, connection: str = "bot") -> None:
        if not _RESULT_NAME_RE.match(name):
            return
        await self.run(f"DROP TABLE IF EXISTS {DATA_RESULTS_SCHEMA}.{name}", connection=connection)

    async def _catalog(self, connection: str = "panel", include_temp: bool = False) -> list[_CatalogEntry]:
        cond = "(table_catalog = current_database() OR table_catalog = 'temp')" if include_temp else "table_catalog = current_database()"
        sql = (
            f"SELECT table_catalog, table_schema, table_name, table_type FROM information_schema.tables "
            f"WHERE {cond} AND table_schema NOT IN ('information_schema', 'pg_catalog') "
            f"ORDER BY table_schema, table_name"
        )
        res = await self.run(sql, connection=connection)
        return [_CatalogEntry(catalog=str(r[0]), schema=str(r[1]), name=str(r[2]), table_type=str(r[3])) for r in res["rows"]]

    async def _lookup(self, name: str, connection: str = "panel") -> _CatalogEntry:
        parts = table_identifier_parts(name)
        if parts is None:
            parts = [p.strip() for p in name.strip().split(".") if p.strip()]
        if not parts:
            raise DataFailure(code="invalid_input", message="A table name is required.")
        if len(parts) > 3:
            raise DataFailure(code="invalid_input", message="A table name has at most three parts.")

        table = parts[-1]
        schema = parts[-2] if len(parts) > 1 else None
        catalog = parts[0] if len(parts) == 3 else None

        entries = await self._catalog(connection, include_temp=True)
        scoped = entries if catalog is None else [e for e in entries if e.catalog.lower() == catalog.lower()]
        if schema is not None:
            scoped = [e for e in scoped if e.schema.lower() == schema.lower()]

        def rank(e: _CatalogEntry) -> int:
            return 0 if e.schema == "main" else (1 if e.schema == DATA_RESULTS_SCHEMA else 2)

        exact = sorted([e for e in scoped if e.name == table], key=rank)
        folded = sorted([e for e in scoped if e.name.lower() == table.lower()], key=rank)
        temp_match = next((e for e in folded if e.catalog == "temp"), None)
        found = temp_match or (exact[0] if exact else (folded[0] if folded else None))
        if found is not None:
            return _CatalogEntry(
                catalog=found.catalog,
                schema=found.schema,
                name=found.name,
                table_type=found.table_type,
                qualify_catalog=catalog is not None,
            )
        raise DataFailure(
            code="table_not_found",
            message=f"Table {name.strip()} does not exist.",
            candidates=_close_names(table, [e.display_name for e in entries]),
        )

    async def resolve_table(self, name: str, connection: str = "panel") -> str:
        entry = await self._lookup(name, connection)
        return self._qualified(entry)

    async def _columns_of(
        self,
        connection: str,
        relation: str,
        timeout_ms: int = DATA_LIMITS["sqlTimeoutMs"],
        cancel_event: threading.Event | None = None,
    ) -> list[dict[str, Any]]:
        sql = f"DESCRIBE SELECT * FROM {relation}" if relation.startswith("(") else f"DESCRIBE {relation}"
        res = await self.run(sql, connection=connection, timeout_ms=timeout_ms, cancel_event=cancel_event)
        return [{"name": str(r[0]), "type": str(r[1])} for r in res["rows"]]

    async def _aggregate_columns(
        self,
        connection: str,
        relation: str,
        columns: list[dict[str, Any]],
        timeout_ms: int = DATA_LIMITS["sqlTimeoutMs"],
        cancel_event: threading.Event | None = None,
    ) -> tuple[int, list[dict[str, Any]]]:
        cnt_res = await self.run(f"SELECT count(*) FROM {relation}", connection=connection, timeout_ms=timeout_ms, cancel_event=cancel_event)
        row_count = int(cnt_res["rows"][0][0]) if cnt_res["rows"] else 0
        enriched = [dict(c) for c in columns]
        if not enriched:
            return row_count, enriched

        null_exprs = ", ".join(
            f"count({quote_ident(c['name'])}), approx_count_distinct({quote_ident(c['name'])})" for c in enriched
        )
        null_res = await self.run(f"SELECT {null_exprs} FROM {relation}", connection=connection, timeout_ms=timeout_ms, cancel_event=cancel_event)
        null_row = null_res["rows"][0] if null_res["rows"] else []
        for idx, col in enumerate(enriched):
            non_null = int(null_row[idx * 2]) if idx * 2 < len(null_row) and null_row[idx * 2] is not None else 0
            approx = int(null_row[idx * 2 + 1]) if idx * 2 + 1 < len(null_row) and null_row[idx * 2 + 1] is not None else 0
            col["nullPct"] = round(((row_count - non_null) / row_count) * 1000) / 10 if row_count else 0.0
            col["approxUnique"] = approx

        comparable = [c for c in enriched if _COMPARABLE_RE.match(str(c["type"]))]
        if comparable:
            range_exprs = ", ".join(
                f"CAST(min({quote_ident(c['name'])}) AS VARCHAR), CAST(max({quote_ident(c['name'])}) AS VARCHAR)"
                for c in comparable
            )
            range_res = await self.run(f"SELECT {range_exprs} FROM {relation}", connection=connection, timeout_ms=timeout_ms, cancel_event=cancel_event)
            range_row = range_res["rows"][0] if range_res["rows"] else []
            for idx, col in enumerate(comparable):
                col["min"] = range_row[idx * 2] if idx * 2 < len(range_row) else None
                col["max"] = range_row[idx * 2 + 1] if idx * 2 + 1 < len(range_row) else None

        return row_count, enriched

    async def describe(
        self,
        target: str,
        *,
        connection: str = "bot",
        timeout_ms: int = DATA_LIMITS["sqlTimeoutMs"],
        cancel_event: threading.Event | None = None,
    ) -> dict[str, Any]:
        text = target.strip().rstrip(";").strip()
        is_display_name = (
            bool(re.match(r'^[\w."$ -]+$', text))
            and not re.search(r"\s(?:from|select|with|values)\s", text, re.IGNORECASE)
            and not re.match(r"^(?:select|with|from|values|pivot|unpivot|show|describe)\b", text, re.IGNORECASE)
        )
        if table_identifier_parts(text) is not None or is_display_name:
            relation = await self.resolve_table(text, connection)
        else:
            relation = f"({text}) AS described_target"

        all_cols = await self._columns_of(connection, relation, timeout_ms, cancel_event)
        profiled = all_cols[: DATA_LIMITS["describeColumnsMax"]]
        row_count, enriched = await self._aggregate_columns(connection, relation, profiled, timeout_ms, cancel_event)
        if enriched:
            sample_exprs = ", ".join(
                f"list(DISTINCT CAST({quote_ident(c['name'])} AS VARCHAR)) "
                f"FILTER (WHERE {quote_ident(c['name'])} IS NOT NULL)[1:{DATA_LIMITS['sampleValues']}]"
                for c in enriched
            )
            s_sql = f"SELECT {sample_exprs} FROM (SELECT * FROM {relation} LIMIT {_SAMPLE_SCAN_ROWS})"
            s_res = await self.run(s_sql, connection=connection, timeout_ms=timeout_ms, cancel_event=cancel_event)
            s_row = s_res["rows"][0] if s_res["rows"] else []
            for idx, col in enumerate(enriched):
                raw_val = s_row[idx] if idx < len(s_row) else None
                values: list[str] = []
                if isinstance(raw_val, list):
                    values = [str(v)[: DATA_LIMITS["sampleChars"]] for v in raw_val]
                elif isinstance(raw_val, str):
                    # DuckDB list converted by _cell_json fallback
                    import ast

                    try:
                        parsed = ast.literal_eval(raw_val)
                        if isinstance(parsed, list):
                            values = [str(v)[: DATA_LIMITS["sampleChars"]] for v in parsed]
                    except Exception:  # noqa: BLE001
                        values = [raw_val[: DATA_LIMITS["sampleChars"]]]
                col["sample"] = values

        return {"rowCount": row_count, "columns": enriched + all_cols[DATA_LIMITS["describeColumnsMax"] :]}

    async def stats(self, table: str) -> dict[str, Any]:
        rev = self._stats_revision
        entry = await self._lookup(table, "panel")
        relation = self._qualified(entry)
        cnt_res = await self.run(f"SELECT count(*) FROM {relation}", connection="panel")
        row_count = int(cnt_res["rows"][0][0]) if cnt_res["rows"] else 0
        key = f"{relation}\x00{row_count}"
        cacheable = entry.table_type != "VIEW"
        if cacheable and key in self._stats_cache:
            return self._stats_cache[key]

        cols = await self._columns_of("panel", relation)
        total, enriched = await self._aggregate_columns("panel", relation, cols)
        payload = {"table": entry.display_name, "rowCount": total, "columns": enriched}
        if cacheable and rev == self._stats_revision:
            if len(self._stats_cache) >= _STATS_CACHE_MAX:
                self._stats_cache.clear()
            self._stats_cache[key] = payload
        return payload

    async def histogram(self, table: str, column: str, bins: int = _HISTOGRAM_BINS) -> dict[str, Any]:
        entry = await self._lookup(table, "panel")
        relation = self._qualified(entry)
        cols = await self._columns_of("panel", relation)
        found = next((c for c in cols if c["name"] == column), None) or next(
            (c for c in cols if c["name"].lower() == column.lower()), None
        )
        if found is None:
            raise DataFailure(
                code="invalid_input",
                message=f'Column "{column}" is not in {entry.display_name}.',
                candidates=_close_names(column, [c["name"] for c in cols]),
            )
        bins_count = max(1, min(200, int(bins)))
        col_ident = quote_ident(found["name"])
        is_num = bool(_NUMERIC_RE.match(found["type"]))
        is_temp = not is_num and bool(_TEMPORAL_RE.match(found["type"]))
        out_bins: list[dict[str, Any]] = []

        if is_num or is_temp:
            src_col = f"hist_src.{col_ident}"
            val_expr = f"CAST({src_col} AS DOUBLE)" if is_num else f"epoch(CAST({src_col} AS TIMESTAMP))"
            finite = f"isfinite({val_expr})"
            sql = (
                f"WITH hist_range AS (SELECT min({val_expr}) AS lo, max({val_expr}) AS hi FROM {relation} AS hist_src WHERE {finite}) "
                f"SELECT LEAST(coalesce(floor(({val_expr} - hist_range.lo) / nullif(hist_range.hi - hist_range.lo, 0) * {bins_count}), 0), {bins_count - 1})::INTEGER AS bin, "
                f"count(*) AS n, min(hist_range.lo), min(hist_range.hi) "
                f"FROM {relation} AS hist_src, hist_range WHERE {finite} GROUP BY 1 ORDER BY bin"
            )
            rows = (await self.run(sql, connection="panel"))["rows"]
            if rows:
                lo = float(rows[0][2])
                hi = float(rows[0][3])
                width = (hi - lo) / bins_count
                counts = {int(r[0]): int(r[1]) for r in rows if r[0] is not None}
                shown = bins_count if width else 1
                is_date_only = found["type"].upper().startswith("DATE")
                for i in range(shown):
                    start = lo + i * width
                    if is_temp:
                        lbl = _format_epoch(start, is_date_only)
                    elif width:
                        lbl = f"{_format_number(start)} – {_format_number(start + width)}"
                    else:
                        lbl = _format_number(lo)
                    out_bins.append({"label": lbl, "count": counts.get(i, 0)})
        else:
            sql = f"SELECT CAST({col_ident} AS VARCHAR) AS v, count(*) AS n FROM {relation} WHERE {col_ident} IS NOT NULL GROUP BY 1 ORDER BY n DESC, v LIMIT {bins_count}"
            rows = (await self.run(sql, connection="panel"))["rows"]
            max_lbl = 2 * DATA_LIMITS["sampleChars"]
            out_bins = [{"label": str(r[0])[:max_lbl], "count": int(r[1])} for r in rows]

        return {"table": entry.display_name, "column": found["name"], "bins": out_bins}

    async def page(
        self,
        target: str,
        *,
        offset: int = 0,
        limit: int = DATA_LIMITS["pageSize"],
        sort: dict[str, str] | None = None,
        filter_text: str | None = None,
        filter_column: str | None = None,
    ) -> dict[str, Any]:
        entry = await self._lookup(target, "panel")
        relation = self._qualified(entry)
        columns = await self._columns_of("panel", relation)
        safe_offset = max(0, int(offset))
        safe_limit = max(1, min(_PAGE_LIMIT_MAX, int(limit)))

        if filter_column is not None:
            filter_cols = [c for c in columns if c["name"] == filter_column]
            if not filter_cols:
                raise DataFailure(
                    code="invalid_input",
                    message=f'Cannot filter by "{filter_column}": not a column of {entry.display_name}.',
                    candidates=_close_names(filter_column, [c["name"] for c in columns]),
                )
        else:
            filter_cols = columns

        needle = (filter_text or "").strip()
        where = ""
        if needle and filter_cols:
            pat = quote_literal(_like_pattern(needle))
            clauses = [f"CAST({quote_ident(c['name'])} AS VARCHAR) ILIKE {pat} ESCAPE '\\'" for c in filter_cols]
            where = " WHERE " + " OR ".join(clauses)

        order_parts: list[str] = []
        if sort and sort.get("column"):
            scol = next((c for c in columns if c["name"] == sort["column"]), None) or next(
                (c for c in columns if c["name"].lower() == sort["column"].lower()), None
            )
            if scol is None:
                raise DataFailure(
                    code="invalid_input",
                    message=f'Cannot sort by "{sort["column"]}": not a column of {entry.display_name}.',
                    candidates=_close_names(sort["column"], [c["name"] for c in columns]),
                )
            direction = "DESC" if sort.get("direction") == "desc" else "ASC"
            order_parts.append(f"{quote_ident(scol['name'])} {direction} NULLS LAST")
        if entry.table_type != "VIEW":
            order_parts.append("rowid")
        order_by = (" ORDER BY " + ", ".join(order_parts)) if order_parts else ""

        def _do(conn: Any) -> dict[str, Any]:
            total = int(conn.execute(f"SELECT count(*) FROM {relation}{where}").fetchone()[0])
            page_res = self._read_cursor(conn, f"SELECT * FROM {relation}{where}{order_by} LIMIT {safe_limit} OFFSET {safe_offset}")
            return {
                "columns": columns,
                "rows": page_res["rows"],
                "rowCount": total,
                "offset": safe_offset,
            }

        return await self._exec("panel", _do)

    async def list_tables(self) -> list[dict[str, Any]]:
        entries = [e for e in await self._catalog("panel") if e.schema != DATA_RESULTS_SCHEMA]
        if not entries:
            return []

        def _do(conn: Any) -> list[dict[str, Any]]:
            col_rows = conn.execute(
                "SELECT table_schema, table_name, column_name, data_type FROM information_schema.columns "
                "WHERE table_catalog = current_database() ORDER BY table_schema, table_name, ordinal_position"
            ).fetchall()
            by_table: dict[tuple[str, str], list[dict[str, str]]] = {}
            for schema, tname, cname, dtype in col_rows:
                by_table.setdefault((str(schema), str(tname)), []).append({"name": str(cname), "type": str(dtype)})

            out: list[dict[str, Any]] = []
            for entry in entries:
                qualified = self._qualified(entry)
                try:
                    cnt = int(conn.execute(f"SELECT count(*) FROM {qualified}").fetchone()[0])
                except Exception as exc:  # noqa: BLE001
                    # A view over a deleted file (or a slow one) must not take the whole panel down.
                    if entry.table_type != "VIEW" and "interrupt" in str(exc).lower():
                        raise
                    cnt = 0
                sql_name = qualified[len("main.") :] if entry.schema == "main" and qualified.startswith("main.") else qualified
                out.append({
                    "name": entry.display_name,
                    "sqlName": sql_name,
                    "rowCount": cnt,
                    "columns": by_table.get((entry.schema, entry.name), []),
                })
            return out

        return await self._exec("panel", _do)

    def interrupt(self, connection: str) -> None:
        conn = self._lanes.get(connection)
        if conn is not None:
            try:
                conn.interrupt()
            except Exception:  # noqa: BLE001
                pass

    def _close_sync(self) -> None:
        if self._idle_handle is not None:
            self._idle_handle.cancel()
            self._idle_handle = None
        for conn in self._lanes.values():
            try:
                conn.interrupt()
            except Exception:  # noqa: BLE001
                pass
            try:
                conn.close()
            except Exception:  # noqa: BLE001
                pass
        self._lanes.clear()
        if self._instance is not None:
            try:
                self._instance.close()
            except Exception:  # noqa: BLE001
                pass
            self._instance = None
        self._stats_cache.clear()
        self._installed_extensions.clear()

    async def close(self) -> None:
        async with self._open_lock:
            if self._instance is None:
                return
            for lock in self._lane_locks.values():
                await lock.acquire()
            try:
                loop = asyncio.get_running_loop()
                await loop.run_in_executor(self._executor, self._close_sync)
            finally:
                for lock in self._lane_locks.values():
                    lock.release()


class DataEngine:
    """Registry managing per-agent DuckDB databases across the process lifecycle."""

    def __init__(self) -> None:
        self._dbs: dict[int, AgentDatabase] = {}
        self._executor = ThreadPoolExecutor(max_workers=4, thread_name_prefix="duckdb")
        self._duckdb_mod: Any = None
        self._unavailable_reason: str | None = None

    def unavailable(self) -> str | None:
        if self._duckdb_mod is not None:
            return None
        if self._unavailable_reason is not None:
            return self._unavailable_reason
        try:
            import duckdb  # noqa: PLC0415

            self._duckdb_mod = duckdb
            return None
        except Exception as exc:  # noqa: BLE001
            self._unavailable_reason = f"DuckDB could not load: {exc}"
            return self._unavailable_reason

    def for_agent(self, agent_id: int) -> AgentDatabase:
        err = self.unavailable()
        if err is not None:
            raise DataFailure(code="engine_unavailable", message=err)
        aid = int(agent_id)
        db = self._dbs.get(aid)
        if db is None:
            db = AgentDatabase(aid, self._duckdb_mod, self._executor)
            self._dbs[aid] = db
        return db

    async def release_all(self) -> None:
        """Flush WALs and close all open DuckDB handles before backups."""
        for db in list(self._dbs.values()):
            await db.close()

    async def close_all(self) -> None:
        dbs = list(self._dbs.values())
        self._dbs.clear()
        for db in dbs:
            await db.close()

    async def delete_agent_handle(self, agent_id: int) -> None:
        """Close and forget the agent's open database and sheet without touching its files."""
        aid = int(agent_id)
        db = self._dbs.pop(aid, None)
        data_sheets.drop_agent(aid)
        if db is not None:
            await db.close()

    async def delete_agent(self, agent_id: int) -> None:
        aid = int(agent_id)
        db = self._dbs.pop(aid, None)
        data_sheets.drop_agent(aid)
        if db is not None:
            await db.close()
        folder = data_paths.agent_data_dir(aid)
        for target in (data_paths.db_path(aid), Path(str(data_paths.db_path(aid)) + ".wal"), data_paths.sheet_path(aid), data_paths.tmp_dir(aid)):
            if target.is_dir():
                shutil.rmtree(target, ignore_errors=True)
            else:
                target.unlink(missing_ok=True)
        # Also remove legacy folder files if present
        for legacy in (data_paths.legacy_sqlite_path(aid), data_paths.legacy_queries_path(aid)):
            legacy.unlink(missing_ok=True)
        _ = folder


data_engine = DataEngine()


async def _drop_sheet_result(agent_id: int, result_name: str) -> None:
    if data_engine.unavailable() is None:
        await data_engine.for_agent(agent_id).drop_result(result_name)


data_sheets.set_drop_handler(_drop_sheet_result)

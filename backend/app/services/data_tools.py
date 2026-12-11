"""Shared tool runner and panel actions: data_load, data_describe, data_sql, data_show, data_export."""

import asyncio
import json
import os
import re
import threading
import time
import urllib.parse
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from uuid import uuid4

from app.services import data_paths
from app.services.data_charts import compile_chart
from app.services.data_sql import gate_sql, query_relation, quote_ident, quote_literal, table_identifier_parts
from app.services.data_types import DATA_LIMITS, DATA_RESULTS_SCHEMA, DATA_TOOL_NAMES, DataFailure
from app.services.data_vega import render_chart_png, render_chart_svg, validate_vega_lite

_IDENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,62}$")
_CARD_ID_RE = re.compile(r"^c_[0-9]+$")
_GLOB_RE = re.compile(r"[*?[\]]")
_COMPRESSION_RE = re.compile(r"\.(gz|zst|zstd|bz2)$", re.IGNORECASE)
_DATABASE_TABLES_MAX = 25
_CELL_CHARS_MAX = 2000

_SUPPORTED_KINDS = frozenset({"auto", "csv", "tsv", "parquet", "json", "xlsx", "sqlite", "folder", "url", "postgres", "mysql", "gsheet"})
_SUPPORTED_EXPORT_FORMATS = frozenset({"csv", "parquet", "xlsx", "png", "svg"})
_OUTPUT_TOO_LARGE_HINT = "Aggregate or filter in SQL (GROUP BY, date_trunc, LIMIT) so the chart draws fewer marks."


def result_relation(name: str) -> str:
    return f"{DATA_RESULTS_SCHEMA}.{quote_ident(name)}"


def table_name_from(stem: str) -> str:
    name = re.sub(r"[^a-z0-9_]+", "_", stem.lower()).strip("_")[:63]
    if not name:
        name = "data"
    if not re.match(r"^[a-z_]", name):
        name = f"t_{name}"[:63]
    return name


def strip_credentials(source: str) -> str:
    dsn = re.sub(r"\b(password|passwd|pwd|sslpassword)\s*=\s*('[^']*'|\S+)", r"\1=***", source, flags=re.IGNORECASE)
    try:
        parsed = urllib.parse.urlsplit(dsn)
        if parsed.scheme and parsed.netloc:
            host_part = parsed.hostname or ""
            if ":" in host_part and not host_part.startswith("["):
                host_part = f"[{host_part}]"
            port_part = f":{parsed.port}" if parsed.port else ""
            user_part = f"{parsed.username}@" if parsed.username else ""
            qs = urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)
            redacted_qs = [
                (k, "***" if re.search(r"token|key|secret|password|passwd|pwd|sig|signature|credential|auth|^x-amz-", k, re.IGNORECASE) else v)
                for k, v in qs
            ]
            new_query = urllib.parse.urlencode(redacted_qs)
            return urllib.parse.urlunsplit((parsed.scheme, f"{user_part}{host_part}{port_part}", parsed.path, new_query, parsed.fragment))
    except Exception:  # noqa: BLE001
        pass
    return re.sub(r"://([^/@:]+):[^@/]*@", r"://\1@", dsn)


def bound_rows(rows: list[list[Any]], max_rows: int, max_bytes: int) -> tuple[list[list[Any]], bool]:
    truncated = len(rows) > max_rows
    kept: list[list[Any]] = []
    for row in rows[:max_rows]:
        out_row: list[Any] = []
        for cell in row:
            if isinstance(cell, str) and len(cell) > _CELL_CHARS_MAX:
                out_row.append(cell[:_CELL_CHARS_MAX] + "…")
                truncated = True
            else:
                out_row.append(cell)
        kept.append(out_row)

    while kept and len(json.dumps(kept, ensure_ascii=False).encode("utf-8")) > max_bytes:
        drop = max(1, (len(kept) + 9) // 10)
        kept = kept[: max(0, len(kept) - drop)]
        truncated = True
    return kept, truncated


def bound_columns(columns: list[dict[str, Any]], max_bytes: int, columns_max: int = DATA_LIMITS["describeColumnsMax"]) -> tuple[list[dict[str, Any]], bool]:
    truncated = len(columns) > columns_max
    if truncated:
        kept = [{"name": c["name"], "type": c["type"]} for c in columns]
    else:
        kept = []
        for c in columns:
            copy_col = dict(c)
            if isinstance(copy_col.get("sample"), list):
                copy_col["sample"] = [str(v)[: DATA_LIMITS["sampleChars"]] + ("…" if len(str(v)) > DATA_LIMITS["sampleChars"] else "") for v in copy_col["sample"][: DATA_LIMITS["sampleValues"]]]
            kept.append(copy_col)

    def size() -> int:
        return len(json.dumps(kept, ensure_ascii=False).encode("utf-8"))

    if size() > max_bytes:
        kept = [{k: v for k, v in c.items() if k != "sample"} for c in kept]
        truncated = True
    if size() > max_bytes:
        kept = [{k: v for k, v in c.items() if k not in ("min", "max")} for c in kept]
    if size() > max_bytes:
        kept = [{"name": c["name"], "type": c["type"]} for c in kept]
    while kept and size() > max_bytes:
        drop = max(1, (len(kept) + 9) // 10)
        kept = kept[: max(0, len(kept) - drop)]
    return kept, truncated


def _hint_for(message: str, sql: str | None) -> str | None:
    if "Parser Error" in message and sql and re.search(r'"[^"]*\s[^"]*"', sql) and "syntax error at or near" in message:
        return "Double quotes name identifiers; strings take single quotes."
    if "Referenced column" in message or "does not have a column named" in message:
        return "Check column names with data_describe."
    if "Catalog Error" in message and "does not exist" in message:
        return "SHOW TABLES lists what is loaded; data_load adds a file or URL."
    if "No function matches" in message or "Could not choose a best candidate" in message:
        return "Cast the argument: col::DOUBLE or try_cast(col AS DATE)."
    if "Conversion Error" in message:
        return "Use try_cast(...) in the query, or all_varchar when loading."
    return None


def to_data_failure(exc: Exception, sql: str | None = None, cancelled: bool = False) -> DataFailure:
    if isinstance(exc, DataFailure):
        if sql and exc.sql is None:
            exc.sql = sql
        return exc
    msg = str(exc)
    if cancelled or "interrupt" in msg.lower():
        return DataFailure(code="cancelled", message="The statement was cancelled.", sql=sql)
    if "timeout" in msg.lower() or "timed out" in msg.lower():
        return DataFailure(code="timeout", message=msg, retryable=True, sql=sql)
    line_m = re.search(r"LINE (\d+):", msg)
    return DataFailure(
        code="sql_error",
        message=msg,
        sql=sql,
        line=int(line_m.group(1)) if line_m else None,
        hint=_hint_for(msg, sql),
    )


@dataclass
class DataContext:
    agent_id: int
    database: Any
    sheet: Any
    cwd: str | Path | None = None
    connection: str = "bot"
    by: str = "bot"
    cancel_event: threading.Event = field(default_factory=threading.Event)

    def export_roots(self) -> list[str]:
        return data_paths.export_roots_for(self.agent_id, self.cwd)


# Per-sheet active card runs for aborting superseded/cancelled show operations.
_active_runs: dict[int, dict[str, threading.Event]] = {}


def cancel_card_run(agent_id: int, card_id: str) -> None:
    runs = _active_runs.get(int(agent_id))
    if runs and card_id in runs:
        runs[card_id].set()


def _reader_for(ext: str, kind: str | None) -> str | None:
    if kind and kind not in ("auto", "folder", "url", "gsheet", "postgres", "mysql"):
        return kind
    mapping = {
        ".csv": "csv",
        ".txt": "csv",
        ".tsv": "tsv",
        ".tab": "tsv",
        ".json": "json",
        ".ndjson": "json",
        ".jsonl": "json",
        ".parquet": "parquet",
        ".pq": "parquet",
        ".xlsx": "xlsx",
        ".db": "sqlite",
        ".sqlite": "sqlite",
        ".sqlite3": "sqlite",
    }
    return mapping.get(ext.lower())


def _ext_without_compression(path_str: str) -> str:
    stripped = _COMPRESSION_RE.sub("", path_str)
    return Path(stripped).suffix


def _stem_without_compression(path_str: str) -> str:
    stripped = _COMPRESSION_RE.sub("", path_str)
    return Path(stripped).stem


def _csv_options(options: dict[str, Any] | None, extra: dict[str, str] | None = None) -> str:
    opts = dict(options or {})
    parts: list[str] = []
    if opts.get("header") is not None:
        parts.append(f"header={'true' if opts['header'] else 'false'}")
    if opts.get("delimiter") is not None:
        parts.append(f"delim={quote_literal(str(opts['delimiter']))}")
    if opts.get("union_by_name") is not None:
        parts.append(f"union_by_name={'true' if opts['union_by_name'] else 'false'}")
    if opts.get("all_varchar") is not None:
        parts.append(f"all_varchar={'true' if opts['all_varchar'] else 'false'}")
    if opts.get("ignore_errors") is not None:
        parts.append(f"ignore_errors={'true' if opts['ignore_errors'] else 'false'}")
    if opts.get("sample_size") is not None:
        parts.append(f"sample_size={int(opts['sample_size'])}")
    for k, v in (extra or {}).items():
        if not any(p.startswith(f"{k}=") for p in parts):
            parts.append(f"{k}={v}")
    return (", " + ", ".join(parts)) if parts else ""


def _reader_expr(reader: str, target: str | list[str], args: dict[str, Any], many: bool, filename: str | bool = True) -> str:
    path_expr = "[" + ", ".join(quote_literal(t) for t in target) + "]" if isinstance(target, list) else quote_literal(target)
    file_col = quote_literal(filename) if isinstance(filename, str) else ("true" if filename else "false")
    multi = {"union_by_name": "true", "filename": file_col} if many else {}
    opts = args.get("options") or {}
    if reader == "csv":
        return f"read_csv({path_expr}{_csv_options(opts, multi)})"
    if reader == "tsv":
        merged = {**opts, "delimiter": opts.get("delimiter") or "\t"}
        return f"read_csv({path_expr}{_csv_options(merged, multi)})"
    if reader == "json":
        suffix = (f", union_by_name=true, filename={file_col}" if many else "") + (", ignore_errors=true" if opts.get("ignore_errors") else "")
        return f"read_json_auto({path_expr}{suffix})"
    if reader == "parquet":
        return f"read_parquet({path_expr}{f', union_by_name=true, filename={file_col}' if many else ''})"
    if reader == "xlsx":
        parts = [path_expr]
        if args.get("sheet"):
            parts.append(f"sheet={quote_literal(str(args['sheet']))}")
        if opts.get("header") is not None:
            parts.append(f"header={'true' if opts['header'] else 'false'}")
        if opts.get("all_varchar") is not None:
            parts.append(f"all_varchar={'true' if opts['all_varchar'] else 'false'}")
        return f"read_xlsx({', '.join(parts)})"
    raise DataFailure(code="source_unsupported", message=f"Unsupported reader: {reader}")


def _plan_load(args: dict[str, Any], cwd: str | Path | None) -> list[dict[str, Any]]:
    source = str(args.get("source") or "").strip()
    kind = args.get("kind") or "auto"
    sheet = args.get("sheet")
    name = args.get("name")
    if not source:
        raise DataFailure(code="invalid_input", message="source is required.")
    if kind not in _SUPPORTED_KINDS:
        raise DataFailure(code="invalid_input", message=f"Unsupported kind: {kind}")

    warnings: list[str] = []
    gsheet_m = re.match(r"^https?://docs\.google\.com/spreadsheets/d/([A-Za-z0-9_-]+)", source)
    if kind == "gsheet" or (kind == "auto" and gsheet_m):
        if not gsheet_m:
            raise DataFailure(code="source_unsupported", message="Google Sheets URL must look like https://docs.google.com/spreadsheets/d/<id>/...")
        gid_m = re.search(r"[?#&]gid=(\d+)", source)
        gid = gid_m.group(1) if gid_m else (str(sheet) if isinstance(sheet, str) and sheet.isdigit() else None)
        export_url = f"https://docs.google.com/spreadsheets/d/{gsheet_m.group(1)}/export?format=csv" + (f"&gid={gid}" if gid else "")
        warnings.append("Loaded via public Google Sheet CSV export; link sharing must be enabled.")
        return [{
            "kind": "gsheet",
            "source": strip_credentials(source),
            "stem": name or "sheet",
            "reader": f"read_csv({quote_literal(export_url)}{_csv_options(args.get('options'))})",
            "extensions": ["httpfs"],
            "warnings": warnings,
        }]

    db_m = re.match(r"^(postgres(?:ql)?|mysql)://", source, re.IGNORECASE)
    if kind in ("postgres", "mysql") or (kind == "auto" and db_m):
        db_type = "mysql" if (kind == "mysql" or source.lower().startswith("mysql")) else "postgres"
        return [{
            "kind": db_type,
            "source": strip_credentials(source),
            "stem": name or db_type,
            "attach": {"type": db_type, "connection": source, "table": sheet},
            "warnings": warnings,
        }]

    if re.match(r"^(https?|s3|gs|az|azure|r2|hf)://", source, re.IGNORECASE) or kind == "url":
        parsed_path = urllib.parse.urlsplit(source).path or source
        ext = _ext_without_compression(parsed_path)
        reader = _reader_for(ext, None if kind == "url" else kind)
        if not reader or reader == "sqlite":
            raise DataFailure(code="source_unsupported", message=f"No reader for URL extension {ext or '(none)'}.", hint="Specify kind: csv, tsv, json, parquet, or xlsx.")
        exts = ["azure" if re.match(r"^(az|azure)://", source, re.IGNORECASE) else "httpfs"]
        if reader == "xlsx":
            exts.append("excel")
        return [{
            "kind": "url",
            "source": strip_credentials(source),
            "stem": name or _stem_without_compression(parsed_path) or "download",
            "reader": _reader_expr(reader, source, args, False),
            "extensions": exts,
            "warnings": warnings,
        }]

    if source.startswith("~/") or source == "~":
        local = str((Path.home() / source[2:] if source.startswith("~/") else Path.home()).resolve())
    elif cwd and not Path(source).is_absolute():
        local = str((Path(cwd) / source).resolve())
    else:
        local = str(Path(source).resolve()) if Path(source).exists() else source

    if (_GLOB_RE.search(local) or kind == "folder") and not Path(local).exists():
        ext = _ext_without_compression(local)
        reader = _reader_for(ext, None if kind == "folder" else kind)
        if not reader or reader in ("sqlite", "xlsx"):
            raise DataFailure(code="source_unsupported", message="Globs support *.csv, *.tsv, *.json, or *.parquet.")
        return [{
            "kind": "folder",
            "source": local,
            "stem": name or Path(local).parent.name or "files",
            "reader": _reader_expr(reader, local, args, True, True),
            "reader_with_filename": lambda col=True, r=reader, p=local: _reader_expr(r, p, args, True, col),
            "warnings": warnings,
        }]

    local_path = Path(local)
    if not local_path.exists():
        raise DataFailure(code="source_not_found", message=f"{local} does not exist.")

    if local_path.is_dir():
        families: dict[str, set[str]] = {}
        for item in local_path.rglob("*"):
            if not item.is_file():
                continue
            r = _reader_for(_ext_without_compression(item.name), None)
            if not r or r in ("sqlite", "xlsx"):
                continue
            comp = _COMPRESSION_RE.search(item.name)
            suffix = (_ext_without_compression(item.name) + (comp.group(0) if comp else "")).lower()
            families.setdefault(r, set()).add(suffix)
        if not families:
            raise DataFailure(code="source_unsupported", message=f"{local} contains no csv, tsv, json, or parquet files.")
        stem = name or local_path.name
        escaped_folder = re.sub(r"([*?[\]])", r"[\1]", str(local_path).replace("\\", "/"))
        plans: list[dict[str, Any]] = []
        for r, exts in families.items():
            globs = [
                f"{escaped_folder}/**/*" + "".join(f"[{ch}{ch.upper()}]" if ch.isalpha() else ch for ch in ext)
                for ext in sorted(exts)
            ]
            target = globs[0] if len(globs) == 1 else globs
            plans.append({
                "kind": "folder",
                "source": local,
                "stem": stem if len(families) == 1 else f"{stem}_{r}",
                "reader": _reader_expr(r, target, args, True, True),
                "reader_with_filename": lambda col=True, rd=r, tgt=target: _reader_expr(rd, tgt, args, True, col),
                "warnings": list(warnings),
            })
        return plans

    ext = _ext_without_compression(local)
    reader = _reader_for(ext, kind)
    if not reader:
        raise DataFailure(code="source_unsupported", message=f"No reader for {ext or 'file without extension'}.", hint="Pass kind: csv, tsv, json, parquet, xlsx, or sqlite.")
    if reader == "sqlite":
        return [{"kind": "sqlite", "source": local, "stem": name or local_path.stem, "attach": {"type": "sqlite", "connection": local, "table": sheet}, "warnings": warnings}]
    if reader == "xlsx" and not sheet:
        warnings.append("Loaded the workbook's first sheet; pass sheet to load another.")
    if ext.lower() == ".txt":
        warnings.append("Loaded as CSV; set options.delimiter if columns did not split cleanly.")
    stem = name or (f"{_stem_without_compression(local)}_{sheet}" if sheet else _stem_without_compression(local))
    return [{
        "kind": "csv" if reader == "tsv" else reader,
        "source": local,
        "stem": stem,
        "reader": _reader_expr(reader, local, args, False),
        "local_xlsx": local if reader == "xlsx" else None,
        "extensions": ["excel"] if reader == "xlsx" else [],
        "warnings": warnings,
    }]


async def _load_xlsx_openpyxl_fallback(ctx: DataContext, table_name: str, local_path: str, args: dict[str, Any], replace: bool) -> None:
    """Offline fallback when DuckDB excel extension cannot download."""
    import openpyxl  # noqa: PLC0415

    wb = openpyxl.load_workbook(local_path, read_only=True, data_only=True)
    try:
        sheet_name = args.get("sheet")
        ws = wb[str(sheet_name)] if sheet_name else wb[wb.sheetnames[0]]
        rows_iter = ws.iter_rows(values_only=True)
        raw_rows = list(rows_iter)
    finally:
        wb.close()

    if not raw_rows:
        raise DataFailure(code="source_unsupported", message="The Excel sheet is empty.")
    has_header = (args.get("options") or {}).get("header", True)
    if has_header:
        headers = [str(c) if c is not None and str(c).strip() else f"col_{i + 1}" for i, c in enumerate(raw_rows[0])]
        data_rows = raw_rows[1:]
    else:
        width = max(len(r) for r in raw_rows)
        headers = [f"col_{i + 1}" for i in range(width)]
        data_rows = raw_rows

    # Deduplicate headers cleanly
    seen: dict[str, int] = {}
    unique_headers: list[str] = []
    for h in headers:
        cnt = seen.get(h, 0) + 1
        seen[h] = cnt
        unique_headers.append(h if cnt == 1 else f"{h}_{cnt}")

    def _sync_insert(conn: Any) -> None:
        create_kw = "CREATE OR REPLACE TABLE" if replace else "CREATE TABLE"
        cols_def = ", ".join(f"{quote_ident(h)} VARCHAR" for h in unique_headers)
        conn.execute(f"{create_kw} {quote_ident(table_name)} ({cols_def})")
        if data_rows:
            ph = ", ".join("?" for _ in unique_headers)
            norm_rows = [
                [None if i >= len(r) or r[i] is None else str(r[i]) for i in range(len(unique_headers))]
                for r in data_rows
            ]
            conn.executemany(f"INSERT INTO {quote_ident(table_name)} VALUES ({ph})", norm_rows)

    await ctx.database._exec(ctx.connection, _sync_insert, cancel_event=ctx.cancel_event)
    ctx.database.clear_stats_cache()


async def load_data(ctx: DataContext, args: dict[str, Any]) -> dict[str, Any]:
    started = time.monotonic()
    plans = _plan_load(args, ctx.cwd)
    replace = args.get("replace") is not False
    existing = {t["name"].lower() for t in await ctx.database.list_tables()}
    tables: list[dict[str, Any]] = []
    warnings: list[str] = []

    def unique_name(base: str) -> str:
        stem = table_name_from(base)
        candidate = stem
        n = 2
        while any(t["name"] == candidate for t in tables) or (not replace and candidate.lower() in existing):
            suffix = f"_{n}"
            candidate = stem[: max(1, 63 - len(suffix))] + suffix
            n += 1
        existing.add(candidate.lower())
        return candidate

    async def create_table(tname: str, relation: str, plan: dict[str, Any], rec_opts: dict[str, Any]) -> None:
        verb = "CREATE OR REPLACE TABLE" if replace else "CREATE TABLE"
        exts = plan.get("extensions") or []
        try:
            await ctx.database.run(f"{verb} {quote_ident(tname)} AS SELECT * FROM {relation}", connection=ctx.connection, extensions=exts, cancel_event=ctx.cancel_event)
        except Exception as exc:
            msg = str(exc)
            if plan.get("local_xlsx") and "excel" in exts:
                # Try openpyxl fallback automatically when offline / extension cannot download
                await _load_xlsx_openpyxl_fallback(ctx, tname, plan["local_xlsx"], args, replace)
            elif plan.get("reader_with_filename") and "filename" in msg.lower():
                probe_fn = plan["reader_with_filename"]
                schema = await ctx.database.run(f"DESCRIBE SELECT * FROM {probe_fn(False)}", connection=ctx.connection, cancel_event=ctx.cancel_event)
                names = {str(r[0]).lower() for r in schema["rows"]}
                fcol = "source_filename"
                idx = 2
                while fcol in names:
                    fcol = f"source_filename_{idx}"
                    idx += 1
                await ctx.database.run(f"{verb} {quote_ident(tname)} AS SELECT * FROM {probe_fn(fcol)}", connection=ctx.connection, extensions=exts, cancel_event=ctx.cancel_event)
                warnings.append(f'Source file paths saved in "{fcol}"; existing "filename" column preserved.')
            else:
                raise

        described = await ctx.database.describe(quote_ident(tname), connection=ctx.connection, cancel_event=ctx.cancel_event)
        cols, _ = bound_columns(described["columns"], DATA_LIMITS["describeBytesMax"], 200)
        ctx.sheet.record_source({
            "name": tname,
            "sqlName": quote_ident(tname),
            "kind": plan["kind"],
            "source": plan["source"],
            "options": rec_opts,
            "rowCount": described["rowCount"],
            "columns": cols,
            "loadedAt": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
        })
        tables.append({"name": tname, "rowCount": described["rowCount"], "columns": cols, "source": plan["source"]})

    for plan in plans:
        warnings.extend(plan.get("warnings") or [])
        base_opts = {k: v for k, v in (args.get("options") or {}).items() if v is not None}
        if args.get("sheet"):
            base_opts["sheet"] = args["sheet"]
        if plan.get("reader"):
            await create_table(unique_name(plan["stem"]), plan["reader"], plan, base_opts)
            continue

        attach = plan["attach"]
        alias = f"src_db_{uuid4().hex[:8]}"
        await ctx.database.run(
            f"ATTACH {quote_literal(attach['connection'])} AS {quote_ident(alias)} (TYPE {attach['type']}, READ_ONLY)",
            connection=ctx.connection,
            extensions=[attach["type"]],
            cancel_event=ctx.cancel_event,
        )
        try:
            chosen: list[tuple[str, str]] = []
            if attach.get("table"):
                parts = str(attach["table"]).split(".", 1)
                chosen = [(parts[0], parts[1])] if len(parts) > 1 else [("", parts[0])]
            else:
                listed = await ctx.database.run(
                    f"SELECT schema_name, table_name FROM duckdb_tables() WHERE database_name = {quote_literal(alias)} "
                    "AND NOT internal AND schema_name NOT IN ('information_schema', 'pg_catalog', 'mysql', 'performance_schema', 'sys') "
                    "ORDER BY schema_name, table_name",
                    connection=ctx.connection,
                    max_rows=_DATABASE_TABLES_MAX + 1,
                    cancel_event=ctx.cancel_event,
                )
                chosen = [(str(r[0]), str(r[1])) for r in listed["rows"]]
                if len(chosen) > _DATABASE_TABLES_MAX:
                    hint = ", ".join(f"{s}.{t}" for s, t in chosen[:_DATABASE_TABLES_MAX])
                    raise DataFailure(code="invalid_input", message=f"{plan['source']} has over {_DATABASE_TABLES_MAX} tables.", hint=f"Specify sheet with one of: {hint}")
                if not chosen:
                    raise DataFailure(code="source_unsupported", message=f"{plan['source']} has no tables to load.")

            for schema_n, tbl_n in chosen:
                rel = f"{quote_ident(alias)}.{quote_ident(schema_n)}.{quote_ident(tbl_n)}" if schema_n else f"{quote_ident(alias)}.{quote_ident(tbl_n)}"
                tname = unique_name(tbl_n if len(chosen) > 1 else (args.get("name") or tbl_n))
                rec = {**base_opts, "table": f"{schema_n}.{tbl_n}" if schema_n else tbl_n}
                await create_table(tname, rel, plan, rec)
        finally:
            try:
                await ctx.database.run(f"DETACH {quote_ident(alias)}", connection=ctx.connection)
            except Exception:  # noqa: BLE001
                pass

    return {"tables": tables, "warnings": warnings, "elapsedMs": round((time.monotonic() - started) * 1000)}


async def describe_target(ctx: DataContext, target: str) -> dict[str, Any]:
    started = time.monotonic()
    name = None
    sql = None
    if table_identifier_parts(target) is not None:
        name = await ctx.database.resolve_table(target.strip(), ctx.connection)
        rel = name
    else:
        cls = gate_sql(target, allow_create=False)
        if cls.kind != "read" or not cls.materialisable:
            raise DataFailure(code="invalid_input", message="data_describe target must be a table name or SELECT.", sql=target)
        await ctx.database.check_agent_sql(target, connection=ctx.connection)
        sql = target
        rel = query_relation(target)
    described = await ctx.database.describe(rel, connection=ctx.connection, cancel_event=ctx.cancel_event)
    cols, truncated = bound_columns(described["columns"], DATA_LIMITS["describeBytesMax"])
    out: dict[str, Any] = {
        "rowCount": described["rowCount"],
        "columns": cols,
        "elapsedMs": round((time.monotonic() - started) * 1000),
    }
    if name:
        out["name"] = name
    if sql:
        out["sql"] = sql
    if truncated:
        out["truncated"] = True
    return out


async def describe_saved_result(ctx: DataContext, card_id: str | None = None) -> dict[str, Any]:
    sheet = ctx.sheet.sheet()
    cards = sorted(list(reversed(sheet["cards"])), key=lambda c: str(c.get("updatedAt", "")), reverse=True)
    selected = next((c for c in cards if c.get("id") == card_id), None) if card_id else (cards[0] if cards else None)
    if card_id and selected is None:
        raise DataFailure(code="card_not_found", message=f"No card {card_id} on the sheet.")

    def summary(c: dict[str, Any]) -> dict[str, Any]:
        return {k: c.get(k) for k in ("id", "title", "kind", "status", "rowCount", "updatedAt", "by")}

    card_out = summary(selected) if selected else None
    result: dict[str, Any] = {"card": card_out, "cards": [], "tables": [], "truncated": False, "omitted": []}

    def fits() -> bool:
        return len(json.dumps(result, ensure_ascii=False).encode("utf-8")) <= DATA_LIMITS["describeBytesMax"]

    if selected and card_out is not None:
        spec_key = "chart" if selected.get("chart") is not None else "vegaLite"
        for fld in ("sql", spec_key):
            if selected.get(fld) is not None:
                card_out[fld] = selected[fld]
                if not fits():
                    card_out.pop(fld, None)
                    result["omitted"].append(fld)
                    result["truncated"] = True

    for entry in cards:
        result["cards"].append(summary(entry))
        if not fits():
            result["cards"].pop()
            result["truncated"] = True
            break

    for tbl in await ctx.database.list_tables():
        t_summary = {"name": tbl["name"], "rowCount": tbl["rowCount"]}
        if tbl.get("sqlName"):
            t_summary["sqlName"] = tbl["sqlName"]
        result["tables"].append(t_summary)
        if not fits():
            result["tables"].pop()
            result["truncated"] = True
            break

    return result


_RESULT_LOCKS: dict[int, asyncio.Lock] = {}


def _result_lock(agent_id: int) -> asyncio.Lock:
    lock = _RESULT_LOCKS.get(agent_id)
    if lock is None:
        lock = _RESULT_LOCKS[agent_id] = asyncio.Lock()
    return lock


async def run_sql(ctx: DataContext, args: dict[str, Any]) -> dict[str, Any]:
    started = time.monotonic()
    sql = str(args.get("sql") or "")
    raw_limit = args.get("limit")
    limit = max(1, min(int(raw_limit) if raw_limit is not None else DATA_LIMITS["sqlRowsDefault"], DATA_LIMITS["sqlRowsMax"]))
    cls = gate_sql(sql, allow_create=True)
    await ctx.database.check_agent_sql(sql, connection=ctx.connection)
    if cls.kind == "create":
        await ctx.database.run(sql, connection=ctx.connection, cancel_event=ctx.cancel_event)
        described = await ctx.database.describe(cls.target, connection=ctx.connection, cancel_event=ctx.cancel_event)
        cols, truncated = bound_columns(described["columns"], DATA_LIMITS["describeBytesMax"])
        return {
            "table": cls.target,
            "columns": cols,
            "rowCount": described["rowCount"],
            "rows": [],
            "truncated": truncated,
            "elapsedMs": round((time.monotonic() - started) * 1000),
        }
    if not cls.materialisable:
        res = await ctx.database.run(sql, connection=ctx.connection, max_rows=limit + 1, cancel_event=ctx.cancel_event)
        rows, truncated = bound_rows(res["rows"], limit, DATA_LIMITS["sqlBytesMax"])
        return {
            "table": None,
            "columns": res["columns"],
            "rowCount": res["rowCount"],
            "rows": rows,
            "truncated": truncated or bool(res.get("truncated")),
            "elapsedMs": round((time.monotonic() - started) * 1000),
        }

    custom_name = args.get("name")
    cap = DATA_LIMITS["sqlMaterialiseRowsMax"]
    # Pick the name, run and spend it as one step per agent: two calls in flight must not share a q_<n> table.
    async with _result_lock(ctx.agent_id):
        rname = table_name_from(str(custom_name)) if custom_name else ctx.sheet.peek_result_name()
        materialised = await ctx.database.materialise(
            f"SELECT * FROM {query_relation(sql)} LIMIT {cap}", rname, connection=ctx.connection, cancel_event=ctx.cancel_event
        )
        if not custom_name:
            ctx.sheet.commit_result_name(rname)
    if materialised["rowCount"] >= cap:
        materialised["truncatedAt"] = cap
    try:
        await ctx.database.prune_results(ctx.sheet.referenced_results(), DATA_LIMITS["sqlResultsKept"], ctx.connection)
    except Exception:  # noqa: BLE001
        pass
    page = await ctx.database.run(f"SELECT * FROM {materialised['table']} LIMIT {limit + 1}", connection=ctx.connection, max_rows=limit + 1, cancel_event=ctx.cancel_event)
    rows, truncated = bound_rows(page["rows"], limit, DATA_LIMITS["sqlBytesMax"])
    return {
        "table": materialised["table"],
        "columns": materialised["columns"],
        "rowCount": materialised["rowCount"],
        "rows": rows,
        "truncated": truncated or materialised["rowCount"] > len(rows),
        "elapsedMs": round((time.monotonic() - started) * 1000),
    }


async def show_card(ctx: DataContext, args: dict[str, Any], on_card_ready=None) -> dict[str, Any]:
    started = time.monotonic()
    local_cancel = threading.Event()

    def _combined_cancel() -> bool:
        return local_cancel.is_set() or ctx.cancel_event.is_set()

    # Forward parent ctx cancellation into DuckDB lane & local event
    runs = _active_runs.setdefault(ctx.agent_id, {})
    card_id = args.get("id")
    existing = ctx.sheet.card(card_id) if card_id else None
    if card_id and existing is None:
        raise DataFailure(code="card_not_found", message=f"No card {card_id} on the sheet.")

    kind = args.get("kind") or (existing.get("kind") if existing else None)
    chart = args.get("chart")
    if chart is None and kind == "chart" and not args.get("vegaLite") and existing:
        chart = existing.get("chart")
    vega_lite = args.get("vegaLite")
    if vega_lite is None and kind == "chart" and not chart and existing:
        vega_lite = existing.get("vegaLite")
    live = bool(args.get("live")) or bool(existing and existing.get("result") and ctx.by == "bot")

    if live and existing and existing.get("status") == "running" and not existing.get("result"):
        raise DataFailure(code="invalid_input", message="Wait for this card's first result before editing its SQL.")

    def claim(cid: str) -> None:
        prev = runs.get(cid)
        if prev is not None:
            prev.set()
        runs[cid] = local_cancel

    if existing:
        claim(existing["id"])
    if live and existing and existing.get("status") == "running":
        existing = ctx.sheet.update_card(existing["id"], {"status": "ready", "error": None})

    result_name: str | None = None
    committed = False
    new_card_id: str | None = None
    card_sql = args.get("sql")
    warnings: list[str] = []

    try:
        if kind not in ("table", "chart"):
            raise DataFailure(code="invalid_input", message='A new result needs kind "table" or "chart".')
        if live and not existing:
            raise DataFailure(code="invalid_input", message="A live edit needs an existing card.")
        if bool(args.get("sql")) == bool(args.get("table")):
            raise DataFailure(code="invalid_input", message="Give exactly one of sql or table.")
        if kind == "chart" and bool(chart) == bool(vega_lite):
            raise DataFailure(code="invalid_input", message="A chart card needs chart or vegaLite, not both or neither.")
        if kind == "table" and (chart is not None or vega_lite is not None):
            raise DataFailure(code="invalid_input", message='A table card takes no chart spec; use kind "chart".')

        if args.get("sql"):
            cls = gate_sql(str(args["sql"]), allow_create=False)
            if cls.kind != "read" or not cls.materialisable:
                raise DataFailure(code="invalid_input", message="A card shows a SELECT query result.", sql=str(args["sql"]))
            await ctx.database.check_agent_sql(str(args["sql"]), connection=ctx.connection)
            frm = query_relation(str(args["sql"]))
        else:
            frm = await ctx.database.resolve_table(str(args["table"]), ctx.connection)
            card_sql = f"SELECT * FROM {frm}"

        if _combined_cancel():
            raise DataFailure(code="cancelled", message="The statement was cancelled.")

        default_title = (
            str(args["table"])
            if args.get("table")
            else (
                f"{chart['type']} of {chart.get('y') or 'count'} by {chart['x']}"
                if chart
                else ("Chart" if kind == "chart" else "Query")
            )
        )
        title = args.get("title") or (existing.get("title") if existing else None) or default_title

        card = existing
        if card is not None:
            if not live:
                card = ctx.sheet.update_card(card["id"], {"status": "running", "error": None, "by": ctx.by})
        else:
            card = await ctx.sheet.add_card({"kind": kind, "title": title, "sql": card_sql, "chart": chart, "by": ctx.by})
            new_card_id = card["id"]
            claim(card["id"])

        def assert_current() -> None:
            if _combined_cancel() or runs.get(card["id"]) is not local_cancel or ctx.sheet.card(card["id"]) is None:
                raise DataFailure(code="cancelled", message="A newer edit replaced this query.")

        assert_current()
        result_name = f"{card['id']}_{uuid4().hex}" if existing else card["id"]

        combined_event = local_cancel if ctx.cancel_event is local_cancel else local_cancel
        patch: dict[str, Any]
        if kind == "table":
            lim = max(1, min(int(args.get("limit") or DATA_LIMITS["showTableRowsMax"]), DATA_LIMITS["showTableRowsMax"]))
            mat = await ctx.database.materialise(f"SELECT * FROM {frm} LIMIT {lim}", result_name, connection=ctx.connection, cancel_event=combined_event)
            truncated = mat["rowCount"] >= lim
            if truncated:
                warnings.append(f"The card keeps the first {lim:,} rows.")
            patch = {
                "result": result_name,
                "columns": mat["columns"],
                "rowCount": mat["rowCount"],
                "truncated": truncated,
                "chart": None,
                "vegaLite": None,
                "reduction": None,
            }
        elif chart is not None:
            probe = await ctx.database.run(f"SELECT * FROM {frm} LIMIT 0", connection=ctx.connection, max_rows=0, cancel_event=combined_event)
            compiled = compile_chart(chart, probe["columns"], frm)
            mat = await ctx.database.materialise(compiled["sql"], result_name, connection=ctx.connection, cancel_event=combined_event)
            if mat["rowCount"] > DATA_LIMITS["chartMaxMarks"]:
                raise DataFailure(
                    code="output_too_large",
                    message=f"The chart would draw {mat['rowCount']:,} marks; the limit is {DATA_LIMITS['chartMaxMarks']:,}.",
                    sql=compiled["sql"],
                    hint=_OUTPUT_TOO_LARGE_HINT,
                )
            cnt_res = await ctx.database.run(f"SELECT count(*) FROM {frm}", connection=ctx.connection, max_rows=1, cancel_event=combined_event)
            input_rows = int(cnt_res["rows"][0][0]) if cnt_res["rows"] else 0
            method = "none" if input_rows == mat["rowCount"] else compiled["reduction"]["method"]
            reduction = {**compiled["reduction"], "method": method, "inputRows": input_rows, "outputRows": mat["rowCount"]}
            patch = {
                "result": result_name,
                "columns": mat["columns"],
                "rowCount": mat["rowCount"],
                "truncated": False,
                "chart": chart,
                "vegaLite": compiled["vegaLite"],
                "reduction": reduction,
            }
        else:
            validated = validate_vega_lite(vega_lite)
            lim = max(1, min(int(args.get("limit") or DATA_LIMITS["chartMaxMarks"]), DATA_LIMITS["chartMaxMarks"]))
            mat = await ctx.database.materialise(f"SELECT * FROM {frm} LIMIT {lim + 1}", result_name, connection=ctx.connection, cancel_event=combined_event)
            if mat["rowCount"] > lim:
                raise DataFailure(code="output_too_large", message=f"The chart would bind more than {lim:,} rows.", sql=card_sql, hint=_OUTPUT_TOO_LARGE_HINT)
            cnt_res = await ctx.database.run(f"SELECT count(*) FROM {frm}", connection=ctx.connection, max_rows=1, cancel_event=combined_event)
            input_rows = int(cnt_res["rows"][0][0]) if cnt_res["rows"] else 0
            reduction = {"method": "none", "inputRows": input_rows, "outputRows": mat["rowCount"]}
            patch = {
                "result": result_name,
                "columns": mat["columns"],
                "rowCount": mat["rowCount"],
                "truncated": False,
                "chart": None,
                "vegaLite": validated,
                "reduction": reduction,
            }

        assert_current()
        prev_res = (ctx.sheet.card(card["id"]) or {}).get("result")
        final_title = args.get("title") or (ctx.sheet.card(card["id"]) or {}).get("title") or title
        ready = ctx.sheet.update_card(
            card["id"],
            {
                **patch,
                "kind": kind,
                "title": final_title,
                "sql": card_sql,
                "by": ctx.by,
                "status": "ready",
                "error": None,
                "elapsedMs": round((time.monotonic() - started) * 1000),
            },
        )
        committed = True
        if on_card_ready is not None:
            res = on_card_ready(ready)
            if asyncio.iscoroutine(res):
                await res
        if prev_res and prev_res != result_name:
            try:
                await ctx.database.drop_result(prev_res, ctx.connection)
            except Exception:  # noqa: BLE001
                pass

        out: dict[str, Any] = {
            "id": ready["id"],
            "sheet": ctx.sheet.outline(),
            "rowCount": ready.get("rowCount") or 0,
            "warnings": warnings,
            "elapsedMs": round((time.monotonic() - started) * 1000),
        }
        if ready.get("truncated"):
            out["truncated"] = True
        if ready.get("reduction") is not None:
            out["reduction"] = ready["reduction"]
        return out
    except Exception as exc:
        err = to_data_failure(exc, card_sql, _combined_cancel())
        failed_id = existing["id"] if existing else new_card_id
        if failed_id and runs.get(failed_id) is local_cancel and not live:
            try:
                # A card created by this call must not stay "running" with no run behind it.
                ctx.sheet.update_card(failed_id, {"status": "failed", "error": err.to_dict(), "elapsedMs": round((time.monotonic() - started) * 1000)})
            except Exception:  # noqa: BLE001
                pass
        raise err
    finally:
        if card_id and runs.get(card_id) is local_cancel:
            runs.pop(card_id, None)
        if result_name and not committed:
            try:
                await ctx.database.drop_result(result_name, ctx.connection)
            except Exception:  # noqa: BLE001
                pass


def resolve_export_path(roots: list[str], requested: str | None, stem: str, ext: str) -> Path:
    allowed = [Path(r).resolve() for r in roots if r and Path(r).is_absolute()]
    if not allowed:
        raise DataFailure(code="invalid_input", message="No allowed export folder is configured.")
    if not requested:
        target = allowed[0] / f"{table_name_from(stem)}.{ext}"
    else:
        expanded = str(Path.home() / requested[2:]) if requested.startswith("~/") else (str(Path.home()) if requested == "~" else requested)
        p = Path(expanded)
        target = p.resolve() if p.is_absolute() else (allowed[0] / p).resolve()
        if target.is_dir():
            target = target / f"{table_name_from(stem)}.{ext}"
        elif target.suffix.lower() != f".{ext}".lower():
            # The file type is the export format's, whatever name was asked for: a bot cannot plant foo.sh.
            target = target.with_name(target.name + f".{ext}") if target.suffix else target.with_suffix(f".{ext}")

    real_target = Path(os.path.realpath(target))

    def is_under(child: Path, root: Path) -> bool:
        try:
            child.relative_to(Path(os.path.realpath(root)))
            return True
        except ValueError:
            return False

    if not any(is_under(real_target, root) for root in allowed):
        raise DataFailure(
            code="invalid_input",
            message=f"{requested or target} is outside the allowed export folders.",
            hint=f"Export inside {', '.join(str(r) for r in allowed)}.",
        )

    unique = target
    n = 2
    while unique.exists():
        unique = target.with_name(f"{target.stem}-{n}{target.suffix}")
        n += 1
    unique.parent.mkdir(parents=True, exist_ok=True)
    return unique


async def render_card(
    ctx: DataContext,
    card: dict[str, Any],
    fmt: str,
    *,
    theme: str = "light",
    width: int | None = None,
    scale: float | None = None,
) -> bytes | str:
    if card.get("kind") != "chart" or not card.get("vegaLite") or not card.get("result"):
        raise DataFailure(
            code="invalid_input",
            message=f"{card.get('id')} is not a rendered chart card.",
            hint="png and svg export a chart card; use csv, parquet, or xlsx for tables.",
        )
    res = await ctx.database.run(
        f"SELECT * FROM {result_relation(card['result'])} LIMIT {DATA_LIMITS['chartMaxMarks']}",
        connection=ctx.connection,
        max_rows=DATA_LIMITS["chartMaxMarks"],
        cancel_event=ctx.cancel_event,
    )
    if fmt == "svg":
        return render_chart_svg(card["vegaLite"], res["rows"], res["columns"], theme=theme, width=width)
    return render_chart_png(card["vegaLite"], res["rows"], res["columns"], theme=theme, width=width, scale=scale)


async def export_data(ctx: DataContext, args: dict[str, Any]) -> dict[str, Any]:
    fmt = args.get("format")
    if fmt not in _SUPPORTED_EXPORT_FORMATS:
        raise DataFailure(code="invalid_input", message=f"Unsupported export format: {fmt}")
    targets = [args.get("id"), args.get("table"), args.get("sql")]
    if sum(1 for t in targets if t) != 1:
        raise DataFailure(code="invalid_input", message="Give exactly one of id, table, or sql.")

    card = ctx.sheet.card(str(args["id"])) if args.get("id") else None
    if args.get("id") and card is None:
        raise DataFailure(code="card_not_found", message=f"No card {args['id']} on the sheet.")

    if fmt in ("png", "svg"):
        if card is None:
            raise DataFailure(code="invalid_input", message="png and svg export requires a chart card id.")
        dest = resolve_export_path(ctx.export_roots(), args.get("path"), card.get("title") or card["id"], fmt)
        rendered = await render_card(ctx, card, fmt, theme=args.get("theme") or "light", width=args.get("width"), scale=args.get("scale"))
        if isinstance(rendered, str):
            dest.write_text(rendered, encoding="utf-8")
        else:
            dest.write_bytes(rendered)
        return {"path": str(dest), "bytes": dest.stat().st_size}

    if card is not None:
        if card.get("result"):
            relation = result_relation(card["result"])
        elif card.get("sql"):
            relation = query_relation(card["sql"])
        else:
            raise DataFailure(code="invalid_input", message=f"{card['id']} has no data to export.")
        stem = card.get("title") or card["id"]
    elif args.get("table"):
        relation = await ctx.database.resolve_table(str(args["table"]), ctx.connection)
        stem = str(args["table"])
    else:
        cls = gate_sql(str(args["sql"]), allow_create=False)
        if cls.kind != "read" or not cls.materialisable:
            raise DataFailure(code="invalid_input", message="Export requires a SELECT query.", sql=str(args["sql"]))
        await ctx.database.check_agent_sql(str(args["sql"]), connection=ctx.connection)
        relation = query_relation(str(args["sql"]))
        stem = "query"

    dest = resolve_export_path(ctx.export_roots(), args.get("path"), stem, fmt)
    fmt_clause = "FORMAT csv, HEADER true" if fmt == "csv" else ("FORMAT xlsx, HEADER true" if fmt == "xlsx" else "FORMAT parquet")
    exts = ["excel"] if fmt == "xlsx" else []
    try:
        copied = await ctx.database.run(
            f"COPY (SELECT * FROM {relation}) TO {quote_literal(str(dest))} ({fmt_clause})",
            connection=ctx.connection,
            max_rows=1,
            extensions=exts,
            cancel_event=ctx.cancel_event,
        )
        cnt = int(copied["rows"][0][0]) if copied["rows"] and copied["rows"][0][0] is not None else None
    except Exception:
        if fmt != "xlsx":
            raise
        # Offline openpyxl export fallback when excel extension is unavailable
        import openpyxl  # noqa: PLC0415

        data_res = await ctx.database.run(f"SELECT * FROM {relation}", connection=ctx.connection, cancel_event=ctx.cancel_event)
        wb = openpyxl.Workbook(write_only=True)
        ws = wb.create_sheet(title="data")
        ws.append([c["name"] for c in data_res["columns"]])
        for r in data_res["rows"]:
            ws.append(r)
        wb.save(str(dest))
        cnt = len(data_res["rows"])

    out: dict[str, Any] = {"path": str(dest), "bytes": dest.stat().st_size}
    if cnt is not None:
        out["rowCount"] = cnt
    return out


async def run_data_tool(ctx: DataContext, name: str, args: dict[str, Any], on_card_ready=None) -> dict[str, Any]:
    if name not in DATA_TOOL_NAMES:
        return {"error": f"Unknown Data tool: {name}"}
    try:
        if name == "data_load":
            return await load_data(ctx, args)
        if name == "data_describe":
            if args.get("target") and args.get("id"):
                raise DataFailure(code="invalid_input", message="Give target or id, not both.")
            if args.get("target"):
                return await describe_target(ctx, str(args["target"]))
            return await describe_saved_result(ctx, args.get("id"))
        if name == "data_sql":
            return await run_sql(ctx, args)
        if name == "data_show":
            return await show_card(ctx, args, on_card_ready=on_card_ready)
        if name == "data_export":
            return await export_data(ctx, args)
    except Exception as exc:
        err = to_data_failure(exc, str(args.get("sql")) if isinstance(args.get("sql"), str) else None, ctx.cancel_event.is_set())
        msg = f"{err.code}: {err.message}"
        if err.line:
            msg += f" (line {err.line})"
        if err.hint:
            msg += f" Hint: {err.hint}"
        if err.candidates:
            msg += f" Did you mean: {', '.join(err.candidates)}?"
        return {"error": msg, "detail": err.to_dict()}
    return {"error": "Unknown Data tool."}

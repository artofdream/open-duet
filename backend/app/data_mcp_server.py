"""Stdio MCP server exposing Suparagent's Data tools (data_load, data_describe, data_sql, data_show, data_export)."""

import argparse
import json
import os
import sys
import time
from pathlib import Path
from uuid import uuid4

from app.services.data_types import DATA_INSTRUCTIONS, DATA_LIMITS, DATA_TOOL_NAMES


def _schema(properties: dict, required: tuple[str, ...] = ()) -> dict:
    return {"type": "object", "properties": properties, "required": list(required), "additionalProperties": False}


_IDENT_PATTERN = "^[A-Za-z_][A-Za-z0-9_]{0,62}$"
_CARD_ID_PATTERN = "^c_[0-9]+$"

_CHART_SPEC_SCHEMA = _schema(
    {
        "type": {"type": "string", "enum": ["bar", "line", "area", "scatter", "histogram", "pie", "heatmap"]},
        "x": {"type": "string", "maxLength": 200, "description": "Column for the x axis: category, time, or numeric value to bin."},
        "y": {"type": "string", "maxLength": 200, "description": "Column for the y axis. Omit for count."},
        "color": {"type": "string", "maxLength": 200, "description": "Column to color/segment by."},
        "agg": {"type": "string", "enum": ["count", "sum", "avg", "min", "max", "median"], "description": "Aggregation for y per x."},
        "sort": {"type": "string", "enum": ["x", "-x", "y", "-y"]},
        "limit": {"type": "integer", "minimum": 1, "maximum": 1000, "description": 'Categories to keep before folding the rest into "other". Default 20.'},
        "stack": {"type": "boolean"},
        "timeUnit": {"type": "string", "enum": ["hour", "day", "week", "month", "quarter", "year"]},
        "bins": {"type": "integer", "minimum": 2, "maximum": 500, "description": "Histogram bins. Default 30."},
        "size": {"type": "string", "maxLength": 200, "description": "Numeric column for mark size (scatter)."},
    },
    ("type", "x"),
)

TOOLS = [
    {
        "name": "data_load",
        "description": (
            "Load data into a named table of this agent's DuckDB database: local file, folder or glob "
            "(csv, tsv, json, ndjson, parquet, xlsx, sqlite; .gz/.zst too), http(s)/s3/gs/az URL, "
            "postgres:// or mysql:// connection string (read-only snapshot), or Google Sheets URL. "
            "Replaces an existing table of the same name unless replace is false."
        ),
        "inputSchema": _schema(
            {
                "source": {"type": "string", "minLength": 1, "maxLength": 4000, "description": "Local paths resolve relative to the working folder."},
                "name": {"type": "string", "pattern": _IDENT_PATTERN, "description": "Table name. Defaults to normalized file name."},
                "kind": {"type": "string", "enum": ["auto", "csv", "tsv", "parquet", "json", "xlsx", "sqlite", "folder", "url", "postgres", "mysql", "gsheet"]},
                "sheet": {"type": "string", "maxLength": 200, "description": "Workbook sheet or schema.table from external database."},
                "replace": {"type": "boolean", "description": "Default true."},
                "options": _schema(
                    {
                        "header": {"type": "boolean"},
                        "delimiter": {"type": "string", "minLength": 1, "maxLength": 4},
                        "union_by_name": {"type": "boolean"},
                        "all_varchar": {"type": "boolean"},
                        "ignore_errors": {"type": "boolean"},
                        "sample_size": {"type": "integer", "minimum": -1, "maximum": 10000000},
                    }
                ),
            },
            ("source",),
        ),
    },
    {
        "name": "data_describe",
        "description": (
            "Read the latest saved Data result with no arguments, or a specific result by id (returns SQL, chart spec, "
            "and compact catalog). Or pass target (table name or SELECT) for column types, null %, approx distinct, min, max, and sample values."
        ),
        "inputSchema": _schema(
            {
                "target": {"type": "string", "minLength": 1, "maxLength": 20000, "description": "Table name or SELECT. Do not combine with id."},
                "id": {"type": "string", "pattern": _CARD_ID_PATTERN, "description": "Saved card id; omit both id and target for latest result + catalog."},
            }
        ),
    },
    {
        "name": "data_sql",
        "description": (
            "Run one DuckDB statement. SELECT-style statements are saved as data_results.q_<n> and return columns, "
            "exact row count, and preview rows. CREATE [OR REPLACE] TABLE|VIEW ... AS ... is allowed; other writes are refused."
        ),
        "inputSchema": _schema(
            {
                "sql": {"type": "string", "minLength": 1, "maxLength": 100000},
                "limit": {"type": "integer", "minimum": 1, "maximum": DATA_LIMITS["sqlRowsMax"], "description": f"Rows to return. Default {DATA_LIMITS['sqlRowsDefault']}."},
                "name": {"type": "string", "pattern": _IDENT_PATTERN, "description": "Result table name instead of q_<n>."},
            },
            ("sql",),
        ),
    },
    {
        "name": "data_show",
        "description": (
            "Publish a table or chart card in Data and surface it in chat (charts render inline; tables link to Data). "
            "Pass sql (SELECT) or table. To update an existing card in place, read it with data_describe then pass id and sql. "
            'New cards require kind ("table" or "chart"). Charts require chart or data-free vegaLite (<= 10,000 marks).'
        ),
        "inputSchema": _schema(
            {
                "id": {"type": "string", "pattern": _CARD_ID_PATTERN},
                "title": {"type": "string", "maxLength": 200},
                "sql": {"type": "string", "minLength": 1, "maxLength": 100000},
                "table": {"type": "string", "minLength": 1, "maxLength": 300},
                "kind": {"type": "string", "enum": ["table", "chart"]},
                "chart": _CHART_SPEC_SCHEMA,
                "vegaLite": {"type": "object", "description": 'Vega-Lite spec without data; rows bind dynamically as "table".'},
                "limit": {"type": "integer", "minimum": 1, "maximum": DATA_LIMITS["showTableRowsMax"]},
            }
        ),
    },
    {
        "name": "data_export",
        "description": (
            "Export a card (id), loaded table, or SELECT to csv, parquet, xlsx, png (chart card), or svg (chart card). "
            "Destination path must stay inside the agent working folder or Downloads."
        ),
        "inputSchema": _schema(
            {
                "id": {"type": "string", "pattern": _CARD_ID_PATTERN},
                "table": {"type": "string", "minLength": 1, "maxLength": 300},
                "sql": {"type": "string", "minLength": 1, "maxLength": 100000},
                "format": {"type": "string", "enum": ["csv", "parquet", "xlsx", "png", "svg"]},
                "path": {"type": "string", "minLength": 1, "maxLength": 4000},
            },
            ("format",),
        ),
    },
]


class DataMcpServer:
    def __init__(self, mailbox: str | Path) -> None:
        self.mailbox = Path(mailbox)

    def call(self, name: str | None, arguments: object) -> dict:
        if name not in DATA_TOOL_NAMES or not isinstance(arguments, dict):
            return {"error": "Unknown tool or invalid arguments."}
        token = uuid4().hex
        path = self.mailbox / f"req-{token}.json"
        temporary = path.with_suffix(".tmp")
        temporary.write_text(json.dumps({"name": name, "arguments": arguments}, ensure_ascii=False), encoding="utf-8")
        os.replace(temporary, path)
        response = self.mailbox / f"resp-{token}.json"
        deadline = time.monotonic() + 180
        while time.monotonic() < deadline:
            if response.exists():
                result = json.loads(response.read_text(encoding="utf-8"))
                response.unlink(missing_ok=True)
                return result
            time.sleep(0.05)
        return {"error": "The Data tool request timed out."}

    def handle(self, message: dict) -> dict | None:
        method, identifier = message.get("method"), message.get("id")
        if identifier is None:
            return None
        if method == "initialize":
            result = {
                "protocolVersion": "2025-06-18",
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "data", "version": "1"},
                "instructions": DATA_INSTRUCTIONS,
            }
        elif method == "ping":
            result = {}
        elif method == "tools/list":
            result = {"tools": TOOLS}
        elif method == "tools/call":
            params = message.get("params") or {}
            body = self.call(params.get("name"), params.get("arguments") or {})
            if body.get("error"):
                result = {"content": [{"type": "text", "text": str(body["error"])}], "isError": True}
            else:
                result = {"content": [{"type": "text", "text": json.dumps(body, ensure_ascii=False)}], "isError": False}
        else:
            return {"jsonrpc": "2.0", "id": identifier, "error": {"code": -32601, "message": "Unknown method"}}
        return {"jsonrpc": "2.0", "id": identifier, "result": result}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--mailbox", required=True)
    args = parser.parse_args()
    server = DataMcpServer(args.mailbox)
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            message = json.loads(line)
        except json.JSONDecodeError:
            continue
        reply = server.handle(message)
        if reply is not None:
            sys.stdout.write(json.dumps(reply, ensure_ascii=False) + "\n")
            sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

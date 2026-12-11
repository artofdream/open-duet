"""Shared constants, limits, and structured error types for the Data workspace."""

from dataclasses import dataclass
from typing import Any, Literal

DATA_TOOL_NAMES = (
    "data_load",
    "data_describe",
    "data_sql",
    "data_show",
    "data_export",
)

DATA_LIMITS = {
    "sqlRowsDefault": 50,
    "sqlRowsMax": 500,
    "sqlBytesMax": 32 * 1024,
    "describeBytesMax": 16 * 1024,
    "describeColumnsMax": 50,
    "sampleValues": 3,
    "sampleChars": 40,
    "pageSize": 1024,
    "chartMaxMarks": 10_000,
    "showTableRowsMax": 1_000_000,
    "sqlTimeoutMs": 60_000,
    "sqlMaterialiseRowsMax": 1_000_000,
    "sqlResultsKept": 20,
    "sheetCardsMax": 200,
}

DATA_RESULTS_SCHEMA = "data_results"
DATA_DB_FILE = "data.duckdb"
DATA_TMP_DIR = "data-tmp"
SHEET_FILE = "sheet.json"

DATA_INSTRUCTIONS = (
    "The Data tools run DuckDB SQL on this agent's own database; results appear on the Data tab beside the chat. "
    'Dialect: double quotes name identifiers ("Order Date"), single quotes make strings (\'2024-01-01\'); identifiers are case-insensitive. '
    "GROUP BY ALL groups by every non-aggregated column; QUALIFY filters window results; SELECT * EXCLUDE (col) and COLUMNS('re.*') pick columns; PIVOT/UNPIVOT reshape. "
    "Dates: date_trunc('month', d), time_bucket(INTERVAL '1 week', ts), strftime(d, '%Y-%m'), d::DATE, try_cast(x AS DOUBLE), today(), now(). "
    "Strings and lists are 1-based (substr, list[1]); sum() of an empty group is NULL; -2^2 is 4; x IN (0, NULL) is NULL when no match. "
    "Read files directly: read_csv('a.csv'), read_parquet('dir/*.parquet'), read_json_auto('x.ndjson'), read_xlsx('b.xlsx', sheet='S'); "
    "SUMMARIZE tbl, DESCRIBE tbl and SHOW TABLES describe what is loaded. "
    "Run data_describe before writing SQL against a table; aggregate or filter in SQL before charting; one statement per call. "
    "To present your answer, call data_show: it publishes one result in Data; in this conversation a chart is drawn inline and a table gets a compact Open in Data link. Earlier results remain in History. "
    "To discuss or edit a saved query, call data_describe with its id, or with no arguments for the latest saved result and the result/table catalog. Latest does not identify the user's selected result; use the supplied id or clarify when ambiguous. "
    "Update that result with data_show id and sql; omitted kind and chart settings stay unchanged. The user's SQL is visible below the result. Use these tools, not UI automation, to read or change SQL. Never guess fields listed as omitted in a bounded result. "
    "You can clean data with Python using your existing tools, save CSV/Parquet/JSON, then data_load and data_show; write no dashboard or chart JavaScript unless asked for an interactive page."
)

DataErrorCode = Literal[
    "invalid_input",
    "source_not_found",
    "source_unsupported",
    "sql_error",
    "write_refused",
    "table_not_found",
    "spec_invalid",
    "card_not_found",
    "output_too_large",
    "timeout",
    "cancelled",
    "engine_unavailable",
]


@dataclass
class DataFailure(Exception):
    """Structured failure raised across Data engine, tools, and HTTP routes."""

    code: DataErrorCode
    message: str
    sql: str | None = None
    line: int | None = None
    hint: str | None = None
    retryable: bool | None = None
    candidates: list[str] | None = None

    def __str__(self) -> str:
        return self.message

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {"code": self.code, "message": self.message}
        if self.sql is not None:
            out["sql"] = self.sql
        if self.line is not None:
            out["line"] = self.line
        if self.hint is not None:
            out["hint"] = self.hint
        if self.retryable is not None:
            out["retryable"] = self.retryable
        if self.candidates is not None:
            out["candidates"] = self.candidates
        return out


def error_status(code: str) -> int:
    if code == "invalid_input":
        return 400
    if code in ("card_not_found", "table_not_found", "source_not_found"):
        return 404
    if code in ("write_refused", "cancelled"):
        return 409
    if code in ("engine_unavailable", "timeout"):
        return 503
    return 422

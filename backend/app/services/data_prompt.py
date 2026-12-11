"""Prompt guidance and per-thread prefix caching for agent Data tools."""

from collections import OrderedDict

from app.services import data_paths
from app.services.data_types import DATA_INSTRUCTIONS

DATA_SYSTEM_PROMPT = (
    " Data tools (your own DuckDB): data_load brings files, folders, URLs, databases and Google Sheets into tables; "
    "data_describe shows a table (target), a saved result's SQL and chart (id), or the latest result plus a catalog (no arguments); "
    "data_sql runs one statement and keeps its result; data_show presents one table or chart in Data with an Open in Data link here "
    "(older results stay in History); data_export writes csv, parquet, xlsx, png or svg. To change a result's SQL, read it with "
    "data_describe and pass its id and new sql to data_show, which updates it in place, keeping its chart settings. Latest is not "
    "necessarily the user's selected result: use a given id or clarify. Use Data tools, not UI automation; after cleaning data in "
    "Python, load the output and data_show it. Inspect unfamiliar tables before SQL; aggregate or filter before charting (at most 10,000 marks)."
)

DATA_TOOLS_POINTER = (
    " You have Data tools for tables, spreadsheets and charts "
    "(data_load, data_describe, data_sql, data_show, data_export); use them when working with tabular files, SQL, or charts."
)

DATA_WORK_TERMS = (
    "data",
    "csv",
    "tsv",
    "xlsx",
    "xls",
    "parquet",
    "ndjson",
    "json",
    "spreadsheet",
    "sheet",
    "excel",
    "sql",
    "duckdb",
    "sqlite",
    "database",
    "table",
    "query",
    "chart",
    "graph",
    "plot",
    "histogram",
    "heatmap",
    "scatter",
    "pivot",
    "analy",
    "dashboard",
)


def mentions_data_work(text: str | None) -> bool:
    if not text:
        return False
    lower = text.lower()
    return any(term in lower for term in DATA_WORK_TERMS)


class _ThreadPromptChoices:
    """Locks each thread's prompt size choice on its first turn to keep cached prefixes stable."""

    def __init__(self, max_threads: int = 5_000) -> None:
        self._chosen: OrderedDict[int, bool] = OrderedDict()
        self._max = max_threads

    def get(self, thread_id: int) -> bool | None:
        val = self._chosen.get(thread_id)
        if val is not None:
            self._chosen.move_to_end(thread_id)
        return val

    def set(self, thread_id: int, guide: bool) -> None:
        self._chosen[thread_id] = guide
        self._chosen.move_to_end(thread_id)
        if len(self._chosen) > self._max:
            self._chosen.popitem(last=False)


_thread_choices = _ThreadPromptChoices()


def data_prompt_note(agent_id: int, thread_id: int, user_text: str | None) -> str:
    """Return full guide if agent has data or prompt mentions data work; short pointer otherwise."""
    tid = int(thread_id)
    guide = _thread_choices.get(tid)
    if guide is None:
        guide = data_paths.has_agent_data(int(agent_id)) or mentions_data_work(user_text)
        _thread_choices.set(tid, guide)
    return DATA_SYSTEM_PROMPT.strip() if guide else DATA_TOOLS_POINTER.strip()

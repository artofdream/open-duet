"""One turn's mailbox for the Data tools (data_load, data_describe, data_sql, data_show, data_export)."""

import asyncio
import json
import os
import re
import shutil
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace

from app.core.logging import get_logger
from app.services import data_tools
from app.services.data_engine import data_engine
from app.services.data_sheet import data_sheets
from app.services.data_types import DATA_TOOL_NAMES

logger = get_logger(__name__)

SERVER = "data"
TOOL_PREFIX = f"mcp__{SERVER}__"
TOOLS = DATA_TOOL_NAMES
EVENT = "data.shown"
REQUEST_MAX_BYTES = 256 * 1024

_ARGS = frozenset(
    {"source", "name", "kind", "sheet", "replace", "options", "target", "id", "sql", "limit", "title", "table", "chart", "vegaLite", "format", "path"}
)


# ACP titles this server's calls as "<tool> (<server> MCP Server)"; anything else is not ours.
_TITLE_RE = re.compile(rf"^({'|'.join(re.escape(n) for n in sorted(TOOLS))}) \({re.escape(SERVER)} MCP Server\)$", re.IGNORECASE)


def _titled_tool(title: str | None) -> str | None:
    match = _TITLE_RE.match((title or "").strip())
    return match.group(1).lower() if match else None


def is_data_call(*, server: str | None = None, tool: str | None = None, title: str | None = None, raw=None) -> bool:
    """True when an ACP/tool permission request belongs to this turn's Data MCP server."""
    if isinstance(raw, dict) and not set(raw) <= _ARGS:
        return False
    if tool is not None:
        return server == SERVER and tool in TOOLS
    return _titled_tool(title) is not None


def is_auto_data_call(*, server: str | None = None, tool: str | None = None, title: str | None = None, raw=None) -> bool:
    """True when a Data call only touches this agent's DuckDB (describe, sql, show)."""
    if not is_data_call(server=server, tool=tool, title=title, raw=raw):
        return False
    name = tool if tool is not None else _titled_tool(title)
    return name in ("data_describe", "data_sql", "data_show")


class DataBridge:
    """Async turn mailbox executing Data MCP tool calls against the agent's DuckDB."""

    def __init__(self, runtime, run) -> None:
        self.runtime, self.run = runtime, run
        self.folder = Path(tempfile.mkdtemp(prefix=f"suparagent-data-{run.turn_id}-"))
        self.task: asyncio.Task | None = None
        self.calls: set[asyncio.Task] = set()

    @property
    def launch(self):
        if getattr(sys, "frozen", False):
            return SimpleNamespace(command=sys.executable, args=["--data-mcp", "--mailbox", str(self.folder)], env={})
        root = str(Path(__file__).resolve().parents[2])
        return SimpleNamespace(
            command=sys.executable,
            args=["-m", "app.data_mcp_server", "--mailbox", str(self.folder)],
            env={"PYTHONPATH": root},
        )

    def start(self) -> None:
        self.task = asyncio.create_task(self.poll())

    async def close(self) -> None:
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
        for task in list(self.calls):
            task.cancel()
        await asyncio.gather(*self.calls, return_exceptions=True)
        shutil.rmtree(self.folder, ignore_errors=True)

    async def poll(self) -> None:
        while not self.run.ctx.aborted:
            for path in self.folder.glob("req-*.json"):
                claimed = path.with_suffix(".working")
                try:
                    path.rename(claimed)
                except FileNotFoundError:
                    continue
                task = asyncio.create_task(self.handle(claimed))
                self.calls.add(task)
                task.add_done_callback(self.calls.discard)
            await asyncio.sleep(0.05)

    async def handle(self, path: Path) -> None:
        try:
            if path.stat().st_size > REQUEST_MAX_BYTES:
                result = {"error": "The request is too large."}
            else:
                request = json.loads(path.read_text(encoding="utf-8"))
                name, args = request.get("name"), request.get("arguments")
                if not isinstance(name, str) or not isinstance(args, dict):
                    raise ValueError("invalid")
                result = await self.execute(name, args)
        except Exception:  # noqa: BLE001
            logger.exception("a data call failed", turn_id=self.run.turn_id)
            result = {"error": "The Data call could not be completed."}
        response = self.folder / path.name.replace("req-", "resp-").replace(".working", ".json")
        tmp = response.with_suffix(".tmp")
        tmp.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, response)
        path.unlink(missing_ok=True)

    async def execute(self, name: str, args: dict) -> dict:
        if name not in TOOLS:
            return {"error": "Unknown Data tool."}
        agent_id = self.run.agent_id
        if agent_id is None:
            return {"error": "Data workspace is only available inside an agent conversation."}

        unavailable = data_engine.unavailable()
        if unavailable is not None:
            return {"error": unavailable}

        db = data_engine.for_agent(agent_id)
        sheet = data_sheets.for_agent(agent_id)
        ctx = data_tools.DataContext(
            agent_id=agent_id,
            database=db,
            sheet=sheet,
            cwd=getattr(self.run.ctx, "workspace", None),
            connection="bot",
            by="bot",
        )
        self.run.ctx.on_abort(ctx.cancel_event.set)

        async def _on_card_ready(card: dict) -> None:
            payload = {
                "card_id": card["id"],
                "agent_id": agent_id,
                "title": card.get("title") or "Result",
                "kind": card.get("kind") or "table",
                "sql": card.get("sql"),
                "row_count": card.get("rowCount"),
            }
            await self.run.recorder.emit(EVENT, payload)

        return await data_tools.run_data_tool(ctx, name, args, on_card_ready=_on_card_ready)

"""One turn's mailbox for the check-back tools (check_back, list_check_backs, cancel_check_back).

The engine's MCP server (app/checkback_mcp_server.py) drops request files in a private folder; this polls them,
validates them and saves, lists or cancels check-backs for the turn's own conversation through
app/services/check_backs.py. It touches nothing of the agent's files, so no approval is consumed (tool_policy allows
`mcp__checkback__*` automatically, except in a draft-only run). What a check-back may do when its time comes is set
there: an unattended turn with Ask-first approvals.

The tools are offered only in an ordinary conversation with an agent, on a turn a person started or that a
check-back started: not in rooms, and not in a routine, webhook or workflow run.
"""
import asyncio
import json
import os
import shutil
import sys
import tempfile
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

from app.core.logging import get_logger
from app.services import check_backs
from app.services import thread_store as store

logger = get_logger(__name__)

SERVER = "checkback"
TOOL_PREFIX = f"mcp__{SERVER}__"
TOOLS = ("check_back", "list_check_backs", "cancel_check_back")
REQUEST_MAX_BYTES = 400_000
_ARGS = {"note", "in_minutes", "at", "id"}
TOOL_NOTE = (
    "If something you need will only be ready later (a build, a reply, a result), call check_back with a note to "
    "yourself and a time (in_minutes, or at as an ISO time). This conversation will then wake you with that note. "
    "Nobody watches that turn: anything that needs permission still waits for an Allow and is denied if nobody "
    "answers. The person sees a card and can cancel it. At most "
    f"{check_backs.MAX_PENDING} can wait in one conversation, from 1 minute to 7 days ahead. "
    "Use list_check_backs and cancel_check_back to manage them. Do not use it to loop: come back only when there is a "
    "reason to."
)


def is_checkback_call(*, server: str | None = None, tool: str | None = None, title: str | None = None, raw=None) -> bool:
    """True when a permission request is for one of the three tools of this turn's own server. An engine names a
    tool its own way, so a call counts only when its name is one of the tools, it comes from the server called
    `checkback`, and its arguments are only the ones those tools take."""
    if isinstance(raw, dict) and not set(raw) <= _ARGS:
        return False
    if tool is not None:
        return server == SERVER and tool in TOOLS
    text = (title or "").lower()
    return len(text) <= 200 and SERVER in text and any(name in text for name in TOOLS)


async def offered(runtime, run) -> bool:
    """Whether this turn gets the tools: an ordinary chat on a turn a person or a check-back started."""
    from app.db.models import Thread, Turn

    async with runtime.session() as db:
        turn = await db.get(Turn, run.turn_id)
        thread = await db.get(Thread, run.thread_id)
    return (thread is not None and thread.kind == "chat" and thread.room_id is None
            and turn is not None and turn.origin in (None, "person", check_backs.ORIGIN)
            and getattr(run, "routine_run_id", None) is None)


def resolve_time(args: dict, now: datetime) -> datetime:
    """The moment asked for, as UTC. Raises check_backs.Refused in words the agent can act on."""
    minutes, at = args.get("in_minutes"), args.get("at")
    if (minutes is None) == (at is None):
        raise check_backs.Refused("Give the time with exactly one of in_minutes or at.")
    if minutes is not None:
        if isinstance(minutes, bool) or not isinstance(minutes, int) or not 1 <= minutes <= 7 * 24 * 60:
            raise check_backs.Refused("in_minutes must be a whole number from 1 to 10080 (7 days).")
        return now + timedelta(minutes=minutes)
    if not isinstance(at, str) or not at.strip():
        raise check_backs.Refused("at must be an ISO 8601 date and time, for example 2026-12-03T09:00:00+01:00.")
    try:
        when = datetime.fromisoformat(at.strip().replace("Z", "+00:00"))
    except ValueError:
        raise check_backs.Refused("at must be an ISO 8601 date and time, for example 2026-12-03T09:00:00+01:00.") from None
    return (when if when.tzinfo is not None else when.replace(tzinfo=UTC)).astimezone(UTC)


def describe(check_back) -> str:
    return f'{check_back.id} at {check_back.due_at.astimezone(UTC).strftime("%Y-%m-%d %H:%M UTC")}: {check_back.note}'


class CheckbackBridge:
    def __init__(self, runtime, run):
        self.runtime, self.run = runtime, run
        self.folder = Path(tempfile.mkdtemp(prefix=f"suparagent-checkback-{run.turn_id}-"))
        self.task: asyncio.Task | None = None
        self.calls: set[asyncio.Task] = set()

    @property
    def launch(self):
        if getattr(sys, "frozen", False):
            return SimpleNamespace(command=sys.executable, args=["--checkback-mcp", "--mailbox", str(self.folder)], env={})
        root = str(Path(__file__).resolve().parents[2])
        return SimpleNamespace(
            command=sys.executable, args=["-m", "app.checkback_mcp_server", "--mailbox", str(self.folder)],
            env={"PYTHONPATH": root},
        )

    def start(self) -> None:
        self.task = asyncio.create_task(self.poll())

    async def close(self) -> None:
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
        for task in self.calls:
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
                name, args = request["name"], request["arguments"]
                if not isinstance(name, str) or not isinstance(args, dict):
                    raise ValueError("invalid")
                result = await self.execute(name, args)
        except Exception:  # noqa: BLE001
            logger.exception("a check-back call failed", turn_id=self.run.turn_id)
            result = {"error": "The check-back could not be handled."}
        response = self.folder / path.name.replace("req-", "resp-").replace(".working", ".json")
        tmp = response.with_suffix(".tmp")
        tmp.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, response)
        path.unlink(missing_ok=True)

    async def execute(self, name: str, args: dict) -> dict:
        if name not in TOOLS:
            return {"error": "Unknown tool."}
        rt, run = self.runtime, self.run
        try:
            if name == "check_back":
                when = resolve_time(args, store.utcnow())
                made = await check_backs.create(rt, thread_id=run.thread_id, when=when, note=args.get("note"), turn_id=run.turn_id)
                return {"text": f"Will check back in this conversation: {describe(made)}. The person can see and cancel it."}
            waiting = await check_backs.pending_for(rt, run.thread_id)
            if name == "list_check_backs":
                return {"text": "\n".join(describe(c) for c in waiting) or "No check-backs are waiting in this conversation."}
            wanted = args.get("id")
            if not isinstance(wanted, str) or wanted not in {c.id for c in waiting}:
                raise check_backs.Refused("No waiting check-back with that id in this conversation. Use list_check_backs.")
            await check_backs.cancel(rt, wanted, "Cancelled by the agent.")
            return {"text": f"Cancelled check-back {wanted}."}
        except check_backs.Refused as refused:
            return {"error": str(refused)}

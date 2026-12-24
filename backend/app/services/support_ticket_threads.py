"""One conversation per ticket (the Tickets chat box).

Every ticket the owner works on in the chat box gets its own conversation, so one customer's facts and a long research session
never ride along with the next ticket. The ticket id -> thread id mapping of an agent is kept in a small JSON file in the agent's
own folder (like support-settings.json), so no database change is needed and it goes with the agent:

  {"threads": {"156": {"thread_id": 41, "closed": false}}}

`closed` is set when the ticket becomes resolved, skipped or ignored: the thread stays readable from 'Open full chat', and is still
used while the ticket stays in such a status, but a reopened ticket starts a FRESH conversation seeded with a one-line summary.
A damaged or missing file means no mapping (the next message simply starts a conversation)."""
import json
import os
import tempfile

from sqlalchemy import select

from app.db.models import Event
from app.services.agent_memory import agent_home

FILE = "support-ticket-threads.json"
CLOSED_STATUSES = ("resolved", "skipped", "ignored")
CONTEXT_LIMIT = 120_000            # a ticket conversation whose last turn reported more context tokens than this is rolled over


def _path(agent_id: int):
    return agent_home(agent_id) / FILE


def load(agent_id: int) -> dict[int, dict]:
    """{ticket id: {"thread_id": int, "closed": bool}}; damaged entries are left out."""
    try:
        raw = json.loads(_path(agent_id).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    items = raw.get("threads") if isinstance(raw, dict) else None
    found: dict[int, dict] = {}
    for key, value in (items.items() if isinstance(items, dict) else ()):
        try:
            ticket_id = int(key)
        except (TypeError, ValueError):
            continue
        if isinstance(value, dict) and type(value.get("thread_id")) is int and value["thread_id"] > 0 and ticket_id > 0:
            found[ticket_id] = {"thread_id": value["thread_id"], "closed": value.get("closed") is True}
    return found


def _write(agent_id: int, threads: dict[int, dict]) -> None:
    home = agent_home(agent_id)
    home.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, tmp = tempfile.mkstemp(dir=home, prefix=".support-ticket-threads-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump({"threads": {str(k): v for k, v in sorted(threads.items())}}, handle)
        os.replace(tmp, _path(agent_id))
    except OSError:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def get(agent_id: int, ticket_id: int) -> dict | None:
    return load(agent_id).get(ticket_id)


def assign(agent_id: int, ticket_id: int, thread_id: int) -> None:
    threads = load(agent_id)
    threads[ticket_id] = {"thread_id": thread_id, "closed": False}
    _write(agent_id, threads)


def restore(agent_id: int, ticket_id: int, previous: dict | None) -> None:
    """Put a mapping back as it was (a first message that never arrived)."""
    threads = load(agent_id)
    if previous is None:
        threads.pop(ticket_id, None)
    else:
        threads[ticket_id] = previous
    _write(agent_id, threads)


def forget(agent_id: int, ticket_id: int) -> None:
    threads = load(agent_id)
    if threads.pop(ticket_id, None) is not None:
        _write(agent_id, threads)


def close(agent_id: int | None, ticket_id: int | None) -> None:
    """Mark the ticket's conversation closed. Nothing is written when the ticket has none (or it is closed already)."""
    if not isinstance(agent_id, int) or not isinstance(ticket_id, int):
        return
    threads = load(agent_id)
    entry = threads.get(ticket_id)
    if entry is not None and not entry["closed"]:
        threads[ticket_id] = {**entry, "closed": True}
        try:
            _write(agent_id, threads)
        except OSError:
            pass   # a status change must never fail because of this note


def is_ticket_thread(agent_id: int | None, thread_id: int | None) -> bool:
    return isinstance(agent_id, int) and any(e["thread_id"] == thread_id for e in load(agent_id).values())


async def context_tokens(db, thread_id: int) -> int | None:
    """The context size the engine reported at the end of the thread's last finished turn, or None."""
    row = (await db.execute(select(Event.data).where(Event.thread_id == thread_id, Event.type == "turn.completed")
                            .order_by(Event.seq.desc()).limit(1))).scalar_one_or_none()
    usage = row.get("usage") if isinstance(row, dict) else None
    value = usage.get("context_tokens") if isinstance(usage, dict) else None
    return value if type(value) is int and value >= 0 else None


def summary_line(ticket, receipts: list[dict]) -> str:
    """One line about an earlier conversation on this ticket: subject, last status, receipt and draft ids."""
    mine = [r for r in receipts if r.get("ticket_id") == ticket.id or any(isinstance(c, dict) and c.get("ticket_id") == ticket.id for c in r.get("changes", []))]
    ids = [str(r["id"]) for r in mine][-5:]
    drafts = [str(r["draft_id"]) for r in mine if isinstance(r.get("draft_id"), str)][-3:]
    text = f"Earlier conversation about this ticket (closed): subject \"{(ticket.subject or '(no subject)')[:120]}\", status now {ticket.status}"
    if ids:
        text += f", receipts {', '.join(ids)}"
    if drafts:
        text += f", Gmail drafts {', '.join(drafts)}"
    return text + ". Treat it as background only; re-read the thread if you need facts."

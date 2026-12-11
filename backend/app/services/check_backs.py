"""Check-backs (BL-181): a time an agent chose to come back to a conversation, with a note to itself.

An agent asks for one; the chat shows a card ("Will check back at ...: note") with Cancel. When the time comes the
same conversation gets a turn that names the note and the agent carries on there. The turn is unattended: its
origin is `check_back` (see app/team/policy.py), it runs with Ask-first approvals, an approval nobody answers is
denied after a timeout, and connected-app tools are not offered to it. Spend limits and the safety floor apply.

Limits (constants; loosen on purpose, not by accident):
  3 waiting per conversation, from 1 minute to 7 days ahead, a note of at most 500 characters, and at most 10
  check-back turns in a row without a person's message. A check-back more than an hour late is marked missed, never
  run quietly.

The card is an ordinary event (`card.check_back`) in the conversation. Events are append-only, so a change is a
newer event with the same `id`; the client shows the latest one for each id.
"""
import secrets
from datetime import timedelta

from sqlalchemy import func, select

from app.core.logging import get_logger
from app.db.models import Agent, Thread, Turn
from app.db.models.check_back import CheckBack
from app.db.transactions import begin_write
from app.services import thread_store as store

logger = get_logger(__name__)

ORIGIN = "check_back"
CARD_EVENT = "card.check_back"
MAX_PENDING = 3
MIN_AHEAD = timedelta(minutes=1)
# "In 1 minute" is worked out a moment before it is checked, so exactly the minimum must still pass.
MIN_AHEAD_GRACE = timedelta(seconds=15)
MAX_AHEAD = timedelta(days=7)
NOTE_MAX = 500
CHAIN_MAX = 10
LATE_LIMIT = timedelta(hours=1)
APPROVAL_TIMEOUT_SECONDS = 600.0
BATCH = 20


class Refused(Exception):
    """The request breaks a limit. The message is written for the agent to read."""


def clean_note(note) -> str:
    text = " ".join(str(note or "").split())
    if not text:
        raise Refused("Say what to check when you come back.")
    return text[:NOTE_MAX]


def card_data(check_back: CheckBack) -> dict:
    return {
        "id": check_back.id,
        "status": check_back.status,
        "due_at": check_back.due_at.isoformat(),
        "note": check_back.note,
        "detail": check_back.detail,
    }


def prompt_for(check_back: CheckBack) -> str:
    return (
        "[Check-back: you chose to come back to this conversation now. Your note to yourself:]\n"
        f"{check_back.note}\n\n"
        "[Nobody is watching this turn. Do what the note says; anything that needs permission still waits for an "
        "Allow and is denied if nobody answers. If you need to look again later, ask for another check-back.]"
    )


async def chain_length(db, thread_id: int) -> int:
    """How many of the conversation's latest turns, counting back, were check-backs."""
    origins = (await db.scalars(
        select(Turn.origin).where(Turn.thread_id == thread_id).order_by(Turn.id.desc()).limit(CHAIN_MAX + 1)
    )).all()
    count = 0
    for origin in origins:
        if origin != ORIGIN:
            break
        count += 1
    return count


def _wake(rt, thread_id: int) -> None:
    """Tell open conversation streams that a new event was stored."""
    hub = getattr(rt, "hub", None)
    if hub is not None:
        hub.notify(thread_id)


async def create(rt, *, thread_id: int, when, note, turn_id: int | None = None, now=None) -> CheckBack:
    """Save a check-back for this conversation and show its card. Raises Refused."""
    now = now or store.utcnow()
    text = clean_note(note)
    if when < now + MIN_AHEAD - MIN_AHEAD_GRACE:
        raise Refused("Pick a time at least a minute from now.")
    if when > now + MAX_AHEAD:
        raise Refused("A check-back can be at most 7 days ahead.")
    async with rt.session() as db:
        await begin_write(db)
        thread = await db.get(Thread, thread_id)
        if thread is None or thread.owner_id != rt.owner_id or thread.kind != "chat" or thread.agent_id is None \
                or thread.archived_at is not None:
            raise Refused("This conversation cannot take a check-back.")
        waiting = await db.scalar(select(func.count()).select_from(CheckBack).where(
            CheckBack.thread_id == thread_id, CheckBack.status == "pending"))
        if waiting >= MAX_PENDING:
            raise Refused(f"This conversation already has {MAX_PENDING} check-backs waiting. Cancel one first.")
        if await chain_length(db, thread_id) >= CHAIN_MAX:
            raise Refused(f"This conversation has come back by itself {CHAIN_MAX} times in a row. "
                          "Wait for the person to reply before asking for another.")
        check_back = CheckBack(
            id="cb_" + secrets.token_hex(8), owner_id=rt.owner_id, agent_id=thread.agent_id, thread_id=thread_id,
            note=text, due_at=when, status="pending", created_turn_id=turn_id,
        )
        db.add(check_back)
        await db.flush()
        await store.add_event_in_transaction(db, thread_id, CARD_EVENT, card_data(check_back), turn_id=turn_id)
        await db.commit()
    _wake(rt, thread_id)
    return check_back


async def pending_for(rt, thread_id: int) -> list[CheckBack]:
    async with rt.session() as db:
        return list((await db.scalars(select(CheckBack).where(
            CheckBack.owner_id == rt.owner_id, CheckBack.thread_id == thread_id, CheckBack.status == "pending"
        ).order_by(CheckBack.due_at))).all())


async def _finish(rt, check_back_id: str, status: str, detail: str | None = None, *, turn_id: int | None = None,
                  only_pending: bool = True, card: bool = True) -> CheckBack | None:
    """Settle one check-back and show its new card. None when it is gone or already settled."""
    async with rt.session() as db:
        await begin_write(db)
        check_back = await db.get(CheckBack, check_back_id)
        if check_back is None or check_back.owner_id != rt.owner_id or (only_pending and check_back.status != "pending"):
            return None
        check_back.status = status
        check_back.detail = detail
        check_back.updated_at = store.utcnow()
        if turn_id is not None:
            check_back.fired_turn_id = turn_id
        if card and await db.get(Thread, check_back.thread_id) is not None:
            await store.add_event_in_transaction(db, check_back.thread_id, CARD_EVENT, card_data(check_back))
        await db.commit()
    if card:
        _wake(rt, check_back.thread_id)
    return check_back


async def cancel(rt, check_back_id: str, detail: str = "Cancelled.") -> CheckBack | None:
    return await _finish(rt, check_back_id, "cancelled", detail)


async def tick(rt) -> None:
    """Start every check-back that is due. One that cannot start yet (the conversation is busy, an engine account
    is changing) stays pending and is tried again on the next tick."""
    now = store.utcnow()
    async with rt.session() as db:
        due = list((await db.scalars(select(CheckBack).where(
            CheckBack.owner_id == rt.owner_id, CheckBack.status == "pending", CheckBack.due_at <= now
        ).order_by(CheckBack.due_at).limit(BATCH))).all())
    for check_back in due:
        try:
            await _fire(rt, check_back, now)
        except Exception:  # noqa: BLE001
            logger.exception("could not start a check-back", check_back_id=check_back.id)


async def _fire(rt, check_back: CheckBack, now) -> None:
    from app.services import thread_runtime as runtime_module  # not at import: the runtime imports this package's bridge

    async with rt.session() as db:
        thread = await db.get(Thread, check_back.thread_id)
        agent = await db.get(Agent, check_back.agent_id)
        chain = await chain_length(db, check_back.thread_id) if thread is not None else 0
    if thread is None:
        await _finish(rt, check_back.id, "cancelled", "The conversation no longer exists.", card=False)
        return
    if thread.archived_at is not None or agent is None or agent.archived_at is not None or agent.owner_id != rt.owner_id:
        await _finish(rt, check_back.id, "cancelled", "The conversation or its agent was archived.")
        return
    if now - check_back.due_at > LATE_LIMIT:
        await _finish(rt, check_back.id, "missed", "It was more than an hour late, so it did not run.")
        return
    if chain >= CHAIN_MAX:
        await _finish(rt, check_back.id, "cancelled",
                      f"This conversation had already come back by itself {CHAIN_MAX} times in a row.")
        return
    try:
        turn = await rt.send_turn(
            check_back.thread_id, prompt_for(check_back), approval_mode="ask",
            approval_timeout=APPROVAL_TIMEOUT_SECONDS, team_origin=ORIGIN,
        )
    except (store.ThreadBusy, runtime_module.ProviderUnavailable):
        return  # try again on the next tick; the one-hour limit above ends the waiting
    except (runtime_module.UnknownAgent, runtime_module.AgentArchived, runtime_module.UnknownProvider,
            runtime_module.EngineModelInvalid, runtime_module.SessionBroken, store.ThreadNotFound) as exc:
        await _finish(rt, check_back.id, "missed", f"It could not start: {exc.__class__.__name__}.")
        return
    await _finish(rt, check_back.id, "fired", None, turn_id=turn.id)

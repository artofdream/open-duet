"""Automatic continue (BL-187): a stopped turn picks up again by itself, a few times at most.

Off unless the owner turns it on for an agent (`agent.auto_continue`). When a turn of that agent stops because the
engine went quiet (`engine_stalled`), ran out of time (`timeout`) or hit its length limit (`length`), the same
conversation gets one more turn that says so and asks the agent to check what it already did. It is the same line the
Continue button sends, with a note that nobody is watching.

The continuation is unattended: its origin is `auto_continue` (app/team/policy.py), it runs with Ask-first approvals,
an approval nobody answers is denied after a timeout, and connected-app tools are not offered to it. Spend limits and
the safety floor apply.

Limits (constants; loosen on purpose, not by accident):
  at most 3 automatic continues in a row without a person's message, and only when the stopped turn got somewhere
  (at least one tool call or one stored reply). Nothing continues after a Stop, a sign-in or usage-limit problem, an
  interrupted turn, a newer message from the person, an archived conversation, or a routine, webhook or channel turn.

Each decision leaves a card (`card.auto_continue`) in the conversation: "Continuing by itself (1 of 3)", or why it
stopped. Events are append-only, so a card is one event with its own `id`.
"""
from sqlalchemy import func, select

from app.core.logging import get_logger
from app.db.models import Agent, Event, Thread, Turn
from app.db.transactions import begin_write
from app.services import thread_store as store

logger = get_logger(__name__)

ORIGIN = "auto_continue"
CARD_EVENT = "card.auto_continue"
CODES = frozenset({"engine_stalled", "timeout", "length"})
CAP = 3
APPROVAL_TIMEOUT_SECONDS = 600.0
# What the stopped turn is called in the prompt, so the agent knows what to expect.
WHY = {
    "engine_stalled": "the engine went quiet",
    "timeout": "it ran out of time",
    "length": "the answer hit its length limit",
}
# Why it stopped continuing, written for the person.
STOP_TEXT = {
    "limit": f"Stopped continuing by itself after {CAP} tries. Press Continue to go on.",
    "no_progress": "Stopped continuing by itself: the last try got nowhere (no tool call and no reply). Press Continue to go on.",
    "could_not_start": "Could not continue by itself. Press Continue to try again.",
}


def prompt_for(code: str) -> str:
    return (
        f"Continue where you left off. Your last turn stopped before it finished ({WHY.get(code, 'it stopped')}). "
        "Check what you already did before sending or changing anything again.\n\n"
        "[This continuation started by itself and nobody is watching. Anything that needs permission still waits for an "
        "Allow and is denied if nobody answers.]"
    )


async def chain_length(db, thread_id: int) -> int:
    """How many of the conversation's latest turns, counting back, were automatic continues."""
    origins = (await db.scalars(
        select(Turn.origin).where(Turn.thread_id == thread_id).order_by(Turn.id.desc()).limit(CAP + 1)
    )).all()
    count = 0
    for origin in origins:
        if origin != ORIGIN:
            break
        count += 1
    return count


async def made_progress(db, turn_id: int) -> bool:
    """The turn called a tool or stored a reply, so another try is not starting from nothing."""
    found = await db.scalar(
        select(func.count()).select_from(Event).where(
            Event.turn_id == turn_id, Event.type.in_(("tool.started", "assistant.message"))
        )
    )
    return bool(found)


async def _card(rt, thread_id: int, turn_id: int, status: str, *, n: int | None = None, reason: str | None = None) -> None:
    data = {"id": f"auto-{turn_id}", "status": status, "n": n, "cap": CAP,
            "detail": STOP_TEXT.get(reason) if reason else None}
    async with rt.session() as db:
        await begin_write(db)
        if await db.get(Thread, thread_id) is not None:
            await store.add_event_in_transaction(db, thread_id, CARD_EVENT, data)
        await db.commit()
    hub = getattr(rt, "hub", None)
    if hub is not None:
        hub.notify(thread_id)


async def after_turn(rt, run, outcome) -> None:
    """The runtime calls this once a turn is settled and its run is gone. Never raises."""
    try:
        if (run.recorder.lost or outcome.status != "failed" or outcome.error_code not in CODES
                or run.agent_id is None or run.internal or getattr(run.ctx, "draft_only", False)):
            return
        await consider(rt, run.turn_id)
    except Exception:  # noqa: BLE001
        logger.exception("could not decide whether to continue by itself", turn_id=run.turn_id)


async def consider(rt, turn_id: int) -> str:
    """Decide for one settled turn and, when it is time, send the continuation. Returns what happened:
    "continued", "stopped" (a card says why) or "skipped" (nothing to say)."""
    from app.services import thread_runtime as runtime_module  # not at import: the runtime imports this module

    async with rt.session() as db:
        turn = await db.get(Turn, turn_id)
        thread = await db.get(Thread, turn.thread_id) if turn is not None else None
        agent = await db.get(Agent, thread.agent_id) if thread is not None and thread.agent_id is not None else None
        if (turn is None or thread is None or agent is None or not agent.auto_continue or agent.archived_at is not None
                or agent.owner_id != rt.owner_id or thread.archived_at is not None or thread.kind != "chat"
                or turn.status != "failed" or turn.error_code not in CODES
                or turn.origin not in (None, "person", ORIGIN)):
            return "skipped"
        newest = await db.scalar(select(func.max(Turn.id)).where(Turn.thread_id == thread.id))
        if newest != turn.id or await store.running_turn_id(db, thread.id) is not None:
            return "skipped"  # the person already moved on
        chain = await chain_length(db, thread.id)
        progressed = await made_progress(db, turn.id)
        code, thread_id = turn.error_code, thread.id
    if chain >= CAP:
        await _card(rt, thread_id, turn_id, "stopped", n=chain, reason="limit")
        return "stopped"
    if not progressed:
        await _card(rt, thread_id, turn_id, "stopped", n=chain, reason="no_progress")
        return "stopped"
    await _card(rt, thread_id, turn_id, "continued", n=chain + 1)
    try:
        await rt.send_turn(
            thread_id, prompt_for(code), approval_mode="ask",
            approval_timeout=APPROVAL_TIMEOUT_SECONDS, team_origin=ORIGIN,
        )
    except (store.ThreadBusy, runtime_module.ProviderUnavailable, runtime_module.UnknownAgent,
            runtime_module.AgentArchived, runtime_module.UnknownProvider, runtime_module.EngineModelInvalid,
            runtime_module.SessionBroken, store.ThreadNotFound) as exc:
        logger.info("automatic continue did not start", thread_id=thread_id, reason=exc.__class__.__name__)
        await _card(rt, thread_id, turn_id, "stopped", n=chain, reason="could_not_start")
        return "stopped"
    return "continued"

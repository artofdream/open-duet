"""Check-backs (BL-181): limits, the card, starting the turn, busy and late handling, chain limit, cancel."""
import asyncio
from datetime import timedelta

import pytest
from sqlalchemy import delete, select, update

from app.db.models import Event, Thread, Turn
from app.db.models.check_back import CheckBack
from app.services import check_backs, thread_store
from app.services.provider_adapter import TurnOutcome
from tests.services.thread_harness import cleanup, finished, owner, sessions, wait_until  # noqa: F401
from tests.team.test_delegation import team  # noqa: F401


@pytest.fixture
async def room(team, sessions, owner):  # noqa: F811
    rt, engine, lead, one, two = team
    thread = await rt.create_thread(agent_id=lead.id, title="Check-backs")
    yield rt, engine, lead, thread
    async with sessions() as db:
        await db.execute(delete(CheckBack).where(CheckBack.owner_id == owner))
        await db.commit()


def soon(minutes=30):
    return thread_store.utcnow() + timedelta(minutes=minutes)


async def make_due(sessions, check_back_id, minutes_late=1):
    async with sessions() as db:
        await db.execute(update(CheckBack).where(CheckBack.id == check_back_id).values(
            due_at=thread_store.utcnow() - timedelta(minutes=minutes_late)))
        await db.commit()


async def row(sessions, check_back_id):
    async with sessions() as db:
        return await db.get(CheckBack, check_back_id)


async def cards(sessions, thread_id):
    async with sessions() as db:
        return [e.data for e in (await db.scalars(select(Event).where(
            Event.thread_id == thread_id, Event.type == check_backs.CARD_EVENT).order_by(Event.seq))).all()]


async def test_a_check_back_is_saved_with_a_card_and_a_cleaned_note(room, sessions):
    rt, engine, lead, thread = room
    made = await check_backs.create(rt, thread_id=thread.id, when=soon(), note="  look at\n the   build  ")
    assert made.status == "pending" and made.note == "look at the build" and made.agent_id == lead.id
    shown = await cards(sessions, thread.id)
    assert len(shown) == 1 and shown[0]["id"] == made.id and shown[0]["status"] == "pending"
    assert [c.id for c in await check_backs.pending_for(rt, thread.id)] == [made.id]


async def test_limits_are_refused_in_words_an_agent_can_read(room):
    rt, engine, lead, thread = room
    with pytest.raises(check_backs.Refused, match="at least a minute"):
        await check_backs.create(rt, thread_id=thread.id, when=soon(0), note="x")
    with pytest.raises(check_backs.Refused, match="at least a minute"):
        await check_backs.create(rt, thread_id=thread.id, when=thread_store.utcnow() + timedelta(seconds=30), note="x")
    with pytest.raises(check_backs.Refused, match="7 days"):
        await check_backs.create(rt, thread_id=thread.id, when=soon(60 * 24 * 8), note="x")
    with pytest.raises(check_backs.Refused, match="what to check"):
        await check_backs.create(rt, thread_id=thread.id, when=soon(), note="   ")
    for n in range(check_backs.MAX_PENDING):
        await check_backs.create(rt, thread_id=thread.id, when=soon(10 + n), note=f"n{n}")
    with pytest.raises(check_backs.Refused, match="Cancel one first"):
        await check_backs.create(rt, thread_id=thread.id, when=soon(), note="one too many")
    long = await check_backs.create(rt, thread_id=(await rt.create_thread(agent_id=thread.agent_id, title="b")).id,
                                    when=soon(), note="y" * 2000)
    assert len(long.note) == check_backs.NOTE_MAX


async def test_a_conversation_that_cannot_take_one_is_refused(room, sessions):
    rt, engine, lead, thread = room
    with pytest.raises(check_backs.Refused, match="cannot take"):
        await check_backs.create(rt, thread_id=10**9, when=soon(), note="x")
    async with sessions() as db:
        await db.execute(update(Thread).where(Thread.id == thread.id).values(archived_at=thread_store.utcnow()))
        await db.commit()
    with pytest.raises(check_backs.Refused, match="cannot take"):
        await check_backs.create(rt, thread_id=thread.id, when=soon(), note="x")


async def test_nothing_runs_before_it_is_due(room, sessions):
    rt, engine, lead, thread = room
    made = await check_backs.create(rt, thread_id=thread.id, when=soon(), note="later")
    await check_backs.tick(rt)
    assert (await row(sessions, made.id)).status == "pending" and not engine.contexts


async def test_a_due_check_back_runs_in_the_same_conversation_as_an_unattended_turn(room, sessions):
    rt, engine, lead, thread = room
    made = await check_backs.create(rt, thread_id=thread.id, when=soon(), note="see if the report is ready")
    await make_due(sessions, made.id)
    await check_backs.tick(rt)
    await finished(sessions, thread.id)
    after = await row(sessions, made.id)
    assert after.status == "fired" and after.fired_turn_id is not None
    async with sessions() as db:
        turn = await db.get(Turn, after.fired_turn_id)
    assert turn.thread_id == thread.id and turn.origin == check_backs.ORIGIN
    assert "see if the report is ready" in turn.prompt_text and "Nobody is watching" in turn.prompt_text
    assert [c["status"] for c in await cards(sessions, thread.id)] == ["pending", "fired"]
    await check_backs.tick(rt)
    assert len(engine.contexts) == 1  # a fired check-back never runs twice


async def test_a_busy_conversation_waits_for_the_next_tick(room, sessions):
    rt, engine, lead, thread = room
    release = asyncio.Event()

    async def hold(ctx, sink, gate):
        await release.wait()
        return TurnOutcome("succeeded", result="done")

    engine.handlers[thread.id] = hold
    await rt.send_turn(thread.id, "work on this")
    made = await check_backs.create(rt, thread_id=thread.id, when=soon(), note="after the work")
    await make_due(sessions, made.id)
    await check_backs.tick(rt)
    assert (await row(sessions, made.id)).status == "pending"
    release.set()
    await wait_until(lambda: not rt._runs)
    engine.handlers.pop(thread.id)
    await check_backs.tick(rt)
    assert (await row(sessions, made.id)).status == "fired"
    await finished(sessions, thread.id, count=2)


async def test_one_more_than_an_hour_late_is_marked_missed_not_run(room, sessions):
    rt, engine, lead, thread = room
    made = await check_backs.create(rt, thread_id=thread.id, when=soon(), note="too late")
    await make_due(sessions, made.id, minutes_late=61)
    await check_backs.tick(rt)
    after = await row(sessions, made.id)
    assert after.status == "missed" and "more than an hour" in after.detail and not engine.contexts
    assert [c["status"] for c in await cards(sessions, thread.id)] == ["pending", "missed"]


async def test_cancel_settles_it_and_it_never_runs(room, sessions):
    rt, engine, lead, thread = room
    made = await check_backs.create(rt, thread_id=thread.id, when=soon(), note="never mind")
    assert (await check_backs.cancel(rt, made.id)).status == "cancelled"
    assert await check_backs.cancel(rt, made.id) is None  # already settled
    await make_due(sessions, made.id)
    await check_backs.tick(rt)
    assert (await row(sessions, made.id)).status == "cancelled" and not engine.contexts
    assert [c["status"] for c in await cards(sessions, thread.id)] == ["pending", "cancelled"]


async def test_an_archived_conversation_cancels_what_was_waiting(room, sessions):
    rt, engine, lead, thread = room
    made = await check_backs.create(rt, thread_id=thread.id, when=soon(), note="x")
    async with sessions() as db:
        await db.execute(update(Thread).where(Thread.id == thread.id).values(archived_at=thread_store.utcnow()))
        await db.commit()
    await make_due(sessions, made.id)
    await check_backs.tick(rt)
    after = await row(sessions, made.id)
    assert after.status == "cancelled" and "archived" in after.detail and not engine.contexts


async def test_a_chain_of_check_backs_stops_until_the_person_replies(room, sessions, monkeypatch):
    rt, engine, lead, thread = room
    monkeypatch.setattr(check_backs, "CHAIN_MAX", 1)
    first = await check_backs.create(rt, thread_id=thread.id, when=soon(), note="first")
    await make_due(sessions, first.id)
    await check_backs.tick(rt)
    await finished(sessions, thread.id)
    with pytest.raises(check_backs.Refused, match="1 times in a row"):
        await check_backs.create(rt, thread_id=thread.id, when=soon(), note="again")
    await rt.send_turn(thread.id, "a person writes")
    await finished(sessions, thread.id, count=2)
    again = await check_backs.create(rt, thread_id=thread.id, when=soon(), note="again")
    assert again.status == "pending"


async def test_exactly_the_minimum_passes_even_when_the_time_was_worked_out_a_moment_earlier(room, sessions):
    """The live check found that "in 1 minute" was refused: the tool works out now + 1 minute, and the service then
    checks it a few milliseconds later. The tool's own description allows 1 minute, so it must pass."""
    from app.services import checkback_bridge

    rt, engine, lead, thread = room
    when = checkback_bridge.resolve_time({"in_minutes": 1}, thread_store.utcnow())
    await asyncio.sleep(0.05)
    made = await check_backs.create(rt, thread_id=thread.id, when=when, note="the exact minimum")
    assert made.status == "pending"

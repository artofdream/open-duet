"""Automatic continue (BL-187): off by default, the three stop reasons, progress, the cap, and who is left alone."""
import pytest
from sqlalchemy import select, update

from app.db.models import Agent, Event, Thread, Turn
from app.services import auto_continue, thread_store
from app.services.provider_adapter import TurnOutcome
from tests.services.thread_harness import cleanup, finished, owner, sessions, wait_until  # noqa: F401
from tests.team.test_delegation import team  # noqa: F401


@pytest.fixture
async def room(team, sessions):  # noqa: F811
    rt, engine, lead, one, two = team
    thread = await rt.create_thread(agent_id=lead.id, title="Auto continue")
    return rt, engine, lead, thread, sessions


async def switch(sessions, agent_id, on=True):
    async with sessions() as db:
        await db.execute(update(Agent).where(Agent.id == agent_id).values(auto_continue=on))
        await db.commit()


def stops(code, *, progress=True):
    """An engine whose every turn does some work and then stops for `code`."""
    async def handler(ctx, sink, gate):
        if progress:
            await sink.emit("tool.started", {"call_id": f"c{len(ctx.prompt)}", "name": "Read", "input": {}})
        return TurnOutcome("failed", error="stopped", error_code=code)
    return handler


async def cards(sessions, thread_id):
    async with sessions() as db:
        return [e.data for e in (await db.scalars(select(Event).where(
            Event.thread_id == thread_id, Event.type == auto_continue.CARD_EVENT).order_by(Event.seq))).all()]


async def turns(sessions, thread_id):
    async with sessions() as db:
        return list((await db.scalars(select(Turn).where(Turn.thread_id == thread_id).order_by(Turn.id))).all())


async def settle(rt, sessions, thread_id, count):
    await finished(sessions, thread_id, count=count)
    await wait_until(lambda: not rt._runs and not rt.notices.tasks)


@pytest.mark.parametrize("code, why", [("timeout", "ran out of time"), ("engine_stalled", "went quiet"),
                                       ("length", "length limit")])
async def test_a_stopped_turn_with_progress_continues_once_the_agent_opted_in(room, code, why):
    rt, engine, lead, thread, sessions = room
    await switch(sessions, lead.id)
    calls = []

    async def first_then_ok(ctx, sink, gate):
        calls.append(ctx.prompt)
        if len(calls) == 1:
            return await stops(code)(ctx, sink, gate)
        await sink.emit("assistant.message", {"text": "finished"})
        return TurnOutcome("succeeded", result="finished")

    engine.handlers[thread.id] = first_then_ok
    await rt.send_turn(thread.id, "do the long job")
    await settle(rt, sessions, thread.id, 2)
    both = await turns(sessions, thread.id)
    assert [t.origin for t in both] == ["person", auto_continue.ORIGIN]
    assert both[1].prompt_text.startswith("Continue where you left off.") and why in both[1].prompt_text
    assert "nobody is watching" in both[1].prompt_text
    shown = await cards(sessions, thread.id)
    assert [(c["status"], c["n"], c["cap"]) for c in shown] == [("continued", 1, auto_continue.CAP)]


async def test_it_is_off_unless_the_agent_turned_it_on(room):
    rt, engine, lead, thread, sessions = room
    engine.handlers[thread.id] = stops("timeout")
    await rt.send_turn(thread.id, "do the long job")
    await settle(rt, sessions, thread.id, 1)
    assert len(await turns(sessions, thread.id)) == 1 and not await cards(sessions, thread.id)


async def test_a_stop_with_no_tool_call_and_no_reply_does_not_continue(room):
    rt, engine, lead, thread, sessions = room
    await switch(sessions, lead.id)
    engine.handlers[thread.id] = stops("engine_stalled", progress=False)
    await rt.send_turn(thread.id, "do the long job")
    await settle(rt, sessions, thread.id, 1)
    assert len(await turns(sessions, thread.id)) == 1
    shown = await cards(sessions, thread.id)
    assert [c["status"] for c in shown] == ["stopped"] and "got nowhere" in shown[0]["detail"]


async def test_it_gives_up_after_the_cap_and_says_so(room):
    rt, engine, lead, thread, sessions = room
    await switch(sessions, lead.id)
    engine.handlers[thread.id] = stops("timeout")
    await rt.send_turn(thread.id, "do the long job")
    total = 1 + auto_continue.CAP
    await settle(rt, sessions, thread.id, total)
    await wait_until(lambda: not rt._runs and not rt.notices.tasks)
    both = await turns(sessions, thread.id)
    assert len(both) == total and [t.origin for t in both[1:]] == [auto_continue.ORIGIN] * auto_continue.CAP
    shown = await cards(sessions, thread.id)
    assert [c["status"] for c in shown] == ["continued"] * auto_continue.CAP + ["stopped"]
    assert "after 3 tries" in shown[-1]["detail"]
    assert [c["n"] for c in shown[:-1]] == [1, 2, 3]


async def test_a_person_message_starts_the_count_again(room):
    rt, engine, lead, thread, sessions = room
    await switch(sessions, lead.id)
    engine.handlers[thread.id] = stops("timeout")
    await rt.send_turn(thread.id, "first")
    await settle(rt, sessions, thread.id, 1 + auto_continue.CAP)
    await rt.send_turn(thread.id, "a person writes")
    await settle(rt, sessions, thread.id, 2 + 2 * auto_continue.CAP)
    both = await turns(sessions, thread.id)
    assert len(both) == 2 + 2 * auto_continue.CAP


@pytest.mark.parametrize("code", ["stopped", "auth_required", "interrupted", "provider_error"])
async def test_other_endings_never_continue(room, code):
    rt, engine, lead, thread, sessions = room
    await switch(sessions, lead.id)
    engine.handlers[thread.id] = stops(code)
    await rt.send_turn(thread.id, "do the long job")
    await settle(rt, sessions, thread.id, 1)
    assert len(await turns(sessions, thread.id)) == 1 and not await cards(sessions, thread.id)


async def test_a_newer_message_or_an_archived_conversation_is_left_alone(room):
    rt, engine, lead, thread, sessions = room
    await switch(sessions, lead.id)
    engine.handlers[thread.id] = stops("timeout")
    await rt.send_turn(thread.id, "do the long job")
    await settle(rt, sessions, thread.id, 1 + auto_continue.CAP)
    first = (await turns(sessions, thread.id))[0]
    assert await auto_continue.consider(rt, first.id) == "skipped"  # later turns exist
    async with sessions() as db:
        last = (await turns(sessions, thread.id))[-1]
        await db.execute(update(Thread).where(Thread.id == thread.id).values(archived_at=thread_store.utcnow()))
        await db.commit()
    assert await auto_continue.consider(rt, last.id) == "skipped"


async def test_an_unattended_origin_is_never_continued(room):
    rt, engine, lead, thread, sessions = room
    await switch(sessions, lead.id)
    engine.handlers[thread.id] = stops("timeout")
    await rt.send_turn(thread.id, "from a routine", team_origin="routine")
    await settle(rt, sessions, thread.id, 1)
    assert len(await turns(sessions, thread.id)) == 1 and not await cards(sessions, thread.id)


async def test_the_continuation_runs_ask_first_and_unattended(room):
    rt, engine, lead, thread, sessions = room
    await switch(sessions, lead.id)
    seen = []

    async def handler(ctx, sink, gate):
        seen.append((ctx.approval_mode, ctx.team.origin if getattr(ctx, "team", None) else None))
        if len(seen) == 1:
            return await stops("timeout")(ctx, sink, gate)
        return TurnOutcome("succeeded", result="ok")

    engine.handlers[thread.id] = handler
    await rt.send_turn(thread.id, "work", approval_mode="auto")
    await settle(rt, sessions, thread.id, 2)
    assert seen[1][0] == "ask"

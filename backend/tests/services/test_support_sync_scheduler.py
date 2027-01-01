"""The owner's optional 'Sync automatically' timer: off by default, one planned time per agent with jitter, never over a running
sync or sort, backoff after failures, stops when Gmail is off or the agent is archived or no longer a support worker, a restart
means at most one sync, and the plan survives in the agent's settings file. Gmail and the engine are fakes; the clock is ours."""
import asyncio
from datetime import UTC, datetime, timedelta

import pytest

from app.db.models import Agent
from app.services import agent_skills, support_auto, support_settings, support_sync_scheduler as sched, support_tickets
from tests.services.test_composio_bridge import world  # noqa: F401
from tests.services.test_composio_gmail_share import ACCOUNT, fake, gmail_account, grant  # noqa: F401
from tests.services.test_support_tickets import CUSTOMER, mail, message, tickets  # noqa: F401
from tests.services.thread_harness import cleanup, owner, sessions  # noqa: F401

START = 1_800_000_000.0


class Clock:
    def __init__(self):
        self.now = START

    def __call__(self):
        return self.now


@pytest.fixture(autouse=True)
def fresh(monkeypatch):
    monkeypatch.setattr(support_auto, "_clock", lambda: CLOCK.now)   # the new-mail debounce reads the same fake time
    support_auto.reset()
    support_tickets._SORT_THREADS.clear()
    monkeypatch.setattr(agent_skills, "is_support_worker", lambda agent_id: True)


class Calls(list):
    state: dict


@pytest.fixture
def calls(monkeypatch):
    seen, state = Calls(), {"result": {"created": 0, "reopened": 0, "waiting": 0, "checked": 1, "accounts": 1, "partial": False, "error": None}}

    async def sync(rt, agent_id):
        seen.append(agent_id)
        if isinstance(state["result"], Exception):
            raise state["result"]
        return dict(state["result"]) if state["result"] is not None else None
    monkeypatch.setattr(support_tickets, "sync", sync)
    seen.state = state
    return seen


CLOCK = Clock()


def make(rng=0.5):
    clock = CLOCK
    clock.now = START
    return sched.Scheduler(clock=clock, rng=lambda: rng), clock


def planned(agent_id):
    value = support_settings.load(agent_id)["next_sync_at"]
    return datetime.fromisoformat(value).timestamp() if value else None


async def arm(scheduler, runtime, agent_id):
    """The first tick plans the agent a few seconds out (nothing runs); step the clock to that time."""
    await scheduler.tick(runtime)
    scheduler.clock.now = planned(agent_id)


async def on(world, sessions, minutes):
    runtime, engine, agent = world
    await grant(sessions, agent, {})
    support_settings.set_auto_sync(agent.id, minutes)
    return runtime, agent


# -- the setting ------------------------------------------------------------------------------------------------------------

def test_the_setting_defaults_to_off_accepts_only_the_listed_intervals_and_keeps_the_plan_in_the_agents_file(tmp_path, monkeypatch):
    from app.services import local_claude_runner
    monkeypatch.setattr(local_claude_runner, "workspace_dir", lambda: tmp_path)
    assert support_settings.AUTO_SYNC_MINUTES == (0, 15, 30, 60, 240)
    assert support_settings.load(3)["auto_sync"] == 0 and support_settings.load(3)["next_sync_at"] is None
    for bad in (7, 5, -15, 480, True, "15"):
        with pytest.raises(ValueError):
            support_settings.set_auto_sync(3, bad)
    assert support_settings.set_auto_sync(3, 30)["auto_sync"] == 30
    when = datetime(2030, 1, 1, tzinfo=UTC)
    support_settings.set_next_sync(3, when)
    reread = support_settings.load(3)                       # a fresh read of the file: this is what a restart sees
    assert reread["auto_sync"] == 30 and reread["next_sync_at"] == when.isoformat()
    support_settings.mark_synced(3)
    support_settings.save(3, filter="label:x")
    assert support_settings.load(3)["next_sync_at"] == when.isoformat() and support_settings.load(3)["last_synced_at"]
    assert support_settings.set_auto_sync(3, 60)["next_sync_at"] is None    # a new interval is planned again from now
    (tmp_path / "agents" / "3" / "support-settings.json").write_text('{"auto_sync": 99, "next_sync_at": "garbage"}')
    assert support_settings.load(3)["auto_sync"] == 0 and support_settings.load(3)["next_sync_at"] is None


# -- when it runs -----------------------------------------------------------------------------------------------------------

async def test_nothing_runs_while_the_setting_is_off(world, sessions, calls):
    runtime, engine, agent = world
    await grant(sessions, agent, {})
    scheduler, clock = make()
    for _ in range(3):
        await scheduler.tick(runtime)
        clock.now += 10_000
    assert calls == [] and support_settings.load(agent.id)["next_sync_at"] is None


async def test_it_syncs_on_the_interval_with_jitter_and_plans_the_next_time_in_the_settings_file(world, sessions, calls):
    runtime, agent = await on(world, sessions, 15)
    scheduler, clock = make(rng=0.5)
    await scheduler.tick(runtime)                            # first sight: planned a few seconds out, nothing yet
    assert calls == [] and planned(agent.id) == START + 10
    clock.now = START + 10
    await scheduler.tick(runtime)
    assert calls == [agent.id]
    assert planned(agent.id) == START + 10 + 15 * 60 + 0.5 * 60        # interval + jitter (at most a minute)
    clock.now = START + 10 + 15 * 60 - 1
    await scheduler.tick(runtime)
    assert calls == [agent.id]                                         # not due yet
    clock.now = START + 10 + 15 * 60 + 30
    await scheduler.tick(runtime)
    assert calls == [agent.id, agent.id]


def test_jitter_is_a_tenth_of_the_interval_and_at_most_a_minute():
    low, high = sched.Scheduler(rng=lambda: 0.0), sched.Scheduler(rng=lambda: 1.0)
    assert low.jitter(900) == 0 and high.jitter(900) == 60 and high.jitter(240 * 60) == 60
    assert sched.Scheduler(rng=lambda: 1.0).jitter(300) == 30


async def test_two_agents_get_different_jitter_so_they_do_not_fire_together():
    values = iter([0.1, 0.9])
    scheduler = sched.Scheduler(rng=lambda: next(values))
    assert scheduler.delay_after(1, 900) != scheduler.delay_after(2, 900)


async def test_a_sync_found_tickets_are_sorted_by_the_timer_too(world, mail, sessions):
    runtime, agent = await on(world, sessions, 15)
    sent = []

    async def send_turn(thread_id, prompt, **kw):
        if not prompt.startswith("You did not record"):
            sent.append(prompt)
    runtime.send_turn = send_turn
    mail.rows = [message("t1", 1), message("t2", 2)]
    scheduler, clock = make(rng=0.0)
    await scheduler.tick(runtime)
    await scheduler.tick(runtime)
    assert set(await tickets(sessions)) == {"t1", "t2"} and len(sent) == 1 and sent[0].count("thread_id=t") == 2
    assert support_settings.load(agent.id)["auto_sort_used"] == 2 and support_settings.load(agent.id)["last_synced_at"]


# -- overlap and debounce ---------------------------------------------------------------------------------------------------

async def test_it_never_runs_over_a_running_sync_or_sort_of_the_same_agent_and_tries_again_at_the_next_tick(world, sessions, calls, monkeypatch):
    runtime, agent = await on(world, sessions, 15)
    scheduler, clock = make()
    await arm(scheduler, runtime, agent.id)                  # due now
    async with support_auto.lock_for(agent.id):              # a manual Refresh or a new-mail sync is running
        await scheduler.tick(runtime)
    assert calls == []
    monkeypatch.setattr(support_tickets, "sort_busy", lambda rt, agent_id: True)
    await scheduler.tick(runtime)
    assert calls == []
    monkeypatch.setattr(support_tickets, "sort_busy", lambda rt, agent_id: False)
    await scheduler.tick(runtime)
    assert calls == [agent.id]


async def test_it_shares_the_sixty_second_new_mail_debounce(world, sessions, calls):
    runtime, agent = await on(world, sessions, 15)
    scheduler, clock = make()
    await arm(scheduler, runtime, agent.id)
    support_auto._last[agent.id] = clock.now - 10            # a new-mail sync started ten seconds ago
    now = clock.now
    await scheduler.tick(runtime)
    assert calls == [] and planned(agent.id) == now + 50      # held back to the end of the window
    clock.now = now + 50
    await scheduler.tick(runtime)
    assert calls == [agent.id]


# -- failures ---------------------------------------------------------------------------------------------------------------

async def test_failures_back_off_exponentially_up_to_an_hour_and_a_success_resets_and_nothing_is_raised(world, sessions, calls):
    runtime, agent = await on(world, sessions, 15)
    scheduler, clock = make(rng=0.0)                          # no jitter: the first sync is due at once
    calls.state["result"] = RuntimeError("gmail is down")
    gaps = []
    for _ in range(8):
        before = clock.now
        await scheduler.tick(runtime)                         # never raises
        gaps.append(planned(agent.id) - before)
        clock.now = planned(agent.id)
    assert gaps[0] == 900 + 120 and gaps[1] == 900 + 240 and gaps[2] == 900 + 480
    assert max(gaps) == 900 + 3600 and gaps[-1] == 900 + 3600           # capped at an hour beyond the interval
    calls.state["result"] = {"created": 0, "reopened": 0, "waiting": 0, "checked": 1, "accounts": 1, "partial": False, "error": None}
    before = clock.now
    await scheduler.tick(runtime)
    assert planned(agent.id) - before == 900 and agent.id not in scheduler.failures      # back to the normal interval


async def test_a_sync_that_reports_an_error_or_no_agent_counts_as_a_failure(world, sessions, calls):
    runtime, agent = await on(world, sessions, 15)
    scheduler, clock = make()
    await arm(scheduler, runtime, agent.id)
    calls.state["result"] = {"created": 0, "reopened": 0, "waiting": 0, "checked": 0, "accounts": 0, "partial": False, "error": "unavailable"}
    await scheduler.tick(runtime)
    assert scheduler.failures[agent.id] == 1
    clock.now = planned(agent.id)
    calls.state["result"] = None
    await scheduler.tick(runtime)
    assert scheduler.failures[agent.id] == 2


async def test_one_agents_failure_never_stops_the_other_agents_or_the_loop(world, sessions, calls, owner, monkeypatch):
    from app.services import agent_store
    runtime, agent = await on(world, sessions, 15)
    async with sessions() as db:
        other = await agent_store.create_agent(db, owner_id=owner, name="Other")
    await grant(sessions, other, {})
    support_settings.set_auto_sync(other.id, 15)
    real = sched.Scheduler._one

    async def flaky(self, rt, agent_id):
        if agent_id == agent.id:
            raise RuntimeError("boom")
        await real(self, rt, agent_id)
    monkeypatch.setattr(sched.Scheduler, "_one", flaky)
    scheduler, clock = make(rng=0.0)
    await scheduler.tick(runtime)
    await scheduler.tick(runtime)
    assert calls == [other.id]


# -- when it stops ----------------------------------------------------------------------------------------------------------

async def test_it_stops_and_clears_the_plan_when_gmail_is_turned_off_and_resumes_when_it_is_back(world, sessions, calls):
    runtime, agent = await on(world, sessions, 15)
    scheduler, clock = make()
    await scheduler.tick(runtime)
    assert planned(agent.id) == START + 10
    await grant(sessions, agent, {}, accounts=())            # Gmail turned off for this agent
    clock.now = START + 20
    await scheduler.tick(runtime)
    assert calls == [] and planned(agent.id) is None and agent.id not in scheduler.planned
    assert support_settings.load(agent.id)["auto_sync"] == 15           # the owner's choice is kept
    await grant(sessions, agent, {})
    await arm(scheduler, runtime, agent.id)
    await scheduler.tick(runtime)
    assert calls == [agent.id]


async def test_it_stops_for_an_archived_agent_and_for_one_that_is_no_longer_a_support_worker(world, sessions, calls, monkeypatch):
    runtime, agent = await on(world, sessions, 15)
    scheduler, clock = make()
    await scheduler.tick(runtime)
    monkeypatch.setattr(agent_skills, "is_support_worker", lambda agent_id: False)
    clock.now = START + 20
    await scheduler.tick(runtime)
    assert calls == [] and planned(agent.id) is None
    monkeypatch.setattr(agent_skills, "is_support_worker", lambda agent_id: True)
    await scheduler.tick(runtime)
    assert planned(agent.id) == START + 30
    async with sessions() as db:
        row = await db.get(Agent, agent.id)
        row.archived_at = datetime.now(UTC)
        await db.commit()
    clock.now = START + 40
    await scheduler.tick(runtime)
    assert calls == [] and planned(agent.id) is None


async def test_turning_the_setting_off_clears_the_plan(world, sessions, calls):
    runtime, agent = await on(world, sessions, 15)
    scheduler, clock = make()
    await scheduler.tick(runtime)
    assert planned(agent.id) is not None
    support_settings.set_auto_sync(agent.id, 0)
    await scheduler.tick(runtime)
    assert planned(agent.id) is None and calls == []


async def test_a_changed_interval_is_planned_again_from_now(world, sessions, calls):
    runtime, agent = await on(world, sessions, 240)
    scheduler, clock = make()
    await scheduler.tick(runtime)
    clock.now = START + 5
    support_settings.set_auto_sync(agent.id, 15)
    await scheduler.tick(runtime)
    assert planned(agent.id) == START + 15 and calls == []
    clock.now = START + 15
    await scheduler.tick(runtime)
    assert calls == [agent.id] and planned(agent.id) == START + 15 + 900 + 30


# -- restart ----------------------------------------------------------------------------------------------------------------

async def test_after_a_restart_one_sync_runs_when_overdue_and_never_one_per_missed_interval(world, sessions, calls):
    runtime, agent = await on(world, sessions, 15)
    support_settings.set_next_sync(agent.id, datetime.fromtimestamp(START - 5 * 3600, UTC))     # the app was closed for hours
    support_settings.mark_synced(agent.id, datetime.fromtimestamp(START - 5 * 3600, UTC))
    scheduler, clock = make(rng=0.5)                                                           # a new process: no memory
    for _ in range(5):
        await scheduler.tick(runtime)
        clock.now += 15
    assert calls == [agent.id]                                                                  # one sync, not twenty
    assert planned(agent.id) > clock.now and planned(agent.id) - (START + 10) >= 900


async def test_after_a_restart_a_future_plan_is_kept_and_a_recent_sync_is_waited_out(world, sessions, calls):
    runtime, agent = await on(world, sessions, 30)
    support_settings.set_next_sync(agent.id, datetime.fromtimestamp(START + 600, UTC))
    scheduler, clock = make(rng=0.0)
    await scheduler.tick(runtime)
    assert planned(agent.id) == START + 600 and calls == []
    support_settings.set_next_sync(agent.id, None)
    support_settings.mark_synced(agent.id, datetime.fromtimestamp(START - 600, UTC))           # synced ten minutes ago
    scheduler2, _ = make(rng=0.0)
    await scheduler2.tick(runtime)
    assert planned(agent.id) == START - 600 + 30 * 60 and calls == []


# -- where it is started ----------------------------------------------------------------------------------------------------

async def test_main_starts_the_timer_beside_the_routine_scheduler_and_only_where_that_scheduler_runs(monkeypatch):
    import inspect

    from app import main
    from app.services import routine_service

    assert "_support_sync_tick" in inspect.getsource(main._serving) and main.SUPPORT_SYNC_TICK_SECONDS == 30
    ran = []

    async def fake_tick():
        ran.append(1)
    monkeypatch.setattr(sched, "tick", fake_tick)
    monkeypatch.setattr(routine_service.scheduler, "enabled", False)
    await main._support_sync_tick()
    assert ran == []                                         # another backend holds the scheduler lock
    monkeypatch.setattr(routine_service.scheduler, "enabled", True)
    await main._support_sync_tick()
    assert ran == [1]

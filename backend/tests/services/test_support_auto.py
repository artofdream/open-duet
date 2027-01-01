"""Tickets stay current without Refresh: a new-mail event runs the ticket sync (debounced, per agent, failure-safe),
and, unless the owner switched automatic sorting off (it is on by default), starts the sort run within a daily cap and never
over a running sort. Every sync path (button, chat tool, new-mail event, timer) ends in support_auto.sync_and_sort.
Gmail and the engine are fakes; no real mailbox is read."""
import asyncio

import pytest

from app.db.models import SupportTicket
from app.services import agent_skills, support_auto, support_settings, support_tickets
from tests.services.test_composio_bridge import world  # noqa: F401
from tests.services.test_composio_gmail_share import ACCOUNT, GmailFake, fake, gmail_account, grant  # noqa: F401
from tests.services.test_support_tickets import CUSTOMER, MailFake, mail, message, tickets  # noqa: F401
from tests.services.thread_harness import cleanup, owner, sessions  # noqa: F401


@pytest.fixture(autouse=True)
def fresh(monkeypatch):
    support_auto.reset()
    support_tickets._SORT_THREADS.clear()
    monkeypatch.setattr(agent_skills, "is_support_worker", lambda agent_id: True)


class Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


async def review_tickets(sessions, agent, count, prefix="n"):
    async with sessions() as db:
        for n in range(count):
            db.add(SupportTicket(owner_id=agent.owner_id, agent_id=agent.id, account_id=ACCOUNT, thread_id=f"{prefix}{n}",
                                 status="review", customer=CUSTOMER, subject="Help"))
        await db.commit()


def recorder():
    sent = []

    async def send_turn(thread_id, prompt, **kwargs):
        if not prompt.startswith("You did not record"):  # the one follow-up of a sort that recorded nothing is not a new sort
            sent.append(prompt)
    return sent, send_turn


def fake_sync(monkeypatch, calls, created=0):
    async def sync(rt, agent_id):
        calls.append(agent_id)
        return {"created": created, "reopened": 0, "waiting": 0, "checked": 1, "accounts": 1, "partial": False, "error": None}
    monkeypatch.setattr(support_tickets, "sync", sync)


# -- the trigger path ---------------------------------------------------------------------------------------------------

async def test_a_new_mail_event_syncs_once_per_minute_per_agent_and_events_inside_the_window_share_one_trailing_sync(monkeypatch):
    clock, calls = Clock(), []
    monkeypatch.setattr(support_auto, "_clock", clock)
    monkeypatch.setattr(support_auto, "DEBOUNCE_SECONDS", 0.05)
    fake_sync(monkeypatch, calls)
    assert await support_auto.request_sync(None, 1) == "synced"
    clock.now += 0.01
    assert await support_auto.request_sync(None, 1) == "scheduled"   # inside the window: one sync is held back
    assert await support_auto.request_sync(None, 1) == "pending"     # and further events join it
    assert await support_auto.request_sync(None, 2) == "synced"      # another agent has its own window
    assert calls == [1, 2]
    clock.now += 0.1
    await asyncio.sleep(0.1)
    assert calls == [1, 2, 1]                                         # exactly one trailing sync


async def test_the_debounce_is_sixty_seconds_and_a_failing_sync_never_raises(monkeypatch):
    assert support_auto.DEBOUNCE_SECONDS == 60
    clock = Clock()
    monkeypatch.setattr(support_auto, "_clock", clock)

    async def boom(rt, agent_id):
        raise RuntimeError("gmail is down")
    monkeypatch.setattr(support_tickets, "sync", boom)
    assert await support_auto.request_sync(None, 1) == "failed"


async def test_only_arrived_mail_for_a_support_worker_with_an_agent_triggers_a_sync(monkeypatch):
    calls = []
    fake_sync(monkeypatch, calls)
    support_auto.on_mail_event(None, 7, "duplicate")
    support_auto.on_mail_event(None, 7, "outside_share")
    support_auto.on_mail_event(None, None, "queued")
    await asyncio.sleep(0)
    assert calls == []
    support_auto.on_mail_event(None, 7, "queued")
    await asyncio.sleep(0.01)
    assert calls == [7]
    monkeypatch.setattr(agent_skills, "is_support_worker", lambda agent_id: False)
    support_auto.reset()
    support_auto.on_mail_event(None, 8, "merged")
    await asyncio.sleep(0.01)
    assert calls == [7]  # a plain agent is not synced


async def test_a_synced_agent_gets_a_last_synced_time_and_only_its_own_tickets_change(world, mail, sessions):
    runtime, engine, agent = world
    await grant(sessions, agent, {})
    assert support_settings.load(agent.id)["last_synced_at"] is None
    mail.rows = [message("t1", 1)]
    assert await support_auto.request_sync(runtime, agent.id) == "synced"
    assert support_settings.load(agent.id)["last_synced_at"] is not None
    assert set(await tickets(sessions)) == {"t1"}
    assert support_settings.load(agent.id + 1)["last_synced_at"] is None


# -- automatic sorting --------------------------------------------------------------------------------------------------

async def test_automatic_sorting_is_on_by_default_so_a_sync_that_found_tickets_sorts_them(world, mail, sessions):
    runtime, engine, agent = world
    await grant(sessions, agent, {})
    prefs = support_settings.load(agent.id)
    assert prefs["auto_sort"] is True and prefs["auto_sort_chosen"] is False and prefs["auto_sort_cap"] == 200 and prefs["auto_sort_used"] == 0
    sent, send_turn = recorder()
    mail.rows = [message("t1", 1), message("t2", 2)]
    result = await support_auto.run_sync(runtime, agent.id, send_turn)
    assert result["created"] == 2 and len(sent) == 1 and sent[0].count("thread_id=t") == 2
    assert result["sort"] == {"state": "started", "count": 2, "waiting": 0}
    assert support_settings.load(agent.id)["auto_sort_used"] == 2


async def test_an_owner_who_turned_automatic_sorting_off_keeps_it_off(world, mail, sessions):
    runtime, engine, agent = world
    await grant(sessions, agent, {})
    await support_tickets.set_auto_sort(runtime, agent.id, False)
    sent, send_turn = recorder()
    mail.rows = [message("t1", 1), message("t2", 2)]
    result = await support_auto.run_sync(runtime, agent.id, send_turn)
    assert result["created"] == 2 and sent == [] and result["sort"]["state"] == "off"
    assert {t.status for t in (await tickets(sessions)).values()} == {"review"}
    assert support_settings.save(agent.id, filter="label:x")["auto_sort"] is False   # another save does not turn it back on


async def test_a_file_written_before_the_choice_existed_counts_as_not_chosen(tmp_path, monkeypatch):
    from app.services import local_claude_runner
    monkeypatch.setattr(local_claude_runner, "workspace_dir", lambda: tmp_path)
    (tmp_path / "agents" / "5").mkdir(parents=True)
    (tmp_path / "agents" / "5" / "support-settings.json").write_text('{"auto_sort": false, "auto_sort_cap": 20}')
    assert support_settings.load(5)["auto_sort"] is True and support_settings.load(5)["auto_sort_cap"] == 200   # a stored number is no choice until the owner set it
    support_settings.set_auto_sort(5, False)
    assert support_settings.load(5)["auto_sort"] is False and support_settings.load(5)["auto_sort_chosen"] is True


async def test_when_on_a_sync_that_created_tickets_starts_the_sort_run_and_counts_the_threads(world, mail, sessions):
    runtime, engine, agent = world
    await grant(sessions, agent, {})
    await support_tickets.set_auto_sort(runtime, agent.id, True)
    sent, send_turn = recorder()
    mail.rows = [message("t1", 1), message("t2", 2)]
    await support_auto.run_sync(runtime, agent.id, send_turn)
    assert len(sent) == 1 and sent[0].count("thread_id=t") == 2
    assert support_settings.load(agent.id)["auto_sort_used"] == 2
    # a sync that created nothing starts nothing
    await support_auto.run_sync(runtime, agent.id, send_turn)
    assert len(sent) == 1


async def test_the_daily_cap_limits_threads_and_stops_further_sorting_until_tomorrow(world, mail, sessions):
    runtime, engine, agent = world
    await grant(sessions, agent, {})
    await support_tickets.set_auto_sort(runtime, agent.id, True, 3)
    await review_tickets(sessions, agent, 10)
    sent, send_turn = recorder()
    out = await support_auto.maybe_auto_sort(runtime, agent.id, send_turn)
    assert out == {"state": "started", "count": 3, "waiting": 7} and sent[0].count("thread_id=n") == 3
    assert support_settings.load(agent.id)["auto_sort_used"] == 3
    support_tickets._SORT_THREADS.clear()
    assert await support_auto.maybe_auto_sort(runtime, agent.id, send_turn) == {"state": "limit", "count": 0, "waiting": 10}   # cap reached (the fake sort recorded nothing, so all 10 are still in review): nothing more today
    assert len(sent) == 1
    # a new day resets the count
    import json
    path = support_settings._path(agent.id)
    data = json.loads(path.read_text())
    data["auto_sort_day"] = "2000-01-01"
    path.write_text(json.dumps(data))
    assert support_settings.load(agent.id)["auto_sort_used"] == 0
    assert (await support_auto.maybe_auto_sort(runtime, agent.id, send_turn))["count"] == 3


async def test_automatic_sorting_never_overlaps_a_running_sort_but_the_button_still_works(world, mail, sessions, monkeypatch):
    runtime, engine, agent = world
    await grant(sessions, agent, {})
    await support_tickets.set_auto_sort(runtime, agent.id, True)
    await review_tickets(sessions, agent, 4)
    sent, send_turn = recorder()
    first = await support_tickets.sort_with_worker(runtime, agent.id, send_turn=send_turn)   # the owner's Sort button
    assert first["started"] is True
    monkeypatch.setattr(runtime, "is_running", lambda thread_id: thread_id == first["thread_id"])
    out = await support_auto.maybe_auto_sort(runtime, agent.id, send_turn)
    assert out["state"] == "busy" and len(sent) == 1
    assert support_settings.load(agent.id)["auto_sort_used"] == 0   # nothing was spent from the cap
    monkeypatch.setattr(runtime, "is_running", lambda thread_id: False)   # the first run has finished
    assert (await support_auto.maybe_auto_sort(runtime, agent.id, send_turn))["state"] == "started"


def test_the_auto_sort_setting_is_validated_and_stored_with_the_other_support_settings(tmp_path, monkeypatch):
    from app.services import local_claude_runner
    monkeypatch.setattr(local_claude_runner, "workspace_dir", lambda: tmp_path)
    assert support_settings.set_auto_sort(5, True, 99999)["auto_sort_cap"] == 200    # out of range: the cap is kept
    assert support_settings.set_auto_sort(5, True, 20)["auto_sort_cap"] == 20
    assert support_settings.save(5, filter="label:x")["auto_sort"] is True        # other saves keep it
    (tmp_path / "agents" / "5" / "support-settings.json").write_text("not json")
    assert support_settings.load(5)["auto_sort"] is True                          # damaged file: defaults (on)

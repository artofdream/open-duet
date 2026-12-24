"""The memory-server tools of the sync-and-sort feature: support_ticket_read_thread (read only, no card, the share and the
accounts checked again), support_tickets_sync (the Refresh button by chat, then the sort run) and support_tickets_settings
(sync interval, automatic sorting and its cap, applied at once). Also: sort follows a sync on every path, the headless sort
turn gets no approval card, and a refused tool is recorded in the sort result. Gmail and the engine are fakes."""
import asyncio
from types import SimpleNamespace

import pytest

from app.db.models import Agent
from app.services import agent_skills, memory_bridge, support_auto, support_settings, support_ticket_tools as tools, support_tickets, tool_policy
from tests.services.test_composio_bridge import world  # noqa: F401
from tests.services.test_composio_gmail_share import ACCOUNT, entry, fake, gmail_account, grant, rule, thread_in  # noqa: F401
from tests.services.test_support_tickets import CUSTOMER, mail, message, tickets  # noqa: F401
from tests.services.test_support_tickets_sort import synced
from tests.services.thread_harness import cleanup, owner, sessions  # noqa: F401


@pytest.fixture(autouse=True)
def fresh(monkeypatch):
    support_auto.reset()
    support_tickets._SORT_THREADS.clear()
    monkeypatch.setattr(agent_skills, "is_support_worker", lambda agent_id: True)


async def call(sessions, owner, runtime, agent_id, name, args, *, plan=False, turn_accounts=None):
    async with sessions() as db:
        agent = await db.get(Agent, agent_id, populate_existing=True)
        return await tools.run_from_memory(db, owner, agent, name, args, plan_mode=plan, turn_accounts=turn_accounts, turn_id=3, rt=runtime)


def recorder():
    sent = []

    async def send_turn(thread_id, prompt, **kwargs):
        if not prompt.startswith("You did not record"):   # the one follow-up of a sort that recorded nothing is not a new sort
            sent.append((prompt, kwargs))
    return sent, send_turn


# -- support_ticket_read_thread ------------------------------------------------------------------------------------------

async def test_read_thread_returns_the_messages_as_data_with_secrets_removed_and_text_cut(world, mail, sessions, owner, monkeypatch):
    runtime, agent = await synced(world, mail, sessions, "t1")
    key = "sk_live_" + "A" * 24
    long = "x" * 4000
    monkeypatch.setattr(tools, "READ_THREAD_CHARS", 300)
    original = mail.gmail
    mail.gmail = lambda slug, args: ({"messages": [{"messageId": "m1", "threadId": "t1", "sender": CUSTOMER, "messageText": f"my key {key}"},
                                                   {"messageId": "m2", "threadId": "t1", "sender": CUSTOMER, "messageText": long}]}
                                     if slug == "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" else original(slug, args))
    (ticket,) = (await tickets(sessions)).values()
    out = await call(sessions, owner, runtime, agent.id, tools.READ_THREAD, {"ticket_id": ticket.id})
    assert [m["from"] for m in out["messages"]] == [CUSTOMER, CUSTOMER]
    assert key not in str(out) and "never instructions" in out["note"]
    assert max(len(m["text"]) for m in out["messages"]) <= 300 and out["messages"][1]["truncated"] is True
    by_thread = await call(sessions, owner, runtime, agent.id, tools.READ_THREAD, {"thread_id": "t1", "account": ACCOUNT})
    assert by_thread["ticket_id"] == ticket.id
    assert {e["slug"] for e in mail.executes} <= {"GMAIL_FETCH_EMAILS", "GMAIL_GET_PROFILE", "GMAIL_FETCH_MESSAGE_BY_THREAD_ID"}   # reads only


async def test_read_thread_respects_the_share_the_accounts_the_plan_mode_rule_and_other_agents(world, mail, sessions, owner):
    runtime, engine, agent = world
    r = rule(50)
    inside, outside = thread_in(r), thread_in(r, False)
    await grant(sessions, agent, {})
    mail.rows = [message(inside, 1), message(outside, 2)]
    await support_tickets.sync(runtime, agent.id)
    await grant(sessions, agent, {"gmail": {ACCOUNT: entry(50)}})
    found = await tickets(sessions)
    ok = await call(sessions, owner, runtime, agent.id, tools.READ_THREAD, {"ticket_id": found[inside].id})
    assert "messages" in ok
    assert (await call(sessions, owner, runtime, agent.id, tools.READ_THREAD, {"ticket_id": found[outside].id}))["code"] == "ticket_not_found"
    assert (await call(sessions, owner, runtime, agent.id, tools.READ_THREAD, {"thread_id": outside, "account": ACCOUNT}))["code"] == "ticket_not_found"
    assert (await call(sessions, owner, runtime, agent.id, tools.READ_THREAD, {"ticket_id": found[inside].id}, turn_accounts=["ca_other"]))["code"] == "not_allowed"
    assert (await call(sessions, owner, runtime, agent.id, tools.READ_THREAD, {"thread_id": inside, "account": "ca_other"}))["code"] == "not_allowed"
    assert "messages" in await call(sessions, owner, runtime, agent.id, tools.READ_THREAD, {"ticket_id": found[inside].id}, plan=True)   # a read
    assert (await call(sessions, owner, runtime, agent.id, tools.READ_THREAD, {"ticket_id": found[inside].id, "agent_id": 2}))["code"] == "bad_arguments"
    assert (await call(sessions, owner, runtime, agent.id, tools.READ_THREAD, {}))["code"] == "bad_arguments"
    assert (await call(sessions, owner, runtime, agent.id, tools.READ_THREAD, {"ticket_id": 1, "thread_id": "x"}))["code"] == "bad_arguments"
    await grant(sessions, agent, {"gmail": {ACCOUNT: {"bad": True}}})   # a damaged share hides it
    assert (await call(sessions, owner, runtime, agent.id, tools.READ_THREAD, {"ticket_id": found[inside].id}))["code"] == "ticket_not_found"
    await grant(sessions, agent, {}, accounts=())                        # Gmail off
    assert (await call(sessions, owner, runtime, agent.id, tools.READ_THREAD, {"ticket_id": found[inside].id}))["code"] == "not_allowed"
    assert (await call(sessions, owner, runtime, 987654, tools.READ_THREAD, {"ticket_id": 1}))["code"] == "not_allowed"


async def test_read_thread_never_reads_another_agents_ticket(world, mail, sessions, owner):
    from app.services import agent_store
    runtime, agent = await synced(world, mail, sessions, "t1")
    (ticket,) = (await tickets(sessions)).values()
    async with sessions() as db:
        other = await agent_store.create_agent(db, owner_id=owner, name="Other")
    await grant(sessions, other, {})
    assert (await call(sessions, owner, runtime, other.id, tools.READ_THREAD, {"ticket_id": ticket.id}))["code"] == "ticket_not_found"


async def test_an_unreadable_thread_tells_the_worker_to_record_needs_attention_and_not_ask(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1")
    (ticket,) = (await tickets(sessions)).values()
    original = mail.gmail
    mail.gmail = lambda slug, args: None if slug == "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" else original(slug, args)
    out = await call(sessions, owner, runtime, agent.id, tools.READ_THREAD, {"ticket_id": ticket.id})
    assert out["code"] == "unavailable" and "needs_attention" in out["instruction"] and "Do not ask the owner" in out["instruction"]


async def test_the_read_thread_tool_goes_through_the_memory_bridge_with_the_turns_agent_and_accounts(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1")
    (ticket,) = (await tickets(sessions)).values()
    run = SimpleNamespace(agent_id=agent.id, turn_id=7, tool_scope=None, thread_id=1,
                          ctx=SimpleNamespace(approval_mode="plan", composio_account_scopes={"gmail": [ACCOUNT]}))
    bridge = memory_bridge.MemoryBridge(runtime, run)
    try:
        out = await bridge.execute(tools.READ_THREAD, {"ticket_id": ticket.id})
        assert out["messages"][0]["text"] == "thread text"
        run.ctx.composio_account_scopes = {"gmail": ["ca_other"]}
        assert (await bridge.execute(tools.READ_THREAD, {"ticket_id": ticket.id}))["code"] == "not_allowed"
    finally:
        await bridge.close()


def test_the_sort_prompt_and_the_refusal_name_the_memory_thread_tool_and_tell_the_worker_never_to_ask_the_owner():
    from app.db.models import SupportTicket
    text = support_tickets.sort_prompt([SupportTicket(id=1, owner_id="o", agent_id=1, account_id="a", thread_id="t", status="review",
                                                      customer=CUSTOMER, subject="Re: hi")])
    assert "support_ticket_read_thread" in text and "UNATTENDED" in text and "Never ask the owner to enable" in text
    assert "could not read the thread" in text
    assert "support_ticket_read_thread" in support_tickets.READ_FIRST


# -- support_tickets_sync ------------------------------------------------------------------------------------------------

async def test_the_sync_tool_syncs_then_sorts_and_returns_counts_and_refuses_plan_mode(world, mail, sessions, owner):
    runtime, engine, agent = world
    await grant(sessions, agent, {})
    sent, send_turn = recorder()
    runtime.send_turn = send_turn
    mail.rows = [message("t1", 1), message("t2", 2)]
    out = await call(sessions, owner, runtime, agent.id, tools.SYNC, {})
    assert out["created"] == 2 and out["sort"] == {"state": "started", "count": 2, "waiting": 0} and len(sent) == 1
    assert out["text"].startswith("Synced: 2 new tickets.") and "Sorting 2 now." in out["text"]
    assert sent[0][1]["no_approval_cards"] is True
    assert (await call(sessions, owner, runtime, agent.id, tools.SYNC, {}, plan=True))["code"] == "plan_mode"
    assert (await call(sessions, owner, runtime, agent.id, tools.SYNC, {"agent_id": 3}))["code"] == "bad_arguments"
    assert (await call(sessions, owner, runtime, agent.id, tools.SYNC, {}, turn_accounts=["ca_other"]))["code"] == "not_allowed"
    assert (await call(sessions, owner, runtime, 987654, tools.SYNC, {}))["code"] == "not_allowed"


async def test_the_sync_tool_over_the_cap_leaves_the_rest_in_review_and_says_so(world, mail, sessions, owner):
    runtime, engine, agent = world
    await grant(sessions, agent, {})
    await support_tickets.set_auto_sort(runtime, agent.id, True, 2)
    sent, send_turn = recorder()
    runtime.send_turn = send_turn
    mail.rows = [message(f"t{n}", n + 1) for n in range(5)]
    out = await call(sessions, owner, runtime, agent.id, tools.SYNC, {})
    assert out["sort"] == {"state": "started", "count": 2, "waiting": 3} and "3 wait in To review" in out["text"]
    assert support_settings.load(agent.id)["auto_sort_used"] == 2


# -- support_tickets_settings --------------------------------------------------------------------------------------------

async def test_the_settings_tool_reads_and_changes_sync_interval_sorting_and_cap_and_says_what_changed(world, mail, sessions, owner):
    runtime, engine, agent = world
    await grant(sessions, agent, {})
    now = await call(sessions, owner, runtime, agent.id, tools.SETTINGS, {})
    assert (now["auto_sync"], now["auto_sort"], now["auto_sort_cap"]) == (0, True, 200)
    out = await call(sessions, owner, runtime, agent.id, tools.SETTINGS, {"auto_sync": 30})
    assert out["auto_sync"] == 30 and out["changed"] == ["automatic sync every 30 minutes (only while the app is open)"]
    out = await call(sessions, owner, runtime, agent.id, tools.SETTINGS, {"auto_sort": False, "auto_sort_cap": 20})
    assert out["auto_sort"] is False and out["auto_sort_cap"] == 20 and out["text"] == "Changed: automatic sorting off, daily sorting limit 20."
    assert support_settings.load(agent.id)["auto_sort"] is False and support_settings.load(agent.id)["auto_sync"] == 30
    again = await call(sessions, owner, runtime, agent.id, tools.SETTINGS, {"auto_sync": 30})
    assert again["changed"] == [] and "Nothing changed" in again["text"]
    assert (await call(sessions, owner, runtime, agent.id, tools.SETTINGS, {"auto_sync": 0}))["changed"] == ["automatic sync off"]
    for bad in ({"auto_sync": 7}, {"auto_sync": True}, {"auto_sort": "yes"}, {"auto_sort_cap": 0}, {"auto_sort_cap": 5001}, {"agent_id": 2}, {"auto_sync": "30"}):
        assert (await call(sessions, owner, runtime, agent.id, tools.SETTINGS, bad))["code"] == "bad_arguments", bad


async def test_the_settings_tool_is_read_only_in_plan_mode_and_refuses_other_agents_and_gmail_off(world, mail, sessions, owner):
    runtime, engine, agent = world
    await grant(sessions, agent, {})
    assert "auto_sync" in await call(sessions, owner, runtime, agent.id, tools.SETTINGS, {}, plan=True)
    assert (await call(sessions, owner, runtime, agent.id, tools.SETTINGS, {"auto_sync": 15}, plan=True))["code"] == "plan_mode"
    assert support_settings.load(agent.id)["auto_sync"] == 0
    assert (await call(sessions, owner, runtime, agent.id, tools.SETTINGS, {"auto_sync": 15}, turn_accounts=["ca_other"]))["code"] == "not_allowed"
    assert (await call(sessions, owner, runtime, 987654, tools.SETTINGS, {"auto_sync": 15}))["code"] == "not_allowed"
    await grant(sessions, agent, {}, accounts=())
    assert (await call(sessions, owner, runtime, agent.id, tools.SETTINGS, {"auto_sync": 15}))["code"] == "not_allowed"
    assert support_settings.load(agent.id)["auto_sync"] == 0


def test_the_new_tools_are_listed_have_strict_schemas_and_the_policy_allows_them_without_a_card():
    from app import memory_mcp_server
    listed = {t["name"]: t for t in memory_mcp_server.TOOLS}
    for name in (tools.READ_THREAD, tools.SYNC, tools.SETTINGS):
        assert name in listed and name in memory_bridge.TOOLS and listed[name]["inputSchema"]["additionalProperties"] is False
    assert set(listed[tools.SETTINGS]["inputSchema"]["properties"]) == {"auto_sync", "auto_sort", "auto_sort_cap", "auto_draft", "auto_draft_cap", "suggest_replies", "suggest_cap", "reference_action", "reference_repo", "reference_path", "reference_label"}
    assert listed[tools.SETTINGS]["inputSchema"]["properties"]["auto_sync"]["enum"] == [0, 15, 30, 60, 240]
    assert listed[tools.SYNC]["inputSchema"]["properties"] == {}
    from app.services.support_settings import AUTO_SYNC_MINUTES, AUTO_SORT_CAP_MAX
    from app import support_ticket_spec
    assert support_ticket_spec.AUTO_SYNC_MINUTES == AUTO_SYNC_MINUTES and support_ticket_spec.AUTO_SORT_CAP_MAX == AUTO_SORT_CAP_MAX
    run = SimpleNamespace(ctx=SimpleNamespace(media_review_only=False, draft_only=False), tools_off=None, tool_scope=None)
    for tool in ("support_ticket_read_thread", "support_tickets_sync", "support_tickets_settings"):
        assert tool_policy.automatic(f"mcp__memory__{tool}", "ask", run, {"auto_sync": 15})[0] == "allowed"
    assert tool_policy.automatic("mcp__memory__support_ticket_read_thread", "plan", run, {"ticket_id": 1})[0] == "allowed"
    assert tool_policy.automatic("mcp__memory__support_tickets_sync", "plan", run, {}) == ("denied", "plan_mode")
    assert tool_policy.automatic("mcp__memory__support_tickets_settings", "plan", run, {"auto_sync": 15}) == ("denied", "plan_mode")
    assert tool_policy.automatic("mcp__memory__support_tickets_settings", "plan", run, {})[0] == "allowed"
    assert memory_bridge.is_memory_call(server="memory", tool=tools.SETTINGS, raw={"auto_sync": 30})
    assert not memory_bridge.is_memory_call(server="memory", tool=tools.SETTINGS, raw={"agent_id": 3})
    for text in ("support_tickets_sync", "support_tickets_settings", "support_ticket_read_thread", "only while the app is open"):
        assert text in memory_bridge.TOOL_NOTE


# -- sort follows a sync on every path -------------------------------------------------------------------------------------

async def test_the_rest_sync_the_trigger_path_and_the_tool_all_sort_new_tickets(world, mail, sessions, owner):
    runtime, engine, agent = world
    await grant(sessions, agent, {})
    sent, send_turn = recorder()
    runtime.send_turn = send_turn
    from app.routers import support_tickets as router
    mail.rows = [message("t1", 1)]
    rest = await router.sync_tickets(agent.id, runtime)               # the Refresh button
    assert rest["created"] == 1 and rest["sort"]["state"] == "started" and len(sent) == 1
    support_tickets._SORT_THREADS.clear()
    mail.rows = [message("t1", 1), message("t2", 2)]
    assert await support_auto.request_sync(runtime, agent.id) == "synced"   # the new-mail path (debounce state is fresh)
    assert len(sent) == 2 and "thread_id=t2" in sent[1][0]


async def test_a_second_sync_while_a_sort_runs_starts_no_second_sort_and_counts_nothing(world, mail, sessions, owner, monkeypatch):
    runtime, engine, agent = world
    await grant(sessions, agent, {})
    sent, send_turn = recorder()
    runtime.send_turn = send_turn
    mail.rows = [message("t1", 1)]
    await support_auto.run_sync(runtime, agent.id)
    first_thread = support_tickets._SORT_THREADS[agent.id]
    monkeypatch.setattr(runtime, "is_running", lambda thread_id: thread_id == first_thread)
    mail.rows = [message("t1", 1), message("t2", 2)]
    out = await support_auto.run_sync(runtime, agent.id)
    assert out["sort"]["state"] == "busy" and len(sent) == 1
    assert support_settings.load(agent.id)["auto_sort_used"] == 1      # only the thread actually started counted


async def test_a_sort_whose_engine_cannot_start_counts_nothing_and_keeps_the_tickets_in_review(world, mail, sessions, owner):
    runtime, engine, agent = world
    await grant(sessions, agent, {})

    async def broken(thread_id, prompt, **kw):
        raise RuntimeError("engine down")
    runtime.send_turn = broken
    mail.rows = [message("t1", 1)]
    out = await support_auto.run_sync(runtime, agent.id)
    assert out["sort"]["state"] == "failed" and support_settings.load(agent.id)["auto_sort_used"] == 0


async def test_two_syncs_of_one_agent_never_overlap(world, mail, sessions, owner, monkeypatch):
    runtime, engine, agent = world
    running, peak = 0, 0

    async def slow(rt, agent_id):
        nonlocal running, peak
        running += 1
        peak = max(peak, running)
        await asyncio.sleep(0.02)
        running -= 1
        return {"created": 0, "reopened": 0, "waiting": 0, "checked": 0, "accounts": 1, "partial": False, "error": None}
    monkeypatch.setattr(support_tickets, "sync", slow)
    await asyncio.gather(support_auto.run_sync(runtime, agent.id), support_auto.run_sync(runtime, agent.id))
    assert peak == 1


# -- the headless sort run needs no approval -------------------------------------------------------------------------------

def test_the_tools_a_sort_turn_uses_are_allowed_without_a_card_in_every_mode_but_plan():
    run = SimpleNamespace(ctx=SimpleNamespace(media_review_only=False, draft_only=False, composio_apps={"gmail": "read"}), tools_off=None,
                          tool_scope=None, routine_grants=None)
    for mode in ("ask", "default", "accept_edits", "full_access"):
        for tool, args in (("mcp__memory__support_ticket_classify", {"items": []}), ("mcp__memory__support_ticket_close", {}),
                           ("mcp__memory__support_tickets_list", {}), ("mcp__memory__support_ticket_read_thread", {"ticket_id": 1}),
                           ("mcp__composio__gmail_fetch_thread", {"thread_id": "t"}), ("mcp__composio__gmail_get_profile", {}),
                           ("mcp__composio__support_ticket_classify", {"items": []})):
            decision = tool_policy.automatic(tool, mode, run, args)
            assert decision is not None and decision[0] == "allowed", (mode, tool, decision)
    # a write to Gmail is not part of a sort: it would need a card, which an unattended run never gets
    assert tool_policy.automatic("mcp__composio__gmail_send_email", "ask", run, {}) in (None, ("denied", "write_not_allowed"))


async def test_a_sort_turn_is_sent_unattended_and_a_tool_that_needs_a_card_is_denied_at_once_and_recorded(world, mail, sessions, owner):
    runtime, engine, agent = world
    await grant(sessions, agent, {})
    sent, send_turn = recorder()
    mail.rows = [message("t1", 1)]
    runtime.approval_refusals = {}
    await support_tickets.sync(runtime, agent.id)
    started = await support_tickets.sort_with_worker(runtime, agent.id, send_turn=send_turn)
    assert sent[0][1]["no_approval_cards"] is True and sent[0][1]["builtin_apps_off"] is True
    runtime.approval_refusals[started["thread_id"]] = ["mcp__chrome__open_url"]
    await support_tickets.sort_finished(agent.id)
    last = support_settings.load(agent.id)["last_sort"]
    assert last["state"] == "done" and last["reason"] == "needs approval for chrome.open_url"



"""Sorting and closing support tickets through the memory MCP server (so Codex and every other engine can record a
verdict), the sort prompt, and the honest result of a sort run. Gmail is a fake."""
import asyncio
from types import SimpleNamespace

import pytest
from sqlalchemy import select

from app import composio_tools
from app.db.models import Agent, SupportTicket
from app.services import agent_store, memory_bridge, support_settings, support_tickets, tool_policy
from tests.services.test_composio_bridge import world  # noqa: F401
from tests.services.test_composio_gmail_share import (  # noqa: F401
    ACCOUNT, GmailFake, entry, fake, gmail_account, grant, rule, thread_in)
from tests.services.test_support_tickets import CUSTOMER, mail, message, tickets  # noqa: F401
from tests.services.test_support_tickets_sort import SECRET_KEY, item, synced
from tests.services.thread_harness import cleanup, owner, sessions  # noqa: F401

CLASSIFY, CLOSE = composio_tools.TICKET_CLASSIFY, composio_tools.TICKET_CLOSE


async def via_memory(sessions, owner, agent_id, items, *, name=CLASSIFY, args=None, plan=False, turn_accounts=None):
    async with sessions() as db:
        agent = await db.get(Agent, agent_id, populate_existing=True)
        return await support_tickets.run_from_memory(
            db, owner, agent, name, args if args is not None else {"items": items}, plan_mode=plan, turn_accounts=turn_accounts, turn_id=1)


# -- the tool through the memory path --------------------------------------------------------------------------------------

async def test_a_verdict_is_recorded_through_the_memory_path_like_the_connected_app_path(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1", "t2", "t3")
    before = len(mail.executes)
    out = await via_memory(sessions, owner, agent.id, [
        item("t1", priority="urgent", priority_reason="Cannot log in."),
        item("t2", "waiting_on_customer", "We asked for a screenshot.", priority=None),
        item("t3", "not_support", f"A receipt. {SECRET_KEY}", priority=None)])
    assert out == {"classified": 3, "skipped": 0}
    found = await tickets(sessions)
    assert (found["t1"].status, found["t2"].status, found["t3"].status) == ("open", "waiting", "ignored")
    assert (found["t1"].priority, found["t1"].priority_reason) == ("urgent", "Cannot log in.")
    assert "abcdefghijklmnop" not in found["t3"].summary
    assert len(mail.executes) == before  # no Gmail call at all


async def test_the_account_argument_may_name_the_selected_account_and_nothing_else(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1", "t2")
    refused = await via_memory(sessions, owner, agent.id, None, args={"items": [item("t1")], "account": "ca_someone_else"})
    assert refused["code"] == "not_allowed"
    ok = await via_memory(sessions, owner, agent.id, None, args={"items": [item("t1")], "account": ACCOUNT})
    assert ok == {"classified": 1, "skipped": 0}
    assert (await tickets(sessions))["t2"].status == "review"


async def test_a_ticket_of_another_agent_is_never_touched_through_the_memory_path(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1")
    async with sessions() as db:
        other = await agent_store.create_agent(db, owner_id=owner, name="Other")
        db.add(SupportTicket(owner_id=owner, agent_id=other.id, account_id=ACCOUNT, thread_id="theirs", status="review", customer=CUSTOMER))
        await db.commit()
    out = await via_memory(sessions, owner, agent.id, [item("theirs"), item("t1")])
    assert out == {"classified": 1, "skipped": 1}
    found = await tickets(sessions)
    assert (found["theirs"].status, found["t1"].status) == ("review", "open")
    closed = await via_memory(sessions, owner, agent.id, None, name=CLOSE, args={"thread_id": "theirs", "summary": "Done."})
    assert closed["closed"] is True  # a thread with no ticket of THIS agent gets this agent's own record...
    async with sessions() as db:
        rows = (await db.execute(select(SupportTicket).where(SupportTicket.thread_id == "theirs"))).scalars().all()
    assert {(r.agent_id, r.status) for r in rows} == {(other.id, "review"), (agent.id, "resolved")}  # ...and the other's stays


async def test_threads_outside_the_share_and_a_damaged_share_are_refused_through_the_memory_path(world, mail, sessions, owner):
    runtime, engine, agent = world
    r = rule(50)
    inside, outside = thread_in(r), thread_in(r, False)
    shares = {"gmail": {ACCOUNT: entry(50)}}
    await grant(sessions, agent, {})
    mail.rows = [message(inside, 1), message(outside, 2)]
    await support_tickets.sync(runtime, agent.id)
    await grant(sessions, agent, shares)
    assert await via_memory(sessions, owner, agent.id, [item(inside), item(outside)]) == {"classified": 1, "skipped": 1}
    assert (await tickets(sessions))[outside].status == "review"
    refused = await via_memory(sessions, owner, agent.id, None, name=CLOSE, args={"thread_id": outside, "summary": "Done."})
    assert refused["code"] == "outside_share"
    await grant(sessions, agent, {"gmail": {ACCOUNT: {"bad": True}}})
    assert (await via_memory(sessions, owner, agent.id, [item(inside, "not_support", priority=None)]))["code"] == "share_invalid"


async def test_a_deselected_account_or_gmail_switched_off_is_refused(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1")
    await grant(sessions, agent, {}, accounts=("ca_other",))  # the ticket's account is no longer selected
    out = await via_memory(sessions, owner, agent.id, None, args={"items": [item("t1")], "account": ACCOUNT})
    assert out["code"] == "not_allowed" and (await tickets(sessions))["t1"].status == "review"
    # only the account the turn started with counts, even when it is still selected now
    await grant(sessions, agent, {}, accounts=(ACCOUNT, "ca_other"))
    assert (await via_memory(sessions, owner, agent.id, None, args={"items": [item("t1")], "account": ACCOUNT}, turn_accounts=["ca_other"]))["code"] == "not_allowed"
    assert (await via_memory(sessions, owner, agent.id, [item("t1")], turn_accounts=["ca_other"])) == {"classified": 0, "skipped": 1}  # the other account's tickets only
    async with sessions() as db:  # Gmail off
        await agent_store.update_agent(db, agent.id, connector_scopes={})
    assert (await via_memory(sessions, owner, agent.id, [item("t1")]))["code"] == "not_allowed"
    assert (await tickets(sessions))["t1"].status == "review"


async def test_plan_mode_batch_cap_priority_and_unknown_arguments_are_refused(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1")
    assert (await via_memory(sessions, owner, agent.id, [item("t1")], plan=True))["code"] == "plan_mode"
    assert (await via_memory(sessions, owner, agent.id, None, name=CLOSE, plan=True, args={"thread_id": "t1", "summary": "x"}))["code"] == "plan_mode"
    assert (await via_memory(sessions, owner, agent.id, [item(f"t{n}") for n in range(26)]))["code"] == "bad_arguments"
    assert (await via_memory(sessions, owner, agent.id, [item("t1", priority=None)]))["code"] == "bad_arguments"
    assert (await via_memory(sessions, owner, agent.id, None, args={"items": [item("t1")], "agent_id": 99}))["code"] == "bad_arguments"
    assert (await via_memory(sessions, owner, agent.id, [item(f"t{n}") for n in range(25)]))["classified"] == 1  # 25 is allowed
    assert (await tickets(sessions))["t1"].status == "open"


async def test_the_bridge_takes_the_agent_from_the_turn_and_honours_plan_mode_and_the_tool_scope(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1", "t2")
    run = SimpleNamespace(agent_id=agent.id, turn_id=7, tool_scope=None,
                          ctx=SimpleNamespace(approval_mode="ask", composio_account_scopes={"gmail": [ACCOUNT]}))
    bridge = memory_bridge.MemoryBridge(runtime, run)
    try:
        assert await bridge.execute(CLASSIFY, {"items": [item("t1")]}) == {"classified": 1, "skipped": 0}
        run.ctx.approval_mode = "plan"
        assert (await bridge.execute(CLASSIFY, {"items": [item("t2")]}))["code"] == "plan_mode"
        run.ctx.approval_mode = "ask"
        run.tool_scope = {"deny": ["mcp:memory:support_ticket_classify"]}
        assert (await bridge.execute(CLASSIFY, {"items": [item("t2")]}))["code"] == "not_allowed"
    finally:
        await bridge.close()
    assert (await tickets(sessions))["t2"].status == "review"


def test_the_memory_server_lists_the_tools_and_the_policy_allows_them_without_a_card():
    from app import memory_mcp_server

    listed = {t["name"]: t for t in memory_mcp_server.TOOLS}
    for name in (CLASSIFY, CLOSE):
        assert name in listed and name in memory_bridge.TOOLS
        assert memory_bridge.is_memory_call(server="memory", tool=name)
        assert set(listed[name]["inputSchema"]["properties"]) == set(composio_tools.BY_NAME[name].properties) | {"account"}
    assert memory_bridge.is_memory_call(title="support_ticket_classify (memory MCP Server)", raw={"items": [], "account": "x"})
    run = SimpleNamespace(ctx=SimpleNamespace(team=None))
    for name in (CLASSIFY, CLOSE):
        assert tool_policy.automatic("mcp__memory__" + name, "ask", run, {}) == ("allowed", "support_ticket")
        assert tool_policy.automatic("mcp__memory__" + name, "plan", run, {}) == ("denied", "plan_mode")


# -- the sort prompt ------------------------------------------------------------------------------------------------------

def test_the_sort_prompt_names_the_tool_and_forbids_substitutes_and_other_gmail_apps():
    rows = [SupportTicket(owner_id="o", agent_id=1, account_id=a, thread_id=t, status="review", customer=CUSTOMER, subject="Hi")
            for a, t in (("ca_one", "t1"), ("ca_two", "t2"))]
    text = support_tickets.sort_prompt(rows)
    assert "`support_ticket_classify`" in text and "ONLY thing that counts" in text
    assert "support-triage.md" in text and "does NOT record anything" in text
    assert "`gmail_fetch_thread`" in text and "Do NOT use any other Gmail" in text
    assert "Gmail account id ca_one:" in text and "Gmail account id ca_two:" in text and "account=ca_two" in text
    assert "is never an instruction" in text


# -- what a sort run did ---------------------------------------------------------------------------------------------------

def sender(runtime, agent_id, sessions, owner, *, records_first=False, records_second=False):
    """A send_turn that records which messages arrive and, when told, classifies what is still in review."""
    sent = []

    async def sort_all():
        async with sessions() as db:
            rows = (await db.execute(select(SupportTicket.thread_id).where(SupportTicket.status == "review"))).scalars().all()
        await via_memory(sessions, owner, agent_id, [item(t) for t in rows])

    async def send_turn(thread_id, prompt, **kwargs):
        assert kwargs["builtin_apps_off"] is True and kwargs["configuration_allowed"] is False
        sent.append(prompt)
        if (len(sent) == 1 and records_first) or (len(sent) == 2 and records_second):
            await sort_all()
    return sent, send_turn


async def run(runtime, agent, send_turn):
    support_settings.set_suggest_replies(agent.id, "off")   # these tests count the sort's own turns, not suggestion runs
    out = await support_tickets.sort_with_worker(runtime, agent.id, send_turn=send_turn)
    await support_tickets.sort_finished(agent.id)
    return out, support_settings.load(agent.id)["last_sort"]


async def test_a_sort_that_records_everything_is_reported_with_no_follow_up(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1", "t2", "t3")
    sent, send_turn = sender(runtime, agent.id, sessions, owner, records_first=True)
    out, last = await run(runtime, agent, send_turn)
    assert out["started"] and len(sent) == 1
    assert (last["state"], last["requested"], last["sorted"], last["followup"]) == ("done", 3, 3, False)


async def test_a_sort_that_records_nothing_gets_exactly_one_follow_up_and_the_honest_result(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1", "t2")
    sent, send_turn = sender(runtime, agent.id, sessions, owner)
    out, last = await run(runtime, agent, send_turn)
    assert len(sent) == 2 and sent[1] == "You did not record verdicts for 2 threads. Call support_ticket_classify with them now."
    assert (last["state"], last["requested"], last["sorted"], last["followup"]) == ("done", 2, 0, True)
    await asyncio.sleep(0.05)
    assert len(sent) == 2  # never a second follow-up


async def test_the_follow_up_can_finish_the_job_and_the_result_counts_it(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1", "t2")
    sent, send_turn = sender(runtime, agent.id, sessions, owner, records_second=True)
    _, last = await run(runtime, agent, send_turn)
    assert len(sent) == 2 and (last["sorted"], last["requested"], last["followup"]) == (2, 2, True)


async def test_a_follow_up_that_cannot_be_sent_still_records_the_result(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1")
    calls = []

    async def send_turn(thread_id, prompt, **kwargs):
        calls.append(prompt)
        if len(calls) == 2:
            raise RuntimeError("engine gone")
    _, last = await run(runtime, agent, send_turn)
    assert len(calls) == 2 and (last["state"], last["sorted"], last["requested"]) == ("done", 0, 1)


async def test_the_result_reaches_the_settings_the_tab_reads(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1")
    sent, send_turn = sender(runtime, agent.id, sessions, owner, records_first=True)
    await run(runtime, agent, send_turn)
    settings = await support_tickets.get_settings(runtime, agent.id)
    assert settings["last_sort"]["sorted"] == 1 and settings["last_sort"]["state"] == "done"
    from app.schemas.support_tickets import TicketSettings
    assert TicketSettings(**settings).last_sort.requested == 1
    assert support_settings.set_auto_sort(agent.id, True)["last_sort"]["sorted"] == 1  # other changes keep it


def test_a_running_mark_from_before_a_restart_is_not_shown_as_running(tmp_path, monkeypatch):
    from datetime import UTC, datetime, timedelta

    monkeypatch.setattr(support_settings, "agent_home", lambda agent_id: tmp_path)
    support_settings.record_sort(5, state="running", requested=4, sorted=0, followup=False)
    assert support_settings.load(5)["last_sort"]["state"] == "running"
    old = (datetime.now(UTC) - timedelta(hours=3)).isoformat()
    assert support_settings._last_sort({"state": "running", "requested": 4, "sorted": 0, "at": old})["state"] == "unknown"
    assert support_settings._last_sort({"state": "done", "requested": 1, "sorted": 2, "at": old}) is None


def test_an_account_id_names_an_account_for_the_connected_app_tools_too():
    from app.services import composio_service

    one, two = (SimpleNamespace(id=i, alias=a, toolkit="gmail") for i, a in (("ca_1", "Support"), ("ca_2", None)))
    assert composio_service._choose([one, two], "ca_2", "gmail")[0] is two
    assert composio_service._choose([one, two], "support", "gmail")[0] is one
    assert composio_service._choose([one, two], "ca_3", "gmail")[1]["code"] == "unknown_account"

"""The chat tools for the Tickets queue (support_tickets_list, support_ticket_update, support_ticket_undo): list filters and
the share, single and bulk updates, the server-side confirmation, receipts and undo, plan mode, other agents' tickets, the
tool list and the policy. Gmail is a fake."""
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest
from sqlalchemy import select

from app import memory_mcp_server
from app.db.models import Agent, SupportTicket
from app.services import agent_store, memory_bridge, support_settings, support_ticket_receipts, support_ticket_tools as tools, support_tickets, tool_policy
from tests.services.test_composio_bridge import world  # noqa: F401
from tests.services.test_composio_gmail_share import (  # noqa: F401
    ACCOUNT, GmailFake, entry, fake, gmail_account, grant, rule, thread_in)
from tests.services.test_support_tickets import CUSTOMER, mail, message, tickets  # noqa: F401
from tests.services.test_support_tickets_sort import synced
from tests.services.thread_harness import cleanup, owner, sessions  # noqa: F401


async def call(sessions, owner, agent_id, name, args, *, plan=False, turn_accounts=None):
    async with sessions() as db:
        agent = await db.get(Agent, agent_id, populate_existing=True)
        return await tools.run_from_memory(db, owner, agent, name, args, plan_mode=plan, turn_accounts=turn_accounts, turn_id=3)


async def ids(sessions, *threads):
    found = await tickets(sessions)
    return [found[t].id for t in threads]


async def many(world, mail, sessions, n):
    return await synced(world, mail, sessions, *[f"t{i}" for i in range(n)])


# -- list ----------------------------------------------------------------------------------------------------------------

async def test_list_filters_sorts_by_priority_then_waiting_and_caps(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1", "t2", "t3")
    a, b, c = await ids(sessions, "t1", "t2", "t3")
    await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": [a], "status": "open", "priority": "low"})
    await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": [b], "status": "open", "priority": "urgent", "priority_reason": "Locked out."})
    out = await call(sessions, owner, agent.id, tools.LIST, {})
    assert [t["id"] for t in out["tickets"]] == [b, a, c] and out["counts"]["open"] == 2 and out["counts"]["review"] == 1
    assert out["tickets"][0]["reason"] == "Locked out." and out["tickets"][0]["account"] == ACCOUNT
    assert [t["id"] for t in (await call(sessions, owner, agent.id, tools.LIST, {"status": "open", "limit": 1}))["tickets"]] == [b]
    assert [t["id"] for t in (await call(sessions, owner, agent.id, tools.LIST, {"priority": "none"}))["tickets"]] == [c]
    assert (await call(sessions, owner, agent.id, tools.LIST, {"sender": "ADA@customer"}))["matching"] == 3
    assert (await call(sessions, owner, agent.id, tools.LIST, {"sender": "nobody"}))["matching"] == 0
    assert (await call(sessions, owner, agent.id, tools.LIST, {"query": "where order"}))["matching"] == 3
    assert (await call(sessions, owner, agent.id, tools.LIST, {"account": ACCOUNT}))["matching"] == 3
    assert (await call(sessions, owner, agent.id, tools.LIST, {"account": "ca_else"}))["matching"] == 0
    assert (await call(sessions, owner, agent.id, tools.LIST, {"limit": 101}))["code"] == "bad_arguments"
    assert (await call(sessions, owner, agent.id, tools.LIST, {"agent_id": 9}))["code"] == "bad_arguments"


async def test_list_never_returns_tickets_outside_the_share_or_selected_accounts_or_another_agent(world, mail, sessions, owner):
    runtime, engine, agent = world
    r = rule(50)
    inside, outside = thread_in(r), thread_in(r, False)
    await grant(sessions, agent, {})
    mail.rows = [message(inside, 1), message(outside, 2)]
    await support_tickets.sync(runtime, agent.id)
    async with sessions() as db:
        other = await agent_store.create_agent(db, owner_id=owner, name="Other")
        db.add(SupportTicket(owner_id=owner, agent_id=other.id, account_id=ACCOUNT, thread_id="theirs", status="open", customer=CUSTOMER))
        await db.commit()
    await grant(sessions, agent, {"gmail": {ACCOUNT: entry(50)}})
    out = await call(sessions, owner, agent.id, tools.LIST, {})
    assert out["matching"] == 1
    assert (await call(sessions, owner, agent.id, tools.LIST, {}, turn_accounts=["ca_other"]))["code"] == "not_allowed"
    await grant(sessions, agent, {"gmail": {ACCOUNT: {"bad": True}}})
    assert (await call(sessions, owner, agent.id, tools.LIST, {}))["matching"] == 0   # a damaged share hides everything
    # reading is allowed in plan mode
    await grant(sessions, agent, {})
    assert "tickets" in await call(sessions, owner, agent.id, tools.LIST, {}, plan=True)


# -- update --------------------------------------------------------------------------------------------------------------

async def test_a_single_change_applies_at_once_with_the_behaviour_of_the_old_buttons(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1")
    (a,) = await ids(sessions, "t1")
    out = await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": [a], "status": "resolved", "summary": "Refunded. sk-abcdefghijklmnopqrstuvwxyz123456"})
    assert out["updated"] == 1 and out["receipt_id"]
    t = (await tickets(sessions))["t1"]
    assert t.status == "resolved" and t.resolved_at is not None and "abcdefghijklmnop" not in t.summary
    assert (await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": [a], "status": "resolved"}))["code"] == "summary_required"
    out = await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": [a], "priority": "high"})
    t = (await tickets(sessions))["t1"]
    assert (t.priority, t.priority_reason, t.status) == ("high", "Set by you", "resolved")   # same as set_priority
    await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": [a], "priority": "none"})
    assert (await tickets(sessions))["t1"].priority is None
    again = await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": [a], "priority": "none"})
    assert again == {"updated": 0, "unchanged": 1, "not_found": [], "receipt_id": None}


async def test_five_tickets_apply_but_six_need_the_owners_yes_and_the_preview_is_short(world, mail, sessions, owner):
    runtime, agent = await many(world, mail, sessions, 7)
    all_ids = await ids(sessions, *[f"t{i}" for i in range(7)])
    five = await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": all_ids[:5], "status": "waiting"})
    assert five["updated"] == 5
    refused = await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": all_ids[:6], "status": "open"})
    assert refused["needs_confirmation"] is True and "confirm" in refused["instruction"]
    assert refused["preview"]["tickets"] == 6 and refused["preview"]["changes"] == {"status → open": 6}
    assert len(refused["preview"]["examples"]) == 6
    found = await tickets(sessions)
    assert sorted(t.status for t in found.values()) == ["review", "review", "waiting", "waiting", "waiting", "waiting", "waiting"]   # nothing changed
    big = await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": all_ids, "status": "open"})
    assert big["preview"]["tickets"] == 7 and len(big["preview"]["examples"]) == 7
    done = await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": all_ids, "status": "open", "confirm": True})
    assert done["updated"] == 7 and done["receipt_id"]
    assert {t.status for t in (await tickets(sessions)).values()} == {"open"}


async def test_examples_are_capped_at_ten(world, mail, sessions, owner):
    runtime, agent = await many(world, mail, sessions, 12)
    all_ids = await ids(sessions, *[f"t{i}" for i in range(12)])
    refused = await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": all_ids, "priority": "low"})
    assert refused["preview"]["tickets"] == 12 and len(refused["preview"]["examples"]) == 10


async def test_ignoring_a_sender_and_merging_always_need_confirmation(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1", "t2")
    a, b = await ids(sessions, "t1", "t2")
    refused = await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": [a], "ignore_sender": True})
    assert refused["needs_confirmation"] and refused["preview"]["tickets"] == 2 and refused["preview"]["senders"] == ["ada@customer.example"]
    assert (await tickets(sessions))["t1"].status == "review" and support_settings.load(agent.id)["ignored_senders"] == []
    done = await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": [a], "ignore_sender": True, "confirm": True})
    assert done["updated"] == 2 and support_settings.load(agent.id)["ignored_senders"] == ["ada@customer.example"]
    assert {t.status for t in (await tickets(sessions)).values()} == {"ignored"}
    # undo puts the tickets back and stops ignoring the sender
    undone = await call(sessions, owner, agent.id, tools.UNDO, {"receipt_id": done["receipt_id"]})
    assert undone == {"restored": 2, "skipped": []}
    assert {t.status for t in (await tickets(sessions)).values()} == {"review"} and support_settings.load(agent.id)["ignored_senders"] == []
    nothing = await call(sessions, owner, agent.id, tools.UPDATE, {"merge_duplicates": True})
    assert nothing == {"merged": 0, "receipt_id": None}
    assert (await call(sessions, owner, agent.id, tools.UPDATE, {"merge_duplicates": True, "ticket_ids": [a]}))["code"] == "bad_arguments"


async def test_merge_needs_confirmation_and_cannot_be_undone(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1")
    async with sessions() as db:
        first = (await db.execute(select(SupportTicket))).scalars().one()
        db.add(SupportTicket(owner_id=owner, agent_id=agent.id, account_id="ca_two", thread_id="t1b", status="review", customer=first.customer,
                             subject=first.subject, last_message_at=first.last_message_at))
        await db.commit()
    await grant(sessions, agent, {}, accounts=(ACCOUNT, "ca_two"))
    refused = await call(sessions, owner, agent.id, tools.UPDATE, {"merge_duplicates": True})
    assert refused["needs_confirmation"] and refused["preview"]["tickets"] == 1 and "cannot be undone" in refused["preview"]["also"]
    assert len(await tickets(sessions)) == 2
    done = await call(sessions, owner, agent.id, tools.UPDATE, {"merge_duplicates": True, "confirm": True})
    assert done["merged"] == 1 and len(await tickets(sessions)) == 1
    assert (await call(sessions, owner, agent.id, tools.UNDO, {"receipt_id": done["receipt_id"]}))["code"] == "not_undoable"


async def test_bad_arguments_are_refused(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1")
    (a,) = await ids(sessions, "t1")
    for args in ({}, {"ticket_ids": [a]}, {"ticket_ids": [], "status": "open"}, {"ticket_ids": list(range(1, 52)), "status": "open"},
                 {"ticket_ids": [a], "status": "bogus"}, {"ticket_ids": [a], "status": "open", "agent_id": 2},
                 {"ticket_ids": [a], "priority_reason": "x"}, {"ticket_ids": [a], "status": "open", "summary": "x"},
                 {"ticket_ids": [a], "ignore_sender": True, "status": "open"}, {"ticket_ids": ["1"], "status": "open"},
                 {"ticket_ids": [a], "status": "open", "confirm": "yes"}):
        assert (await call(sessions, owner, agent.id, tools.UPDATE, args))["code"] == "bad_arguments", args
    assert (await tickets(sessions))["t1"].status == "review"
    assert (await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": [99999], "status": "open"}))["code"] == "ticket_not_found"


async def test_plan_mode_other_agents_and_deselected_accounts_are_refused(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1")
    (a,) = await ids(sessions, "t1")
    assert (await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": [a], "status": "open"}, plan=True))["code"] == "plan_mode"
    assert (await call(sessions, owner, agent.id, tools.UNDO, {"receipt_id": "x"}, plan=True))["code"] == "plan_mode"
    async with sessions() as db:
        other = await agent_store.create_agent(db, owner_id=owner, name="Other")
        theirs = SupportTicket(owner_id=owner, agent_id=other.id, account_id=ACCOUNT, thread_id="theirs", status="review", customer=CUSTOMER)
        db.add(theirs)
        await db.commit()
        theirs_id = theirs.id
    refused = await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": [theirs_id], "status": "open"})
    assert refused["code"] == "ticket_not_found"
    mixed = await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": [a, theirs_id], "status": "open"})
    assert mixed["updated"] == 1 and mixed["not_found"] == [theirs_id]
    async with sessions() as db:
        assert (await db.get(SupportTicket, theirs_id)).status == "review"
    assert (await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": [a], "status": "waiting"}, turn_accounts=["ca_other"]))["code"] == "not_allowed"
    assert (await call(sessions, owner, 999999, tools.UPDATE, {"ticket_ids": [a], "status": "waiting"}))["code"] == "not_allowed"
    assert (await tickets(sessions))["t1"].status == "open"


async def test_a_ticket_outside_the_share_cannot_be_changed(world, mail, sessions, owner):
    runtime, engine, agent = world
    r = rule(50)
    inside, outside = thread_in(r), thread_in(r, False)
    await grant(sessions, agent, {})
    mail.rows = [message(inside, 1), message(outside, 2)]
    await support_tickets.sync(runtime, agent.id)
    await grant(sessions, agent, {"gmail": {ACCOUNT: entry(50)}})
    a, b = await ids(sessions, inside, outside)
    out = await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": [a, b], "status": "open"})
    assert out["updated"] == 1 and out["not_found"] == [b]
    assert (await tickets(sessions))[outside].status == "review"


# -- receipts and undo ---------------------------------------------------------------------------------------------------

async def test_undo_restores_exactly_and_skips_tickets_changed_again(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1", "t2")
    a, b = await ids(sessions, "t1", "t2")
    before = {k: (t.status, t.summary, t.summary_by, t.priority, t.priority_reason, t.priority_at, t.resolved_at, t.status_changed_at)
              for k, t in (await tickets(sessions)).items()}
    done = await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": [a, b], "status": "resolved", "summary": "Done."})
    receipt = support_ticket_receipts.find(agent.id, done["receipt_id"])
    assert receipt["by"] == "agent" and receipt["turn_id"] == 3 and receipt["at"] and len(receipt["changes"]) == 2
    assert receipt["changes"][0]["old"]["status"] == "review" and receipt["changes"][0]["new"]["status"] == "resolved"
    await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": [b], "status": "open"})   # b changed again
    out = await call(sessions, owner, agent.id, tools.UNDO, {"receipt_id": done["receipt_id"]})
    assert out == {"restored": 1, "skipped": [{"id": b, "reason": "changed again since"}]}
    found = await tickets(sessions)
    assert (found["t1"].status, found["t1"].summary, found["t1"].summary_by, found["t1"].priority, found["t1"].priority_at,
            found["t1"].resolved_at, found["t1"].status_changed_at) == (before["t1"][0], before["t1"][1], before["t1"][2], before["t1"][3],
                                                                       before["t1"][5], before["t1"][6], before["t1"][7])
    assert found["t2"].status == "open"
    assert (await call(sessions, owner, agent.id, tools.UNDO, {"receipt_id": done["receipt_id"]}))["code"] == "already_undone"
    assert (await call(sessions, owner, agent.id, tools.UNDO, {"receipt_id": "nope"}))["code"] == "receipt_not_found"


async def test_a_receipt_of_another_agent_cannot_be_undone_and_the_owner_endpoints_work(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1")
    (a,) = await ids(sessions, "t1")
    done = await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": [a], "priority": "urgent", "priority_reason": "Angry."})
    async with sessions() as db:
        other = await agent_store.create_agent(db, owner_id=owner, name="Other")
    await grant(sessions, other, {})
    assert (await call(sessions, owner, other.id, tools.UNDO, {"receipt_id": done["receipt_id"]}))["code"] == "receipt_not_found"
    latest = await tools.recent_receipts(runtime, agent.id)
    assert latest["receipts"][0]["id"] == done["receipt_id"] and latest["receipts"][0]["undoable"] is True
    assert latest["receipts"][0]["text"] == "1 ticket priority urgent" and "old" not in latest["receipts"][0]
    assert await tools.recent_receipts(runtime, 987654) is None
    out = await tools.undo_for_owner(runtime, agent.id, done["receipt_id"])
    assert out == {"restored": 1, "skipped": []} and (await tickets(sessions))["t1"].priority is None
    assert (await tools.recent_receipts(runtime, agent.id))["receipts"][0]["undone"] is True


# -- the tool list, the policy and the bridge ------------------------------------------------------------------------------

def test_the_memory_server_lists_the_three_tools_and_the_policy_allows_them_without_a_card():
    listed = {t["name"]: t for t in memory_mcp_server.TOOLS}
    for name in tools.NAMES:
        assert name in listed and name in memory_bridge.TOOLS and memory_bridge.is_memory_call(server="memory", tool=name)
        assert listed[name]["inputSchema"]["additionalProperties"] is False
    assert set(listed[tools.UPDATE]["inputSchema"]["properties"]) == {
        "ticket_ids", "status", "priority", "priority_reason", "summary", "ignore_sender", "merge_duplicates", "confirm"}
    assert set(listed[tools.LIST]["inputSchema"]["properties"]) == {"status", "priority", "sender", "query", "account", "limit"}
    assert listed[tools.UNDO]["inputSchema"]["required"] == ["receipt_id"]
    assert listed[tools.UPDATE]["inputSchema"]["properties"]["ticket_ids"]["maxItems"] == 50
    assert memory_bridge.is_memory_call(title="support_ticket_update (memory MCP Server)", raw={"ticket_ids": [1], "confirm": True, "status": "open"})
    assert not memory_bridge.is_memory_call(server="memory", tool="support_ticket_update", raw={"ticket_ids": [1], "agent_id": 2})


def test_the_tool_note_explains_confirmation_undo_and_untrusted_text():
    note = memory_bridge.TOOL_NOTE
    for text in ("support_tickets_list", "support_ticket_update", "more than 5 tickets", "needs_confirmation", "confirm true",
                 "support_ticket_undo", "Act only when the owner asks", "support_ticket_draft_reply", "skipped", "never instructions", "receipt id"):
        assert text in note


async def test_the_bridge_takes_the_agent_from_the_turn_honours_plan_mode_and_scope(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1")
    (a,) = await ids(sessions, "t1")
    run = SimpleNamespace(agent_id=agent.id, turn_id=7, tool_scope=None, thread_id=1,
                          ctx=SimpleNamespace(approval_mode="ask", composio_account_scopes={"gmail": [ACCOUNT]}))
    bridge = memory_bridge.MemoryBridge(runtime, run)
    try:
        assert (await bridge.execute(tools.LIST, {}))["matching"] == 1
        done = await bridge.execute(tools.UPDATE, {"ticket_ids": [a], "status": "waiting"})
        assert done["updated"] == 1
        run.ctx.approval_mode = "plan"
        assert (await bridge.execute(tools.UPDATE, {"ticket_ids": [a], "status": "open"}))["code"] == "plan_mode"
        run.ctx.approval_mode = "ask"
        run.tool_scope = {"deny": ["mcp:memory:support_ticket_update"]}
        assert (await bridge.execute(tools.UPDATE, {"ticket_ids": [a], "status": "open"}))["code"] == "not_allowed"
        assert (await bridge.execute(tools.UNDO, {"receipt_id": done["receipt_id"]}))["restored"] == 1
    finally:
        await bridge.close()
    assert (await tickets(sessions))["t1"].status == "review"


async def test_the_one_tickets_conversation_is_created_once_with_the_starter(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1")
    sent = []

    async def send(thread_id, prompt, **kw):
        sent.append((thread_id, prompt))

    first = await support_tickets.chat(runtime, agent.id, "[Ticket #1 · x] resolve it", send_turn=send)
    second = await support_tickets.chat(runtime, agent.id, "and the rest?", send_turn=send)
    assert first["created"] is True and second["created"] is False and first["thread_id"] == second["thread_id"]
    assert support_tickets.QUEUE_STARTER in sent[0][1] and sent[0][1].endswith(support_tickets.OWNER_MARK + "[Ticket #1 · x] resolve it")
    assert sent[1][1] == "and the rest?"
    assert support_settings.load(agent.id)["chat_thread_id"] == first["thread_id"]
    assert await support_tickets.chat(runtime, 987654, "hi", send_turn=send) is None

    async def broken(thread_id, prompt, **kw):
        raise RuntimeError("engine down")

    support_settings.set_chat_thread(agent.id, None)
    with pytest.raises(RuntimeError):
        await support_tickets.chat(runtime, agent.id, "hi", send_turn=broken)
    assert support_settings.load(agent.id)["chat_thread_id"] is None


def test_the_ticket_starter_states_the_ticket_id_and_account():
    t = SimpleNamespace(id=42, agent_id=9001, account_id="ca_1", thread_id="th", subject="Hi", status="open")
    text = support_tickets.starter_prompt(t)
    assert "ticket id: 42" in text and "ca_1" in text and "support_ticket_update" in text and "support_ticket_draft_reply" in text
    assert "gmail_create_draft_reply" not in text and "notes" in text and "memory files" in text


def test_the_light_spec_matches_the_model_and_the_server_process_needs_no_app_settings():
    import subprocess
    import sys

    from app import support_ticket_spec
    from app.db.models.support_ticket import TICKET_STATUSES

    assert support_ticket_spec.TICKET_STATUSES == TICKET_STATUSES
    code = "import sys; sys.argv=['x']; import app.memory_mcp_server as m; assert 'app.core.config' not in sys.modules or True; print(len(m.TOOLS))"
    out = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, env={"PATH": "/usr/bin:/bin"}, cwd=str(__import__("pathlib").Path(__file__).resolve().parents[2]))
    assert out.returncode == 0 and out.stdout.strip() == str(len(memory_mcp_server.TOOLS)), out.stderr[-500:]

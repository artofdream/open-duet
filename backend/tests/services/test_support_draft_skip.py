"""support_ticket_draft_reply (a Gmail draft in the ticket's thread, never sent, owner's card, same door as
gmail_create_draft_reply) and the `skipped` ticket status (by chat only; the sort never touches it; a customer mail reopens
it). Gmail and the engine are fakes."""
from types import SimpleNamespace

import pytest

from app import memory_mcp_server
from app.db.models import Agent, SupportTicket
from app.db.models.support_ticket import TICKET_STATUSES
from app.services import agent_store, memory_bridge, support_ticket_receipts, support_ticket_tools as tools, support_tickets, tool_policy
from app.services.support_tickets import decide
from tests.services.test_composio_bridge import world  # noqa: F401
from tests.services.test_composio_gmail_share import ACCOUNT, entry, fake, gmail_account, grant, rule, thread_in  # noqa: F401
from tests.services.test_support_tickets import CUSTOMER, at, look, mail, message, ticket, tickets  # noqa: F401
from tests.services.test_support_tickets_sort import synced
from tests.services.thread_harness import cleanup, owner, sessions  # noqa: F401

BODY = "Hi Ada,\n\nYour order ships tomorrow.\n\nBest,\nSupport"
OWNER_ADDRESS = "owner@example.com"


async def approved():
    return True


async def call(sessions, owner, agent_id, name, args, *, plan=False, turn_accounts=None, claim=approved, turn_level=None):
    async with sessions() as db:
        agent = await db.get(Agent, agent_id, populate_existing=True)
        return await tools.run_from_memory(db, owner, agent, name, args, plan_mode=plan, turn_accounts=turn_accounts, turn_id=3,
                                           claim=claim, turn_level=turn_level)


def thread_of(mail, *messages):
    original = mail.gmail
    mail.gmail = lambda slug, args: ({"messages": [{"messageId": f"m{i}", "threadId": args["thread_id"], "sender": s, "messageText": t,
                                                    "internalDate": str(1_000 + i)} for i, (s, t) in enumerate(messages)]}
                                     if slug == "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" else original(slug, args))


def drafts(mail):
    return [e for e in mail.executes if e["slug"] == "GMAIL_CREATE_EMAIL_DRAFT"]


async def ready(world, mail, sessions, level="write"):
    runtime, agent = await synced(world, mail, sessions, "t1")
    await grant(sessions, agent, {}, level=level)
    thread_of(mail, (CUSTOMER, "Where is my order?"))
    (t,) = (await tickets(sessions)).values()
    return runtime, agent, t.id


# -- the draft tool -----------------------------------------------------------------------------------------------------

async def test_a_draft_goes_to_the_threads_customer_through_the_draft_action_and_is_recorded(world, mail, sessions, owner):
    runtime, agent, tid = await ready(world, mail, sessions)
    out = await call(sessions, owner, agent.id, tools.DRAFT, {"ticket_id": tid, "body": BODY})
    assert out["drafted"] is True and out["draft_id"] == "d1" and out["receipt_id"] and "nothing was sent" in out["text"]
    assert out["drafts_url"].startswith("https://mail.google.com/") and OWNER_ADDRESS in out["drafts_url"]
    (sent,) = drafts(mail)
    assert sent["arguments"]["recipient_email"] == "ada@customer.example" and sent["arguments"]["thread_id"] == "t1"
    assert sent["arguments"]["subject"] == "Re: Where is my order?" and sent["arguments"]["body"] == BODY
    assert sent["arguments"]["is_html"] is False
    assert not [e for e in mail.executes if e["slug"] in ("GMAIL_SEND_EMAIL", "GMAIL_MODIFY_THREAD_LABELS", "GMAIL_DELETE_THREAD")]
    receipt = support_ticket_receipts.find(agent.id, out["receipt_id"])
    assert receipt["kind"] == "draft" and receipt["undoable"] is False and receipt["draft_id"] == "d1" and BODY not in str(receipt)
    assert receipt["ticket_id"] == tid and support_ticket_receipts.public(receipt)["ticket_ids"] == [tid] and support_ticket_receipts.public(receipt)["kind"] == "draft"
    assert "Resolve it now" in out["next"] and "Wait for their reply" in out["next"] and "Leave it open" in out["next"] and "until the owner answers" in out["next"]
    assert (await tickets(sessions))["t1"].status == "review"     # the ticket itself is unchanged
    assert (await call(sessions, owner, agent.id, tools.UNDO, {"receipt_id": out["receipt_id"]}))["code"] == "not_undoable"
    again = await call(sessions, owner, agent.id, tools.DRAFT, {"ticket_id": tid, "body": BODY})
    assert again["code"] == "duplicate_draft" and len(drafts(mail)) == 1


async def test_the_recipient_cannot_be_named_and_comes_from_the_newest_customer_mail(world, mail, sessions, owner):
    runtime, agent, tid = await ready(world, mail, sessions)
    for extra in ({"recipient_email": "x@evil.example"}, {"subject": "s"}, {"account": ACCOUNT}, {"agent_id": 2}):
        assert (await call(sessions, owner, agent.id, tools.DRAFT, {"ticket_id": tid, "body": BODY, **extra}))["code"] == "bad_arguments"
    thread_of(mail, (CUSTOMER, "first"), (f"Owner <{OWNER_ADDRESS}>", "answer"), ("Bob <bob@other.example>", "me too"))
    await call(sessions, owner, agent.id, tools.DRAFT, {"ticket_id": tid, "body": BODY})
    assert drafts(mail)[0]["arguments"]["recipient_email"] == "bob@other.example"
    assert not drafts(mail)[0]["arguments"]["recipient_email"] == OWNER_ADDRESS


async def test_no_customer_or_a_no_reply_sender_means_no_draft_and_the_agent_is_told_to_say_so(world, mail, sessions, owner):
    runtime, agent, tid = await ready(world, mail, sessions)
    thread_of(mail, (f"Owner <{OWNER_ADDRESS}>", "only me"))
    out = await call(sessions, owner, agent.id, tools.DRAFT, {"ticket_id": tid, "body": BODY})
    assert out["code"] == "no_recipient" and "show the reply text here in chat" in out["instruction"] and "notes" in out["instruction"]
    thread_of(mail, ("Shop <noreply@shop.example>", "receipt"))
    assert (await call(sessions, owner, agent.id, tools.DRAFT, {"ticket_id": tid, "body": BODY}))["code"] == "no_recipient"
    assert drafts(mail) == []


async def test_body_rules_secrets_size_and_empty(world, mail, sessions, owner):
    runtime, agent, tid = await ready(world, mail, sessions)
    assert (await call(sessions, owner, agent.id, tools.DRAFT, {"ticket_id": tid, "body": "Use sk-abcdefghijklmnopqrstuvwxyz123456 to log in"}))["code"] == "secret_in_body"
    assert (await call(sessions, owner, agent.id, tools.DRAFT, {"ticket_id": tid, "body": "x" * 4001}))["code"] == "bad_arguments"
    assert (await call(sessions, owner, agent.id, tools.DRAFT, {"ticket_id": tid, "body": "   "}))["code"] == "bad_arguments"
    assert (await call(sessions, owner, agent.id, tools.DRAFT, {"body": BODY}))["code"] == "bad_arguments"
    assert drafts(mail) == []


async def test_the_card_the_level_plan_mode_the_account_and_other_agents_are_all_checked(world, mail, sessions, owner):
    runtime, agent, tid = await ready(world, mail, sessions)
    args = {"ticket_id": tid, "body": BODY}

    async def declined():
        return False

    assert (await call(sessions, owner, agent.id, tools.DRAFT, args, claim=declined))["code"] == "not_approved"
    assert (await call(sessions, owner, agent.id, tools.DRAFT, args, claim=None))["code"] == "not_approved"
    assert (await call(sessions, owner, agent.id, tools.DRAFT, args, plan=True))["code"] == "plan_mode"
    assert (await call(sessions, owner, agent.id, tools.DRAFT, args, turn_accounts=["ca_other"]))["code"] == "not_allowed"
    assert (await call(sessions, owner, agent.id, tools.DRAFT, args, turn_level="read"))["code"] == "not_allowed"
    assert (await call(sessions, owner, 999999, tools.DRAFT, args))["code"] == "not_allowed"
    assert (await call(sessions, owner, agent.id, tools.DRAFT, {"ticket_id": 99999, "body": BODY}))["code"] == "ticket_not_found"
    async with sessions() as db:
        other = await agent_store.create_agent(db, owner_id=owner, name="Other")
        theirs = SupportTicket(owner_id=owner, agent_id=other.id, account_id=ACCOUNT, thread_id="theirs", status="open", customer=CUSTOMER)
        db.add(theirs)
        await db.commit()
        theirs_id = theirs.id
    assert (await call(sessions, owner, agent.id, tools.DRAFT, {"ticket_id": theirs_id, "body": BODY}))["code"] == "ticket_not_found"
    await grant(sessions, agent, {}, level="read")      # Gmail lowered to read-only after the turn started
    assert (await call(sessions, owner, agent.id, tools.DRAFT, args))["code"] == "not_allowed"
    await grant(sessions, agent, {}, accounts=())
    assert (await call(sessions, owner, agent.id, tools.DRAFT, args))["code"] == "not_allowed"
    assert drafts(mail) == []


async def test_a_thread_outside_the_current_share_gets_no_draft(world, mail, sessions, owner):
    runtime, engine, agent = world
    r = rule(50)
    inside, outside = thread_in(r), thread_in(r, False)
    await grant(sessions, agent, {})
    mail.rows = [message(inside, 1), message(outside, 2)]
    await support_tickets.sync(runtime, agent.id)
    await grant(sessions, agent, {"gmail": {ACCOUNT: entry(50)}}, level="write")
    thread_of(mail, (CUSTOMER, "hi"))
    found = await tickets(sessions)
    assert (await call(sessions, owner, agent.id, tools.DRAFT, {"ticket_id": found[outside].id, "body": BODY}))["code"] == "ticket_not_found"
    assert (await call(sessions, owner, agent.id, tools.DRAFT, {"ticket_id": found[inside].id, "body": BODY}))["drafted"] is True
    assert len(drafts(mail)) == 1


async def test_a_gmail_failure_tells_the_agent_to_show_the_text_in_chat(world, mail, sessions, owner):
    runtime, agent, tid = await ready(world, mail, sessions)
    original = mail.gmail
    mail.gmail = lambda slug, args: None if slug == "GMAIL_CREATE_EMAIL_DRAFT" else original(slug, args)
    out = await call(sessions, owner, agent.id, tools.DRAFT, {"ticket_id": tid, "body": BODY})
    assert "error" in out and "drafted" not in out and ("show the reply text here in chat" in out.get("instruction", "") or out["code"] == "outcome_unknown")
    assert [r for r in support_ticket_receipts.load(agent.id) if r["kind"] == "draft"] == []


# -- policy, bridge, lists and texts --------------------------------------------------------------------------------------

def run_with(**kw):
    return SimpleNamespace(agent_id=1, turn_id=7, tool_scope=None, thread_id=1, tools_off=None, **kw)


def test_the_policy_needs_the_owners_card_for_a_draft_and_refuses_it_in_plan_mode():
    name = "mcp__memory__support_ticket_draft_reply"
    run = run_with(ctx=SimpleNamespace(approval_mode="ask"))
    assert tool_policy.automatic(name, "ask", run, {"ticket_id": 1, "body": "x"}) is None
    assert tool_policy.automatic(name, "plan", run, {"ticket_id": 1, "body": "x"}) == ("denied", "plan_mode")
    assert tool_policy.automatic("mcp__memory__support_ticket_read_thread", "ask", run, {}) == ("allowed", "support_ticket_read")


def test_the_draft_tool_is_listed_pinned_and_described_for_a_missing_draft():
    listed = {t["name"]: t for t in memory_mcp_server.TOOLS}
    spec = listed[tools.DRAFT]
    assert set(spec["inputSchema"]["properties"]) == {"ticket_id", "body", "knowledge_id"} and spec["inputSchema"]["required"] == ["ticket_id", "body"]
    assert spec["inputSchema"]["properties"]["body"]["maxLength"] == 4000 and spec["inputSchema"]["additionalProperties"] is False
    assert tools.DRAFT in memory_bridge.TOOLS and memory_bridge.is_memory_call(server="memory", tool=tools.DRAFT)
    assert memory_bridge.is_memory_call(title="support_ticket_draft_reply (memory MCP Server)", raw={"ticket_id": 1, "body": "x"})
    note = memory_bridge.TOOL_NOTE
    for text in ("support_ticket_draft_reply", "cannot be created, say so plainly in chat", "notes, memory or workspace files",
                 "knowledge_list returns nothing", "skipped", "ignored", "receipt id"):
        assert text in note
    assert "gmail_create_draft_reply" not in note and "gmail_create_draft_reply" not in support_tickets.QUEUE_STARTER
    assert "support_ticket_draft_reply" in support_tickets.QUEUE_STARTER and "shell" in support_tickets.QUEUE_STARTER


async def test_the_bridge_refuses_a_draft_in_an_unattended_run(world, mail, sessions, owner):
    runtime, agent, tid = await ready(world, mail, sessions)
    run = SimpleNamespace(agent_id=agent.id, turn_id=7, tool_scope=None, thread_id=1, no_approval_cards=True, owner_token="t",
                          ctx=SimpleNamespace(approval_mode="ask", composio_account_scopes={"gmail": [ACCOUNT]}, composio_apps=None))
    bridge = memory_bridge.MemoryBridge(runtime, run)
    try:
        out = await bridge.execute(tools.DRAFT, {"ticket_id": tid, "body": BODY})
        assert out["code"] == "not_allowed" and drafts(mail) == []
    finally:
        await bridge.close()


async def test_update_results_carry_the_receipt_id_and_the_undo_words(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1", "t2")
    ids = [t.id for t in (await tickets(sessions)).values()]
    out = await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": ids[:1], "status": "ignored"})
    assert out["receipt_id"] in out["text"] and "support_ticket_undo" in out["text"] and "Undo link" in out["text"]
    done = await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": ids, "ignore_sender": True, "confirm": True})
    assert done["receipt_id"] in done["text"] and "Undo link" in done["text"]


# -- skipped ------------------------------------------------------------------------------------------------------------

def test_skipped_is_a_status_everywhere_it_is_pinned():
    from app import support_ticket_spec as spec
    assert "skipped" in TICKET_STATUSES and spec.TICKET_STATUSES == TICKET_STATUSES
    assert "skipped" in tools.LIST_PROPERTIES["status"]["enum"] and "skipped" in tools.UPDATE_PROPERTIES["status"]["enum"]
    assert "skipped" in memory_bridge.TOOL_NOTE and "not act on" in memory_bridge.TOOL_NOTE
    assert "optional" in tools.UPDATE_PROPERTIES["summary"]["description"] or "optional" in spec.UPDATE_PROPERTIES["status"]["description"]


async def test_skip_one_or_many_with_an_optional_reason_receipt_undo_and_the_confirm_rule(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, *[f"t{i}" for i in range(7)])
    found = await tickets(sessions)
    ids = [found[f"t{i}"].id for i in range(7)]
    one = await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": ids[:1], "status": "skipped", "summary": "Logo change; not for us. sk-abcdefghijklmnopqrstuvwxyz123456"})
    assert one["updated"] == 1 and one["receipt_id"] in one["text"]
    t0 = (await tickets(sessions))["t0"]
    assert t0.status == "skipped" and t0.resolved_at is None and t0.summary_by == "agent" and "Logo change" in t0.summary and "abcdefghijkl" not in t0.summary
    two = await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": ids[1:3], "status": "skipped"})   # no reason needed
    assert two["updated"] == 2 and (await tickets(sessions))["t1"].status == "skipped"
    refused = await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": ids[:7], "status": "skipped", "summary": "x"})
    assert refused["needs_confirmation"] is True and refused["preview"]["tickets"] == 7 and refused["preview"]["changes"]["status → skipped"] == 4
    assert (await tickets(sessions))["t4"].status == "review"
    done = await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": ids, "status": "skipped", "confirm": True})
    assert done["updated"] == 4 and {t.status for t in (await tickets(sessions)).values()} == {"skipped"}
    assert (await call(sessions, owner, agent.id, tools.UNDO, {"receipt_id": done["receipt_id"]}))["restored"] == 4
    assert (await tickets(sessions))["t4"].status == "review"
    assert (await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": ids[:1], "status": "open", "summary": "x"}))["code"] == "bad_arguments"


async def test_list_filters_and_counts_include_skipped(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1", "t2")
    a, b = [t.id for t in (await tickets(sessions)).values()]
    await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": [a], "status": "skipped", "summary": "Not for us."})
    out = await call(sessions, owner, agent.id, tools.LIST, {"status": "skipped"})
    assert [t["id"] for t in out["tickets"]] == [a] and out["counts"]["skipped"] == 1 and out["tickets"][0]["summary"] == "Not for us."
    listed = await support_tickets.list_tickets(runtime, agent.id, "skipped")
    assert listed["counts"]["skipped"] == 1 and [t["id"] for t in listed["tickets"]] == [a]
    assert (await call(sessions, owner, agent.id, tools.LIST, {"status": "bogus"}))["code"] == "bad_arguments"


def test_a_customer_mail_reopens_a_skipped_ticket_but_the_owners_mail_does_not():
    assert decide(ticket("skipped", seen=1, changed=2), look(9, customer=9)) == ("open", True)
    assert decide(ticket("skipped", seen=1, changed=2), look(9, owner_last=True, customer=1)) == ("skipped", False)
    assert decide(ticket("skipped", seen=1, changed=2), look(2, customer=1)) == ("skipped", False)    # nothing new
    assert decide(ticket("skipped", seen=1, changed=5), look(4, customer=4)) == ("skipped", False)    # older than the skip


async def test_a_sync_reopens_a_skipped_ticket_and_records_it(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1")
    (t,) = (await tickets(sessions)).values()
    await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": [t.id], "status": "skipped", "summary": "Not for us."})
    mail.rows = [message("t1", 50)]
    found = await support_tickets.sync(runtime, agent.id)
    row = (await tickets(sessions))["t1"]
    assert found["reopened"] == 1 and row.status == "open" and row.reopened_count == 1 and row.summary == support_tickets.SKIP_REOPENED


async def test_the_sort_never_moves_into_or_touches_a_skipped_ticket(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1", "t2")
    found = await tickets(sessions)
    await call(sessions, owner, agent.id, tools.UPDATE, {"ticket_ids": [found["t1"].id], "status": "skipped"})
    assert "skipped" not in support_tickets.VERDICT_STATUS.values()
    async with sessions() as db:
        row = await db.get(SupportTicket, found["t1"].id)
        out = await support_tickets.classify_from_tool(db, owner, {"items": [{"thread_id": "t1", "verdict": "needs_reply", "reason": "x", "priority": "low"},
                                                                         {"thread_id": "t2", "verdict": "needs_reply", "reason": "y", "priority": "low"}]},
                                                       ACCOUNT, None, {"agent_id": agent.id})
    assert out == {"classified": 1, "skipped": 1}
    after = await tickets(sessions)
    assert after["t1"].status == "skipped" and after["t1"].priority is None and after["t2"].status == "open"
    sent = []

    async def send_turn(thread_id, prompt, **kw):
        sent.append(prompt)
    await support_tickets.sort_with_worker(runtime, agent.id, send_turn=send_turn)
    assert not any("thread_id=t1" in p for p in sent)
    assert (await support_tickets.send_open_to_review(runtime, agent.id)) == {"moved": 1}
    assert (await tickets(sessions))["t1"].status == "skipped"


def test_a_merge_ranks_skipped_like_resolved():
    assert support_tickets._ADVANCE["skipped"] == support_tickets._ADVANCE["resolved"] > support_tickets._ADVANCE["open"]


def test_every_ticket_prompt_names_the_three_choices_and_never_resolves_without_the_owners_answer():
    from app.templates import catalog
    from app.services import memory_bridge
    sample = type("T", (), {"id": 1, "agent_id": 9001, "account_id": "a", "thread_id": "t", "subject": "s", "status": "open"})()
    for text in (memory_bridge.TICKET_NOTE, support_tickets.QUEUE_STARTER, support_tickets.starter_prompt(sample), str(catalog.__dict__ and open(catalog.__file__).read())):
        for choice in ("Resolve it now", "Wait for their reply", "Leave it open"):
            assert choice in text
        assert "never resolve, wait or save anything without the owner's answer" in text


def test_the_memory_server_keeps_the_notes_and_the_next_step_behind_a_results_text_line(tmp_path):
    server = memory_mcp_server.Server(tmp_path)
    server.call = lambda name, arguments: {"text": "Saved a Gmail draft reply for ticket #5.", "note": "Tell the owner.", "next": "Ask: Resolve it now?",
                                           "drafts_url": "https://mail.google.com/mail/?authuser=a@b.c#drafts"}
    answer = server.handle({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "support_ticket_draft_reply", "arguments": {}}})
    text = answer["result"]["content"][0]["text"]
    assert text.startswith("Saved a Gmail draft reply for ticket #5.")
    assert "Tell the owner." in text and "Ask: Resolve it now?" in text and "#drafts" in text
    server.call = lambda name, arguments: {"text": "Plain result."}
    plain = server.handle({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "support_tickets_list", "arguments": {}}})
    assert plain["result"]["content"][0]["text"] == "Plain result."

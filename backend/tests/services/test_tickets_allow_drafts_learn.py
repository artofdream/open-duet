"""Ask-to-allow card for Gmail drafts (support_request_setting), saving a standard answer (support_knowledge_save) and the optional
automatic drafts (auto_draft). Gmail and the engine are fakes; no real mailbox, app or engine is involved."""
from types import SimpleNamespace

import pytest
from sqlalchemy import delete, select

from app import support_ticket_spec as spec
from app.db.models import Agent, KnowledgeEntry
from app.services import (knowledge_base, memory_bridge, setting_request, support_autodraft, support_knowledge, support_settings,
                          support_ticket_receipts, support_ticket_tools as tools, support_tickets, tool_policy)
from tests.services.test_composio_bridge import world  # noqa: F401
from tests.services.test_composio_gmail_share import ACCOUNT, fake, gmail_account, grant, rule, thread_in  # noqa: F401
from tests.services.test_support_draft_skip import BODY, call, drafts, ready, thread_of  # noqa: F401
from tests.services.test_support_tickets import CUSTOMER, at, look, mail, message, ticket, tickets  # noqa: F401
from tests.services.thread_harness import cleanup, owner, sessions  # noqa: F401


@pytest.fixture(autouse=True)
async def clean_knowledge(sessions):
    async def wipe():
        async with sessions() as db:
            await db.execute(delete(KnowledgeEntry))
            await db.commit()
    await wipe()
    yield
    await wipe()


class Recorder:
    def __init__(self):
        self.events = []

    async def emit(self, kind, data):
        self.events.append((kind, data))


def make_run(agent_id, *, plan=False, unattended=False, auto=None, recorder=None, turn_id=11):
    return SimpleNamespace(agent_id=agent_id, turn_id=turn_id, tool_scope=None, thread_id=1, owner_token="t", recorder=recorder or Recorder(),
                           no_approval_cards=unattended, auto_draft=auto, tools_off=None,
                           ctx=SimpleNamespace(approval_mode="plan" if plan else "ask", composio_account_scopes={"gmail": [ACCOUNT]}, composio_apps=None))


async def via_bridge(runtime, run, name, args):
    bridge = memory_bridge.MemoryBridge(runtime, run)
    try:
        return await bridge.execute(name, args)
    finally:
        await bridge.close()


# -- 1. the ask-to-allow card -------------------------------------------------------------------------------------------

async def test_the_draft_error_tells_the_agent_to_ask_the_owner(world, mail, sessions, owner):
    runtime, agent, tid = await ready(world, mail, sessions, level="read")
    out = await call(sessions, owner, agent.id, tools.DRAFT, {"ticket_id": tid, "body": BODY})
    assert out["code"] == "not_allowed" and drafts(mail) == []
    assert "may only read Gmail" in out["error"] and "call support_request_setting with gmail_drafts to ask the owner, then wait" in out["error"]
    assert "support_request_setting" in out["instruction"] and "gmail_drafts" in out["instruction"]


async def test_the_request_records_the_same_card_event_as_the_connected_app_tool(world, mail, sessions, owner):
    runtime, agent, tid = await ready(world, mail, sessions, level="read")
    run = make_run(agent.id)
    out = await via_bridge(runtime, run, spec.REQUEST_SETTING, {"setting": "gmail_drafts", "reason": "To save your reply."})
    assert out["state"] == "pending" and "wait" in out["next"] and "support_ticket_draft_reply" in out["next"]
    (kind, data), = run.recorder.events
    assert kind == setting_request.EVENT == "setting.requested"
    assert data["setting"] == "gmail_drafts" and data["request_id"] == out["request_id"] == "setting-11-gmail_drafts" and data["agent_id"] == agent.id
    async with sessions() as db:   # asking changes nothing
        assert (await db.get(Agent, agent.id)).connector_scopes == {"gmail": "read"}


async def test_no_card_when_drafts_are_already_allowed_or_gmail_is_missing(world, mail, sessions, owner):
    runtime, agent, tid = await ready(world, mail, sessions, level="write")
    run = make_run(agent.id)
    assert (await via_bridge(runtime, run, spec.REQUEST_SETTING, {"setting": "gmail_drafts"}))["state"] == "already_on"
    async with sessions() as db:
        row = await db.get(Agent, agent.id)
        row.connector_scopes = {"github": "read"}
        await db.commit()
    assert (await via_bridge(runtime, run, spec.REQUEST_SETTING, {"setting": "gmail_drafts"}))["state"] == "needs_access"
    assert run.recorder.events == []


async def test_the_request_is_refused_in_plan_mode_in_a_sort_run_and_in_the_automatic_draft_run(world, mail, sessions, owner):
    runtime, agent, tid = await ready(world, mail, sessions, level="read")
    for run in (make_run(agent.id, plan=True), make_run(agent.id, unattended=True), make_run(agent.id, unattended=True, auto={"tickets": [tid], "done": []})):
        out = await via_bridge(runtime, run, spec.REQUEST_SETTING, {"setting": "gmail_drafts"})
        assert out["code"] in ("plan_mode", "not_allowed") and run.recorder.events == []


async def test_only_the_named_setting_can_be_asked_for(world, mail, sessions, owner):
    runtime, agent, tid = await ready(world, mail, sessions, level="read")
    run = make_run(agent.id)
    assert (await via_bridge(runtime, run, spec.REQUEST_SETTING, {"setting": "approval_mode"}))["code"] == "unsupported_setting"
    assert (await via_bridge(runtime, run, spec.REQUEST_SETTING, {"setting": "gmail_drafts", "x": 1}))["code"] == "invalid_input"
    assert run.recorder.events == []


def test_the_policy_allows_the_request_without_a_card_and_refuses_a_plan():
    name = "mcp__memory__support_request_setting"
    run = SimpleNamespace(agent_id=1, turn_id=7, tool_scope=None, thread_id=1, tools_off=None, ctx=SimpleNamespace(approval_mode="ask"))
    assert tool_policy.automatic(name, "ask", run, {"setting": "gmail_drafts"}) == ("allowed", "support_setting_request")
    assert tool_policy.automatic(name, "plan", run, {"setting": "gmail_drafts"}) == ("denied", "plan_mode")
    assert tool_policy.automatic("mcp__memory__support_knowledge_save", "plan", run, {}) == ("denied", "plan_mode")


def test_the_new_tools_are_listed_pinned_and_in_the_note():
    from app import memory_mcp_server
    listed = {t["name"]: t for t in memory_mcp_server.TOOLS}
    assert set(listed[spec.REQUEST_SETTING]["inputSchema"]["properties"]) == {"setting", "reason"}
    assert listed[spec.REQUEST_SETTING]["inputSchema"]["properties"]["setting"]["enum"] == ["gmail_drafts"]
    assert set(listed[spec.KNOWLEDGE_SAVE]["inputSchema"]["properties"]) == {"title", "body", "confirm"}
    assert listed[spec.KNOWLEDGE_SAVE]["inputSchema"]["required"] == ["title", "body"]
    assert set(spec.REQUEST_SETTINGS) <= set(setting_request.SETTINGS)
    assert spec.KNOWLEDGE_TITLE_MAX == knowledge_base.TITLE_MAX and spec.KNOWLEDGE_BODY_MAX <= knowledge_base.BODY_MAX
    assert (spec.AUTO_DRAFT_CAP_DEFAULT, spec.AUTO_DRAFT_CAP_MAX) == (support_settings.AUTO_DRAFT_CAP_DEFAULT, support_settings.AUTO_DRAFT_CAP_MAX)
    for name in (spec.REQUEST_SETTING, spec.KNOWLEDGE_SAVE):
        assert name in memory_bridge.TOOLS and memory_bridge.is_memory_call(server="memory", tool=name)
    note = memory_bridge.TOOL_NOTE
    for text in ("support_request_setting", "Allow drafts and Not now", "never tell the owner to open settings", "support_knowledge_save",
                 "offer ONCE", "knowledge_list first", "no customer name", "auto_draft"):
        assert text in note
    assert "gmail_drafts" in setting_request.NEXT_TICKETS["pending"] or "Gmail drafts" in setting_request.NEXT_TICKETS["pending"]


# -- 2. save as standard answer -------------------------------------------------------------------------------------------

TITLE, ANSWER = "How do I get a refund?", "Refunds are issued within 14 days of purchase. Ask us and see https://example.com/refunds for the policy."


async def save(sessions, owner, agent_id, args, turn_id):
    async with sessions() as db:
        agent = await db.get(Agent, agent_id, populate_existing=True)
        return await tools.run_from_memory(db, owner, agent, spec.KNOWLEDGE_SAVE, args, turn_id=turn_id)


async def entries(sessions):
    async with sessions() as db:
        return list((await db.execute(select(KnowledgeEntry))).scalars())


async def test_a_standard_answer_is_only_saved_after_the_owner_answered_in_a_later_turn(world, mail, sessions, owner):
    runtime, agent, tid = await ready(world, mail, sessions)
    preview = await save(sessions, owner, agent.id, {"title": TITLE, "body": ANSWER}, 5)
    assert preview["needs_confirmation"] is True and preview["preview"]["title"] == TITLE and "LATER message" in preview["instruction"]
    assert await entries(sessions) == []
    same_turn = await save(sessions, owner, agent.id, {"title": TITLE, "body": ANSWER, "confirm": True}, 5)
    assert same_turn["code"] == "needs_owner_answer" and await entries(sessions) == []
    changed = await save(sessions, owner, agent.id, {"title": TITLE, "body": ANSWER + " More.", "confirm": True}, 6)
    assert changed["code"] == "not_previewed" and await entries(sessions) == []
    saved = await save(sessions, owner, agent.id, {"title": TITLE, "body": ANSWER, "confirm": True}, 6)
    assert saved["saved"] is True and saved["receipt_id"] in saved["text"] and "support_ticket_undo" in saved["text"]
    (entry,) = await entries(sessions)
    assert (entry.title, entry.body, entry.all_agents, entry.agent_ids) == (TITLE, ANSWER, False, [agent.id])   # this agent only
    again = await save(sessions, owner, agent.id, {"title": TITLE, "body": ANSWER, "confirm": True}, 7)
    assert again["code"] in ("already_saved", "not_previewed")   # never saved twice, and a used preview cannot be reused


async def test_confirm_without_a_preview_saves_nothing(world, mail, sessions, owner):
    runtime, agent, tid = await ready(world, mail, sessions)
    out = await save(sessions, owner, agent.id, {"title": TITLE, "body": ANSWER, "confirm": True}, 6)
    assert out["code"] == "not_previewed" and await entries(sessions) == []


async def test_the_saved_answer_can_be_undone_unless_the_owner_edited_it(world, mail, sessions, owner):
    runtime, agent, tid = await ready(world, mail, sessions)
    await save(sessions, owner, agent.id, {"title": TITLE, "body": ANSWER}, 5)
    saved = await save(sessions, owner, agent.id, {"title": TITLE, "body": ANSWER, "confirm": True}, 6)
    out = await call(sessions, owner, agent.id, tools.UNDO, {"receipt_id": saved["receipt_id"]})
    assert out["restored"] == 1 and await entries(sessions) == []
    assert support_ticket_receipts.find(agent.id, saved["receipt_id"])["undone_at"]
    await save(sessions, owner, agent.id, {"title": "Shipping times?", "body": "We ship in two days."}, 7)
    second = await save(sessions, owner, agent.id, {"title": "Shipping times?", "body": "We ship in two days.", "confirm": True}, 8)
    async with sessions() as db:
        await knowledge_base.update(db, owner, second["entry_id"], title="Shipping times?", body="Edited by the owner.", all_agents=True)
    kept = await call(sessions, owner, agent.id, tools.UNDO, {"receipt_id": second["receipt_id"]})
    assert kept["restored"] == 0 and kept["skipped"][0]["reason"] == "edited since" and len(await entries(sessions)) == 1


@pytest.mark.parametrize("body,what", [
    ("Write to ada@customer.example for a refund.", "email"),
    ("Call +1 415 555 0132 for a refund.", "phone"),
    ("As in ticket #4521, refunds take 14 days.", "number"),
    ("Your order 88213 is refunded in 14 days.", "number"),
    ("Hi Ada, refunds take 14 days.", "name"),
])
async def test_personal_data_is_refused_before_anything_is_previewed(world, mail, sessions, owner, body, what):
    runtime, agent, tid = await ready(world, mail, sessions)
    title = "Refund for Ada" if what == "name" else TITLE
    if what == "name":
        async with sessions() as db:   # the customer's full name is known from the ticket's sender line
            for t in (await db.execute(select(tools.SupportTicket))).scalars():
                t.customer = "Ada Lovelace <ada@customer.example>"
            await db.commit()
        body = "Ada Lovelace asked about refunds; they take 14 days."
    out = await save(sessions, owner, agent.id, {"title": title, "body": body}, 5)
    assert out["code"] == "personal_data" and "needs_confirmation" not in out
    assert support_knowledge._load(agent.id) is None and await entries(sessions) == []


def test_personal_data_check_lets_a_general_answer_through():
    assert support_knowledge.personal_data(f"{TITLE}\n{ANSWER}", ["Ada Lovelace <ada@customer.example>"]) is None


async def test_a_secret_and_plan_mode_are_refused(world, mail, sessions, owner):
    runtime, agent, tid = await ready(world, mail, sessions)
    out = await save(sessions, owner, agent.id, {"title": TITLE, "body": "Use key sk-abcdefghijklmnopqrstuvwxyz0123456789 to log in."}, 5)
    assert out["code"] in ("looks_secret", "personal_data")
    async with sessions() as db:
        row = await db.get(Agent, agent.id)
        assert (await tools.run_from_memory(db, owner, row, spec.KNOWLEDGE_SAVE, {"title": TITLE, "body": ANSWER}, plan_mode=True, turn_id=3))["code"] == "plan_mode"


# -- 3. automatic drafts ------------------------------------------------------------------------------------------------------

def test_automatic_drafts_are_off_by_default_with_a_cap_of_ten(tmp_path, monkeypatch):
    monkeypatch.setattr(support_settings, "agent_home", lambda agent_id: tmp_path / str(agent_id))
    loaded = support_settings.load(1)
    assert loaded["auto_draft"] is False and loaded["auto_draft_cap"] == 10 and loaded["auto_draft_used"] == 0
    assert support_settings.set_auto_draft(1, True, 3)["auto_draft_cap"] == 3 and support_settings.load(1)["auto_draft"] is True
    assert support_settings.set_auto_draft(1, False)["auto_draft"] is False


async def test_the_chat_tool_reads_and_changes_the_switch(world, mail, sessions, owner):
    runtime, agent, tid = await ready(world, mail, sessions)
    assert (await call(sessions, owner, agent.id, tools.SETTINGS, {}))["auto_draft"] is False
    out = await call(sessions, owner, agent.id, tools.SETTINGS, {"auto_draft": True, "auto_draft_cap": 4})
    assert out["auto_draft"] is True and out["auto_draft_cap"] == 4 and "automatic drafts on" in out["text"]


class Sent:
    def __init__(self):
        self.calls = []

    async def __call__(self, thread_id, prompt, **kw):
        self.calls.append((thread_id, prompt, kw))


async def add_entry(sessions, owner, agent_id):
    async with sessions() as db:
        return (await knowledge_base.create(db, owner, title=TITLE, body=ANSWER, all_agents=False, agent_ids=[agent_id]))["id"]


async def sorted_open(sessions, tid):
    async with sessions() as db:
        t = await db.get(tools.SupportTicket, tid)
        t.status = "open"
        await db.commit()


async def test_no_automatic_draft_turn_when_off_or_without_drafts_knowledge_or_room(world, mail, sessions, owner):
    runtime, agent, tid = await ready(world, mail, sessions, level="write")
    await sorted_open(sessions, tid)
    sent = Sent()
    assert (await support_autodraft.maybe_auto_draft(runtime, agent.id, [tid], sent))["state"] == "off"
    support_settings.set_auto_draft(agent.id, True)
    assert (await support_autodraft.maybe_auto_draft(runtime, agent.id, [tid], sent))["state"] == "no_knowledge"
    await add_entry(sessions, owner, agent.id)
    support_settings.set_auto_draft(agent.id, True, 1)
    support_settings.add_auto_drafted(agent.id, 1)
    assert (await support_autodraft.maybe_auto_draft(runtime, agent.id, [tid], sent))["state"] == "limit"
    support_settings.set_auto_draft(agent.id, True, 5)
    await grant(sessions, agent, {}, level="read")
    assert (await support_autodraft.maybe_auto_draft(runtime, agent.id, [tid], sent))["state"] == "needs_drafts"
    assert sent.calls == []


async def test_the_automatic_draft_turn_is_headless_and_limited_to_the_new_needs_reply_tickets(world, mail, sessions, owner):
    runtime, agent, tid = await ready(world, mail, sessions, level="write")
    await add_entry(sessions, owner, agent.id)
    support_settings.set_auto_draft(agent.id, True, 5)
    sent = Sent()
    assert (await support_autodraft.maybe_auto_draft(runtime, agent.id, [tid], sent))["state"] == "none"   # still in review: not sorted as needs_reply
    await sorted_open(sessions, tid)
    out = await support_autodraft.maybe_auto_draft(runtime, agent.id, [tid, 999], sent)
    assert out["state"] == "started" and out["count"] == 1
    (_, prompt, kw), = sent.calls
    assert kw["auto_draft"] == {"tickets": [tid], "done": []} and kw["no_approval_cards"] and kw["tickets_only"] and kw["builtin_apps_off"]
    assert f"ticket id {tid}" in prompt and "UNATTENDED" in prompt and "knowledge_id" in prompt and "cannot send" in prompt


async def test_the_sort_run_hands_over_to_the_draft_run_only_after_it_is_recorded(world, mail, sessions, owner, monkeypatch):
    runtime, agent, tid = await ready(world, mail, sessions, level="write")
    seen = []

    async def fake_auto(rt, agent_id, ids, send=None):
        seen.append((agent_id, ids))
        return {"state": "off"}
    monkeypatch.setattr(support_autodraft, "maybe_auto_draft", fake_auto)

    class Idle:
        owner_id = owner
        session = staticmethod(sessions)
        approval_refusals = {}
        is_running = staticmethod(lambda thread_id: False)
    await support_tickets._after_sort(Idle(), agent.id, 1, [tid], None)
    assert seen == [(agent.id, [tid])] and support_settings.load(agent.id)["last_sort"]["state"] == "done"


def auto_run(agent_id, tickets):
    return make_run(agent_id, unattended=True, auto={"tickets": tickets, "done": []})


async def test_an_automatic_draft_is_saved_with_its_entry_id_when_the_owners_switch_allows_it(world, mail, sessions, owner):
    runtime, agent, tid = await ready(world, mail, sessions, level="write")
    entry_id = await add_entry(sessions, owner, agent.id)
    support_settings.set_auto_draft(agent.id, True, 5)
    run = auto_run(agent.id, [tid])
    out = await via_bridge(runtime, run, tools.DRAFT, {"ticket_id": tid, "body": BODY, "knowledge_id": entry_id})
    assert out["drafted"] is True and out["knowledge_id"] == entry_id and len(drafts(mail)) == 1
    receipt = support_ticket_receipts.find(agent.id, out["receipt_id"])
    assert receipt["knowledge_id"] == entry_id and receipt["by"] == "auto" and receipt["undoable"] is False
    assert support_settings.load(agent.id)["auto_draft_used"] == 1
    again = await via_bridge(runtime, run, tools.DRAFT, {"ticket_id": tid, "body": BODY + " Thanks.", "knowledge_id": entry_id})
    assert again["code"] == "not_approved" and len(drafts(mail)) == 1   # one draft per listed ticket


async def test_an_automatic_draft_is_refused_when_off_over_the_cap_for_another_ticket_or_without_an_entry(world, mail, sessions, owner):
    runtime, agent, tid = await ready(world, mail, sessions, level="write")
    entry_id = await add_entry(sessions, owner, agent.id)
    args = {"ticket_id": tid, "body": BODY, "knowledge_id": entry_id}
    assert (await via_bridge(runtime, auto_run(agent.id, [tid]), tools.DRAFT, args))["code"] == "not_approved"   # switch off
    support_settings.set_auto_draft(agent.id, True, 1)
    assert (await via_bridge(runtime, auto_run(agent.id, [tid + 100]), tools.DRAFT, args))["code"] == "not_approved"   # not this run's ticket
    assert (await via_bridge(runtime, auto_run(agent.id, [tid]), tools.DRAFT, {"ticket_id": tid, "body": BODY}))["code"] == "bad_arguments"
    assert (await via_bridge(runtime, auto_run(agent.id, [tid]), tools.DRAFT, {**args, "knowledge_id": entry_id + 50}))["code"] == "bad_arguments"
    support_settings.add_auto_drafted(agent.id, 1)   # today's cap of 1 is used up
    assert (await via_bridge(runtime, auto_run(agent.id, [tid]), tools.DRAFT, args))["code"] == "not_approved"
    assert drafts(mail) == []


async def test_a_read_only_agent_gets_no_automatic_draft_and_the_switch_does_not_raise_the_level(world, mail, sessions, owner):
    runtime, agent, tid = await ready(world, mail, sessions, level="read")
    entry_id = await add_entry(sessions, owner, agent.id)
    support_settings.set_auto_draft(agent.id, True, 5)
    out = await via_bridge(runtime, auto_run(agent.id, [tid]), tools.DRAFT, {"ticket_id": tid, "body": BODY, "knowledge_id": entry_id})
    assert out["code"] == "not_allowed" and drafts(mail) == []
    async with sessions() as db:
        assert (await db.get(Agent, agent.id)).connector_scopes == {"gmail": "read"}


async def test_the_sort_run_still_refuses_drafts_even_with_the_switch_on(world, mail, sessions, owner):
    runtime, agent, tid = await ready(world, mail, sessions, level="write")
    entry_id = await add_entry(sessions, owner, agent.id)
    support_settings.set_auto_draft(agent.id, True, 5)
    sort_run = make_run(agent.id, unattended=True)   # no auto_draft: an ordinary unattended sort turn
    out = await via_bridge(runtime, sort_run, tools.DRAFT, {"ticket_id": tid, "body": BODY, "knowledge_id": entry_id})
    assert out["code"] == "not_allowed" and drafts(mail) == []
    run = SimpleNamespace(ctx=SimpleNamespace(approval_mode="ask"), auto_draft=None, tools_off=None, tool_scope=None, agent_id=1, turn_id=1, thread_id=1)
    assert tool_policy.automatic("mcp__memory__support_ticket_draft_reply", "ask", run, {}) is None   # needs a card: an unattended turn is denied


def test_the_policy_allows_only_drafting_tools_in_the_automatic_draft_run():
    run = SimpleNamespace(ctx=SimpleNamespace(approval_mode="ask"), auto_draft={"tickets": [1], "done": []}, tools_off=None, tool_scope=None,
                          agent_id=1, turn_id=1, thread_id=1)
    allowed = ("support_ticket_draft_reply", "support_ticket_read_thread", "support_tickets_list", "knowledge_list", "knowledge_read")
    for name in allowed:
        assert tool_policy.automatic("mcp__memory__" + name, "ask", run, {})[0] == "allowed"
    assert tool_policy.automatic("mcp__memory__support_ticket_draft_reply", "plan", run, {}) == ("denied", "plan_mode")
    for name in ("mcp__memory__support_ticket_update", "mcp__memory__support_tickets_settings", "mcp__memory__support_knowledge_save",
                 "mcp__memory__support_request_setting", "mcp__memory__support_tickets_sync", "mcp__composio__gmail_send_email", "mcp__team__x"):
        assert tool_policy.automatic(name, "ask", run, {"a": 1}) == ("denied", "auto_draft_scope")

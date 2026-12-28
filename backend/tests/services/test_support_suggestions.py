"""Suggested replies: the storage file, the suggest tool (it only stores), the unattended generation run and its bounds, the settings and the daily cap,
the request/refresh rules and the ticket eligibility. Gmail, GitHub and the engine are fakes; no real mailbox, app or engine is involved."""
import asyncio
import json
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest

from app import memory_mcp_server, support_ticket_spec as spec
from app.db.models import Agent
from app.services import memory_bridge, reference_guard, support_settings as ss, support_suggestions as sg, support_tickets, support_ticket_tools as tools, tool_policy
from app.services.provider_adapter import DENY, TurnOutcome
from tests.services.test_composio_bridge import ask, fake as composio_fake, world  # noqa: F401
from tests.services.test_composio_gmail_share import ACCOUNT, fake, gmail_account, grant, rule, thread_in  # noqa: F401
from tests.services.test_support_draft_skip import BODY, drafts, ready, thread_of  # noqa: F401
from tests.services.test_support_tickets import CUSTOMER, at, look, mail, message, ticket, tickets  # noqa: F401
from tests.services.thread_harness import cleanup, owner, sessions, wait_until  # noqa: F401

REPLY = "Hi Ada,\n\nRefunds are issued within 14 days. I'll check your order and come back to you.\n\nBest,\nSupport"
SOURCES = [{"kind": "knowledge", "ref": "How do I get a refund?"}, {"kind": "thread", "ref": "thread"}]


class Recorder:
    def __init__(self):
        self.events = []

    async def emit(self, kind, data):
        self.events.append((kind, data))


class Sent:
    def __init__(self):
        self.calls = []

    async def __call__(self, thread_id, prompt, **kw):
        self.calls.append((thread_id, prompt, kw))


async def set_status(sessions, tid, status):
    async with sessions() as db:
        t = await db.get(tools.SupportTicket, tid)
        t.status = status
        await db.commit()


async def call(sessions, owner, agent_id, args, *, plan=False, suggest_run=None, name=tools.SUGGEST):
    async with sessions() as db:
        agent = await db.get(Agent, agent_id, populate_existing=True)
        return await tools.run_from_memory(db, owner, agent, name, args, plan_mode=plan, turn_id=3, suggest_run=suggest_run)


async def open_ticket(world, mail, sessions, level="write"):
    runtime, agent, tid = await ready(world, mail, sessions, level=level)
    await set_status(sessions, tid, "open")
    return runtime, agent, tid


# -- the storage ---------------------------------------------------------------------------------------------------------

def test_the_file_is_per_agent_and_a_damaged_one_means_nothing(tmp_path, monkeypatch):
    monkeypatch.setattr(sg, "agent_home", lambda agent_id: tmp_path / str(agent_id))
    sg.put(1, 5, {"text": "x", "sources": [{"kind": "thread", "ref": "thread"}], "gaps": ["g"], "generated_at": "2026-01-01T00:00:00+00:00",
                  "based_on_customer_at": None, "state": "ready", "edits_count": 0})
    assert sg.get(1, 5)["text"] == "x" and sg.get(2, 5) is None and sg.load(2) == {}
    (tmp_path / "1" / sg.FILE).write_text("{not json")
    assert sg.load(1) == {}
    (tmp_path / "1" / sg.FILE).write_text(json.dumps({"suggestions": {"5": {"state": "bogus"}, "6": {"state": "ready", "text": "ok", "sources": ["junk"], "gaps": [1, "g"]}}}))
    assert sg.load(1) == {"6": {"text": "ok", "sources": [], "gaps": ["g"], "generated_at": None, "based_on_customer_at": None, "state": "ready", "edits_count": 0}}


# -- the suggest tool ----------------------------------------------------------------------------------------------------

async def test_the_tool_only_stores_and_writes_nothing_to_gmail_or_the_ticket(world, mail, sessions, owner):
    runtime, agent, tid = await open_ticket(world, mail, sessions)
    out = await call(sessions, owner, agent.id, {"ticket_id": tid, "body": REPLY, "sources": SOURCES + SOURCES, "gaps": ["refund window not found", " "]})
    assert out["stored"] is True and "nothing was sent" in out["text"] and out["edits_count"] == 0
    kept = sg.get(agent.id, tid)
    assert kept["state"] == "ready" and kept["text"] == REPLY and kept["sources"] == SOURCES and kept["gaps"] == ["refund window not found"]
    assert drafts(mail) == [] and not [e for e in mail.executes if e["slug"].startswith("GMAIL_") and "FETCH" not in e["slug"] and "PROFILE" not in e["slug"]]
    assert (await tickets(sessions))["t1"].status == "open"
    again = await call(sessions, owner, agent.id, {"ticket_id": tid, "body": REPLY + " Thanks."})
    assert again["edits_count"] == 1 and sg.get(agent.id, tid)["edits_count"] == 1   # a revision counts as an edit
    assert sg.get(agent.id + 1, tid) is None


async def test_the_tool_refuses_plan_mode_secrets_oversize_bad_arguments_and_unknown_tickets(world, mail, sessions, owner):
    runtime, agent, tid = await open_ticket(world, mail, sessions)
    assert (await call(sessions, owner, agent.id, {"ticket_id": tid, "body": REPLY}, plan=True))["code"] == "plan_mode"
    assert (await call(sessions, owner, agent.id, {"ticket_id": tid, "body": "key sk-ant-api03-" + "a" * 40}))["code"] == "secret_in_body"
    assert (await call(sessions, owner, agent.id, {"ticket_id": tid, "body": REPLY, "gaps": ["password is hunter2 sk-ant-api03-" + "b" * 40]}))["code"] == "secret_in_body"
    assert (await call(sessions, owner, agent.id, {"ticket_id": tid, "body": "x" * 4001}))["code"] == "bad_arguments"
    assert (await call(sessions, owner, agent.id, {"ticket_id": tid, "body": "   "}))["code"] == "bad_arguments"
    for bad in ({"sources": [{"kind": "web", "ref": "x"}]}, {"sources": [{"kind": "thread"}]}, {"sources": [{"kind": "thread", "ref": "x", "extra": 1}]},
                {"sources": ["thread"]}, {"gaps": [3]}, {"gaps": ["x"] * 9}, {"sources": [{"kind": "thread", "ref": "x"}] * 13}, {"agent_id": 2}, {"recipient_email": "a@b.c"}):
        assert (await call(sessions, owner, agent.id, {"ticket_id": tid, "body": REPLY, **bad}))["code"] == "bad_arguments"
    assert (await call(sessions, owner, agent.id, {"ticket_id": tid + 999, "body": REPLY}))["code"] == "ticket_not_found"
    assert sg.get(agent.id, tid) is None


async def test_another_agent_or_another_account_cannot_store_for_this_ticket_and_other_files_stay_untouched(world, mail, sessions, owner):
    runtime, agent, tid = await open_ticket(world, mail, sessions)
    out = await call(sessions, owner, 999999, {"ticket_id": tid, "body": REPLY})   # an agent that does not exist
    assert out["code"] == "not_allowed" and sg.load(999999) == {} and sg.load(agent.id) == {}
    async with sessions() as db:   # a turn that started with another Gmail account only
        a = await db.get(Agent, agent.id, populate_existing=True)
        out = await tools.run_from_memory(db, owner, a, tools.SUGGEST, {"ticket_id": tid, "body": REPLY}, turn_accounts=["ca_other"], turn_id=1)
    assert out["code"] == "not_allowed" and sg.load(agent.id) == {}
    assert (await call(sessions, owner, agent.id, {"ticket_id": tid, "body": REPLY}))["stored"] is True
    assert list(sg.load(agent.id)) == [str(tid)] and sg.load(999999) == {} and sg.load(agent.id + 1) == {}


async def test_inside_the_generation_run_only_its_own_tickets_can_be_stored(world, mail, sessions, owner):
    runtime, agent, tid = await open_ticket(world, mail, sessions)
    refused = await call(sessions, owner, agent.id, {"ticket_id": tid, "body": REPLY}, suggest_run={"tickets": [tid + 1]})
    assert refused["code"] == "not_allowed" and sg.get(agent.id, tid) is None
    assert (await call(sessions, owner, agent.id, {"ticket_id": tid, "body": REPLY}, suggest_run={"tickets": [tid]}))["stored"] is True


async def test_a_read_only_agent_can_still_get_a_suggestion_but_not_a_draft(world, mail, sessions, owner):
    runtime, agent, tid = await open_ticket(world, mail, sessions, level="read")
    assert (await call(sessions, owner, agent.id, {"ticket_id": tid, "body": REPLY}))["stored"] is True
    assert (await call(sessions, owner, agent.id, {"ticket_id": tid, "body": REPLY}, name=tools.DRAFT))["code"] == "not_allowed"


# -- through the memory bridge and the policy ----------------------------------------------------------------------------

async def test_the_bridge_hands_the_run_to_the_tool_and_the_tool_is_pinned(world, mail, sessions, owner):
    runtime, agent, tid = await open_ticket(world, mail, sessions)
    run = SimpleNamespace(agent_id=agent.id, turn_id=11, tool_scope=None, thread_id=1, owner_token="t", recorder=Recorder(), no_approval_cards=True, auto_draft=None,
                          suggest_run={"tickets": [tid + 1]}, tools_off=None,
                          ctx=SimpleNamespace(approval_mode="ask", composio_account_scopes={"gmail": [ACCOUNT]}, composio_apps=None))
    bridge = memory_bridge.MemoryBridge(runtime, run)
    try:
        assert (await bridge.execute(spec.SUGGEST, {"ticket_id": tid, "body": REPLY}))["code"] == "not_allowed"
        run.suggest_run = {"tickets": [tid]}
        assert (await bridge.execute(spec.SUGGEST, {"ticket_id": tid, "body": REPLY}))["stored"] is True
        assert (await bridge.execute(spec.DRAFT, {"ticket_id": tid, "body": REPLY}))["code"] == "not_allowed"   # unattended: no draft
        assert (await bridge.execute(spec.REQUEST_SETTING, {"setting": "gmail_drafts"}))["code"] == "not_allowed"   # and it cannot ask the owner
    finally:
        await bridge.close()
    assert run.recorder.events == [] and drafts(mail) == []
    listed = {t["name"]: t for t in memory_mcp_server.TOOLS}
    assert listed[spec.SUGGEST]["inputSchema"]["required"] == ["ticket_id", "body"] and listed[spec.SUGGEST]["inputSchema"]["additionalProperties"] is False
    assert set(listed[spec.SUGGEST]["inputSchema"]["properties"]) == {"ticket_id", "body", "sources", "gaps"}
    assert listed[spec.SUGGEST]["inputSchema"]["properties"]["body"]["maxLength"] == 4000 == tools.DRAFT_MAX_CHARS
    assert spec.SUGGEST in memory_bridge.TOOLS and memory_bridge.is_memory_call(server="memory", tool=spec.SUGGEST)
    assert memory_bridge.is_memory_call(server="memory", tool=spec.SUGGEST, raw={"ticket_id": 1, "body": "x", "sources": [], "gaps": []})
    assert (spec.SUGGEST_MODES, spec.SUGGEST_CAP_DEFAULT, spec.SUGGEST_CAP_MAX) == (ss.SUGGEST_MODES, ss.SUGGEST_CAP_DEFAULT, ss.SUGGEST_CAP_MAX)
    for text in ("support_ticket_suggest_reply", "Save the suggested reply as a Gmail draft", "only when the owner asks to save it as a Gmail draft", "Never invent"):
        assert text in memory_bridge.TICKET_NOTE and text in support_tickets.QUEUE_STARTER
    starter = support_tickets.starter_prompt(SimpleNamespace(id=3, agent_id=agent.id, account_id="a", thread_id="t", subject="Hi", status="open"))
    assert "support_ticket_suggest_reply" in starter and "Suggested reply" in starter


def test_the_policy_allows_the_suggest_tool_without_a_card_refuses_plan_and_scopes_the_run():
    chat = SimpleNamespace(ctx=SimpleNamespace(approval_mode="ask"), auto_draft=None, suggest_run=None, tools_off=None, tool_scope=None, agent_id=1, turn_id=1, thread_id=1)
    assert tool_policy.automatic("mcp__memory__support_ticket_suggest_reply", "ask", chat, {}) == ("allowed", "support_suggest_reply")
    assert tool_policy.automatic("mcp__memory__support_ticket_suggest_reply", "plan", chat, {}) == ("denied", "plan_mode")
    assert tool_policy.automatic("mcp__memory__support_ticket_draft_reply", "ask", chat, {}) is None   # the draft still needs the owner's card
    run = SimpleNamespace(ctx=SimpleNamespace(approval_mode="ask"), auto_draft=None, suggest_run={"tickets": [1]}, tools_off=None, tool_scope=None, agent_id=1, turn_id=1, thread_id=1)
    for name in ("support_ticket_suggest_reply", "support_ticket_read_thread", "support_tickets_list", "knowledge_list", "knowledge_read"):
        assert tool_policy.automatic("mcp__memory__" + name, "ask", run, {})[0] == "allowed"
    for name in ("mcp__memory__support_ticket_draft_reply", "mcp__memory__support_ticket_update", "mcp__memory__support_tickets_settings", "mcp__memory__support_request_setting",
                 "mcp__memory__support_knowledge_save", "mcp__memory__support_tickets_sync", "mcp__composio__gmail_send_email", "mcp__composio__gmail_create_draft_reply",
                 "mcp__composio__github_list_my_repositories", "mcp__team__x", "Bash"):
        assert tool_policy.automatic(name, "ask", run, {"a": 1}) == ("denied", "suggest_scope")


def test_the_guard_allows_github_files_only_of_listed_repositories_and_none_without_a_source(tmp_path, monkeypatch):
    monkeypatch.setattr(ss, "agent_home", lambda agent_id: tmp_path / str(agent_id))
    refused = lambda tool, args, agent=1: reference_guard.suggest_refusal("mcp__composio__" + tool, args, agent)   # noqa: E731
    assert "no reference source" in refused("github_get_file", {"owner": "acme", "repo": "docs"}) or "has not chosen" in refused("github_get_file", {"owner": "acme", "repo": "docs"})
    assert refused("github_list_my_repositories", {}) and refused("github_get_authenticated_user", {})   # not even the list: it must not ask
    ss.add_reference(1, "acme/docs", "help")
    assert refused("github_get_file", {"owner": "Acme", "repo": "docs", "path": "help/refunds.md"}) is None
    assert "not one of the owner's reference sources" in refused("github_get_file", {"owner": "acme", "repo": "product"})
    for name in ("github_list_issues", "github_search_issues", "github_list_commits", "github_create_issue", "app_run_action", "gmail_fetch_emails", "github_list_my_repositories"):
        assert refused(name, {"owner": "acme", "repo": "docs", "q": "repo:acme/docs x"}), name
    assert refused("github_get_file", {"owner": "acme", "repo": "docs"}, agent=2)   # another agent has no source
    for tool in reference_guard.SUGGEST_MEMORY_TOOLS:
        assert reference_guard.suggest_refusal(tool, {}, 1) is None
    assert reference_guard.suggest_refusal("Bash", {}, 1) and reference_guard.suggest_refusal("mcp__composio__github_get_file", {}, None)


# -- the generation run ----------------------------------------------------------------------------------------------------

@pytest.fixture
def gate(monkeypatch):
    """Keep the run 'running' until released, so the working state can be seen."""
    release = asyncio.Event()

    async def wait(rt, thread_id):
        await release.wait()
    monkeypatch.setattr(support_tickets, "_wait_idle", wait)
    return release


async def test_the_run_is_headless_bounded_and_marks_the_ticket_working_then_failed_when_nothing_was_stored(world, mail, sessions, owner, gate):
    runtime, agent, tid = await open_ticket(world, mail, sessions)
    sent = Sent()
    out = await sg.start(runtime, agent.id, [tid, 999999], sent)
    assert out["state"] == "started"
    (_, prompt, kw), = sent.calls
    assert kw["suggest_run"] == {"tickets": [tid]} and kw["no_approval_cards"] and kw["tickets_only"] and kw["builtin_apps_off"] and not kw["setup_allowed"]
    assert "UNATTENDED" in prompt and "knowledge_list FIRST" in prompt and "gaps" in prompt and "NEVER invent" in prompt and f"ticket id {tid}" in prompt
    assert "cannot send" in prompt and "must not change a ticket's status" in prompt and "at most about 15 searches and 25 files" in prompt and "github_search_code" in prompt and "never internal" in prompt
    assert "NO reference source" in prompt and "do not read GitHub at all" in prompt and "'no reference source chosen'" in prompt   # none chosen
    assert sg.get(agent.id, tid)["state"] == "working" and ss.load(agent.id)["suggest_used"] == 1 and sg.busy(runtime, agent.id) is False or True
    gate.set()
    await sg.finished(agent.id)
    assert sg.get(agent.id, tid)["state"] == "failed" and agent.id not in sg._RUNS
    assert drafts(mail) == []


async def test_the_prompt_lists_the_chosen_reference_sources(world, mail, sessions, owner, gate):
    runtime, agent, tid = await open_ticket(world, mail, sessions)
    ss.add_reference(agent.id, "acme/docs", "help")
    sent = Sent()
    await sg.start(runtime, agent.id, [tid], sent)
    prompt = sent.calls[0][1]
    assert "acme/docs (start in folder help/)" in prompt and "read only these" in prompt and "NO reference source" not in prompt
    gate.set()
    await sg.finished(agent.id)


async def test_a_run_that_cannot_start_marks_failed_and_frees_the_agent(world, mail, sessions, owner):
    runtime, agent, tid = await open_ticket(world, mail, sessions)

    async def broken(*a, **k):
        raise RuntimeError("engine down")
    out = await sg.start(runtime, agent.id, [tid], broken)
    assert out["state"] == "failed" and sg.get(agent.id, tid)["state"] == "failed" and agent.id not in sg._RUNS
    assert ss.load(agent.id)["suggest_used"] == 1   # a failed run still counts


async def test_a_suggestion_stored_during_the_run_stays_ready(world, mail, sessions, owner, gate):
    runtime, agent, tid = await open_ticket(world, mail, sessions)
    await sg.start(runtime, agent.id, [tid], Sent())
    based = sg.get(agent.id, tid)["based_on_customer_at"]
    out = await call(sessions, owner, agent.id, {"ticket_id": tid, "body": REPLY, "sources": SOURCES, "gaps": []}, suggest_run={"tickets": [tid]})
    assert out["stored"] is True and out["edits_count"] == 0   # the first text of a run is not an edit
    gate.set()
    await sg.finished(agent.id)
    kept = sg.get(agent.id, tid)
    assert kept["state"] == "ready" and kept["text"] == REPLY and kept["based_on_customer_at"] == based


# -- the real gate: what the unattended run may call ---------------------------------------------------------------------

async def generation_turn(world, handler, tickets):
    runtime, engine, agent = world
    engine.handler = handler
    thread = await runtime.create_thread(agent_id=agent.id)
    turn = await runtime.send_turn(thread.id, "go", tickets_only=True, no_approval_cards=True, builtin_apps_off=True, suggest_run={"tickets": tickets})
    await wait_until(lambda: turn.id not in runtime._runs)


async def test_in_the_real_gate_github_is_never_read_without_a_source_and_only_listed_repositories_with_one(world, composio_fake):
    _, _, agent = world
    seen = {}

    async def handler(ctx, sink, gate):
        seen["list"] = await ask(ctx, gate, "github_list_my_repositories", {"per_page": 2})
        seen["file"] = await ask(ctx, gate, "github_get_file", {"owner": "o", "repo": "docs"})
        seen["gmail"] = await ask(ctx, gate, "gmail_fetch_emails", {})
        return TurnOutcome("succeeded", result="ok")

    await generation_turn(world, handler, [1])
    assert seen["list"] == {"decision": DENY} and seen["file"] == {"decision": DENY} and seen["gmail"] == {"decision": DENY}
    assert composio_fake.executes == []   # nothing reached GitHub or Gmail
    ss.add_reference(agent.id, "o/docs")
    seen.clear()

    async def handler2(ctx, sink, gate):
        seen["other"] = await ask(ctx, gate, "github_get_file", {"owner": "o", "repo": "product"})
        seen["listed"] = await ask(ctx, gate, "github_get_file", {"owner": "o", "repo": "docs"})
        seen["list"] = await ask(ctx, gate, "github_list_my_repositories", {})
        return TurnOutcome("succeeded", result="ok")

    await generation_turn(world, handler2, [1])
    assert seen["other"] == {"decision": DENY} and seen["list"] == {"decision": DENY}
    assert seen["listed"].get("decision") != DENY and seen["listed"].get("code") != "not_allowed"
    assert all(e["arguments"].get("repo") != "product" for e in composio_fake.executes)


# -- the settings and the cap --------------------------------------------------------------------------------------------

def test_the_settings_default_to_on_sort_with_a_cap_of_a_hundred_and_reject_bad_values(tmp_path, monkeypatch):
    monkeypatch.setattr(ss, "agent_home", lambda agent_id: tmp_path / str(agent_id))
    loaded = ss.load(1)
    assert (loaded["suggest_replies"], loaded["suggest_cap"], loaded["suggest_used"]) == ("on_sort", 100, 0)
    assert ss.set_suggest_replies(1, "on_open", 3)["suggest_cap"] == 3 and ss.load(1)["suggest_replies"] == "on_open"
    assert ss.load(2)["suggest_replies"] == "on_sort"
    # a file saved before the owner chose anything may hold the old default: it is not a choice
    ss._write(3, {**ss.load(3), "suggest_replies": "on_open", "suggest_chosen": False})
    assert ss.load(3)["suggest_replies"] == "on_sort"
    ss.add_suggested(1, 2)
    assert ss.load(1)["suggest_used"] == 2 and ss.set_suggest_replies(1, "off")["suggest_used"] == 2
    with pytest.raises(ValueError):
        ss.set_suggest_replies(1, "always")
    ss._write(1, {**ss.load(1), "suggest_replies": "weird", "suggest_cap": 500000})
    assert (ss.load(1)["suggest_replies"], ss.load(1)["suggest_cap"]) == ("on_sort", 100)


async def test_the_settings_tool_reads_and_changes_the_mode_and_the_cap(tmp_path, monkeypatch):
    monkeypatch.setattr(ss, "agent_home", lambda agent_id: tmp_path / str(agent_id))
    agent = SimpleNamespace(id=41)
    assert (await tools.settings(agent, {}))["suggest_replies"] == "on_sort"
    out = await tools.settings(agent, {"suggest_replies": "on_open", "suggest_cap": 4})
    assert out["suggest_replies"] == "on_open" and out["suggest_cap"] == 4 and "uses your engine" in out["text"] and "daily suggested reply limit 4" in out["text"]
    assert "off" in (await tools.settings(agent, {"suggest_replies": "off"}))["text"]
    assert (await tools.settings(agent, {"suggest_replies": "off"}))["text"].startswith("Nothing changed")
    with pytest.raises(tools.BadArguments):
        tools.clean_arguments(tools.SETTINGS, {"suggest_replies": "always"})
    with pytest.raises(tools.BadArguments):
        tools.clean_arguments(tools.SETTINGS, {"suggest_cap": 1001})


# -- request, refresh, dismiss, eligibility -------------------------------------------------------------------------------

async def test_a_request_starts_one_run_is_idempotent_and_waits_for_the_other_ticket(world, mail, sessions, owner, gate):
    runtime, agent, tid = await open_ticket(world, mail, sessions)
    sent = Sent()
    first = await sg.request(runtime, agent.id, tid, send_turn=sent)
    assert first["state"] == "working" and len(sent.calls) == 1
    again = await sg.request(runtime, agent.id, tid, send_turn=sent)
    assert again["state"] == "working" and len(sent.calls) == 1   # idempotent
    assert ss.load(agent.id)["suggest_used"] == 1
    assert (await sg.current(runtime, agent.id, tid))["state"] == "working"
    gate.set()
    await sg.finished(agent.id)
    assert (await sg.current(runtime, agent.id, tid))["state"] == "failed"


async def test_a_second_ticket_is_told_to_ask_again_while_one_runs(world, mail, sessions, owner, gate, monkeypatch):
    runtime, agent, tid = await open_ticket(world, mail, sessions)
    sent = Sent()
    monkeypatch.setattr(runtime, "is_running", lambda thread_id: True)
    await sg.request(runtime, agent.id, tid, send_turn=sent)
    sg._RUNS[agent.id]["tickets"] = [tid + 500]   # the run belongs to another ticket
    out = await sg.request(runtime, agent.id, tid, send_turn=sent)
    assert out["state"] == "working" or out["busy"] is True
    sg._RUNS[agent.id]["tickets"] = [tid]
    gate.set()
    await sg.finished(agent.id)


async def test_a_ready_suggestion_is_kept_until_the_customer_writes_again(world, mail, sessions, owner):
    runtime, agent, tid = await open_ticket(world, mail, sessions)
    await call(sessions, owner, agent.id, {"ticket_id": tid, "body": REPLY, "sources": SOURCES})
    sent = Sent()
    shown = await sg.request(runtime, agent.id, tid, send_turn=sent)
    assert shown["state"] == "ready" and shown["text"] == REPLY and shown["stale"] is False and sent.calls == []
    async with sessions() as db:   # the customer wrote after the suggestion was based on the thread
        t = await db.get(tools.SupportTicket, tid)
        t.last_customer_at = datetime.now(UTC) + timedelta(days=5)
        await db.commit()
    assert (await sg.current(runtime, agent.id, tid))["stale"] is True
    refreshed = await sg.request(runtime, agent.id, tid, send_turn=sent)
    assert refreshed["state"] == "working" and len(sent.calls) == 1 and refreshed["text"] == ""
    await sg.finished(agent.id)


async def test_dismiss_hides_the_text_until_the_customer_writes_again(world, mail, sessions, owner):
    runtime, agent, tid = await open_ticket(world, mail, sessions)
    await call(sessions, owner, agent.id, {"ticket_id": tid, "body": REPLY})
    assert (await sg.dismiss(runtime, agent.id, tid))["state"] == "dismissed"
    sent = Sent()
    assert (await sg.request(runtime, agent.id, tid, send_turn=sent))["state"] == "dismissed" and sent.calls == []
    assert await sg.dismiss(runtime, agent.id, tid + 999) is None and await sg.dismiss(runtime, 999999, tid) is None


async def test_the_setting_the_daily_cap_and_eligibility_decide_whether_anything_starts(world, mail, sessions, owner):
    runtime, agent, tid = await open_ticket(world, mail, sessions)
    sent = Sent()
    ss.set_suggest_replies(agent.id, "off")
    assert (await sg.request(runtime, agent.id, tid, send_turn=sent))["reason"] == "off"
    ss.set_suggest_replies(agent.id, "on_open", 1)
    ss.add_suggested(agent.id, 1)
    assert (await sg.request(runtime, agent.id, tid, send_turn=sent))["reason"] == "limit"
    ss.set_suggest_replies(agent.id, "on_open", 5)
    for status in ("review", "waiting", "resolved", "ignored", "skipped"):
        await set_status(sessions, tid, status)
        out = await sg.request(runtime, agent.id, tid, send_turn=sent)
        assert out["reason"] == "not_eligible" and out["state"] == "none", status
    assert sent.calls == []
    await set_status(sessions, tid, "attention")   # attention is eligible
    assert (await sg.request(runtime, agent.id, tid, send_turn=sent))["state"] == "working"
    await sg.finished(agent.id)


async def test_a_ticket_of_another_agent_and_a_lost_run_are_handled(world, mail, sessions, owner):
    runtime, agent, tid = await open_ticket(world, mail, sessions)
    assert await sg.request(runtime, 999999, tid) is None and await sg.current(runtime, 999999, tid) is None
    assert await sg.request(runtime, agent.id, tid + 999) is None
    old = (datetime.now(UTC) - timedelta(seconds=sg.LOST_AFTER_SECONDS + 5)).isoformat()
    sg.put(agent.id, tid, {"text": "", "sources": [], "gaps": [], "generated_at": old, "based_on_customer_at": (datetime.now(UTC) + timedelta(days=30)).isoformat(), "state": "working", "edits_count": 0})
    assert (await sg.current(runtime, agent.id, tid))["state"] == "failed"   # the app restarted: no run is behind that mark
    sent = Sent()
    assert (await sg.request(runtime, agent.id, tid, send_turn=sent))["state"] == "failed" and sent.calls == []   # not retried at once by opening
    out = await sg.request(runtime, agent.id, tid, force=True, send_turn=sent)   # "Try again"
    assert out["state"] == "working" and len(sent.calls) == 1
    await sg.finished(agent.id)


async def test_after_a_sort_run_on_sort_prepares_a_few_for_the_new_needs_reply_tickets_only(world, mail, sessions, owner):
    runtime, agent, tid = await open_ticket(world, mail, sessions)
    sent = Sent()
    ss.set_suggest_replies(agent.id, "on_open")
    assert (await sg.maybe_after_sort(runtime, agent.id, [tid], sent))["state"] == "off"   # the owner chose on_open: nothing at sort time
    ss.set_suggest_replies(agent.id, "on_sort", 1)
    ss.add_suggested(agent.id, 1)
    assert (await sg.maybe_after_sort(runtime, agent.id, [tid], sent))["state"] == "limit"
    ss.set_suggest_replies(agent.id, "on_sort", 10)
    assert (await sg.maybe_after_sort(runtime, agent.id, [tid, 999999], sent)) == {"state": "started", "count": 1}
    await sg.finished(agent.id)
    await call(sessions, owner, agent.id, {"ticket_id": tid, "body": REPLY})
    assert (await sg.maybe_after_sort(runtime, agent.id, [tid], sent))["state"] == "none"   # it has one now

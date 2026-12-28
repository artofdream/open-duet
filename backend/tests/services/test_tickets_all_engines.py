"""The support ticket features on every engine, not only Codex: the owner's card for the Gmail draft tool, the restriction of a ticket
turn to the memory server's tools, the unattended rules, the tool names every engine mounts, and the clear refusal on an engine that
cannot run the tools. Claude, ACP and Codex are real child processes playing those engines (fakes); no real engine, mailbox or app."""
import json
from uuid import uuid4
from types import SimpleNamespace

import pytest

from app import memory_mcp_server
from app.services import agent_store, decision_log, memory_bridge, support_engine, thread_store as store, tool_policy
from app.services.provider_adapter import Capabilities
from app.services.thread_runtime import TicketsUnsupported, ThreadRuntime
from tests.services.test_acp_adapter import FAKE, FakeAcp, acp, acp_thread, art, data_of  # noqa: F401
from tests.services.test_codex_adapter import FakeCodex, codex, crt  # noqa: F401
from tests.services.thread_harness import (  # noqa: F401
    ReadyClaude, cleanup, cli, events_of, finished, new_thread, owner, pending_approval, rt, sessions, tools_on)

CARD = "mcp__memory__support_ticket_draft_reply"
ARGS = {"ticket_id": 1, "body": "Hi Ada, your order ships tomorrow."}
DRAFT_TITLE = "support_ticket_draft_reply (memory MCP Server)"


def decisions():
    items, _ = decision_log.read_page(limit=200)
    return list(reversed(items))


async def agent_on(sessions, owner, provider, **kwargs):
    async with sessions() as db:
        return await agent_store.create_agent(db, owner_id=owner, name=f"Support {uuid4().hex[:6]}", provider=provider, **kwargs)


# -- names: what the notes say is what every engine mounts ------------------------------------------------------------------------------

def test_the_memory_server_mounts_exactly_the_tools_the_bridge_and_the_notes_name():
    listed = {t["name"] for t in _listed_tools()}
    assert listed == set(memory_bridge.TOOLS)
    for name in memory_bridge.TICKET_TOOLS:
        assert name in memory_bridge.TOOL_NOTE, name   # the note names every ticket tool by its bare name; the server mounts that bare name
    assert set(memory_bridge.CARD_TOOLS) <= set(memory_bridge.TOOLS)


def _listed_tools():
    import io
    import contextlib
    import tempfile
    from pathlib import Path

    with tempfile.TemporaryDirectory() as folder:
        server = memory_mcp_server.Server(Path(folder))
        reply = server.handle({"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
    return reply["result"]["tools"]


def test_every_memory_tool_has_a_decision_in_the_tool_policy_and_every_argument_is_known_to_the_acp_filter():
    run = SimpleNamespace(auto_draft=None, suggest_run=None, outbound_policy="ask", tickets_only=False, ctx=SimpleNamespace(team=None))
    for name in memory_bridge.TOOLS:
        verdict = tool_policy.automatic(memory_bridge.TOOL_PREFIX + name, "ask", run, {})
        assert verdict is None or verdict[1] != "unknown_memory_tool", name
    props = {key for tool in _listed_tools() for key in tool["inputSchema"]["properties"]}
    assert props <= memory_bridge._ARGS, props - memory_bridge._ARGS   # an ACP call with any of these arguments is still a memory call


def test_the_tool_of_a_title_is_found_in_every_spelling_and_never_by_part_of_another_name():
    tool_of = memory_bridge.tool_of
    for title in (DRAFT_TITLE, "mcp__memory__support_ticket_draft_reply", "memory/support_ticket_draft_reply", "Memory: support_ticket_draft_reply"):
        assert tool_of(title) == "support_ticket_draft_reply", title
    assert tool_of("support_tickets_list (memory MCP Server)") == "support_tickets_list"
    assert tool_of("support_ticket_draft_reply") is None          # not named as the memory server's
    assert tool_of("support_ticket_draft_replyx (memory)") is None
    assert tool_of(None) is None and tool_of("memory " + "x" * 300) is None


# -- engines that cannot run the ticket tools ------------------------------------------------------------------------------------------

def test_the_engines_that_mount_the_memory_server_are_the_ones_that_can_run_the_ticket_tools():
    from app.services.acp_adapter import AcpAdapter
    from app.services.acp_presets import GeminiAdapter, MistralVibeAdapter
    from app.services.antigravity_adapter import AntigravityAdapter
    from app.services.boat_adapter import BoatClaudeAdapter
    from app.services.claude_adapter import ClaudeAdapter
    from app.services.codex_adapter import CodexAdapter
    from app.services.openai_chat_adapter import MuapiChatAdapter, OpenAIChatAdapter, OpenRouterAdapter

    for adapter in (ClaudeAdapter, CodexAdapter, AcpAdapter, GeminiAdapter, MistralVibeAdapter, AntigravityAdapter,
                    OpenAIChatAdapter, OpenRouterAdapter, MuapiChatAdapter):
        assert adapter.capabilities.can_search_history, adapter
    for adapter in (BoatClaudeAdapter,):
        assert not adapter.capabilities.can_search_history, adapter


class NoToolsClaude(ReadyClaude):
    capabilities = Capabilities()
    label = "Plain chat"


async def test_a_ticket_turn_on_an_engine_without_the_tools_is_refused_with_a_message_naming_the_engine(sessions, owner):
    from app.services.thread_hub import ThreadHub

    runtime = ThreadRuntime(hub=ThreadHub(), adapters={"claude": NoToolsClaude()}, status_ttl=0, _session_factory=sessions, owner_id=owner)
    try:
        agent = await agent_on(sessions, owner, "claude")
        thread = await runtime.create_thread(provider="claude", agent_id=agent.id)
        for kwargs in ({"tickets_only": True}, {"suggest_run": {"tickets": [1]}}, {"auto_draft": {"tickets": [1], "done": []}}):
            with pytest.raises(TicketsUnsupported) as refused:
                await runtime.send_turn(thread.id, "sort", **kwargs)
            assert "Plain chat" in str(refused.value) and "Claude, Codex" in str(refused.value)
        message = await support_engine.refusal(runtime, agent.id)
        assert message is not None and "Plain chat cannot run the support ticket tools" in message
        assert await support_engine.refusal(runtime, agent.id + 9999) is None   # an unknown agent is the route's 404, not this refusal
    finally:
        await runtime.shutdown()


async def test_an_engine_with_the_tools_is_not_refused(rt, sessions, owner):
    agent = await agent_on(sessions, owner, "claude")
    assert await support_engine.refusal(rt, agent.id) is None


# -- Claude ---------------------------------------------------------------------------------------------------------------------------

def tool(name, **tool_input):
    return {"type": "tool", "tool_name": name, "tool_input": tool_input}


async def test_claude_ticket_turn_denies_every_mcp_server_but_the_memory_one_without_a_card(rt, sessions, cli, tools_on, owner):
    # Claude's own connectors (claude.ai Gmail), a pages or Chrome tool, a user MCP server: none can run in a ticket turn.
    for name in ("mcp__claude_ai_Gmail__create_draft", "mcp__pages__show_page", "mcp__chrome__click", "mcp__team__delegate", "mcp__github__get_file_contents"):
        thread = await new_thread(sessions, owner)
        cli.script(tool(name, to="x@example.com"))
        await rt.send_turn(thread.id, "draft a reply", tickets_only=True)
        await finished(sessions, thread.id)
        assert decisions()[-1]["event"] == "denied", name   # by this rule, or earlier by the tool's own policy
        async with sessions() as db:
            assert await store.list_approvals(db, thread.id, status="pending") == []


async def test_claude_the_same_connector_in_an_ordinary_turn_still_asks_the_owner(rt, sessions, cli, tools_on, owner):
    thread = await new_thread(sessions, owner)
    cli.script(tool("mcp__claude_ai_Gmail__create_draft", to="x@example.com"))
    await rt.send_turn(thread.id, "draft a reply")
    approval = await pending_approval(sessions, thread.id)
    assert approval.tool == "mcp__claude_ai_Gmail__create_draft"
    assert await rt.answer_approval(approval.id, "deny")
    await finished(sessions, thread.id)


async def test_claude_draft_tool_card_has_the_exact_arguments_and_an_unattended_turn_refuses_it(rt, sessions, cli, tools_on, owner):
    thread = await new_thread(sessions, owner)
    cli.script(tool("mcp__memory__support_ticket_draft_reply", **ARGS))
    await rt.send_turn(thread.id, "draft", tickets_only=True)
    approval = await pending_approval(sessions, thread.id)
    assert approval.tool == CARD and approval.input == ARGS
    assert await rt.answer_approval(approval.id, "deny")
    await finished(sessions, thread.id)
    thread = await new_thread(sessions, owner)
    cli.script(tool("mcp__memory__support_ticket_draft_reply", **ARGS))
    await rt.send_turn(thread.id, "draft", tickets_only=True, no_approval_cards=True)
    await finished(sessions, thread.id)            # no card, no wait
    assert decisions()[-1]["source"] == "needs_approval_unattended" and rt.approval_refusals[thread.id] == [CARD]


async def test_claude_ticket_turn_never_hands_the_decision_to_the_clis_own_reviewer(rt, sessions, cli, tools_on, owner):
    # `approve_for_me` is the CLI's `auto` permission mode: it would answer the draft tool without asking this app.
    for kwargs, expected in (({"tickets_only": True, "builtin_apps_off": True}, "ask"), ({}, "approve_for_me")):
        thread = await new_thread(sessions, owner)
        cli.script({"type": "chat"})
        await rt.send_turn(thread.id, "hi", approval_mode="approve_for_me", **kwargs)
        await finished(sessions, thread.id)
        assert cli.log("start")[-1]["approval_mode"] == expected


async def test_claude_ticket_turn_mounts_the_memory_server_and_no_other_app_of_this_product(rt, sessions, cli, tools_on, owner, monkeypatch):
    from app.services import local_claude_runner

    seen = []
    build = local_claude_runner.build_args

    def spy(executable, session_id, **extra):
        seen.append(sorted((extra.get("mcp_servers") or {})))
        return build(executable, session_id, **extra)

    monkeypatch.setattr(local_claude_runner, "build_args", spy)
    agent = await agent_on(sessions, owner, "claude")
    for kwargs in ({"tickets_only": True, "builtin_apps_off": True}, {}):
        thread = await rt.create_thread(provider="claude", agent_id=agent.id)
        cli.script({"type": "chat"})
        await rt.send_turn(thread.id, "hi", **kwargs)
        await finished(sessions, thread.id)
    assert "memory" in seen[0] and set(seen[0]) <= {"memory", "composio"}   # composio: the guarded connected-apps server
    assert {"memory", "pages", "checkback"} <= set(seen[1])


def test_claude_relays_the_whole_text_of_an_mcp_result_with_its_note_and_link():
    from app.services.local_claude_stream import StreamNormalizer

    text = "Saved a Gmail draft reply for ticket #1.\nGmail drafts: https://mail.google.com/#drafts\nEnd with one short question."
    normalizer = StreamNormalizer(max_text_bytes=10_000)
    normalizer.feed(json.dumps({"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "t1", "content": [{"type": "text", "text": text}]}]}}).encode())
    (event,) = normalizer.take_tool_events()
    assert event.extra["output"] == text


# -- ACP (Gemini, Vibe, Cursor and the other presets share this path) ---------------------------------------------------------------

async def test_acp_draft_tool_shows_the_owners_card_with_the_exact_arguments(art, sessions, owner, acp):
    agent = await agent_on(sessions, owner, "acp", approval_mode="ask")
    acp.plan({"type": "permission", "kind": "other", "title": DRAFT_TITLE, "raw": ARGS, "output": "Saved a Gmail draft reply for ticket #1.\nGmail drafts: https://x"})
    thread = await art.create_thread(provider="acp", agent_id=agent.id)
    await art.send_turn(thread.id, "draft", tickets_only=True)
    approval = await pending_approval(sessions, thread.id)
    assert approval.tool == CARD and approval.input == ARGS and approval.kind == "other"
    assert await art.answer_approval(approval.id, "allow")
    await finished(sessions, thread.id)
    assert acp.answers()[0]["result"]["outcome"] == {"outcome": "selected", "optionId": "once"}   # never allow_always
    events = await events_of(sessions, thread.id)
    assert data_of(events, "tool.started")[0]["name"] == CARD   # the chip and the Allow detection read this name
    assert data_of(events, "tool.completed")[0]["output"] == "Saved a Gmail draft reply for ticket #1.\nGmail drafts: https://x"


async def test_acp_draft_tool_denied_by_the_owner_is_rejected(art, sessions, owner, acp):
    agent = await agent_on(sessions, owner, "acp", approval_mode="ask")
    acp.plan({"type": "permission", "kind": "other", "title": DRAFT_TITLE, "raw": ARGS})
    thread = await art.create_thread(provider="acp", agent_id=agent.id)
    await art.send_turn(thread.id, "draft", tickets_only=True)
    approval = await pending_approval(sessions, thread.id)
    assert await art.answer_approval(approval.id, "deny")
    await finished(sessions, thread.id)
    assert acp.answers()[0]["result"]["outcome"]["optionId"] == "no"


async def test_acp_draft_tool_without_a_card_is_never_answered_yes(art, sessions, owner, acp):
    agent = await agent_on(sessions, owner, "acp", approval_mode="ask")
    acp.plan({"type": "permission", "kind": "other", "title": DRAFT_TITLE, "raw": ARGS})
    thread = await art.create_thread(provider="acp", agent_id=agent.id)
    await art.send_turn(thread.id, "draft", tickets_only=True, no_approval_cards=True)   # the unattended sort or suggestion run
    await finished(sessions, thread.id)
    assert acp.answers()[0]["result"]["outcome"]["optionId"] == "no"
    assert art.approval_refusals[thread.id] == [CARD]
    async with sessions() as db:
        assert await store.list_approvals(db, thread.id, status="pending") == []
    # Plan mode changes nothing either.
    plan_agent = await agent_on(sessions, owner, "acp", approval_mode="plan")
    thread = await art.create_thread(provider="acp", agent_id=plan_agent.id)
    await art.send_turn(thread.id, "draft", tickets_only=True)
    await finished(sessions, thread.id)
    assert acp.answers()[-1]["result"]["outcome"]["optionId"] == "no"


async def test_acp_ticket_turn_refuses_what_is_not_the_memory_server_even_when_asked_nicely(art, sessions, owner, acp, monkeypatch):
    from app.core.config import settings

    monkeypatch.setattr(settings, "LOCAL_TOOLS_ENABLED", True)
    agent = await agent_on(sessions, owner, "acp", approval_mode="ask")
    steps = [
        {"type": "permission", "kind": "execute", "command": "ls"},
        {"type": "permission", "kind": "other", "title": "gmail_create_draft (gmail MCP Server)", "raw": {"to": "x@example.com"}},
        {"type": "permission", "kind": "fetch", "title": "google_web_search", "raw": {"query": "x"}},
        {"type": "permission", "kind": "other", "title": DRAFT_TITLE, "raw": {"command": "rm -rf /"}},   # arguments the tool never takes
    ]
    thread = await art.create_thread(provider="acp", agent_id=agent.id)
    for n, step in enumerate(steps, 1):
        acp.plan(step)
        await art.send_turn(thread.id, f"go {n}", tickets_only=True)
        await finished(sessions, thread.id, count=n)
    assert [a["result"]["outcome"]["optionId"] for a in acp.answers()] == ["no"] * len(steps)
    async with sessions() as db:
        assert await store.list_approvals(db, thread.id, status="pending") == []
    assert {e["source"] for e in decisions()} == {"tickets_turn_no_workspace_tools"}


async def test_acp_ticket_turn_still_reads_the_tickets_without_a_card_and_mounts_only_the_memory_server(art, sessions, owner, acp):
    agent = await agent_on(sessions, owner, "acp", approval_mode="ask")
    acp.plan({"type": "permission", "kind": "other", "title": "support_tickets_list (memory MCP Server)", "raw": {"status": "open"}})
    thread = await art.create_thread(provider="acp", agent_id=agent.id)
    await art.send_turn(thread.id, "list", tickets_only=True)
    await finished(sessions, thread.id)
    assert acp.answers()[0]["result"]["outcome"]["optionId"] == "once"
    assert [s["name"] for s in acp.received("session/new")[0]["params"]["mcpServers"]] == ["memory"]   # no pages, check-back, data or team tools


async def test_acp_relays_the_full_text_of_a_tool_result():
    from app.services.acp_adapter import _text_of

    text = "Saved a Gmail draft reply for ticket #1.\nGmail drafts: https://x\nNext: ask one short question."
    assert _text_of([{"type": "content", "content": {"type": "text", "text": text}}]) == text


# -- Codex ----------------------------------------------------------------------------------------------------------------------------

async def test_codex_draft_tool_shows_the_owners_card_recorded_as_the_memory_tool_with_the_exact_arguments(crt, sessions, owner, codex):
    agent = await agent_on(sessions, owner, "codex", approval_mode="ask")
    codex.plan({"type": "computer", "server": "memory", "tool": "support_ticket_draft_reply", "arguments": ARGS})
    thread = await crt.create_thread(provider="codex", agent_id=agent.id)
    await crt.send_turn(thread.id, "draft", tickets_only=True, builtin_apps_off=True)
    approval = await pending_approval(sessions, thread.id)
    assert approval.tool == CARD and approval.input == ARGS
    assert await crt.answer_approval(approval.id, "deny")
    await finished(sessions, thread.id)
    config = codex.received("thread/start")[0]["params"]["config"]
    assert config["features"]["apps"] is False and set(config["mcp_servers"]) <= {"memory", "suparagent_composio"}   # the guarded connected-apps server may be there; nothing else
    assert set(config["mcp_servers"]["memory"]["enabled_tools"]) == set(memory_bridge.TOOLS)

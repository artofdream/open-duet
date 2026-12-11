"""Check-back tools (check_back, list_check_backs, cancel_check_back): through a real stdio server and the bridge,
tool policy, time parsing, who is offered the tools, launch args and engine mounting."""
import asyncio
import json
import subprocess
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

import pytest
from sqlalchemy import delete

from app.db.models import Event
from app.db.models.check_back import CheckBack
from app.services import check_backs, checkback_bridge, thread_store, tool_policy
from app.services.provider_adapter import TurnOutcome
from tests.services.test_acp_adapter import FAKE, FakeAcp, acp, acp_thread, art  # noqa: F401
from tests.services.test_codex_adapter import FakeCodex, codex, crt  # noqa: F401
from tests.services.test_memory_log_brief import harness, make_agent  # noqa: F401
from tests.services.thread_harness import cleanup, events_of, finished, owner, sessions  # noqa: F401

TOOLS = ("check_back", "list_check_backs", "cancel_check_back")


def test_policy_allows_the_three_tools_only_and_not_in_a_draft_only_run():
    run = SimpleNamespace(ctx=SimpleNamespace(team=None))
    for name in TOOLS:
        assert tool_policy.automatic(f"mcp__checkback__{name}", "ask", run, {}) == ("allowed", "checkback")
    assert tool_policy.automatic("mcp__checkback__delete", "ask", run, {})[0] == "denied"
    draft = SimpleNamespace(ctx=SimpleNamespace(team=None, draft_only=True))
    assert tool_policy.automatic("mcp__checkback__check_back", "ask", draft, {}) == ("denied", "draft_only_run")


def test_a_call_is_recognised_only_from_this_server_with_this_tools_arguments():
    ok = checkback_bridge.is_checkback_call
    assert ok(server="checkback", tool="check_back") and not ok(server="other", tool="check_back")
    assert not ok(server="checkback", tool="show_page")
    for title in ("check_back (checkback MCP Server)", "mcp__checkback__cancel_check_back", "checkback/list_check_backs"):
        assert ok(title=title, raw={"note": "x"}), title
    assert not ok(title="check_back (checkback MCP Server)", raw={"note": "x", "command": "rm -rf /"})
    assert not ok(title="run something else")


def test_the_time_is_one_of_minutes_or_an_iso_moment_and_is_never_in_words_an_agent_cannot_read():
    now = datetime(2026, 12, 1, 12, 0, tzinfo=UTC)
    assert checkback_bridge.resolve_time({"in_minutes": 90}, now) == now + timedelta(minutes=90)
    assert checkback_bridge.resolve_time({"at": "2026-12-03T09:00:00+01:00"}, now) == datetime(2026, 12, 3, 8, 0, tzinfo=UTC)
    assert checkback_bridge.resolve_time({"at": "2026-12-03T09:00:00Z"}, now) == datetime(2026, 12, 3, 9, 0, tzinfo=UTC)
    assert checkback_bridge.resolve_time({"at": "2026-12-03T09:00:00"}, now) == datetime(2026, 12, 3, 9, 0, tzinfo=UTC)
    for bad in ({}, {"in_minutes": 5, "at": "2026-12-03T09:00:00Z"}, {"in_minutes": 0}, {"in_minutes": 10081},
                {"in_minutes": True}, {"in_minutes": "5"}, {"at": "tomorrow"}, {"at": ""}, {"at": 5}):
        with pytest.raises(check_backs.Refused):
            checkback_bridge.resolve_time(bad, now)


def test_launch_args_and_the_packaged_entry_point():
    run = SimpleNamespace(turn_id=7, ctx=SimpleNamespace(aborted=False))
    bridge = checkback_bridge.CheckbackBridge(None, run)
    try:
        launch = bridge.launch
        assert launch.args[:2] == ["-m", "app.checkback_mcp_server"] and launch.args[-2] == "--mailbox"
        assert "suparagent-checkback-7-" in launch.args[-1]
    finally:
        import shutil
        shutil.rmtree(bridge.folder, ignore_errors=True)
    assert "--checkback-mcp" in (Path(__file__).parents[2] / "desktop_main.py").read_text()


def _client(launch):
    proc = subprocess.Popen([launch.command, *launch.args], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            env={"PATH": "/usr/bin:/bin", **launch.env}, text=True)

    async def rpc(method, params=None, id=1):
        proc.stdin.write(json.dumps({"jsonrpc": "2.0", "id": id, "method": method, "params": params or {}}) + "\n")
        proc.stdin.flush()
        line = await asyncio.get_running_loop().run_in_executor(None, proc.stdout.readline)
        return json.loads(line)["result"]

    return proc, rpc


async def test_an_agent_saves_lists_and_cancels_through_the_real_server(harness, sessions, owner):
    rt, engine = harness
    agent = await make_agent(sessions, owner, name="Lead")
    seen = {}

    async def run_turn(ctx, sink, gate):
        proc, rpc = _client(ctx.checkback_launch)
        try:
            await rpc("initialize")
            seen["tools"] = {t["name"] for t in (await rpc("tools/list"))["tools"]}
            seen["made"] = await rpc("tools/call", {"name": "check_back", "arguments": {"note": "see the build", "in_minutes": 30}})
            seen["list"] = await rpc("tools/call", {"name": "list_check_backs", "arguments": {}})
            cb_id = seen["made"]["content"][0]["text"].split("conversation: ")[1].split(" at ")[0]
            seen["bad_time"] = await rpc("tools/call", {"name": "check_back", "arguments": {"note": "x"}})
            seen["not_mine"] = await rpc("tools/call", {"name": "cancel_check_back", "arguments": {"id": "cb_nope"}})
            seen["cancelled"] = await rpc("tools/call", {"name": "cancel_check_back", "arguments": {"id": cb_id}})
            seen["empty"] = await rpc("tools/call", {"name": "list_check_backs", "arguments": {}})
            seen["id"] = cb_id
        finally:
            proc.kill()
        await sink.emit("assistant.message", {"text": "ok"})
        return TurnOutcome("succeeded", result="ok")

    engine.run_turn = run_turn
    thread = await rt.create_thread(provider="claude", agent_id=agent.id)
    await rt.send_turn(thread.id, "check back later")
    await finished(sessions, thread.id)
    assert seen["tools"] == set(TOOLS)
    assert not seen["made"]["isError"] and "see the build" in seen["made"]["content"][0]["text"]
    assert seen["id"] in seen["list"]["content"][0]["text"] and "see the build" in seen["list"]["content"][0]["text"]
    assert seen["bad_time"]["isError"] and "exactly one of in_minutes or at" in seen["bad_time"]["content"][0]["text"]
    assert seen["not_mine"]["isError"] and "list_check_backs" in seen["not_mine"]["content"][0]["text"]
    assert not seen["cancelled"]["isError"] and "No check-backs are waiting" in seen["empty"]["content"][0]["text"]
    cards = [e.data for e in await events_of(sessions, thread.id) if e.type == check_backs.CARD_EVENT]
    assert [c["status"] for c in cards] == ["pending", "cancelled"] and cards[0]["id"] == seen["id"]
    async with sessions() as db:
        await db.execute(delete(CheckBack).where(CheckBack.owner_id == owner))
        await db.commit()


async def test_the_tools_are_offered_only_in_an_ordinary_conversation(harness, sessions, owner):
    rt, engine = harness
    agent = await make_agent(sessions, owner, name="Lead")
    launches = []

    async def run_turn(ctx, sink, gate):
        launches.append(ctx.checkback_launch)
        await sink.emit("assistant.message", {"text": "ok"})
        return TurnOutcome("succeeded", result="ok")

    engine.run_turn = run_turn
    thread = await rt.create_thread(provider="claude", agent_id=agent.id)
    await rt.send_turn(thread.id, "hi")
    await finished(sessions, thread.id)
    assert launches[0] is not None
    # A turn a routine started is not offered them: nobody chose it, and its run has its own history.
    await rt.send_turn(thread.id, "from a routine", team_origin="routine")
    await finished(sessions, thread.id, count=2)
    assert launches[1] is None
    await rt.send_turn(thread.id, "from a check-back", team_origin=check_backs.ORIGIN)
    await finished(sessions, thread.id, count=3)
    assert launches[2] is not None


async def test_codex_mounts_the_server_with_its_tools(crt, sessions, owner, codex):
    from tests.services.test_pages_bridge import agent_store_create

    agent = await agent_store_create(sessions, owner, "codex")
    thread = await crt.create_thread(provider="codex", agent_id=agent.id)
    await crt.send_turn(thread.id, "hi")
    await finished(sessions, thread.id)
    params = codex.received("thread/start")[0]["params"]
    server = params["config"]["mcp_servers"]["checkback"]
    assert server["enabled_tools"] == list(TOOLS) and server["default_tools_approval_mode"] == "approve"
    assert server["args"][-2] == "--mailbox" and "suparagent-checkback-" in server["args"][-1]
    assert checkback_bridge.TOOL_NOTE in params["developerInstructions"]


async def test_acp_mounts_the_server_beside_memory_and_pages(acp, sessions, owner, art):
    from tests.services.test_pages_bridge import agent_store_create

    agent = await agent_store_create(sessions, owner, "acp")
    thread = await art.create_thread(provider="acp", agent_id=agent.id)
    await art.send_turn(thread.id, "hi")
    await finished(sessions, thread.id)
    servers = acp.received("session/new")[0]["params"]["mcpServers"]
    assert [s["name"] for s in servers] == ["memory", "pages", "checkback", "data"]
    assert checkback_bridge.TOOL_NOTE in acp.prompts()[0]

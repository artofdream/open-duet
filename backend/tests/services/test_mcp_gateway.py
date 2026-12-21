"""Behavioral tests for outward MCP tools, redaction, size caps, rate limits, and wait_for_thread (BL-192)."""

import asyncio
from types import SimpleNamespace as NS

import pytest

from app.auth import store
from app.auth.policy import Principal
from app.core.config import settings
from app.db.models import Approval
from app.mcp_gateway import limits, rpc
from app.services import agent_store, thread_store
from app.services.thread_hub import ThreadHub
from tests.services.thread_harness import owner, sessions  # noqa: F401


@pytest.fixture(autouse=True)
def reset_limits():
    limits.tracker.reset()
    yield
    limits.tracker.reset()


async def _mcp(rt, principal, method, params=None, req_id=1):
    import json

    body = json.dumps({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params or {}}).encode("utf-8")
    resp = await rpc.handle_mcp_request(body, runtime=rt, principal=principal)
    return resp.status_code, json.loads(resp.body.decode("utf-8"))


def _fake_rt(sessions, owner_id, hub=None):
    hub = hub or ThreadHub()

    async def create_thread(**kwargs):
        async with sessions() as db:
            return await thread_store.create_thread(
                db, owner_id=owner_id, provider="claude", model="claude-sonnet", agent_id=kwargs.get("agent_id"), title=kwargs.get("title")
            )

    sent = []

    async def send_turn(thread_id, prompt_text, **kwargs):
        sent.append((thread_id, prompt_text, kwargs))
        async with sessions() as db:
            turn = await thread_store.start_turn(db, thread_id, prompt_text)
        hub.notify(thread_id)
        return turn

    async def stop_turn(thread_id):
        async with sessions() as db:
            turns = await thread_store.list_turns(db, thread_id)
            running = next((t for t in turns if t.status == "running"), None)
            if not running:
                from app.services.thread_runtime import NoRunningTurn
                raise NoRunningTurn()
            rid, tok = running.id, running.owner_token
            await thread_store.finish_turn(db, rid, tok, status="cancelled")
        hub.notify(thread_id)
        return rid

    return NS(owner_id=owner_id, session=sessions, hub=hub, create_thread=create_thread, send_turn=send_turn, stop_turn=stop_turn, sent=sent)


async def test_read_token_cannot_call_write_tools_and_list_agents_omits_secrets(sessions, owner):
    rt = _fake_rt(sessions, owner)
    async with sessions() as db:
        await agent_store.create_agent(
            db,
            owner_id=owner,
            name="Ops",
            title="Operations",
            instructions="SECRET_PROMPT_DO_NOT_EXPOSED",
            provider="claude",
            workspace_path="/home/user/secret-folder",
        )
        t = await thread_store.create_thread(db, owner_id=owner, provider="claude", title="Secret chat sk-abc12345678901234567890")
        turn = await thread_store.start_turn(db, t.id, "Use key sk-test1234567890abcdef1234")
        await thread_store.append_event(db, t.id, "tool.completed", {"call_id": "1", "ok": True, "output": "x" * 2500, "image": "data:image/png;base64," + ("A" * 300)}, turn_id=turn.id)
        await thread_store.finish_turn(db, turn.id, turn.owner_token, status="succeeded", result="Done with token Bearer secret_token_value_12345")

    p_read = Principal(kind="device", scopes=("mcp",), session_id=None)
    _, listed = await _mcp(rt, p_read, "tools/list")
    names = [tool["name"] for tool in listed["result"]["tools"]]
    assert set(names) == {
        "list_agents",
        "get_agent_profile",
        "list_threads",
        "read_thread",
        "search",
        "get_status",
        "wait_for_thread",
        "list_engines",
        "list_rooms",
        "read_room",
        "wait_for_room",
    }
    assert all("chrome_" not in n for n in names)

    # Read token refused with -32002 on write tool and creates nothing.
    _, denied = await _mcp(rt, p_read, "tools/call", {"name": "create_thread", "arguments": {"agent_id": 1}})
    assert denied["error"]["code"] == -32002
    assert "can send messages" in denied["error"]["message"].lower()

    # list_agents excludes instructions & workspace_path (S3).
    _, agents_res = await _mcp(rt, p_read, "tools/call", {"name": "list_agents", "arguments": {}})
    agent_obj = agents_res["result"]["structuredContent"]["agents"][0]
    assert "instructions" not in agent_obj and "workspace_path" not in agent_obj
    assert agent_obj["name"] == "Ops"

    # read_thread redacts credentials, omits image blobs, and truncates tool output at 2000 chars (S3, S6).
    _, read_res = await _mcp(rt, p_read, "tools/call", {"name": "read_thread", "arguments": {"thread_id": t.id}})
    assert read_res["result"]["isError"] is False
    events = read_res["result"]["structuredContent"]["events"]
    joined = str(events)
    assert "sk-test1234567890" not in joined
    assert "secret_token_value_12345" not in joined
    assert "[screenshot image omitted]" in joined
    tool_ev = next(e for e in events if e["type"] == "tool.completed")
    assert "[truncated 500 chars]" in tool_ev["data"]["output"]


async def test_oversized_response_is_refused_and_unknown_args_rejected(sessions, owner):
    rt = _fake_rt(sessions, owner)
    async with sessions() as db:
        t = await thread_store.create_thread(db, owner_id=owner, provider="claude", title="Big")
        for idx in range(6):
            await thread_store.append_event(db, t.id, "assistant.message", {"text": "Z" * 39_000})

    p_read = Principal(kind="device", scopes=("mcp",), session_id=None)
    # Input limit S5: unknown keys rejected cleanly
    _, bad = await _mcp(rt, p_read, "tools/call", {"name": "read_thread", "arguments": {"thread_id": t.id, "bogus": 1}})
    assert bad["result"]["isError"] is True and "Unknown argument" in bad["result"]["content"][0]["text"]

    # Simulate oversized >200,000-char payload check directly
    with pytest.raises(limits.ResultTooLargeError) as exc:
        limits.serialize_and_check_size({"big": "X" * 200_500})
    assert "Narrow your request" in str(exc.value)


async def test_write_token_send_wait_continuity_and_needs_person(sessions, owner):
    hub = ThreadHub()
    rt = _fake_rt(sessions, owner, hub=hub)
    async with sessions() as db:
        t = await thread_store.create_thread(db, owner_id=owner, provider="claude", title="Work")

    p_write = Principal(kind="device", scopes=("mcp", "mcp_write"), session_id=None)
    _, res = await _mcp(rt, p_write, "tools/call", {"name": "send_message", "arguments": {"thread_id": t.id, "message": "Hello"}})
    assert res["result"]["isError"] is False
    assert rt.sent[0][2]["configuration_allowed"] is False
    assert rt.sent[0][2]["setup_allowed"] is False

    # S7: sending while running is refused
    _, busy = await _mcp(rt, p_write, "tools/call", {"name": "send_message", "arguments": {"thread_id": t.id, "message": "Second"}})
    assert busy["result"]["isError"] is True and "already running" in busy["result"]["content"][0]["text"]

    # S2: pending approval causes wait_for_thread to return needs-person without leaking secret input
    turn_id = res["result"]["structuredContent"]["turn_id"]
    async with sessions() as db:
        await thread_store.create_approval(
            db,
            thread_id=t.id,
            turn_id=turn_id,
            request_id="req-app-1",
            tool="bash",
            summary="Run ls",
            input={"secret_env": "sk-secret123456789012345"},
            kind="tool",
        )
    _, waiting = await _mcp(rt, p_write, "tools/call", {"name": "wait_for_thread", "arguments": {"thread_id": t.id, "after_event": 0, "timeout_s": 1}})
    sc = waiting["result"]["structuredContent"]
    assert sc["status"] == "needs-person" and sc["waiting_kind"] == "approval"
    assert "sk-secret" not in str(sc)

    # S4: revoke active wait via live.close_sessions exits promptly with -32001
    async with sessions() as db:
        t2 = await thread_store.create_thread(db, owner_id=owner, provider="claude", title="ActiveWait")
        await thread_store.start_turn(db, t2.id, "Long turn")
        _, sess = await store.create_session(db, kind="device", label="RevokeTest", scopes="mcp")
    p_live = Principal(kind="device", scopes=("mcp",), session_id=sess.id)
    async def finish_later():
        await asyncio.sleep(0.15)
        async with sessions() as db:
            await store.revoke_session(db, sess.id)
    asyncio.create_task(finish_later())
    _, revoked = await _mcp(rt, p_live, "tools/call", {"name": "wait_for_thread", "arguments": {"thread_id": t2.id, "after_event": 0, "timeout_s": 5}})
    assert revoked["error"]["code"] == -32001


async def test_rate_limit_and_daily_turn_cap(sessions, owner, monkeypatch):
    monkeypatch.setattr(settings, "MCP_SERVER_RATE_LIMIT_PER_MINUTE", 3)
    monkeypatch.setattr(settings, "MCP_SERVER_DAILY_TURN_CAP", 1)
    rt = _fake_rt(sessions, owner)
    async with sessions() as db:
        t = await thread_store.create_thread(db, owner_id=owner, provider="claude", title="Cap")
    p_write = Principal(kind="device", scopes=("mcp", "mcp_write"), session_id=None)

    for i in range(3):
        _, ok = await _mcp(rt, p_write, "tools/call", {"name": "get_status", "arguments": {}}, req_id=i)
        assert ok["result"]["isError"] is False
    # 4th call (exceeds per-minute limit 3) returns retry hint
    _, limited = await _mcp(rt, p_write, "tools/call", {"name": "get_status", "arguments": {}}, req_id=4)
    assert limited["result"]["isError"] is True and "Retry after" in limited["result"]["content"][0]["text"]

    # Daily turn cap (1 per day)
    limits.tracker.reset()
    _, send1 = await _mcp(rt, p_write, "tools/call", {"name": "send_message", "arguments": {"thread_id": t.id, "message": "One"}})
    assert send1["result"]["isError"] is False
    await _mcp(rt, p_write, "tools/call", {"name": "stop_thread", "arguments": {"thread_id": t.id}})
    _, send2 = await _mcp(rt, p_write, "tools/call", {"name": "send_message", "arguments": {"thread_id": t.id, "message": "Two"}})
    assert send2["result"]["isError"] is True and "Daily MCP turn cap" in send2["result"]["content"][0]["text"]

"""The tool loop of the chat-completions engine against a fake endpoint,
through a real runtime, so approvals are the real ones."""

import asyncio
import json

import httpx
from sqlalchemy import select

from app.core.config import settings
from app.db.models.approval import Approval
from app.services import chat_tools
from tests.services.test_openai_chat_adapter import (  # noqa: F401
    data_of, delta, endpoint, ort, sse,
)
from tests.services.thread_harness import cleanup, events_of, finished, owner, pending_approval, sessions  # noqa: F401


def stream(*chunks):
    return httpx.Response(200, content=sse(*chunks), headers={"content-type": "text/event-stream"})


def tool_call(name, arguments, call_id="c1"):
    raw = json.dumps(arguments)
    head = {"index": 0, "id": call_id, "type": "function", "function": {"name": name, "arguments": raw[:5]}}
    tail = {"index": 0, "function": {"arguments": raw[5:]}}
    return stream({"choices": [{"delta": {"tool_calls": [head]}}]},
                  {"choices": [{"delta": {"tool_calls": [tail]}, "finish_reason": "tool_calls"}]})


def script(endpoint, *replies):
    queue = list(replies)
    endpoint.handler = lambda request: queue.pop(0) if len(queue) > 1 else queue[0]


def answer(text):
    return stream(delta(text), delta("", "stop"))


async def turn(ort, sessions, **create):
    thread = await ort.create_thread(provider="openai_compat", **create)
    await ort.send_turn(thread.id, "do it")
    return thread


async def approvals(sessions, thread_id):
    async with sessions() as db:
        return list((await db.scalars(select(Approval).where(Approval.thread_id == thread_id))).all())


async def test_a_file_write_waits_for_approval_then_runs(ort, sessions, endpoint, monkeypatch, tmp_path):
    monkeypatch.setattr(settings, "LOCAL_TOOLS_ENABLED", True)
    script(endpoint, tool_call("Write", {"file_path": "notes.txt", "content": "hello"}), answer("Saved."))
    thread = await turn(ort, sessions)
    approval = await pending_approval(sessions, thread.id)
    assert (approval.tool, approval.kind) == ("Write", "file_write") and not (tmp_path / "notes.txt").exists()
    assert await ort.answer_approval(approval.id, "allow")
    await finished(sessions, thread.id)
    assert (tmp_path / "notes.txt").read_text() == "hello"
    result = endpoint.body()["messages"][-1]
    assert (result["role"], result["tool_call_id"]) == ("tool", "c1") and "Wrote" in result["content"]
    events = await events_of(sessions, thread.id)
    assert data_of(events, "tool.completed")[0]["ok"] is True
    assert data_of(events, "assistant.message")[-1]["text"] == "Saved."


async def test_a_denied_command_does_not_run(ort, sessions, endpoint, monkeypatch, tmp_path):
    monkeypatch.setattr(settings, "LOCAL_TOOLS_ENABLED", True)
    script(endpoint, tool_call("Bash", {"command": "touch ran"}), answer("I could not."))
    thread = await turn(ort, sessions)
    approval = await pending_approval(sessions, thread.id)
    assert await ort.answer_approval(approval.id, "deny")
    await finished(sessions, thread.id)
    assert not (tmp_path / "ran").exists()
    assert "did not allow" in endpoint.body()["messages"][-1]["content"].lower() or "denied" in endpoint.body()["messages"][-1]["content"].lower()


async def test_no_host_tools_when_the_operator_turned_them_off(ort, sessions, endpoint):
    thread = await turn(ort, sessions)
    await finished(sessions, thread.id)
    assert "tools" not in endpoint.body()


async def test_a_server_without_tool_support_gets_a_plain_chat(ort, sessions, endpoint, monkeypatch):
    monkeypatch.setattr(settings, "LOCAL_TOOLS_ENABLED", True)
    refusal = httpx.Response(400, json={"error": {"message": "registry/llama-x does not support tools"}})
    script(endpoint, refusal, answer("Plain."))
    thread = await turn(ort, sessions)
    await finished(sessions, thread.id)
    assert "tools" in endpoint.body(0) and "tools" not in endpoint.body()
    assert data_of(await events_of(sessions, thread.id), "turn.completed")


async def test_the_same_failing_call_stops_the_turn(ort, sessions, endpoint, monkeypatch):
    monkeypatch.setattr(settings, "LOCAL_TOOLS_ENABLED", True)
    script(endpoint, tool_call("Read", {"file_path": "missing.txt"}))
    thread = await turn(ort, sessions)
    await finished(sessions, thread.id)
    failed = data_of(await events_of(sessions, thread.id), "turn.failed")[0]
    assert "repeated a failing Read" in json.dumps(failed)
    assert len(endpoint.requests) == chat_tools_limit()


def chat_tools_limit():
    from app.services.openai_chat_adapter import MAX_SAME_FAILURES

    return MAX_SAME_FAILURES


async def test_an_agent_can_call_the_apps_own_tool_server(ort, sessions, owner, endpoint):
    from app.services import agent_store

    async with sessions() as db:
        agent = await agent_store.create_agent(db, owner_id=owner, name="Scout", provider="openai_compat")
    script(endpoint, tool_call("mcp__memory__session_search", {"query": "candles"}), answer("Nothing yet."))
    thread = await turn(ort, sessions, agent_id=agent.id)
    await finished(sessions, thread.id)
    offered = {t["function"]["name"] for t in endpoint.body(0)["tools"]}
    assert "mcp__memory__session_search" in offered and "Bash" not in offered
    done = data_of(await events_of(sessions, thread.id), "tool.completed")[0]
    assert done["ok"] is True, done


def test_a_call_written_as_text_counts_only_at_the_end_and_for_an_offered_tool():
    call = '<tool_call>{"name": "Read", "arguments": {"file_path": "a"}}</tool_call>'
    calls, said = chat_tools.text_tool_calls(f"Looking.\n{call}", {"Read"})
    assert said == "Looking." and calls[0]["function"]["name"] == "Read"
    assert chat_tools.text_tool_calls(f"{call} is how you call it", {"Read"})[0] == []
    assert chat_tools.text_tool_calls(call, {"Write"})[0] == []
    assert chat_tools.text_tool_calls('{"name": "Read", "arguments": {}}', {"Read"})[0]


def test_the_shell_gets_no_credentials(monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-x")
    assert "ANTHROPIC_API_KEY" not in chat_tools.child_env()


async def test_a_path_that_leaves_the_workspace_is_judged_where_it_really_points(ort, sessions, endpoint, monkeypatch, tmp_path):
    from app.services import local_claude_runner

    workspace = tmp_path / "work"
    (workspace / "deep").mkdir(parents=True)
    monkeypatch.setattr(local_claude_runner, "workspace_dir", lambda: workspace)
    monkeypatch.setattr(settings, "LOCAL_TOOLS_ENABLED", True)
    # From the server's folder "../x" would look like it stays inside the workspace.
    monkeypatch.chdir(workspace / "deep")
    script(endpoint, tool_call("Write", {"file_path": "../escaped.txt", "content": "x"}), answer("No."))
    thread = await turn(ort, sessions)
    approval = await pending_approval(sessions, thread.id)
    assert approval.input["file_path"] == str((tmp_path / "escaped.txt").resolve())
    assert await ort.answer_approval(approval.id, "deny")
    await finished(sessions, thread.id)
    assert not (tmp_path / "escaped.txt").exists()


async def test_an_engine_with_a_tool_limit_keeps_the_workspace_tools(ort, sessions, endpoint, monkeypatch):
    monkeypatch.setattr(settings, "LOCAL_TOOLS_ENABLED", True)
    monkeypatch.setattr(ort.engines.adapters["openai_compat"], "max_tools", 3)
    thread = await turn(ort, sessions)
    await finished(sessions, thread.id)
    assert [t["function"]["name"] for t in endpoint.body()["tools"]] == ["Read", "Write", "Edit"]

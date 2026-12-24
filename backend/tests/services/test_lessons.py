"""Lessons from problems (docs/MEMORY.md): suggested by a run, used only once the owner accepts."""

from types import SimpleNamespace

from app.services import agent_memory, agent_store, local_claude_runner, memory_bridge, memory_proposals, tool_policy
from app.services.provider_adapter import TurnOutcome
from tests.services.test_codex_adapter import FakeCodex, codex, crt  # noqa: F401
from tests.services.thread_harness import cleanup, owner, sessions  # noqa: F401


async def _agent_thread(crt, sessions, owner):
    async with sessions() as db:
        agent = await agent_store.create_agent(db, owner_id=owner, name="Watcher", provider="codex")
    thread = await crt.create_thread(provider="codex", agent_id=agent.id)
    return agent, thread


def _run(agent, thread, **more):
    return SimpleNamespace(agent_id=agent.id, thread_id=thread.id, turn_id=1, log_memory=True,
                           ctx=SimpleNamespace(aborted=False), **more)


async def test_a_suggested_lesson_waits_for_the_owner(crt, sessions, owner, monkeypatch, tmp_path):
    monkeypatch.setattr(local_claude_runner, "workspace_dir", lambda: tmp_path)
    agent, thread = await _agent_thread(crt, sessions, owner)
    bridge = memory_bridge.MemoryBridge(crt, _run(agent, thread))
    try:
        said = await bridge.execute("suggest_lesson", {"text": "The site blocks the browser; use curl."})
        assert "review" in said["text"]
        assert agent_memory.read_memory(agent.id).text == ""  # nothing is used before the owner accepts
        [proposal] = memory_proposals.pending(agent.id)
        assert proposal["line"].endswith("The site blocks the browser; use curl.") and "lesson from" in proposal["line"]
        memory_proposals.accept(agent.id, proposal["id"])
        assert "use curl" in agent_memory.read_memory(agent.id).text
        for n in range(memory_bridge.MAX_LESSONS_PER_TURN - 1):
            await bridge.execute("suggest_lesson", {"text": f"Another lesson number {n}."})
        assert "error" in await bridge.execute("suggest_lesson", {"text": "One too many."})
    finally:
        await bridge.close()
        memory_proposals.remove(agent.id)


async def test_a_routine_run_stopped_at_a_limit_gets_a_fixed_lesson(crt, sessions, owner, monkeypatch, tmp_path):
    monkeypatch.setattr(local_claude_runner, "workspace_dir", lambda: tmp_path)
    agent, thread = await _agent_thread(crt, sessions, owner)
    failed = TurnOutcome("failed", error="text from outside", error_code="output_too_large")
    try:
        await crt._note_limit_lesson(_run(agent, thread, routine_run_id=None), failed)
        await crt._note_limit_lesson(_run(agent, thread, routine_run_id=7), TurnOutcome("failed", error_code="cli_error"))
        assert memory_proposals.pending(agent.id) == []
        await crt._note_limit_lesson(_run(agent, thread, routine_run_id=7), failed)
        await crt._note_limit_lesson(_run(agent, thread, routine_run_id=8), failed)
        [proposal] = memory_proposals.pending(agent.id)  # said once, not once per failure
        assert "size limit" in proposal["text"] and "outside" not in proposal["line"]
    finally:
        memory_proposals.remove(agent.id)


def test_a_lesson_needs_no_approval_card():
    run = SimpleNamespace(approval_mode="ask", tools_off=(), ctx=SimpleNamespace(), tool_scope=None)
    assert tool_policy.automatic("mcp__memory__suggest_lesson", "ask", run, {"text": "x"}) == ("allowed", "memory_read")

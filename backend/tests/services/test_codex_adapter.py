"""The Codex engine, through a real runtime and a real child process playing
`codex` (tests/services/fake_codex_cli.py)."""

import json
from pathlib import Path
import stat
import sys
from types import SimpleNamespace

import pytest
from sqlalchemy import delete

from app.core.config import settings
from app.db.models import Agent, Thread, Turn
from app.services import agent_store, codex_adapter, local_claude_runner
from app.services import thread_store as store
from app.services.codex_adapter import CodexAdapter, codex_policy
from app.services.thread_hub import ThreadHub
from app.services.thread_runtime import ThreadRuntime
from tests.services.thread_harness import (  # noqa: F401
    cleanup,
    events_of,
    finished,
    owner,
    pending_approval,
    reload,
    sessions,
    types_of,
    wait_until,
)

FAKE = Path(__file__).with_name("fake_codex_cli.py")


class FakeCodex:
    def __init__(self, folder: Path) -> None:
        self.folder = folder
        self.plan()

    def plan(self, *steps: dict, **more) -> None:
        (self.folder / "plan.json").write_text(json.dumps({"steps": list(steps) or [{"type": "chat", "text": "hello there"}], **more}))

    def log(self) -> list[dict]:
        path = self.folder / "log.jsonl"
        if not path.exists():
            return []
        return [json.loads(line) for line in path.read_text().splitlines()]

    def received(self, method: str) -> list[dict]:
        return [e["msg"] for e in self.log() if e.get("event") == "in" and e["msg"].get("method") == method]

    def answers(self) -> list:
        return [e["answer"] for e in self.log() if e.get("event") == "approval_answer"]


@pytest.fixture
def codex(monkeypatch, tmp_path):
    folder = tmp_path / "codex"
    folder.mkdir()
    if sys.platform == "win32":
        exe = tmp_path / "codex-bin.cmd"
        exe.write_text(f'@echo off\r\n"{sys.executable}" "{FAKE}" %*\r\n')
    else:
        exe = tmp_path / "codex-bin"
        exe.write_text(f"#!/bin/sh\nexec {sys.executable} {FAKE} \"$@\"\n")
        exe.chmod(exe.stat().st_mode | stat.S_IEXEC)
    monkeypatch.setenv("FAKE_CODEX_DIR", str(folder))
    monkeypatch.setattr(codex_adapter, "resolve_codex_executable", lambda: exe)
    workspace = tmp_path / "ws"
    workspace.mkdir()
    monkeypatch.setattr(local_claude_runner, "workspace_dir", lambda: workspace)
    fake = FakeCodex(folder)
    fake.workspace = workspace
    return fake


@pytest.fixture
async def crt(sessions, owner, monkeypatch):
    monkeypatch.setattr(settings, "LOCAL_TOOLS_ENABLED", False)
    monkeypatch.setattr(settings, "THREAD_HEARTBEAT_SECONDS", 0.2)
    from app.services import thread_runtime

    monkeypatch.setattr(thread_runtime, "APPROVAL_POLL_SECONDS", 0.1)
    runtime = ThreadRuntime(
        hub=ThreadHub(), adapters={"codex": CodexAdapter()}, status_ttl=0, _session_factory=sessions, owner_id=owner
    )
    yield runtime
    await runtime.shutdown()
    async with sessions() as db:
        await db.execute(delete(Agent).where(Agent.owner_id == owner))
        await db.commit()


async def codex_thread(crt, sessions, owner, mode=None):
    agent_id = None
    if mode is not None:
        async with sessions() as db:
            agent = await agent_store.create_agent(db, owner_id=owner, name=f"cx-{mode}", provider="codex", approval_mode=mode)
        agent_id = agent.id
    return await crt.create_thread(provider="codex", agent_id=agent_id)


def data_of(events, type_):
    return [e.data for e in events if e.type == type_]


def test_policy_mapping():
    assert codex_policy("ask", True) == codex_adapter.CodexPolicy("untrusted", "workspace-write", "workspaceWrite")
    assert codex_policy("accept_edits", True).approval == "untrusted"
    assert codex_policy("plan", True) == codex_adapter.CodexPolicy("never", "read-only", "readOnly")
    assert codex_policy("ask", False).sandbox == "read-only"


def _turn(mode, **launches):
    fields = dict(approval_mode=mode, computer=None, team_launch=None, composio_launch=None, browser=None, host_motion=None,
                  community_launch=None, workspace=None)
    ctx = SimpleNamespace(**{**fields, **launches})
    return codex_adapter._CodexTurn(ctx=ctx, sink=None, gate=None, exe=None, codex_thread=None)


def test_approve_for_me_keeps_attached_apps_on_the_app_gate():
    # Codex's own reviewer would approve these calls itself and the app gate would refuse them (not_approved).
    plain = _turn("approve_for_me")
    assert plain.mode == "approve_for_me"
    for launch in ("composio_launch", "team_launch", "browser", "host_motion", "community_launch"):
        turn = _turn("approve_for_me", **{launch: SimpleNamespace()})
        assert turn.mode == "ask" and turn.policy.reviewer == "user", launch


async def test_codex_waits_for_the_exact_routine_connected_app_server(crt, sessions, codex, monkeypatch):
    thread = await crt.create_thread(provider="codex")
    adapter = crt.adapters["codex"]
    run_turn = adapter.run_turn

    async def with_routine_grant(ctx, sink, gate):
        ctx.composio_launch = SimpleNamespace(command="composio-mcp", args=[], env={})
        ctx.composio_apps = {"gmail": "read"}
        ctx.composio_exact_tools = ["gmail_fetch_emails"]
        return await run_turn(ctx, sink, gate)

    monkeypatch.setattr(adapter, "run_turn", with_routine_grant)
    await crt.send_turn(thread.id, "Search authorized Gmail.")
    await finished(sessions, thread.id)

    started = codex.received("thread/start")[0]["params"]
    server = started["config"]["mcp_servers"]["suparagent_composio"]
    assert server["enabled_tools"] == ["gmail_fetch_emails"]
    assert server["required"] is True and server["startup_timeout_sec"] == 10
    assert server["default_tools_approval_mode"] == "prompt"
    assert "exactly these tools: gmail_fetch_emails" in started["developerInstructions"]
    assert "call the matching tool before concluding that the app is unavailable" in started["developerInstructions"]


async def test_codex_own_app_connectors_are_off_when_this_apps_connected_tools_are_mounted(crt, sessions, codex, monkeypatch):
    # Codex's built-in Gmail ignores the account choice and the share of mail, so a turn with our own tools runs without it.
    thread = await crt.create_thread(provider="codex")
    adapter = crt.adapters["codex"]
    run_turn = adapter.run_turn

    async def with_gmail(ctx, sink, gate):
        ctx.composio_launch = SimpleNamespace(command="composio-mcp", args=[], env={})
        ctx.composio_apps = {"gmail": "read"}
        return await run_turn(ctx, sink, gate)

    monkeypatch.setattr(adapter, "run_turn", with_gmail)
    await crt.send_turn(thread.id, "Check my mail.")
    await finished(sessions, thread.id)
    started = codex.received("thread/start")[0]["params"]
    assert started["config"]["features"]["apps"] is False
    assert "suparagent_composio" in started["config"]["mcp_servers"]


async def test_codex_web_search_is_off_in_a_ticket_turn(crt, sessions, codex, monkeypatch):
    # Its web search read any public GitHub page, around the owner's reference sources and the GitHub guard.
    thread = await crt.create_thread(provider="codex")
    adapter = crt.adapters["codex"]
    run_turn = adapter.run_turn

    async def as_ticket_turn(ctx, sink, gate):
        ctx.tickets_only = True
        return await run_turn(ctx, sink, gate)

    monkeypatch.setattr(adapter, "run_turn", as_ticket_turn)
    await crt.send_turn(thread.id, "Check the ticket.")
    await finished(sessions, thread.id)
    assert codex.received("thread/start")[0]["params"]["config"]["web_search"] == "disabled"


async def test_a_chat_turn_then_a_resumed_one(crt, sessions, owner, codex):
    thread = await codex_thread(crt, sessions, owner)
    assert thread.session_state == "new"
    await crt.send_turn(thread.id, "hi")
    await finished(sessions, thread.id)
    events = await events_of(sessions, thread.id)
    assert data_of(events, "assistant.message") == [{"text": "hello there"}]
    assert data_of(events, "turn.completed")[0]["result"] == "hello there"
    row = await reload(sessions, Thread, thread.id)
    assert row.session_state == "active"
    codex_id = row.provider_state["codex_thread_id"]
    started = codex.received("thread/start")[0]["params"]
    # Tools off: read-only, nothing asked.
    assert (started["approvalPolicy"], started["sandbox"]) == ("never", "read-only")
    assert started["cwd"] == str(codex.workspace.resolve()) or started["cwd"] == str(codex.workspace)
    turn = codex.received("turn/start")[0]["params"]
    assert turn["sandboxPolicy"] == {"type": "readOnly"}
    assert turn["input"] == [{"type": "text", "text": "hi"}]

    codex.plan({"type": "chat", "text": "again"})
    await crt.send_turn(thread.id, "more")
    await finished(sessions, thread.id, count=2)
    resumed = codex.received("thread/resume")
    assert [r["params"]["threadId"] for r in resumed] == [codex_id]
    turn = await reload(sessions, Turn, (await crt_turns(sessions, thread.id))[-1])
    assert turn.status == "succeeded" and turn.usage == {"input_tokens": 11, "output_tokens": 7, "cached_input_tokens": 3}


async def crt_turns(sessions, thread_id):
    async with sessions() as db:
        return [t.id for t in await store.list_turns(db, thread_id)]


async def test_a_command_waits_for_allow(crt, sessions, owner, codex, monkeypatch):
    monkeypatch.setattr(settings, "LOCAL_TOOLS_ENABLED", True)
    codex.plan({"type": "command", "command": "echo hi > out.txt"})
    thread = await codex_thread(crt, sessions, owner, mode="ask")
    await crt.send_turn(thread.id, "make a file")
    approval = await pending_approval(sessions, thread.id)
    assert approval.tool == "Bash"
    assert approval.input["command"] == "/bin/zsh -lc 'echo hi > out.txt'"
    assert approval.summary == "echo hi > out.txt"
    assert approval.kind == "command"
    started = codex.received("thread/start")[0]["params"]
    assert (started["approvalPolicy"], started["sandbox"]) == ("untrusted", "workspace-write")
    assert await crt.answer_approval(approval.id, "allow")
    await finished(sessions, thread.id)
    assert codex.answers()[0]["result"] == {"decision": "accept"}
    events = await events_of(sessions, thread.id)
    tool = data_of(events, "tool.started")[0]
    assert tool["name"] == "Bash" and tool["summary"] == "echo hi > out.txt"
    assert data_of(events, "tool.completed")[0]["ok"] is True
    assert (Path(thread.workspace_path) / "out.txt").read_text() == "hi\n"
    assert data_of(events, "turn.completed")[0]["result"] == "done"


async def test_a_denied_command_is_declined(crt, sessions, owner, codex, monkeypatch):
    monkeypatch.setattr(settings, "LOCAL_TOOLS_ENABLED", True)
    codex.plan({"type": "command"})
    thread = await codex_thread(crt, sessions, owner, mode="ask")
    await crt.send_turn(thread.id, "make a file")
    approval = await pending_approval(sessions, thread.id)
    assert await crt.answer_approval(approval.id, "deny")
    await finished(sessions, thread.id)
    assert codex.answers()[0]["result"] == {"decision": "decline"}
    events = await events_of(sessions, thread.id)
    assert data_of(events, "tool.completed")[0]["ok"] is False
    assert not (Path(thread.workspace_path) / "out.txt").exists()


async def test_accept_edits_lets_a_workspace_edit_through_without_a_card(crt, sessions, owner, codex, monkeypatch):
    monkeypatch.setattr(settings, "LOCAL_TOOLS_ENABLED", True)
    codex.plan({"type": "file"})  # a file in the folder the turn runs in
    thread = await codex_thread(crt, sessions, owner, mode="accept_edits")
    await crt.send_turn(thread.id, "write notes")
    await finished(sessions, thread.id)
    assert codex.answers()[0]["result"] == {"decision": "accept"}
    async with sessions() as db:
        assert await store.list_approvals(db, thread.id) == []


async def test_accept_edits_still_asks_about_an_edit_outside_the_workspace(crt, sessions, owner, codex, monkeypatch, tmp_path):
    monkeypatch.setattr(settings, "LOCAL_TOOLS_ENABLED", True)
    codex.plan({"type": "file", "path": str(tmp_path / "elsewhere.txt")})
    thread = await codex_thread(crt, sessions, owner, mode="accept_edits")
    await crt.send_turn(thread.id, "write notes")
    approval = await pending_approval(sessions, thread.id)
    assert approval.tool == "apply_patch" and approval.kind == "file_write"
    assert approval.input["changes"][0]["path"] == str(tmp_path / "elsewhere.txt")
    assert await crt.answer_approval(approval.id, "deny")
    await finished(sessions, thread.id)
    assert codex.answers()[0]["result"] == {"decision": "decline"}


async def test_plan_mode_is_read_only_and_declines_without_a_card(crt, sessions, owner, codex, monkeypatch):
    monkeypatch.setattr(settings, "LOCAL_TOOLS_ENABLED", True)
    codex.plan({"type": "command"})
    thread = await codex_thread(crt, sessions, owner, mode="plan")
    await crt.send_turn(thread.id, "go")
    await finished(sessions, thread.id)
    started = codex.received("thread/start")[0]["params"]
    # An agent now always has the gated team server attached, and Codex refuses MCP elicitation with
    # approvalPolicy "never" (codex_adapter, has_gated_mcp), so plan mode asks ("untrusted") but stays read-only.
    assert (started["approvalPolicy"], started["sandbox"]) == ("untrusted", "read-only")
    assert codex.answers()[0]["result"] == {"decision": "decline"}
    async with sessions() as db:
        assert await store.list_approvals(db, thread.id) == []


async def test_an_mcp_approval_goes_through_the_gate(crt, sessions, owner, codex, monkeypatch):
    monkeypatch.setattr(settings, "LOCAL_TOOLS_ENABLED", True)
    codex.plan({"type": "mcp"})
    thread = await codex_thread(crt, sessions, owner, mode="ask")
    await crt.send_turn(thread.id, "search")
    approval = await pending_approval(sessions, thread.id)
    assert approval.tool == "mcp:docs"
    assert await crt.answer_approval(approval.id, "deny")
    await finished(sessions, thread.id)
    assert codex.answers()[0]["result"] == {"action": "decline"}


async def test_an_unknown_request_is_refused(crt, sessions, owner, codex, monkeypatch):
    monkeypatch.setattr(settings, "LOCAL_TOOLS_ENABLED", True)
    codex.plan({"type": "unknown_request"})
    thread = await codex_thread(crt, sessions, owner, mode="ask")
    await crt.send_turn(thread.id, "go")
    await finished(sessions, thread.id)
    assert codex.answers()[0]["error"]["code"] == -32601


async def test_a_lost_codex_thread_breaks_the_session(crt, sessions, owner, codex):
    thread = await codex_thread(crt, sessions, owner)
    async with sessions() as db:
        await store.set_session_state(db, thread.id, "active")
        row = await db.get(Thread, thread.id)
        row.provider_state = {"codex_thread_id": "gone"}
        await db.commit()
    await crt.send_turn(thread.id, "hi")
    await finished(sessions, thread.id)
    failed = data_of(await events_of(sessions, thread.id), "turn.failed")[0]
    assert failed["error_code"] == "session_resume_failed"
    assert (await reload(sessions, Thread, thread.id)).session_state == "broken"
    assert codex.received("turn/start") == []
    # A reset clears the old Codex thread, and the next turn starts a new one.
    await crt.reset_session(thread.id)
    assert (await reload(sessions, Thread, thread.id)).provider_state is None


async def test_active_without_a_codex_thread_is_broken_not_fresh(crt, sessions, owner, codex):
    thread = await codex_thread(crt, sessions, owner)
    async with sessions() as db:
        await store.set_session_state(db, thread.id, "active")
    await crt.send_turn(thread.id, "hi")
    await finished(sessions, thread.id)
    assert data_of(await events_of(sessions, thread.id), "turn.failed")[0]["error_code"] == "session_resume_failed"
    assert codex.received("thread/start") == []


async def test_a_policy_codex_did_not_apply_fails_closed(crt, sessions, owner, codex):
    codex.plan({"type": "chat"}, policy_mismatch=True)
    thread = await codex_thread(crt, sessions, owner)
    await crt.send_turn(thread.id, "hi")
    await finished(sessions, thread.id)
    assert data_of(await events_of(sessions, thread.id), "turn.failed")[0]["error_code"] == "codex_policy_mismatch"
    assert codex.received("turn/start") == []


async def test_stop_interrupts_and_keeps_the_partial_text(crt, sessions, owner, codex):
    codex.plan({"type": "slow"})
    thread = await codex_thread(crt, sessions, owner)
    await crt.send_turn(thread.id, "long one")

    async def typing():
        return bool(codex.received("turn/start"))

    await wait_until(typing)
    import asyncio

    await asyncio.sleep(0.5)
    await crt.stop_turn(thread.id)
    await finished(sessions, thread.id)
    events = await events_of(sessions, thread.id)
    assert data_of(events, "turn.cancelled")[0]["error_code"] == "stopped"
    assert {"text": "partial words", "incomplete": True} in data_of(events, "assistant.message")
    assert codex.received("turn/interrupt")
    # The session survives a stop.
    row = await reload(sessions, Thread, thread.id)
    assert row.session_state == "active" and row.provider_state["codex_thread_id"]


async def test_a_failed_turn_reports_codex_error(crt, sessions, owner, codex):
    codex.plan({"type": "fail", "message": "usage limit reached"})
    thread = await codex_thread(crt, sessions, owner)
    await crt.send_turn(thread.id, "hi")
    await finished(sessions, thread.id)
    failed = data_of(await events_of(sessions, thread.id), "turn.failed")[0]
    # A limit the engine reports is classified for every engine (engine_errors.py).
    assert failed["error_code"] == "engine_limited"
    assert failed["error"].startswith("Codex has reached its usage limit (Codex says: \"usage limit reached\")")


async def test_a_crash_mid_turn_fails_with_the_cli_error(crt, sessions, owner, codex):
    codex.plan({"type": "crash"})
    thread = await codex_thread(crt, sessions, owner)
    await crt.send_turn(thread.id, "hi")
    await finished(sessions, thread.id)
    events = await events_of(sessions, thread.id)
    failed = data_of(events, "turn.failed")[0]
    assert failed["error_code"] == "cli_error" and "codex crashed" in failed["error"]
    assert {"text": "half", "incomplete": True} in data_of(events, "assistant.message")


async def test_probe_reports_signed_in_with_live_models(codex):
    probe = await CodexAdapter().probe()
    assert probe.ready and probe.installed and probe.signed_in is True
    assert probe.version == "codex-cli 0.162.1"
    assert [(m.id, m.default) for m in probe.models] == [("gpt-fake", True), ("gpt-fake-mini", False)]
    gpt_fake = probe.models[0]
    assert gpt_fake.default_reasoning_effort == "medium"
    assert gpt_fake.supported_reasoning_efforts == ("low", "medium", "high")
    assert gpt_fake.reasoning_effort_configurable is True


async def test_codex_turn_passes_reasoning_effort(crt, sessions, owner, codex):
    thread = await crt.create_thread(provider="codex", effort="high")
    await crt.send_turn(thread.id, "analyze this deeply")
    await finished(sessions, thread.id)
    turn = codex.received("turn/start")[0]["params"]
    assert turn.get("effort") == "high" 


async def test_probe_reports_signed_out(codex):
    codex.plan(login="out")
    probe = await CodexAdapter().probe()
    assert not probe.ready and probe.installed and probe.signed_in is False
    assert "engine settings" in probe.reason and "terminal" not in probe.reason
    assert "example.com" not in json.dumps(probe.__dict__, default=str)


async def test_probe_with_a_hanging_login_check_gives_up(codex):
    codex.plan(login="hang")
    adapter = CodexAdapter()
    adapter.login_timeout = 0.5
    import time

    started = time.monotonic()
    probe = await adapter.probe()
    assert time.monotonic() - started < 5
    assert not probe.ready and probe.signed_in is None


async def test_status_retries_once_when_version_check_times_out(codex):
    codex.plan(version_hang_attempts=1)
    adapter = CodexAdapter()
    adapter.version_timeout = 1.5

    status = await adapter.status()
    assert status.ready and status.installed
    assert status.version == "codex-cli 0.162.1"
    version_calls = [e for e in codex.log() if e.get("event") == "argv" and e.get("argv") == ["--version"]]
    assert len(version_calls) == 2


async def test_status_fails_after_retry_when_version_check_keeps_timing_out(codex):
    codex.plan(version_hang=True)
    adapter = CodexAdapter()
    adapter.version_timeout = 0.2

    status = await adapter.status()
    assert not status.ready and not status.installed
    assert status.error and "codex --version" in status.error
    version_calls = [e for e in codex.log() if e.get("event") == "argv" and e.get("argv") == ["--version"]]
    assert len(version_calls) == 2


async def test_probe_without_codex(monkeypatch):
    monkeypatch.setattr(codex_adapter, "resolve_codex_executable", lambda: None)
    probe = await CodexAdapter().probe()
    assert not probe.installed and not probe.ready and "not found" in probe.reason


def test_unwrap_windows_npm_codex_shim(monkeypatch, tmp_path):
    monkeypatch.setattr(codex_adapter, "_is_windows", lambda: True)
    monkeypatch.setattr(codex_adapter.platform, "machine", lambda: "AMD64")

    npm_dir = tmp_path / "npm"
    shim = npm_dir / "codex.cmd"
    codex_pkg = npm_dir / "node_modules" / "@openai" / "codex"
    (codex_pkg / "bin").mkdir(parents=True)
    (codex_pkg / "bin" / "codex.js").write_text("// entry", encoding="utf-8")
    native = npm_dir / "node_modules" / "@openai" / "codex-win32-x64" / "vendor" / "x86_64-pc-windows-msvc" / "bin" / "codex.exe"
    native.parent.mkdir(parents=True)
    native.write_text("exe", encoding="utf-8")
    pkg_json = npm_dir / "node_modules" / "@openai" / "codex-win32-x64" / "package.json"
    pkg_json.write_text('{"name":"@openai/codex-win32-x64"}', encoding="utf-8")
    shim.write_text('@echo off\r\n"%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n', encoding="utf-8")

    assert codex_adapter._unwrap_windows_codex(shim) == native

    native.unlink()
    assert codex_adapter._unwrap_windows_codex(shim) == shim


def test_with_local_no_proxy_preserves_existing_and_adds_loopback():
    from app.services import cli_probe

    assert cli_probe.with_local_no_proxy({"PATH": "/usr/bin"}) == {"PATH": "/usr/bin"}
    proxied = cli_probe.with_local_no_proxy({"HTTP_PROXY": "http://127.0.0.1:8888", "NO_PROXY": "corp.local"})
    assert proxied["NO_PROXY"] == "corp.local,127.0.0.1,localhost,::1"


async def test_team_mcp_create_uses_one_use_gate_with_host_tools_off(crt, sessions, owner, codex, monkeypatch):
    from app.team import service
    from app.db.models import Approval, TeamSetupRequest
    from sqlalchemy import select
    monkeypatch.setattr(settings, 'TEAM_ENABLED', True)
    monkeypatch.setattr(settings, 'TEAM_LEAD_AUTO', True)
    async with sessions() as db:
        lead = await agent_store.create_agent(db, owner_id=owner, name='Coordinator', provider='codex')
        await service.set_lead(db, owner, lead.id)
    codex.plan({'type': 'team', 'tool': 'create_agent', 'arguments': {'name': 'File reader', 'instructions': 'Summarize local files in concise bullets.', 'first_task': 'Summarize the README.'}})
    thread = await crt.create_thread(provider='codex', agent_id=lead.id)
    await crt.send_turn(thread.id, 'Create a file reader agent')
    await finished(sessions, thread.id)
    started = codex.received('thread/start')[0]['params']
    assert started['config']['mcp_servers']['team']['default_tools_approval_mode'] == 'prompt'
    assert started['sandbox'] == 'read-only'  # team access never enables host writes
    assert started['approvalPolicy'] == 'untrusted'  # the CLI must be able to ask about MCP calls
    async with sessions() as db:
        # The tool only prepares a card for review; the specialist exists after the person approves it.
        worker = await db.scalar(select(Agent).where(Agent.owner_id == owner, Agent.name == 'File reader'))
        assert worker is None
        request = await db.scalar(select(TeamSetupRequest).where(TeamSetupRequest.owner_id == owner))
        assert request is not None and request.state == 'pending'
    events = await events_of(sessions, thread.id)
    assert data_of(events, 'team.setup.proposed')


@pytest.mark.parametrize('mode,origin', [('plan', 'person'), ('ask', 'outside'), ('ask', 'routine')])
async def test_codex_team_mutations_preserve_policy_floor(crt, sessions, owner, codex, monkeypatch, mode, origin):
    from app.team import service
    from sqlalchemy import select
    monkeypatch.setattr(settings, 'TEAM_ENABLED', True)
    async with sessions() as db:
        lead = await agent_store.create_agent(db, owner_id=owner, name='Coordinator', provider='codex', approval_mode=mode)
        await service.set_lead(db, owner, lead.id)
    codex.plan({'type': 'team', 'tool': 'create_agent', 'arguments': {'name': 'Forbidden worker', 'instructions': 'Read files.'}})
    thread = await crt.create_thread(provider='codex', agent_id=lead.id)
    await crt.send_turn(thread.id, 'create an agent', team_origin=origin)
    await finished(sessions, thread.id)
    assert codex.answers()[0]['result']['action'] == 'decline'
    async with sessions() as db:
        assert not await db.scalar(select(Agent).where(Agent.owner_id == owner, Agent.name == 'Forbidden worker'))


def test_codex_usage_carries_the_last_calls_context_size_not_the_thread_sum():
    import asyncio

    from app.services.codex_adapter import _CodexTurn

    turn = _CodexTurn.__new__(_CodexTurn)
    turn.thread_id = "t1"
    turn.usage = None
    asyncio.run(turn._notification({"method": "thread/tokenUsage/updated", "params": {"threadId": "t1", "tokenUsage": {
        "total": {"inputTokens": 900_000, "outputTokens": 4_000, "cachedInputTokens": 700_000},
        "last": {"totalTokens": 31_000},
    }}}))
    assert turn.usage["context_tokens"] == 31_000
    assert turn.usage["input_tokens"] == 900_000


async def test_codex_asks_on_a_card_for_the_memory_servers_draft_tool_only(crt, sessions, codex, monkeypatch):
    thread = await crt.create_thread(provider="codex")
    adapter = crt.adapters["codex"]
    run_turn = adapter.run_turn

    async def with_memory(ctx, sink, gate):
        ctx.memory_launch = SimpleNamespace(command="memory-mcp", args=[], env={})
        return await run_turn(ctx, sink, gate)

    monkeypatch.setattr(adapter, "run_turn", with_memory)
    await crt.send_turn(thread.id, "Hello.")
    await finished(sessions, thread.id)

    server = codex.received("thread/start")[0]["params"]["config"]["mcp_servers"]["memory"]
    assert server["default_tools_approval_mode"] == "approve"
    assert server["tools"] == {"support_ticket_draft_reply": {"approval_mode": "prompt"}}


async def test_tool_output_does_not_count_against_the_answer_limit(crt, sessions, owner, codex, monkeypatch):
    monkeypatch.setattr(settings, "LOCAL_MAX_OUTPUT_BYTES", 1024)
    codex.plan({"type": "tool_output", "bytes": 100_000}, {"type": "chat", "text": "y" * 2000})
    thread = await codex_thread(crt, sessions, owner)
    await crt.send_turn(thread.id, "read")
    await finished(sessions, thread.id)
    await crt.send_turn(thread.id, "talk")
    await finished(sessions, thread.id, 2)
    events = await events_of(sessions, thread.id)
    assert data_of(events, "turn.completed")[0]["result"].strip() == "read it"
    assert data_of(events, "turn.failed")[0]["error"] == "Codex produced more output than allowed"


async def test_a_stream_past_its_own_limit_says_it_was_tool_output(crt, sessions, owner, codex, monkeypatch):
    monkeypatch.setattr(codex_adapter, "TURN_STREAM_LIMIT_BYTES", 50_000)
    codex.plan({"type": "tool_output", "bytes": 100_000})
    thread = await codex_thread(crt, sessions, owner)
    await crt.send_turn(thread.id, "read")
    await finished(sessions, thread.id)
    failed = data_of(await events_of(sessions, thread.id), "turn.failed")[0]
    assert failed["error_code"] == "output_too_large" and "tool output" in failed["error"]

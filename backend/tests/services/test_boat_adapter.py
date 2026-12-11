"""The hosted Boat executor, driven by a fake Boat client (no network, no real credentials).

The real `SdkBoatBoxes` is not covered here; see the adapter's module notes."""

import asyncio
import json
import subprocess
import sys

import pytest

from app.core.config import settings
from app.services import engine_registry
from app.services.boat_adapter import (
    BoatClaudeAdapter,
    Process,
    ProcessState,
    RunResult,
    SandboxUnavailable,
    build_command,
    data_tool_names,
    mcp_config,
)
from app.services.boat_data_bootstrap import paths_for
from app.services.provider_adapter import TurnContext


def line(**event) -> str:
    return json.dumps(event) + "\n"


INIT = line(type="system", subtype="init", model="claude-test")
ANSWER = line(type="assistant", message={"id": "m1", "content": [{"type": "text", "text": "Hello from the box"}]})
TOOL = line(type="assistant", message={"id": "m0", "content": [
    {"type": "tool_use", "id": "t1", "name": "Bash", "input": {"command": "ls"}}]})
TOOL_RESULT = line(type="user", message={"content": [{"type": "tool_result", "tool_use_id": "t1", "content": "a.txt"}]})
RESULT = line(type="result", subtype="success", is_error=False, result="Hello from the box")


class FakeBoxes:
    """Per-account boxes; a started process replays `script` one line group per poll."""

    def __init__(self, signed_in=("u_a", "u_b"), script=None, exit_code=0, stderr="", unavailable=False):
        self.signed_in = set(signed_in)
        self.script = list(script if script is not None else [INIT, ANSWER, RESULT])
        self.exit_code, self.stderr, self.unavailable = exit_code, stderr, unavailable
        self.boxes: dict[str, str] = {}
        self.ensure_calls: list[str] = []
        self.files: dict[tuple[str, str], str] = {}
        self.commands: list[tuple[str, str]] = []
        self.killed: list[int] = []
        self.polls = 0
        self.log = ""

    async def credential_ready(self, user_id):
        return user_id in self.signed_in

    async def ensure_box(self, user_id):
        self.ensure_calls.append(user_id)
        if self.unavailable:
            raise SandboxUnavailable("boat is down")
        return self.boxes.setdefault(user_id, f"bx_{len(self.boxes) + 1:08d}")

    async def write_file(self, box_id, path, content):
        self.files[(box_id, path)] = content

    async def start(self, box_id, command, timeout_seconds):
        self.commands.append((box_id, command))
        return Process(process_id=7, log_path="/log")

    async def state(self, box_id, process):
        self.polls += 1
        if self.script:
            self.log += self.script.pop(0)
        return ProcessState(running=bool(self.script), exit_code=None if self.script else self.exit_code,
                            stderr=self.stderr)

    async def read_log(self, box_id, process):
        return self.log

    async def kill(self, box_id, process):
        self.killed.append(process.process_id)


class Sink:
    def __init__(self):
        self.events, self.deltas, self.lost = [], [], False

    async def emit(self, type, data):
        self.events.append((type, data))
        return True

    def delta(self, text):
        self.deltas.append(text)


def context(**overrides) -> TurnContext:
    async def history():
        return []

    base = dict(thread_id=1, turn_id=11, prompt="say hello", workspace=None, model=None, provider_session_id="s-1",
                provider_state=None, resume=False, history=history)
    return TurnContext(**{**base, **overrides})


def adapter(boxes, user="u_a", **kwargs):
    return BoatClaudeAdapter(boxes, user=lambda: user, poll_seconds=0, **kwargs)


@pytest.mark.asyncio
async def test_a_turn_runs_in_the_accounts_box_and_streams_events():
    boxes = FakeBoxes(script=[INIT, TOOL, TOOL_RESULT, ANSWER, RESULT])
    sink = Sink()
    outcome = await adapter(boxes).run_turn(context(), sink, gate=None)
    assert outcome.status == "succeeded" and outcome.result == "Hello from the box"
    types = [t for t, _ in sink.events]
    assert types == ["tool.started", "tool.completed", "assistant.message"]
    assert sink.events[0][1]["name"] == "Bash" and sink.events[1][1]["output"] == "a.txt"
    box, command = boxes.commands[0]
    assert box == "bx_00000001"
    assert command.startswith("mkdir -p suparagent-work && cd suparagent-work && claude -p ")
    assert boxes.files[(box, ".suparagent/prompt-11.txt")] == "say hello"  # the prompt never goes on the command line
    assert "say hello" not in command


@pytest.mark.asyncio
async def test_the_sandbox_is_ensured_once_per_turn_and_two_accounts_get_different_boxes():
    boxes = FakeBoxes()
    await adapter(boxes, "u_a").run_turn(context(), Sink(), None)
    boxes.script = [INIT, ANSWER, RESULT]
    boxes.log = ""
    await adapter(boxes, "u_b").run_turn(context(), Sink(), None)
    assert boxes.ensure_calls == ["u_a", "u_b"]
    assert boxes.boxes["u_a"] != boxes.boxes["u_b"]
    assert [b for b, _ in boxes.commands] == [boxes.boxes["u_a"], boxes.boxes["u_b"]]


@pytest.mark.asyncio
async def test_a_missing_sign_in_is_a_clear_error_and_starts_nothing():
    boxes = FakeBoxes(signed_in=())
    outcome = await adapter(boxes).run_turn(context(), Sink(), None)
    assert outcome.status == "failed" and outcome.error_code == "engine_signed_out"
    assert "Connect your Claude account" in outcome.error
    assert boxes.ensure_calls == [] and boxes.commands == []
    probe = await adapter(boxes).probe()
    assert not probe.ready and probe.signed_in is False and probe.reason == outcome.error


@pytest.mark.asyncio
async def test_an_unreachable_sandbox_fails_the_turn_without_a_crash():
    outcome = await adapter(FakeBoxes(unavailable=True)).run_turn(context(), Sink(), None)
    assert outcome.error_code == "sandbox_unavailable"


@pytest.mark.asyncio
async def test_resume_and_approval_modes_reach_the_command():
    boxes = FakeBoxes()
    await adapter(boxes).run_turn(context(resume=True, approval_mode="plan", model="m-1"), Sink(), None)
    command = boxes.commands[0][1]
    assert "--resume s-1" in command and "--permission-mode plan" in command and "--model m-1" in command
    assert "--permission-mode dontAsk" in build_command(
        session_id="s", resume=False, prompt_path="p", model=None, approval_mode=None, instructions=None)
    assert "--permission-mode acceptEdits" in build_command(
        session_id="s", resume=False, prompt_path="p", model=None, approval_mode="accept_edits", instructions=None)


@pytest.mark.asyncio
async def test_a_failed_resume_marks_the_session_broken():
    boxes = FakeBoxes(script=[line(type="result", subtype="error", is_error=True, result="No conversation found")],
                      exit_code=1)
    outcome = await adapter(boxes).run_turn(context(resume=True), Sink(), None)
    assert outcome.error_code == "session_resume_failed" and outcome.session_state == "broken"


@pytest.mark.asyncio
async def test_a_stopped_run_kills_the_remote_process():
    boxes = FakeBoxes(script=[INIT, ANSWER, ANSWER, RESULT])
    ctx = context()
    sink = Sink()
    sink.lost = True
    outcome = await adapter(boxes).run_turn(ctx, sink, None)
    assert outcome.error_code == "lost" and boxes.killed == [7]


@pytest.mark.asyncio
async def test_a_turn_that_never_ends_times_out_and_is_killed():
    class Endless(FakeBoxes):
        async def state(self, box_id, process):
            return ProcessState(running=True, exit_code=None)

    boxes = Endless()
    outcome = await adapter(boxes, timeout_seconds=0).run_turn(context(), Sink(), None)
    assert outcome.error_code == "timeout" and boxes.killed == [7]


def test_hosted_mode_offers_only_the_sandbox_engine(monkeypatch):
    monkeypatch.setattr(settings, "HOST_EXECUTION_DISABLED", True)
    adapters = engine_registry.default_adapters()
    assert isinstance(adapters["claude"], BoatClaudeAdapter)
    others = [a for key, a in adapters.items() if key != "claude"]
    assert others and all(isinstance(a, engine_registry.UnavailableAdapter) for a in others)
    assert all(a.reason == engine_registry.HOSTED_REASON for a in others)
    monkeypatch.setattr(settings, "HOST_EXECUTION_DISABLED", False)
    assert not isinstance(engine_registry.default_adapters()["claude"], BoatClaudeAdapter)


def test_nothing_in_the_hosted_path_spawns_a_host_process(monkeypatch):
    monkeypatch.setattr(settings, "HOST_EXECUTION_DISABLED", True)

    def forbidden(*args, **kwargs):
        raise AssertionError("a host process was started")

    monkeypatch.setattr(subprocess, "Popen", forbidden)
    monkeypatch.setattr(asyncio, "create_subprocess_exec", forbidden)
    monkeypatch.setattr(asyncio, "create_subprocess_shell", forbidden)

    async def go():
        boxes = FakeBoxes()
        adapters = engine_registry.default_adapters()
        assert adapters  # building the hosted engines starts nothing
        return await adapter(boxes).run_turn(context(), Sink(), None)

    assert asyncio.run(go()).status == "succeeded"
    assert sys.modules["subprocess"].Popen is forbidden  # the guard was in place for the whole run


# --- the Data workspace in the sandbox ------------------------------------------------------

HELPER = paths_for("/home/user", "/usr/bin/python3")


def data_context(**overrides) -> TurnContext:
    ctx = context(**overrides)
    ctx.data_agent_id = 5  # the runtime names the agent whose Data workspace the turn mounts
    ctx.data_prompt_note = "DATA-NOTE: use the data tools"
    return ctx


def ensure_ok(calls):
    async def ensure(boxes, box):
        calls.append(box)
        return HELPER

    return ensure


def _base_args(**extra):
    return dict(session_id="s", resume=False, prompt_path=".suparagent/p.txt", model=None, approval_mode="ask",
                instructions=None, **extra)


def test_the_command_is_unchanged_without_the_data_helper():
    command = build_command(**_base_args())
    assert "--mcp-config" not in command and "--allowedTools" not in command
    assert "--strict-mcp-config" in command and "--tools Read,Write,Edit,Glob,Grep,Bash" in command


def test_the_data_helper_adds_one_mcp_config_and_allows_only_its_tools_but_stays_strict():
    command = build_command(**_base_args(mcp_config_path="/home/user/.suparagent/mcp-11.json",
                                         data_tools=data_tool_names("ask")))
    assert "--mcp-config /home/user/.suparagent/mcp-11.json" in command
    assert "--allowedTools mcp__data__data_load,mcp__data__data_describe,mcp__data__data_sql," in command
    assert command.count("--strict-mcp-config") == 1  # nothing else can mount
    assert command.index("--mcp-config") < command.index("--strict-mcp-config")
    assert "--tools Read,Write,Edit,Glob,Grep,Bash" in command  # built-in tools are unchanged


def test_plan_mode_keeps_only_the_data_tools_that_do_not_load_or_export():
    assert data_tool_names("plan") == ["mcp__data__data_describe", "mcp__data__data_sql", "mcp__data__data_show"]
    assert "mcp__data__data_load" in data_tool_names("ask") and "mcp__data__data_export" in data_tool_names(None)


def test_the_mcp_config_declares_exactly_one_server_for_one_agent():
    config = json.loads(mcp_config(HELPER.mcp_server(5)))
    assert list(config["mcpServers"]) == ["data"]
    server = config["mcpServers"]["data"]
    assert server["command"] == "/usr/bin/python3" and server["args"] == [HELPER.bundle, "mcp"]
    assert server["env"]["SUPARAGENT_DATA_AGENT_ID"] == "5" and server["env"]["SUPARAGENT_DATA_MAILBOX"] == HELPER.mailbox


@pytest.mark.asyncio
async def test_a_turn_with_the_helper_mounts_the_data_server_and_the_prompt_note():
    boxes, calls, sink = FakeBoxes(), [], Sink()
    outcome = await adapter(boxes, data_helper=True, ensure_helper=ensure_ok(calls)).run_turn(data_context(), sink, None)
    assert outcome.status == "succeeded" and calls == ["bx_00000001"]
    box, command = boxes.commands[0]
    config = json.loads(boxes.files[(box, ".suparagent/mcp-11.json")])
    assert config["mcpServers"]["data"]["env"]["SUPARAGENT_DATA_AGENT_ID"] == "5"
    assert "--mcp-config /home/user/.suparagent/mcp-11.json" in command
    assert "mcp__data__data_sql" in command and "DATA-NOTE" in command
    assert "engine.notice" not in [t for t, _ in sink.events]


@pytest.mark.asyncio
async def test_the_agents_own_instructions_and_the_data_note_both_reach_the_system_prompt():
    boxes = FakeBoxes()
    ctx = data_context(instructions="Be brief.")
    await adapter(boxes, data_helper=True, ensure_helper=ensure_ok([])).run_turn(ctx, Sink(), None)
    command = boxes.commands[0][1]
    assert "Be brief." in command and "DATA-NOTE" in command


@pytest.mark.asyncio
async def test_a_helper_that_cannot_install_costs_the_person_nothing_but_a_notice():
    async def broken(boxes, box):
        raise SandboxUnavailable("Python is not installed in your sandbox")

    boxes, sink = FakeBoxes(), Sink()
    outcome = await adapter(boxes, data_helper=True, ensure_helper=broken).run_turn(data_context(), sink, None)
    assert outcome.status == "succeeded" and outcome.result == "Hello from the box"
    command = boxes.commands[0][1]
    assert "--mcp-config" not in command and "DATA-NOTE" not in command and "--allowedTools" not in command
    notices = [d for t, d in sink.events if t == "engine.notice"]
    assert len(notices) == 1 and notices[0]["code"] == "data_helper_unavailable"
    assert "Python is not installed" in notices[0]["text"]


@pytest.mark.asyncio
async def test_an_unexpected_helper_error_also_degrades_instead_of_failing_the_turn():
    async def crashes(boxes, box):
        raise ImportError("no module named app.sandbox_data")

    boxes, sink = FakeBoxes(), Sink()
    outcome = await adapter(boxes, data_helper=True, ensure_helper=crashes).run_turn(data_context(), sink, None)
    assert outcome.status == "succeeded" and "--mcp-config" not in boxes.commands[0][1]
    assert [t for t, _ in sink.events].count("engine.notice") == 1


@pytest.mark.asyncio
async def test_the_helper_is_not_touched_when_it_is_off_or_the_turn_names_no_agent():
    calls = []
    boxes = FakeBoxes()
    await adapter(boxes, data_helper=False, ensure_helper=ensure_ok(calls)).run_turn(data_context(), Sink(), None)
    boxes2 = FakeBoxes()
    await adapter(boxes2, data_helper=True, ensure_helper=ensure_ok(calls)).run_turn(context(), Sink(), None)
    assert calls == []
    assert all("--mcp-config" not in c for _, c in boxes.commands + boxes2.commands)


@pytest.mark.asyncio
async def test_the_setting_turns_the_helper_on_when_the_adapter_is_not_pinned(monkeypatch):
    calls = []
    boxes = FakeBoxes()
    monkeypatch.setattr(settings, "HOSTED_DATA_VIA_BOAT", True, raising=False)
    await adapter(boxes, ensure_helper=ensure_ok(calls)).run_turn(data_context(), Sink(), None)
    assert calls == ["bx_00000001"]
    boxes2, calls2 = FakeBoxes(), []
    monkeypatch.setattr(settings, "HOSTED_DATA_VIA_BOAT", False, raising=False)
    await adapter(boxes2, ensure_helper=ensure_ok(calls2)).run_turn(data_context(), Sink(), None)
    assert calls2 == []


@pytest.mark.asyncio
async def test_the_sdk_boxes_read_a_missing_file_as_none_and_run_a_command_to_the_end(monkeypatch):
    from boat_sdk.exceptions import ApiException

    from app.services import box_operations
    from app.services.boat_adapter import SdkBoatBoxes

    class Result:
        def __init__(self, data):
            self.data = data
            self.content = data.get("content")

        def to_json(self):
            return json.dumps(self.data)

    class Service:
        def read_file(self, box_id, path):
            if path == "missing":
                raise ApiException(status=404, reason="Not Found")
            if path == "boom":
                raise ApiException(status=500, reason="Server Error")
            return Result({"content": "text"})

        def run_command(self, box_id, command, timeout_seconds=30, detached=False):
            assert detached is False and timeout_seconds == 600  # capped like detached commands
            return Result({"stdout": "out", "stderr": "err", "exitCode": 3})

    monkeypatch.setattr(box_operations, "ascii_box_service", Service())
    boxes = SdkBoatBoxes()
    assert await boxes.read_file("bx", "missing") is None
    assert await boxes.read_file("bx", "there") == "text"
    with pytest.raises(SandboxUnavailable):
        await boxes.read_file("bx", "boom")
    assert await boxes.run("bx", "ls", 9999) == RunResult(3, "outerr")


@pytest.mark.asyncio
async def test_a_missing_file_on_a_real_box_reads_as_none(monkeypatch):
    """A real Boat box answers a missing file with HTTP 400 and an ENOENT message (observed), not 404."""
    from boat_sdk.exceptions import ApiException

    from app.services import boat_adapter, box_operations

    def missing(box_id, path):
        exc = ApiException(status=400, reason="Bad Request")
        exc.body = '{"ok":false,"message":"ENOENT: no such file or directory, stat \'/home/user/x\'"}'
        raise exc

    def broken(box_id, path):
        exc = ApiException(status=400, reason="Bad Request")
        exc.body = '{"ok":false,"message":"path escapes the sandbox"}'
        raise exc

    boxes = boat_adapter.SdkBoatBoxes()
    monkeypatch.setattr(box_operations.ascii_box_service, "read_file", missing)
    assert await boxes.read_file("bx_1", "suparagent-work/x") is None
    monkeypatch.setattr(box_operations.ascii_box_service, "read_file", broken)
    with pytest.raises(boat_adapter.SandboxUnavailable):
        await boxes.read_file("bx_1", "suparagent-work/x")

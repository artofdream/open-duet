"""Installing the Data helper in a Boat sandbox, driven by a fake sandbox (no network, no real Boat)."""

import asyncio
import base64
import json
import re
from types import SimpleNamespace

import pytest

from app.services import boat_data_bootstrap as bootstrap
from app.services import data_remote_protocol as proto
from app.services.boat_adapter import Process, RunResult, SandboxUnavailable

BASE = "/home/user"
RAW = b"PK-fake-zipapp-bytes-" * 40


def make_bundle(version="v1", raw=RAW, size=None):
    return SimpleNamespace(version=version, b64=base64.b64encode(raw).decode(), size=len(raw) if size is None else size)


class FakeSandbox:
    """Just enough of a Linux box: a file map with mtimes, a clock, and the handful of commands the bootstrap runs."""

    def __init__(self, python=True, pip=True, starts_daemon=True):
        self.clock = 1_000_000.0
        self.files: dict[str, tuple[str, float]] = {}
        self.python, self.pip, self.starts_daemon = python, pip, starts_daemon
        self.commands: list[str] = []
        self.start_calls: list[str] = []
        self.pip_installs: list[str] = []
        self.venvs: list[str] = []
        self.killed: list[str] = []
        self.next_pid = 100
        self.daemon_version = "v1"  # what the next daemon this box starts reports

    def _abs(self, path):
        return path if path.startswith("/") else f"{BASE}/{path}"

    def put(self, path, text):
        self.files[self._abs(path)] = (text, self.clock)

    async def write_file(self, box_id, path, content):
        self.put(path, content)

    async def read_file(self, box_id, path):
        entry = self.files.get(self._abs(path))
        return None if entry is None else entry[0]

    async def run(self, box_id, command, timeout_seconds):
        self.commands.append(command)
        if command == "pwd -P":
            return RunResult(0, BASE + "\n")
        if command.startswith("now=$(date"):
            path = re.search(r"stat -c %Y (\S+)", command).group(1).strip("'")
            entry = self.files.get(path)
            return RunResult(0, f"{int(self.clock)} {int(entry[1]) if entry else 'none'}\n")
        if command.startswith("command -v python3"):
            return RunResult(0, "/usr/bin/python3\n") if self.python else RunResult(1, "")
        if "-m pip --version" in command:
            return RunResult(0 if self.pip else 1, "pip 24\n" if self.pip else "No module named pip")
        if "-m venv" in command:
            self.venvs.append(command)
            return RunResult(0, "")
        if "-m pip install" in command:
            # A real Boat box (Ubuntu 24.04, PEP 668) refuses `pip install --user` outside a venv.
            if "--user" in command or "/.suparagent-venv/bin/python" not in command:
                return RunResult(1, "error: externally-managed-environment")
            self.pip_installs.append(command)
            return RunResult(0, "")
        if command.startswith("mkdir -p"):
            return RunResult(0, "")
        if "base64 -d" in command:
            parts = re.findall(r"(/\S*bundle\.b64\.part\d+)", command.split("|")[0])
            text = "".join(self.files[p][0] for p in parts)
            dest = re.search(r"mv \S+ (\S+) &&", command).group(1)
            self.files[dest] = (base64.b64decode(text).decode("latin-1"), self.clock)
            for p in parts:
                del self.files[p]
            return RunResult(0, "")
        if command.startswith("wc -c <"):
            return RunResult(0, f"{len(self.files[command.split('<')[1].strip()][0].encode('latin-1'))}\n")
        if "/proc/" in command and "kill" in command:
            self.killed.append(command)
            return RunResult(0, "")
        raise AssertionError(f"unexpected command: {command}")

    async def start(self, box_id, command, timeout_seconds):
        self.start_calls.append(command)
        assert "data-helper.pyz" in command and command.rstrip().endswith("2>&1")
        if self.starts_daemon:
            self.next_pid += 1
            self.put(proto.DAEMON_FILE, json.dumps({"pid": self.next_pid, "version": self.daemon_version, "started_at": self.clock}))
        return Process(process_id=self.next_pid, log_path="/log")

    async def kill(self, box_id, process):
        self.killed.append(f"process {process.process_id}")


@pytest.fixture(autouse=True)
def _fresh():
    bootstrap.forget()
    yield
    bootstrap.forget()


async def ensure(box, **kwargs):
    kwargs.setdefault("bundle", make_bundle())
    kwargs.setdefault("requirements", ["duckdb>=1.1"])
    kwargs.setdefault("sleep", lambda s: asyncio.sleep(0))
    return await bootstrap.ensure_data_helper(box, "bx_1", **kwargs)


@pytest.mark.asyncio
async def test_a_fresh_box_gets_python_packages_the_bundle_and_one_daemon():
    box = FakeSandbox()
    paths = await ensure(box)
    assert paths.base == BASE and paths.mailbox == f"{BASE}/{proto.MAILBOX}" and paths.python == f"{BASE}/{proto.VENV_DIR}/bin/python"
    assert paths.bundle == f"{BASE}/{proto.BUNDLE_FILE}" and paths.agents_dir == f"{BASE}/{proto.AGENTS_DIR}"
    assert len(box.pip_installs) == 1 and "--user" not in box.pip_installs[0] and len(box.venvs) == 1 and "duckdb>=1.1" in box.pip_installs[0]
    # The bundle arrived byte for byte and the staging parts were removed.
    assert box.files[paths.bundle][0].encode("latin-1") == RAW
    assert not [p for p in box.files if "bundle.b64.part" in p]
    assert len(box.start_calls) == 1
    start = box.start_calls[0]
    assert start.endswith(f"daemon >> '{BASE}/{proto.DAEMON_LOG_FILE}' 2>&1") or "daemon >>" in start
    assert f"{proto.ENV_MAILBOX}=" in start and f"{proto.ENV_AGENTS_DIR}=" in start and "exec env" in start


@pytest.mark.asyncio
async def test_a_healthy_daemon_is_left_alone_and_costs_no_install():
    box = FakeSandbox()
    await ensure(box)
    box.commands.clear()
    box.clock += 3
    await ensure(box)
    await ensure(box)
    assert len(box.start_calls) == 1 and len(box.pip_installs) == 1
    assert not any("pip" in c or "base64" in c for c in box.commands)


@pytest.mark.asyncio
async def test_a_stale_heartbeat_restarts_the_daemon():
    box = FakeSandbox()
    await ensure(box)
    box.clock += proto.DAEMON_STALE_SECONDS + 5  # the detached command's lifetime ran out
    await ensure(box)
    assert len(box.start_calls) == 2


@pytest.mark.asyncio
async def test_an_old_helper_version_is_replaced_and_the_old_daemon_stopped():
    box = FakeSandbox()
    await ensure(box)
    old_pid = json.loads(box.files[f"{BASE}/{proto.DAEMON_FILE}"][0])["pid"]
    box.daemon_version = "v2"
    await ensure(box, bundle=make_bundle("v2"))
    assert any(f"kill {old_pid}" in c for c in box.killed) and len(box.start_calls) == 2
    box.clock += 2
    await ensure(box, bundle=make_bundle("v2"))  # now current: left alone
    assert len(box.start_calls) == 2


@pytest.mark.asyncio
async def test_missing_python_is_a_clear_error_and_starts_nothing():
    box = FakeSandbox(python=False)
    with pytest.raises(SandboxUnavailable, match="Python is not installed"):
        await ensure(box)
    assert box.start_calls == [] and box.pip_installs == []


@pytest.mark.asyncio
async def test_missing_pip_is_a_clear_error():
    box = FakeSandbox(pip=False)
    with pytest.raises(SandboxUnavailable, match="pip is not installed"):
        await ensure(box)
    assert box.start_calls == []


@pytest.mark.asyncio
async def test_concurrent_callers_start_one_daemon():
    box = FakeSandbox()
    results = await asyncio.gather(*(ensure(box) for _ in range(6)))
    assert len(box.start_calls) == 1 and len(box.pip_installs) == 1
    assert all(r == results[0] for r in results)


@pytest.mark.asyncio
async def test_a_daemon_that_never_beats_fails_with_its_log_tail():
    box = FakeSandbox(starts_daemon=False)
    box.put(proto.DAEMON_LOG_FILE, "ModuleNotFoundError: No module named 'duckdb'\n")
    with pytest.raises(SandboxUnavailable, match="did not start.*duckdb"):
        await ensure(box, wait_seconds=0)
    assert any(k.startswith("process") for k in box.killed)


@pytest.mark.asyncio
async def test_a_big_bundle_is_written_in_chunks_and_still_arrives_intact(monkeypatch):
    monkeypatch.setattr(bootstrap, "CHUNK_CHARS", 64)
    box = FakeSandbox()
    writes = []
    original = box.write_file

    async def spy(box_id, path, content):
        writes.append(path)
        await original(box_id, path, content)

    box.write_file = spy
    paths = await ensure(box)
    assert len([w for w in writes if "bundle.b64.part" in w]) > 3
    assert box.files[paths.bundle][0].encode("latin-1") == RAW


@pytest.mark.asyncio
async def test_a_bundle_that_arrives_the_wrong_size_is_refused():
    box = FakeSandbox()
    with pytest.raises(SandboxUnavailable, match="damaged"):
        await ensure(box, bundle=make_bundle(size=len(RAW) + 1))
    assert box.start_calls == []


def test_the_mcp_entry_addresses_one_agent_through_the_mailbox():
    paths = bootstrap.paths_for(BASE)
    server = paths.mcp_server(7)
    assert server["command"] == paths.python and server["args"] == [paths.bundle, "mcp"]
    assert server["env"] == {proto.ENV_MAILBOX: paths.mailbox, proto.ENV_AGENTS_DIR: paths.agents_dir,
                             proto.ENV_AGENT_ID: "7"}

"""The host motion graphics route: install and render gating, path confinement, the stdio server and the policy.

No real renderer runs here: subprocess calls go through a fake runner."""
import json
import os
import subprocess
from pathlib import Path

import pytest

from app.computers import grants, host_motion, host_motion_server, policy
from app.core import config, host_exec


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.setattr(config.settings, "HOST_EXECUTION_DISABLED", False)
    home, workspace, bin_dir = tmp_path / "home", tmp_path / "ws", tmp_path / "bin"
    workspace.mkdir(), bin_dir.mkdir()
    source = tmp_path / "playbook-src"
    (source / "bin").mkdir(parents=True)
    (source / "SKILL.md").write_text("# playbook")
    (source / "bin" / "render-project.mjs").write_text("//")
    (source / "bin" / "render-project.test.mjs").write_text("//")
    chrome = tmp_path / "chrome"
    chrome.write_text("")
    for tool in ("node", "npm", "ffmpeg"):
        (bin_dir / tool).write_text("#!/bin/sh\necho v24.1.0\n")
        (bin_dir / tool).chmod(0o755)
    monkeypatch.setenv("PATH", f"{bin_dir}{os.pathsep}/usr/bin:/bin")
    monkeypatch.setenv(host_motion.HOME_ENV, str(home))
    monkeypatch.setenv(host_motion.PLAYBOOK_ENV, str(source))
    monkeypatch.setenv(host_motion.CHROME_ENV, str(chrome))
    return type("Env", (), {"home": home, "workspace": workspace, "chrome": chrome})


class Runner:
    """Records calls; `npm install` creates the hyperframes shim like the real one would."""

    def __init__(self, code=0, stdout="started: poll x"):
        self.calls, self.code, self.stdout = [], code, stdout

    def __call__(self, cmd, **kw):
        self.calls.append((cmd, kw))
        if "install" in cmd:
            host_motion.hf_bin().parent.mkdir(parents=True, exist_ok=True)
            host_motion.hf_bin().write_text("")
        return subprocess.CompletedProcess(cmd, self.code, self.stdout, "")


def test_install_pins_version_sets_telemetry_off_and_copies_playbook(env):
    runner = Runner()
    host_motion.install(run=runner)
    cmd, kw = runner.calls[0]
    assert f"hyperframes@{host_motion.PINNED_VERSION}" in cmd and "0.9.104" in cmd[-1]
    assert kw["env"]["HYPERFRAMES_NO_TELEMETRY"] == "1" and kw["env"]["DO_NOT_TRACK"] == "1"
    assert (host_motion.playbook_dir() / "SKILL.md").is_file()
    assert not (host_motion.playbook_dir() / "bin" / "render-project.test.mjs").exists()
    assert host_motion.installed() is not None and host_motion.status()["installed"] is True


def test_install_names_missing_tools(env, monkeypatch):
    monkeypatch.delenv(host_motion.CHROME_ENV)
    monkeypatch.setattr(host_motion, "CHROME_PATHS", ())
    monkeypatch.setattr(host_motion, "CHROME_NAMES", ())
    with pytest.raises(host_motion.MotionError, match="Chrome"):
        host_motion.install(run=Runner())


def test_install_failure_is_reported_and_not_marked_installed(env):
    with pytest.raises(host_motion.MotionError, match="npm install failed"):
        host_motion.install(run=Runner(code=1))
    assert host_motion.installed() is None


def test_hosted_server_never_runs_anything(env, monkeypatch):
    monkeypatch.setattr(config.settings, "HOST_EXECUTION_DISABLED", True)
    runner = Runner()
    for fn in (lambda: host_motion.install(run=runner), lambda: host_motion.status(),
               lambda: host_motion.start_render(env.workspace, "p", "o.mp4", run=runner)):
        with pytest.raises(host_exec.HostExecutionDisabled):
            fn()
    assert runner.calls == []


def test_render_needs_install_then_runs_launcher_with_chrome_and_limits(env):
    with pytest.raises(host_motion.MotionError, match="not installed"):
        host_motion.start_render(env.workspace, "p", "renders/o.mp4", run=Runner())
    host_motion.install(run=Runner())
    (env.workspace / "p").mkdir()
    runner = Runner()
    host_motion.start_render(env.workspace, "p", "renders/o.mp4", 30, 5, run=runner)
    cmd, kw = runner.calls[0]
    assert cmd[1] == str(host_motion.launcher())
    assert cmd[2:] == [str((env.workspace / "p").resolve()), str((env.workspace / "renders" / "o.mp4").resolve()), "30", "5"]
    assert kw["env"]["HYPERFRAMES_BROWSER_PATH"] == str(env.chrome)
    assert kw["env"]["HYPERFRAMES_BIN"] == str(host_motion.hf_bin())
    assert kw["env"]["HYPERFRAMES_NO_TELEMETRY"] == "1"
    # The Node that was checked leads PATH, so an older Node elsewhere (ffmpeg's folder) cannot shadow it.
    import shutil

    assert kw["env"]["PATH"].split(os.pathsep)[0] == str(Path(shutil.which("node")).parent)


@pytest.mark.parametrize("project,output", [("../x", "o.mp4"), ("/etc", "o.mp4"), ("p", "../o.mp4"), ("p", "o.txt")])
def test_render_refuses_paths_outside_workspace_and_odd_outputs(env, project, output):
    host_motion.install(run=Runner())
    with pytest.raises(host_motion.MotionError):
        host_motion.start_render(env.workspace, project, output, run=Runner())


def test_symlink_out_of_workspace_is_refused(env, tmp_path):
    (tmp_path / "outside").mkdir()
    (env.workspace / "link").symlink_to(tmp_path / "outside")
    with pytest.raises(host_motion.MotionError, match="outside"):
        host_motion.resolve_in(env.workspace, "link")


def test_launcher_failure_codes_are_explained(env):
    host_motion.install(run=Runner())
    with pytest.raises(host_motion.MotionError, match="already running"):
        host_motion.start_render(env.workspace, ".", "o.mp4", run=Runner(code=5))


def test_render_status_reads_done_file(env):
    project = env.workspace / "p"
    project.mkdir()
    assert "no render" in host_motion.render_status(env.workspace, "p")
    (project / ".render.lock").mkdir()
    assert host_motion.render_status(env.workspace, "p") == "running"
    (project / ".render.done").write_text("124\n")
    assert "time limit" in host_motion.render_status(env.workspace, "p")


def test_read_playbook_is_confined(env):
    host_motion.install(run=Runner())
    assert host_motion.read_playbook("SKILL.md") == "# playbook"
    with pytest.raises(host_motion.MotionError):
        host_motion.read_playbook("../installed.json")


# -- the stdio server and the approval policy ------------------------------------------------

def call(server, name, args):
    reply = server.handle({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}})
    return reply["result"]


def test_server_needs_a_permit_for_every_call(env, tmp_path):
    server = host_motion_server.Server(tmp_path / "g", env.workspace, Runner())
    result = call(server, "motion_install", {})
    assert result["isError"] and "not approved" in result["content"][0]["text"]
    assert host_motion.installed() is None


def test_server_runs_an_approved_install_once(env, tmp_path):
    folder, runner = tmp_path / "g", Runner()
    server = host_motion_server.Server(folder, env.workspace, runner)
    grants.issue(folder, "motion_install", {})
    assert "isError" not in call(server, "motion_install", {})
    assert host_motion.installed() is not None
    assert call(server, "motion_install", {})["isError"]  # the permit was one-use


def test_server_validates_arguments_and_lists_tools(env, tmp_path):
    server = host_motion_server.Server(tmp_path / "g", env.workspace, Runner())
    assert call(server, "motion_render", {"project": "p"})["isError"]
    assert call(server, "motion_render", {"project": "p", "output": "o.mp4", "max_seconds": 99999})["isError"]
    assert call(server, "nope", {})["isError"]
    names = [t["name"] for t in server.handle({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})["result"]["tools"]]
    assert names == ["motion_status", "motion_install", "motion_render", "motion_render_status", "motion_read_playbook"]


def test_server_refuses_when_hosted(env, tmp_path, monkeypatch):
    monkeypatch.setattr(config.settings, "HOST_EXECUTION_DISABLED", True)
    folder = tmp_path / "g"
    grants.issue(folder, "motion_status", {})
    result = call(host_motion_server.Server(folder, env.workspace, Runner()), "motion_status", {})
    assert result["isError"] and "does not run" in result["content"][0]["text"]


def test_policy_reads_free_install_and_render_get_a_card_denied_in_plan():
    p = policy.COMPUTER_TOOL_PREFIX
    for name in ("motion_status", "motion_render_status", "motion_read_playbook"):
        assert policy.automatic(p + name, "default") == ("allowed", "computer_motion_read")
    for name in ("motion_install", "motion_render"):
        assert policy.automatic(p + name, "default") is None
        assert policy.automatic(p + name, "accept_edits") is None  # accepting edits never covers an install or a render
        assert policy.automatic(p + name, "plan") == ("denied", "plan_mode")


def _service(tmp_path, monkeypatch):
    from app.computers import service as svc

    s = svc.ComputerService.__new__(svc.ComputerService)
    monkeypatch.setattr(s, "state_dir", lambda: tmp_path / "state", raising=False)
    monkeypatch.setattr(svc, "host_motion_enabled", lambda: True)
    return s, svc


def test_attach_launches_the_module_from_source_and_the_exe_when_frozen(tmp_path, monkeypatch):
    import asyncio
    import sys

    s, svc = _service(tmp_path, monkeypatch)
    ws = tmp_path / "ws"
    ws.mkdir()
    src = asyncio.run(s.attach_host_motion(1, 1, str(ws)))
    assert src.launch.args[:2] == ["-m", "app.computers.host_motion_server"]
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    frozen = asyncio.run(s.attach_host_motion(1, 2, str(ws)))
    assert frozen.launch.args[0] == "--host-motion-mcp"
    assert frozen.launch.command == sys.executable


def test_frozen_playbook_source_is_the_bundled_folder(monkeypatch, tmp_path):
    import sys

    monkeypatch.delenv(host_motion.PLAYBOOK_ENV, raising=False)
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    monkeypatch.setattr(sys, "_MEIPASS", str(tmp_path), raising=False)
    assert host_motion.playbook_source() == tmp_path / "motion"


def test_render_is_ready_only_where_the_host_route_is_on(monkeypatch):
    import asyncio

    from app.services import workspace_connections as wc

    async def no_key(db):
        return False

    monkeypatch.setattr(wc, "muapi_ready", no_key)
    monkeypatch.setattr(wc.settings, "HOST_EXECUTION_DISABLED", False)
    monkeypatch.setattr(wc.settings, "HOSTED_SANDBOX", False)
    monkeypatch.setattr(wc.settings, "HOST_MOTION_ENABLED", True)
    assert "render" in asyncio.run(wc.ready_connections(None))
    monkeypatch.setattr(wc.settings, "HOST_EXECUTION_DISABLED", True)
    assert "render" not in asyncio.run(wc.ready_connections(None))
    monkeypatch.setattr(wc.settings, "HOST_EXECUTION_DISABLED", False)
    monkeypatch.setattr(wc.settings, "HOST_MOTION_ENABLED", False)
    assert "render" not in asyncio.run(wc.ready_connections(None))


def test_an_account_sandbox_may_run_the_route_but_a_control_plane_never(monkeypatch):
    import asyncio

    from app.computers import service as svc
    from app.services import workspace_connections as wc

    async def no_key(db):
        return False

    monkeypatch.setattr(wc, "muapi_ready", no_key)
    monkeypatch.setattr(svc.settings, "HOST_MOTION_ENABLED", True)
    monkeypatch.setattr(svc.settings, "HOSTED_SANDBOX", True)  # the account's own sandbox, opted in by its app.env
    monkeypatch.setattr(svc.settings, "HOST_EXECUTION_DISABLED", False)
    assert svc.host_motion_enabled() and "render" in asyncio.run(wc.ready_connections(None))
    monkeypatch.setattr(svc.settings, "HOST_EXECUTION_DISABLED", True)  # the control plane
    assert not svc.host_motion_enabled() and "render" not in asyncio.run(wc.ready_connections(None))

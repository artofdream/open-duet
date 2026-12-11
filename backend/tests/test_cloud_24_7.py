"""Tests for 24/7 cloud runtime features: background exec, BYO VPS, Cloud Home, pre-checks, and Sentinel CLI."""

import base64
import json
from types import SimpleNamespace

import pytest

from app.computers import background_jobs, docker_cli, grants, mcp_server, policy
from app.computers.boat_provider import BoatProvider
from app.computers.byo_vps_provider import VpsProvider, validate_ssh_alias
from app.computers.docker_cli import Spec
from app.computers.provider import ComputerError, Health
from app.computers.service import ComputerService
from app.core.config import settings
from app.services import environment_identity, routine_precheck
from app.server import entry as server_entry


def test_background_process_ids_are_scoped_and_poll_decodes():
    pid = background_jobs.process_id_for("comp-1", "abc123")
    assert background_jobs.parse_process_id("comp-1", pid) == "abc123"
    assert background_jobs.parse_process_id("comp-2", pid) is None
    assert background_jobs.parse_process_id("comp-1", "not-a-pid") is None

    out_b64 = base64.b64encode(b"hello stdout\n").decode("ascii")
    err_b64 = base64.b64encode(b"warn stderr\n").decode("ascii")
    parsed = background_jobs.parse_poll_output(f"STATUS=finished\nCODE=0\nOUT={out_b64}\nERR={err_b64}\n")
    assert parsed == {
        "status": "finished",
        "exitCode": 0,
        "stdout": "hello stdout\n",
        "stderr": "warn stderr\n",
        "outputCut": False,
    }


def test_exec_status_is_auto_allowed_read_only():
    assert policy.automatic("mcp__computer__exec_status", "ask") == ("allowed", "computer_read")
    assert policy.automatic("mcp__computer__exec_status", "plan") == ("allowed", "computer_read")


def test_mcp_server_background_exec_and_scoped_status(monkeypatch, tmp_path):
    grants_dir = tmp_path / "grants"
    grants_dir.mkdir()
    state_dir = tmp_path / "state"
    state_dir.mkdir()
    server = mcp_server.Server("suparagent-computer-test-1", "1000:1000", grants_dir, state_dir, docker="docker")

    listed = server.handle({"jsonrpc": "2.0", "id": 1, "method": "tools/list"})["result"]["tools"]
    names = {t["name"] for t in listed}
    assert {"exec", "exec_status"}.issubset(names)

    grants.issue(grants_dir, "exec", {"command": "sleep 30", "background": True})
    calls = []

    def fake_run(args, **kw):
        calls.append(args)
        if "STATUS=" in " ".join(args):
            out = base64.b64encode(b"done\n").decode("ascii")
            return docker_cli.Completed(0, f"STATUS=finished\nCODE=0\nOUT={out}\nERR=\n", "", False)
        return docker_cli.Completed(0, "42\n", "", False)

    monkeypatch.setattr(docker_cli, "run", fake_run)
    started = server.call("exec", {"command": "sleep 30", "background": True})
    assert not started.get("isError")
    payload = json.loads(started["content"][0]["text"])
    assert payload["status"] == "running"
    proc_id = payload["process_id"]

    # Wrong computer scope is rejected
    other = mcp_server.Server("suparagent-computer-test-2", "1000:1000", grants_dir, state_dir, docker="docker")
    grants.issue(grants_dir, "exec_status", {"process_id": proc_id})
    bad = other.call("exec_status", {"process_id": proc_id})
    assert bad["isError"] is True

    grants.issue(grants_dir, "exec_status", {"process_id": proc_id})
    status = server.call("exec_status", {"process_id": proc_id})
    assert not status.get("isError")
    status_data = json.loads(status["content"][0]["text"])
    assert status_data["status"] == "finished" and status_data["exitCode"] == 0 and status_data["stdout"] == "done\n"


def test_boat_background_exec_and_status(monkeypatch):
    provider = BoatProvider(base_url="https://boat.example/api/v1")
    requests = []

    def fake_request(method, path, *, body=None, headers=None, timeout=None):
        requests.append((method, path, body))
        if method == "POST":
            return {"processId": 99}
        return {"running": False, "exitCode": 0, "stdout": "ok", "stderr": ""}

    monkeypatch.setattr(provider, "_request", fake_request)
    spec = Spec(computer_id=1, instance="deadbeef1234", image="boat/default", workspace="", container_id="bx_123")
    started = provider.tool(spec, "exec", {"command": "python worker.py", "background": True})
    data = json.loads(started["content"][0]["text"])
    assert data["status"] == "running"
    assert requests[0][2]["detached"] is True

    polled = provider.tool(spec, "exec_status", {"process_id": data["process_id"]})
    status_data = json.loads(polled["content"][0]["text"])
    assert status_data["status"] == "finished" and status_data["exitCode"] == 0


def test_vps_provider_validates_alias_and_uses_ssh_host(monkeypatch, tmp_path):
    with pytest.raises(ComputerError):
        validate_ssh_alias("-oProxyCommand=bad")
    assert validate_ssh_alias("my-vps.prod") == "my-vps.prod"

    provider = VpsProvider(docker="docker", ssh_alias="my-vps")
    seen_env = {}

    def fake_run(args, **kw):
        seen_env.update(kw.get("extra_env") or {})
        return docker_cli.Completed(0, '"27.1.0"\n', "", False)

    monkeypatch.setattr(docker_cli, "run", fake_run)
    health = provider.health()
    assert health.available and health.provider == "vps" and health.version == "27.1.0"
    assert seen_env == {"DOCKER_HOST": "ssh://my-vps"}

    spec = Spec(computer_id=5, instance="abcd1234", image="python:3.12-slim", workspace="/tmp")
    launch = provider.mcp_launch(spec, tmp_path, tmp_path)
    assert launch.env["DOCKER_HOST"] == "ssh://my-vps"


async def test_cloud_home_descriptor_and_health(monkeypatch):
    monkeypatch.setattr(settings, "SUPARAGENT_CLOUD_HOME", True)
    desc = environment_identity.descriptor()
    assert desc["cloud_home"] is True and desc["capabilities"]["cloud_home"] is True
    service = ComputerService()
    monkeypatch.setattr(service.providers["docker"], "health", lambda: Health(provider="docker", available=False, error="no docker"))
    h = await service.health(fresh=True)
    assert h.cloud_home is True and h.hosted is False


async def test_routine_precheck_blocks_private_targets_and_detects_unchanged(monkeypatch):
    assert routine_precheck._is_public_https("http://example.com") is None
    assert routine_precheck._is_public_https("https://127.0.0.1/status") is None

    monkeypatch.setattr(routine_precheck.socket, "getaddrinfo", lambda host, port, **kw: [(2, 1, 6, "", ("93.184.216.34", 443))])

    class FakeResponse:
        status_code = 200
        content = b'{"events": []}'

    class FakeClient:
        def __init__(self, **kw):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            pass

        async def get(self, url):
            return FakeResponse()

    monkeypatch.setattr(routine_precheck.httpx, "AsyncClient", FakeClient)
    unchanged, digest = await routine_precheck.check_unchanged({"pre_check": {"url": "https://example.com/feed.json"}})
    assert unchanged is False and digest
    unchanged2, digest2 = await routine_precheck.check_unchanged(
        {"pre_check": {"url": "https://example.com/feed.json", "last_hash": digest}}
    )
    assert unchanged2 is True and digest2 == digest


def test_server_entry_routes_sentinel(monkeypatch):
    called = []
    from app.services import sentinel

    monkeypatch.setattr(sentinel, "main", lambda argv: called.append(list(argv)) or 0)
    assert server_entry.main(["sentinel", "--hours", "12", "--json"]) == 0
    assert called == [["--hours", "12", "--json"]]


def test_vps_mcp_launch_keeps_the_ssh_agent_and_home(monkeypatch, tmp_path):
    # The MCP child runs `docker -H ssh://...`; without these key-based hosts silently fail.
    monkeypatch.setenv("SSH_AUTH_SOCK", "/tmp/agent.sock")
    monkeypatch.setenv("HOME", "/home/someone")
    provider = VpsProvider(docker="docker", ssh_alias="my-vps")
    spec = Spec(computer_id=5, instance="abcd1234", image="python:3.12-slim", workspace="/tmp")
    launch = provider.mcp_launch(spec, tmp_path, tmp_path)
    assert launch.env["SSH_AUTH_SOCK"] == "/tmp/agent.sock" and launch.env["HOME"] == "/home/someone"
    assert launch.env["DOCKER_HOST"] == "ssh://my-vps"
    monkeypatch.delenv("SSH_AUTH_SOCK")
    assert "SSH_AUTH_SOCK" not in provider.mcp_launch(spec, tmp_path, tmp_path).env

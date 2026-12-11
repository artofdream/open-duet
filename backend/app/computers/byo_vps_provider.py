"""Bring Your Own VPS provider: runs isolated Docker containers on a user's Linux VPS over SSH.

Only uses a validated SSH config alias (`DOCKER_HOST=ssh://<alias>`). Never stores SSH keys or passphrases
and never exposes public VNC ports on the remote server.
"""

from __future__ import annotations

import os
import re
from pathlib import Path

from app.computers import docker_cli
from app.computers.docker_cli import Spec
from app.computers.provider import ComputerError, DockerProvider, Health, McpLaunch, mcp_launch_for
from app.core.config import settings

_ALIAS_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")


def validate_ssh_alias(alias: object) -> str:
    if not isinstance(alias, str):
        raise ComputerError("Set SUPARAGENT_VPS_SSH_ALIAS to a valid SSH host alias from ~/.ssh/config.", "vps_not_configured")
    cleaned = alias.strip()
    if not cleaned or not _ALIAS_RE.fullmatch(cleaned):
        raise ComputerError("SSH host alias must be letters, numbers, '.', '_' or '-' (never starting with '-').", "vps_invalid_alias")
    return cleaned


def configured_ssh_alias() -> str | None:
    raw = (getattr(settings, "SUPARAGENT_VPS_SSH_ALIAS", "") or os.environ.get("SUPARAGENT_VPS_SSH_ALIAS", "")).strip()
    if not raw:
        return None
    return validate_ssh_alias(raw)


class VpsProvider(DockerProvider):
    """Remote Linux VPS computer driven via `docker -H ssh://<alias>`."""

    key = "vps"

    def __init__(self, docker: str | None = None, ssh_alias: str | None = None) -> None:
        super().__init__(docker=docker)
        self._explicit_alias = ssh_alias

    def _alias(self) -> str:
        if self._explicit_alias is not None:
            return validate_ssh_alias(self._explicit_alias)
        alias = configured_ssh_alias()
        if not alias:
            raise ComputerError("Add SUPARAGENT_VPS_SSH_ALIAS to point at your VPS SSH config alias.", "vps_not_configured")
        return alias

    def _docker_env(self) -> dict[str, str]:
        return {"DOCKER_HOST": f"ssh://{self._alias()}"}

    def _run(self, args: list[str], timeout: float = DockerProvider.LIFECYCLE_TIMEOUT, **kw) -> docker_cli.Completed:
        try:
            env = {**self._docker_env(), **(kw.pop("extra_env", None) or {})}
            return docker_cli.run(args, timeout=timeout, docker=self._docker, extra_env=env, **kw)
        except docker_cli.DockerMissing as exc:
            raise ComputerError(str(exc), "docker_missing") from None

    def health(self) -> Health:
        try:
            env = self._docker_env()
        except ComputerError as exc:
            return Health("vps", False, error=str(exc))
        try:
            done = docker_cli.run(["info", "--format", "{{json .ServerVersion}}"], timeout=self.INFO_TIMEOUT, docker=self._docker, extra_env=env)
        except docker_cli.DockerMissing as exc:
            return Health("vps", False, error=str(exc))
        if done.timed_out:
            return Health("vps", False, error="The remote VPS Docker daemon did not respond in time.")
        if done.code != 0:
            detail = (done.stderr.strip().splitlines() or ["connection failed"])[-1][:300]
            return Health("vps", False, error=f"Could not reach VPS over SSH: {detail}")
        return Health("vps", True, version=done.stdout.strip().strip('"') or "remote")

    def create(self, spec: Spec):
        from dataclasses import replace

        # Remote VPS containers persist workspace data in a named Docker volume rather than a laptop path.
        remote_spec = replace(spec, workspace="/tmp", workspace_volume=f"suparagent-vps-ws-{spec.computer_id}")
        current = self.status(remote_spec)
        if current.state in ("foreign", "unsafe"):
            raise ComputerError(current.problem or "The remote VPS computer cannot be used.", "computer_" + current.state)
        if current.state == "stopped":
            return self.start(remote_spec)
        if current.state == "running":
            return current
        if not self.image_present(remote_spec.image):
            self.pull(remote_spec.image)
        done = self._run(docker_cli.run_args(remote_spec))
        if done.code != 0 or done.timed_out:
            detail = "VPS Docker timed out" if done.timed_out else done.stderr.strip()[-500:]
            raise ComputerError(f"Could not create VPS computer: {detail}", "docker_failed")
        return self.status(remote_spec)

    def mcp_launch(self, spec: Spec, grants_dir: Path, state_dir: Path, *, turn_id: int | None = None) -> McpLaunch:
        launch = mcp_launch_for(spec.name, spec.run_as, grants_dir, state_dir, self._docker, spec.kind)
        launch.env.update(self._docker_env())
        # The MCP server's child gets a minimal environment, but `docker -H ssh://` runs the user's ssh in it:
        # without the agent socket and HOME (for ~/.ssh/config and known_hosts) key-based hosts silently fail.
        for key in ("SSH_AUTH_SOCK", "HOME"):
            if os.environ.get(key):
                launch.env.setdefault(key, os.environ[key])
        return launch

"""Install and keep alive the Data helper inside an account's Boat sandbox.

The Data workspace of a hosted server runs in the account's own sandbox (see data_remote_protocol.py): a small
daemon holds every agent's DuckDB file open, because DuckDB lets only one process write a file. This module makes
sure that daemon is there. `ensure_data_helper` is idempotent and cheap when the daemon is healthy (two short
commands and one file read), so callers can run it before every turn or Data call.

Nothing here is assumed about the sandbox image: Python and pip are checked, and a missing one is reported as a
`SandboxUnavailable` with a message a person can act on. A detached Boat command has a lifetime limit, so the daemon
can die after a while; the next `ensure_data_helper` sees the stale heartbeat and starts it again.
"""

from __future__ import annotations

import asyncio
import base64
import json
import re
import shlex
import time
import weakref
from dataclasses import dataclass
from typing import Any, Callable

from app.core.logging import get_logger
from app.services import data_remote_protocol as proto
from app.services.boat_adapter import BoatBoxes, SandboxUnavailable

logger = get_logger(__name__)

PYTHON_CHECK_TIMEOUT = 30
PIP_TIMEOUT = 300
COMMAND_TIMEOUT = 30
START_TIMEOUT = 600  # Boat caps a detached command's lifetime; a stale heartbeat restarts the daemon after that
CHUNK_CHARS = 400_000  # one write_file call; the bundle is base64 text, so chunks are plain ASCII
START_WAIT_SECONDS = 30.0
START_POLL_SECONDS = 0.5

_SAFE_PATH = re.compile(r"^/[A-Za-z0-9_./@%+=:,~-]*$")


@dataclass(frozen=True)
class HelperPaths:
    """Absolute paths on the box, resolved once from the box's base directory."""

    base: str
    work_dir: str
    mailbox: str
    agents_dir: str
    bundle: str
    mcp_config: str
    daemon_file: str
    python: str

    def env(self, agent_id: int | None = None) -> dict[str, str]:
        env = {proto.ENV_MAILBOX: self.mailbox, proto.ENV_AGENTS_DIR: self.agents_dir}
        if agent_id is not None:
            env[proto.ENV_AGENT_ID] = str(int(agent_id))
        return env

    def mcp_server(self, agent_id: int) -> dict[str, Any]:
        """The `data` MCP server entry for Claude's --mcp-config: the bundle's stdio shim for one agent."""
        return {"command": self.python, "args": [self.bundle, "mcp"], "env": self.env(agent_id)}


def paths_for(base: str, python: str | None = None) -> HelperPaths:
    """`python` is the helper's interpreter; by default the venv this module creates under the base folder."""
    base = base.rstrip("/") or "/"
    join = lambda rel: f"{base}/{rel}"  # noqa: E731
    python = python or join(f"{proto.VENV_DIR}/bin/python")
    return HelperPaths(
        base=base,
        work_dir=join(proto.WORK_DIR),
        mailbox=join(proto.MAILBOX),
        agents_dir=join(proto.AGENTS_DIR),
        bundle=join(proto.BUNDLE_FILE),
        mcp_config=join(proto.MCP_CONFIG_FILE),
        daemon_file=join(proto.DAEMON_FILE),
        python=python,
    )


# One lock per box: two turns (or a turn and a Data call) arriving together must start one daemon, not two.
_locks: "weakref.WeakValueDictionary[str, asyncio.Lock]" = weakref.WeakValueDictionary()
_known: dict[str, HelperPaths] = {}


def _lock_for(box_id: str) -> asyncio.Lock:
    lock = _locks.get(box_id)
    if lock is None:
        lock = asyncio.Lock()
        _locks[box_id] = lock
    return lock


def forget(box_id: str | None = None) -> None:
    """Drop what is remembered about a box (tests, or after a box was replaced)."""
    if box_id is None:
        _known.clear()
    else:
        _known.pop(box_id, None)


def _load_bundle():
    # Imported late: the helper package is only needed when the feature is on.
    from app.sandbox_data.bundle import REQUIREMENTS, build_bundle

    return build_bundle(), list(REQUIREMENTS)


async def _run(boxes: BoatBoxes, box_id: str, command: str, timeout: int, what: str) -> str:
    code, output = await boxes.run(box_id, command, timeout)
    if code not in (0, None):
        raise SandboxUnavailable(f"{what} failed in your sandbox (exit {code}): {(output or '').strip()[-400:]}")
    return output or ""


async def _heartbeat(boxes: BoatBoxes, box_id: str, paths: HelperPaths, version: str) -> bool:
    """True when a daemon of this bundle version has refreshed its file within DAEMON_STALE_SECONDS, by the box's clock."""
    file = shlex.quote(paths.daemon_file)
    code, output = await boxes.run(
        box_id,
        f'now=$(date +%s); m=$(stat -c %Y {file} 2>/dev/null || stat -f %m {file} 2>/dev/null) || m=; echo "$now ${{m:-none}}"',
        COMMAND_TIMEOUT,
    )
    parts = (output or "").split()
    if code not in (0, None) or len(parts) < 2 or parts[1] == "none":
        return False
    try:
        age = int(parts[0]) - int(parts[1])
    except ValueError:
        return False
    if age > proto.DAEMON_STALE_SECONDS:
        return False
    text = await boxes.read_file(box_id, proto.DAEMON_FILE)
    if not text:
        return False
    try:
        return str(json.loads(text).get("version")) == str(version)
    except (ValueError, AttributeError):
        return False


async def _resolve_base(boxes: BoatBoxes, box_id: str) -> str:
    output = (await _run(boxes, box_id, "pwd -P", COMMAND_TIMEOUT, "Finding your sandbox's working folder")).strip()
    base = output.splitlines()[-1].strip() if output else ""
    if not _SAFE_PATH.match(base):
        raise SandboxUnavailable(f"Your sandbox reported an unusable working folder: {base!r}")
    return base


async def _find_python(boxes: BoatBoxes, box_id: str) -> str:
    code, output = await boxes.run(
        box_id, "command -v python3 || command -v python", PYTHON_CHECK_TIMEOUT)
    python = (output or "").strip().splitlines()[0].strip() if (output or "").strip() else ""
    if code not in (0, None) or not python:
        raise SandboxUnavailable(
            "Python is not installed in your sandbox, and the Data workspace needs it (python3 with pip)."
        )
    if not _SAFE_PATH.match(python):
        raise SandboxUnavailable(f"Your sandbox reported an unusable python path: {python!r}")
    code, _ = await boxes.run(box_id, f"{shlex.quote(python)} -m pip --version", PYTHON_CHECK_TIMEOUT)
    if code not in (0, None):
        raise SandboxUnavailable("pip is not installed in your sandbox, and the Data workspace needs it to install DuckDB.")
    return python


async def _install_requirements(boxes: BoatBoxes, box_id: str, system_python: str, paths: HelperPaths,
                                requirements: list[str]) -> None:
    """Create the helper's venv (once) and install the requirements into it. A venv, not `pip --user`: Ubuntu 24.04
    marks its Python as externally managed, and a real Boat box refuses `pip install --user` there."""
    venv = shlex.quote(paths.base + "/" + proto.VENV_DIR)
    await _run(
        boxes, box_id,
        f"[ -x {venv}/bin/python ] || {shlex.quote(system_python)} -m venv {venv}",
        COMMAND_TIMEOUT, "Creating the Data workspace's Python environment",
    )
    if not requirements:
        return
    quoted = " ".join(shlex.quote(r) for r in requirements)
    await _run(
        boxes, box_id,
        f"{venv}/bin/python -m pip install --quiet --disable-pip-version-check {quoted}",
        PIP_TIMEOUT, "Installing the Data workspace's Python packages",
    )


async def _write_bundle(boxes: BoatBoxes, box_id: str, paths: HelperPaths, bundle) -> None:
    text = bundle.b64
    parts = [text[i:i + CHUNK_CHARS] for i in range(0, len(text), CHUNK_CHARS)] or [""]
    dest = shlex.quote(paths.bundle)
    tmp = shlex.quote(paths.bundle + ".tmp")
    part_paths: list[str] = []
    for n, chunk in enumerate(parts):
        rel = f"{proto.HELPER_DIR}/bundle.b64.part{n:03d}"
        await boxes.write_file(box_id, rel, chunk)
        part_paths.append(f"{paths.base}/{rel}")
    cat = " ".join(shlex.quote(p) for p in part_paths)
    cleanup = f"rm -f {cat} {tmp}"
    await _run(
        boxes, box_id,
        f"cat {cat} | base64 -d > {tmp} && mv {tmp} {dest} && {cleanup}",
        COMMAND_TIMEOUT * 2, "Unpacking the Data workspace helper",
    )
    size = (await _run(boxes, box_id, f"wc -c < {dest}", COMMAND_TIMEOUT, "Checking the Data workspace helper")).strip()
    expected = getattr(bundle, "size", None)
    if expected is not None and size != str(expected):
        raise SandboxUnavailable(
            f"The Data workspace helper arrived damaged in your sandbox ({size} bytes, expected {expected})."
        )


async def _stop_old_daemon(boxes: BoatBoxes, box_id: str) -> None:
    text = await boxes.read_file(box_id, proto.DAEMON_FILE)
    try:
        pid = int(json.loads(text or "{}").get("pid"))
    except (ValueError, TypeError, AttributeError):
        return
    if pid > 1:
        # Best effort: a recycled pid is a risk on a long-lived box, so only a process whose command line names our bundle.
        await boxes.run(
            box_id,
            f"if tr '\\0' ' ' < /proc/{pid}/cmdline 2>/dev/null | grep -q data-helper.pyz; then kill {pid}; fi; true",
            COMMAND_TIMEOUT,
        )


async def ensure_data_helper(
    boxes: BoatBoxes,
    box_id: str,
    *,
    bundle: Any = None,
    requirements: list[str] | None = None,
    wait_seconds: float = START_WAIT_SECONDS,
    poll_seconds: float = START_POLL_SECONDS,
    sleep: Callable[[float], Any] = asyncio.sleep,
    clock: Callable[[], float] = time.monotonic,
) -> HelperPaths:
    """Make sure the Data helper daemon is running on `box_id`, installing or restarting it if needed.

    Returns the absolute paths on the box. Raises `SandboxUnavailable` with a readable reason when Python, pip, the
    install or the daemon start fails. Concurrent callers for one box are serialised.
    """
    async with _lock_for(box_id):
        if bundle is None:
            bundle, loaded = _load_bundle()
            requirements = loaded if requirements is None else requirements
        requirements = requirements or []
        version = str(bundle.version)

        base = (_known.get(box_id).base) if box_id in _known else await _resolve_base(boxes, box_id)
        known = _known.get(box_id)
        paths = paths_for(base, known.python if known else None)
        if await _heartbeat(boxes, box_id, paths, version):
            return paths

        system_python = await _find_python(boxes, box_id)
        paths = paths_for(base)
        logger.info("installing the data helper in the sandbox", box=box_id, version=version)
        await _run(boxes, box_id, f"mkdir -p {shlex.quote(paths.mailbox)} {shlex.quote(paths.agents_dir)} "
                   f"{shlex.quote(paths.base + '/' + proto.HELPER_DIR)}", COMMAND_TIMEOUT, "Preparing the Data workspace folder")
        await _stop_old_daemon(boxes, box_id)
        await _install_requirements(boxes, box_id, system_python, paths, requirements)
        await _write_bundle(boxes, box_id, paths, bundle)

        env = " ".join(f"{k}={shlex.quote(v)}" for k, v in paths.env().items())
        log = shlex.quote(paths.base + "/" + proto.DAEMON_LOG_FILE)
        process = await boxes.start(
            box_id,
            f"cd {shlex.quote(paths.base)} && exec env {env} {shlex.quote(paths.python)} {shlex.quote(paths.bundle)} daemon >> {log} 2>&1",
            START_TIMEOUT,
        )
        deadline = clock() + wait_seconds
        while True:
            if await _heartbeat(boxes, box_id, paths, version):
                _known[box_id] = paths
                return paths
            if clock() >= deadline:
                break
            await sleep(poll_seconds)
        try:
            tail = (await boxes.read_file(box_id, proto.DAEMON_LOG_FILE) or "").strip()[-400:]
        except SandboxUnavailable:
            tail = ""
        try:
            await boxes.kill(box_id, process)
        except SandboxUnavailable:
            pass
        raise SandboxUnavailable(
            "The Data workspace helper did not start in your sandbox" + (f": {tail}" if tail else ".")
        )

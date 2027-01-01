"""Short, safe runs of an engine's CLI for the engine registry (`--version`,
`login status`).

A probe never hangs and never raises: the process gets no stdin, its output is
capped, and when it does not finish in time its whole process group is killed
and the probe reports that it timed out. Output is returned to the caller to
read one fact from; it is never logged, because a status command can print an
account's email or organisation.
"""

import asyncio
import os
import signal
import subprocess
import sys
from dataclasses import dataclass

from app.core import engine_processes
from app.services.local_claude_runner import child_env
from app.core import host_exec

MAX_PROBE_OUTPUT_BYTES = 64_000
_CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0) if sys.platform == "win32" else 0
_LOCAL_NO_PROXY = ("127.0.0.1", "localhost", "::1")


def with_local_no_proxy(env: dict[str, str]) -> dict[str, str]:
    """Ensure local loopback addresses bypass configured proxies (Windows/POSIX)."""
    has_proxy = any(
        key.upper() in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY") and str(val).strip()
        for key, val in env.items()
    )
    if not has_proxy:
        return env
    existing = ""
    for key in list(env.keys()):
        if key.upper() == "NO_PROXY" and str(env[key]).strip():
            existing = env[key]
            if sys.platform == "win32" and key != "NO_PROXY":
                del env[key]
    merged: list[str] = []
    for entry in [*existing.split(","), *_LOCAL_NO_PROXY]:
        cleaned = entry.strip()
        if cleaned and cleaned not in merged:
            merged.append(cleaned)
    out = dict(env)
    out["NO_PROXY"] = ",".join(merged)
    return out


@dataclass
class ProbeRun:
    exit_code: int | None
    stdout: str
    stderr: str
    timed_out: bool = False
    # The process could not be started at all (missing, not executable).
    failed_to_start: str | None = None

    @property
    def ok(self) -> bool:
        return not self.timed_out and self.failed_to_start is None and self.exit_code == 0


def kill_group(proc: asyncio.subprocess.Process) -> None:
    """Kill a process started with `start_new_session=True` and everything it
    started. Never raises."""
    try:
        if sys.platform == "win32":
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                capture_output=True,
                timeout=5,
                creationflags=_CREATE_NO_WINDOW,
            )
            proc.kill()
        else:
            os.killpg(proc.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError, subprocess.TimeoutExpired, OSError):
        pass
    try:
        proc.kill()
    except (ProcessLookupError, OSError):
        pass


async def run(args: list[str], *, timeout: float, cwd: str | None = None, env: dict | None = None) -> ProbeRun:
    try:
        host_exec.ensure_allowed("an engine check")
        kwargs: dict = {
            "stdin": asyncio.subprocess.DEVNULL,
            "stdout": asyncio.subprocess.PIPE,
            "stderr": asyncio.subprocess.PIPE,
            "cwd": cwd or os.path.expanduser("~"),
            "env": with_local_no_proxy(env if env is not None else child_env()),
            "start_new_session": sys.platform != "win32",
        }
        if _CREATE_NO_WINDOW:
            kwargs["creationflags"] = _CREATE_NO_WINDOW
        proc = await asyncio.create_subprocess_exec(*args, **kwargs)
    except (OSError, ValueError) as exc:
        return ProbeRun(None, "", "", failed_to_start=exc.__class__.__name__)
    await asyncio.to_thread(engine_processes.record, proc.pid, args[0])
    try:
        return await _finish_probe(proc, timeout)
    finally:
        engine_processes.forget(proc.pid)


async def _finish_probe(proc: asyncio.subprocess.Process, timeout: float) -> ProbeRun:

    async def read(stream) -> bytes:
        data = b""
        while len(data) <= MAX_PROBE_OUTPUT_BYTES:
            chunk = await stream.read(8192)
            if not chunk:
                break
            data += chunk
        return data[:MAX_PROBE_OUTPUT_BYTES]

    async def finish():
        out, err = await asyncio.gather(read(proc.stdout), read(proc.stderr))
        await proc.wait()
        return out, err

    try:
        out, err = await asyncio.wait_for(finish(), timeout)
    except (asyncio.TimeoutError, asyncio.CancelledError) as exc:
        await asyncio.to_thread(kill_group, proc)
        try:
            await asyncio.wait_for(proc.wait(), 2)
        except (asyncio.TimeoutError, ProcessLookupError):
            pass
        if isinstance(exc, asyncio.CancelledError):
            raise
        return ProbeRun(None, "", "", timed_out=True)
    return ProbeRun(
        proc.returncode,
        out.decode("utf-8", errors="replace"),
        err.decode("utf-8", errors="replace"),
    )

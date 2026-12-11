"""Shared scoped background process helpers for computer providers (Docker, Boxd, Boat, VPS).

Standard library only so the stdio MCP server process (`mcp_server.py`) can use it directly.
"""

from __future__ import annotations

import base64
import hashlib
import re
import shlex

_PROCESS_RE = re.compile(r"^bg-([A-Za-z0-9]{1,32})-([0-9a-f]{8})$")
STDOUT_TAIL_CHARS = 4000
STDERR_TAIL_CHARS = 2000
JOB_ROOT = "/tmp/.od-bg"


def _scope_tag(scope_key: str) -> str:
    return hashlib.sha256(scope_key.encode("utf-8")).hexdigest()[:8]


def process_id_for(scope_key: str, job_id: str | int) -> str:
    """Bind a background process identifier to its owning computer (`scope_key`)."""
    cleaned = str(job_id)
    if not re.fullmatch(r"[A-Za-z0-9]{1,32}", cleaned):
        raise ValueError("Invalid background job identifier.")
    return f"bg-{cleaned}-{_scope_tag(scope_key)}"


def parse_process_id(scope_key: str, value: object) -> str | None:
    """Return the raw job identifier only if it belongs to `scope_key`, else None."""
    if not isinstance(value, str):
        return None
    match = _PROCESS_RE.fullmatch(value.strip())
    if not match or match.group(2) != _scope_tag(scope_key):
        return None
    return match.group(1)


def tail_text(value: object, limit: int = STDOUT_TAIL_CHARS) -> tuple[str, bool]:
    """Return trailing `limit` characters and whether output was truncated."""
    text = value.decode("utf-8", errors="replace") if isinstance(value, bytes) else value if isinstance(value, str) else ""
    if len(text) <= limit:
        return text, False
    return text[-limit:], True


def start_shell_script(command: str, job_id: str, *, cwd: str | None = None, default_cwd: str = "/workspace") -> str:
    """POSIX shell script starting `command` detached inside `JOB_ROOT/<job_id>`."""
    job_dir = f"{JOB_ROOT}/{job_id}"
    quoted_cmd = shlex.quote(command)
    target_cwd = shlex.quote(cwd or default_cwd)
    return (
        f"umask 077 && mkdir -p {shlex.quote(job_dir)} && cd {target_cwd} && "
        f"(nohup sh -c {quoted_cmd} >{job_dir}/out 2>{job_dir}/err </dev/null; "
        f"rc=$?; printf '%s' \"$rc\" >{job_dir}/rc; touch {job_dir}/done) >/dev/null 2>&1 & "
        f"pid=$!; printf '%s' \"$pid\" >{job_dir}/pid; echo \"$pid\""
    )


def poll_shell_script(job_id: str) -> str:
    """POSIX shell script emitting base64-encoded status/tails for `job_id`."""
    job_dir = f"{JOB_ROOT}/{job_id}"
    return (
        f"d={shlex.quote(job_dir)}; "
        'if [ ! -d "$d" ]; then echo "STATUS=lost"; exit 0; fi; '
        'if [ -f "$d/done" ]; then '
        '  rc=$(cat "$d/rc" 2>/dev/null || echo ""); '
        '  echo "STATUS=finished"; echo "CODE=$rc"; '
        'else '
        '  pid=$(cat "$d/pid" 2>/dev/null || echo ""); '
        '  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then '
        '    echo "STATUS=running"; '
        '  elif [ -f "$d/done" ]; then '
        '    rc=$(cat "$d/rc" 2>/dev/null || echo ""); '
        '    echo "STATUS=finished"; echo "CODE=$rc"; '
        '  else echo "STATUS=lost"; fi; '
        'fi; '
        'out_b64=$(tail -c 16384 "$d/out" 2>/dev/null | base64 | tr -d "\\n"); '
        'err_b64=$(tail -c 8192 "$d/err" 2>/dev/null | base64 | tr -d "\\n"); '
        'echo "OUT=$out_b64"; echo "ERR=$err_b64"'
    )


def parse_poll_output(raw: str) -> dict:
    """Decode key=value lines emitted by `poll_shell_script`."""
    values = {}
    for line in raw.splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            values[k.strip()] = v.strip()
    status = values.get("STATUS") or "lost"
    exit_code = None
    if values.get("CODE", "").lstrip("-").isdigit():
        exit_code = int(values["CODE"])
    out_bytes = base64.b64decode(values.get("OUT", "") or "") if values.get("OUT") else b""
    err_bytes = base64.b64decode(values.get("ERR", "") or "") if values.get("ERR") else b""
    stdout, cut_out = tail_text(out_bytes, STDOUT_TAIL_CHARS)
    stderr, cut_err = tail_text(err_bytes, STDERR_TAIL_CHARS)
    return {
        "status": status,
        "exitCode": exit_code,
        "stdout": stdout,
        "stderr": stderr,
        "outputCut": cut_out or cut_err,
    }

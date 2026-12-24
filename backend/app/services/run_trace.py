"""A read-only trace of what an agent did in a conversation.

Built only from events the adapters already store: each `tool.started` is joined
to its `tool.completed` by `call_id` and to the approval that was asked for it.
Nothing is written, no provider is called and nothing new is captured, so it
shows exactly what a saved workflow could be built from later, and no more.

Strings are passed through the notes' secret redaction first and clipped second
(a secret split by the clip cannot leak its start). A call with no completion in
a finished turn is "may have run": it is never treated as failed or as not run.

`replay` is a hint for the later draft step, not a promise:
    exact       the stored event has everything needed to run it again
    ai          the agent should redo it (content or screen was not recorded, or it depends on live content)
    skip        noise: failed, may have run, or read-only (a failed call of several commands is "review" instead)
    unrecorded  never recorded on purpose (native desktop)
    review      a person must look at it before it can be part of a workflow
"""

import re
from collections.abc import Iterable

from app.services.agent_memory import redact_json, redact_secrets

PREVIEW_CHARS = 2_000
MAX_STEPS = 2_000
TURN_END = frozenset({"turn.completed", "turn.failed", "turn.cancelled", "turn.interrupted"})

_SCREEN = frozenset({"screenshot", "wait", "click", "double_click", "move", "drag", "type", "key", "scroll"})
_BUILTIN = {
    "bash": "shell", "shell": "shell", "powershell": "shell",
    "write": "file_write", "edit": "file_write", "multiedit": "file_write", "notebookedit": "file_write",
    "apply_patch": "file_write",
    "read": "file_read", "glob": "file_read", "grep": "file_read", "ls": "file_read",
    "webfetch": "web", "websearch": "web", "web_search": "web",
}
# A file write is replayable only when the event itself holds what was written.
_CONTENT_KEYS = ("content", "new_string", "new_source", "edits", "patch", "diff", "text")
_READ_ONLY = re.compile(
    r"^\s*(ls|dir|cat|head|tail|pwd|rg|grep|find|which|where(\.exe)?|type|wc|stat|"
    r"git(\s+-C\s+\S+)?\s+(status|log|show|diff|branch|ls-files|rev-parse)|"
    r"Get-Content|Get-ChildItem|Get-Command|Select-Object)\b",
    re.I,
)
_MUTATING_FIND = re.compile(r"\s-(delete|exec|execdir|ok)\b")
_POWERSHELL = re.compile(
    r"(powershell(\.exe)?\b|Set-Content|Get-Content|Get-ChildItem|Get-Command|Select-Object|\$LASTEXITCODE|"
    r"-LiteralPath|-ErrorAction|Join-Path|\$env:)",
    re.I,
)
# More than one command in one call: an earlier part can finish its work before a later part fails.
_COMPOUND = re.compile(r"&&|;|\n")
_WRAPPER = re.compile(r"""-(?:lc|c|Command)\s+(['"])(.*)\1\s*$""", re.S)


def kind_of(name: str | None) -> str:
    name = name or ""
    if name.startswith("mcp__computer__native_"):
        return "native"
    if name.startswith("mcp__computer__"):
        tool = name.removeprefix("mcp__computer__")
        return {
            "exec": "shell", "write_file": "file_write", "read_file": "file_read", "list_files": "file_read",
        }.get(tool, "screen" if tool in _SCREEN else "browser" if tool.startswith("browser") else "other")
    if name.startswith(("mcp__composio__", "mcp__community__")):
        return "app"
    if name.startswith("mcp__team__"):
        return "team"
    if name.startswith("mcp__memory__"):
        return "memory"
    if name.startswith(("mcp__browser", "browser_")):
        return "browser"
    return _BUILTIN.get(name.lower(), "other")


def command_of(value) -> str:
    """The shell text of a call, without the interpreter wrapper an engine put round it."""
    command = value.get("command") if isinstance(value, dict) else None
    if isinstance(command, list):
        command = " ".join(str(part) for part in command)
    if not isinstance(command, str):
        return ""
    wrapped = _WRAPPER.search(command)
    return (wrapped.group(2) if wrapped else command).strip()


def dialect_of(value) -> str | None:
    """`powershell` or `posix` for a shell call, judged from the call as stored."""
    if not isinstance(value, dict) or not isinstance(value.get("command"), (str, list)):
        return None
    raw = value["command"] if isinstance(value["command"], str) else " ".join(map(str, value["command"]))
    return "powershell" if _POWERSHELL.search(raw) else "posix"


def read_only(command: str) -> bool:
    """True only when every part of the command is a known read command and nothing is redirected."""
    if not command or ">" in command or _MUTATING_FIND.search(command):
        return False
    parts = [p for p in re.split(r"&&|\|\||;|\|", command) if p.strip()]
    return bool(parts) and all(_READ_ONLY.match(p) for p in parts)


def has_content(value) -> bool:
    return isinstance(value, dict) and any(value.get(key) for key in _CONTENT_KEYS)


def _text(value) -> str:
    if isinstance(value, str):
        return value
    import json

    return json.dumps(value, ensure_ascii=False, default=str)


def _clip(value, limit: int = PREVIEW_CHARS) -> tuple[object, int]:
    """The value redacted, then clipped to a preview, with the original length."""
    safe = redact_json(value)
    text = _text(safe)
    if len(text) <= limit:
        return safe, len(text)
    return text[:limit], len(text)


def replay_hint(kind: str, status: str, value) -> tuple[str, str | None]:
    if kind == "native":
        return "unrecorded", "native_desktop_not_recorded"
    if status == "failed":
        # A shell call with several commands reports one exit code for all of them, so a failure at the end
        # does not mean the start did nothing (a file may have been written before `git status` failed).
        if kind == "shell" and _COMPOUND.search(command_of(value)):
            return "review", "failed_after_running"
        return "skip", "failed"
    if status in ("may_have_run", "running"):
        return "skip", status
    if kind == "file_write":
        return ("exact", None) if has_content(value) else ("ai", "file_content_not_recorded")
    if kind == "shell":
        return ("skip", "read_only") if read_only(command_of(value)) else ("exact", None)
    if kind == "file_read":
        return "skip", "read_only"
    if kind == "screen":
        return "ai", "screen_not_recorded"
    if kind == "browser":
        return "ai", "browser_targets_change"
    if kind == "web":
        return "ai", "web_content_changes"
    return "review", "needs_review"


def build_trace(
    events: Iterable, *, max_steps: int = MAX_STEPS, finished_turns: Iterable[int] = (), input_chars: int = PREVIEW_CHARS
) -> dict:
    """Steps (tool calls in order) with their result, approval and replay hint.

    A turn counts as finished when it stored a terminal event or the caller says so (`finished_turns`,
    from the turn rows: a crash can end a turn without one). `input_chars` is how much of each call's input is
    kept (the page preview is short; a workflow draft asks for more)."""
    ordered = sorted(events, key=lambda e: e.seq)
    finished = {e.turn_id for e in ordered if e.type in TURN_END} | set(finished_turns)
    completed = {(e.data or {}).get("call_id"): e for e in ordered if e.type == "tool.completed"}
    resolved = {(e.data or {}).get("approval_id"): (e.data or {}).get("status") for e in ordered if e.type == "approval.resolved"}
    steps: list[dict] = []
    raw_inputs: dict[int, str] = {}
    for event in ordered:
        if event.type != "tool.started":
            continue
        if len(steps) >= max_steps:
            break
        data = event.data or {}
        end = (completed.get(data.get("call_id")).data or {}) if data.get("call_id") in completed else None
        if end is None:
            status = "may_have_run" if event.turn_id in finished else "running"
        else:
            status = "ok" if end.get("ok") is not False else "failed"
        value = data.get("input")
        kind = kind_of(data.get("name"))
        replay, reason = replay_hint(kind, status, value)
        shown_input, full_chars = _clip(value, input_chars)
        shown_output, output_chars = _clip((end or {}).get("output") or "")
        step = {
            "seq": event.seq, "turn_id": event.turn_id, "call_id": data.get("call_id"), "name": data.get("name"),
            "kind": kind, "summary": redact_secrets(str(data.get("summary") or ""))[0][:300],
            "input": shown_input, "input_chars": full_chars, "output": shown_output, "output_chars": output_chars,
            "output_truncated": bool((end or {}).get("truncated")), "status": status,
            "dialect": dialect_of(value) if kind == "shell" else None,
            "approval": None, "replay": replay, "replay_reason": reason,
        }
        steps.append(step)
        raw_inputs[event.seq] = _text(value)
    # An approval belongs to the latest unmatched call of the same tool and input in the same turn.
    unlinked: list[dict] = []
    for event in ordered:
        if event.type != "approval.requested":
            continue
        data = event.data or {}
        wanted = _text(data.get("input"))
        match = next((s for s in reversed(steps)
                      if s["turn_id"] == event.turn_id and s["name"] == data.get("tool") and s["approval"] is None
                      and s["seq"] < event.seq and raw_inputs[s["seq"]] == wanted), None)
        outcome = resolved.get(data.get("approval_id")) or "pending"
        if match is not None:
            match["approval"] = outcome
        else:
            unlinked.append({"seq": event.seq, "turn_id": event.turn_id, "tool": data.get("tool"), "status": outcome})
    counts: dict[str, int] = {"steps": len(steps)}
    for step in steps:
        counts[step["replay"]] = counts.get(step["replay"], 0) + 1
    return {"steps": steps, "unlinked_approvals": unlinked, "counts": counts, "truncated": len(steps) >= max_steps}


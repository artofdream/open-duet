"""A review-first workflow draft built from one finished turn's trace.

Nothing is saved and nothing runs. The draft is what a person reviews before a
later step stores it: which steps would repeat exactly, which the agent would
have to redo, and what was left out and why.

Rules, all on already-redacted text:
- Failed, read-only, may-have-run and native-desktop steps are left out (counted, never silently dropped).
- A step whose stored input was cut short, or had a secret removed, cannot repeat exactly: it becomes an
  "ai" step, because running a clipped command or a command with a hole in it would do something else.
- The conversation's own workspace folder becomes `{{workspace}}`, so a replay in another folder does not
  point at the old one.
- The host OS and shell dialect are recorded, so a replay can warn when the target differs.
- Typed values: a quoted text, URL or file name from the request that a step used word for word is offered as a
  possible input (`inputs`). Nothing is replaced until the person ticks it (see workflow_inputs).
"""

import re
import sys

from app.services import thread_store as store
from app.services import workflow_inputs
from app.services.agent_memory import redact_secrets
from app.services.run_trace import build_trace

DRAFT_INPUT_CHARS = 16_000
OUTCOME_CHARS = 300
WORKSPACE_TOKEN = "{{workspace}}"
_LEFT_OUT = ("skip", "unrecorded")
_REDACTED = "[redacted]"
# How an approval can end other than with a person (or a saved rule) allowing it.
_NOT_APPROVED = frozenset({"denied", "expired", "cancelled", "pending"})


def _path_pattern(path: str) -> re.Pattern | None:
    parts = [p for p in re.split(r"[\\/]+", path.strip()) if p]
    if not parts:
        return None
    lead = r"[\\/]+" if path.startswith(("/", "\\")) else ""
    return re.compile(lead + r"[\\/]+".join(re.escape(p) for p in parts) + r"(?=[\\/\s\"']|$)", re.I)


def _rewrite(value, patterns: list[re.Pattern]):
    if isinstance(value, str):
        for pattern in patterns:
            value = pattern.sub(WORKSPACE_TOKEN, value)
        return value
    if isinstance(value, dict):
        return {k: _rewrite(v, patterns) for k, v in value.items()}
    if isinstance(value, list):
        return [_rewrite(v, patterns) for v in value]
    return value


def _quality(counts: dict[str, int]) -> tuple[str, str]:
    exact, ai, review = counts.get("exact", 0), counts.get("ai", 0), counts.get("review", 0)
    total = exact + ai + review
    if total == 0:
        return "empty", "Nothing here can be repeated."
    if ai + review == 0:
        return "exact", "Repeats exactly" if total > 1 else "Repeats exactly (1 step)"
    handed = ai + review
    return "partial", f"{handed} of {total} step{'s' if total != 1 else ''} handed to the agent"


def build_draft(
    events,
    *,
    turn,
    thread,
    workspaces: list[str] = (),
    finished_turns=(),
    host_os: str | None = None,
) -> dict:
    """The draft for `turn` of `thread`. `events` are that turn's stored events."""
    trace = build_trace(events, finished_turns=finished_turns, input_chars=DRAFT_INPUT_CHARS)
    patterns = [p for p in (_path_pattern(w) for w in sorted(set(workspaces), key=len, reverse=True) if w) if p]
    steps: list[dict] = []
    left_out: dict[str, int] = {}
    for step in trace["steps"]:
        if step["replay"] in _LEFT_OUT:
            reason = step["replay_reason"] or step["replay"]
            left_out[reason] = left_out.get(reason, 0) + 1
            continue
        replay, reason = step["replay"], step["replay_reason"]
        value = step["input"]
        if replay == "exact" and step["input_chars"] > DRAFT_INPUT_CHARS:
            replay, reason = "ai", "input_too_long"
        elif replay == "exact" and _REDACTED in (value if isinstance(value, str) else repr(value)):
            replay, reason = "ai", "secret_removed"
        steps.append({
            "index": len(steps),
            "kind": step["kind"],
            "name": step["name"],
            "summary": _rewrite(step["summary"], patterns),
            "input": _rewrite(value, patterns),
            "dialect": step["dialect"],
            "approval": step["approval"],
            "replay": replay,
            "replay_reason": reason,
            # Review steps start unchecked: a person decides. The rest start checked.
            "included": replay != "review",
        })
    counts: dict[str, int] = {}
    for step in steps:
        counts[step["replay"]] = counts.get(step["replay"], 0) + 1
    quality, label = _quality(counts)
    outcome = redact_secrets(" ".join((turn.result or "").split()))[0][:OUTCOME_CHARS]
    warnings: list[str] = []
    if trace["truncated"]:
        warnings.append("The turn had more steps than the draft keeps; later steps are missing.")
    if any(s["replay_reason"] == "secret_removed" for s in steps):
        warnings.append("A secret was removed from a step, so that step is handed to the agent.")
    if any(s["approval"] in _NOT_APPROVED for s in steps):
        warnings.append("Some steps were not approved when they ran. Every replayed step asks again.")
    offered = workflow_inputs.offer(redact_secrets(turn.prompt_text or "")[0], steps)
    return {
        "thread_id": thread.id,
        "turn_id": turn.id,
        "provider": thread.provider,
        "host_os": host_os or sys.platform,
        "dialects": sorted({s["dialect"] for s in steps if s["dialect"]}),
        "request": redact_secrets(" ".join((turn.prompt_text or "").split()))[0][:OUTCOME_CHARS],
        "outcome": outcome,
        "inputs": offered,
        "steps": steps,
        "left_out": left_out,
        "quality": quality,
        "quality_label": label,
        "warnings": warnings,
    }


class DraftError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status, self.code, self.message = status, code, message


async def load_draft(rt, thread, turn_id: int | None, workspaces: list[str]) -> dict:
    """The draft for a turn of a thread (the newest turn when `turn_id` is None)."""
    async with rt.session() as db:
        turns = await store.list_turns(db, thread.id)
        turn = turns[-1] if turn_id is None and turns else next((t for t in turns if t.id == turn_id), None)
        if turn is None:
            raise DraftError(404, "turn_not_found", "Turn not found")
        if turn.status != "succeeded":
            raise DraftError(409, "turn_not_finished", "Only a finished, successful turn can become a recorded run.")
        events = await store.list_trace_events(db, thread.id, turn.id)
    return build_draft(events, turn=turn, thread=thread, workspaces=workspaces, finished_turns={turn.id})


def select_steps(draft: dict, included: list[int]) -> dict:
    """The draft with only the steps the person kept. Only indexes the draft itself offered count."""
    wanted = set(included)
    offered = {s["index"] for s in draft["steps"]}
    if wanted - offered:
        raise DraftError(422, "invalid_steps", "One of the chosen steps is not in this draft.")
    kept = [dict(s, index=i, included=True)
            for i, s in enumerate(s for s in draft["steps"] if s["index"] in wanted)]
    if not kept:
        raise DraftError(422, "no_steps", "Choose at least one step.")
    counts: dict[str, int] = {}
    for step in kept:
        counts[step["replay"]] = counts.get(step["replay"], 0) + 1
    quality, label = _quality(counts)
    still_used = [dict(i, steps=workflow_inputs.steps_using(i["example"], kept)) for i in draft["inputs"]]
    still_used = [i for i in still_used if i["steps"]]
    return dict(draft, steps=kept, inputs=still_used, quality=quality, quality_label=label,
                dialects=sorted({s["dialect"] for s in kept if s["dialect"]}),
                deselected=len(draft["steps"]) - len(kept))


def apply_inputs(draft: dict, chosen: list[dict]) -> dict:
    """The draft with the chosen inputs turned into `{{name}}` blanks. `chosen` is `[{id, name}]`."""
    problem = workflow_inputs.check_names(chosen)
    if problem:
        raise DraftError(422, "invalid_inputs", problem)
    try:
        steps, saved = workflow_inputs.apply(draft["steps"], draft["inputs"], chosen)
    except ValueError:
        raise DraftError(422, "invalid_inputs", "One of the chosen inputs is not offered for these steps.") from None
    return dict(draft, steps=steps, inputs=saved)

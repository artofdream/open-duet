"""Response shapes for the run trace (services/run_trace.py)."""

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel

Replay = Literal["exact", "ai", "skip", "unrecorded", "review"]
Status = Literal["ok", "failed", "may_have_run", "running"]


class TraceStep(BaseModel):
    seq: int
    turn_id: int | None
    call_id: str | None
    name: str | None
    kind: str
    summary: str
    # Redacted, then clipped to a preview; the `*_chars` fields give the full length.
    input: Any
    input_chars: int
    output: Any
    output_chars: int
    output_truncated: bool
    status: Status
    dialect: Literal["posix", "powershell"] | None
    approval: str | None
    replay: Replay
    replay_reason: str | None


class TraceApproval(BaseModel):
    seq: int
    turn_id: int | None
    tool: str | None
    status: str


class TraceTurn(BaseModel):
    id: int
    seq: int
    status: str
    model: str | None
    error_code: str | None
    started_at: datetime
    finished_at: datetime | None
    usage: dict | None


class TraceResponse(BaseModel):
    thread_id: int
    # The turn shown (the newest unless one was asked for) and every turn, so a page can switch.
    turn_id: int | None
    turns: list[TraceTurn]
    steps: list[TraceStep]
    unlinked_approvals: list[TraceApproval]
    counts: dict[str, int]
    truncated: bool


class DraftStep(BaseModel):
    index: int
    kind: str
    name: str | None
    summary: str
    input: Any
    dialect: Literal["posix", "powershell"] | None
    approval: str | None
    replay: Replay
    replay_reason: str | None
    included: bool


class DraftInput(BaseModel):
    """A value from the request that a step used word for word. Offered, never applied until the person ticks it."""

    id: str
    kind: Literal["text", "url", "file"]
    example: str
    label: str
    # `index` of every draft step that holds the value.
    steps: list[int]


class WorkflowDraft(BaseModel):
    """A reviewable draft built from one finished turn. Nothing is saved."""

    thread_id: int
    turn_id: int
    provider: str
    host_os: str
    dialects: list[str]
    request: str
    outcome: str
    inputs: list[DraftInput]
    steps: list[DraftStep]
    left_out: dict[str, int]
    quality: Literal["exact", "partial", "empty"]
    quality_label: str
    warnings: list[str]

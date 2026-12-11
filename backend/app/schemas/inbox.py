"""Schemas for the unified Approval Inbox API."""

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


InboxTab = Literal["needs-you", "info", "done"]
InboxKind = Literal["ask", "message", "result", "notice"]
InboxGroup = Literal["for_you", "activity"]
InboxReason = Literal[
    "approval",
    "asked",
    "mentioned",
    "replied",
    "messaged",
    "notice",
    "finished",
    "shared",
]


class InboxOrigin(BaseModel):
    thread_id: int | None = None
    thread_title: str | None = None
    agent_id: int | None = None
    agent_name: str | None = None
    room_id: int | None = None
    routine_id: int | None = None
    run_id: int | None = None
    work_item_id: int | None = None
    job_id: int | None = None


class InboxApprovalDetail(BaseModel):
    approval_id: str
    tool: str
    approval_kind: str | None = None
    summary: str | None = None
    input: dict = Field(default_factory=dict)
    command: str | None = None
    can_always_allow: bool = False
    held_reason: str | None = None
    status: str = "pending"


class InboxQuestionDetail(BaseModel):
    source: Literal["work_item", "agent_job", "thread"]
    prompt: str
    options: list[str] = Field(default_factory=list)
    allow_custom: bool = True
    multi_select: bool = False


class InboxRow(BaseModel):
    id: str
    kind: InboxKind
    tab: InboxTab
    group: InboxGroup
    reason: InboxReason
    from_name: str
    from_agent_id: int | None = None
    headline: str
    text: str
    at: datetime
    unread: bool = False
    replies: bool = False
    outcome: str | None = None
    origin: InboxOrigin = Field(default_factory=InboxOrigin)
    approval: InboxApprovalDetail | None = None
    question: InboxQuestionDetail | None = None


class InboxCounts(BaseModel):
    for_you: int = 0
    needs_you: int = 0
    activity_unread: int = 0
    active_running: int = 0
    total_done: int = 0


class InboxThreadSummary(BaseModel):
    id: int
    title: str | None = None
    agent_id: int | None = None
    agent_name: str | None = None
    kind: str = "chat"
    room_id: int | None = None
    pinned: bool = False
    session_state: str = "new"
    is_working: bool = False
    is_waiting: bool = False
    waiting_kind: str | None = None
    pending_approvals_count: int = 0
    waiting_for_teammates: bool = False
    open_asks_count: int = 0
    has_unread: bool = False
    updated_at: datetime


class InboxFixItem(BaseModel):
    key: str
    kind: str
    title: str
    detail: str | None = None
    thread_id: int | None = None
    routine_id: int | None = None
    work_item_id: int | None = None
    source: str | None = None
    href: str | None = None


class InboxViewResponse(BaseModel):
    rows: list[InboxRow] = Field(default_factory=list)
    counts: InboxCounts = Field(default_factory=InboxCounts)
    active_threads: list[InboxThreadSummary] = Field(default_factory=list)
    pinned_threads: list[InboxThreadSummary] = Field(default_factory=list)
    finished_threads: list[InboxThreadSummary] = Field(default_factory=list)
    fixes: list[InboxFixItem] = Field(default_factory=list)


class InboxContextMessage(BaseModel):
    role: Literal["user", "assistant", "tool", "approval"]
    text: str
    at: datetime | None = None


class InboxApproveRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    decision: Literal["allow", "deny"]
    remember: bool = False


class InboxApproveResponse(BaseModel):
    decision: Literal["allow", "deny"]
    rule_id: int | None = None
    remember_error: str | None = None


class InboxReplyRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    text: str = Field(min_length=1, max_length=20_000)


class InboxReplyResponse(BaseModel):
    ok: bool = True
    thread_id: int | None = None
    settled: bool = True

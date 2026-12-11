from datetime import date, datetime
from typing import Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, field_validator

Priority = Literal["low", "normal", "high", "urgent"]
ExecutionMode = Literal["manual", "auto_dispatch"]
BoardMove = Literal["cancel", "reopen", "release", "done", "answer"]


class WorkFields(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: str = Field(min_length=1, max_length=240)
    description: str = Field(default="", max_length=50000)
    priority: Priority = "normal"
    due_date: date | None = None
    due_at: AwareDatetime | None = None
    timezone: str = "UTC"
    agent_id: int | None = Field(default=None, gt=0)
    team_id: int | None = Field(default=None, gt=0)
    thread_id: int | None = Field(default=None, gt=0)
    room_id: int | None = Field(default=None, gt=0)
    needs_ids: list[int] = Field(default_factory=list, max_length=10)
    labels: dict[str, str] = Field(default_factory=dict)
    execution_mode: ExecutionMode = "manual"
    approval_mode: Literal["ask", "accept_edits", "approve_for_me", "plan", "full_access"] = "ask"

    @field_validator("title")
    @classmethod
    def clean_title(cls, value):
        if not value.strip():
            raise ValueError("Give the task a title")
        return value.strip()

    @field_validator("timezone")
    @classmethod
    def valid_zone(cls, value):
        try:
            ZoneInfo(value)
        except (ZoneInfoNotFoundError, ValueError):
            raise ValueError("Choose a valid IANA timezone") from None
        return value


class WorkCreate(WorkFields):
    board_id: int = Field(gt=0)
    column_id: int = Field(gt=0)


class WorkUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revision: int = Field(ge=1)
    title: str | None = None
    description: str | None = None
    priority: Priority | None = None
    due_date: date | None = None
    due_at: AwareDatetime | None = None
    timezone: str | None = None
    agent_id: int | None = Field(default=None, gt=0)
    team_id: int | None = Field(default=None, gt=0)
    thread_id: int | None = Field(default=None, gt=0)
    room_id: int | None = Field(default=None, gt=0)
    needs_ids: list[int] | None = Field(default=None, max_length=10)
    labels: dict[str, str] | None = None
    execution_mode: ExecutionMode | None = None
    approval_mode: Literal["ask", "accept_edits", "approve_for_me", "plan", "full_access"] | None = None
    column_id: int | None = Field(default=None, gt=0)
    archived: bool | None = None


class WorkMoveRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revision: int = Field(ge=1)
    move: BoardMove
    result: str | None = Field(default=None, max_length=2000)
    answer: str | None = Field(default=None, max_length=4000)


class WorkResponse(WorkFields):
    model_config = ConfigDict(from_attributes=True)
    id: int
    board_id: int
    column_id: int
    position: int
    revision: int
    archived: bool
    completed_at: datetime | None
    created_at: datetime
    updated_at: datetime
    holder_agent_id: int | None = None
    holder_since: datetime | None = None
    attempts: int = 0
    question_text: str | None = None
    question_asked_at: datetime | None = None
    later_at: datetime | None = None
    later_note: str | None = None
    later_count: int = 0
    result_text: str | None = None
    created_by_kind: str = "person"
    created_by_id: str | None = None
    blocked_by_titles: list[str] = Field(default_factory=list)
    pending_approvals_count: int = 0
    execution_state: str | None = None
    execution_thread_id: int | None = None
    execution_attempt: int | None = None


class ColumnResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    key: str
    name: str
    position: int


class BoardResponse(BaseModel):
    id: int
    name: str
    columns: list[ColumnResponse]


class WorkRunCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revision: int = Field(ge=1)
    idempotency_key: str = Field(min_length=16, max_length=128)
    agent_id: int = Field(gt=0)
    prompt: str = Field(min_length=1, max_length=20_000)
    approval_mode: Literal["ask", "accept_edits", "approve_for_me", "plan", "full_access"] = "ask"
    scheduled_for: AwareDatetime | None = None


class WorkRunResponse(BaseModel):
    id: int
    work_item_id: int
    attempt: int
    routine_id: int
    run_id: int | None
    agent_id: int
    prompt: str
    approval_mode: str
    state: str
    scheduled_for: datetime | None
    thread_id: int | None
    result: str | None
    error: str | None
    started_at: datetime | None
    finished_at: datetime | None
    created_at: datetime


class WorkEventResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    receipt_id: int | None
    kind: str
    actor: str
    detail: str | None
    created_at: datetime

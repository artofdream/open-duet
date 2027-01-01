from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.schemas.computer import ComputerSummary
from app.schemas.screen_pick import ScreenPick


class ThreadCreateRequest(BaseModel):
    # An engine id from GET /api/v1/engines; an unknown one is a 422.
    provider: str = Field(default="claude", min_length=1, max_length=64)
    # What the person asked for; omitted means the engine's default. Checked
    # against the engine (422 `unknown_model`).
    model: str | None = Field(default=None, max_length=200)
    effort: str | None = Field(default=None, max_length=64)
    # Omitted: set from the first prompt.
    title: str | None = Field(default=None, max_length=200)
    # Start the conversation from a named agent: its workspace (or its own
    # folder under the default root) is pinned, and each message uses its
    # current instructions and approval mode. The provider defaults to the
    # agent's engine; an explicit provider overrides it for this conversation.
    agent_id: int | None = None
    pinned: bool = False
    folder_id: str | None = Field(default=None, max_length=64)


class ThreadUpdateRequest(BaseModel):
    """Rename, archive, pin, move to a folder, close, snooze and/or change the model or reasoning effort.
    Send at least one field. `model` takes an explicit null to follow the agent's model (on the same
    engine), otherwise the engine default. Set provider to select an engine. `effort` takes an explicit null to use the
    model's default reasoning effort."""

    title: str | None = Field(default=None, max_length=200)
    archived: bool | None = None
    pinned: bool | None = None
    folder_id: str | None = Field(default=None, max_length=64)
    closed: bool | None = None
    snoozed_until: datetime | None = None
    model: str | None = Field(default=None, max_length=200)
    effort: str | None = Field(default=None, max_length=64)

    provider: str | None = Field(default=None, min_length=1, max_length=64)

    @field_validator("title")
    @classmethod
    def _title_not_blank(cls, value: str | None) -> str | None:
        if value is None:
            return None
        value = value.strip()
        if not value:
            raise ValueError("title must not be blank")
        return value

    @model_validator(mode="after")
    def _something_to_change(self):
        if "provider" in self.model_fields_set:
            if self.provider is None or self.model_fields_set - {"provider", "model", "effort"}:
                raise ValueError("an engine selection accepts only provider, model and effort")
            return self
        if (
            self.title is None
            and self.archived is None
            and self.pinned is None
            and self.closed is None
            and "folder_id" not in self.model_fields_set
            and "snoozed_until" not in self.model_fields_set
            and "model" not in self.model_fields_set
            and "effort" not in self.model_fields_set
        ):
            raise ValueError("send a title, archived, pinned, folder_id, closed, snoozed_until, model, effort, or several")
        for non_null in ("pinned", "closed", "archived"):
            if non_null in self.model_fields_set and getattr(self, non_null) is None:
                raise ValueError(f"{non_null} cannot be null")
        return self


class ThreadBulkDeleteRequest(BaseModel):
    thread_ids: list[int] = Field(min_length=1, max_length=200)
    scope: Literal["all", "closed"] = "all"


class ThreadBulkDeleteResponse(BaseModel):
    deleted_ids: list[int]
    busy_ids: list[int]
    missing_ids: list[int]
    not_closed_ids: list[int]


class ThreadResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    title: str | None
    provider: str
    model: str | None
    effort: str | None = None
    workspace_path: str | None = None
    # The agent this conversation was started from; null if none, or if it
    # was deleted.
    agent_id: int | None = None
    # The computer this conversation's turns run their tools in (its agent's),
    # or null when they run on this machine.
    kind: str = "chat"
    room_id: int | None = None
    job_id: int | None = None
    # The conversation this one was branched from, if any.
    branched_from_thread_id: int | None = None
    computer: ComputerSummary | None = None
    # new | active | broken | none. `broken` means a resume failed and the
    # session must be reset before the thread can take another message.
    session_state: str
    # The seq of the thread's newest stored event.
    last_seq: int
    last_read_seq: int = 0
    pinned: bool = False
    folder_id: str | None = None
    closed_at: datetime | None = None
    snoozed_until: datetime | None = None
    archived_at: datetime | None
    created_at: datetime
    updated_at: datetime
    is_working: bool = False
    is_waiting: bool = False
    waiting_kind: str | None = None
    pending_approvals_count: int = 0
    waiting_for_teammates: bool = False
    open_asks_count: int = 0
    has_unread: bool = False
    active_turn_started_at: datetime | None = None


class TurnResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    seq: int
    prompt_text: str
    # running | succeeded | failed | cancelled | interrupted
    status: str
    # Machine-readable cause, for example session_resume_failed, timeout.
    error_code: str | None
    error: str | None
    result: str | None
    model: str | None
    usage: dict | None
    # Who started it: person, routine, outside, peer; null for older turns.
    origin: str | None = None
    # The member who sent it, when one did; null for older turns, routines and the owner's own
    # sessions from before people existed.
    person_id: int | None = None
    person_label: str | None = None
    started_at: datetime
    finished_at: datetime | None


class ThreadDetailResponse(ThreadResponse):
    turns: list[TurnResponse]
    # The turn that is running now, if any.
    active_turn_id: int | None = None


class WorkflowReplayRequest(BaseModel):
    """Run one of the agent's saved workflows with this message. Values for its inputs, by name; a missing one
    uses the example saved with it. Never applied unless named here, and only when the workflow is switched on."""

    name: str = Field(max_length=48)
    inputs: dict[str, str] = Field(default_factory=dict, max_length=32)


class TurnCreateRequest(BaseModel):
    prompt_text: str = Field(min_length=1, max_length=100_000)
    # Ids from POST /threads/{id}/attachments (docs/EVERYDAY.md), at most 8.
    attachment_ids: list[str] = Field(default_factory=list, max_length=8)
    # Names of the agent's saved skills the person chose for this message
    # (docs/SKILLS.md), at most 3. Never applied unless named here.
    skills: list[str] = Field(default_factory=list, max_length=3)
    # Where the person pointed on their own screen (Point and ask). Its `picture` must be one of `attachment_ids`.
    screen_pick: ScreenPick | None = None
    workflow: WorkflowReplayRequest | None = None

    @field_validator("prompt_text")
    @classmethod
    def _not_blank(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("prompt_text must not be blank")
        return value


class ThreadBranchRequest(BaseModel):
    """Branch from one past message: `turn_id` is the turn to branch from,
    `prompt_text` is an optional edited/new message to send immediately, and
    `inclusive` keeps `turn_id` itself in the copied history."""

    turn_id: int
    prompt_text: str | None = Field(default=None, max_length=100_000)
    inclusive: bool = False

    @field_validator("prompt_text")
    @classmethod
    def _not_blank(cls, value: str | None) -> str | None:
        if value is not None and not value.strip():
            raise ValueError("prompt_text must not be blank")
        return value


class TurnSteerRequest(BaseModel):
    text: str = Field(min_length=1, max_length=100_000)

    @field_validator("text")
    @classmethod
    def _not_blank(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("text must not be blank")
        return value


class TurnSteerResponse(BaseModel):
    status: Literal["steered"] = "steered"
    turn_id: int


class EventResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    seq: int
    type: str
    turn_id: int | None
    data: dict
    created_at: datetime


class EventsPageResponse(BaseModel):
    events: list[EventResponse]
    # Pass this as `after` to read on.
    next_after: int
    has_more: bool


class ApprovalResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    thread_id: int
    turn_id: int
    # The provider's own tool name, the exact input the call will run with, and
    # a one-line label.
    tool: str
    input: dict
    summary: str | None
    # command | file_write | file_read | network | other: for rendering.
    kind: str | None
    # pending | allowed | denied | expired | cancelled
    status: str
    created_at: datetime
    decided_at: datetime | None
    # The member who answered it, when one did.
    decided_by_label: str | None = None


class StopResponse(BaseModel):
    # The turn was told to stop; its end (`turn.cancelled`) arrives as an event.
    status: Literal["stopping"] = "stopping"
    turn_id: int


class ApprovalAnswerRequest(BaseModel):
    decision: Literal["allow", "deny"]
    # With an allow on a Bash call: also always allow this exact command from
    # now on (see /api/v1/approval-rules). Ignored for a deny or other tools.
    remember: bool = False


class ApprovalAnswerResponse(BaseModel):
    status: Literal["recorded"] = "recorded"
    decision: Literal["allow", "deny"]
    # With `remember`: the saved rule (DELETE /api/v1/approval-rules/{id}
    # undoes it), or null with `remember_error` saying why it was allowed this
    # once only (a credential, the safety floor, no folder, ...).
    rule_id: int | None = None
    remember_error: str | None = None

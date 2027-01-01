from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

ScheduleKind = Literal["cron", "weekdays", "interval", "once", "manual", "limit_reset"]
ApprovalMode = Literal["ask", "accept_edits", "approve_for_me", "plan", "full_access"]
ComputerOverride = Literal["local", "vm", "cloud", "browser"]
DeliveryMode = Literal["run", "post"]
OverlapPolicy = Literal["skip", "queue"]


class ConnectedAppGrant(BaseModel):
    model_config = ConfigDict(extra="forbid")
    tool: str
    account_id: str = Field(min_length=1, max_length=200, pattern=r"^[A-Za-z0-9_-]+$")

    @field_validator("tool")
    @classmethod
    def routine_tool(cls, value):
        from app.composio_tools import BY_NAME, ROUTINE_WRITE_TOOLS
        tool = BY_NAME.get(value)
        if tool is None or (tool.kind != "read" and value not in ROUTINE_WRITE_TOOLS):
            raise ValueError("Select a read action or a supported routine write action")
        return value


class AppEventQuiet(BaseModel):
    """Hours during which new events do not start a run; delivery waits until the window ends."""
    model_config = ConfigDict(extra="forbid", populate_by_name=True)
    from_: str = Field(alias="from", pattern=r"^([01]\d|2[0-3]):[0-5]\d$")
    to: str = Field(pattern=r"^([01]\d|2[0-3]):[0-5]\d$")

    @model_validator(mode="before")
    @classmethod
    def accept_start_end_alias(cls, data):
        if isinstance(data, dict) and "from" not in data and "from_" not in data and ("start" in data or "end" in data):
            mapped = dict(data)
            if "start" in mapped:
                mapped["from"] = mapped.pop("start")
            if "end" in mapped:
                mapped["to"] = mapped.pop("end")
            return mapped
        return data

    @field_validator("to")
    @classmethod
    def different(cls, value, info):
        if info.data.get("from_") == value:
            raise ValueError("Quiet hours need two different times.")
        return value


class AppEventConfig(BaseModel):
    """A routine's optional app-event wake trigger (Gmail and connected apps)."""
    model_config = ConfigDict(extra="forbid")
    app: str = Field(default="gmail", min_length=2, max_length=40, pattern=r"^[a-z0-9_-]+$")
    slug: str | None = Field(default=None, min_length=3, max_length=80, pattern=r"^[A-Z0-9_]+$")
    event_name: str | None = Field(default=None, max_length=120)
    account_id: str = Field(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9_-]+$")
    # Optional search query (for example Gmail `label:support`).
    query: str = Field(default="", max_length=200)
    debounce_minutes: int = Field(default=5, ge=1, le=60)
    max_runs_per_day: int = Field(default=12, ge=1, le=48)
    quiet: AppEventQuiet | None = None
    delivery: Literal["instant", "poll"] | None = None
    config: dict | None = None
    filter: dict[str, str] | None = None

    @field_validator("query")
    @classmethod
    def plain_query(cls, value):
        if any(ord(ch) < 32 or ord(ch) == 127 for ch in value):
            raise ValueError("The filter search must be plain text.")
        return value.strip()

    def stored(self) -> dict:
        return self.model_dump(by_alias=True, exclude_none=True, exclude_unset=False)


class AppEventStatus(BaseModel):
    """What the routine editor shows about the new-mail trigger. Counts only; never an id, a sender or text."""
    state: str = "off"  # off, active, paused or error
    last_event_at: datetime | None = None
    last_error: str | None = None
    today: dict[str, int] = Field(default_factory=dict)
    can_receive: bool = False
    reason: str | None = None   # why this install cannot receive events, as a code
    message: str | None = None  # the same, in plain words


def validate_draft_grants(grants: list[ConnectedAppGrant]) -> None:
    """A checked reply workflow has exactly one mailbox and no other writes."""
    draft = "gmail_prepare_checked_reply"
    if not any(g.tool == draft for g in grants):
        return
    from app.composio_tools import BY_NAME
    tools = {g.tool for g in grants}
    if (len({g.account_id for g in grants}) != 1
            or not {"gmail_fetch_message", "gmail_get_profile"}.issubset(tools)
            or any(g.tool != draft and (g.tool not in BY_NAME or BY_NAME[g.tool].app != "gmail" or BY_NAME[g.tool].kind != "read") for g in grants)):
        raise ValueError("A checked reply requires Read a message and View account profile from one Gmail account, with no other writes or apps.")


def is_shadow(grants) -> bool:
    """Whether grants make a routine a shadow run (BL-173): it records how it ranks mail or adds its own labels."""
    from app.composio_tools import LABEL_APPLY, TRIAGE_MARK
    return any(g.tool in (TRIAGE_MARK, LABEL_APPLY) for g in grants)


def validate_shadow_grants(grants: list[ConnectedAppGrant]) -> None:
    """A shadow run works in one Gmail account and only reads mail, records how it ranks it, and adds labels under
    Worker/. A routine holding `gmail_triage_mark` or `gmail_apply_worker_label` therefore holds no other app, no
    sending, no drafting and no other change (a change tool of any kind except the label tool). Exact grants are all
    a routine ever gets, so anything not named here is refused at dispatch too (composio_bridge.execute_routine)."""
    if not is_shadow(grants):
        return
    from app.composio_tools import BY_NAME, LABEL_APPLY
    if (len({g.account_id for g in grants}) != 1
            or any(g.tool not in BY_NAME or BY_NAME[g.tool].app != "gmail"
                   or (BY_NAME[g.tool].kind != "read" and g.tool != LABEL_APPLY) for g in grants)):
        raise ValueError("A shadow run uses one Gmail account and only reads mail, records how it ranks it and adds its own "
                         "labels under Worker/: no other app, and no sending, drafting or other changes.")


class RoutineCreateRequest(BaseModel):
    agent_id: int
    uninterrupted_access: bool = False
    never_wait: bool = True
    connected_app_grants: list[ConnectedAppGrant] = Field(default_factory=list, max_length=50)
    name: str = Field(min_length=1, max_length=80)
    prompt: str = Field(min_length=1, max_length=20_000)
    schedule_kind: ScheduleKind = "manual"
    schedule_spec: dict = Field(default_factory=dict)
    timezone: str = Field(default="UTC", min_length=1, max_length=64)
    paused: bool = False
    run_limit_minutes: int = 30
    approval_mode: ApprovalMode = "ask"
    approval_timeout_minutes: int = 30
    catch_up_minutes: int = 60
    quiet_reporting: bool = False
    retry_limit: int = 0
    retry_delay_minutes: int = 5
    duration_minutes: int = Field(default=30, ge=5, le=240)
    computer: ComputerOverride | None = None
    model_override: str | None = Field(default=None, max_length=200)
    effort_override: str | None = Field(default=None, max_length=64)
    same_conversation: bool = False
    results_thread_id: int | None = None
    delivery_mode: DeliveryMode = "run"
    group_id: int | None = None
    overlap_policy: OverlapPolicy = "skip"
    run_on_startup: bool = False
    max_runs: int | None = Field(default=None, ge=1, le=10_000)
    expires_at: datetime | None = None
    quiet_window: AppEventQuiet | None = None
    webhook_event_types: list[str] = Field(default_factory=list, max_length=20)
    webhook_payload_filter: dict[str, str] = Field(default_factory=dict)
    webhook_max_pending: int = Field(default=3, ge=1, le=50)
    app_event: AppEventConfig | None = None


class RoutineUpdateRequest(BaseModel):
    uninterrupted_access: bool | None = None
    never_wait: bool | None = None
    connected_app_grants: list[ConnectedAppGrant] | None = Field(default=None, max_length=50)
    agent_id: int | None = None
    name: str | None = Field(default=None, min_length=1, max_length=80)
    prompt: str | None = Field(default=None, min_length=1, max_length=20_000)
    schedule_kind: ScheduleKind | None = None
    schedule_spec: dict | None = None
    timezone: str | None = Field(default=None, min_length=1, max_length=64)
    run_limit_minutes: int | None = None
    approval_mode: ApprovalMode | None = None
    approval_timeout_minutes: int | None = None
    catch_up_minutes: int | None = None
    quiet_reporting: bool | None = None
    retry_limit: int | None = None
    retry_delay_minutes: int | None = None
    duration_minutes: int | None = Field(default=None, ge=5, le=240)
    computer: ComputerOverride | None = None
    model_override: str | None = Field(default=None, max_length=200)
    effort_override: str | None = Field(default=None, max_length=64)
    same_conversation: bool | None = None
    results_thread_id: int | None = None
    delivery_mode: DeliveryMode | None = None
    group_id: int | None = None
    overlap_policy: OverlapPolicy | None = None
    run_on_startup: bool | None = None
    max_runs: int | None = Field(default=None, ge=1, le=10_000)
    expires_at: datetime | None = None
    quiet_window: AppEventQuiet | None = None
    webhook_event_types: list[str] | None = Field(default=None, max_length=20)
    webhook_payload_filter: dict[str, str] | None = None
    webhook_max_pending: int | None = Field(default=None, ge=1, le=50)
    # Present and null switches the app-event wake off; absent leaves it alone.
    app_event: AppEventConfig | None = None


class SchedulePreviewRequest(BaseModel):
    schedule_kind: ScheduleKind
    schedule_spec: dict = Field(default_factory=dict)
    timezone: str = Field(default="UTC", min_length=1, max_length=64)


class SchedulePreviewResponse(BaseModel):
    summary: str
    next_dates: list[datetime]


class RoutineAppActionResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    tool: str
    account_id: str
    status: str
    code: str | None
    result: dict | None
    created_at: datetime


class RoutineRunResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    routine_id: int
    uninterrupted_access: bool = False
    connected_app_grants: list[ConnectedAppGrant] = Field(default_factory=list)
    trigger: str
    state: str
    scheduled_for: datetime | None
    prompt: str | None = None
    thread_id: int | None
    turn_id: int | None
    outcome: str | None = None
    outcome_details: dict | None = None
    result: str | None
    error: str | None
    waiting_since: datetime | None
    waited_seconds: int
    attempt: int = 1
    retry_of: int | None = None
    started_at: datetime | None
    finished_at: datetime | None
    seen_at: datetime | None = None
    trigger_payload: dict | None = None
    created_at: datetime


class RoutineResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    agent_id: int
    uninterrupted_access: bool = False
    connected_app_grants: list[ConnectedAppGrant] = Field(default_factory=list)
    name: str
    prompt: str
    schedule_kind: str
    schedule_spec: dict
    timezone: str
    paused: bool
    paused_reason: str | None
    next_run_at: datetime | None
    run_limit_minutes: int
    approval_mode: str
    approval_timeout_minutes: int
    never_wait: bool = False
    catch_up_minutes: int
    quiet_reporting: bool = False
    retry_limit: int = 0
    retry_delay_minutes: int = 5
    duration_minutes: int = 30
    computer: str | None = None
    model_override: str | None = None
    effort_override: str | None = None
    same_conversation: bool = False
    results_thread_id: int | None = None
    delivery_mode: str = "run"
    group_id: int | None = None
    overlap_policy: str = "skip"
    run_on_startup: bool = False
    max_runs: int | None = None
    expires_at: datetime | None = None
    quiet_window: dict | None = None
    webhook_event_types: list[str] = Field(default_factory=list)
    webhook_payload_filter: dict[str, str] = Field(default_factory=dict)
    webhook_max_pending: int = 3
    webhook_delivery_count: int = 0
    failure_streak: int = 0
    skipped_runs: int = 0
    last_skipped_at: datetime | None = None
    last_run_at: datetime | None
    created_at: datetime
    updated_at: datetime
    # Derived for the client.
    summary: str = ""
    status: Literal["on", "off", "done"] = "on"
    next_dates: list[datetime] = Field(default_factory=list)
    webhook_enabled: bool = False
    webhook_hmac_enabled: bool = False
    webhook_path: str | None = None
    latest_run: RoutineRunResponse | None = None
    # The app-event trigger: its setting and how it is doing.
    app_event: dict | None = None
    app_event_status: AppEventStatus | None = None


class WebhookAttemptResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    routine_id: int
    outcome: str
    status_code: int
    event_name: str | None = None
    delivery_id: str | None = None
    preview: str | None = None
    reason: str | None = None
    run_id: int | None = None
    thread_id: int | None = None
    created_at: datetime


class BulkPauseRequest(BaseModel):
    routine_ids: list[int] = Field(min_length=1, max_length=200)
    paused: bool


class BulkPauseResponse(BaseModel):
    updated: list[RoutineResponse]
    skipped: list[dict]


class RoutineMoveRequest(BaseModel):
    target_at: datetime
    original_at: datetime | None = None


class WebhookTestRequest(BaseModel):
    payload: str = "{}"
    content_type: str = "application/json"
    event_name: str | None = None


class RoutineCalendarEventResponse(BaseModel):
    id: str
    kind: Literal["routine", "run", "call"]
    routine_id: int | None = None
    call_id: int | None = None
    agent_id: int | None = None
    agent_ids: list[int] = Field(default_factory=list)
    title: str
    at: datetime
    duration_minutes: int = 30
    paused: bool = False
    schedule_kind: str = "manual"
    trigger_kind: str = "schedule"
    state: str
    thread_id: int | None = None
    room_id: int | None = None
    work_item_id: int | None = None


class RoutineCalendarResponse(BaseModel):
    events: list[RoutineCalendarEventResponse]
    warnings: list[str]


class WebhookSecretResponse(BaseModel):
    routine: RoutineResponse
    # Shown once: only its hash is stored.
    secret: str
    path: str


class WebhookHmacResponse(BaseModel):
    routine: RoutineResponse
    hmac_secret: str


class RoutineRunNowRequest(BaseModel):
    payload: str | None = Field(default=None, max_length=256_000)
    content_type: str | None = Field(default=None, max_length=120)
    event_name: str | None = Field(default=None, max_length=80)
    override_prompt: str | None = Field(default=None, max_length=20_000)


class LimitResetWindowResponse(BaseModel):
    name: str
    left_percent: int
    used_percent: int
    resets_at: datetime | None = None


class LimitResetEngineResponse(BaseModel):
    engine: str
    name: str
    tone: str | None = None
    primary_left_percent: int | None = None
    resets_at: datetime | None = None
    due_before_reset: int = 0
    windows: list[LimitResetWindowResponse] = Field(default_factory=list)


class LimitResetMoveRequest(BaseModel):
    routine_id: int = Field(ge=1)
    engine: str | None = Field(default=None, max_length=64)
    reset_at: datetime | None = None


class RoutineImportRequest(BaseModel):
    agent_id: int
    documents: list[dict] = Field(min_length=1, max_length=50)


class NotificationResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    kind: str
    title: str
    body: str | None
    routine_id: int | None
    run_id: int | None
    thread_id: int | None
    read_at: datetime | None
    created_at: datetime


class UnreadCountResponse(BaseModel):
    unread: int


class WaitingApproval(BaseModel):
    id: str
    tool: str
    summary: str | None = None
    kind: str | None = None
    input: dict = Field(default_factory=dict)
    created_at: datetime


class WaitingRoutineRun(BaseModel):
    """A routine run paused on a question, for the agent's own chat. Answers go
    through the existing thread approval route, using `thread_id`."""

    run_id: int
    routine_id: int
    routine_name: str
    thread_id: int
    waiting_since: datetime | None
    approval_timeout_minutes: int
    approvals: list[WaitingApproval]

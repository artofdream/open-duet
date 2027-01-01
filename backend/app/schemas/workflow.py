import re
from datetime import datetime
from typing import Annotated, Any, Literal, Union

from pydantic import BaseModel, ConfigDict, Field, field_serializer, field_validator, model_validator

StepType = Literal["action", "llm", "agent", "condition", "approval", "end"]
PortName = Literal["out", "true", "false", "approve", "reject"]
TargetPortType = Literal["text", "image", "file"]
ApprovalMode = Literal["ask", "accept_edits", "approve_for_me", "plan", "full_access"]
ConditionOperator = Literal[
    "contains",
    "not_contains",
    "equals",
    "not_equals",
    "matches_regex",
    "is_empty",
    "is_not_empty",
]


def _clean_optional_str(value: Any) -> Any:
    if isinstance(value, str):
        stripped = value.strip()
        return stripped or None
    return value


class WorkflowEdge(BaseModel):
    model_config = ConfigDict(extra="ignore")
    port: PortName = "out"
    target_step_id: str = Field(min_length=1, max_length=64)
    target_port: TargetPortType = "text"


class BaseStep(BaseModel):
    model_config = ConfigDict(extra="allow")
    id: str = Field(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")
    name: str = Field(min_length=1, max_length=100)
    x: float | None = None
    y: float | None = None
    width: float | None = None
    height: float | None = None
    target_port: TargetPortType | None = None
    if_true_target_port: TargetPortType | None = None
    if_false_target_port: TargetPortType | None = None
    on_approve_target_port: TargetPortType | None = None
    on_reject_target_port: TargetPortType | None = None
    edges: list[WorkflowEdge] | None = None


class ActionStep(BaseStep):
    type: Literal["action"] = "action"
    agent_id: int | None = None
    prompt: str = Field(default="", max_length=20_000)
    provider: str | None = Field(default=None, min_length=1, max_length=64)
    model: str | None = None
    effort: str | None = None
    approval_mode: ApprovalMode = "ask"
    next_step_id: str | None = None

    @field_validator("provider", "model", "effort", mode="before")
    @classmethod
    def normalize_optional_fields(cls, value: Any) -> Any:
        return _clean_optional_str(value)


class LLMStep(BaseStep):
    type: Literal["llm"] = "llm"
    prompt: str = Field(default="", max_length=20_000)
    provider: str | None = Field(default=None, min_length=1, max_length=64)
    model: str | None = None
    effort: str | None = None
    system_prompt: str | None = None
    agent_id: int | None = None
    approval_mode: ApprovalMode = "ask"
    next_step_id: str | None = None

    @field_validator("provider", "model", "effort", mode="before")
    @classmethod
    def normalize_optional_fields(cls, value: Any) -> Any:
        return _clean_optional_str(value)


class AgentStep(BaseStep):
    type: Literal["agent"] = "agent"
    agent_id: int | None = None
    prompt: str = Field(default="", max_length=20_000)
    provider: str | None = Field(default=None, min_length=1, max_length=64)
    model: str | None = None
    effort: str | None = None
    approval_mode: ApprovalMode = "ask"
    next_step_id: str | None = None

    @field_validator("provider", "model", "effort", mode="before")
    @classmethod
    def normalize_optional_fields(cls, value: Any) -> Any:
        return _clean_optional_str(value)


class ConditionStep(BaseStep):
    type: Literal["condition"] = "condition"
    rule: str | None = Field(default=None, max_length=20_000)
    provider: str | None = Field(default=None, min_length=1, max_length=64)
    model: str | None = None
    effort: str | None = None
    target: str = Field(default="", max_length=200)
    operator: ConditionOperator = "contains"
    value: str = ""
    if_true: str | None = None
    if_false: str | None = None

    @field_validator("provider", "model", "effort", mode="before")
    @classmethod
    def normalize_optional_fields(cls, value: Any) -> Any:
        return _clean_optional_str(value)


class ApprovalStep(BaseStep):
    type: Literal["approval"] = "approval"
    prompt: str = Field(default="", max_length=2_000)
    timeout_minutes: int = Field(default=60, ge=1, le=10_080)
    on_approve: str | None = None
    on_reject: str | None = None


class EndStep(BaseStep):
    type: Literal["end"] = "end"
    status: Literal["completed", "failed"] = "completed"
    message: str = Field(default="", max_length=2_000)


class NoteStep(BaseStep):
    type: Literal["note"] = "note"
    prompt: str = Field(default="", max_length=20_000)
    text: str | None = None
    color: str | None = "yellow"
    tone: str | None = "yellow"
    ink: str | None = "ink"
    font: str | None = "sans"
    size: str | int | None = "18"
    align: str | None = "start"
    bold: bool | None = False
    next_step_id: str | None = None


class ShapeStep(BaseStep):
    type: Literal["shape"] = "shape"
    shape: str | None = "rectangle"
    color: str | None = "ink"
    text: str | None = ""
    prompt: str = Field(default="", max_length=20_000)
    next_step_id: str | None = None


class SectionStep(BaseStep):
    type: Literal["section"] = "section"
    color: str | None = "zinc"
    description: str | None = None
    next_step_id: str | None = None


class TextStep(BaseStep):
    type: Literal["text"] = "text"
    text: str = Field(default="", max_length=10_000)
    font_size: str | None = "medium"
    color: str | None = "zinc"
    next_step_id: str | None = None


class TriggerStep(BaseStep):
    type: Literal["trigger"] = "trigger"
    trigger_type: Literal["manual", "schedule", "webhook", "message"] = "manual"
    schedule_kind: Literal["daily", "hourly", "weekly", "monthly", "cron"] = "daily"
    schedule_days: str | None = "every_day"
    schedule_time: str | None = Field(default="09:00", pattern=r"^([01]\d|2[0-3]):([0-5]\d)$")
    schedule_hours: int | None = Field(default=1, ge=1, le=168)
    schedule_cron: str | None = "0 9 * * 1-5"
    schedule_timezone: str | None = Field(default=None, max_length=100)
    webhook_url: str | None = None
    webhook_secret: str | None = None
    message_keyword: str | None = None
    next_step_id: str | None = None


WorkflowStep = Annotated[
    Union[
        ActionStep,
        LLMStep,
        AgentStep,
        ConditionStep,
        ApprovalStep,
        EndStep,
        NoteStep,
        ShapeStep,
        SectionStep,
        TextStep,
        TriggerStep,
    ],
    Field(discriminator="type"),
]


class WorkflowCreateRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    name: str = Field(min_length=1, max_length=100)
    description: str | None = Field(default=None, max_length=1_000)
    trigger_type: Literal["manual", "schedule", "webhook"] = "manual"
    trigger_spec: dict[str, Any] = Field(default_factory=dict)
    steps: list[WorkflowStep] = Field(default_factory=list, max_length=300)
    paused: bool = False

    @model_validator(mode="after")
    def validate_graph(self):
        validate_workflow_graph([step.model_dump() for step in self.steps])
        return self


class WorkflowUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    name: str | None = Field(default=None, min_length=1, max_length=100)
    description: str | None = Field(default=None, max_length=1_000)
    trigger_type: Literal["manual", "schedule", "webhook"] | None = None
    trigger_spec: dict[str, Any] | None = None
    steps: list[WorkflowStep] | None = Field(default=None, max_length=300)
    paused: bool | None = None

    @model_validator(mode="after")
    def validate_graph(self):
        if self.steps is not None:
            validate_workflow_graph([step.model_dump() for step in self.steps])
        return self


def step_outgoing_edges(step: dict[str, Any]) -> list[dict[str, str]]:
    """Return deduplicated outgoing edges combining scalar port fields and `edges`."""
    edges: list[dict[str, str]] = []
    seen: set[tuple[str, str, str]] = set()

    def add(port: str, target_id: Any, target_port: Any) -> None:
        if not isinstance(target_id, str) or not target_id.strip():
            return
        tport = target_port if target_port in ("text", "image", "file") else "text"
        key = (port, target_id, tport)
        if key in seen:
            return
        seen.add(key)
        edges.append({"port": port, "target_step_id": target_id, "target_port": tport})

    step_type = step.get("type")
    if step_type == "condition":
        add("true", step.get("if_true"), step.get("if_true_target_port"))
        add("false", step.get("if_false"), step.get("if_false_target_port"))
    elif step_type == "approval":
        add("approve", step.get("on_approve"), step.get("on_approve_target_port"))
        add("reject", step.get("on_reject"), step.get("on_reject_target_port"))
    else:
        add("out", step.get("next_step_id"), step.get("target_port"))

    for entry in step.get("edges") or []:
        if isinstance(entry, dict):
            port = entry.get("port") or "out"
            if port in ("out", "true", "false", "approve", "reject"):
                add(port, entry.get("target_step_id"), entry.get("target_port"))
    return edges


def validate_workflow_graph(steps: list[dict[str, Any]]) -> None:
    """Reject graph shapes the executor cannot run deterministically."""
    by_id: dict[str, dict[str, Any]] = {}
    for step in steps:
        step_id = step["id"]
        if step_id in by_id:
            raise ValueError(f"Workflow step ID '{step_id}' is duplicated")
        by_id[step_id] = step

    triggers = [step for step in steps if step.get("type") == "trigger"]
    if len(triggers) > 1:
        raise ValueError("A workflow can have only one trigger step")

    references: dict[str, list[str]] = {}
    for step in steps:
        step_id = step["id"]
        if step.get("type") == "condition" and step.get("operator") == "matches_regex":
            try:
                re.compile(step.get("value", ""))
            except re.error as exc:
                raise ValueError(f"Condition '{step_id}' has an invalid regular expression: {exc}") from None
        references[step_id] = [edge["target_step_id"] for edge in step_outgoing_edges(step)]
        for target in references[step_id]:
            if target not in by_id:
                raise ValueError(f"Workflow step '{step_id}' points to missing step '{target}'")
        for value in step.values():
            if not isinstance(value, str):
                continue
            for match in re.finditer(r"{{\s*steps\.([A-Za-z0-9_-]+)(?:\.[\w-]+)*\s*}}", value):
                referenced_step = match.group(1)
                if referenced_step not in by_id:
                    raise ValueError(
                        f"Workflow step '{step_id}' uses output from missing step '{referenced_step}'"
                    )
        target_path = step.get("target")
        if isinstance(target_path, str) and target_path.startswith("steps."):
            referenced_step = target_path[len("steps."):].split(".", 1)[0]
            if referenced_step not in by_id:
                raise ValueError(
                    f"Workflow step '{step_id}' checks output from missing step '{referenced_step}'"
                )

    if triggers:
        trigger_id = triggers[0]["id"]
        incoming = [
            source for source, targets in references.items()
            if source != trigger_id and trigger_id in targets
        ]
        if incoming:
            raise ValueError("The trigger step must be an entry point, not a destination")

class WorkflowResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    owner_id: str
    name: str
    description: str | None
    trigger_type: str
    trigger_spec: dict[str, Any]
    steps: list[dict[str, Any]]
    paused: bool
    created_at: datetime
    updated_at: datetime

    @field_serializer("steps")
    def hide_retired_webhook_secrets(self, steps: list[dict[str, Any]]) -> list[dict[str, Any]]:
        return [
            {key: value for key, value in step.items() if key != "webhook_secret"}
            for step in steps
        ]

    @field_serializer("trigger_spec")
    def hide_webhook_secret_hashes(self, spec: dict[str, Any]) -> dict[str, Any]:
        return {key: value for key, value in spec.items() if key not in {"webhook_secret_hashes", "webhook_secret"}}


class WorkflowRunCreateRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    input: dict[str, Any] = Field(default_factory=dict)
    background: bool = False


class WorkflowApprovalDecisionRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    decision: Literal["approve", "reject"]
    notes: str | None = Field(default=None, max_length=1_000)


class WorkflowRunResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    workflow_id: int
    owner_id: str
    trigger: str
    status: str
    current_step_id: str | None
    context: dict[str, Any]
    step_states: dict[str, Any]
    pending_approval: dict[str, Any] | None
    error: str | None
    started_at: datetime
    finished_at: datetime | None
    created_at: datetime
    updated_at: datetime


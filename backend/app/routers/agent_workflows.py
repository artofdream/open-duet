"""An agent's saved workflows: list, read, save a reviewed draft, Undo, delete.

A workflow is a recorded list of steps, saved switched off. Nothing here runs
one. Saving rebuilds the draft from the stored events on the server, so the
page cannot add a step that was never recorded: it only chooses which of the
draft's steps to keep. Same local access check as the skills router.

Errors carry `{"detail": {"error_code": "...", "message": "..."}}`."""

from datetime import datetime
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from app.routers.agents import _agent_or_404, get_runtime
from app.schemas.trace import DraftStep
from app.services import agent_workflows as workflows
from app.services import local_claude_runner, workflow_draft, workflow_runs
from app.services import thread_store as store
from app.services.local_access_policy import require_local_access
from app.services.thread_runtime import ThreadRuntime

router = APIRouter(
    prefix="/agents/{agent_id}/workflows",
    tags=["Agent workflows"],
    dependencies=[Depends(require_local_access)],
)


class WorkflowSummary(BaseModel):
    name: str
    description: str
    enabled: bool
    source: str
    quality: str
    quality_label: str
    steps: int
    bytes: int
    updated_at: datetime | None


class WorkflowResponse(BaseModel):
    name: str
    description: str
    enabled: bool
    source: str
    quality: str
    quality_label: str
    provider: str
    host_os: str
    dialects: list[str]
    request: str
    outcome: str
    inputs: list[dict]
    warnings: list[str]
    steps: list[DraftStep]
    created_at: str
    revision: str


class InputChoice(BaseModel):
    # An input the draft offered, and the name its blank gets: `{{name}}` in the saved steps.
    id: str = Field(max_length=16)
    name: str = Field(max_length=64)


class WorkflowSaveRequest(BaseModel):
    thread_id: int = Field(gt=0)
    turn_id: int = Field(gt=0)
    description: str = Field(max_length=2000)
    # The indexes of the draft's steps to keep (the page's checkboxes).
    included: list[int] = Field(max_length=2000)
    # The offered inputs the person ticked. Nothing becomes an input unless it is listed here.
    inputs: list[InputChoice] = Field(default_factory=list, max_length=32)
    reviewed: bool


class WorkflowEnabledRequest(BaseModel):
    enabled: bool


class RunStepResult(BaseModel):
    index: int
    result: str


class WorkflowRunSummary(BaseModel):
    thread_id: int
    turn_id: int | None
    status: str
    started_at: datetime | None
    values: dict
    revision: str | None
    # followed | deviated | incomplete | unverified | running: how the run compares with the recording.
    verdict: str
    steps: list[RunStepResult]
    extra: int


class WorkflowUndoRequest(BaseModel):
    revision: str = Field(max_length=128)


def _http(exc) -> HTTPException:
    return HTTPException(status_code=exc.status, detail={"error_code": exc.code, "message": exc.message})


def _response(w: workflows.Workflow) -> WorkflowResponse:
    return WorkflowResponse(
        name=w.name, description=w.description, enabled=w.enabled, source=w.source, quality=w.quality,
        quality_label=w.quality_label, provider=w.provider, host_os=w.host_os, dialects=w.dialects,
        request=w.request, outcome=w.outcome, inputs=w.inputs, warnings=w.warnings,
        steps=[DraftStep(**{k: s.get(k) for k in DraftStep.model_fields}) for s in w.steps],
        created_at=w.created_at, revision=w.revision,
    )


@router.get("", response_model=list[WorkflowSummary])
async def list_workflows(agent_id: int, rt: ThreadRuntime = Depends(get_runtime)):
    await _agent_or_404(rt, agent_id)
    try:
        return [
            WorkflowSummary(
                name=w.name, description=w.description, enabled=w.enabled, source=w.source, quality=w.quality,
                quality_label=w.quality_label, steps=len(w.steps), bytes=w.bytes, updated_at=w.updated_at,
            )
            for w in workflows.list_workflows(agent_id)
        ]
    except workflows.WorkflowError as exc:
        raise _http(exc) from None


@router.post("/{name}", response_model=WorkflowResponse, status_code=201)
async def save_workflow(
    agent_id: int, name: str, payload: WorkflowSaveRequest, rt: ThreadRuntime = Depends(get_runtime)
):
    """Save the chosen steps of a finished turn as a new workflow, switched off. The response holds the
    receipt (`revision`) that Undo needs."""
    await _agent_or_404(rt, agent_id)
    try:
        workflows.check_name(name)
        if not payload.reviewed:
            raise workflows.WorkflowError(422, "workflow_review_required", "Review the steps before saving.")
        async with rt.session() as db:
            thread = await store.get_thread(db, payload.thread_id)
        if thread is None or thread.owner_id != rt.owner_id or thread.agent_id != agent_id or thread.kind != "chat":
            raise workflows.WorkflowError(404, "workflow_source_not_found", "No such source conversation for this agent.")
        spaces = [thread.workspace_path or "", str(local_claude_runner.workspace_dir())]
        try:
            draft = await workflow_draft.load_draft(rt, thread, payload.turn_id, spaces)
            draft = workflow_draft.select_steps(draft, payload.included)
            draft = workflow_draft.apply_inputs(draft, [c.model_dump() for c in payload.inputs])
        except workflow_draft.DraftError as exc:
            raise workflows.WorkflowError(exc.status, exc.code, exc.message) from None
        saved = workflows.create_workflow(
            agent_id, name, payload.description, draft,
            source=f"{workflows.SOURCE_PREFIX}{payload.thread_id}:{payload.turn_id}",
        )
        return _response(saved)
    except workflows.WorkflowError as exc:
        raise _http(exc) from None


@router.put("/{name}/enabled", response_model=WorkflowSummary)
async def set_enabled(
    agent_id: int, name: str, payload: WorkflowEnabledRequest, rt: ThreadRuntime = Depends(get_runtime)
):
    """Switch a workflow on or off. It is saved off and cannot run until a person switches it on."""
    await _agent_or_404(rt, agent_id)
    try:
        w = workflows.set_enabled(agent_id, name, payload.enabled)
    except workflows.WorkflowError as exc:
        raise _http(exc) from None
    return WorkflowSummary(
        name=w.name, description=w.description, enabled=w.enabled, source=w.source, quality=w.quality,
        quality_label=w.quality_label, steps=len(w.steps), bytes=w.bytes, updated_at=w.updated_at,
    )


@router.get("/{name}/runs", response_model=list[WorkflowRunSummary])
async def list_runs(agent_id: int, name: str, rt: ThreadRuntime = Depends(get_runtime)):
    """The latest runs of this workflow, newest first, each compared with the recording."""
    await _agent_or_404(rt, agent_id)
    try:
        workflows.check_name(name)
    except workflows.WorkflowError as exc:
        raise _http(exc) from None
    async with rt.session() as db:
        return await workflow_runs.list_runs(db, owner_id=rt.owner_id, agent_id=agent_id, name=name)


@router.post("/{name}/undo", status_code=204)
async def undo_workflow(
    agent_id: int, name: str, payload: WorkflowUndoRequest, rt: ThreadRuntime = Depends(get_runtime)
):
    """Remove only the unchanged creation named by the saved receipt."""
    await _agent_or_404(rt, agent_id)
    try:
        workflows.undo_workflow(agent_id, name, payload.revision)
    except workflows.WorkflowError as exc:
        raise _http(exc) from None


@router.get("/{name}", response_model=WorkflowResponse)
async def read_workflow(agent_id: int, name: str, rt: ThreadRuntime = Depends(get_runtime)):
    await _agent_or_404(rt, agent_id)
    try:
        workflows.check_name(name)
        return _response(workflows.read_workflow(agent_id, name))
    except workflows.WorkflowError as exc:
        raise _http(exc) from None


@router.delete("/{name}", status_code=204)
async def delete_workflow(agent_id: int, name: str, rt: ThreadRuntime = Depends(get_runtime)):
    await _agent_or_404(rt, agent_id)
    try:
        workflows.delete_workflow(agent_id, name)
    except workflows.WorkflowError as exc:
        raise _http(exc) from None

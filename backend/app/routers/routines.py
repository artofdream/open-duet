"""Routines and the notification feed (docs/ROUTINES.md).

A routine runs a local agent, so the local access check covers the whole
router, as for threads and agents. Webhook deliveries arrive elsewhere
(app/routers/hooks.py), authenticated by the routine's own secret.

Errors a client acts on carry a machine-readable code:
`{"detail": {"error_code": "...", "message": "..."}}`.
"""

from datetime import UTC, datetime, timedelta

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import AwareDatetime

from app.auth.middleware import principal_of
from app.core.config import settings
from app.schemas.routine import (
    AppEventStatus,
    BulkPauseRequest,
    BulkPauseResponse,
    LimitResetEngineResponse,
    LimitResetMoveRequest,
    NotificationResponse,
    RoutineAppActionResponse,
    RoutineCalendarResponse,
    RoutineCreateRequest,
    RoutineImportRequest,
    RoutineMoveRequest,
    RoutineResponse,
    RoutineRunNowRequest,
    RoutineRunResponse,
    RoutineUpdateRequest,
    SchedulePreviewRequest,
    SchedulePreviewResponse,
    UnreadCountResponse,
    WaitingApproval,
    WaitingRoutineRun,
    WebhookAttemptResponse,
    WebhookHmacResponse,
    WebhookSecretResponse,
    WebhookTestRequest,
)
from app.services import app_events, notification_feed
from app.services import routine_calendar_service
from app.services import routine_events
from app.services import routine_schedule as schedules
from app.services import routine_service as service
from app.services.local_access_policy import require_local_access
from app.db import tenant_schema

router = APIRouter(tags=["Routines"], dependencies=[Depends(require_local_access)])


def _error(status_code: int, code: str, message: str) -> HTTPException:
    return HTTPException(status_code=status_code, detail={"error_code": code, "message": message})


def _not_found() -> HTTPException:
    return _error(404, "routine_not_found", "Routine not found")


def _invalid(exc: service.InvalidRoutine) -> HTTPException:
    return _error(422, exc.code, str(exc))


async def _validated_grants(db, owner_id, agent_id, grants):
    """Only the person-facing editor can assign grants; imports/chat omit them."""
    from app import composio_tools
    from app.db.models import Agent
    from app.services import composio_service
    from app.services.composio_bridge import accounts_for, apps_for, make_client

    if grants is None:
        raise _error(422, "invalid_app_grant", "Use an empty list to switch app access off.")
    if not grants:
        return []
    from app.schemas.routine import validate_draft_grants, validate_shadow_grants
    try:
        validate_draft_grants(grants)
        validate_shadow_grants(grants)
    except ValueError as exc:
        raise _error(422, "invalid_app_grant", str(exc)) from None
    tools = [g.tool for g in grants]
    if len(set(tools)) != len(tools):
        raise _error(422, "invalid_app_grant", "Choose only one account per action.")
    agent = await db.get(Agent, agent_id)
    if agent is None or agent.owner_id != owner_id or agent.archived_at is not None:
        raise _error(422, "invalid_app_grant", "Choose an available agent.")
    scopes = apps_for(agent.connector_scopes)
    account_scopes = accounts_for(agent.connector_account_scopes)
    try:
        accounts = await composio_service.accounts(db, owner_id, make_client)
    except composio_service.UserError as exc:
        raise _error(exc.status, exc.code, exc.message) from None
    for grant in grants:
        tool = composio_tools.BY_NAME.get(grant.tool)
        if tool is None or (tool.kind != "read" and grant.tool not in composio_tools.ROUTINE_WRITE_TOOLS) or not composio_tools.allows(scopes.get(tool.app), tool.kind):
            raise _error(422, "invalid_app_grant", "The agent must have access to this action's app.")
        if grant.account_id not in account_scopes.get(tool.app, []):
            raise _error(422, "invalid_app_grant", "The agent must be allowed to use this exact connected account.")
        if not any(a.id == grant.account_id and a.toolkit == tool.app and a.status == "ACTIVE" for a in accounts):
            raise _error(422, "invalid_app_grant", "Select an active connected account for each action.")
    return [g.model_dump() for g in grants]


def _app_event_error(exc: app_events.AppEventError) -> HTTPException:
    return _error(exc.status, exc.code, exc.message)


def _composio_factory():
    """Looked up when used, so a test can replace composio_bridge.make_client."""
    from app.services import composio_bridge
    return lambda key: composio_bridge.make_client(key)


async def _enriched(db, response: RoutineResponse, routine) -> RoutineResponse:
    """The new-mail trigger's status, for a routine that has one."""
    if routine.app_event is None:
        return response
    return response.model_copy(update={"app_event_status": AppEventStatus.model_validate(await app_events.status_for(db, routine))})


def _routine_status(routine, now: datetime) -> str:
    if routine.schedule_kind == "once":
        try:
            if schedules.next_after("once", routine.schedule_spec, routine.timezone, now) is None:
                return "done"
        except (schedules.InvalidSchedule, KeyError, ValueError):
            return "done"
    return "off" if routine.paused else "on"


def _describe(routine, latest=None, now: datetime | None = None) -> RoutineResponse:
    now = now or datetime.now(UTC)
    response = RoutineResponse.model_validate(routine)
    try:
        summary = schedules.summary(routine.schedule_kind, routine.schedule_spec, routine.timezone)
        dates = schedules.next_dates(routine.schedule_kind, routine.schedule_spec, routine.timezone, now)
    except (schedules.InvalidSchedule, KeyError, ValueError):
        summary, dates = "Schedule cannot be read", []
    return response.model_copy(update={
        "summary": summary,
        "next_dates": dates,
        "status": _routine_status(routine, now),
        "webhook_enabled": routine.webhook_secret_hash is not None,
        "webhook_hmac_enabled": bool(getattr(routine, "webhook_hmac_secret_hash", None) and getattr(routine, "webhook_hmac_secret_enc", None)),
        "webhook_path": _hook_path(routine.id) if routine.webhook_secret_hash is not None else None,
        "latest_run": RoutineRunResponse.model_validate(latest) if latest is not None else None,
    })


async def _one(db, routine) -> RoutineResponse:
    latest = (await service.latest_runs(db, [routine.id])).get(routine.id)
    return await _enriched(db, _describe(routine, latest), routine)


def _hook_path(routine_id: int) -> str:
    """The address to give a sender. In a hosted deployment it names the account (routers/hooks.py).
    A configured SUPARAGENT_WEBHOOK_BASE wins and makes the address absolute."""
    if settings.SUPARAGENT_WEBHOOK_BASE:
        return f"{settings.SUPARAGENT_WEBHOOK_BASE.rstrip('/')}/{routine_id}"
    tenant = tenant_schema.current_tenant()
    return f"/hooks/t/{tenant[2:]}/{routine_id}" if tenant else f"/hooks/{routine_id}"


def _limited_device(request: Request) -> bool:
    """For the routes a `manage` device reaches (auth/policy.py): True for a paired device without admin.
    A signed-in member holds the same scope but has no routines (docs/AUTH.md), so is refused."""
    principal = principal_of(request.scope)
    if principal is None or principal.is_admin:
        return False
    if principal.permissions is not None:
        raise _error(403, "scope_denied", "Routines need an admin.")
    return True


def _without_inputs(run) -> RoutineRunResponse:
    """A run without its prompt and trigger payload, which can carry what a webhook or event delivered."""
    return RoutineRunResponse.model_validate(run).model_copy(update={"prompt": None, "trigger_payload": None})


@router.get("/routines", response_model=list[RoutineResponse])
async def list_routines(
    agent_id: int | None = Query(default=None, ge=1),
    paused: bool | None = Query(default=None),
    trigger_kind: str | None = Query(default=None),
    q: str | None = Query(default=None),
    sch: service.RoutineScheduler = Depends(service.get_scheduler),
    limited: bool = Depends(_limited_device),
):
    async with sch.session() as db:
        routines = await service.list_routines(
            db, sch.owner_id, agent_id=agent_id, paused=paused, trigger_kind=trigger_kind, q=q
        )
        latest = await service.latest_runs(db, [r.id for r in routines])
        now = datetime.now(UTC)
        return [await _enriched(db, _describe(r, latest.get(r.id), now), r) for r in routines]


@router.post("/routines", response_model=RoutineResponse, status_code=201)
async def create_routine(payload: RoutineCreateRequest, sch: service.RoutineScheduler = Depends(service.get_scheduler)):
    async with sch.session() as db:
        try:
            grants = ([grant.model_dump() for grant in payload.connected_app_grants] if payload.uninterrupted_access else
                      await _validated_grants(db, sch.owner_id, payload.agent_id, payload.connected_app_grants))
            routine = await service.create_routine(db, sch.owner_id, payload.model_dump(), commit=False)
            routine.connected_app_grants = grants
            routine.uninterrupted_access = payload.uninterrupted_access
            await db.commit()
            await db.refresh(routine)
        except service.InvalidRoutine as exc:
            raise _invalid(exc) from None
        if payload.app_event is not None:
            try:
                await app_events.apply(db, sch.owner_id, routine, payload.app_event.stored(), _composio_factory())
            except app_events.AppEventError as exc:
                # A routine that was asked to wake on mail and cannot is not created half-way.
                await service.delete_routine(db, sch.owner_id, routine.id)
                raise _app_event_error(exc) from None
            await db.refresh(routine)
        return await _one(db, routine)


@router.get("/routines/app-event/readiness")
async def app_event_readiness(sch: service.RoutineScheduler = Depends(service.get_scheduler)):
    """Whether this install can wake a routine on app events, for the editor to show before anything is switched on."""
    from app.services import composio_service
    async with sch.session() as db:
        configured = await composio_service.configured(db, sch.owner_id)
    problem = app_events.endpoint_problem()
    return {"composio_configured": configured, "can_receive": problem is None,
            "reason": problem[0] if problem else None, "message": problem[1] if problem else None}


@router.get("/routines/app-event/events")
async def app_event_catalog(
    agent_id: int = Query(..., ge=1),
    sch: service.RoutineScheduler = Depends(service.get_scheduler),
):
    async with sch.session() as db:
        try:
            items = await app_events.list_available_triggers(db, sch.owner_id, agent_id, _composio_factory())
        except app_events.AppEventError as exc:
            raise _app_event_error(exc) from None
    return {"events": items}


@router.get("/routines/calendar", response_model=RoutineCalendarResponse)
async def routines_calendar(
    start: AwareDatetime,
    end: AwareDatetime,
    agent_id: int | None = Query(default=None, ge=1),
    include_paused: bool = Query(default=True),
    kind: str | None = Query(default=None),
    trigger_kind: str | None = Query(default=None),
    sch: service.RoutineScheduler = Depends(service.get_scheduler),
):
    if end <= start or end - start > timedelta(days=62):
        raise _error(422, "invalid_window", "Choose a calendar window of at most 62 days.")
    async with sch.session() as db:
        return await routine_calendar_service.build_calendar(
            db,
            sch.owner_id,
            start,
            end,
            agent_id=agent_id,
            include_paused=include_paused,
            kind=kind,
            trigger_kind=trigger_kind,
        )


@router.post("/routines/bulk-pause", response_model=BulkPauseResponse)
async def bulk_pause_routines(
    payload: BulkPauseRequest, sch: service.RoutineScheduler = Depends(service.get_scheduler)
):
    async with sch.session() as db:
        res = await service.bulk_pause_resume(db, sch.owner_id, payload.routine_ids, payload.paused)
        if res["updated"]:
            now = datetime.now(UTC)
            latest = await service.latest_runs(db, [r.id for r in res["updated"]])
            updated = []
            for r in res["updated"]:
                if r.app_event is not None:
                    await app_events.set_paused(db, sch.owner_id, r, payload.paused, _composio_factory())
                updated.append(await _enriched(db, _describe(r, latest.get(r.id), now), r))
            return BulkPauseResponse(updated=updated, skipped=res["skipped"])
        return BulkPauseResponse(updated=[], skipped=res["skipped"])


@router.post("/routines/runs/seen-all", status_code=204)
async def mark_all_runs_seen(
    routine_id: int | None = Query(default=None, ge=1),
    sch: service.RoutineScheduler = Depends(service.get_scheduler),
):
    async with sch.session() as db:
        await service.mark_all_runs_seen(db, sch.owner_id, routine_id=routine_id)
    return Response(status_code=204)


@router.post("/routines/runs/{run_id}/seen", status_code=204)
async def mark_run_seen(run_id: int, sch: service.RoutineScheduler = Depends(service.get_scheduler)):
    async with sch.session() as db:
        await service.mark_run_seen(db, sch.owner_id, run_id)
    return Response(status_code=204)


@router.post("/routines/preview", response_model=SchedulePreviewResponse)
async def preview_schedule(payload: SchedulePreviewRequest):
    now = datetime.now(UTC)
    try:
        spec = schedules.normalize(payload.schedule_kind, payload.schedule_spec, payload.timezone, now=now)
        if payload.schedule_kind == "once" and schedules.next_after("once", spec, payload.timezone, now) is None:
            raise schedules.InvalidSchedule("That date and time has already passed.")
        return SchedulePreviewResponse(
            summary=schedules.summary(payload.schedule_kind, spec, payload.timezone),
            next_dates=schedules.next_dates(payload.schedule_kind, spec, payload.timezone, now),
        )
    except schedules.InvalidSchedule as exc:
        raise _error(422, "invalid_schedule", str(exc)) from None


@router.post("/routines/import", response_model=list[RoutineResponse], status_code=201)
async def import_routines(payload: RoutineImportRequest, sch: service.RoutineScheduler = Depends(service.get_scheduler)):
    created = []
    async with sch.session() as db:
        for document in payload.documents:
            try:
                created.append(await service.import_document(db, sch.owner_id, payload.agent_id, document))
            except service.InvalidRoutine as exc:
                raise _invalid(exc) from None
    return [_describe(r) for r in created]


@router.get("/routines/runs", response_model=list[RoutineRunResponse])
async def recent_runs(
    routine_id: int | None = Query(default=None, ge=1),
    agent_id: int | None = Query(default=None, ge=1),
    state: str | None = Query(default=None),
    trigger: str | None = Query(default=None),
    start: AwareDatetime | None = Query(default=None),
    end: AwareDatetime | None = Query(default=None),
    limit: int = Query(50, ge=1, le=500),
    offset: int = Query(0, ge=0),
    sch: service.RoutineScheduler = Depends(service.get_scheduler),
):
    async with sch.session() as db:
        return await service.list_runs(
            db,
            sch.owner_id,
            routine_id=routine_id,
            agent_id=agent_id,
            state=state,
            trigger=trigger,
            start=start,
            end=end,
            limit=limit,
            offset=offset,
        )


@router.get("/routines/waiting", response_model=list[WaitingRoutineRun])
async def waiting_runs(agent_id: int = Query(..., ge=1), sch: service.RoutineScheduler = Depends(service.get_scheduler)):
    """Routine runs of one agent that are waiting for an answer, so its chat can show the question."""
    async with sch.session() as db:
        found = await service.waiting_for_agent(db, sch.owner_id, agent_id)
    return [
        WaitingRoutineRun(
            run_id=run.id, routine_id=routine.id, routine_name=routine.name, thread_id=run.thread_id,
            waiting_since=run.waiting_since, approval_timeout_minutes=routine.approval_timeout_minutes,
            approvals=[WaitingApproval(id=a.id, tool=a.tool, summary=a.summary, kind=a.kind, input=a.input or {}, created_at=a.created_at) for a in approvals],
        )
        for routine, run, approvals in found
    ]


@router.get("/routines/stream")
async def stream_routine_events(sch: service.RoutineScheduler = Depends(service.get_scheduler)):
    """Server-sent events stream for live Automations, Runs, Webhooks, and Calendar Call updates."""
    return StreamingResponse(
        routine_events.stream_frames(sch.owner_id),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"},
    )


@router.get("/routines/limit-resets", response_model=list[LimitResetEngineResponse])
async def get_limit_resets(sch: service.RoutineScheduler = Depends(service.get_scheduler)):
    async with sch.session() as db:
        rows = await service.list_limit_resets(db, sch.owner_id, getattr(sch, "runtime", None))
    return [LimitResetEngineResponse(**row) for row in rows]


@router.post("/routines/limit-resets/after-reset", response_model=RoutineResponse)
async def post_move_after_reset(
    payload: LimitResetMoveRequest,
    sch: service.RoutineScheduler = Depends(service.get_scheduler),
):
    async with sch.session() as db:
        try:
            updated = await service.move_routine_after_reset(
                db,
                sch.owner_id,
                payload.routine_id,
                getattr(sch, "runtime", None),
                engine=payload.engine,
                reset_at=payload.reset_at,
            )
        except service.RoutineNotFound:
            raise _not_found() from None
        except service.InvalidRoutine as exc:
            raise _invalid(exc) from None
        return await _one(db, updated)


@router.get("/routines/{routine_id}", response_model=RoutineResponse)
async def get_routine(routine_id: int, sch: service.RoutineScheduler = Depends(service.get_scheduler)):
    async with sch.session() as db:
        try:
            routine = await service.get_routine(db, sch.owner_id, routine_id)
        except service.RoutineNotFound:
            raise _not_found() from None
        return await _one(db, routine)


@router.patch("/routines/{routine_id}", response_model=RoutineResponse)
async def update_routine(
    routine_id: int, payload: RoutineUpdateRequest, sch: service.RoutineScheduler = Depends(service.get_scheduler)
):
    async with sch.session() as db:
        try:
            grants = None
            existing = await service.get_routine(db, sch.owner_id, routine_id)
            target_agent = payload.agent_id if payload.agent_id is not None else existing.agent_id
            access_changed = "uninterrupted_access" in payload.model_fields_set or target_agent != existing.agent_id
            if "uninterrupted_access" in payload.model_fields_set and payload.uninterrupted_access is None:
                raise _error(422, "invalid_uninterrupted_access", "Choose whether uninterrupted access is enabled.")
            access = payload.uninterrupted_access if "uninterrupted_access" in payload.model_fields_set else False
            agent_changed = target_agent != existing.agent_id
            effective_access = access if access_changed else existing.uninterrupted_access
            if effective_access and not agent_changed:
                if "connected_app_grants" in payload.model_fields_set:
                    if payload.connected_app_grants is None:
                        raise _error(422, "invalid_app_grant", "Use an empty list to switch app access off.")
                    grants = [grant.model_dump() for grant in payload.connected_app_grants]
            elif ("connected_app_grants" in payload.model_fields_set or payload.agent_id is not None
                  or "uninterrupted_access" in payload.model_fields_set):
                selected = payload.connected_app_grants
                if "connected_app_grants" not in payload.model_fields_set:
                    from app.schemas.routine import ConnectedAppGrant
                    selected = [ConnectedAppGrant.model_validate(g) for g in existing.connected_app_grants]
                grants = await _validated_grants(db, sch.owner_id, payload.agent_id or existing.agent_id, selected)
            routine = await service.update_routine(
                db, sch.owner_id, routine_id, payload.model_dump(exclude_unset=True), commit=False
            )
            if grants is not None:
                routine.connected_app_grants = grants
            if access_changed:
                routine.uninterrupted_access = access
            await db.commit()
            await db.refresh(routine)
        except service.RoutineNotFound:
            raise _not_found() from None
        except service.InvalidRoutine as exc:
            raise _invalid(exc) from None
        try:
            if "app_event" in payload.model_fields_set:
                await app_events.apply(db, sch.owner_id, routine,
                                       payload.app_event.stored() if payload.app_event is not None else None, _composio_factory())
            elif routine.app_event is not None and (access_changed or grants is not None or payload.agent_id is not None):
                await app_events.recheck(db, sch.owner_id, routine, _composio_factory())
        except app_events.AppEventError as exc:
            raise _app_event_error(exc) from None  # the other edits in this request were saved
        await db.refresh(routine)
        return await _one(db, routine)


@router.delete("/routines/{routine_id}", status_code=204)
async def delete_routine(routine_id: int, sch: service.RoutineScheduler = Depends(service.get_scheduler)):
    async with sch.session() as db:
        try:
            routine = await service.get_routine(db, sch.owner_id, routine_id)
            # The remote trigger goes first; if Composio cannot be reached its id is kept for a retry and the delete goes on.
            await app_events.remove(db, sch.owner_id, routine, _composio_factory(), deleting=True)
            await service.delete_routine(db, sch.owner_id, routine_id)
        except service.RoutineNotFound:
            raise _not_found() from None
    return Response(status_code=204)


async def _pause(routine_id: int, paused: bool, sch: service.RoutineScheduler) -> RoutineResponse:
    async with sch.session() as db:
        try:
            routine = await service.set_paused(db, sch.owner_id, routine_id, paused)
        except service.RoutineNotFound:
            raise _not_found() from None
        except service.SpentSchedule as exc:
            raise _error(409, "spent_schedule", str(exc)) from None
        except service.InvalidRoutine as exc:
            raise _error(422, exc.code, str(exc)) from None
        if routine.app_event is not None:
            await app_events.set_paused(db, sch.owner_id, routine, paused, _composio_factory())
        return await _one(db, routine)


@router.post("/routines/{routine_id}/pause", response_model=RoutineResponse)
async def pause_routine(routine_id: int, sch: service.RoutineScheduler = Depends(service.get_scheduler)):
    return await _pause(routine_id, True, sch)


@router.post("/routines/{routine_id}/resume", response_model=RoutineResponse)
async def resume_routine(routine_id: int, sch: service.RoutineScheduler = Depends(service.get_scheduler)):
    return await _pause(routine_id, False, sch)


@router.post("/routines/{routine_id}/run", response_model=RoutineRunResponse, status_code=202)
async def run_routine_now(
    routine_id: int,
    payload: RoutineRunNowRequest | None = Body(default=None),
    sch: service.RoutineScheduler = Depends(service.get_scheduler),
    limited: bool = Depends(_limited_device),
):
    if limited and payload and payload.model_dump(exclude_none=True):
        raise _error(403, "field_requires_admin", "Only an admin can change what a run is given.")
    async with sch.session() as db:
        try:
            run = await service.run_now(
                db,
                sch.owner_id,
                routine_id,
                payload=payload.payload if payload else None,
                content_type=payload.content_type if payload else None,
                event_name=payload.event_name if payload else None,
                override_prompt=payload.override_prompt if payload else None,
                asks_first_only=limited,
            )
        except service.RoutineNotFound:
            raise _not_found() from None
        except service.RoutineNeedsAdmin:
            raise _error(403, "routine_requires_admin", "This routine acts without asking. Run it from the web app.") from None
        except service.RoutineBusy:
            raise _error(409, "routine_busy", "A run of this routine is still in progress.") from None
    sch.kick()
    return _without_inputs(run) if limited else run


@router.get("/routines/{routine_id}/runs", response_model=list[RoutineRunResponse])
async def routine_runs(
    routine_id: int,
    state: str | None = Query(default=None),
    trigger: str | None = Query(default=None),
    limit: int = Query(50, ge=1, le=500),
    offset: int = Query(0, ge=0),
    sch: service.RoutineScheduler = Depends(service.get_scheduler),
    limited: bool = Depends(_limited_device),
):
    async with sch.session() as db:
        try:
            await service.get_routine(db, sch.owner_id, routine_id)
        except service.RoutineNotFound:
            raise _not_found() from None
        runs = await service.list_runs(
            db, sch.owner_id, routine_id, state=state, trigger=trigger, limit=limit, offset=offset
        )
        return [_without_inputs(run) for run in runs] if limited else runs


@router.post("/routines/{routine_id}/runs/{run_id}/cancel", response_model=RoutineRunResponse)
async def cancel_routine_run(
    routine_id: int, run_id: int, sch: service.RoutineScheduler = Depends(service.get_scheduler)
):
    async with sch.session() as db:
        try:
            return await service.cancel_run(
                db, sch.owner_id, routine_id, run_id, rt=getattr(sch, "runtime", None)
            )
        except service.RoutineNotFound:
            raise _not_found() from None


@router.post("/routines/{routine_id}/duplicate", response_model=RoutineResponse, status_code=201)
async def duplicate_routine(routine_id: int, sch: service.RoutineScheduler = Depends(service.get_scheduler)):
    async with sch.session() as db:
        try:
            clone = await service.duplicate_routine(db, sch.owner_id, routine_id)
        except service.RoutineNotFound:
            raise _not_found() from None
        except service.InvalidRoutine as exc:
            raise _invalid(exc) from None
        return await _one(db, clone)


@router.post("/routines/{routine_id}/move", response_model=RoutineResponse)
async def move_routine(
    routine_id: int, payload: RoutineMoveRequest, sch: service.RoutineScheduler = Depends(service.get_scheduler)
):
    async with sch.session() as db:
        try:
            updated = await service.move_routine_schedule(
                db, sch.owner_id, routine_id, payload.target_at, original_at=payload.original_at
            )
        except service.RoutineNotFound:
            raise _not_found() from None
        except service.InvalidRoutine as exc:
            raise _invalid(exc) from None
        return await _one(db, updated)


@router.get("/routines/{routine_id}/runs/{run_id}/app-actions", response_model=list[RoutineAppActionResponse])
async def routine_app_actions(
    routine_id: int, run_id: int, sch: service.RoutineScheduler = Depends(service.get_scheduler)
):
    from sqlalchemy import select
    from app.db.models import RoutineAppAction, RoutineRun

    async with sch.session() as db:
        try:
            await service.get_routine(db, sch.owner_id, routine_id)
        except service.RoutineNotFound:
            raise _not_found() from None
        run = await db.get(RoutineRun, run_id)
        if run is None or run.routine_id != routine_id:
            raise _error(404, "routine_run_not_found", "Routine run not found")
        rows = await db.scalars(
            select(RoutineAppAction).where(RoutineAppAction.run_id == run_id)
            .order_by(RoutineAppAction.created_at.desc(), RoutineAppAction.id.desc()).limit(100)
        )
        return list(rows.all())


@router.get("/routines/{routine_id}/export")
async def export_routine(routine_id: int, sch: service.RoutineScheduler = Depends(service.get_scheduler)):
    async with sch.session() as db:
        try:
            routine = await service.get_routine(db, sch.owner_id, routine_id)
        except service.RoutineNotFound:
            raise _not_found() from None
    return service.export_document(routine)


@router.post("/routines/{routine_id}/webhook", response_model=WebhookSecretResponse)
async def enable_webhook(routine_id: int, sch: service.RoutineScheduler = Depends(service.get_scheduler)):
    async with sch.session() as db:
        try:
            routine, secret = await service.enable_webhook(db, sch.owner_id, routine_id)
        except service.RoutineNotFound:
            raise _not_found() from None
        described = await _one(db, routine)
    return WebhookSecretResponse(routine=described, secret=secret, path=_hook_path(routine_id))


@router.delete("/routines/{routine_id}/webhook", response_model=RoutineResponse)
async def disable_webhook(routine_id: int, sch: service.RoutineScheduler = Depends(service.get_scheduler)):
    async with sch.session() as db:
        try:
            routine = await service.disable_webhook(db, sch.owner_id, routine_id)
        except service.RoutineNotFound:
            raise _not_found() from None
        return await _one(db, routine)


@router.post("/routines/{routine_id}/webhook/hmac", response_model=WebhookHmacResponse)
async def enable_webhook_hmac(routine_id: int, sch: service.RoutineScheduler = Depends(service.get_scheduler)):
    async with sch.session() as db:
        try:
            routine, hmac_secret = await service.enable_hmac_secret(db, sch.owner_id, routine_id)
        except service.RoutineNotFound:
            raise _not_found() from None
        described = await _one(db, routine)
    return WebhookHmacResponse(routine=described, hmac_secret=hmac_secret)


@router.delete("/routines/{routine_id}/webhook/hmac", response_model=RoutineResponse)
async def disable_webhook_hmac(routine_id: int, sch: service.RoutineScheduler = Depends(service.get_scheduler)):
    async with sch.session() as db:
        try:
            routine = await service.disable_hmac_secret(db, sch.owner_id, routine_id)
        except service.RoutineNotFound:
            raise _not_found() from None
        return await _one(db, routine)


@router.get("/routines/{routine_id}/webhook/attempts", response_model=list[WebhookAttemptResponse])
async def list_webhook_attempts(
    routine_id: int,
    limit: int = Query(50, ge=1, le=200),
    sch: service.RoutineScheduler = Depends(service.get_scheduler),
):
    async with sch.session() as db:
        try:
            return await service.list_webhook_attempts(db, sch.owner_id, routine_id, limit=limit)
        except service.RoutineNotFound:
            raise _not_found() from None


@router.post("/routines/{routine_id}/webhook/test")
async def test_routine_webhook(
    routine_id: int,
    payload: WebhookTestRequest,
    sch: service.RoutineScheduler = Depends(service.get_scheduler),
):
    async with sch.session() as db:
        try:
            run = await service.test_webhook(
                db, sch.owner_id, routine_id, payload.payload, payload.content_type, event_name=payload.event_name
            )
        except service.RoutineNotFound:
            raise _not_found() from None
        except service.WebhookRejected as exc:
            raise HTTPException(status_code=exc.status_code, detail={"error_code": "webhook_rejected", "message": exc.message}) from None
    if run is not None:
        sch.kick()
        return {"accepted": True, "run_id": run.id}
    return {"accepted": True, "run_id": None}


# --- notifications ---------------------------------------------------------------------------


@router.get("/notifications", response_model=list[NotificationResponse])
async def list_notifications(
    unread_only: bool = False,
    limit: int = Query(50, ge=1, le=200),
    sch: service.RoutineScheduler = Depends(service.get_scheduler),
):
    async with sch.session() as db:
        return await notification_feed.list_feed(db, sch.owner_id, limit=limit, unread_only=unread_only)


@router.get("/notifications/unread-count", response_model=UnreadCountResponse)
async def unread_notifications(sch: service.RoutineScheduler = Depends(service.get_scheduler)):
    async with sch.session() as db:
        return UnreadCountResponse(unread=await notification_feed.unread_count(db, sch.owner_id))


@router.post("/notifications/read-all", response_model=UnreadCountResponse)
async def read_all_notifications(sch: service.RoutineScheduler = Depends(service.get_scheduler)):
    async with sch.session() as db:
        await notification_feed.mark_all_read(db, sch.owner_id)
        return UnreadCountResponse(unread=0)


@router.post("/notifications/{notification_id}/read", status_code=204)
async def read_notification(notification_id: int, sch: service.RoutineScheduler = Depends(service.get_scheduler)):
    async with sch.session() as db:
        if not await notification_feed.mark_read(db, sch.owner_id, notification_id):
            raise _error(404, "notification_not_found", "Notification not found")
    return Response(status_code=204)


from pydantic import BaseModel
from app.services import notification_preference


class NotificationPreferencesModel(BaseModel):
    desktop_enabled: bool = True
    notify_needs_you: bool = True
    notify_failures: bool = True
    notify_task_due: bool = True
    notify_turn_completed: bool = True
    sound_enabled: bool = False
    quiet_hours_enabled: bool = False
    quiet_hours_start: str = "22:00"
    quiet_hours_end: str = "08:00"


@router.get("/notifications/preferences", response_model=NotificationPreferencesModel)
async def get_notification_preferences():
    return notification_preference.read_preferences().to_dict()


@router.put("/notifications/preferences", response_model=NotificationPreferencesModel)
async def update_notification_preferences(payload: NotificationPreferencesModel, request: Request):
    # One setting for the whole workspace: a signed-in member who is not an admin may read it, not change it.
    # A paired device or the desktop app has no person behind it and keeps its access.
    from app.auth.middleware import principal_of

    principal = principal_of(request.scope)
    if principal is not None and principal.person_id is not None and not principal.is_admin:
        raise HTTPException(status_code=403, detail={
            "error_code": "admin_only", "message": "Notification settings are shared by everyone here. Ask an admin to change them."})
    prefs = notification_preference.NotificationPreferences(
        desktop_enabled=payload.desktop_enabled,
        notify_needs_you=payload.notify_needs_you,
        notify_failures=payload.notify_failures,
        notify_task_due=payload.notify_task_due,
        notify_turn_completed=payload.notify_turn_completed,
        sound_enabled=payload.sound_enabled,
        quiet_hours_enabled=payload.quiet_hours_enabled,
        quiet_hours_start=payload.quiet_hours_start,
        quiet_hours_end=payload.quiet_hours_end,
    )
    return notification_preference.write_preferences(prefs).to_dict()

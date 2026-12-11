from datetime import UTC, datetime

from fastapi import APIRouter, Depends, HTTPException

from app.schemas.calendar_call import (
    CalendarCallCreateRequest,
    CalendarCallResponse,
    CalendarCallUpdateRequest,
)
from app.services import calendar_call_service as call_service
from app.services import routine_service as service
from app.services.local_access_policy import require_local_access

router = APIRouter(
    prefix="/calendar-calls",
    tags=["Calendar Calls"],
    dependencies=[Depends(require_local_access)],
)


def _call_error(exc: call_service.CalendarCallError) -> HTTPException:
    return HTTPException(
        status_code=exc.status,
        detail={"error_code": exc.code, "message": exc.message},
    )


@router.get("", response_model=list[CalendarCallResponse])
async def list_calls(sch: service.RoutineScheduler = Depends(service.get_scheduler)):
    async with sch.session() as db:
        return await call_service.list_calls(db, sch.owner_id)


@router.post("", response_model=CalendarCallResponse, status_code=201)
async def create_call(
    payload: CalendarCallCreateRequest,
    sch: service.RoutineScheduler = Depends(service.get_scheduler),
):
    async with sch.session() as db:
        try:
            return await call_service.create_call(db, sch.owner_id, payload.model_dump(), now=datetime.now(UTC))
        except call_service.CalendarCallError as exc:
            raise _call_error(exc) from None


@router.patch("/{call_id}", response_model=CalendarCallResponse)
async def update_call(
    call_id: int,
    payload: CalendarCallUpdateRequest,
    sch: service.RoutineScheduler = Depends(service.get_scheduler),
):
    async with sch.session() as db:
        try:
            return await call_service.update_call(
                db, sch.owner_id, call_id, payload.model_dump(exclude_unset=True), now=datetime.now(UTC)
            )
        except call_service.CalendarCallError as exc:
            raise _call_error(exc) from None


@router.delete("/{call_id}", status_code=204)
async def delete_call(call_id: int, sch: service.RoutineScheduler = Depends(service.get_scheduler)):
    async with sch.session() as db:
        try:
            await call_service.delete_call(db, sch.owner_id, call_id)
        except call_service.CalendarCallError as exc:
            raise _call_error(exc) from None


@router.post("/{call_id}/room", response_model=CalendarCallResponse)
async def ensure_call_room(call_id: int, sch: service.RoutineScheduler = Depends(service.get_scheduler)):
    async with sch.session() as db:
        try:
            return await call_service.ensure_call_room(db, sch.owner_id, call_id)
        except call_service.CalendarCallError as exc:
            raise _call_error(exc) from None

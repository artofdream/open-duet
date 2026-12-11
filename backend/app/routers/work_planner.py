"""Tasks and a read-only routine calendar projection using the existing scheduler."""
from datetime import UTC, datetime, timedelta

from fastapi import APIRouter, Depends
from pydantic import AwareDatetime
from sqlalchemy import func, select

from app.db.models import Routine, RoutineRun, WorkColumn, WorkItem, WorkItemRun
from app.routers.threads import get_runtime
from app.schemas.work_item import (
    BoardResponse,
    ColumnResponse,
    WorkCreate,
    WorkMoveRequest,
    WorkResponse,
    WorkUpdate,
)
from app.services import routine_schedule, work_planner as service
from app.services.local_access_policy import require_local_access
from app.schemas.work_item import WorkRunCreate, WorkRunResponse, WorkEventResponse
from app.db.models import WorkItemEvent
from app.services import work_execution
from app.services.routine_service import get_scheduler

router = APIRouter(prefix="/planner", tags=["Planner"], dependencies=[Depends(require_local_access)])
MAX_PROJECTED_EVENTS = 5000


@router.get("/items/{item_id}/events", response_model=list[WorkEventResponse])
async def task_events(item_id: int, rt=Depends(get_runtime)):
    async with rt.session() as db:
        await work_execution.owned_item(db, rt.owner_id, item_id)
        return (await db.scalars(select(WorkItemEvent).where(WorkItemEvent.work_item_id == item_id)
            .order_by(WorkItemEvent.id.desc()).limit(500))).all()


@router.get("/items/{item_id}/runs", response_model=list[WorkRunResponse])
async def task_runs(item_id: int, rt=Depends(get_runtime)):
    async with rt.session() as db:
        return await work_execution.list_runs(db, rt.owner_id, item_id)


@router.post("/items/{item_id}/runs", response_model=WorkRunResponse, status_code=201)
async def start_task(item_id: int, payload: WorkRunCreate, rt=Depends(get_runtime), sch=Depends(get_scheduler)):
    async with rt.session() as db:
        receipt = await work_execution.start(db, rt.owner_id, item_id, payload)
    sch.kick()
    return receipt


@router.post("/items/{item_id}/runs/{receipt_id}/cancel", response_model=WorkRunResponse)
async def cancel_task(item_id: int, receipt_id: int, rt=Depends(get_runtime), sch=Depends(get_scheduler)):
    return await work_execution.cancel(sch, rt.owner_id, item_id, receipt_id)


@router.get("/board", response_model=BoardResponse)
async def board(rt=Depends(get_runtime)):
    async with rt.session() as db:
        board = await service.default_board(db, rt.owner_id)
        columns = (await db.scalars(select(WorkColumn).where(WorkColumn.board_id == board.id)
                                   .order_by(WorkColumn.position))).all()
        return BoardResponse(id=board.id, name=board.name,
                             columns=[ColumnResponse.model_validate(c) for c in columns])


@router.get("/items", response_model=list[WorkResponse])
async def items(board_id: int, archived: bool = False, rt=Depends(get_runtime)):
    async with rt.session() as db:
        await service.owned_board(db, rt.owner_id, board_id)
        records = (await db.scalars(select(WorkItem).where(
            WorkItem.owner_id == rt.owner_id, WorkItem.board_id == board_id, WorkItem.archived == archived
        ).order_by(WorkItem.position, WorkItem.id))).all()
        return await work_execution.with_status(db, rt.owner_id, records)


@router.post("/items", response_model=WorkResponse, status_code=201)
async def create_item(payload: WorkCreate, rt=Depends(get_runtime)):
    async with rt.session() as db:
        saved = await service.create_item(db, rt.owner_id, payload.model_dump())
        return (await work_execution.with_status(db, rt.owner_id, [saved]))[0]


@router.post("/items/{item_id}/move", response_model=WorkResponse)
async def move_item(item_id: int, payload: WorkMoveRequest, rt=Depends(get_runtime)):
    async with rt.session() as db:
        saved = await service.move_item(
            db,
            rt,
            rt.owner_id,
            item_id,
            payload.revision,
            payload.move,
            result=payload.result,
            answer=payload.answer,
        )
        return (await work_execution.with_status(db, rt.owner_id, [saved]))[0]


@router.get("/items/{item_id}", response_model=WorkResponse)
async def item(item_id: int, rt=Depends(get_runtime)):
    # Fetch archived cards too, so a stale editor can load the latest record
    # after another window archives it out of the active board.
    async with rt.session() as db:
        record = await db.scalar(select(WorkItem).where(
            WorkItem.id == item_id, WorkItem.owner_id == rt.owner_id))
        if record is None:
            raise service.error(404, "Task not found")
        return (await work_execution.with_status(db, rt.owner_id, [record]))[0]


@router.patch("/items/{item_id}", response_model=WorkResponse)
async def update_item(item_id: int, payload: WorkUpdate, rt=Depends(get_runtime)):
    changes = payload.model_dump(exclude_unset=True, exclude={"revision"})
    async with rt.session() as db:
        saved = await service.update_item(db, rt.owner_id, item_id, payload.revision, changes)
        return (await work_execution.with_status(db, rt.owner_id, [saved]))[0]


@router.get("/routine-calendar")
async def routine_calendar(
    start: AwareDatetime,
    end: AwareDatetime,
    agent_id: int | None = None,
    rt=Depends(get_runtime),
):
    from app.services import routine_calendar_service
    if end <= start or end - start > timedelta(days=62):
        raise service.error(422, "Choose a calendar window of at most 62 days")
    async with rt.session() as db:
        return await routine_calendar_service.build_calendar(
            db,
            rt.owner_id,
            start,
            end,
            agent_id=agent_id,
            include_paused=False,
            max_projected=MAX_PROJECTED_EVENTS,
        )

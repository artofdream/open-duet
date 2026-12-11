"""Shared calendar projection engine across Routines, RoutineRuns, WorkItems, and CalendarCalls."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.routine import CalendarCall, Routine, RoutineRun
from app.db.models.work_item import WorkItemRun
from app.services import routine_schedule as schedules

MAX_PROJECTED_EVENTS = 5_000


def _trigger_kind(routine: Routine) -> str:
    if routine.app_event is not None:
        return "app_event"
    if routine.schedule_kind == "limit_reset":
        return "limit_reset"
    if routine.schedule_kind == "manual" and routine.webhook_secret_hash:
        return "webhook"
    return routine.schedule_kind


async def build_calendar(
    db: AsyncSession,
    owner_id: str,
    start: datetime,
    end: datetime,
    *,
    agent_id: int | None = None,
    include_paused: bool = True,
    kind: str | None = None,
    trigger_kind: str | None = None,
    max_projected: int | None = None,
) -> dict:
    limit_projected = MAX_PROJECTED_EVENTS if max_projected is None else max_projected
    events: list[dict] = []
    warnings: list[str] = []
    now = datetime.now(UTC)

    # 1. Routines + projected occurrences
    if kind in (None, "routine"):
        routine_q = select(Routine).where(Routine.owner_id == owner_id)
        if agent_id is not None:
            routine_q = routine_q.where(Routine.agent_id == agent_id)
        routines = (await db.execute(routine_q.order_by(Routine.id))).scalars().all()
        for routine in routines:
            if len(events) >= limit_projected:
                warnings.append(
                    f"Showing the first {limit_projected:,} scheduled occurrences. Choose a shorter window to see more."
                )
                break
            if routine.paused and not include_paused:
                continue
            if routine.schedule_kind in ("manual", "limit_reset"):
                continue
            t_kind = _trigger_kind(routine)
            if trigger_kind and t_kind != trigger_kind:
                continue
            cursor = max(start, now) - timedelta(microseconds=1)
            try:
                capacity = min(500, limit_projected - len(events))
                for _ in range(capacity):
                    at = schedules.next_after(routine.schedule_kind, routine.schedule_spec, routine.timezone, cursor)
                    if at is None or at >= end:
                        break
                    events.append(
                        dict(
                            id=f"routine-{routine.id}-{at.isoformat()}",
                            kind="routine",
                            routine_id=routine.id,
                            call_id=None,
                            agent_id=routine.agent_id,
                            agent_ids=[routine.agent_id],
                            title=routine.name,
                            at=at,
                            duration_minutes=routine.duration_minutes or 30,
                            paused=routine.paused,
                            schedule_kind=routine.schedule_kind,
                            trigger_kind=t_kind,
                            state="paused" if routine.paused else "scheduled",
                            thread_id=None,
                            room_id=None,
                        )
                    )
                    cursor = at
                else:
                    if capacity == 500:
                        warnings.append(f"{routine.name}: showing the first 500 occurrences in this window.")
                    else:
                        warnings.append(
                            f"Showing the first {limit_projected:,} scheduled occurrences. Choose a shorter window to see more."
                        )
                        break
            except (schedules.InvalidSchedule, KeyError, ValueError):
                warnings.append(f"{routine.name}: the schedule could not be read.")

    # 2. Historical & active runs in window
    if kind in (None, "run"):
        at_column = func.coalesce(RoutineRun.scheduled_for, RoutineRun.created_at)
        run_q = (
            select(RoutineRun, Routine)
            .join(Routine, Routine.id == RoutineRun.routine_id)
            .where(Routine.owner_id == owner_id, at_column >= start, at_column < end)
        )
        if agent_id is not None:
            run_q = run_q.where(Routine.agent_id == agent_id)
        runs = (await db.execute(run_q.order_by(at_column).limit(2001))).all()
        if len(runs) > 2000:
            warnings.append("Showing the first 2,000 routine runs in this window.")
        receipts = {(run.routine_id, run.scheduled_for) for run, _ in runs[:2000]}
        events = [e for e in events if e["kind"] != "routine" or (e["routine_id"], e["at"]) not in receipts]
        for run, routine in runs[:2000]:
            events.append(
                dict(
                    id=f"run-{run.id}",
                    kind="run",
                    routine_id=run.routine_id,
                    call_id=None,
                    agent_id=routine.agent_id,
                    agent_ids=[routine.agent_id],
                    title=routine.name,
                    at=run.scheduled_for or run.created_at,
                    duration_minutes=routine.duration_minutes or 30,
                    paused=routine.paused,
                    schedule_kind=routine.schedule_kind,
                    trigger_kind=run.trigger,
                    state=run.state,
                    thread_id=run.thread_id,
                    room_id=None,
                )
            )

    # 3. Scheduled calls
    if kind in (None, "call"):
        calls = (
            await db.execute(
                select(CalendarCall).where(CalendarCall.owner_id == owner_id).order_by(CalendarCall.id)
            )
        ).scalars().all()
        for call in calls:
            if agent_id is not None and agent_id not in (call.agent_ids or []):
                continue
            cursor = start - timedelta(microseconds=1)
            for _ in range(100):
                try:
                    at = schedules.next_after(call.schedule_kind, call.schedule_spec, call.timezone, cursor)
                except (schedules.InvalidSchedule, KeyError, ValueError):
                    break
                if at is None or at >= end:
                    break
                events.append(
                    dict(
                        id=f"call-{call.id}-{at.isoformat()}",
                        kind="call",
                        routine_id=None,
                        call_id=call.id,
                        agent_id=(call.agent_ids or [None])[0],
                        agent_ids=list(call.agent_ids or []),
                        title=call.name,
                        at=at,
                        duration_minutes=call.duration_minutes or 30,
                        paused=False,
                        schedule_kind=call.schedule_kind,
                        trigger_kind="call",
                        state="scheduled",
                        thread_id=None,
                        room_id=call.room_id,
                    )
                )
                cursor = at

    task_links = dict(
        (await db.execute(select(WorkItemRun.routine_id, WorkItemRun.work_item_id).where(WorkItemRun.owner_id == owner_id))).all()
    )
    for event in events:
        event["work_item_id"] = task_links.get(event["routine_id"]) if event.get("routine_id") else None

    return {"events": sorted(events, key=lambda e: e["at"]), "warnings": warnings}

"""Durable schedule triggers for visual workflows."""

from __future__ import annotations

import asyncio
import copy
import json
import logging
from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo

from sqlalchemy import select
from sqlalchemy.orm.attributes import flag_modified

from app.db.models.workflow import Workflow, WorkflowRun
from app.services import routine_schedule
from app.services.workflow_service import WorkflowService, utcnow

logger = logging.getLogger(__name__)

ACTIVE_RUN_STATES = ("running", "waiting_approval")


def _schedule_for(step: dict, state: dict, now: datetime) -> tuple[str, dict, str]:
    """Translate the workflow trigger's UI fields to the shared schedule engine."""
    kind = step.get("schedule_kind") or "daily"
    timezone = step.get("schedule_timezone") or "UTC"
    time = step.get("schedule_time") or "09:00"
    day_value = step.get("schedule_days") or "every_day"

    if kind == "hourly":
        hours = step.get("schedule_hours") or 1
        if not isinstance(hours, int) or isinstance(hours, bool) or not 1 <= hours <= 168:
            raise routine_schedule.InvalidSchedule("Hourly interval must be between 1 and 168 hours")
        anchor = state.get("anchor") or now.isoformat()
        return "interval", {"every_minutes": hours * 60, "anchor": anchor}, timezone
    if kind == "cron":
        expression = step.get("schedule_cron") or "0 9 * * 1-5"
        return "cron", {"expression": expression}, timezone
    if kind == "monthly":
        return "monthly", {"day": day_value, "time": time}, timezone

    if kind == "weekly":
        days = {
            "sunday": 0, "monday": 1, "tuesday": 2, "wednesday": 3,
            "thursday": 4, "friday": 5, "saturday": 6,
        }
        if day_value not in days:
            raise routine_schedule.InvalidSchedule("Choose a valid day of the week")
        spec = {"days": [days[day_value]], "time": time}
    else:
        day_values = {
            "every_day": [0, 1, 2, 3, 4, 5, 6],
            "weekdays": [1, 2, 3, 4, 5],
            "weekends": [0, 6],
        }
        if day_value not in day_values:
            raise routine_schedule.InvalidSchedule("Choose every day, weekdays, or weekends")
        spec = {"days": day_values[day_value], "time": time}
    return "weekdays", spec, timezone


def _next_monthly(after: datetime, spec: dict, timezone: str) -> datetime:
    tz = routine_schedule.zone(timezone)
    day = spec.get("day") or "1st"
    hour, minute = (int(part) for part in spec["time"].split(":"))
    local = after.astimezone(tz)
    year, month = local.year, local.month
    for _ in range(2400):
        if day == "last":
            next_month = month + 1
            next_year = year + (next_month - 1) // 12
            next_month = (next_month - 1) % 12 + 1
            occurrence_day = (datetime(next_year, next_month, 1) - timedelta(days=1)).day
        elif day in ("1st", "15th"):
            occurrence_day = 1 if day == "1st" else 15
        else:
            raise routine_schedule.InvalidSchedule("Monthly day must be 1st, 15th, or last")
        try:
            candidate = datetime(year, month, occurrence_day, hour, minute, tzinfo=tz).astimezone(UTC)
        except ValueError:
            candidate = after
        if candidate > after.astimezone(UTC):
            return candidate
        month += 1
        if month == 13:
            month = 1
            year += 1
    raise routine_schedule.InvalidSchedule("Monthly schedule search exceeded its bounded window")


def _next(kind: str, spec: dict, timezone: str, after: datetime) -> datetime | None:
    if kind == "monthly":
        return _next_monthly(after, spec, timezone)
    normalized = routine_schedule.normalize(kind, spec, timezone, now=after)
    return routine_schedule.next_after(kind, normalized, timezone, after)


def _advance_past_due(kind: str, spec: dict, timezone: str, next_at: datetime, now: datetime) -> datetime | None:
    cursor = next_at
    for _ in range(10_000):
        upcoming = _next(kind, spec, timezone, cursor)
        if upcoming is None or upcoming > now:
            return upcoming
        cursor = upcoming
    # A long outage must not turn into a burst of old workflow runs.
    return _next(kind, spec, timezone, now)


class WorkflowScheduler:
    """Poll schedule triggers while the application owns the scheduler lease."""

    def __init__(self, runtime=None, clock=utcnow) -> None:
        self._runtime = runtime
        self.clock = clock
        self.enabled = True
        self._lock = asyncio.Lock()

    @property
    def runtime(self):
        if self._runtime is not None:
            return self._runtime
        from app.services.thread_runtime import runtime
        return runtime

    async def recover(self) -> list[int]:
        async with self.runtime.session() as db:
            return await WorkflowService.recover_orphaned_runs(db, self.runtime.owner_id)

    async def shutdown(self) -> None:
        tasks = list(WorkflowService._active_run_tasks.values())
        for task in tasks:
            if not task.done():
                task.cancel()
        if tasks:
            try:
                await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), timeout=10)
            except TimeoutError:
                logger.warning("workflow tasks remained active during backend shutdown")
        async with self.runtime.session() as db:
            await WorkflowService.recover_orphaned_runs(db, self.runtime.owner_id)

    async def tick(self) -> None:
        if not self.enabled:
            return
        async with self._lock:
            async with self.runtime.session() as db:
                expired = await WorkflowService.expire_approvals(db, self.runtime.owner_id, self.clock())
                if expired:
                    logger.info("expired workflow approvals", extra={"run_ids": expired})
            async with self.runtime.session() as db:
                workflow_ids = list((await db.scalars(
                    select(Workflow.id).where(
                        Workflow.owner_id == self.runtime.owner_id,
                        Workflow.paused.is_(False),
                    ).order_by(Workflow.id)
                )).all())
            for workflow_id in workflow_ids:
                try:
                    await self._tick_workflow(workflow_id)
                except Exception:  # noqa: BLE001
                    logger.exception("workflow schedule pass failed", extra={"workflow_id": workflow_id})

    async def _tick_workflow(self, workflow_id: int) -> None:
        async with self.runtime.session() as db:
            workflow = await db.scalar(
                select(Workflow)
                .where(Workflow.id == workflow_id, Workflow.owner_id == self.runtime.owner_id)
                .with_for_update()
                .execution_options(populate_existing=True)
            )
            if workflow is None or workflow.paused:
                return
            original_spec = copy.deepcopy(workflow.trigger_spec or {})
            trigger = next((step for step in (workflow.steps or []) if step.get("type") == "trigger"), None)
            if trigger is None:
                return
            if trigger.get("trigger_type") != "schedule":
                state_map = copy.deepcopy(original_spec.get("schedule_state") or {})
                if trigger.get("id") in state_map:
                    state_map.pop(trigger.get("id"), None)
                    spec_root = copy.deepcopy(original_spec)
                    spec_root["schedule_state"] = state_map
                    workflow.trigger_spec = spec_root
                    flag_modified(workflow, "trigger_spec")
                    await db.commit()
                return

            now = self.clock()
            if now.tzinfo is None:
                now = now.replace(tzinfo=UTC)
            now = now.astimezone(UTC)
            step_id = trigger.get("id")
            state_map = copy.deepcopy((workflow.trigger_spec or {}).get("schedule_state") or {})
            state = dict(state_map.get(step_id) or {})
            try:
                kind, spec, timezone = _schedule_for(trigger, state, now)
                fingerprint_spec = {key: value for key, value in spec.items() if key != "anchor"}
                fingerprint = json.dumps(
                    {"kind": kind, "spec": fingerprint_spec, "timezone": timezone},
                    sort_keys=True,
                    separators=(",", ":"),
                )
                if state.get("fingerprint") != fingerprint:
                    state = {"fingerprint": fingerprint}
                    if kind == "interval":
                        state["anchor"] = now.isoformat()
                        kind, spec, timezone = _schedule_for(trigger, state, now)
                    state["next_run_at"] = _next(kind, spec, timezone, now).isoformat()
                    state.pop("error", None)
                else:
                    state["error"] = None
                next_at = datetime.fromisoformat(state["next_run_at"]).astimezone(UTC)
            except (routine_schedule.InvalidSchedule, KeyError, TypeError, ValueError) as exc:
                state = {"fingerprint": "invalid", "error": str(exc), "next_run_at": None}
                state_map[step_id] = state
                spec_root = copy.deepcopy(original_spec)
                spec_root["schedule_state"] = state_map
                workflow.trigger_spec = spec_root
                flag_modified(workflow, "trigger_spec")
                await db.commit()
                return

            due = next_at <= now
            active = None
            too_late = False
            if due:
                state["last_due_at"] = next_at.isoformat()
                state["next_run_at"] = _advance_past_due(kind, spec, timezone, next_at, now).isoformat()
                active = await db.scalar(
                    select(WorkflowRun.id).where(
                        WorkflowRun.workflow_id == workflow.id,
                        WorkflowRun.status.in_(ACTIVE_RUN_STATES),
                    ).limit(1)
                )
                too_late = now - next_at > timedelta(minutes=15)
                state["last_skipped_at"] = now.isoformat() if active is not None or too_late else None
                state["last_skip_reason"] = (
                    "workflow_already_active" if active is not None
                    else "missed_start_window" if too_late
                    else None
                )

            state_map[step_id] = state
            spec_root = copy.deepcopy(original_spec)
            spec_root["schedule_state"] = state_map
            if spec_root != original_spec:
                workflow.trigger_spec = spec_root
                flag_modified(workflow, "trigger_spec")

            if due and active is None and not too_late:
                scheduled_input = {
                    "scheduled_at": next_at.isoformat(),
                    "schedule_timezone": timezone,
                    "trigger": "schedule",
                }
                await WorkflowService.start_run(
                    db,
                    self.runtime.owner_id,
                    workflow.id,
                    input_data=scheduled_input,
                    trigger="schedule",
                    rt=self.runtime,
                    background=True,
                )
            else:
                if spec_root != original_spec:
                    await db.commit()


scheduler = WorkflowScheduler()

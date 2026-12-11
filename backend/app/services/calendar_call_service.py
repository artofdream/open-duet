"""Scheduled multi-agent room calls shown alongside routines on the Automations calendar."""

from __future__ import annotations

from datetime import UTC, datetime

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.agent import Agent
from app.db.models.routine import CalendarCall
from app.db.models.team import Room, RoomDispatch, RoomMember
from app.db.models.thread import Thread
from app.db.transactions import begin_write
from app.services import routine_events
from app.services import routine_schedule as schedules
from app.services import thread_store


CALL_KINDS = ("once", "daily", "weekdays")
NAME_CHARS = 120
DESC_CHARS = 20_000


class CalendarCallError(Exception):
    def __init__(self, code: str, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.code, self.message, self.status = code, message, status


def utcnow() -> datetime:
    return datetime.now(UTC)


async def _validate_agents(db: AsyncSession, owner_id: str, agent_ids: list[int]) -> list[int]:
    if not agent_ids or len(agent_ids) > 12:
        raise CalendarCallError("invalid_agents", "Choose 1 to 12 agents for this scheduled call.", 422)
    clean_ids: list[int] = []
    seen: set[int] = set()
    for aid in agent_ids:
        if aid in seen:
            continue
        seen.add(aid)
        agent = await db.get(Agent, aid)
        if agent is None or agent.owner_id != owner_id or agent.archived_at is not None:
            raise CalendarCallError("agent_not_found", f"Agent #{aid} was not found or is archived.", 422)
        clean_ids.append(aid)
    return clean_ids


def _normalize_call_schedule(kind: str, spec: dict, timezone: str, now: datetime) -> tuple[str, dict, datetime | None]:
    mapped = "weekdays" if kind == "daily" else kind
    if mapped not in ("once", "weekdays"):
        raise CalendarCallError("invalid_schedule", "Scheduled call schedule must be 'once' or 'weekdays'.", 422)
    effective_spec = dict(spec or {})
    if mapped == "weekdays" and "days" not in effective_spec:
        effective_spec["days"] = [0, 1, 2, 3, 4, 5, 6]
    try:
        normalized = schedules.normalize(mapped, effective_spec, timezone, now=now)
        next_at = schedules.next_after(mapped, normalized, timezone, now)
    except schedules.InvalidSchedule as exc:
        raise CalendarCallError("invalid_schedule", str(exc), 422) from None
    return mapped, normalized, next_at


async def _create_room_rows(db: AsyncSession, owner_id: str, title: str, agent_ids: list[int], *, call_id: int | None = None) -> Room:
    base_title = " ".join(title.split())[:72] or "Scheduled Call"
    clean_title = base_title
    existing = await db.scalar(
        select(Room.id).where(Room.owner_id == owner_id, Room.name == clean_title, Room.archived_at.is_(None)).limit(1)
    )
    if existing is not None:
        suffix = f" ({call_id})" if call_id is not None else " (Call)"
        clean_title = f"{base_title[:80 - len(suffix)]}{suffix}"
    thread = Thread(
        owner_id=owner_id,
        title=clean_title,
        provider="room",
        session_state="none",
        kind="room",
        last_seq=0,
    )
    db.add(thread)
    await db.flush()
    room = Room(
        owner_id=owner_id,
        name=clean_title,
        bulletin="",
        default_responder_kind="everyone",
        default_responder_agent_id=None,
        thread_id=thread.id,
        created_by="calendar_call",
    )
    db.add(room)
    await db.flush()
    thread.room_id = room.id
    for aid in agent_ids:
        db.add(RoomMember(room_id=room.id, agent_id=aid))
    return room


async def list_calls(db: AsyncSession, owner_id: str) -> list[CalendarCall]:
    rows = await db.execute(
        select(CalendarCall).where(CalendarCall.owner_id == owner_id).order_by(CalendarCall.next_run_at, CalendarCall.id)
    )
    return list(rows.scalars().all())


async def get_call(db: AsyncSession, owner_id: str, call_id: int, *, lock: bool = False) -> CalendarCall:
    call = await db.get(CalendarCall, call_id, with_for_update=lock, populate_existing=lock)
    if call is None or call.owner_id != owner_id:
        raise CalendarCallError("not_found", "Scheduled call not found.", 404)
    return call


async def create_call(db: AsyncSession, owner_id: str, data: dict, *, now: datetime | None = None) -> CalendarCall:
    now = now or utcnow()
    await begin_write(db)
    name = (data.get("name") or "").strip()
    if not name or len(name) > NAME_CHARS:
        raise CalendarCallError("invalid_name", f"Name is required and must be at most {NAME_CHARS} characters.", 422)
    desc = (data.get("description") or "").strip()
    if len(desc) > DESC_CHARS:
        raise CalendarCallError("invalid_description", f"Agenda must be at most {DESC_CHARS} characters.", 422)
    agent_ids = await _validate_agents(db, owner_id, list(data.get("agent_ids") or []))
    duration = int(data.get("duration_minutes") or 30)
    if not (5 <= duration <= 240):
        raise CalendarCallError("invalid_duration", "Duration must be between 5 and 240 minutes.", 422)
    tz = (data.get("timezone") or "UTC").strip()
    paused = bool(data.get("paused", False))
    kind, spec, next_at = _normalize_call_schedule(data.get("schedule_kind") or "once", data.get("schedule_spec") or {}, tz, now)
    call = CalendarCall(
        owner_id=owner_id,
        name=name,
        description=desc,
        agent_ids=agent_ids,
        schedule_kind=kind,
        schedule_spec=spec,
        timezone=tz,
        duration_minutes=duration,
        paused=paused,
        next_run_at=None if paused else next_at,
    )
    db.add(call)
    await db.commit()
    await db.refresh(call)
    routine_events.publish(owner_id, "calendar_call.changed", {"call_id": call.id})
    return call


async def update_call(db: AsyncSession, owner_id: str, call_id: int, changes: dict, *, now: datetime | None = None) -> CalendarCall:
    now = now or utcnow()
    await begin_write(db)
    call = await get_call(db, owner_id, call_id, lock=True)
    if "name" in changes and changes["name"] is not None:
        name = str(changes["name"]).strip()
        if not name or len(name) > NAME_CHARS:
            raise CalendarCallError("invalid_name", f"Name must be 1..{NAME_CHARS} characters.", 422)
        call.name = name
    if "description" in changes and changes["description"] is not None:
        desc = str(changes["description"]).strip()
        if len(desc) > DESC_CHARS:
            raise CalendarCallError("invalid_description", f"Agenda must be <= {DESC_CHARS} characters.", 422)
        call.description = desc
    if "agent_ids" in changes and changes["agent_ids"] is not None:
        call.agent_ids = await _validate_agents(db, owner_id, list(changes["agent_ids"]))
    if "duration_minutes" in changes and changes["duration_minutes"] is not None:
        dur = int(changes["duration_minutes"])
        if not (5 <= dur <= 240):
            raise CalendarCallError("invalid_duration", "Duration must be between 5 and 240 minutes.", 422)
        call.duration_minutes = dur
    if "paused" in changes and changes["paused"] is not None:
        call.paused = bool(changes["paused"])
    if "paused" in changes and not any(k in changes for k in ("schedule_kind", "schedule_spec", "timezone")):
        # Only the switch moved: keep the stored schedule instead of re-validating it as new input
        # (a one-time call whose time has passed would otherwise fail or silently lose its next run).
        if call.paused:
            call.next_run_at = None
        else:
            try:
                upcoming = schedules.next_after(call.schedule_kind, call.schedule_spec, call.timezone, now)
            except (schedules.InvalidSchedule, KeyError, ValueError):
                upcoming = None
            if upcoming is None:
                raise CalendarCallError(
                    "call_finished", "This call has no upcoming time. Pick a new time to schedule it again.", 409
                )
            call.next_run_at = upcoming
    elif any(k in changes for k in ("schedule_kind", "schedule_spec", "timezone", "paused")):
        kind = changes.get("schedule_kind") or call.schedule_kind
        spec = changes.get("schedule_spec") if "schedule_spec" in changes else call.schedule_spec
        tz = (changes.get("timezone") or call.timezone).strip()
        norm_kind, norm_spec, next_at = _normalize_call_schedule(kind, spec, tz, now)
        call.schedule_kind, call.schedule_spec, call.timezone = norm_kind, norm_spec, tz
        call.next_run_at = None if call.paused else next_at
    await db.commit()
    await db.refresh(call)
    routine_events.publish(owner_id, "calendar_call.changed", {"call_id": call.id})
    return call


async def delete_call(db: AsyncSession, owner_id: str, call_id: int) -> None:
    await begin_write(db)
    call = await get_call(db, owner_id, call_id, lock=True)
    await db.delete(call)
    await db.commit()
    routine_events.publish(owner_id, "calendar_call.deleted", {"call_id": call_id})


async def ensure_call_room(db: AsyncSession, owner_id: str, call_id: int) -> CalendarCall:
    """Create or return a group room containing the call's participating agents."""
    await begin_write(db)
    call = await get_call(db, owner_id, call_id, lock=True)
    if call.room_id is None:
        room = await _create_room_rows(db, owner_id, call.name, list(call.agent_ids or []), call_id=call.id)
        call.room_id = room.id
    await db.commit()
    await db.refresh(call)
    routine_events.publish(owner_id, "calendar_call.changed", {"call_id": call.id})
    return call


async def process_due_calls(db: AsyncSession, owner_id: str, *, rt=None, now: datetime | None = None) -> int:
    """Advance due calls, provisioning a group room, posting the kickoff prompt, and dispatching participating agents."""
    now = now or utcnow()
    due = list(
        (
            await db.execute(
                select(CalendarCall)
                .where(
                    CalendarCall.owner_id == owner_id,
                    CalendarCall.paused.is_(False),
                    CalendarCall.next_run_at.is_not(None),
                    CalendarCall.next_run_at <= now,
                )
                .order_by(CalendarCall.next_run_at)
                .limit(20)
            )
        )
        .scalars()
        .all()
    )
    if not due:
        return 0
    await begin_write(db)
    count = 0
    notify_threads: list[int] = []
    dispatched = False
    for item in due:
        call = await db.get(CalendarCall, item.id, with_for_update=True, populate_existing=True)
        if call is None or call.paused or call.next_run_at is None or call.next_run_at > now:
            continue
        if call.room_id is None and call.agent_ids:
            room = await _create_room_rows(db, owner_id, call.name, list(call.agent_ids), call_id=call.id)
            call.room_id = room.id
        if call.room_id is not None:
            room = await db.get(Room, call.room_id)
            if room is not None and room.deleting_at is None and room.archived_at is None:
                prompt = (call.description or "").strip() or f"Scheduled call: {call.name}"
                kickoff = f"@everyone {prompt}" if call.agent_ids and len(call.agent_ids) > 1 else prompt
                event = await thread_store._add_event(
                    db,
                    room.thread_id,
                    "room.message",
                    {
                        "author": {"kind": "system", "label": "Scheduled Call"},
                        "text": kickoff,
                        "mentions": list(call.agent_ids or []),
                        "source": {"origin": "calendar_call"},
                    },
                    None,
                )
                for aid in list(call.agent_ids or []):
                    member = await db.scalar(
                        select(RoomMember).where(
                            RoomMember.room_id == room.id,
                            RoomMember.agent_id == aid,
                            RoomMember.removed_at.is_(None),
                            RoomMember.held_at.is_(None),
                        )
                    )
                    agent = await db.get(Agent, aid)
                    if member is not None and agent is not None and agent.archived_at is None and agent.owner_id == owner_id:
                        db.add(RoomDispatch(
                            room_id=room.id,
                            message_seq=event.seq,
                            agent_id=aid,
                            reason="default",
                            chain_depth=0,
                        ))
                        dispatched = True
                room.updated_at = now
                notify_threads.append(room.thread_id)
        call.last_run_at = now
        call.next_run_at = schedules.next_after(call.schedule_kind, call.schedule_spec, call.timezone, now)
        count += 1
    await db.commit()
    if rt is not None:
        for tid in notify_threads:
            rt.hub.notify(tid)
        if dispatched:
            await rt.rooms.tick()
    if count:
        routine_events.publish(owner_id, "calendar_call.changed", {"count": count})
    return count

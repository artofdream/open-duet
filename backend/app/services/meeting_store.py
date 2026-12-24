"""Owner-scoped meeting state and atomic start/recap claims."""

from datetime import UTC, datetime, timedelta
from uuid import uuid4

from sqlalchemy import or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import Meeting
from app.db.transactions import begin_write

ACTIVE_STATES = ("queued", "joining", "authenticating", "waiting", "live")
TERMINAL_STATES = ("ended", "failed", "cancelled")
TRANSITIONS = {
    "scheduled": {"joining", "cancelled", "failed"},
    "queued": {"joining", "cancelled", "failed"},
    "joining": {"authenticating", "waiting", "live", "cancelled", "failed"},
    "authenticating": {"joining", "cancelled", "failed"},
    "waiting": {"live", "cancelled", "failed"},
    "live": {"ended", "failed", "cancelled"},
}
LEASE = timedelta(minutes=5)


class MeetingConflict(Exception):
    pass


async def get(db: AsyncSession, owner_id: str, meeting_id: str) -> Meeting | None:
    return await db.scalar(select(Meeting).where(Meeting.owner_id == owner_id, Meeting.id == meeting_id))


async def _locked(db: AsyncSession, owner_id: str, meeting_id: str) -> Meeting | None:
    await begin_write(db)
    return await db.scalar(
        select(Meeting).where(Meeting.owner_id == owner_id, Meeting.id == meeting_id)
        .with_for_update().execution_options(populate_existing=True)
    )


async def create(db: AsyncSession, *, owner_id: str, agent_id: int, thread_id: int,
                 title: str, url: str, disclosure: str, join_at: datetime | None,
                 reply_name: str | None) -> Meeting:
    await begin_write(db)
    if join_at is None:
        active = await db.scalar(select(Meeting).where(
            Meeting.owner_id == owner_id, Meeting.agent_id == agent_id, Meeting.state.in_(ACTIVE_STATES)
        ))
        if active is not None:
            if active.url == url and active.thread_id == thread_id:
                return active
            raise MeetingConflict("This agent already has an active meeting.")
    row = Meeting(
        id=str(uuid4()), owner_id=owner_id, agent_id=agent_id, thread_id=thread_id,
        title=title, url=url, disclosure=disclosure, join_at=join_at, reply_name=reply_name,
        state="scheduled" if join_at else "queued", events=[],
    )
    db.add(row)
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        raise MeetingConflict("This agent already has an active meeting.") from None
    await db.refresh(row)
    return row


async def list_for_thread(db: AsyncSession, owner_id: str, thread_id: int) -> list[Meeting]:
    return list(await db.scalars(select(Meeting).where(
        Meeting.owner_id == owner_id, Meeting.thread_id == thread_id,
    ).order_by(
        Meeting.state.in_((*ACTIVE_STATES, "scheduled")).desc(),
        Meeting.created_at.desc(), Meeting.id.desc(),
    ).limit(50)))


async def work(db: AsyncSession, owner_id: str, now: datetime) -> list[Meeting]:
    return list(await db.scalars(select(Meeting).where(
        Meeting.owner_id == owner_id,
        or_(
            (Meeting.state == "scheduled") & (Meeting.join_at <= now),
            Meeting.state.in_(ACTIVE_STATES) & (Meeting.updated_at < now - LEASE),
            Meeting.recap_status == "pending",
            (Meeting.recap_status == "running") & (Meeting.updated_at < now - LEASE),
        ),
    ).order_by(Meeting.join_at, Meeting.created_at)))


async def transition(db: AsyncSession, owner_id: str, meeting_id: str, target: str, *,
                     values: dict | None = None, stale_before: datetime | None = None) -> Meeting | None:
    row = await _locked(db, owner_id, meeting_id)
    if row is None or (stale_before is not None and row.updated_at >= stale_before):
        return None
    if target not in TRANSITIONS.get(row.state, ()):
        raise MeetingConflict(f"Meeting cannot move from {row.state} to {target}.")
    now = datetime.now(UTC)
    row.state = target
    row.updated_at = now
    if target == "live":
        row.live_at = now
    if target in TERMINAL_STATES:
        row.ended_at = now
    for name, value in (values or {}).items():
        setattr(row, name, value)
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        raise MeetingConflict("The agent is already in another meeting.") from None
    return row


async def update_active(db: AsyncSession, owner_id: str, meeting_id: str,
                        *, values: dict | None = None, event: dict | None = None) -> Meeting | None:
    row = await _locked(db, owner_id, meeting_id)
    if row is None or row.state not in ACTIVE_STATES:
        return None
    for name, value in (values or {}).items():
        setattr(row, name, value)
    if event is not None:
        row.events = [*row.events, event]
    row.updated_at = datetime.now(UTC)
    await db.commit()
    return row


async def claim_recap(db: AsyncSession, owner_id: str, meeting_id: str) -> Meeting | None:
    row = await _locked(db, owner_id, meeting_id)
    now = datetime.now(UTC)
    if row is None or not (
        row.recap_status == "pending" or (row.recap_status == "running" and row.updated_at < now - LEASE)
    ):
        return None
    row.recap_status = "running"
    row.updated_at = now
    await db.commit()
    return row


async def update_recap(db: AsyncSession, owner_id: str, meeting_id: str, **values) -> None:
    await db.execute(update(Meeting).where(
        Meeting.owner_id == owner_id, Meeting.id == meeting_id, Meeting.recap_status == "running",
    ).values(**values, updated_at=datetime.now(UTC)))
    await db.commit()

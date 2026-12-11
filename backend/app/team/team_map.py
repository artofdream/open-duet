"""Privacy-safe live Team Map projection: active delegation edges, room collaborations, and computers."""

from __future__ import annotations

from pathlib import Path

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.computers import local_browser_viewer
from app.computers.service import local_browser_enabled
from app.db.models import Agent, AgentJob, Computer, Room, RoomMember
from app.team.jobs import LIVE


async def build_team_map(db: AsyncSession, owner_id: str, *, state_dir: Path | None = None) -> dict:
    """Return IDs, states, labels and timestamps only — never message or prompt bodies."""
    agents = (
        await db.execute(
            select(Agent).where(Agent.owner_id == owner_id, Agent.archived_at.is_(None)).order_by(Agent.id)
        )
    ).scalars().all()
    visible_ids = {agent.id for agent in agents}

    # 1. Live non-terminal delegation edges between distinct visible agents.
    jobs = (
        await db.execute(
            select(AgentJob)
            .where(AgentJob.owner_id == owner_id, AgentJob.status.in_(LIVE))
            .order_by(AgentJob.created_at.desc(), AgentJob.id.desc())
        )
    ).scalars().all()
    queued: list[dict] = []
    running: list[dict] = []
    for job in jobs:
        if (
            job.requester_agent_id == job.assignee_agent_id
            or job.requester_agent_id not in visible_ids
            or job.assignee_agent_id not in visible_ids
        ):
            continue
        edge = {
            "job_id": job.id,
            "source_agent_id": job.requester_agent_id,
            "target_agent_id": job.assignee_agent_id,
            "mode": job.mode,
            "status": job.status,
            "thread_id": job.assignee_thread_id,
            "created_at": job.created_at.isoformat() if job.created_at else None,
        }
        if job.status in ("running", "needs_input"):
            running.append(edge)
        else:
            queued.append(edge)

    # 2. Active rooms linking 2+ distinct agents (rendered as collaboration links).
    rooms = (
        await db.execute(
            select(Room)
            .where(Room.owner_id == owner_id, Room.archived_at.is_(None), Room.deleting_at.is_(None))
            .order_by(Room.updated_at.desc(), Room.id.desc())
        )
    ).scalars().all()
    room_ids = [room.id for room in rooms]
    members_by_room: dict[int, list[int]] = {}
    if room_ids:
        members = (
            await db.execute(
                select(RoomMember).where(RoomMember.room_id.in_(room_ids), RoomMember.removed_at.is_(None))
            )
        ).scalars().all()
        for member in members:
            if member.agent_id in visible_ids:
                members_by_room.setdefault(member.room_id, []).append(member.agent_id)

    collaborations: list[dict] = []
    for room in rooms:
        agent_ids = list(dict.fromkeys(members_by_room.get(room.id, [])))
        if len(agent_ids) < 2:
            continue
        collaborations.append(
            {
                "room_id": room.id,
                "room_name": room.name,
                "agent_ids": agent_ids,
                "last_at": int(room.updated_at.timestamp() * 1000) if room.updated_at else 0,
            }
        )

    # 3. Per-agent computers (state + capability summary only).
    computer_rows = (
        await db.execute(
            select(Computer).where(
                Computer.owner_id == owner_id,
                Computer.agent_id.in_(visible_ids) if visible_ids else False,
                Computer.state != "deleting",
            )
        )
    ).scalars().all()
    computers = [
        {
            "id": comp.id,
            "agent_id": comp.agent_id,
            "provider": comp.provider,
            "kind": comp.kind,
            "state": comp.state,
            "browser_enabled": comp.browser_enabled,
        }
        for comp in computer_rows
    ]

    active_browsers: list[int] = []
    if state_dir is not None and local_browser_enabled():
        for aid in visible_ids:
            try:
                if local_browser_viewer.debug_port(local_browser_viewer.state_folder(state_dir, aid)) is not None:
                    active_browsers.append(aid)
            except OSError:
                continue

    return {
        "collaborations": collaborations,
        "queued": queued,
        "running": running,
        "computers": computers,
        "active_browsers": active_browsers,
    }

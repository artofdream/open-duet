"""Unified Approval Inbox service: aggregates approvals, questions, tasks,
notifications, active/pinned/finished threads, and system fixes into one model."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi import HTTPException
from sqlalchemy import and_, desc, exists, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import (
    Agent,
    AgentJob,
    Approval,
    Event,
    InboxSeenAsk,
    Notification,
    Routine,
    RoutineRun,
    Thread,
    Turn,
    WorkItem,
)
from app.db.transactions import begin_write
from app.schemas.inbox import (
    InboxApprovalDetail,
    InboxContextMessage,
    InboxCounts,
    InboxFixItem,
    InboxOrigin,
    InboxQuestionDetail,
    InboxRow,
    InboxThreadSummary,
    InboxViewResponse,
)
from app.services import (
    approval_allowlist,
    inbox_events,
    notification_feed,
    safety_floor,
    sentinel,
    thread_store,
)
from app.team import needs_you

DONE_LOOKBACK_DAYS = 7
MAX_DONE_ROWS = 30
MAX_NOTIF_ROWS = 120
MAX_FINISHED_THREADS = 12


def _aware(value: datetime | None) -> datetime:
    if value is None:
        return datetime.now(UTC)
    return value if value.tzinfo is not None else value.replace(tzinfo=UTC)


def _clip(text: str | None, limit: int) -> str:
    cleaned = " ".join((text or "").split())
    if len(cleaned) <= limit:
        return cleaned
    return cleaned[: limit - 1].rstrip() + "…"


def _command_of(tool: str, payload: dict | None) -> str | None:
    if not isinstance(payload, dict):
        return None
    cmd = payload.get("command")
    if (
        tool in approval_allowlist.COMMAND_TOOLS
        and isinstance(cmd, str)
        and cmd.strip()
    ):
        return cmd
    return None


def _held_reason(tool: str, command: str | None) -> str | None:
    if not command:
        return None
    reading = safety_floor.floor_reading(command)
    if reading is not None and not reading.clear:
        return reading.verdict.rule if reading.verdict else "Safety floor check"
    return None


def _is_ask_id(row_id: str) -> bool:
    return (
        row_id.startswith("approval:")
        or row_id.startswith("job_question:")
        or row_id.startswith("task_question:")
    )


def _group_and_reason_for_notif(notif: Notification) -> tuple[str, str, str]:
    reason = getattr(notif, "reason", None)
    group = getattr(notif, "group_kind", None)
    kind = notif.kind or "notice"
    if not reason:
        if kind in ("routine_completed", "delegation_completed"):
            reason = "finished"
        elif "fail" in kind or "miss" in kind or "interrupt" in kind or "due" in kind:
            reason = "notice"
        elif "reply" in kind:
            reason = "replied"
        else:
            reason = "messaged"
    if not group:
        group = "activity" if reason in ("finished", "shared") else "for_you"
    row_kind = (
        "result"
        if reason == "finished"
        else "message"
        if reason in ("messaged", "replied", "mentioned")
        else "notice"
    )
    return group, reason, row_kind


async def _seen_ask_map(db: AsyncSession, owner_id: str) -> dict[str, InboxSeenAsk]:
    rows = (
        await db.scalars(select(InboxSeenAsk).where(InboxSeenAsk.owner_id == owner_id))
    ).all()
    return {row.ask_key: row for row in rows}


async def _set_ask_seen(
    db: AsyncSession, owner_id: str, ask_keys: list[str], seen: bool
) -> None:
    if not ask_keys:
        return
    await begin_write(db)
    existing = {
        row.ask_key: row
        for row in (
            await db.scalars(
                select(InboxSeenAsk).where(
                    InboxSeenAsk.owner_id == owner_id,
                    InboxSeenAsk.ask_key.in_(ask_keys),
                )
            )
        ).all()
    }
    now = datetime.now(UTC)
    for key in ask_keys:
        rec = existing.get(key)
        if rec is None:
            db.add(
                InboxSeenAsk(
                    owner_id=owner_id,
                    ask_key=key,
                    seen_at=now if seen else None,
                    unread_override=not seen,
                )
            )
        else:
            rec.seen_at = now if seen else None
            rec.unread_override = not seen
    await db.commit()


async def build_view(
    rt: Any,
    db: AsyncSession,
    owner_id: str,
    *,
    q: str | None = None,
    include_done: bool = True,
) -> InboxViewResponse:
    """Build the full unified Approval Inbox view for `owner_id`."""
    agents = {
        a.id: a
        for a in (
            await db.scalars(select(Agent).where(Agent.owner_id == owner_id))
        ).all()
    }
    seen_map = await _seen_ask_map(db, owner_id)
    rows: list[InboxRow] = []

    # 1. Pending tool/command/screen approvals across running turns
    pending_approvals = (
        await db.execute(
            select(Approval, Thread)
            .join(Thread, Thread.id == Approval.thread_id)
            .join(Turn, Turn.id == Approval.turn_id)
            .where(
                Thread.owner_id == owner_id,
                Approval.status == "pending",
                Turn.status == "running",
            )
            .order_by(Approval.created_at.desc(), Approval.id.desc())
        )
    ).all()

    open_ask_keys: set[str] = set()
    for approval, thread in pending_approvals:
        key = f"approval:{approval.id}"
        open_ask_keys.add(key)
        seen = seen_map.get(key)
        unread = (
            bool(seen.unread_override)
            if seen is not None and seen.unread_override
            else (seen is None or seen.seen_at is None)
        )
        agent = agents.get(thread.agent_id) if thread.agent_id else None
        cmd = _command_of(approval.tool, approval.input)
        held = _held_reason(approval.tool, cmd)
        headline = _clip(
            approval.summary or f"Allow {approval.tool}",
            120,
        )
        rows.append(
            InboxRow(
                id=key,
                kind="ask",
                tab="needs-you",
                group="for_you",
                reason="approval",
                from_name=agent.name if agent else "Assistant",
                from_agent_id=agent.id if agent else None,
                headline=headline,
                text=_clip(cmd or approval.summary or approval.tool, 400),
                at=_aware(approval.created_at),
                unread=unread,
                replies=False,
                origin=InboxOrigin(
                    thread_id=thread.id,
                    thread_title=thread.title or "Conversation",
                    agent_id=agent.id if agent else None,
                    agent_name=agent.name if agent else None,
                    room_id=thread.room_id,
                    job_id=thread.job_id,
                ),
                approval=InboxApprovalDetail(
                    approval_id=approval.id,
                    tool=approval.tool,
                    approval_kind=approval.kind,
                    summary=approval.summary,
                    input=approval.input or {},
                    command=cmd,
                    can_always_allow=cmd is not None,
                    held_reason=held,
                    status=approval.status,
                ),
            )
        )

    # 2. AgentJob parked questions (`status == 'needs_input'`)
    job_questions = (
        await db.scalars(
            select(AgentJob)
            .where(
                AgentJob.owner_id == owner_id,
                AgentJob.status == "needs_input",
                AgentJob.question.is_not(None),
            )
            .order_by(AgentJob.id.desc())
            .limit(100)
        )
    ).all()
    for job in job_questions:
        key = f"job_question:{job.id}"
        open_ask_keys.add(key)
        seen = seen_map.get(key)
        unread = (
            bool(seen.unread_override)
            if seen is not None and seen.unread_override
            else (seen is None or seen.seen_at is None)
        )
        target_tid = (
            job.requester_thread_id
            if job.reply == "wait"
            else (job.assignee_thread_id or job.requester_thread_id)
        )
        thread = await db.get(Thread, target_tid) if target_tid else None
        agent = agents.get(job.assignee_agent_id)
        rows.append(
            InboxRow(
                id=key,
                kind="ask",
                tab="needs-you",
                group="for_you",
                reason="asked",
                from_name=agent.name if agent else f"Agent #{job.assignee_agent_id}",
                from_agent_id=job.assignee_agent_id,
                headline=_clip(job.question, 120),
                text=job.question or "",
                at=_aware(job.last_activity_at or job.created_at),
                unread=unread,
                replies=True,
                origin=InboxOrigin(
                    thread_id=thread.id if thread else target_tid,
                    thread_title=thread.title if thread else "Team work",
                    agent_id=agent.id if agent else None,
                    agent_name=agent.name if agent else None,
                    job_id=job.id,
                ),
                question=InboxQuestionDetail(
                    source="agent_job",
                    prompt=job.question or "",
                    allow_custom=True,
                ),
            )
        )

    # 3. WorkItem board task questions (`question_text` set)
    task_questions = (
        await db.scalars(
            select(WorkItem)
            .where(
                WorkItem.owner_id == owner_id,
                WorkItem.archived.is_(False),
                WorkItem.question_text.is_not(None),
            )
            .order_by(WorkItem.question_asked_at.desc(), WorkItem.id.desc())
            .limit(100)
        )
    ).all()
    for item in task_questions:
        key = f"task_question:{item.id}"
        open_ask_keys.add(key)
        seen = seen_map.get(key)
        unread = (
            bool(seen.unread_override)
            if seen is not None and seen.unread_override
            else (seen is None or seen.seen_at is None)
        )
        agent_id = item.holder_agent_id or item.agent_id
        agent = agents.get(agent_id) if agent_id else None
        rows.append(
            InboxRow(
                id=key,
                kind="ask",
                tab="needs-you",
                group="for_you",
                reason="asked",
                from_name=agent.name if agent else "Task Agent",
                from_agent_id=agent.id if agent else None,
                headline=_clip(item.question_text, 120),
                text=item.question_text or "",
                at=_aware(item.question_asked_at or item.updated_at),
                unread=unread,
                replies=True,
                origin=InboxOrigin(
                    thread_id=item.thread_id,
                    thread_title=item.title,
                    agent_id=agent.id if agent else None,
                    agent_name=agent.name if agent else None,
                    work_item_id=item.id,
                ),
                question=InboxQuestionDetail(
                    source="work_item",
                    prompt=item.question_text or "",
                    allow_custom=True,
                ),
            )
        )

    # 4. Notifications (info + activity + done), deduped when unread dedup_key matches
    notifs = (
        await db.scalars(
            select(Notification)
            .where(Notification.owner_id == owner_id)
            .order_by(Notification.created_at.desc(), Notification.id.desc())
            .limit(MAX_NOTIF_ROWS)
        )
    ).all()
    seen_dedup_unread: set[str] = set()
    thread_cache: dict[int, Thread] = {}
    for notif in notifs:
        if notif.read_at is None and notif.dedup_key:
            if notif.dedup_key in seen_dedup_unread:
                continue
            seen_dedup_unread.add(notif.dedup_key)
        group, reason, row_kind = _group_and_reason_for_notif(notif)
        unread = notif.read_at is None
        is_done = bool(notif.done_at is not None or (row_kind == "result" and not unread))
        tab: str = "done" if is_done else "info"
        thread = None
        if notif.thread_id:
            if notif.thread_id not in thread_cache:
                loaded = await db.get(Thread, notif.thread_id)
                if loaded is not None:
                    thread_cache[notif.thread_id] = loaded
            thread = thread_cache.get(notif.thread_id)
        agent_id = notif.agent_id or (thread.agent_id if thread else None)
        agent = agents.get(agent_id) if agent_id else None
        rows.append(
            InboxRow(
                id=f"notif:{notif.id}",
                kind=row_kind,  # type: ignore[arg-type]
                tab=tab,  # type: ignore[arg-type]
                group=group,  # type: ignore[arg-type]
                reason=reason,  # type: ignore[arg-type]
                from_name=agent.name if agent else "Workspace",
                from_agent_id=agent.id if agent else None,
                headline=_clip(notif.title, 120),
                text=notif.body or notif.title,
                at=_aware(notif.created_at),
                unread=unread,
                replies=bool(notif.thread_id),
                outcome="Done" if notif.done_at else ("Read" if tab == "done" else None),
                origin=InboxOrigin(
                    thread_id=notif.thread_id,
                    thread_title=thread.title if thread else None,
                    agent_id=agent.id if agent else None,
                    agent_name=agent.name if agent else None,
                    routine_id=notif.routine_id,
                    run_id=notif.run_id,
                    work_item_id=notif.work_item_id,
                    job_id=notif.job_id,
                ),
            )
        )

    # 5. Settled approvals in the recent lookback window for Done visibility
    if include_done:
        since = datetime.now(UTC) - timedelta(days=DONE_LOOKBACK_DAYS)
        settled = (
            await db.execute(
                select(Approval, Thread)
                .join(Thread, Thread.id == Approval.thread_id)
                .where(
                    Thread.owner_id == owner_id,
                    Approval.status != "pending",
                    Approval.created_at >= since,
                )
                .order_by(Approval.decided_at.desc(), Approval.created_at.desc())
                .limit(MAX_DONE_ROWS)
            )
        ).all()
        for approval, thread in settled:
            agent = agents.get(thread.agent_id) if thread.agent_id else None
            rows.append(
                InboxRow(
                    id=f"approval:{approval.id}",
                    kind="ask",
                    tab="done",
                    group="for_you",
                    reason="approval",
                    from_name=agent.name if agent else "Assistant",
                    from_agent_id=agent.id if agent else None,
                    headline=_clip(approval.summary or approval.tool, 120),
                    text=_clip(approval.summary or approval.tool, 300),
                    at=_aware(approval.decided_at or approval.created_at),
                    unread=False,
                    replies=False,
                    outcome=approval.status.capitalize(),
                    origin=InboxOrigin(
                        thread_id=thread.id,
                        thread_title=thread.title or "Conversation",
                        agent_id=agent.id if agent else None,
                        agent_name=agent.name if agent else None,
                    ),
                    approval=InboxApprovalDetail(
                        approval_id=approval.id,
                        tool=approval.tool,
                        approval_kind=approval.kind,
                        summary=approval.summary,
                        input=approval.input or {},
                        status=approval.status,
                    ),
                )
            )

    # Filter search if requested
    if q and q.strip():
        words = q.lower().split()
        filtered: list[InboxRow] = []
        for r in rows:
            hay = " ".join(
                [
                    r.from_name,
                    r.origin.thread_title or "",
                    r.headline,
                    r.text,
                    r.reason,
                ]
            ).lower()
            if all(w in hay for w in words):
                filtered.append(r)
        rows = filtered

    # Sort: open/unread active items first (newest first), then done items (newest first)
    active_rows = sorted(
        [r for r in rows if r.tab != "done"], key=lambda r: r.at.timestamp(), reverse=True
    )
    done_rows = (
        sorted([r for r in rows if r.tab == "done"], key=lambda r: r.at.timestamp(), reverse=True)[:MAX_DONE_ROWS]
        if include_done
        else []
    )

    # Cross-agent thread lists (Active, Pinned, Finished)
    all_threads = (
        await db.scalars(
            select(Thread)
            .where(Thread.owner_id == owner_id, Thread.archived_at.is_(None))
            .order_by(Thread.updated_at.desc(), Thread.id.desc())
            .limit(120)
        )
    ).all()
    tids = [t.id for t in all_threads]
    live_map = await thread_store.thread_live_status_map(db, owner_id, tids)

    thread_summaries: list[InboxThreadSummary] = []
    for t in all_threads:
        live = live_map.get(t.id, {})
        agent = agents.get(t.agent_id) if t.agent_id else None
        is_working = bool(live.get("is_working", False))
        is_waiting = bool(live.get("is_waiting", False))
        last_read_seq = getattr(t, "last_read_seq", 0) or 0
        has_unread = (t.last_seq or 0) > last_read_seq and not is_working
        thread_summaries.append(
            InboxThreadSummary(
                id=t.id,
                title=t.title,
                agent_id=t.agent_id,
                agent_name=agent.name if agent else None,
                kind=t.kind,
                room_id=t.room_id,
                pinned=bool(t.pinned),
                session_state=t.session_state,
                is_working=is_working,
                is_waiting=is_waiting,
                waiting_kind=live.get("waiting_kind"),
                pending_approvals_count=int(live.get("pending_approvals_count", 0)),
                waiting_for_teammates=bool(live.get("waiting_for_teammates", False)),
                open_asks_count=int(live.get("open_asks_count", 0)),
                has_unread=has_unread,
                updated_at=_aware(t.updated_at),
            )
        )

    active_threads = [
        ts
        for ts in thread_summaries
        if ts.is_working
        or ts.is_waiting
        or ts.waiting_for_teammates
        or ts.session_state == "broken"
        or ts.has_unread
    ]
    pinned_threads = [ts for ts in thread_summaries if ts.pinned]
    finished_threads = [
        ts
        for ts in thread_summaries
        if not ts.is_working
        and not ts.is_waiting
        and not ts.waiting_for_teammates
        and ts.session_state != "broken"
    ][:MAX_FINISHED_THREADS]

    # System & engine health fixes
    fixes: list[InboxFixItem] = []
    try:
        engines = await rt.engine_statuses() if hasattr(rt, "engine_statuses") else []
    except Exception:
        engines = []
    try:
        report = sentinel.scan()
        issues = report.get("issues", []) if isinstance(report, dict) else []
    except Exception:
        issues = []
    collected = await needs_you.collect(
        db, owner_id, now=datetime.now(UTC), engines=engines, issues=issues
    )
    for item in collected:
        if item.kind in ("signed_out", "out_of_credit", "usage_limit", "repeated_failure", "routine"):
            href = (
                f"/chat?thread={item.thread_id}"
                if item.thread_id
                else "/settings/engines/"
                if item.kind in ("signed_out", "out_of_credit")
                else "/chat?panel=usage"
                if item.kind == "usage_limit"
                else f"/automations?routine={item.routine_id}"
                if item.routine_id
                else None
            )
            fixes.append(
                InboxFixItem(
                    key=item.key,
                    kind=item.kind,
                    title=item.title,
                    detail=item.detail,
                    thread_id=item.thread_id,
                    routine_id=item.routine_id,
                    work_item_id=item.work_item_id,
                    source=item.source,
                    href=href,
                )
            )

    needs_you_count = sum(1 for r in active_rows if r.tab == "needs-you")
    for_you_count = sum(
        1
        for r in active_rows
        if r.group == "for_you" and (r.tab == "needs-you" or r.unread)
    )
    activity_unread = sum(
        1 for r in active_rows if r.group == "activity" and r.unread
    )
    active_running = sum(1 for ts in active_threads if ts.is_working)

    return InboxViewResponse(
        rows=[*active_rows, *done_rows],
        counts=InboxCounts(
            for_you=for_you_count,
            needs_you=needs_you_count,
            activity_unread=activity_unread,
            active_running=active_running,
            total_done=len(done_rows),
        ),
        active_threads=active_threads,
        pinned_threads=pinned_threads,
        finished_threads=finished_threads,
        fixes=fixes,
    )


def _row_number(row_id: str, prefix: str) -> int:
    try:
        return int(row_id.removeprefix(prefix))
    except ValueError:
        raise HTTPException(status_code=404, detail="Inbox item not found") from None


async def read_context(
    db: AsyncSession, owner_id: str, row_id: str
) -> list[InboxContextMessage]:
    """Return up to 8 recent transcript lines leading up to an inbox row's origin."""
    thread_id: int | None = None
    if row_id.startswith("approval:"):
        app_id = row_id.removeprefix("approval:")
        row = await db.get(Approval, app_id)
        thread_id = row.thread_id if row else None
    elif row_id.startswith("job_question:"):
        job_id = _row_number(row_id, "job_question:")
        job = await db.get(AgentJob, job_id)
        if job and job.owner_id == owner_id:
            thread_id = (
                job.assignee_thread_id or job.requester_thread_id
            )
    elif row_id.startswith("task_question:"):
        item_id = _row_number(row_id, "task_question:")
        item = await db.get(WorkItem, item_id)
        if item and item.owner_id == owner_id:
            thread_id = item.thread_id
    elif row_id.startswith("notif:"):
        nid = _row_number(row_id, "notif:")
        notif = await db.get(Notification, nid)
        if notif and notif.owner_id == owner_id:
            thread_id = notif.thread_id

    if thread_id is None:
        return []
    thread = await db.get(Thread, thread_id)
    if thread is None or thread.owner_id != owner_id:
        return []

    events = (
        await db.scalars(
            select(Event)
            .where(
                Event.thread_id == thread_id,
                Event.type.in_(("user.message", "assistant.message", "turn.started")),
            )
            .order_by(Event.seq.desc())
            .limit(8)
        )
    ).all()
    out: list[InboxContextMessage] = []
    for ev in reversed(events):
        data = ev.data or {}
        if ev.type in ("user.message", "turn.started"):
            text = (data.get("text") or data.get("prompt_text") or "").strip()
            if text:
                out.append(
                    InboxContextMessage(
                        role="user",
                        text=_clip(text, 800),
                        at=getattr(ev, "created_at", None),
                    )
                )
        elif ev.type == "assistant.message":
            text = (data.get("text") or "").strip()
            if text:
                out.append(
                    InboxContextMessage(
                        role="assistant",
                        text=_clip(text, 1200),
                        at=getattr(ev, "created_at", None),
                    )
                )
    return out


async def mark_row_read(
    db: AsyncSession, owner_id: str, row_id: str, read: bool
) -> bool:
    if row_id.startswith("notif:"):
        try:
            nid = int(row_id.removeprefix("notif:"))
        except ValueError:
            return False
        ok = (
            await notification_feed.mark_read(db, owner_id, nid)
            if read
            else await notification_feed.mark_unread(db, owner_id, nid)
        )
        if ok:
            inbox_events.publish(owner_id, "inbox.changed", {"row_id": row_id})
        return ok
    if _is_ask_id(row_id):
        await _set_ask_seen(db, owner_id, [row_id], seen=read)
        inbox_events.publish(owner_id, "inbox.changed", {"row_id": row_id})
        return True
    return False


async def mark_row_done(db: AsyncSession, owner_id: str, row_id: str) -> None:
    if _is_ask_id(row_id):
        # Verify whether ask is still open
        if row_id.startswith("approval:"):
            app = await db.get(Approval, row_id.removeprefix("approval:"))
            if app and app.status == "pending":
                raise HTTPException(
                    status_code=409,
                    detail={
                        "error_code": "ask_cannot_be_done",
                        "message": "Allow or deny this open approval before marking it done.",
                    },
                )
            await _set_ask_seen(db, owner_id, [row_id], seen=True)
            return
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "ask_cannot_be_done",
                "message": "Answer or dismiss this open question before marking it done.",
            },
        )
    if row_id.startswith("notif:"):
        try:
            nid = int(row_id.removeprefix("notif:"))
        except ValueError:
            raise HTTPException(status_code=404, detail="Inbox item not found") from None
        if not await notification_feed.mark_done(db, owner_id, nid):
            raise HTTPException(status_code=404, detail="Inbox item not found")
        inbox_events.publish(owner_id, "inbox.changed", {"row_id": row_id})
        return
    raise HTTPException(status_code=404, detail="Inbox item not found")


async def mark_all_read(rt: Any, db: AsyncSession, owner_id: str) -> int:
    count = await notification_feed.mark_all_read(db, owner_id)
    view = await build_view(rt, db, owner_id, include_done=False)
    ask_keys = [r.id for r in view.rows if r.tab == "needs-you"]
    if ask_keys:
        await _set_ask_seen(db, owner_id, ask_keys, seen=True)
        count += len(ask_keys)
    inbox_events.publish(owner_id, "inbox.changed", {"read_all": True})
    return count

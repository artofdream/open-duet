"""Unified Approval Inbox router: aggregate view, SSE stream, read/done state,
and inline approval / question / reply actions."""

from __future__ import annotations

from datetime import UTC, datetime

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import StreamingResponse
from sqlalchemy import select, update

from app.auth.middleware import principal_of
from app.auth.policy import has_permission
from app.db.models import AgentJob, Approval, Notification, Thread, WorkColumn, WorkItem
from app.db.transactions import begin_write
from app.routers.threads import _setup_allowed, get_runtime
from app.schemas.inbox import (
    InboxApproveRequest,
    InboxApproveResponse,
    InboxContextMessage,
    InboxCounts,
    InboxReplyRequest,
    InboxReplyResponse,
    InboxViewResponse,
)
from app.services import (
    approval_allowlist,
    inbox_events,
    inbox_service,
    notification_feed,
    thread_store,
)
from app.services.local_access_policy import require_local_access
from app.services.thread_runtime import ThreadRuntime

def _row_number(row_id: str, prefix: str, what: str) -> int:
    """The numeric part of `<prefix><n>`; a malformed id is a 404, never a 500."""
    try:
        return int(row_id.removeprefix(prefix))
    except ValueError:
        raise HTTPException(status_code=404, detail=f"{what} not found") from None


router = APIRouter(
    prefix="/inbox",
    tags=["Inbox"],
    dependencies=[Depends(require_local_access)],
)


@router.get("", response_model=InboxViewResponse)
async def get_inbox(
    q: str | None = Query(default=None, max_length=200),
    include_done: bool = True,
    rt: ThreadRuntime = Depends(get_runtime),
):
    async with rt.session() as db:
        return await inbox_service.build_view(
            rt, db, rt.owner_id, q=q, include_done=include_done
        )


@router.get("/count", response_model=InboxCounts)
async def get_inbox_count(rt: ThreadRuntime = Depends(get_runtime)):
    async with rt.session() as db:
        view = await inbox_service.build_view(
            rt, db, rt.owner_id, include_done=False
        )
        return view.counts


@router.get("/stream")
async def stream_inbox(rt: ThreadRuntime = Depends(get_runtime)):
    """Server-sent events stream for real-time Inbox & Task Board state changes."""
    return StreamingResponse(
        inbox_events.stream_frames(rt.owner_id),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"},
    )


@router.get("/{row_id}/context", response_model=list[InboxContextMessage])
async def get_inbox_context(
    row_id: str, rt: ThreadRuntime = Depends(get_runtime)
):
    async with rt.session() as db:
        return await inbox_service.read_context(db, rt.owner_id, row_id)


@router.post("/read-all", response_model=InboxCounts)
async def mark_all_read(rt: ThreadRuntime = Depends(get_runtime)):
    async with rt.session() as db:
        await inbox_service.mark_all_read(rt, db, rt.owner_id)
        view = await inbox_service.build_view(
            rt, db, rt.owner_id, include_done=False
        )
        return view.counts


@router.post("/{row_id}/read", status_code=204)
async def mark_read(row_id: str, rt: ThreadRuntime = Depends(get_runtime)):
    async with rt.session() as db:
        ok = await inbox_service.mark_row_read(db, rt.owner_id, row_id, True)
    if not ok:
        raise HTTPException(status_code=404, detail="Inbox item not found")
    return Response(status_code=204)


@router.post("/{row_id}/unread", status_code=204)
async def mark_unread(row_id: str, rt: ThreadRuntime = Depends(get_runtime)):
    async with rt.session() as db:
        ok = await inbox_service.mark_row_read(db, rt.owner_id, row_id, False)
    if not ok:
        raise HTTPException(status_code=404, detail="Inbox item not found")
    return Response(status_code=204)


@router.post("/{row_id}/done", status_code=204)
async def mark_done(row_id: str, rt: ThreadRuntime = Depends(get_runtime)):
    async with rt.session() as db:
        await inbox_service.mark_row_done(db, rt.owner_id, row_id)
    return Response(status_code=204)


@router.post(
    "/{row_id}/approve",
    response_model=InboxApproveResponse,
    response_model_exclude_none=True,
)
async def approve_inbox_row(
    row_id: str,
    payload: InboxApproveRequest,
    request: Request,
    rt: ThreadRuntime = Depends(get_runtime),
):
    if not row_id.startswith("approval:"):
        raise HTTPException(
            status_code=400, detail="Only approval items can be approved here."
        )
    approval_id = row_id.removeprefix("approval:")
    principal = principal_of(request.scope)
    if not has_permission(principal, "approve"):
        raise HTTPException(
            status_code=403,
            detail={
                "error_code": "permission_denied",
                "message": "You do not have permission to answer commands. Ask an admin.",
            },
        )
    async with rt.session() as db:
        approval = await thread_store.get_approval(db, approval_id)
        thread = await thread_store.get_thread(db, approval.thread_id) if approval else None
    if approval is None or thread is None or thread.owner_id != rt.owner_id:
        raise HTTPException(status_code=404, detail="Approval not found")

    may_remember = has_permission(principal, "rules")
    named = principal is not None and principal.person_id is not None
    won = await rt.answer_approval(
        approval_id,
        payload.decision,
        remember=payload.remember and may_remember,
        person_id=principal.person_id if named else None,
        person_label=principal.label if named else None,
    )
    if not won:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "approval_not_waiting",
                "message": "That request is no longer waiting for an answer.",
            },
        )
    async with rt.session() as db:
        await inbox_service.mark_row_read(db, rt.owner_id, row_id, True)
    inbox_events.publish(rt.owner_id, "inbox.changed", {"row_id": row_id})

    if payload.remember and payload.decision == "allow" and not may_remember:
        return InboxApproveResponse(
            decision=payload.decision,
            remember_error="Allowed this once. Saving a standing rule needs the owner's permission.",
        )
    if not (payload.remember and payload.decision == "allow"):
        return InboxApproveResponse(decision=payload.decision)

    async with rt.session() as db:
        rule, why = await approval_allowlist.remembered_rule(
            db, rt.owner_id, approval.tool, approval.input, thread.workspace_path
        )
    return InboxApproveResponse(
        decision=payload.decision,
        rule_id=rule.id if rule else None,
        remember_error=why,
    )


@router.post("/{row_id}/reply", response_model=InboxReplyResponse)
async def reply_inbox_row(
    row_id: str,
    payload: InboxReplyRequest,
    request: Request,
    rt: ThreadRuntime = Depends(get_runtime),
):
    principal = principal_of(request.scope)
    person_id = principal.person_id if principal else None
    person_label = principal.label if principal and principal.person_id is not None else None
    person_is_owner = principal is None or principal.person_id is None or principal.role == "owner"
    text = payload.text.strip()
    if not text:
        raise HTTPException(status_code=422, detail="Reply cannot be empty.")

    target_thread_id: int | None = None
    if row_id.startswith("task_question:"):
        item_id = _row_number(row_id, "task_question:", "Task")
        async with rt.session() as db:
            await begin_write(db)
            item = await db.get(WorkItem, item_id, with_for_update=True)
            if item is None or item.owner_id != rt.owner_id:
                await db.rollback()
                raise HTTPException(status_code=404, detail="Task not found")
            if item.question_text is None:
                # Already answered (a double click or a replay): never send a second turn.
                await db.rollback()
                raise HTTPException(status_code=409, detail="This question was already answered.")
            if item.thread_id is None:
                await db.rollback()
                raise HTTPException(status_code=409, detail="This task has no conversation to answer in.")
            target_thread_id = item.thread_id
            # Claim the question under the lock; it is put back below if the turn cannot start.
            previous = (item.question_text, item.question_asked_at, item.column_id)
            item.question_text = None
            item.question_asked_at = None
            item.revision += 1
            item.updated_at = datetime.now(UTC)
            # Move back into In progress if a Doing column exists
            doing_col = await db.scalar(
                select(WorkColumn).where(
                    WorkColumn.board_id == item.board_id,
                    WorkColumn.key == "doing",
                )
            )
            if doing_col is not None:
                item.column_id = doing_col.id
            await db.commit()
        try:
            await rt.send_turn(
                target_thread_id,
                f"Answer from the person: {text}",
                configuration_allowed=principal is None or principal.is_admin,
                setup_allowed=_setup_allowed(principal),
                person_id=person_id,
                person_label=person_label,
                person_is_owner=person_is_owner,
            )
        except Exception:
            async with rt.session() as db:
                await begin_write(db)
                item = await db.get(WorkItem, item_id, with_for_update=True)
                if item is not None and item.question_text is None:
                    item.question_text, item.question_asked_at, item.column_id = previous
                    item.revision += 1
                    item.updated_at = datetime.now(UTC)
                await db.commit()
            inbox_events.publish(rt.owner_id, "inbox.changed", {"row_id": row_id})
            raise
        async with rt.session() as db:
            await inbox_service.mark_row_read(db, rt.owner_id, row_id, True)
        inbox_events.publish(rt.owner_id, "inbox.changed", {"row_id": row_id})
        return InboxReplyResponse(ok=True, thread_id=target_thread_id, settled=True)

    if row_id.startswith("job_question:"):
        job_id = _row_number(row_id, "job_question:", "Job")
        async with rt.session() as db:
            job = await db.get(AgentJob, job_id)
            if job is None or job.owner_id != rt.owner_id:
                raise HTTPException(status_code=404, detail="Job not found")
            target_thread_id = (
                job.requester_thread_id
                if job.reply == "wait"
                else (job.assignee_thread_id or job.requester_thread_id)
            )
        if target_thread_id is None:
            raise HTTPException(status_code=409, detail="This job has no active thread to reply to.")
        await rt.send_turn(
            target_thread_id,
            text,
            configuration_allowed=principal is None or principal.is_admin,
            setup_allowed=_setup_allowed(principal),
            person_id=person_id,
            person_label=person_label,
            person_is_owner=person_is_owner,
        )
        async with rt.session() as db:
            await inbox_service.mark_row_read(db, rt.owner_id, row_id, True)
        inbox_events.publish(rt.owner_id, "inbox.changed", {"row_id": row_id})
        return InboxReplyResponse(ok=True, thread_id=target_thread_id, settled=True)

    if row_id.startswith("notif:"):
        nid = _row_number(row_id, "notif:", "Inbox item")
        async with rt.session() as db:
            notif = await db.get(Notification, nid)
            if notif is None or notif.owner_id != rt.owner_id:
                raise HTTPException(status_code=404, detail="Inbox item not found")
            target_thread_id = notif.thread_id
        if target_thread_id is not None:
            await rt.send_turn(
                target_thread_id,
                text,
                configuration_allowed=principal is None or principal.is_admin,
                setup_allowed=_setup_allowed(principal),
                person_id=person_id,
                person_label=person_label,
                person_is_owner=person_is_owner,
            )
        async with rt.session() as db:
            await notification_feed.mark_done(db, rt.owner_id, nid)
        inbox_events.publish(rt.owner_id, "inbox.changed", {"row_id": row_id})
        return InboxReplyResponse(ok=True, thread_id=target_thread_id, settled=True)

    raise HTTPException(status_code=400, detail="This inbox item does not accept a reply.")


@router.post("/{row_id}/dismiss-question", status_code=204)
async def dismiss_question(row_id: str, rt: ThreadRuntime = Depends(get_runtime)):
    if row_id.startswith("task_question:"):
        item_id = _row_number(row_id, "task_question:", "Task")
        async with rt.session() as db:
            await begin_write(db)
            item = await db.get(WorkItem, item_id, with_for_update=True)
            if item is None or item.owner_id != rt.owner_id:
                await db.rollback()
                raise HTTPException(status_code=404, detail="Task not found")
            item.question_text = None
            item.question_asked_at = None
            item.holder_agent_id = None
            item.holder_since = None
            item.revision += 1
            item.updated_at = datetime.now(UTC)
            ready_col = await db.scalar(
                select(WorkColumn).where(
                    WorkColumn.board_id == item.board_id,
                    WorkColumn.key == "ready",
                )
            )
            if ready_col is not None:
                item.column_id = ready_col.id
            await db.commit()
        inbox_events.publish(rt.owner_id, "inbox.changed", {"row_id": row_id})
        return Response(status_code=204)

    if row_id.startswith("job_question:"):
        job_id = _row_number(row_id, "job_question:", "Job")
        async with rt.session() as db:
            job = await db.get(AgentJob, job_id)
            if job is None or job.owner_id != rt.owner_id:
                raise HTTPException(status_code=404, detail="Job not found")
        if hasattr(rt, "team_jobs") and rt.team_jobs is not None:
            await rt.team_jobs.cancel(job_id, outcome="cancelled")
        else:
            async with rt.session() as db:
                await begin_write(db)
                await db.execute(
                    update(AgentJob)
                    .where(AgentJob.id == job_id)
                    .values(status="cancelled", question=None, finished_at=datetime.now(UTC))
                )
                await db.commit()
        inbox_events.publish(rt.owner_id, "inbox.changed", {"row_id": row_id})
        return Response(status_code=204)

    raise HTTPException(status_code=404, detail="Question not found")

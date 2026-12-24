"""Meeting requests scoped to the owning conversation."""

from fastapi import APIRouter, Depends, HTTPException
from pydantic import ValidationError

from app.meetings import invite, runtime as meeting_runtime
from app.schemas.meeting import MEETING_DISCLOSURE, MeetingInviteRequest, MeetingJoinRequest, MeetingListResponse, MeetingResponse
from app.services import meeting_store, thread_store
from app.services.local_access_policy import require_local_access
from app.services.thread_runtime import ThreadRuntime, runtime as default_runtime

router = APIRouter(prefix="/threads", tags=["Meetings"], dependencies=[Depends(require_local_access)])


def get_runtime() -> ThreadRuntime:
    return default_runtime


def _response(row) -> MeetingResponse:
    result = MeetingResponse.model_validate(row)
    result.stopping = row.state in meeting_store.ACTIVE_STATES and meeting_runtime.is_stopping(row.id)
    return result


async def _owned_thread(rt: ThreadRuntime, thread_id: int):
    async with rt.session() as db:
        thread = await thread_store.get_thread(db, thread_id)
    if thread is None or thread.owner_id != rt.owner_id:
        raise HTTPException(status_code=404, detail="Conversation not found.")
    return thread


@router.post("/{thread_id}/meetings", response_model=MeetingResponse, status_code=202)
async def request_meeting(thread_id: int, payload: MeetingJoinRequest, rt: ThreadRuntime = Depends(get_runtime)):
    thread = await _owned_thread(rt, thread_id)
    if thread.agent_id is None or thread.kind != "chat":
        raise HTTPException(status_code=409, detail="Open a direct conversation with an agent to start meeting notes.")
    problem = meeting_runtime.ready_problem()
    if problem:
        raise HTTPException(status_code=503, detail=problem)
    if (payload.reply_name or "").strip() and not meeting_runtime.replies_supported(rt, thread.provider):
        raise HTTPException(status_code=409, detail="Replies in meeting chat are not available with this engine. Turn them off to take notes.")
    try:
        async with rt.session() as db:
            row = await meeting_store.create(
                db, owner_id=rt.owner_id, agent_id=thread.agent_id, thread_id=thread_id,
                title=(payload.title or "").strip() or "Google Meet call", url=payload.url,
                disclosure=MEETING_DISCLOSURE, join_at=payload.join_at,
                reply_name=(payload.reply_name or "").strip() or None,
            )
    except meeting_store.MeetingConflict as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from None
    if row.state == "queued":
        meeting_runtime.start(rt, row.id)
    return _response(row)


@router.post("/{thread_id}/meetings/invite", response_model=MeetingJoinRequest)
async def preview_invite(thread_id: int, payload: MeetingInviteRequest, rt: ThreadRuntime = Depends(get_runtime)):
    await _owned_thread(rt, thread_id)
    try:
        return invite.parse_invite(payload.invite, payload.time_zone)
    except ValidationError as exc:
        raise HTTPException(status_code=422, detail=exc.errors()[0]["msg"]) from None
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None


@router.get("/{thread_id}/meetings", response_model=MeetingListResponse)
async def list_meetings(thread_id: int, rt: ThreadRuntime = Depends(get_runtime)):
    await _owned_thread(rt, thread_id)
    async with rt.session() as db:
        rows = await meeting_store.list_for_thread(db, rt.owner_id, thread_id)
    return MeetingListResponse(meetings=[_response(row) for row in rows])


@router.post("/{thread_id}/meetings/{meeting_id}/cancel", response_model=MeetingResponse)
async def cancel_meeting(thread_id: int, meeting_id: str, rt: ThreadRuntime = Depends(get_runtime)):
    await _owned_thread(rt, thread_id)
    async with rt.session() as db:
        row = await meeting_store.get(db, rt.owner_id, meeting_id)
    if row is None or row.thread_id != thread_id:
        raise HTTPException(status_code=404, detail="Meeting not found.")
    try:
        stopped = await meeting_runtime.cancel(rt, row)
    except meeting_store.MeetingConflict as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from None
    return _response(stopped)

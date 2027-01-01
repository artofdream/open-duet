"""Durable threads: conversations that survive a refresh and a restart.

Every route here runs a process on this machine or reads what one did, so the
local access check is applied to the whole router, not route by route: a route
added later cannot forget it. Today every thread is local; when a non-local
provider exists the check will depend on the thread's provider, with no URL
change.

Errors a client acts on carry a machine-readable code:
`{"detail": {"error_code": "...", "message": "..."}}`.
"""

from typing import Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request
from fastapi.responses import StreamingResponse

from app.schemas.thread import (
    ApprovalAnswerRequest,
    ApprovalAnswerResponse,
    ApprovalResponse,
    EventsPageResponse,
    StopResponse,
    ThreadBranchRequest,
    ThreadBulkDeleteRequest,
    ThreadBulkDeleteResponse,
    ThreadCreateRequest,
    ThreadDetailResponse,
    ThreadResponse,
    ThreadUpdateRequest,
    TurnCreateRequest,
    TurnSteerRequest,
    TurnSteerResponse,
    TurnResponse,
)
from app.schemas.trace import TraceResponse, TraceTurn, WorkflowDraft
from app.services import approval_allowlist, attachments, local_claude_runner, run_trace, workflow_draft
from app.services.agent_skills import SkillError
from app.services.agent_workflows import WorkflowError
from app.services.workflow_replay import ReplayError
from app.services.attachments import AttachmentError
from app.services import thread_store as store
from app.services.local_access_policy import require_local_access
from app.services.thread_runtime import (
    NoRunningTurn,
    ProviderUnavailable,
    SessionBroken,
    SessionNotResettable,
    ThreadRuntime,
    TurnNotHere,
    TurnNotSteerable,
    SteerRejected,
    SteerIndeterminate,
    UnknownProvider,
    AgentArchived,
    EngineModelInvalid,
    ImagesUnsupported,
    UnknownAgent,
)
from app.services.thread_runtime import runtime as default_runtime
from app.services.thread_stream import event_frames

router = APIRouter(
    prefix="/threads",
    tags=["Threads"],
    dependencies=[Depends(require_local_access)],
)


def _setup_allowed(principal) -> bool:
    """Manage-agent members may use the safe team setup tools, but not broader configuration tools."""
    if principal is None or principal.is_admin:
        return True
    return "manage" in principal.scopes and (principal.permissions is None or "agents" in principal.permissions)


def get_runtime() -> ThreadRuntime:
    return default_runtime


async def _with_computers(rt: ThreadRuntime, threads: list) -> list[ThreadResponse]:
    """Threads as responses, each with its agent computer (if any) and live run/wait state."""
    from app.routers.computers import summary

    computers = await rt.computers.for_agents(sorted({t.agent_id for t in threads if t.agent_id is not None}))
    thread_ids = [t.id for t in threads]
    async with rt.session() as db:
        live_map = await store.thread_live_status_map(db, rt.owner_id, thread_ids)
    out = []
    for thread in threads:
        response = ThreadResponse.model_validate(thread)
        live = live_map.get(thread.id, {})
        last_read_seq = getattr(thread, "last_read_seq", 0) or 0
        patch: dict = {
            "is_working": bool(live.get("is_working", False)),
            "is_waiting": bool(live.get("is_waiting", False)),
            "waiting_kind": live.get("waiting_kind"),
            "pending_approvals_count": int(live.get("pending_approvals_count", 0)),
            "waiting_for_teammates": bool(live.get("waiting_for_teammates", False)),
            "open_asks_count": int(live.get("open_asks_count", 0)),
            "has_unread": (thread.last_seq or 0) > last_read_seq and not bool(live.get("is_working", False)),
            "active_turn_started_at": live.get("active_turn_started_at"),
        }
        computer = computers.get(thread.agent_id) if thread.agent_id is not None else None
        if computer is not None:
            patch["computer"] = summary(rt.computers, computer)
        response = response.model_copy(update=patch)
        out.append(response)
    return out


def _error(status_code: int, code: str, message: str) -> HTTPException:
    return HTTPException(status_code=status_code, detail={"error_code": code, "message": message})


async def _thread_or_404(rt: ThreadRuntime, thread_id: int) -> store.Thread:
    async with rt.session() as db:
        thread = await store.get_thread(db, thread_id)
    if thread is None or thread.owner_id != rt.owner_id:
        raise HTTPException(status_code=404, detail="Thread not found")
    return thread


# --- threads -----------------------------------------------------------------------------


async def _validate_folder_id(rt: ThreadRuntime, agent_id: int | None, folder_id: str | None) -> str | None:
    if folder_id is None:
        return None
    fid = folder_id.strip()
    if not fid:
        return None
    if agent_id is None:
        raise _error(422, "unknown_folder", "Only an agent's conversations can be placed in an agent folder.")
    from app.services import agent_store
    async with rt.session() as db:
        agent = await agent_store.get_agent(db, agent_id)
    folder_ids = {
        f.get("id") for f in (getattr(agent, "folders", None) or []) if isinstance(f, dict)
    }
    if agent is None or agent.owner_id != rt.owner_id or fid not in folder_ids:
        raise _error(422, "unknown_folder", "That folder does not exist on this agent.")
    return fid


@router.post("", response_model=ThreadResponse, status_code=201)
async def create_thread(payload: ThreadCreateRequest, rt: ThreadRuntime = Depends(get_runtime)):
    folder_id = await _validate_folder_id(rt, payload.agent_id, payload.folder_id)
    try:
        thread = await rt.create_thread(
            # Omitted means the agent's provider, or Claude without an agent.
            provider=payload.provider if "provider" in payload.model_fields_set else None,
            model=payload.model,
            effort=payload.effort,
            title=payload.title,
            agent_id=payload.agent_id,
            pinned=payload.pinned,
            folder_id=folder_id,
        )
    except UnknownProvider:
        raise _error(422, "unknown_provider", f"Unknown engine: {payload.provider}") from None
    except EngineModelInvalid as exc:
        raise _error(422, "unknown_model", str(exc)) from None
    except UnknownAgent:
        raise _error(422, "agent_not_found", "No such agent.") from None
    except AgentArchived:
        raise _error(409, "agent_archived", "This agent is archived; unarchive it first.") from None
    except (OSError, ValueError) as exc:
        raise _error(409, "workspace_unavailable", str(exc)) from None
    return (await _with_computers(rt, [thread]))[0]


@router.get("", response_model=list[ThreadResponse])
async def list_threads(
    include_archived: bool = False,
    kind: Literal["chat", "all", "job", "room", "room_member", "team_notices"] = "chat",
    limit: int = Query(100, ge=1, le=500),
    rt: ThreadRuntime = Depends(get_runtime),
):
    """Newest activity first."""
    async with rt.session() as db:
        threads = await store.list_threads(
            db, rt.owner_id, include_archived=include_archived, limit=limit, kind=kind
        )
    return await _with_computers(rt, threads)


@router.get("/{thread_id}", response_model=ThreadDetailResponse)
async def get_thread(thread_id: int, rt: ThreadRuntime = Depends(get_runtime)):
    thread = await _thread_or_404(rt, thread_id)
    async with rt.session() as db:
        turns = await store.list_turns(db, thread_id)
    running = next((turn.id for turn in turns if turn.status == "running"), None)
    detail = (await _with_computers(rt, [thread]))[0].model_dump()
    return ThreadDetailResponse(
        **detail,
        turns=[TurnResponse.model_validate(turn) for turn in turns],
        active_turn_id=running,
    )


@router.post("/{thread_id}/seen", status_code=204)
async def mark_thread_seen(thread_id: int, rt: ThreadRuntime = Depends(get_runtime)):
    """Mark this thread and its non-ask inbox notifications as read."""
    from app.services import inbox_events

    async with rt.session() as db:
        found = await store.mark_thread_seen(db, rt.owner_id, thread_id)
    if not found:
        raise HTTPException(status_code=404, detail="Thread not found")
    inbox_events.publish(rt.owner_id, "inbox.changed", {"thread_id": thread_id})


@router.patch("/{thread_id}", response_model=ThreadResponse)
async def update_thread(
    thread_id: int, payload: ThreadUpdateRequest, rt: ThreadRuntime = Depends(get_runtime)
):
    """Rename, archive, pin, organize, snooze and/or change the model. Archiving hides a conversation
    from the default list and deletes nothing; it is refused while a turn is
    running. A new model is checked against the conversation's engine (422
    `unknown_model`) and applies from the next message."""
    current = await _thread_or_404(rt, thread_id)
    if payload.provider is not None:
        try:
            rt.check_engine_model(payload.provider, payload.model)
            adapter = rt.adapters.get(payload.provider)
            if adapter is None:
                raise UnknownProvider(payload.provider)
            async with rt.session() as db:
                thread = await store.set_engine(db, thread_id, payload.provider, payload.model, payload.effort, adapter)
        except UnknownProvider:
            raise _error(422, "unknown_provider", "Unknown engine.") from None
        except EngineModelInvalid as exc:
            raise _error(422, "unknown_model", str(exc)) from None
        except store.ThreadBusy:
            raise _error(409, "turn_running", "Wait for the current reply or stop it before changing engines.")
        except store.ThreadNotFound:
            raise HTTPException(status_code=404, detail="Thread not found")
        rt.hub.notify(thread_id)
        return (await _with_computers(rt, [thread]))[0]
    folder_set = "folder_id" in payload.model_fields_set
    folder_id = await _validate_folder_id(rt, current.agent_id, payload.folder_id) if folder_set else None
    if "model" in payload.model_fields_set:
        try:
            rt.check_engine_model(current.provider, payload.model)
        except UnknownProvider:
            raise _error(409, "unknown_provider", f"No provider is registered for {current.provider}.") from None
        except EngineModelInvalid as exc:
            raise _error(422, "unknown_model", str(exc)) from None
    try:
        thread = None
        # Archiving first: if it is refused, nothing has been renamed either.
        if payload.archived is not None:
            async with rt.session() as db:
                thread = await store.set_archived(db, thread_id, payload.archived)
        if payload.title is not None:
            async with rt.session() as db:
                thread = await store.rename_thread(db, thread_id, payload.title)
        snoozed_set = "snoozed_until" in payload.model_fields_set
        if payload.pinned is not None or folder_set or payload.closed is not None or snoozed_set:
            async with rt.session() as db:
                thread = await store.set_thread_flags(
                    db,
                    thread_id,
                    pinned=payload.pinned,
                    folder_id_set=folder_set,
                    folder_id=folder_id,
                    closed=payload.closed,
                    snoozed_set=snoozed_set,
                    snoozed_until=payload.snoozed_until,
                )
        if "model" in payload.model_fields_set or "effort" in payload.model_fields_set:
            effort = payload.effort if "effort" in payload.model_fields_set else (current.provider_state or {}).get("effort")
            model = payload.model if "model" in payload.model_fields_set else current.model
            async with rt.session() as db:
                thread = await store.set_model(db, thread_id, model, effort=effort)
    except store.ThreadNotFound:
        raise HTTPException(status_code=404, detail="Thread not found")
    except store.ThreadBusy:
        raise _error(409, "turn_running", "Stop the running answer before archiving this conversation.")
    rt.hub.notify(thread_id)
    return (await _with_computers(rt, [thread]))[0]


@router.post("/bulk-delete", response_model=ThreadBulkDeleteResponse)
async def bulk_delete_threads(payload: ThreadBulkDeleteRequest, rt: ThreadRuntime = Depends(get_runtime)):
    """Delete multiple owned threads, skipping running turns (and non-closed or pinned threads under scope='closed')."""
    deleted_ids: list[int] = []
    busy_ids: list[int] = []
    missing_ids: list[int] = []
    not_closed_ids: list[int] = []
    seen: set[int] = set()
    for tid in payload.thread_ids:
        if tid in seen:
            continue
        seen.add(tid)
        async with rt.session() as db:
            thread = await store.get_thread(db, tid)
            if thread is None or thread.owner_id != rt.owner_id:
                missing_ids.append(tid)
                continue
            if payload.scope == "closed" and (thread.closed_at is None or thread.pinned):
                not_closed_ids.append(tid)
                continue
            try:
                await store.delete_thread(db, tid)
                deleted_ids.append(tid)
            except store.ThreadNotFound:
                missing_ids.append(tid)
                continue
            except store.ThreadBusy:
                busy_ids.append(tid)
                continue
        rt.hub.close(tid)
        attachments.remove_thread(tid)
    return ThreadBulkDeleteResponse(
        deleted_ids=deleted_ids,
        busy_ids=busy_ids,
        missing_ids=missing_ids,
        not_closed_ids=not_closed_ids,
    )


@router.delete("/{thread_id}", status_code=204)
async def delete_thread(thread_id: int, rt: ThreadRuntime = Depends(get_runtime)):
    """Delete this app's records of a conversation: its turns, events and
    approvals in the database. Refused while a turn is running. Not a secure
    erase. Files attached to its messages are removed; nothing else is touched:
    the Claude CLI's own copy of the session under `~/.claude` stays, as do
    files Claude wrote in its workspace."""
    await _thread_or_404(rt, thread_id)
    try:
        async with rt.session() as db:
            await store.delete_thread(db, thread_id)
    except store.ThreadNotFound:
        raise HTTPException(status_code=404, detail="Thread not found")
    except store.ThreadBusy:
        raise _error(409, "turn_running", "Stop the running answer before deleting this conversation.")
    rt.hub.close(thread_id)
    attachments.remove_thread(thread_id)


# --- turns --------------------------------------------------------------------------------


@router.post("/{thread_id}/turns", response_model=TurnResponse, status_code=202)
async def send_turn(
    thread_id: int, payload: TurnCreateRequest, request: Request, rt: ThreadRuntime = Depends(get_runtime)
):
    """Send a message. The answer arrives as events (stream or poll); this returns
    as soon as the turn has started."""
    thread = await _thread_or_404(rt, thread_id)
    if thread.kind in ("room", "room_member"):
        raise _error(409, thread.kind + "_thread", "Talk to this agent in the room.")
    try:
        from app.auth.middleware import principal_of
        principal = principal_of(request.scope)
        return await rt.send_turn(
            thread_id, payload.prompt_text, attachment_ids=payload.attachment_ids, skills=payload.skills,
            workflow=payload.workflow.model_dump() if payload.workflow else None,
            screen_pick=payload.screen_pick,
            configuration_allowed=principal is None or principal.is_admin,
            setup_allowed=_setup_allowed(principal),
            person_id=principal.person_id if principal else None,
            person_label=principal.label if principal and principal.person_id is not None else None,
            person_is_owner=principal is None or principal.person_id is None or principal.role == "owner",
        )
    except SkillError as error:
        raise _error(error.status, error.code, error.message)
    except (WorkflowError, ReplayError) as error:
        raise _error(error.status, error.code, error.message)
    except AttachmentError as error:
        raise _error(error.status, error.code, error.message)
    except ImagesUnsupported as exc:
        raise _error(
            422,
            "images_unsupported",
            f"{exc} can't read images. Remove the image, or start a conversation on an engine that can.",
        )
    except store.ThreadNotFound:
        raise HTTPException(status_code=404, detail="Thread not found")
    except store.ThreadBusy:
        raise _error(409, "turn_running", "A turn is already running in this thread.")
    except SessionBroken:
        raise _error(
            409,
            "session_broken",
            "This conversation's session could not be continued. Start a new session to go on.",
        )
    except store.ThreadEngineChanged:
        raise _error(409, "engine_changed", "The engine just changed. Send your message again.")
    except ProviderUnavailable as exc:
        raise _error(503, "provider_unavailable", str(exc))
    except UnknownProvider as exc:
        raise _error(409, "unknown_provider", f"No provider is registered for {exc}.")


@router.post("/{thread_id}/branch", response_model=ThreadResponse, status_code=201)
async def branch_thread(
    thread_id: int, payload: ThreadBranchRequest, request: Request, rt: ThreadRuntime = Depends(get_runtime)
):
    """Edit a past message and resend it in a new conversation that keeps the
    history before it. The original is not changed. Workspace files are not
    copied; the branch works in the same folder."""
    from app.services import thread_branch

    await _thread_or_404(rt, thread_id)
    try:
        branch = await thread_branch.branch_thread(rt, thread_id, payload.turn_id, inclusive=payload.inclusive)
    except thread_branch.BranchError as error:
        raise _error(error.status, error.code, error.message)
    except store.ThreadNotFound:
        raise HTTPException(status_code=404, detail="Thread not found")
    if payload.prompt_text is not None:
        try:
            from app.auth.middleware import principal_of
            principal = principal_of(request.scope)
            await rt.send_turn(
                branch.id, payload.prompt_text,
                configuration_allowed=principal is None or principal.is_admin,
                setup_allowed=_setup_allowed(principal),
                person_id=principal.person_id if principal else None,
                person_label=principal.label if principal and principal.person_id is not None else None,
                person_is_owner=principal is None or principal.person_id is None or principal.role == "owner",
            )
        except Exception as exc:
            # Never leave an empty branch behind when the resend could not start.
            try:
                async with rt.session() as db:
                    await store.delete_thread(db, branch.id)
                rt.hub.close(branch.id)
            except Exception:
                pass
            if isinstance(exc, ProviderUnavailable):
                raise _error(503, "provider_unavailable", str(exc))
            if isinstance(exc, (store.ThreadBusy, SessionBroken)):
                raise _error(409, "branch_failed", "Could not start the branch. Try again.")
            raise
    async with rt.session() as db:
        branch = await store.get_thread(db, branch.id)
    return (await _with_computers(rt, [branch]))[0]


@router.post("/{thread_id}/stop", response_model=StopResponse, status_code=202)
async def stop_turn(thread_id: int, rt: ThreadRuntime = Depends(get_runtime)):
    """Stop the running answer. Claude is stopped, what it had written is kept
    (marked unfinished), anything it was waiting to ask is cancelled, and the
    conversation carries on with the same session. The end arrives as a
    `turn.cancelled` event."""
    await _thread_or_404(rt, thread_id)
    try:
        return StopResponse(turn_id=await rt.stop_turn(thread_id))
    except NoRunningTurn:
        raise _error(409, "no_running_turn", "Nothing is running in this conversation.")
    except TurnNotHere:
        raise _error(
            409,
            "turn_not_stoppable",
            "This answer is running in another process, so it cannot be stopped from here. "
            "It ends by itself, or is marked stopped within a minute if that process is gone.",
        )


@router.post("/{thread_id}/steer", response_model=TurnSteerResponse, status_code=202)
async def steer_turn(
    thread_id: int, payload: TurnSteerRequest, rt: ThreadRuntime = Depends(get_runtime)
):
    """Send a text message into a running turn when its provider supports it."""
    thread = await _thread_or_404(rt, thread_id)
    if thread.kind in ("room", "room_member"):
        raise _error(409, thread.kind + "_thread", "Talk to this agent in the room.")
    try:
        return TurnSteerResponse(turn_id=await rt.steer_turn(thread_id, payload.text))
    except NoRunningTurn:
        raise _error(409, "no_running_turn", "Nothing is running in this conversation.")
    except TurnNotHere:
        raise _error(409, "turn_not_steerable", "This turn is running in another process and cannot be steered here.")
    except TurnNotSteerable:
        raise _error(409, "steer_unsupported", "This engine cannot accept messages during a running turn. Queue it for the next turn instead.")
    except SteerRejected:
        raise _error(409, "steer_rejected", "The engine rejected the message. It was not added to the running turn.")
    except SteerIndeterminate:
        raise _error(504, "steer_uncertain", "The engine did not confirm whether it received the message. Check the conversation before retrying.")


@router.post("/{thread_id}/session/reset", response_model=ThreadResponse)
async def reset_session(thread_id: int, rt: ThreadRuntime = Depends(get_runtime)):
    """Start the provider session over. The stored transcript stays visible; the
    provider no longer has it as context. The way out of a `broken` thread."""
    await _thread_or_404(rt, thread_id)
    try:
        return await rt.reset_session(thread_id)
    except store.ThreadNotFound:
        raise HTTPException(status_code=404, detail="Thread not found")
    except store.ThreadBusy:
        raise _error(409, "turn_running", "A turn is running; wait for it to finish first.")
    except SessionNotResettable:
        raise _error(409, "no_session", "This provider keeps no session, so there is nothing to reset.")
    except UnknownProvider as exc:
        raise _error(409, "unknown_provider", f"No provider is registered for {exc}.")


# --- events -------------------------------------------------------------------------------


@router.get("/{thread_id}/events", response_model=EventsPageResponse)
async def list_events(
    thread_id: int,
    after: int = Query(0, ge=0),
    limit: int = Query(200, ge=1, le=1000),
    rt: ThreadRuntime = Depends(get_runtime),
):
    """A page of stored events with seq greater than `after`, ascending."""
    await _thread_or_404(rt, thread_id)
    async with rt.session() as db:
        events = await store.list_events(db, thread_id, after=after, limit=limit + 1)
    has_more = len(events) > limit
    events = events[:limit]
    return EventsPageResponse(
        events=events, next_after=events[-1].seq if events else after, has_more=has_more
    )


@router.get("/{thread_id}/trace", response_model=TraceResponse)
async def get_trace(
    thread_id: int,
    turn_id: int | None = Query(None, ge=1),
    rt: ThreadRuntime = Depends(get_runtime),
):
    """What the agent did in one turn (the newest unless `turn_id` is given): each tool call with its
    result and approval, secrets redacted and long values clipped. Read-only; built from stored events.
    Owner only: it is not on the chat-device allowlist, because tool input can hold private text."""
    await _thread_or_404(rt, thread_id)
    async with rt.session() as db:
        turns = await store.list_turns(db, thread_id)
        shown = None
        if turn_id is None:
            shown = turns[-1] if turns else None
        else:
            shown = next((t for t in turns if t.id == turn_id), None)
            if shown is None:
                raise HTTPException(status_code=404, detail="Turn not found")
        events = await store.list_trace_events(db, thread_id, shown.id) if shown is not None else []
    trace = run_trace.build_trace(events, finished_turns={t.id for t in turns if t.status != "running"})
    return TraceResponse(
        thread_id=thread_id,
        turn_id=shown.id if shown is not None else None,
        turns=[TraceTurn(id=t.id, seq=t.seq, status=t.status, model=t.model, error_code=t.error_code,
                         started_at=t.started_at, finished_at=t.finished_at, usage=t.usage) for t in turns],
        **trace,
    )


@router.get("/{thread_id}/workflow-draft", response_model=WorkflowDraft)
async def get_workflow_draft(
    thread_id: int,
    turn_id: int | None = Query(None, ge=1),
    rt: ThreadRuntime = Depends(get_runtime),
):
    """A reviewable workflow draft from one finished turn (the newest unless `turn_id` is given). Nothing is
    saved or run. Owner only, like the trace: it holds tool input."""
    thread = await _thread_or_404(rt, thread_id)
    workspaces = [thread.workspace_path or "", str(local_claude_runner.workspace_dir())]
    try:
        return await workflow_draft.load_draft(rt, thread, turn_id, workspaces)
    except workflow_draft.DraftError as exc:
        raise HTTPException(status_code=exc.status, detail=exc.message) from None


@router.get("/{thread_id}/events/stream")
async def stream_events(
    thread_id: int,
    request: Request,
    after: int = Query(0, ge=0),
    last_event_id: str | None = Header(default=None),
    rt: ThreadRuntime = Depends(get_runtime),
):
    """Server-sent events for one thread, until the client disconnects. Stored
    events carry `id: <seq>`; reconnecting with `Last-Event-ID` (a browser does
    this by itself) returns exactly the events after it. `text.delta` frames are
    typing previews: no id, never stored, superseded by the stored message."""
    await _thread_or_404(rt, thread_id)
    cursor = after
    if last_event_id is not None and last_event_id.strip():
        try:
            cursor = int(last_event_id)
        except ValueError:
            raise HTTPException(status_code=400, detail="Last-Event-ID must be an event number")
        if cursor < 0:
            raise HTTPException(status_code=400, detail="Last-Event-ID must be an event number")
    return StreamingResponse(
        event_frames(thread_id, cursor=cursor, hub=rt.hub, session_factory=rt.session),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"},
    )


# --- approvals ----------------------------------------------------------------------------


@router.get("/{thread_id}/approvals", response_model=list[ApprovalResponse])
async def list_approvals(
    thread_id: int,
    status: Literal["pending", "allowed", "denied", "expired", "cancelled"] | None = None,
    rt: ThreadRuntime = Depends(get_runtime),
):
    """Tool calls asked about, with the exact input each would run with. Use
    `?status=pending` for the ones waiting for an answer."""
    await _thread_or_404(rt, thread_id)
    async with rt.session() as db:
        return await store.list_approvals(db, thread_id, status=status)


@router.post(
    "/{thread_id}/approvals/{approval_id}",
    response_model=ApprovalAnswerResponse,
    # `rule_id` and `remember_error` appear only when they say something.
    response_model_exclude_none=True,
)
async def answer_approval(
    thread_id: int,
    approval_id: str,
    payload: ApprovalAnswerRequest,
    request: Request,
    rt: ThreadRuntime = Depends(get_runtime),
):
    """Allow or deny one tool call. The first answer wins. An approval already
    answered, cancelled or expired, or whose turn is no longer running, answers
    409 and authorizes nothing."""
    from app.auth.middleware import principal_of
    from app.auth.policy import has_permission

    principal = principal_of(request.scope)
    if not has_permission(principal, "approve"):
        raise _error(403, "permission_denied", "You do not have permission to answer commands. Ask an admin.")
    await _thread_or_404(rt, thread_id)
    async with rt.session() as db:
        approval = await store.get_approval(db, approval_id)
    if approval is None or approval.thread_id != thread_id:
        raise HTTPException(status_code=404, detail="Approval not found")
    # A standing "always allow" rule applies to the whole workspace, so it needs its own permission.
    # Without it the answer still counts, just once.
    may_remember = has_permission(principal, "rules")
    named = principal is not None and principal.person_id is not None
    if not await rt.answer_approval(
        approval_id, payload.decision, remember=payload.remember and may_remember,
        person_id=principal.person_id if named else None, person_label=principal.label if named else None,
    ):
        raise _error(
            409, "approval_not_waiting", "That request is no longer waiting for an answer."
        )
    if payload.remember and payload.decision == "allow" and not may_remember:
        return ApprovalAnswerResponse(
            decision=payload.decision,
            remember_error="Allowed this once. Saving a standing rule needs the owner's permission.",
        )
    if not (payload.remember and payload.decision == "allow"):
        return ApprovalAnswerResponse(decision=payload.decision)
    async with rt.session() as db:
        thread = await store.get_thread(db, thread_id)
        rule, why = await approval_allowlist.remembered_rule(
            db, rt.owner_id, approval.tool, approval.input, thread.workspace_path if thread else None
        )
    return ApprovalAnswerResponse(
        decision=payload.decision, rule_id=rule.id if rule else None, remember_error=why
    )

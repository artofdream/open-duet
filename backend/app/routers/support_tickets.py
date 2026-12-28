"""Support tickets for a Customer support worker (BL-196).

GET  /api/v1/agents/{id}/tickets                         the tickets visible inside the agent's share, with counts
POST /api/v1/agents/{id}/tickets/cleanup                 mark tickets from automated senders as ignored (local only)
POST /api/v1/agents/{id}/tickets/sync                    read recent mail, update the tickets (reads only), then sort the new ones (unless turned off)
PUT  /api/v1/agents/{id}/tickets/{ticket}/status         open, waiting, resolved, ignored or skipped (resolved needs the owner's summary)
GET  /api/v1/agents/{id}/tickets/{ticket}/thread         the messages of the ticket's Gmail thread (read-only, capped)
POST /api/v1/agents/{id}/tickets/{ticket}/chat           the conversation about this ticket (created on first use)
POST /api/v1/agents/{id}/tickets/{ticket}/resolve        open that conversation and ask the agent to write the summary and close it

GET/PUT /api/v1/agents/{id}/tickets/settings             the support mail filter and the ignored senders
POST /api/v1/agents/{id}/tickets/{ticket}/ignore-sender  move this sender's tickets to Not support (local only)
DELETE /api/v1/agents/{id}/tickets/ignored-senders?sender=  stop ignoring a sender
DELETE /api/v1/agents/{id}/tickets/reference-sources?repo=&path=  remove a reference source (admin only)
POST /api/v1/agents/{id}/tickets/reference-sources         add a reference source (admin only; the chat can add one too)
GET  /api/v1/agents/{id}/tickets/reference-repositories    repository names to pick from (admin only)
GET  /api/v1/agents/{id}/tickets/saved-answers             titles of the knowledge base entries this agent may read
PUT  /api/v1/agents/{id}/tickets/{ticket}/priority       the owner's own priority (never changes the status)
PUT  /api/v1/agents/{id}/tickets/auto-sort               'Sort new tickets automatically' (on by default) and its daily cap
PUT  /api/v1/agents/{id}/tickets/auto-draft              'Save a draft reply when a new ticket closely matches a saved answer' (off by default) and its daily cap
PUT  /api/v1/agents/{id}/tickets/suggest-replies         when a suggested reply is prepared: on_sort (default), on_open or off, and its daily cap
POST /api/v1/agents/{id}/tickets/{ticket}/suggestion      start preparing a suggested reply (idempotent; one run at a time per agent); GET reads it; POST .../dismiss hides it
PUT  /api/v1/agents/{id}/tickets/auto-sync               'Sync automatically' every 0 (off, default), 15, 30, 60 or 240 minutes, while the app is open
POST /api/v1/agents/{id}/tickets/merge-duplicates       merge the same email seen in two Gmail accounts (local only)
POST /api/v1/agents/{id}/tickets/merge-duplicates       merge the same email seen in two Gmail accounts (local only)
POST /api/v1/agents/{id}/tickets/send-to-review          move open tickets back to review
POST /api/v1/agents/{id}/tickets/sort                    ask the worker to sort the tickets waiting for review

POST /api/v1/agents/{id}/tickets/chat                    one message from the chat box: to the named ticket's own conversation (body.ticket_id) or, without one, the agent's queue Tickets conversation
GET  /api/v1/agents/{id}/tickets/receipts                the latest changes made by chat, each with an Undo
POST /api/v1/agents/{id}/tickets/receipts/{receipt}/undo undo one of them (the same undo as the support_ticket_undo tool)

A status is kept in Open Dots only: nothing here changes the owner's mailbox."""
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request

from app.auth.middleware import principal_of
from app.routers.agents import get_runtime
from app.schemas.support_tickets import TicketChat, TicketChatMessage, TicketCleanup, TicketReceipts, TicketUndone, TicketList, TicketResponse, TicketFilterRequest, TicketIgnoreSender, TicketMerged, TicketMoved, TicketPriorityRequest, TicketAutoDraftRequest, TicketAutoSortRequest, TicketAutoSyncRequest, TicketSettings, TicketSort, TicketSuggestion, TicketSuggestRepliesRequest, TicketReferenceSourceRequest, TicketReferenceRepositories, TicketSavedAnswers, TicketStatusRequest, TicketSync, TicketThread
from app.services import support_auto, support_engine, support_suggestions, support_ticket_tools, support_tickets
from app.services import thread_store as store
from app.services.local_access_policy import require_local_access
from app.services.thread_runtime import ThreadRuntime

async def _engine_ok(rt, agent_id: int) -> None:
    """422 with a short message when the agent's engine cannot run the ticket tools (support_engine.py)."""
    message = await support_engine.refusal(rt, agent_id)
    if message is not None:
        raise HTTPException(status_code=422, detail={"error_code": "tickets_engine_unsupported", "message": message})


router = APIRouter(
    prefix="/agents",
    tags=["Support tickets"],
    dependencies=[Depends(require_local_access)],
)


def _missing() -> HTTPException:
    return HTTPException(status_code=404, detail="Ticket not found")


@router.get("/{agent_id}/tickets", response_model=TicketList)
async def list_tickets(agent_id: int, status: Literal["review", "open", "attention", "waiting", "resolved", "ignored", "skipped"] | None = Query(None),
                       rt: ThreadRuntime = Depends(get_runtime)):
    found = await support_tickets.list_tickets(rt, agent_id, status)
    if found is None:
        raise HTTPException(status_code=404, detail="Agent not found")
    return found


@router.post("/{agent_id}/tickets/sync", response_model=TicketSync)
async def sync_tickets(agent_id: int, rt: ThreadRuntime = Depends(get_runtime)):
    """Sync now, then start the sort run for the new tickets (unless the owner turned automatic sorting off)."""
    found = await support_auto.run_sync(rt, agent_id)
    if found is None:
        raise HTTPException(status_code=404, detail="Agent not found")
    return found


@router.post("/{agent_id}/tickets/cleanup", response_model=TicketCleanup)
async def cleanup_tickets(agent_id: int, rt: ThreadRuntime = Depends(get_runtime)):
    """Mark open and waiting tickets from automated senders (noreply, alerts, ...) as ignored. Local records only."""
    found = await support_tickets.cleanup(rt, agent_id)
    if found is None:
        raise HTTPException(status_code=404, detail="Agent not found")
    return found


@router.put("/{agent_id}/tickets/{ticket_id}/status", response_model=TicketResponse)
async def set_ticket_status(agent_id: int, ticket_id: int, body: TicketStatusRequest,
                            rt: ThreadRuntime = Depends(get_runtime)):
    found = await support_tickets.set_status(rt, agent_id, ticket_id, body.status, body.summary)
    if found is None:
        raise _missing()
    if "error" in found:
        raise HTTPException(status_code=422, detail={"error_code": found["code"], "message": found["error"]})
    return found


@router.post("/{agent_id}/tickets/{ticket_id}/chat", response_model=TicketChat)
async def open_ticket_chat(agent_id: int, ticket_id: int, rt: ThreadRuntime = Depends(get_runtime)):
    await _engine_ok(rt, agent_id)
    found = await support_tickets.open_chat(rt, agent_id, ticket_id)
    if found is None:
        raise _missing()
    return found


@router.post("/{agent_id}/tickets/{ticket_id}/resolve", response_model=TicketChat)
async def resolve_ticket(agent_id: int, ticket_id: int, rt: ThreadRuntime = Depends(get_runtime)):
    """The agent writes the summary and closes the ticket with its `support_ticket_close` tool; until it does, the
    ticket keeps its status. Poll the ticket list to see it resolved."""
    await _engine_ok(rt, agent_id)
    found = await support_tickets.open_chat(rt, agent_id, ticket_id, resolve=True)
    if found is None:
        raise _missing()
    return found


@router.get("/{agent_id}/tickets/{ticket_id}/thread", response_model=TicketThread)
async def ticket_thread(agent_id: int, ticket_id: int, rt: ThreadRuntime = Depends(get_runtime)):
    """Read the ticket's conversation from Gmail: reads only, inside the agent's share and grant. Message text is
    shown as plain text and is never acted on."""
    found = await support_tickets.thread(rt, agent_id, ticket_id)
    if found is None:
        raise _missing()
    if "error" in found:
        raise HTTPException(status_code=502, detail={"error_code": found["error"], "message": "The conversation could not be read from Gmail right now."})
    return found


@router.get("/{agent_id}/tickets/settings", response_model=TicketSettings)
async def get_ticket_settings(agent_id: int, rt: ThreadRuntime = Depends(get_runtime)):
    found = await support_tickets.get_settings(rt, agent_id)
    if found is None:
        raise HTTPException(status_code=404, detail="Agent not found")
    return found


@router.put("/{agent_id}/tickets/auto-sort", response_model=TicketSettings)
async def put_auto_sort(agent_id: int, body: TicketAutoSortRequest, rt: ThreadRuntime = Depends(get_runtime)):
    found = await support_tickets.set_auto_sort(rt, agent_id, body.enabled, body.daily_cap)
    if found is None:
        raise HTTPException(status_code=404, detail="Agent not found")
    return found


@router.put("/{agent_id}/tickets/auto-draft", response_model=TicketSettings)
async def put_auto_draft(agent_id: int, body: TicketAutoDraftRequest, request: Request, rt: ThreadRuntime = Depends(get_runtime)):
    """The owner's switch for automatic draft replies (off by default). Because the switch is the approval of those drafts,
    a paired phone without admin access cannot flip it."""
    principal = principal_of(request.scope)
    if principal is not None and not principal.is_admin:
        raise HTTPException(status_code=403, detail={"error_code": "auto_draft_requires_admin", "message": "Automatic drafts can only be switched from the web app."})
    found = await support_tickets.set_auto_draft(rt, agent_id, body.enabled, body.daily_cap)
    if found is None:
        raise HTTPException(status_code=404, detail="Agent not found")
    return found


@router.put("/{agent_id}/tickets/suggest-replies", response_model=TicketSettings)
async def put_suggest_replies(agent_id: int, body: TicketSuggestRepliesRequest, rt: ThreadRuntime = Depends(get_runtime)):
    found = await support_tickets.set_suggest_replies(rt, agent_id, body.mode, body.daily_cap)
    if found is None:
        raise HTTPException(status_code=404, detail="Agent not found")
    return found


@router.post("/{agent_id}/tickets/{ticket_id}/suggestion", response_model=TicketSuggestion)
async def start_ticket_suggestion(agent_id: int, ticket_id: int, force: bool = Query(False), rt: ThreadRuntime = Depends(get_runtime)):
    """Prepare a suggested reply for this ticket if there is none (or the customer wrote since). Idempotent. Never sends or saves anything in Gmail."""
    await _engine_ok(rt, agent_id)
    found = await support_suggestions.request(rt, agent_id, ticket_id, force=force)
    if found is None:
        raise _missing()
    return found


@router.get("/{agent_id}/tickets/{ticket_id}/suggestion", response_model=TicketSuggestion)
async def get_ticket_suggestion(agent_id: int, ticket_id: int, rt: ThreadRuntime = Depends(get_runtime)):
    found = await support_suggestions.current(rt, agent_id, ticket_id)
    if found is None:
        raise _missing()
    return found


@router.post("/{agent_id}/tickets/{ticket_id}/suggestion/dismiss", response_model=TicketSuggestion)
async def dismiss_ticket_suggestion(agent_id: int, ticket_id: int, rt: ThreadRuntime = Depends(get_runtime)):
    found = await support_suggestions.dismiss(rt, agent_id, ticket_id)
    if found is None:
        raise _missing()
    return found


@router.put("/{agent_id}/tickets/auto-sync", response_model=TicketSettings)
async def put_auto_sync(agent_id: int, body: TicketAutoSyncRequest, rt: ThreadRuntime = Depends(get_runtime)):
    found = await support_tickets.set_auto_sync(rt, agent_id, body.minutes)
    if found is None:
        raise HTTPException(status_code=404, detail="Agent not found")
    return found


@router.put("/{agent_id}/tickets/settings", response_model=TicketSettings)
async def put_ticket_settings(agent_id: int, body: TicketFilterRequest, rt: ThreadRuntime = Depends(get_runtime)):
    found = await support_tickets.set_filter(rt, agent_id, body.filter)
    if found is None:
        raise HTTPException(status_code=404, detail="Agent not found")
    if "error" in found:
        raise HTTPException(status_code=422, detail={"error_code": found["code"], "message": found["error"]})
    return found


def _sources_admin(request: Request) -> None:
    """Like the other switches that widen or narrow what the agent reads, a paired phone without admin access cannot change them."""
    principal = principal_of(request.scope)
    if principal is not None and not principal.is_admin:
        raise HTTPException(status_code=403, detail={"error_code": "reference_sources_require_admin", "message": "Reference sources can only be changed from the web app."})


@router.post("/{agent_id}/tickets/reference-sources", response_model=TicketSettings)
async def add_reference_source(agent_id: int, body: TicketReferenceSourceRequest, request: Request, rt: ThreadRuntime = Depends(get_runtime)):
    _sources_admin(request)
    found = await support_tickets.add_reference_source(rt, agent_id, body.repo, body.path)
    if found is None:
        raise HTTPException(status_code=404, detail="Agent not found")
    if "error" in found:
        raise HTTPException(status_code=422, detail={"error_code": found["code"], "message": found["error"]})
    return found


@router.get("/{agent_id}/tickets/reference-repositories", response_model=TicketReferenceRepositories)
async def list_reference_repositories(agent_id: int, request: Request, rt: ThreadRuntime = Depends(get_runtime)):
    _sources_admin(request)
    found = await support_tickets.reference_repositories(rt, agent_id)
    if found is None:
        raise HTTPException(status_code=404, detail="Agent not found")
    return found


@router.get("/{agent_id}/tickets/saved-answers", response_model=TicketSavedAnswers)
async def list_saved_answers(agent_id: int, rt: ThreadRuntime = Depends(get_runtime)):
    found = await support_tickets.saved_answers(rt, agent_id)
    if found is None:
        raise HTTPException(status_code=404, detail="Agent not found")
    return found


@router.delete("/{agent_id}/tickets/reference-sources", response_model=TicketSettings)
async def remove_reference_source(agent_id: int, request: Request, repo: str = Query(..., max_length=200), path: str | None = Query(None, max_length=200),
                                  rt: ThreadRuntime = Depends(get_runtime)):
    """Remove one reference source the owner chose."""
    _sources_admin(request)
    found = await support_tickets.remove_reference_source(rt, agent_id, repo, path)
    if found is None:
        raise HTTPException(status_code=404, detail="Agent not found")
    if "error" in found:
        raise HTTPException(status_code=404, detail={"error_code": found["code"], "message": found["error"]})
    return found


@router.delete("/{agent_id}/tickets/ignored-senders", response_model=TicketSettings)
async def allow_ticket_sender(agent_id: int, sender: str = Query(..., max_length=320), rt: ThreadRuntime = Depends(get_runtime)):
    found = await support_tickets.allow_sender(rt, agent_id, sender)
    if found is None:
        raise HTTPException(status_code=404, detail="Agent not found")
    return found


@router.post("/{agent_id}/tickets/send-to-review", response_model=TicketMoved)
async def send_tickets_to_review(agent_id: int, rt: ThreadRuntime = Depends(get_runtime)):
    found = await support_tickets.send_open_to_review(rt, agent_id)
    if found is None:
        raise HTTPException(status_code=404, detail="Agent not found")
    return found


@router.post("/{agent_id}/tickets/merge-duplicates", response_model=TicketMerged)
async def merge_duplicate_tickets(agent_id: int, rt: ThreadRuntime = Depends(get_runtime)):
    """One-time clean-up: tickets for the same email in two connected Gmail accounts become one. Local records only."""
    found = await support_tickets.merge_duplicates(rt, agent_id)
    if found is None:
        raise HTTPException(status_code=404, detail="Agent not found")
    return found


@router.post("/{agent_id}/tickets/sort", response_model=TicketSort)
async def sort_tickets(agent_id: int, rt: ThreadRuntime = Depends(get_runtime)):
    """Start the worker on up to 100 tickets waiting for review. Progress is the review count in the ticket list."""
    await _engine_ok(rt, agent_id)
    found = await support_tickets.sort_with_worker(rt, agent_id)
    if found is None:
        raise HTTPException(status_code=404, detail="Agent not found")
    return found


@router.post("/{agent_id}/tickets/{ticket_id}/ignore-sender", response_model=TicketIgnoreSender)
async def ignore_ticket_sender(agent_id: int, ticket_id: int, rt: ThreadRuntime = Depends(get_runtime)):
    found = await support_tickets.ignore_sender(rt, agent_id, ticket_id)
    if found is None:
        raise _missing()
    if "error" in found:
        raise HTTPException(status_code=422, detail={"error_code": found["code"], "message": found["error"]})
    return found


@router.put("/{agent_id}/tickets/{ticket_id}/priority", response_model=TicketResponse)
async def set_ticket_priority(agent_id: int, ticket_id: int, body: TicketPriorityRequest, rt: ThreadRuntime = Depends(get_runtime)):
    found = await support_tickets.set_priority(rt, agent_id, ticket_id, body.priority)
    if found is None:
        raise _missing()
    if "error" in found:
        raise HTTPException(status_code=422, detail={"error_code": found["code"], "message": found["error"]})
    return found


@router.post("/{agent_id}/tickets/chat", response_model=TicketChat)
async def tickets_chat(agent_id: int, body: TicketChatMessage, rt: ThreadRuntime = Depends(get_runtime)):
    await _engine_ok(rt, agent_id)
    try:
        found = await support_tickets.chat(rt, agent_id, body.message, ticket_id=body.ticket_id)
    except store.ThreadBusy:
        raise HTTPException(status_code=409, detail={"error_code": "turn_running", "message": "The agent is still working on your last message."})
    except Exception:  # noqa: BLE001  the engine is unavailable, not signed in, and so on
        raise HTTPException(status_code=503, detail={"error_code": "engine_unavailable", "message": "The agent could not start. Its engine may be unavailable; try again in a moment."})
    if found is None:
        raise HTTPException(status_code=404, detail="Agent not found")
    if found.get("code") == "ticket_not_found":
        raise _missing()
    return found


@router.get("/{agent_id}/tickets/receipts", response_model=TicketReceipts)
async def ticket_receipts(agent_id: int, rt: ThreadRuntime = Depends(get_runtime)):
    found = await support_ticket_tools.recent_receipts(rt, agent_id)
    if found is None:
        raise HTTPException(status_code=404, detail="Agent not found")
    return found


@router.post("/{agent_id}/tickets/receipts/{receipt_id}/undo", response_model=TicketUndone)
async def undo_ticket_receipt(agent_id: int, receipt_id: str, rt: ThreadRuntime = Depends(get_runtime)):
    found = await support_ticket_tools.undo_for_owner(rt, agent_id, receipt_id[:40])
    if found is None:
        raise HTTPException(status_code=404, detail="Agent not found")
    if "error" in found:
        raise HTTPException(status_code=422, detail={"error_code": found["code"], "message": found["error"]})
    return found

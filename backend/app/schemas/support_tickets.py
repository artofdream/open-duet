"""Support tickets (services/support_tickets.py): a Gmail thread seen as a ticket with a status kept in Open Dots only."""
from typing import Literal

from pydantic import BaseModel, Field


class TicketResponse(BaseModel):
    id: int
    agent_id: int
    account_id: str
    thread_id: str
    subject: str | None
    customer: str | None
    status: Literal["review", "open", "attention", "waiting", "resolved", "ignored", "skipped"]
    summary: str | None
    summary_by: str | None
    last_message_at: str | None
    last_customer_at: str | None
    status_changed_at: str | None
    resolved_at: str | None
    reopened_count: int
    chat_thread_id: int | None
    priority: Literal["urgent", "high", "normal", "low"] | None = None
    priority_reason: str | None = None
    priority_at: str | None = None
    priority_stale: bool = False


class TicketCounts(BaseModel):
    review: int = 0
    open: int
    attention: int = 0
    waiting: int
    resolved: int
    ignored: int = 0
    skipped: int = 0


class TicketList(BaseModel):
    agent_id: int
    counts: TicketCounts
    tickets: list[TicketResponse]


class TicketSyncSort(BaseModel):
    state: Literal["none", "off", "started", "limit", "busy", "failed"] = "none"
    count: int = 0       # threads sent to the worker to sort
    waiting: int = 0     # review tickets left (over the daily limit, or while another sort runs)


class TicketSync(BaseModel):
    created: int
    reopened: int
    waiting: int
    checked: int
    accounts: int
    partial: bool
    error: str | None
    sort: TicketSyncSort | None = None


class TicketStatusRequest(BaseModel):
    status: Literal["review", "open", "attention", "waiting", "resolved", "ignored", "skipped"]
    summary: str | None = Field(default=None, max_length=2000)


class TicketChat(BaseModel):
    thread_id: int
    created: bool
    started: bool


class TicketCleanup(BaseModel):
    ignored: int


class TicketMessage(BaseModel):
    sender: str | None
    at: str | None
    from_owner: bool
    text: str
    truncated: bool


class TicketThread(BaseModel):
    ticket_id: int
    messages: list[TicketMessage]
    older_not_shown: bool


class TicketSortResult(BaseModel):
    state: Literal["running", "done", "unknown"]
    reason: str | None = None   # e.g. 'needs approval for memory.x': the run was refused a tool that would need the owner
    requested: int
    sorted: int
    followup: bool = False
    at: str


class TicketReferenceSource(BaseModel):
    kind: Literal["github"] = "github"
    repo: str
    path: str | None = None
    label: str | None = None


class TicketReferenceSourceRequest(BaseModel):
    repo: str = Field(max_length=200)
    path: str | None = Field(default=None, max_length=200)


class TicketReferenceRepositories(BaseModel):
    repositories: list[str]
    error: str | None = None


class TicketSavedAnswers(BaseModel):
    saved_answers: list[str]


class TicketConversation(BaseModel):
    ticket_id: int
    thread_id: int
    closed: bool = False


class TicketSettings(BaseModel):
    filter: str
    ignored_senders: list[str]
    auto_sort: bool = True
    auto_sync: int = 0
    next_sync_at: str | None = None
    auto_sort_cap: int = 50
    auto_sort_used: int = 0
    auto_draft: bool = False
    auto_draft_cap: int = 10
    auto_draft_used: int = 0
    suggest_replies: Literal["on_open", "on_sort", "off"] = "on_open"
    suggest_cap: int = 20
    suggest_used: int = 0
    last_synced_at: str | None = None
    last_sort: TicketSortResult | None = None
    reference_sources: list[TicketReferenceSource] = []
    chat_thread_id: int | None = None
    ticket_conversations: list[TicketConversation] = []
    open_conversations: int = 0


class TicketAutoSyncRequest(BaseModel):
    minutes: Literal[0, 15, 30, 60, 240]


class TicketAutoSortRequest(BaseModel):
    enabled: bool
    daily_cap: int | None = Field(default=None, ge=1, le=500)


class TicketAutoDraftRequest(BaseModel):
    enabled: bool
    daily_cap: int | None = Field(default=None, ge=1, le=100)


class TicketFilterRequest(BaseModel):
    filter: str = Field(max_length=400)


class TicketIgnoreSender(BaseModel):
    sender: str
    ignored: int


class TicketPriorityRequest(BaseModel):
    priority: Literal["urgent", "high", "normal", "low"] | None


class TicketMoved(BaseModel):
    moved: int


class TicketSort(BaseModel):
    thread_id: int | None
    count: int
    batches: int
    started: bool


class TicketMerged(BaseModel):
    merged: int


class TicketChatMessage(BaseModel):
    message: str = Field(min_length=1, max_length=4000)
    ticket_id: int | None = Field(default=None, ge=1, le=2**62)   # the ticket open in the box: its own conversation (omitted: the queue conversation)


class TicketReceipt(BaseModel):
    id: str
    at: str | None
    by: str | None
    text: str
    tickets: int
    undoable: bool
    undone: bool
    kind: str | None = None
    ticket_ids: list[int] = []


class TicketReceipts(BaseModel):
    receipts: list[TicketReceipt]


class TicketUndone(BaseModel):
    restored: int
    skipped: list[dict]


class TicketSuggestRepliesRequest(BaseModel):
    mode: Literal["on_open", "on_sort", "off"]
    daily_cap: int | None = Field(default=None, ge=1, le=100)


class TicketSuggestionSource(BaseModel):
    kind: Literal["knowledge", "reference", "thread"]
    ref: str


class TicketSuggestion(BaseModel):
    state: Literal["none", "ready", "working", "failed", "dismissed"]
    text: str = ""
    sources: list[TicketSuggestionSource] = []
    gaps: list[str] = []
    generated_at: str | None = None
    based_on_customer_at: str | None = None
    edits_count: int = 0
    stale: bool = False        # the customer wrote after the suggestion was based on the thread
    reason: str | None = None  # why nothing was started: off, not_eligible, limit, failed
    busy: bool = False         # another ticket of this agent is being worked on: ask again shortly

// Support tickets (BL-196): the plain logic of the Tickets tab, apart from the component.
// A ticket is a Gmail thread seen with a status that is kept in Open Dots only; nothing here changes the owner's mailbox.

export type TicketStatus = "review" | "open" | "attention" | "waiting" | "resolved" | "ignored" | "skipped";
export type TicketPriority = "urgent" | "high" | "normal" | "low";
export type TicketSortMode = "priority" | "newest" | "waiting";
export type Ticket = {
  id: number;
  agent_id: number;
  account_id: string;
  thread_id: string;
  subject: string | null;
  customer: string | null;
  status: TicketStatus;
  summary: string | null;
  summary_by: "agent" | "owner" | null;
  last_message_at: string | null;
  resolved_at: string | null;
  reopened_count: number;
  chat_thread_id: number | null;
  priority: TicketPriority | null;
  priority_reason: string | null;
  priority_stale: boolean;
};
export type TicketCounts = Record<TicketStatus, number>;
export type TicketList = { agent_id: number; counts: TicketCounts; tickets: Ticket[] };
// `sort`: what the server did after the sync: started (the worker is sorting `count` threads), off, limit (over the daily limit), busy
// (another sort is running), failed (the engine could not start) or none; `waiting` = tickets left in To review.
export type SyncSortState = "none" | "off" | "started" | "limit" | "busy" | "failed";
export type TicketSyncResult = {
  created: number; reopened: number; waiting: number; checked: number; accounts: number; partial: boolean; error: string | null;
  sort: { state: SyncSortState; count: number; waiting: number } | null;
};
// One ticket's own conversation (kept by the server; `closed`: the ticket was resolved, skipped or ignored, so the next message after a reopen starts a fresh one).
export type TicketConversation = { ticket_id: number; thread_id: number; closed: boolean };
export type TicketChat = { thread_id: number; created: boolean; started: boolean };
export type ThreadMessage = { sender: string | null; at: string | null; from_owner: boolean; text: string; truncated: boolean };
export type TicketThread = { ticket_id: number; messages: ThreadMessage[]; older_not_shown: boolean };
// What the latest sort run did, from the server: how many of the `requested` tickets left review (`sorted`). `at` is epoch ms.
export type TicketSortResult = { state: "running" | "done" | "unknown"; requested: number; sorted: number; followup: boolean; at: number; reason: string | null };
// A place the owner chose to look reference answers up in (kept by the server; added by chat, removed with the list's Remove).
export type ReferenceSource = { kind: "github"; repo: string; path: string | null; label: string | null };
export type TicketSettings = {
  reference_sources: ReferenceSource[];
  filter: string; ignored_senders: string[];
  auto_sort: boolean; auto_sort_cap: number; auto_sort_used: number; last_synced_at: number | null; // last_synced_at: epoch ms
  auto_draft: boolean; auto_draft_cap: number; auto_draft_used: number; // save a draft when a new ticket closely matches a saved answer (off by default)
  suggest_replies: SuggestMode; suggest_cap: number; suggest_used: number; // when a suggested reply is prepared, and the daily limit
  auto_sync: number; // minutes between automatic syncs while the app is open: 0 (off), 15, 30, 60 or 240
  next_sync_at: number | null; // epoch ms the server planned the next automatic sync (only while auto_sync is on)
  last_sort: TicketSortResult | null;
  chat_thread_id: number | null; // the agent's one queue-wide Tickets conversation, once it has started
  ticket_conversations: TicketConversation[]; // each ticket's own conversation
  open_conversations: number; // how many of them are not closed
};
export type TicketSort = { thread_id: number | null; count: number; batches: number; started: boolean };

// Every state is always offered, each with its count. "Not support" is just another section, not a bin.
export const FILTERS: TicketStatus[] = ["review", "open", "attention", "waiting", "resolved", "ignored", "skipped"];
export const STATUS_LABEL: Record<TicketStatus, string> = { review: "To review", open: "Open", attention: "Needs your attention", waiting: "Waiting on customer", resolved: "Resolved", ignored: "Not support", skipped: "Skipped" };
// One short line under the tabs saying what the selected state holds.
export const STATUS_HINT: Partial<Record<TicketStatus, string>> = {
  attention: "Mail you must act on that is not a customer asking for help: a balance or payment problem, an account or legal notice, an expiring domain.",
  skipped: "Requests you chose not to act on. A new message from the customer brings one back to Open. Ask in the chat to skip a ticket.",
};
export const PRIORITIES: TicketPriority[] = ["urgent", "high", "normal", "low"];
export const PRIORITY_LABEL: Record<TicketPriority, string> = { urgent: "Urgent", high: "High", normal: "Normal", low: "Low" };
export const SORT_LABEL: Record<TicketSortMode, string> = { priority: "Priority", newest: "Newest", waiting: "Waiting longest" };

const MAX_TICKETS = 500;
const isStatus = (value: unknown): value is TicketStatus => typeof value === "string" && (FILTERS as string[]).includes(value);
const isPriority = (value: unknown): value is TicketPriority => typeof value === "string" && (PRIORITIES as string[]).includes(value);
const count = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 10_000_000;
const text = (value: unknown, max: number): string | null => (typeof value === "string" && value && value.length <= max ? value : null);

function parseTicket(raw: unknown): Ticket | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "number" || !Number.isInteger(r.id) || typeof r.agent_id !== "number" || !isStatus(r.status)) return null;
  const thread = text(r.thread_id, 200);
  if (!thread || !count(r.reopened_count)) return null;
  return {
    id: r.id, agent_id: r.agent_id, account_id: text(r.account_id, 200) ?? "", thread_id: thread, subject: text(r.subject, 400), customer: text(r.customer, 400), status: r.status,
    summary: text(r.summary, 4000), summary_by: r.summary_by === "agent" || r.summary_by === "owner" ? r.summary_by : null,
    last_message_at: text(r.last_message_at, 64), resolved_at: text(r.resolved_at, 64), reopened_count: r.reopened_count,
    chat_thread_id: typeof r.chat_thread_id === "number" && Number.isInteger(r.chat_thread_id) ? r.chat_thread_id : null,
    priority: isPriority(r.priority) ? r.priority : null, priority_reason: text(r.priority_reason, 300), priority_stale: r.priority_stale === true,
  };
}

// A well-formed answer, or null: anything else is an error message, never a half-drawn list. Unknown fields are dropped.
export function parseTicketList(raw: unknown): TicketList | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const c = r.counts as Record<string, unknown> | null;
  if (typeof r.agent_id !== "number" || !c || typeof c !== "object" || !count(c.open) || !count(c.waiting) || !count(c.resolved)) return null;
  const ignored = c.ignored === undefined ? 0 : c.ignored;
  const review = c.review === undefined ? 0 : c.review;
  const attention = c.attention === undefined ? 0 : c.attention;
  const skipped = c.skipped === undefined ? 0 : c.skipped;
  if (!count(ignored) || !count(review) || !count(attention) || !count(skipped)) return null;
  if (!Array.isArray(r.tickets) || r.tickets.length > MAX_TICKETS) return null;
  const tickets: Ticket[] = [];
  for (const item of r.tickets) {
    const ticket = parseTicket(item);
    if (!ticket) return null;
    tickets.push(ticket);
  }
  return { agent_id: r.agent_id, counts: { review, open: c.open, attention, waiting: c.waiting, resolved: c.resolved, ignored, skipped }, tickets };
}

export function parseTicketSync(raw: unknown): TicketSyncResult | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (!count(r.created) || !count(r.reopened) || !count(r.waiting) || !count(r.checked) || !count(r.accounts) || typeof r.partial !== "boolean") return null;
  return { created: r.created, reopened: r.reopened, waiting: r.waiting, checked: r.checked, accounts: r.accounts, partial: r.partial, error: typeof r.error === "string" ? r.error : null, sort: parseSyncSort(r.sort) };
}

const SYNC_SORT_STATES: SyncSortState[] = ["none", "off", "started", "limit", "busy", "failed"];
function parseSyncSort(raw: unknown): TicketSyncResult["sort"] {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (!SYNC_SORT_STATES.includes(r.state as SyncSortState) || !count(r.count) || !count(r.waiting)) return null;
  return { state: r.state as SyncSortState, count: r.count, waiting: r.waiting };
}

export function parseTicketChat(raw: unknown): TicketChat | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.thread_id !== "number" || !Number.isInteger(r.thread_id) || typeof r.created !== "boolean" || typeof r.started !== "boolean") return null;
  return { thread_id: r.thread_id, created: r.created, started: r.started };
}

export function parseTicketThread(raw: unknown): TicketThread | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.ticket_id !== "number" || !Array.isArray(r.messages) || r.messages.length > 100) return null;
  const messages: ThreadMessage[] = [];
  for (const item of r.messages) {
    if (typeof item !== "object" || item === null) return null;
    const m = item as Record<string, unknown>;
    if (typeof m.text !== "string" || typeof m.from_owner !== "boolean") return null;
    messages.push({ sender: text(m.sender, 400), at: text(m.at, 64), from_owner: m.from_owner, text: m.text.slice(0, 20000), truncated: m.truncated === true });
  }
  return { ticket_id: r.ticket_id, messages, older_not_shown: r.older_not_shown === true };
}

export function parseTicketSettings(raw: unknown): TicketSettings | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.filter !== "string" || !Array.isArray(r.ignored_senders) || !r.ignored_senders.every((x) => typeof x === "string")) return null;
  const cap = typeof r.auto_sort_cap === "number" && Number.isInteger(r.auto_sort_cap) && r.auto_sort_cap >= 1 && r.auto_sort_cap <= 5000 ? r.auto_sort_cap : 200;
  const used = count(r.auto_sort_used) ? r.auto_sort_used : 0;
  const synced = typeof r.last_synced_at === "string" ? Date.parse(r.last_synced_at) : NaN;
  const nextSync = typeof r.next_sync_at === "string" ? Date.parse(r.next_sync_at) : NaN;
  return {
    filter: r.filter.slice(0, 400), ignored_senders: (r.ignored_senders as string[]).slice(0, 200),
    auto_draft: r.auto_draft === true,
    auto_draft_cap: typeof r.auto_draft_cap === "number" && Number.isInteger(r.auto_draft_cap) && r.auto_draft_cap >= 1 && r.auto_draft_cap <= 100 ? r.auto_draft_cap : 10,
    auto_draft_used: count(r.auto_draft_used) ? r.auto_draft_used : 0,
    suggest_replies: SUGGEST_MODES.some((m) => m.value === r.suggest_replies) ? (r.suggest_replies as SuggestMode) : "on_sort",
    suggest_cap: typeof r.suggest_cap === "number" && Number.isInteger(r.suggest_cap) && r.suggest_cap >= 1 && r.suggest_cap <= 1000 ? r.suggest_cap : 100,
    suggest_used: count(r.suggest_used) ? r.suggest_used : 0,
    auto_sort: r.auto_sort === true, auto_sort_cap: cap, auto_sort_used: used, last_synced_at: Number.isFinite(synced) ? synced : null,
    auto_sync: AUTO_SYNC_OPTIONS.some((o) => o.minutes === r.auto_sync) ? (r.auto_sync as number) : 0, next_sync_at: Number.isFinite(nextSync) ? nextSync : null,
    last_sort: parseSortResult(r.last_sort),
    reference_sources: parseReferenceSources(r.reference_sources),
    chat_thread_id: typeof r.chat_thread_id === "number" && Number.isInteger(r.chat_thread_id) && r.chat_thread_id > 0 ? r.chat_thread_id : null,
    ticket_conversations: parseConversations(r.ticket_conversations),
    open_conversations: count(r.open_conversations) ? r.open_conversations : 0,
  };
}

export function parseConversations(raw: unknown): TicketConversation[] {
  if (!Array.isArray(raw)) return [];
  const found: TicketConversation[] = [];
  for (const item of raw.slice(0, 5000)) {
    if (typeof item !== "object" || item === null) continue;
    const c = item as Record<string, unknown>;
    if (typeof c.ticket_id === "number" && Number.isInteger(c.ticket_id) && c.ticket_id > 0 && typeof c.thread_id === "number" && Number.isInteger(c.thread_id) && c.thread_id > 0) {
      found.push({ ticket_id: c.ticket_id, thread_id: c.thread_id, closed: c.closed === true });
    }
  }
  return found;
}

// Which conversation the chat box shows and polls: with a ticket open, THAT ticket's own conversation (none yet: nothing to show, the first
// message creates it); with no ticket open, the one queue conversation.
export function boxThreadFor(ticketId: number | null, conversations: TicketConversation[], queueThread: number | null): number | null {
  if (ticketId === null) return queueThread;
  return conversations.find((c) => c.ticket_id === ticketId)?.thread_id ?? null;
}

// After a message: the conversation a ticket now has (a new one replaces a closed or rolled-over one).
export function withConversation(conversations: TicketConversation[], ticketId: number, threadId: number): TicketConversation[] {
  return [...conversations.filter((c) => c.ticket_id !== ticketId), { ticket_id: ticketId, thread_id: threadId, closed: false }];
}

// The small muted line in the box: which conversation a message goes to.
export function ownConversationLine(ticketOpen: boolean, hasThread: boolean): string | null {
  if (!ticketOpen) return null;
  return hasThread ? "This ticket has its own conversation." : "Your first message starts this ticket's own conversation.";
}

// In the Tickets settings: how many tickets have a conversation that is not closed.
export function openConversationsText(n: number): string {
  return n === 0 ? "No ticket has an open conversation." : `${plural(n, "ticket")} ${n === 1 ? "has" : "have"} an open conversation.`;
}

const REPO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}$/;
export const REFERENCE_MAX = 10;

/** The reference sources from the server: only well-formed GitHub entries, at most 10, no duplicates; anything else is dropped. */
export function parseReferenceSources(raw: unknown): ReferenceSource[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ReferenceSource[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const r = item as Record<string, unknown>;
    if (r.kind !== "github" || typeof r.repo !== "string" || !REPO.test(r.repo)) continue;
    const path = typeof r.path === "string" && r.path && !r.path.split("/").includes("..") ? r.path.slice(0, 200) : null;
    const key = `${r.repo.toLowerCase()}|${path ?? ""}`;
    if (seen.has(key) || out.length >= REFERENCE_MAX) continue;
    seen.add(key);
    out.push({ kind: "github", repo: r.repo, path, label: text(r.label, 60) });
  }
  return out;
}

/** One list row: the label (or the repo) and, when set, the folder, for example "Help centre · acme/docs · docs/". */
export function referenceSourceText(s: ReferenceSource): string {
  const place = s.path ? `${s.repo} · ${s.path}/` : s.repo;
  return s.label ? `${s.label} · ${place}` : place;
}

export const REFERENCE_HELP = "GitHub repositories the agent may look answers up in; it reads only these. Add one here or in the chat, for example: use acme/docs as the reference.";

export function parseNames(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string" && x.trim() !== "").slice(0, 200) : [];
}
export function savedAnswersText(n: number): string {
  return n === 0 ? "No saved answers are shared with this agent." : `This agent can read ${plural(n, "saved answer")}.`;
}
// Under a suggestion: what a new one would look in now, so a generic reply explains itself.
export function connectedLine(savedAnswers: number | null, sources: ReferenceSource[] | null): string | null {
  if (savedAnswers === null || sources === null) return null;
  const repos = [...new Set(sources.map((s) => s.repo))];
  return `Connected now: ${plural(savedAnswers, "saved answer")}, ${repos.length === 0 ? "no GitHub repository" : repos.join(", ")}.`;
}

export function referenceSourcesText(sources: ReferenceSource[]): string {
  return sources.length === 0 ? "No repository chosen yet: suggested replies use only your saved answers and the conversation." : `${sources.length} of ${REFERENCE_MAX} reference sources chosen.`;
}

function parseSortResult(raw: unknown): TicketSortResult | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (r.state !== "running" && r.state !== "done" && r.state !== "unknown") return null;
  if (!count(r.requested) || !count(r.sorted) || r.sorted > r.requested || typeof r.at !== "string") return null;
  const at = Date.parse(r.at);
  if (!Number.isFinite(at)) return null;
  return { state: r.state, requested: r.requested, sorted: r.sorted, followup: r.followup === true, at, reason: text(r.reason, 120) };
}

export function parseTicketSort(raw: unknown): TicketSort | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (!count(r.count) || !count(r.batches) || typeof r.started !== "boolean") return null;
  return { thread_id: typeof r.thread_id === "number" ? r.thread_id : null, count: r.count, batches: r.batches, started: r.started };
}

export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

export const titleOf = (ticket: Ticket): string => ticket.subject ?? "(no subject)";

// The tickets in one state, newest mail first; the server sorts too, this keeps the screen stable after a local change.
export function inState(tickets: Ticket[], status: TicketStatus): Ticket[] {
  return tickets.filter((t) => t.status === status).sort((a, b) => (b.last_message_at ?? "").localeCompare(a.last_message_at ?? "") || b.id - a.id);
}

// What a refresh found, in the owner's words. When the server started the sort run for the new tickets it ends with "Sorting…";
// the final line comes from the sort result (sortResultText). Tickets over the daily limit stay in To review and the line says so.
export function syncText(result: TicketSyncResult): string {
  if (result.error === "no_gmail") return "Turn on Gmail for this worker to see tickets.";
  const parts = [plural(result.created, "new ticket")];
  if (result.reopened > 0) parts.push(`${plural(result.reopened, "ticket")} reopened by a customer reply`);
  if (result.waiting > 0) parts.push(`${plural(result.waiting, "ticket")} now waiting on the customer`);
  let base = "Synced: " + parts.join(", ") + ".";
  if (result.error) return `${base} Some mail could not be read; try again in a moment.`;
  if (result.partial) base += " Only the newest mail was read.";
  const sort = result.sort;
  if (!sort || result.created === 0) return base;
  if (sort.state === "started") return `${base} Sorting…` + (sort.waiting > 0 ? ` ${waitText(sort.waiting)}` : "");
  if (sort.state === "limit") return `${base} ${waitText(sort.waiting)}`;
  if (sort.state === "busy") return `${base} A sort is already running; these wait in To review until it ends.`;
  if (sort.state === "failed") return `${base} The worker could not start, so they wait in To review. Ask it to sort them in a moment.`;
  if (sort.state === "off") return `${base} Automatic sorting is off, so they wait in To review.`;
  return base;
}
const waitText = (n: number): string => `${n} wait for tomorrow's limit or ask me to sort them.`;

export function errorText(status: number | undefined, message: string): string {
  if (status === 404) return "That ticket is no longer here (it may be outside this worker's share).";
  return message || "Could not reach the tickets. Try again in a moment.";
}

// The search box: a ticket matches when every word is in its subject, customer or summary (case ignored).
export function searchTickets(tickets: Ticket[], query: string): Ticket[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return tickets;
  return tickets.filter((t) => {
    const hay = `${t.subject ?? ""} ${t.customer ?? ""} ${t.summary ?? ""}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

const PRIORITY_RANK: Record<TicketPriority, number> = { urgent: 0, high: 1, normal: 2, low: 3 };
const at = (t: Ticket): string => t.last_message_at ?? "";

// Order a list. Priority: urgent first, unranked last, and within one priority the customer who has waited longest first.
export function sortTickets(tickets: Ticket[], mode: TicketSortMode): Ticket[] {
  const rank = (t: Ticket) => (t.priority ? PRIORITY_RANK[t.priority] : 4);
  const sorted = [...tickets];
  if (mode === "newest") return sorted.sort((a, b) => at(b).localeCompare(at(a)) || b.id - a.id);
  if (mode === "waiting") return sorted.sort((a, b) => (at(a) || "~").localeCompare(at(b) || "~") || a.id - b.id);
  return sorted.sort((a, b) => rank(a) - rank(b) || (at(a) || "~").localeCompare(at(b) || "~") || a.id - b.id);
}

// The tickets of one connected Gmail account, or all of them when `account` is null.
export const forAccount = (tickets: Ticket[], account: string | null): Ticket[] => (account === null ? tickets : tickets.filter((t) => t.account_id === account));

// Status counts for the tickets shown (all accounts, or one account).
export function countsFor(tickets: Ticket[], account: string | null): TicketCounts {
  const counts: TicketCounts = { review: 0, open: 0, attention: 0, waiting: 0, resolved: 0, ignored: 0, skipped: 0 };
  for (const t of forAccount(tickets, account)) counts[t.status] += 1;
  return counts;
}

// The list on the Tickets tab: one account (or all), one status, then the search, in the chosen order.
export function visibleTickets(tickets: Ticket[], status: TicketStatus, query: string, account: string | null = null, mode: TicketSortMode = "priority"): Ticket[] {
  return sortTickets(searchTickets(inState(forAccount(tickets, account), status), query), mode);
}

// What a person sees for a Gmail account: its address, else the name it was given, else the raw id.
export function accountLabel(accounts: { id: string; alias?: string | null; label?: string | null }[], id: string): string {
  const found = accounts.find((a) => a.id === id);
  return found ? found.label || found.alias || found.id : id;
}

// The account filter: the distinct accounts among the tickets, only when there is more than one.
export function accountChoices(tickets: Ticket[], accounts: { id: string; alias?: string | null; label?: string | null }[]): { id: string; label: string }[] {
  const ids = [...new Set(tickets.map((t) => t.account_id).filter(Boolean))].sort();
  return ids.length > 1 ? ids.map((id) => ({ id, label: accountLabel(accounts, id) })) : [];
}

// Whether the agent drawer shows the Tickets tab: a support worker (decided by the server) with Gmail on.
export function showTicketsTab(agent: { is_support_worker?: boolean; connector_scopes?: Record<string, string> | null; archived_at?: string | null }): boolean {
  return agent.is_support_worker === true && ticketAgents([agent]).length > 0;
}

// The honest result line of the latest sort run: never silence when the worker recorded nothing.
export function sortResultText(result: TicketSortResult | null, waiting = 0): string | null {
  if (!result || result.requested === 0) return null;
  if (result.state === "running") return result.followup ? "The worker is finishing the sort…" : "The worker is sorting…";
  if (result.state === "unknown") return "This app could not tell how the last sort went. Check To review.";
  const stopped = result.reason ? ` Stopped: ${result.reason}.` : "";
  if (result.sorted === 0) return (result.reason ? `The worker could not sort: ${result.reason}.` : "The worker did not record any verdicts. Try again, or check that the agent's engine can use the support tools.");
  const left = result.requested - result.sorted;
  let line = `Sorted ${result.sorted} of ${result.requested} thread${result.requested === 1 ? "" : "s"}.` + (left > 0 ? ` ${left} still wait in To review.` : "") + stopped;
  if (waiting > 0) line += ` ${waitText(waiting)}`;
  return line;
}
// The agents the Tickets tab may be offered for: Gmail is on for them. `agents` need only carry an id and their connector scopes.
export function ticketAgents<T extends { connector_scopes?: Record<string, string> | null; archived_at?: string | null }>(agents: T[]): T[] {
  return agents.filter((a) => !a.archived_at && ["read", "write", "labels"].includes(a.connector_scopes?.gmail ?? ""));
}

// "Last refreshed" for the tab header.
export function refreshedText(at: number | null, now: number): string {
  if (at === null) return "Not refreshed yet";
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return "Last refreshed just now";
  if (minutes < 60) return `Last refreshed ${plural(minutes, "minute")} ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `Last refreshed ${plural(hours, "hour")} ago` : `Last refreshed ${plural(Math.floor(hours / 24), "day")} ago`;
}

// The newest of the server's last sync (which includes syncs the new-mail trigger ran) and this screen's own refresh.
export function lastSyncedAt(settings: TicketSettings | null, refreshedAt: number | null): number | null {
  const times = [settings?.last_synced_at ?? null, refreshedAt].filter((x): x is number => x !== null);
  return times.length === 0 ? null : Math.max(...times);
}

export function lastSyncedText(at: number | null, now: number): string {
  return at === null ? "Not synced yet" : refreshedText(at, now).replace("Last refreshed", "Last synced");
}

// What the 'Sort new tickets automatically' switch means right now, including today's limit.
export function autoSortText(settings: TicketSettings, review: number): string {
  if (!settings.auto_sort) {
    return review > 0 ? `Automatic sorting is off. ${plural(review, "ticket")} waiting in To review.` : "Automatic sorting is off. New tickets wait in To review.";
  }
  const left = Math.max(0, settings.auto_sort_cap - settings.auto_sort_used);
  return `Automatic sorting is on: ${settings.auto_sort_used} of ${plural(settings.auto_sort_cap, "thread")} sorted today` + (left === 0 ? "; new tickets wait in To review until tomorrow." : ".");
}

// 'Sync automatically': the owner's choices, in minutes (0 = off). The server accepts exactly these.
export const AUTO_SYNC_OPTIONS: { minutes: number; label: string }[] = [
  { minutes: 0, label: "Off" }, { minutes: 15, label: "Every 15 minutes" }, { minutes: 30, label: "Every 30 minutes" },
  { minutes: 60, label: "Every hour" }, { minutes: 240, label: "Every 4 hours" },
];
export const autoSyncLabel = (minutes: number): string => AUTO_SYNC_OPTIONS.find((o) => o.minutes === minutes)?.label ?? "Off";
export const AUTO_SYNC_HELP = "Checks Gmail on a timer for new mail and sorts it. It runs only while the app is open; it never sends or changes mail.";
export const AUTO_SORT_COST_NOTE = "Sorting uses this agent's engine, so it uses your plan or API credit. The daily limit caps it; what is over the limit waits in To review.";

function minutesText(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  return minutes < 60 ? plural(minutes, "minute") : plural(Math.round(minutes / 60), "hour");
}

// "Last synced 6 minutes ago · next sync in 9 minutes" (only while automatic sync is on; null when it is off).
export function syncScheduleText(settings: TicketSettings | null, refreshedAt: number | null, now: number): string | null {
  if (!settings || settings.auto_sync === 0) return null;
  const last = lastSyncedAt(settings, refreshedAt);
  const lastPart = last === null ? "Not synced yet" : now - last < 60_000 ? "Last synced just now" : `Last synced ${minutesText(now - last)} ago`;
  const next = settings.next_sync_at;
  const nextPart = next === null ? "next sync soon" : next - now < 60_000 ? "next sync in under a minute" : `next sync in ${minutesText(next - now)}`;
  return `${lastPart} · ${nextPart}`;
}

// -- the chat box and the header chips -------------------------------------------------------------------------------------

// The status chips in one row: the ones with tickets (Skipped only when it has some or is selected), plus Open and Not support always. Needs-attention first.
export const CHIP_ORDER: TicketStatus[] = ["attention", "open", "waiting", "review", "resolved", "ignored", "skipped"];
export function chipStatuses(counts: TicketCounts, selected: TicketStatus): TicketStatus[] {
  return CHIP_ORDER.filter((s) => counts[s] > 0 || s === "open" || s === "ignored" || s === selected);
}

// "6 min ago" style age of a ticket's last message; empty when there is none.
export function relativeAge(iso: string | null, now: number): string {
  const at = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(at)) return "";
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h`;
  const days = Math.floor(hours / 24);
  return days < 60 ? `${days} d` : `${Math.floor(days / 30)} mo`;
}

// "synced 6 min ago" for the small line next to the refresh icon.
export function syncedShort(at: number | null, now: number): string {
  if (at === null) return "not synced yet";
  const age = relativeAge(new Date(at).toISOString(), now);
  return age === "now" ? "synced just now" : `synced ${age} ago`;
}

// The line put before a chat message sent while a ticket is open, so the agent knows which ticket "it" is.
export function contextPrefix(ticket: Pick<Ticket, "id" | "subject">, accountLabel: string | null): string {
  const subject = (ticket.subject ?? "no subject").replace(/\s+/g, " ").slice(0, 80);
  return `[Ticket #${ticket.id}${accountLabel ? ` · ${accountLabel}` : ""} · ${subject}]\n`;
}
export const withContext = (message: string, ticket: Pick<Ticket, "id" | "subject"> | null, accountLabel: string | null): string =>
  ticket ? contextPrefix(ticket, accountLabel) + message : message;

// What the owner typed, taken back out of the prompt text the server stored (the starter and the ticket line are not shown).
export function displayPrompt(prompt: string): string {
  const mark = "Owner's message:\n";
  const at = prompt.lastIndexOf(mark);
  const body = at >= 0 ? prompt.slice(at + mark.length) : prompt;
  return body.replace(/^\[Ticket #\d+[^\]\n]*\]\n/, (m) => m.replace(/\n$/, " ")).trim();
}

export const EXAMPLES_QUEUE = [
  "Show me the urgent tickets",
  "Resolve all the receipts and notifications",
  "Ignore everything from this sender",
  "Skip the branding and logo requests",
  "Which tickets have waited the longest?",
  "Sync my tickets",
  "Sync every 30 minutes",
  "Stop automatic sorting",
];
export const EXAMPLES_TICKET = [
  "Resolve this ticket",
  "Draft a reply",
  "Skip this one",
  "Waiting on the customer",
  "Make this urgent",
];
export const ALLOW_DRAFTS_CHIP = "Allow drafts, then draft a reply";
// The example chips. "Draft a reply" is only offered as such when the agent may save Gmail drafts; otherwise the chip says it asks first.
export const examplePrompts = (ticketOpen: boolean, draftsAllowed = true): string[] =>
  !ticketOpen ? EXAMPLES_QUEUE : draftsAllowed ? EXAMPLES_TICKET : EXAMPLES_TICKET.map((example) => (example === "Draft a reply" ? ALLOW_DRAFTS_CHIP : example));
// What choosing a chip puts in the message box (the allow chip still means "draft a reply" once drafts are allowed).
export const chipMessage = (example: string): string => (example === ALLOW_DRAFTS_CHIP ? "Draft a reply" : example);

// The agent's Gmail level from its connected-app scopes: whether it may save drafts. null: no Gmail access at all (no chip change then).
export type GmailLevel = "read" | "labels" | "write";
export function gmailLevel(scopes: Record<string, string> | null | undefined): GmailLevel | null {
  const level = scopes?.gmail;
  return level === "read" || level === "labels" || level === "write" ? level : null;
}
export const draftsAllowed = (level: GmailLevel | null): boolean => level === null || level === "write";

export const AUTO_DRAFT_LABEL = "Save a draft reply when a new ticket closely matches a saved answer. Drafts only, never sent. Uses your engine.";
export function autoDraftText(settings: Pick<TicketSettings, "auto_draft" | "auto_draft_cap" | "auto_draft_used">, level: GmailLevel | null): string {
  if (!settings.auto_draft) return "Automatic drafts are off.";
  if (!draftsAllowed(level) || level === null) return "Automatic drafts are on, but this agent may only read Gmail: allow drafts first (ask it to draft a reply), then new matches get a draft.";
  return `Automatic drafts are on: ${settings.auto_draft_used} of ${settings.auto_draft_cap} saved today. Nothing is sent.`;
}

// After a draft is saved the owner chooses what happens to the ticket. A draft is not an answer until it is sent from Gmail, so nothing
// here resolves a ticket by itself: each chip sends an ordinary message, and the agent's support_ticket_update does the work (with a
// receipt and Undo line). "Leave it open" sends nothing.
export const AFTER_DRAFT_RESOLVE = "Resolve it now";
export const AFTER_DRAFT_WAIT = "Wait for their reply";
export const AFTER_DRAFT_LEAVE = "Leave it open";
export const AFTER_DRAFT_CHIPS = [AFTER_DRAFT_RESOLVE, AFTER_DRAFT_WAIT, AFTER_DRAFT_LEAVE];
export const DRAFT_TOOL = "support_ticket_draft_reply";
// Engines spell a tool differently: `mcp__memory__x` (Claude, our approvals), `mcp:memory.x` (Codex), `memory/x`, `x (memory MCP Server)` (ACP
// titles). Detection is a substring on the base name, never on one spelling.
export const isDraftTool = (name: unknown): boolean => typeof name === "string" && name.toLowerCase().includes(DRAFT_TOOL);
const ticketIdOf = (value: unknown): number | null => {
  const n = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return typeof n === "number" && Number.isInteger(n) ? n : null;
};
export const DRAFT_SAVED_LINE = "Draft saved in Gmail. Send it from Gmail drafts; this ticket moves to Waiting after you send.";

type StoredEvent = { type: string; turn_id?: number | null; data: Record<string, unknown> };
export type DraftSeen = { turnId: number; ticketId: number };

// The ticket id of a draft the newest agent turn saved successfully (a support_ticket_draft_reply result with drafted true), read from the
// thread's stored events like the Allow-drafts card; null when the newest turn saved none. Events are in order.
export function draftedTicketOf(events: StoredEvent[]): DraftSeen | null {
  let turn: number | null = null;
  for (const e of events) if (e.type === "turn.started" && typeof e.turn_id === "number") turn = e.turn_id;
  if (turn === null) return null;
  const calls = new Map<string, number | null>();
  let found: DraftSeen | null = null;
  for (const e of events) {
    if (e.turn_id !== turn) continue;
    if (e.type === "tool.started" && typeof e.data.call_id === "string" && isDraftTool(e.data.name)) {
      const input = e.data.input as Record<string, unknown> | null | undefined;
      calls.set(e.data.call_id, ticketIdOf(input?.ticket_id));
    } else if (e.type === "tool.completed" && typeof e.data.call_id === "string" && calls.has(e.data.call_id) && e.data.ok !== false) {
      const output = typeof e.data.output === "string" ? e.data.output : "";
      // The memory server returns the result's text line (the JSON form is accepted too).
      if (!/"drafted"\s*:\s*true/.test(output) && !/Saved a Gmail draft reply for ticket #\d+/.test(output)) continue;
      const fromOutput = /"ticket_id"\s*:\s*(\d+)/.exec(output) ?? /Saved a Gmail draft reply for ticket #(\d+)/.exec(output);
      const id = fromOutput ? Number(fromOutput[1]) : calls.get(e.data.call_id) ?? null;
      if (id !== null) found = { turnId: turn, ticketId: id };
    }
  }
  return found;
}

export const afterDraftKey = (draft: DraftSeen): string => `${draft.turnId}:${draft.ticketId}`;

// The chips to show: only for the ticket the draft is for, only while it is still open, and not after the owner dismissed them.
export function afterDraftChips(draft: DraftSeen | null, ticket: { id: number; status: TicketStatus } | null, dismissed: string | null): string[] {
  if (!draft || !ticket || ticket.id !== draft.ticketId || ticket.status !== "open") return [];
  return dismissed === afterDraftKey(draft) ? [] : AFTER_DRAFT_CHIPS;
}

// The plain message a chip sends (null: it sends nothing).
export function afterDraftMessage(chip: string): string | null {
  if (chip === AFTER_DRAFT_RESOLVE) return "Resolve this ticket: the reply is drafted";
  if (chip === AFTER_DRAFT_WAIT) return "Mark this ticket as waiting on the customer";
  return null;
}

// The muted line in the ticket view: an open ticket whose newest receipt (the list is newest first) is a saved draft for it.
export function draftSavedLine(ticket: { id: number; status: TicketStatus }, receipts: TicketReceipt[] | null): string | null {
  if (ticket.status !== "open" || !receipts) return null;
  const newest = receipts.find((r) => r.ticketIds.includes(ticket.id));
  return newest && newest.kind === "draft" ? DRAFT_SAVED_LINE : null;
}

// A long message is shown folded to its first lines with "Show more"; one the server or Gmail cut says so.
export const FOLD_CHARS = 1500;
export const CUT_MARK = " … (cut)";
export const CUT_NOTE = "The rest of this message was not available here. Open it in Gmail to read all of it.";
export const isFolded = (text: string): boolean => text.length > FOLD_CHARS;
export function messageShown(message: { text: string; truncated: boolean }, expanded: boolean): { text: string; folded: boolean; cut: boolean } {
  const folded = isFolded(message.text);
  const body = folded && !expanded ? `${message.text.slice(0, FOLD_CHARS).trimEnd()} …` : message.text;
  return { text: body, folded, cut: message.truncated && (expanded || !folded) };
}

export type TicketReceipt = { id: string; at: string | null; by: string | null; text: string; tickets: number; undoable: boolean; undone: boolean; kind: string | null; ticketIds: number[] };

export function parseReceipts(raw: unknown): TicketReceipt[] | null {
  if (typeof raw !== "object" || raw === null || !Array.isArray((raw as Record<string, unknown>).receipts)) return null;
  const out: TicketReceipt[] = [];
  for (const item of (raw as { receipts: unknown[] }).receipts.slice(0, 50)) {
    if (typeof item !== "object" || item === null) return null;
    const r = item as Record<string, unknown>;
    if (typeof r.id !== "string" || !r.id || typeof r.text !== "string" || !count(r.tickets)) return null;
    out.push({ id: r.id.slice(0, 40), at: text(r.at, 64), by: text(r.by, 20), text: r.text.slice(0, 300), tickets: r.tickets, undoable: r.undoable === true, undone: r.undone === true,
      kind: text(r.kind, 20), ticketIds: Array.isArray(r.ticket_ids) ? r.ticket_ids.filter((n): n is number => typeof n === "number").slice(0, 50) : [] });
  }
  return out;
}

// The receipt line shown after a change made by chat: the newest receipt made after `since` (epoch ms) (an undone one is shown as such).
export function freshReceipt(receipts: TicketReceipt[], since: number): TicketReceipt | null {
  return receipts.find((r) => r.at !== null && Date.parse(r.at) >= since - 2000) ?? null;
}
export function receiptText(receipt: TicketReceipt): string {
  if (receipt.undone) return `Undone: ${receipt.text}.`;
  return `${receipt.text.replace(/^./, (c) => c.toUpperCase())}.` + (receipt.undoable ? "" : " This cannot be undone.");
}
export function undoResultText(result: { restored: number; skipped: { id: number; reason: string }[] }): string {
  const skipped = result.skipped.length;
  if (result.restored === 0) return skipped > 0 ? "Nothing was undone: those tickets changed again since." : "Nothing to undo.";
  return `Undone: ${plural(result.restored, "ticket")} put back.` + (skipped > 0 ? ` ${plural(skipped, "ticket")} skipped because they changed again.` : "");
}

// The last few turns of the Tickets conversation, as the owner and the agent said them (what the server stored per turn).
export type ChatLine = { who: "you" | "agent"; text: string; running?: boolean; failed?: boolean };
export function chatLines(turns: { prompt_text: string; status: string; result: string | null; error: string | null }[], keep = 3): ChatLine[] {
  const lines: ChatLine[] = [];
  for (const t of turns.slice(-keep)) {
    lines.push({ who: "you", text: displayPrompt(t.prompt_text) });
    if (t.status === "running") lines.push({ who: "agent", text: t.result ?? "", running: true });
    else if (t.status === "succeeded") lines.push({ who: "agent", text: t.result ?? "" });
    else lines.push({ who: "agent", text: t.error ?? "The agent could not finish this.", failed: true });
  }
  return lines;
}

// A transient status line (a sync or sort result) lasts this long unless the owner dismisses it first.
export const STATUS_LINE_MS = 10_000;


// -- suggested replies ------------------------------------------------------------------------------------------------------
// The agent prepares a reply for a ticket that needs one (from the saved answers, the chosen reference sources and the thread) and the ticket
// view shows it. Nothing is sent: the owner edits it by chat, copies it, or saves it as a Gmail draft (which still needs their approval).

export type SuggestMode = "on_open" | "on_sort" | "off";
export const SUGGEST_MODES: { value: SuggestMode; label: string }[] = [
  { value: "on_open", label: "When I open a ticket" },
  { value: "on_sort", label: "When I open a ticket, and for newly sorted tickets" },
  { value: "off", label: "Never" },
];
export const SUGGEST_HELP = "The agent writes a suggested reply from your saved answers, the reference sources you chose and the thread, and shows it on the ticket. It never sends anything. It uses this agent's engine, so it uses your plan or API credit; the daily limit caps it.";
export function suggestSettingText(settings: Pick<TicketSettings, "suggest_replies" | "suggest_cap" | "suggest_used">): string {
  if (settings.suggest_replies === "off") return "Suggested replies are off.";
  return `${plural(settings.suggest_used, "suggestion")} prepared today, up to ${settings.suggest_cap} a day.`;
}

export type SuggestionState = "none" | "ready" | "working" | "failed" | "dismissed";
export type SuggestionSource = { kind: "knowledge" | "reference" | "thread"; ref: string };
export type Suggestion = {
  state: SuggestionState; text: string; sources: SuggestionSource[]; gaps: string[]; edits_count: number;
  stale: boolean; reason: string | null; busy: boolean; generated_at: string | null;
};
export const SUGGEST_POLL_MS = 2000;
export const SUGGEST_POLL_MAX_MS = 600_000;   // a run that searches a repository can take several minutes, and a click may wait for another run first
export const SUGGEST_FOLD_CHARS = 320;   // about four lines of the card: longer text is folded with "Show more"
export const SUGGEST_SAVE_MAX = 3600;    // the longest text that fits in one chat message together with the ticket line

export function parseSuggestion(raw: unknown): Suggestion | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (r.state !== "none" && r.state !== "ready" && r.state !== "working" && r.state !== "failed" && r.state !== "dismissed") return null;
  const sources: SuggestionSource[] = [];
  if (Array.isArray(r.sources)) {
    for (const item of r.sources.slice(0, 12)) {
      if (typeof item !== "object" || item === null) continue;
      const o = item as Record<string, unknown>;
      if ((o.kind === "knowledge" || o.kind === "reference" || o.kind === "thread") && typeof o.ref === "string") sources.push({ kind: o.kind, ref: o.ref.slice(0, 200) });
    }
  }
  const gaps = Array.isArray(r.gaps) ? r.gaps.filter((g): g is string => typeof g === "string" && g.trim() !== "").slice(0, 8).map((g) => g.slice(0, 200)) : [];
  return {
    state: r.state, text: typeof r.text === "string" ? r.text.slice(0, 4000) : "", sources, gaps,
    edits_count: count(r.edits_count) ? r.edits_count : 0, stale: r.stale === true, reason: text(r.reason, 40), busy: r.busy === true,
    generated_at: text(r.generated_at, 60),
  };
}

// Only a ticket that needs a reply (open) or the owner (attention) gets a suggestion.
export const suggestionEligible = (status: TicketStatus): boolean => status === "open" || status === "attention";

// What to do next while a suggestion is being prepared: ask again (the server was busy with another ticket), read it again, or stop (done, nothing to
// wait for, or 90 seconds passed).
export function suggestionPollAction(s: Suggestion | null, elapsedMs: number): "post" | "get" | "stop" {
  if (elapsedMs >= SUGGEST_POLL_MAX_MS) return "stop";
  if (s === null) return "get";
  if (s.state === "working") return "get";
  if (s.state === "none" && s.busy) return "post";
  return "stop";
}

export type SuggestionView = "hidden" | "working" | "ready" | "failed" | "dismissed" | "limit";
// What the card shows. `loading`: the first answer has not come yet. A ticket that does not need a reply, or with the setting off, shows nothing.
export function suggestionView(s: Suggestion | null, status: TicketStatus, loading: boolean): SuggestionView {
  if (!suggestionEligible(status)) return "hidden";
  if (s === null) return loading ? "working" : "hidden";
  if (s.state === "working" || (s.state === "none" && s.busy)) return "working";
  if (s.state === "ready") return s.text.trim() ? "ready" : "hidden";
  if (s.state === "failed") return "failed";
  if (s.state === "dismissed") return "dismissed";
  return s.reason === "limit" ? "limit" : "hidden";
}
export const SUGGESTION_TEXT: Record<Exclude<SuggestionView, "hidden" | "ready">, string> = {
  working: "Preparing a suggestion…",
  failed: "A suggestion could not be prepared this time.",
  dismissed: "You hid the suggestion. A new one comes if the customer writes again; you can still ask for a reply in the chat.",
  limit: "Today's limit for suggested replies is used. You can still ask for a reply in the chat.",
};
export const SUGGEST_AGAIN_BUTTON = "Suggest again";
// Only one suggestion is prepared at a time per agent, so a click during another ticket's run waits for it.
export const SUGGEST_QUEUED = "Waiting for another suggestion to finish. Yours starts next; keep this ticket open.";
export const SUGGEST_STILL_BUSY = "Another suggestion is still being prepared. Click Suggest again in a few minutes.";
// Why "Suggest again" started nothing, else null.
export function suggestAgainProblem(s: Suggestion | null): string | null {
  if (s === null) return "A new suggestion could not be started. Try again in a moment.";
  if (s.reason === "limit") return SUGGESTION_TEXT.limit;
  if (s.reason === "off") return "Suggested replies are off.";
  return null;
}
export const SUGGESTION_HINT = "Ask for changes in the chat below.";
export const SUGGESTION_STALE = "The customer wrote again, so this may be out of date.";

// "saved answer, docs/x.md in owner/repo, the thread": each kind once, references with their file.
export function sourcesLine(sources: SuggestionSource[]): string | null {
  const parts: string[] = [];
  if (sources.some((x) => x.kind === "knowledge")) parts.push("saved answer");
  const refs = [...new Set(sources.filter((x) => x.kind === "reference").map((x) => x.ref.trim()).filter(Boolean))];
  for (const ref of refs.slice(0, 3)) {
    const space = ref.indexOf(" ");
    parts.push(space > 0 ? `${ref.slice(space + 1).trim()} in ${ref.slice(0, space)}` : ref);
  }
  if (refs.length > 3) parts.push(`${refs.length - 3} more`);
  if (sources.some((x) => x.kind === "thread")) parts.push("the thread");
  return parts.length > 0 ? `Based on: ${parts.join(", ")}` : null;
}
export function gapsLine(gaps: string[]): string | null {
  const items = gaps.map((g) => g.replace(/\s+/g, " ").trim().replace(/[.;]+$/, "")).filter(Boolean);
  return items.length > 0 ? `Could not find: ${items.join("; ")}` : null;
}
export const suggestionFolded = (textValue: string): boolean => textValue.length > SUGGEST_FOLD_CHARS || textValue.split("\n").length > 5;

export const SAVE_DRAFT_MESSAGE = "Save the suggested reply as a Gmail draft";
export const ALLOW_DRAFTS_BUTTON = "Allow drafts…";
export const SAVE_DRAFT_BUTTON = "Save as Gmail draft";
// The plain message the button sends (the ticket line is put in front by withContext): the exact current text goes with it so the agent drafts exactly that.
// null when the text is too long to send in one message: the owner asks for a shorter one.
export function saveDraftMessage(textValue: string): string | null {
  const body = textValue.trim();
  return body && body.length <= SUGGEST_SAVE_MAX ? `${SAVE_DRAFT_MESSAGE}.\n\nReply text:\n${body}` : null;
}
export const SAVE_TOO_LONG = "This suggestion is too long to save in one click. Ask the agent for a shorter one in the chat.";

// -- approvals asked in the Tickets chat ------------------------------------------------------------------------------------
// The narrow Tickets box shows an approval the agent is waiting for (a draft, a GitHub read) as a small card with Allow and Deny, instead of
// only "working…". The decision goes through the same route as the main chat (api.answerThreadApproval).

export type PendingApproval = { approvalId: string; turnId: number | null; tool: string; summary: string; input: Record<string, unknown> };
export const APPROVAL_PREVIEW_CHARS = 300;
export const WAITING_FOR_APPROVAL = "Waiting for your approval";
const TURN_END_EVENTS = ["turn.completed", "turn.failed", "turn.cancelled", "turn.interrupted"];

// The newest approval the agent still waits for: an approval.requested with no later approval.resolved for it, and whose turn did not end.
// Events are in order.
export function pendingApprovalOf(events: StoredEvent[]): PendingApproval | null {
  const open = new Map<string, PendingApproval>();
  for (const e of events) {
    if (e.type === "approval.requested" && typeof e.data.approval_id === "string" && e.data.approval_id) {
      const input = typeof e.data.input === "object" && e.data.input !== null && !Array.isArray(e.data.input) ? (e.data.input as Record<string, unknown>) : {};
      open.set(e.data.approval_id, {
        approvalId: e.data.approval_id, turnId: typeof e.turn_id === "number" ? e.turn_id : null,
        tool: typeof e.data.tool === "string" ? e.data.tool : "", summary: typeof e.data.summary === "string" ? e.data.summary : "", input,
      });
    } else if (e.type === "approval.resolved" && typeof e.data.approval_id === "string") {
      open.delete(e.data.approval_id);
    } else if (TURN_END_EVENTS.includes(e.type) && typeof e.turn_id === "number") {
      for (const [id, a] of open) if (a.turnId === e.turn_id) open.delete(id);
    }
  }
  const all = [...open.values()];
  return all.length > 0 ? all[all.length - 1] : null;
}

const shortTool = (tool: string): string =>
  tool.replace(/^mcp__[a-z0-9_]+?__/, "").replace(/^mcp:[a-z0-9_-]+\./i, "").replace(/^[a-z0-9_-]+\//i, "").replace(/\s*\(.*\)\s*$/, "").replace(/^composio__/, "").trim();
const inputText = (input: Record<string, unknown>, key: string): string | null => (typeof input[key] === "string" && input[key] ? (input[key] as string) : null);

// The tool in plain words: 'Save a Gmail draft on ticket #158', 'Read help/refunds.md in acme/docs', else the server's own summary.
export function approvalTitle(a: Pick<PendingApproval, "tool" | "summary" | "input">): string {
  const tool = shortTool(a.tool);
  if (isDraftTool(tool)) {
    const id = ticketIdOf(a.input.ticket_id);
    return id !== null ? `Save a Gmail draft on ticket #${id}` : "Save a Gmail draft";
  }
  if (tool.startsWith("github_")) {
    const owner = inputText(a.input, "owner"), repo = inputText(a.input, "repo"), path = inputText(a.input, "path");
    const where = owner && repo ? `${owner}/${repo}` : "GitHub";
    return tool === "github_get_file" ? `Read ${path ?? "files"} in ${where}` : `Read from ${where}`;
  }
  if (a.summary.trim()) return a.summary.trim().slice(0, 160);
  return `Allow ${tool.replace(/_/g, " ") || "a tool"}`;
}

// What the card previews: the draft's text (the first ~300 characters, expandable). Other tools have no text to preview.
export function approvalPreview(a: Pick<PendingApproval, "tool" | "input">, expanded: boolean): { text: string; folded: boolean } | null {
  if (!isDraftTool(shortTool(a.tool))) return null;
  const body = inputText(a.input, "body");
  if (!body) return null;
  const folded = body.length > APPROVAL_PREVIEW_CHARS;
  return { text: folded && !expanded ? `${body.slice(0, APPROVAL_PREVIEW_CHARS).trimEnd()}…` : body, folded };
}

// The status line of the box: waiting for the owner beats working; nothing when idle.
export function boxStatusLine(working: boolean, pending: PendingApproval | null): string | null {
  if (pending) return WAITING_FOR_APPROVAL;
  return working ? "The agent is working…" : null;
}

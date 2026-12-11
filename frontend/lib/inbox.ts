// Pure Approval Inbox types and filtering/sorting helpers (Node-testable).

export type InboxTab = "needs-you" | "info" | "done";
export type InboxKind = "ask" | "message" | "result" | "notice";
export type InboxGroup = "for_you" | "activity";
export type InboxReason =
  | "approval"
  | "asked"
  | "mentioned"
  | "replied"
  | "messaged"
  | "notice"
  | "finished"
  | "shared";

export type InboxOrigin = {
  thread_id?: number | null;
  thread_title?: string | null;
  agent_id?: number | null;
  agent_name?: string | null;
  room_id?: number | null;
  routine_id?: number | null;
  run_id?: number | null;
  work_item_id?: number | null;
  job_id?: number | null;
};

export type InboxApprovalDetail = {
  approval_id: string;
  tool: string;
  approval_kind?: string | null;
  summary?: string | null;
  input: Record<string, unknown>;
  command?: string | null;
  can_always_allow?: boolean;
  held_reason?: string | null;
  status: string;
};

export type InboxQuestionDetail = {
  source: "work_item" | "agent_job" | "thread";
  prompt: string;
  options: string[];
  allow_custom: boolean;
  multi_select: boolean;
};

export type InboxRow = {
  id: string;
  kind: InboxKind;
  tab: InboxTab;
  group: InboxGroup;
  reason: InboxReason;
  from_name: string;
  from_agent_id?: number | null;
  headline: string;
  text: string;
  at: string;
  unread: boolean;
  replies: boolean;
  outcome?: string | null;
  origin: InboxOrigin;
  approval?: InboxApprovalDetail | null;
  question?: InboxQuestionDetail | null;
};

export type InboxCounts = {
  for_you: number;
  needs_you: number;
  activity_unread: number;
  active_running: number;
  total_done: number;
};

export type InboxThreadSummary = {
  id: number;
  title?: string | null;
  agent_id?: number | null;
  agent_name?: string | null;
  kind: string;
  room_id?: number | null;
  pinned: boolean;
  session_state: string;
  is_working: boolean;
  is_waiting: boolean;
  waiting_kind?: string | null;
  pending_approvals_count: number;
  waiting_for_teammates: boolean;
  open_asks_count: number;
  has_unread: boolean;
  updated_at: string;
};

export type InboxFixItem = {
  key: string;
  kind: string;
  title: string;
  detail?: string | null;
  thread_id?: number | null;
  routine_id?: number | null;
  work_item_id?: number | null;
  source?: string | null;
  href?: string | null;
};

export type InboxViewResponse = {
  rows: InboxRow[];
  counts: InboxCounts;
  active_threads: InboxThreadSummary[];
  pinned_threads: InboxThreadSummary[];
  finished_threads: InboxThreadSummary[];
  fixes: InboxFixItem[];
};

export type InboxContextMessage = {
  role: "user" | "assistant" | "tool" | "approval";
  text: string;
  at?: string | null;
};

export type ThreadStatusFilter = "working" | "waiting" | "finished";
export type ThreadOwnerOption = { key: string; name: string };
export type ThreadFilter = { ownerKey?: string; status?: ThreadStatusFilter };

const REASON_LABELS: Record<InboxReason, string> = {
  approval: "Approval",
  asked: "Question",
  mentioned: "Mention",
  replied: "Reply",
  messaged: "Message",
  notice: "Needs attention",
  finished: "Finished",
  shared: "Shared",
};

export function reasonLabel(reason: InboxReason): string {
  return REASON_LABELS[reason] ?? reason;
}

export function groupRows(rows: readonly InboxRow[]): {
  forYou: InboxRow[];
  activity: InboxRow[];
  done: InboxRow[];
} {
  const forYou: InboxRow[] = [];
  const activity: InboxRow[] = [];
  const done: InboxRow[] = [];
  for (const row of rows) {
    if (row.tab === "done") {
      done.push(row);
    } else if (row.group === "activity") {
      activity.push(row);
    } else {
      forYou.push(row);
    }
  }
  return { forYou, activity, done };
}

export function matchesInboxSearch(row: InboxRow, query: string): boolean {
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const hay = [
    row.from_name,
    row.origin.thread_title ?? "",
    row.headline,
    row.text,
    reasonLabel(row.reason),
    ...(row.question?.options ?? []),
  ]
    .join(" ")
    .toLowerCase();
  return words.every((w) => hay.includes(w));
}

export function nextAfter(ids: readonly string[], currentId: string): string | null {
  const at = ids.indexOf(currentId);
  const rest = ids.filter((id) => id !== currentId);
  if (rest.length === 0) return null;
  if (at < 0) return rest[0] ?? null;
  return rest[at] ?? rest[at - 1] ?? rest[0] ?? null;
}

export function threadOwnerKey(thread: Pick<InboxThreadSummary, "agent_id" | "room_id">): string {
  if (thread.room_id != null) return `room:${thread.room_id}`;
  if (thread.agent_id != null) return `agent:${thread.agent_id}`;
  return "direct";
}

export function threadStatusOf(
  thread: Pick<InboxThreadSummary, "is_waiting" | "is_working" | "waiting_for_teammates" | "session_state">,
): ThreadStatusFilter {
  if (thread.is_waiting || thread.waiting_for_teammates || thread.session_state === "broken") {
    return "waiting";
  }
  if (thread.is_working) return "working";
  return "finished";
}

export function filterInboxThreads(
  threads: readonly InboxThreadSummary[],
  filter: ThreadFilter,
): InboxThreadSummary[] {
  return threads.filter((t) => {
    if (filter.ownerKey && threadOwnerKey(t) !== filter.ownerKey) return false;
    if (filter.status && threadStatusOf(t) !== filter.status) return false;
    return true;
  });
}

export function threadOwnersFromList(
  threads: readonly InboxThreadSummary[],
): ThreadOwnerOption[] {
  const map = new Map<string, string>();
  for (const t of threads) {
    const key = threadOwnerKey(t);
    const name = t.agent_name || (t.room_id != null ? "Rooms" : "Direct chats");
    if (!map.has(key)) map.set(key, name);
  }
  return [...map.entries()]
    .map(([key, name]) => ({ key, name }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

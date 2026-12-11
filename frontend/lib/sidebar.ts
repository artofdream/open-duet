// Pure rules for the hierarchical sidebar lists, with no runtime imports so Node tests can run directly.

export type ThreadLike = {
  id: number;
  agent_id?: number | null;
  kind?: string;
  title?: string | null;
  pinned?: boolean;
  folder_id?: string | null;
  closed_at?: string | null;
  snoozed_until?: string | null;
  archived_at: string | null;
  updated_at: string;
  job_id?: number | null;
  session_state?: string;
  is_working?: boolean;
  is_waiting?: boolean;
  has_unread?: boolean;
};

export type FolderLike = {
  id: string;
  name: string;
  emoji?: string | null;
};

export type AgentLike = {
  id: number;
  name: string;
  pinned?: boolean;
  section?: string | null;
  sidebar_order?: number;
  main_thread_id?: number | null;
  folders?: FolderLike[];
  archived_at: string | null;
};

export const RECENT_CONVERSATIONS_LIMIT = 6;
export const UNGROUPED_THREADS_LIMIT = 8;

export function isSnoozedThread(thread: Pick<ThreadLike, "snoozed_until">, now = Date.now()): boolean {
  if (!thread.snoozed_until) return false;
  const until = Date.parse(thread.snoozed_until);
  return Number.isFinite(until) && until > now;
}

export function nextSnoozeDeadlineMs(threads: readonly Pick<ThreadLike, "snoozed_until">[], now = Date.now()): number | null {
  let next: number | null = null;
  for (const thread of threads) {
    if (!thread.snoozed_until) continue;
    const until = Date.parse(thread.snoozed_until);
    if (Number.isFinite(until) && until > now && (next === null || until < next)) {
      next = until;
    }
  }
  return next;
}

export function nextSixPmIso(now = new Date()): string {
  const target = new Date(now.getTime());
  target.setHours(18, 0, 0, 0);
  if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1);
  return target.toISOString();
}

export function tomorrowNineAmIso(now = new Date()): string {
  const target = new Date(now.getTime());
  target.setDate(target.getDate() + 1);
  target.setHours(9, 0, 0, 0);
  return target.toISOString();
}

// Where clicking an agent row leads: its active main thread if set, else its newest open
// non-closed non-archived thread, else newest unarchived thread, else a fresh chat.
export function agentTarget(
  threads: readonly ThreadLike[] | null,
  agentId: number,
  mainThreadId?: number | null,
): { kind: "thread"; id: number } | { kind: "new" } {
  const list = (threads ?? []).filter((t) => t.agent_id === agentId && t.archived_at === null);
  if (mainThreadId != null) {
    const main = list.find((t) => t.id === mainThreadId);
    if (main) return { kind: "thread", id: main.id };
  }
  const openThreads = list.filter((t) => !t.closed_at);
  const candidates = openThreads.length > 0 ? openThreads : list;
  let best: ThreadLike | null = null;
  for (const thread of candidates) {
    if (best === null || Date.parse(thread.updated_at) > Date.parse(best.updated_at)) best = thread;
  }
  return best ? { kind: "thread", id: best.id } : { kind: "new" };
}

// Non-archived agents sorted with pinned first, then manual order, then case-insensitive name.
export function sidebarAgents<T extends AgentLike>(agents: readonly T[] | null): T[] {
  return (agents ?? [])
    .filter((agent) => agent.archived_at === null)
    .sort(
      (a, b) =>
        Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
        (a.sidebar_order ?? 0) - (b.sidebar_order ?? 0) ||
        a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
    );
}

export function partitionAgents<T extends AgentLike>(agents: readonly T[], universalPins = false): {
  pinnedAgents: T[];
  unsectionedAgents: T[];
  sectionedAgents: Map<string, T[]>;
  sections: string[];
} {
  const active = sidebarAgents(agents);
  const pinnedAgents = universalPins
    ? active.filter((agent) => Boolean(agent.pinned))
    : active.filter((agent) => Boolean(agent.pinned) && !agent.section);
  const pinnedIds = new Set(pinnedAgents.map((agent) => agent.id));

  const sectionedAgents = new Map<string, T[]>();
  const unsectionedAgents: T[] = [];
  const sections: string[] = [];

  for (const agent of active) {
    if (pinnedIds.has(agent.id)) continue;
    const section = agent.section?.trim();
    if (section) {
      let bucket = sectionedAgents.get(section);
      if (!bucket) {
        bucket = [];
        sectionedAgents.set(section, bucket);
        sections.push(section);
      }
      bucket.push(agent);
    } else {
      unsectionedAgents.push(agent);
    }
  }
  return { pinnedAgents, unsectionedAgents, sectionedAgents, sections };
}

export function orderSections(natural: readonly string[], savedOrder: readonly string[]): string[] {
  const result: string[] = [];
  const available = new Set(natural);
  for (const item of savedOrder) {
    if (available.has(item) && !result.includes(item)) result.push(item);
  }
  for (const item of natural) {
    if (!result.includes(item)) result.push(item);
  }
  return result;
}

export type RowStatus = "waiting" | "working" | "reset" | "unread" | null;

// Status priority: waiting > working > broken session > unread.
export function rowStatus(state: { waiting?: boolean; working?: boolean; brokenSession?: boolean; unread?: boolean }): RowStatus {
  if (state.waiting) return "waiting";
  if (state.working) return "working";
  if (state.brokenSession) return "reset";
  if (state.unread) return "unread";
  return null;
}

export function showsUnreadDot(status: RowStatus, unread: boolean): boolean {
  return unread && status !== null && status !== "unread";
}

export function recentVisible<T extends { id: number }>(
  threads: readonly T[],
  limit: number,
  keep: (thread: T) => boolean,
  showAll: boolean,
): T[] {
  if (showAll || threads.length <= limit) return [...threads];
  let plain = 0;
  return threads.filter((thread) => {
    if (keep(thread)) return true;
    plain += 1;
    return plain <= limit;
  });
}

// Top "Recent conversations" strip for recent plain/direct chats (agent threads stay grouped under Agents).
export function recentConversations<T extends ThreadLike>(
  threads: readonly T[] | null,
  limit = RECENT_CONVERSATIONS_LIMIT,
  now = Date.now(),
): T[] {
  return [...(threads ?? [])]
    .filter(
      (thread) =>
        thread.agent_id == null &&
        thread.archived_at === null &&
        !thread.closed_at &&
        !isSnoozedThread(thread, now) &&
        thread.kind !== "job",
    )
    .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at) || b.id - a.id)
    .slice(0, limit);
}

export function orderAgentThreads<T extends ThreadLike>(
  threads: readonly T[],
  options: { selectedId?: number | null; mainThreadId?: number | null } = {},
): T[] {
  const rank = (t: T) => {
    if (options.mainThreadId != null && t.id === options.mainThreadId) return 0;
    if (options.selectedId != null && t.id === options.selectedId) return 1;
    if (t.pinned) return 2;
    if (!t.closed_at && t.archived_at === null) return 3;
    return 4;
  };
  return [...threads].sort(
    (a, b) => rank(a) - rank(b) || Date.parse(b.updated_at) - Date.parse(a.updated_at) || b.id - a.id,
  );
}

export function partitionAgentThreads<T extends ThreadLike>(
  threads: readonly T[],
  folders: readonly FolderLike[],
  options: {
    selectedId?: number | null;
    mainThreadId?: number | null;
    unreadIds?: ReadonlySet<number>;
    liveWorkingId?: number | null;
    liveWaitingId?: number | null;
    showAll?: boolean;
    query?: string;
    now?: number;
  } = {},
): {
  mainThread: T | null;
  folderThreads: Map<string, T[]>;
  ungroupedThreads: T[];
  helperThreads: T[];
  visibleOwnThreads: T[];
  hasMore: boolean;
} {
  const now = options.now ?? Date.now();
  const needle = (options.query ?? "").trim().toLowerCase();
  const folderIds = new Set(folders.map((f) => f.id));

  const demandsAttention = (t: T) =>
    t.id === options.selectedId ||
    t.id === options.liveWorkingId ||
    t.id === options.liveWaitingId ||
    Boolean(t.is_working) ||
    Boolean(t.is_waiting) ||
    Boolean(t.has_unread) ||
    Boolean(options.unreadIds?.has(t.id)) ||
    t.session_state === "broken";

  const visible: T[] = [];
  const helpers: T[] = [];

  for (const thread of threads) {
    if (needle) {
      const folder = folders.find((f) => f.id === thread.folder_id);
      const matches =
        (thread.title ?? "").toLowerCase().includes(needle) ||
        Boolean(folder && folder.name.toLowerCase().includes(needle));
      if (!matches) continue;
    }

    const isJobHelper = thread.kind === "job" || thread.kind === "team_notices";
    if (!needle && isJobHelper && !thread.pinned && thread.id !== options.mainThreadId && !demandsAttention(thread)) {
      helpers.push(thread);
      continue;
    }

    if (needle || options.showAll) {
      visible.push(thread);
      continue;
    }

    if (thread.id === options.mainThreadId || thread.pinned || demandsAttention(thread)) {
      visible.push(thread);
      continue;
    }

    if (thread.archived_at !== null || thread.closed_at || isSnoozedThread(thread, now)) {
      continue;
    }

    visible.push(thread);
  }

  const ordered = orderAgentThreads(visible, options);
  const mainThread =
    options.mainThreadId != null ? ordered.find((t) => t.id === options.mainThreadId) ?? null : null;

  const folderThreads = new Map<string, T[]>();
  for (const folder of folders) folderThreads.set(folder.id, []);
  const ungroupedThreads: T[] = [];

  for (const thread of ordered) {
    if (mainThread && thread.id === mainThread.id) continue;
    if (thread.folder_id && folderIds.has(thread.folder_id)) {
      folderThreads.get(thread.folder_id)!.push(thread);
    } else {
      ungroupedThreads.push(thread);
    }
  }

  const hiddenByFilter = !needle && !options.showAll && threads.length > ordered.length + helpers.length;
  return {
    mainThread,
    folderThreads,
    ungroupedThreads,
    helperThreads: orderAgentThreads(helpers, options),
    visibleOwnThreads: ordered,
    hasMore: hiddenByFilter || ungroupedThreads.length > UNGROUPED_THREADS_LIMIT,
  };
}

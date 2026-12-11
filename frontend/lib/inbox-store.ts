"use client";

import { useSyncExternalStore } from "react";
import { ApiError } from "./api";
import type { InboxCounts, InboxRow, InboxViewResponse } from "./inbox";
import { inboxApi, openInboxStream } from "./inbox-api";

export type InboxPanelState = {
  open: boolean;
  wide: boolean;
  readingId: string | null;
};

type Snapshot = {
  view: InboxViewResponse | null;
  loading: boolean;
  error: string | null;
  panel: InboxPanelState;
};

const WIDE_STORAGE_KEY = "suparagent.inbox.wide";

function readInitialWide(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(WIDE_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

let state: Snapshot = {
  view: null,
  loading: false,
  error: null,
  panel: { open: false, wide: false, readingId: null },
};

let seq = 0;
let started = false;
let stopStream: (() => void) | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function setState(patch: Partial<Snapshot>) {
  state = { ...state, ...patch };
  emit();
}

export async function refreshInbox(quiet = false): Promise<InboxViewResponse | null> {
  const token = ++seq;
  if (!quiet && state.view === null) {
    setState({ loading: true, error: null });
  }
  try {
    const view = await inboxApi.view();
    if (token === seq) {
      setState({ view, loading: false, error: null });
    }
    return view;
  } catch (err) {
    // A quiet refresh stays silent while there is a view to show, but a failed first load has nothing
    // on screen, so it must surface the error (the panel offers a retry, and the 15s poll retries too).
    if (token === seq && (!quiet || state.view === null)) {
      const msg = err instanceof ApiError ? err.message : "Could not load inbox.";
      setState({ loading: false, error: msg });
    }
    return null;
  }
}

function ensureStarted() {
  if (started || typeof window === "undefined") return;
  started = true;
  state = {
    ...state,
    panel: { ...state.panel, wide: readInitialWide() },
  };
  void refreshInbox();
  stopStream = openInboxStream(() => {
    void refreshInbox(true);
  });
  pollTimer = setInterval(() => {
    if (document.visibilityState === "visible") {
      void refreshInbox(true);
    }
  }, 15_000);
}

function subscribe(listener: () => void): () => void {
  ensureStarted();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && started) {
      stopStream?.();
      stopStream = null;
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = null;
      started = false;
    }
  };
}

const DEFAULT_COUNTS: InboxCounts = {
  for_you: 0,
  needs_you: 0,
  activity_unread: 0,
  active_running: 0,
  total_done: 0,
};

export function useInboxSnapshot(): Snapshot {
  return useSyncExternalStore(subscribe, () => state, () => state);
}

export function useInboxCounts(): InboxCounts {
  return useInboxSnapshot().view?.counts ?? DEFAULT_COUNTS;
}

export function useInboxPanel(): InboxPanelState {
  return useInboxSnapshot().panel;
}

export function openInbox(options?: { reading?: string | null }) {
  setState({
    panel: {
      ...state.panel,
      open: true,
      readingId: options?.reading !== undefined ? options.reading : state.panel.readingId,
    },
  });
  void refreshInbox(true);
}

export function closeInbox() {
  setState({
    panel: { ...state.panel, open: false, readingId: null },
  });
}

export function setInboxReading(readingId: string | null) {
  setState({
    panel: { ...state.panel, readingId },
  });
}

export function toggleInboxWide() {
  const next = !state.panel.wide;
  try {
    window.localStorage.setItem(WIDE_STORAGE_KEY, next ? "1" : "0");
  } catch {
    // ignore storage errors
  }
  setState({ panel: { ...state.panel, wide: next } });
}

function recount(rows: InboxRow[], base: InboxCounts): InboxCounts {
  const active = rows.filter((r) => r.tab !== "done");
  return {
    ...base,
    needs_you: active.filter((r) => r.tab === "needs-you").length,
    for_you: active.filter((r) => r.group === "for_you" && (r.tab === "needs-you" || r.unread)).length,
    activity_unread: active.filter((r) => r.group === "activity" && r.unread).length,
    total_done: rows.filter((r) => r.tab === "done").length,
  };
}

function patchRow(rowId: string, updater: (row: InboxRow) => InboxRow) {
  if (!state.view) return;
  // Invalidate any refresh already in flight: it was requested before this change and would
  // otherwise overwrite the optimistic patch with the older server view.
  seq++;
  const rows = state.view.rows.map((r) => (r.id === rowId ? updater(r) : r));
  setState({ view: { ...state.view, rows, counts: recount(rows, state.view.counts) } });
}

// Undo one optimistic change by putting back just that row. Other rows (and any refresh that
// landed meanwhile) are left alone, unlike restoring a whole earlier view.
function restoreRows(previous: InboxRow[]) {
  if (!state.view || previous.length === 0) return;
  seq++;
  const byId = new Map(previous.map((r) => [r.id, r]));
  const rows = state.view.rows.map((r) => byId.get(r.id) ?? r);
  setState({ view: { ...state.view, rows, counts: recount(rows, state.view.counts) } });
}

function rowById(rowId: string): InboxRow | undefined {
  return state.view?.rows.find((r) => r.id === rowId);
}

export async function readInboxRow(row: Pick<InboxRow, "id" | "unread">): Promise<void> {
  if (!row.unread) return;
  const previous = rowById(row.id);
  patchRow(row.id, (r) => ({ ...r, unread: false }));
  try {
    await inboxApi.markRead(row.id);
    void refreshInbox(true);
  } catch {
    if (previous) restoreRows([previous]);
  }
}

export async function unreadInboxRow(rowId: string): Promise<void> {
  const previous = rowById(rowId);
  patchRow(rowId, (r) => ({ ...r, unread: true }));
  try {
    await inboxApi.markUnread(rowId);
    void refreshInbox(true);
  } catch {
    if (previous) restoreRows([previous]);
  }
}

export async function markAllInboxRead(): Promise<void> {
  // Remember only the rows this call flips, so a failure restores those and nothing else.
  const flipped = (state.view?.rows ?? []).filter((r) => r.unread);
  if (state.view) {
    seq++;
    const rows = state.view.rows.map((r) => (r.unread ? { ...r, unread: false } : r));
    setState({ view: { ...state.view, rows, counts: recount(rows, state.view.counts) } });
  }
  try {
    await inboxApi.markAllRead();
    void refreshInbox(true);
  } catch {
    restoreRows(flipped);
  }
}

export async function doneInboxRow(rowId: string): Promise<void> {
  const previous = rowById(rowId);
  patchRow(rowId, (r) => ({ ...r, tab: "done", unread: false, outcome: "Done" }));
  try {
    await inboxApi.markDone(rowId);
    void refreshInbox(true);
  } catch (err) {
    if (previous) restoreRows([previous]);
    throw err;
  }
}

export async function approveInboxRow(
  rowId: string,
  decision: "allow" | "deny",
  remember = false,
) {
  const previous = rowById(rowId);
  patchRow(rowId, (r) => ({
    ...r,
    tab: "done",
    unread: false,
    outcome: decision === "allow" ? "Allowed" : "Denied",
  }));
  try {
    const res = await inboxApi.approve(rowId, decision, remember);
    void refreshInbox(true);
    return res;
  } catch (err) {
    if (previous) restoreRows([previous]);
    throw err;
  }
}

export async function replyInboxRow(rowId: string, text: string) {
  const previous = rowById(rowId);
  patchRow(rowId, (r) => ({ ...r, tab: "done", unread: false, outcome: "Answered" }));
  try {
    const res = await inboxApi.reply(rowId, text);
    void refreshInbox(true);
    return res;
  } catch (err) {
    if (previous) restoreRows([previous]);
    throw err;
  }
}

export async function dismissInboxQuestion(rowId: string) {
  const previous = rowById(rowId);
  patchRow(rowId, (r) => ({ ...r, tab: "done", unread: false, outcome: "Dismissed" }));
  try {
    await inboxApi.dismissQuestion(rowId);
    void refreshInbox(true);
  } catch (err) {
    if (previous) restoreRows([previous]);
    throw err;
  }
}

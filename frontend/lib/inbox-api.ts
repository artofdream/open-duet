import { API_BASE, request } from "./api";
import type { InboxContextMessage, InboxCounts, InboxViewResponse } from "./inbox";

export const inboxApi = {
  view: (params?: { q?: string; include_done?: boolean }) => {
    const qs = new URLSearchParams();
    if (params?.q) qs.set("q", params.q);
    if (params?.include_done === false) qs.set("include_done", "false");
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return request<InboxViewResponse>(`/inbox${suffix}`);
  },
  count: () => request<InboxCounts>("/inbox/count"),
  context: (rowId: string) => request<InboxContextMessage[]>(`/inbox/${encodeURIComponent(rowId)}/context`),
  markRead: (rowId: string) => request<void>(`/inbox/${encodeURIComponent(rowId)}/read`, { method: "POST" }),
  markUnread: (rowId: string) => request<void>(`/inbox/${encodeURIComponent(rowId)}/unread`, { method: "POST" }),
  markAllRead: () => request<InboxCounts>("/inbox/read-all", { method: "POST" }),
  markDone: (rowId: string) => request<void>(`/inbox/${encodeURIComponent(rowId)}/done`, { method: "POST" }),
  approve: (rowId: string, decision: "allow" | "deny", remember = false) =>
    request<{ decision: "allow" | "deny"; rule_id?: number | null; remember_error?: string | null }>(
      `/inbox/${encodeURIComponent(rowId)}/approve`,
      { method: "POST", body: JSON.stringify({ decision, remember }) },
    ),
  reply: (rowId: string, text: string) =>
    request<{ ok: boolean; thread_id?: number | null; settled: boolean }>(
      `/inbox/${encodeURIComponent(rowId)}/reply`,
      { method: "POST", body: JSON.stringify({ text }) },
    ),
  dismissQuestion: (rowId: string) =>
    request<void>(`/inbox/${encodeURIComponent(rowId)}/dismiss-question`, { method: "POST" }),
};

export function openInboxStream(onEvent: () => void): () => void {
  if (typeof window === "undefined" || typeof EventSource === "undefined") {
    return () => {};
  }
  const source = new EventSource(`${API_BASE}/inbox/stream`, { withCredentials: true });
  const handle = () => onEvent();
  source.addEventListener("inbox.changed", handle);
  source.addEventListener("task.changed", handle);
  // A closed source (e.g. 401) would otherwise reconnect forever; the poll keeps the inbox fresh.
  source.onerror = () => {
    if (source.readyState === EventSource.CLOSED) source.close();
  };
  return () => {
    source.removeEventListener("inbox.changed", handle);
    source.removeEventListener("task.changed", handle);
    source.close();
  };
}

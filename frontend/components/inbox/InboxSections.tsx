"use client";

import Link from "next/link";
import { AlertTriangle, BellDot, CheckCircle2, ChevronDown, ChevronRight, CircleAlert, Clock3, Loader2, Pin, PinOff } from "lucide-react";
import { useState } from "react";
import { api } from "@/lib/api";
import type { InboxFixItem, InboxThreadSummary } from "@/lib/inbox";
import { cn } from "@/lib/cn";
import { relativeTime } from "@/lib/relative-time";
import { useT } from "@/lib/use-i18n";

function useWhenLabel() {
  const t = useT();
  return (iso: string) => {
    const rel = relativeTime(iso);
    if (rel === null) return "";
    return "date" in rel ? rel.date : t(rel.key, "n" in rel ? { n: rel.n } : undefined);
  };
}

function ThreadStatusBadge({ thread }: { thread: InboxThreadSummary }) {
  const when = useWhenLabel();
  if (thread.is_waiting) {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-warning">
        <CircleAlert size={12} aria-hidden="true" />
        <span>Waiting{thread.pending_approvals_count > 1 ? ` (${thread.pending_approvals_count})` : ""}</span>
      </span>
    );
  }
  if (thread.is_working) {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-success">
        <Loader2 size={12} className="animate-spin" aria-hidden="true" />
        <span>Working</span>
      </span>
    );
  }
  if (thread.waiting_for_teammates) {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-warning">
        <Clock3 size={12} aria-hidden="true" />
        <span>Team wait</span>
      </span>
    );
  }
  if (thread.session_state === "broken") {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-danger">
        <AlertTriangle size={12} aria-hidden="true" />
        <span>Reset needed</span>
      </span>
    );
  }
  if (thread.has_unread) {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-accent">
        <BellDot size={12} aria-hidden="true" />
        <span>Unread</span>
      </span>
    );
  }
  return <span className="text-[11px] text-faint">{when(thread.updated_at)}</span>;
}

export function PinnedThreads({
  threads,
  currentThreadId = null,
  onNavigate,
  onUnpinned,
}: {
  threads: readonly InboxThreadSummary[];
  currentThreadId?: number | null;
  onNavigate?: (threadId: number) => void;
  onUnpinned: () => void;
}) {
  if (threads.length === 0) return null;
  const unpin = async (threadId: number) => {
    try {
      await api.updateThread(threadId, { pinned: false });
      onUnpinned();
    } catch {
      // ignore error
    }
  };

  return (
    <section className="border-t border-line/60 px-3 py-2.5">
      <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted">
        <Pin size={11} aria-hidden="true" />
        <span>Pinned threads</span>
        <span className="ml-auto font-normal tabular-nums text-faint">{threads.length}</span>
      </div>
      <ul className="space-y-0.5">
        {threads.map((thread) => {
          const isCurrent = currentThreadId === thread.id;
          return (
            <li
              key={`pin-${thread.id}`}
              className={cn(
                "group flex items-center gap-2 rounded-lg px-2 py-1.5",
                isCurrent ? "bg-raised ring-1 ring-inset ring-ink/[0.06]" : "hover:bg-hover/70",
              )}
            >
              <button
                type="button"
                aria-current={isCurrent ? "page" : undefined}
                onClick={() => onNavigate?.(thread.id)}
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left text-xs"
              >
                <span className={cn("min-w-0 flex-1 truncate text-ink", isCurrent ? "font-semibold" : "font-medium")}>
                  {thread.title || "Untitled conversation"}
                </span>
                {thread.agent_name && (
                  <span className="max-w-[32%] shrink-0 truncate text-[11px] text-muted">
                    {thread.agent_name}
                  </span>
                )}
                <ThreadStatusBadge thread={thread} />
              </button>
              <button
                type="button"
                onClick={() => void unpin(thread.id)}
                title="Unpin conversation"
                aria-label="Unpin conversation"
                className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-muted opacity-0 hover:bg-inset hover:text-ink group-hover:opacity-100 touch:opacity-100"
              >
                <PinOff size={12} aria-hidden="true" />
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function InboxActiveThreads({
  threads,
  fixes,
  currentThreadId = null,
  onNavigate,
}: {
  threads: readonly InboxThreadSummary[];
  fixes: readonly InboxFixItem[];
  currentThreadId?: number | null;
  onNavigate?: (threadId: number) => void;
}) {
  if (threads.length === 0 && fixes.length === 0) return null;

  return (
    <section className="border-t border-line/60 px-3 py-2.5">
      <div className="mb-1.5 flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-muted">
        <span>Active threads & system checks</span>
        <span className="font-normal tabular-nums text-faint">{threads.length + fixes.length}</span>
      </div>
      {fixes.length > 0 && (
        <ul className="mb-2 space-y-1">
          {fixes.map((fix) => (
            <li
              key={fix.key}
              className="flex items-start justify-between gap-2 rounded-lg border border-warning/30 bg-warning/10 px-2.5 py-2 text-xs"
            >
              <div className="min-w-0">
                <p className="font-medium text-ink">{fix.title}</p>
                {fix.detail && <p className="mt-0.5 text-[11px] text-muted">{fix.detail}</p>}
              </div>
              {fix.thread_id != null && onNavigate ? (
                <button
                  type="button"
                  onClick={() => onNavigate(fix.thread_id!)}
                  className="shrink-0 cursor-pointer font-medium text-accent hover:underline"
                >
                  Open
                </button>
              ) : fix.href ? (
                <Link href={fix.href} className="shrink-0 font-medium text-accent hover:underline">
                  Open
                </Link>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {threads.length > 0 && (
        <ul className="space-y-0.5">
          {threads.map((thread) => {
            const isCurrent = currentThreadId === thread.id;
            return (
              <li key={`active-${thread.id}`}>
                <button
                  type="button"
                  aria-current={isCurrent ? "page" : undefined}
                  onClick={() => onNavigate?.(thread.id)}
                  className={cn(
                    "flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs",
                    isCurrent ? "bg-raised ring-1 ring-inset ring-ink/[0.06]" : "hover:bg-hover/70",
                  )}
                >
                  <span className={cn("min-w-0 flex-1 truncate text-ink", isCurrent ? "font-semibold" : "font-medium")}>
                    {thread.title || "Untitled conversation"}
                  </span>
                  {thread.agent_name && (
                    <span className="max-w-[32%] shrink-0 truncate text-[11px] text-muted">
                      {thread.agent_name}
                    </span>
                  )}
                  <ThreadStatusBadge thread={thread} />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export function FinishedThreads({
  threads,
  currentThreadId = null,
  onNavigate,
}: {
  threads: readonly InboxThreadSummary[];
  currentThreadId?: number | null;
  onNavigate?: (threadId: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const when = useWhenLabel();
  if (threads.length === 0) return null;

  return (
    <section className="border-t border-line/60 px-3 py-2.5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full cursor-pointer items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted hover:text-ink"
      >
        {open ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
        <span>Recent finished</span>
        <span className="ml-auto font-normal tabular-nums text-faint">{threads.length}</span>
      </button>
      {open && (
        <ul className="mt-1.5 space-y-0.5">
          {threads.map((thread) => {
            const isCurrent = currentThreadId === thread.id;
            return (
              <li key={`fin-${thread.id}`}>
                <button
                  type="button"
                  aria-current={isCurrent ? "page" : undefined}
                  onClick={() => onNavigate?.(thread.id)}
                  className={cn(
                    "flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs",
                    isCurrent
                      ? "bg-raised font-medium text-ink ring-1 ring-inset ring-ink/[0.06]"
                      : cn("hover:bg-hover/70", thread.has_unread ? "font-medium text-ink" : "text-muted"),
                  )}
                >
                  <CheckCircle2 size={12} className="shrink-0 text-faint" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">{thread.title || "Untitled conversation"}</span>
                  {thread.agent_name && (
                    <span className="max-w-[30%] shrink-0 truncate text-[11px] text-faint">
                      {thread.agent_name}
                    </span>
                  )}
                  <span className="shrink-0 tabular-nums text-[11px] text-faint">
                    {when(thread.updated_at)}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

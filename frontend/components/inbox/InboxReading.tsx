"use client";

import { useEffect, useState } from "react";
import { ArrowLeft, ChevronDown, ChevronUp, ExternalLink } from "lucide-react";
import { useRouter } from "next/navigation";
import { reasonLabel, type InboxContextMessage, type InboxRow } from "@/lib/inbox";
import { inboxApi } from "@/lib/inbox-api";
import { Avatar } from "@/components/ui/Avatar";
import { IconButton } from "@/components/ui/IconButton";
import { relativeTime } from "@/lib/relative-time";
import { useT } from "@/lib/use-i18n";
import { InboxAnswer } from "./InboxAnswer";

export function InboxReading({
  row,
  index,
  total,
  canPrev,
  canNext,
  onBack,
  onPrev,
  onNext,
  onSettled,
  onOpenThread,
}: {
  row: InboxRow;
  index: number;
  total: number;
  canPrev: boolean;
  canNext: boolean;
  onBack: () => void;
  onPrev: () => void;
  onNext: () => void;
  onSettled: () => void;
  onOpenThread?: (threadId: number) => void;
}) {
  const t = useT();
  const rel = relativeTime(row.at);
  const when = rel === null ? "" : "date" in rel ? rel.date : t(rel.key, "n" in rel ? { n: rel.n } : undefined);
  const router = useRouter();
  const [ctxState, setCtxState] = useState<{ key: string; messages: InboxContextMessage[] }>({
    key: "",
    messages: [],
  });
  const context = ctxState.key === row.id ? ctxState.messages : [];
  const loadingCtx = ctxState.key !== row.id;

  useEffect(() => {
    let live = true;
    inboxApi
      .context(row.id)
      .then((msgs) => {
        if (live) setCtxState({ key: row.id, messages: msgs });
      })
      .catch(() => {
        if (live) setCtxState({ key: row.id, messages: [] });
      });
    return () => {
      live = false;
    };
  }, [row.id]);

  const openChat = () => {
    if (row.origin.thread_id != null) {
      if (onOpenThread) {
        onOpenThread(row.origin.thread_id);
      } else {
        router.push(`/chat?thread=${row.origin.thread_id}`);
      }
    } else if (row.origin.routine_id != null) {
      router.push(`/automations?routine=${row.origin.routine_id}`);
    } else if (row.origin.work_item_id != null) {
      router.push(`/tasks?task=${row.origin.work_item_id}`);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-1 border-b border-line px-3 py-2">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted hover:bg-hover hover:text-ink"
        >
          <ArrowLeft size={14} aria-hidden="true" />
          <span>Inbox</span>
        </button>

        <span className="ml-auto text-xs tabular-nums text-muted">
          {index >= 0 ? `${index + 1} of ${total}` : `${total} items`}
        </span>
        <IconButton label="Previous item" disabled={!canPrev} onClick={onPrev} className="size-7">
          <ChevronUp size={15} />
        </IconButton>
        <IconButton label="Next item" disabled={!canNext} onClick={onNext} className="size-7">
          <ChevronDown size={15} />
        </IconButton>
        {(row.origin.thread_id != null || row.origin.routine_id != null || row.origin.work_item_id != null) && (
          <IconButton label="Open in full view" onClick={openChat} className="size-7">
            <ExternalLink size={14} />
          </IconButton>
        )}
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-xs text-muted">
            <Avatar agentId={row.from_agent_id ?? null} name={row.from_name} size="sm" />
            <span className="font-medium text-ink">{row.from_name}</span>
            {row.origin.thread_title && (
              <>
                <span aria-hidden="true">·</span>
                <button
                  type="button"
                  onClick={openChat}
                  className="cursor-pointer truncate hover:text-ink hover:underline"
                >
                  {row.origin.thread_title}
                </button>
              </>
            )}
            <span className="ml-auto shrink-0 text-[11px] text-faint">{when}</span>
          </div>
          <div className="flex items-center gap-2 pt-1">
            <span className="rounded bg-inset px-1.5 py-0.5 text-[11px] font-medium text-muted">
              {reasonLabel(row.reason)}
            </span>
            <h3 className="text-sm font-semibold text-ink">{row.headline}</h3>
          </div>
        </div>

        {loadingCtx && context.length === 0 && (
          <p className="text-xs text-muted">Loading recent context…</p>
        )}

        {context.length > 0 && (
          <div className="space-y-2 rounded-xl border border-line/60 bg-inset/40 p-3">
            <p className="text-[11px] font-medium uppercase tracking-wider text-faint">
              Recent context
            </p>
            {context.map((msg, i) => (
              <div key={i} className="text-xs leading-relaxed">
                <span className="font-semibold text-ink/80">
                  {msg.role === "user" ? "You" : row.from_name}:{" "}
                </span>
                <span className="whitespace-pre-wrap break-words text-muted">{msg.text}</span>
              </div>
            ))}
          </div>
        )}

        {row.text && row.text !== row.headline && row.reason !== "approval" && !row.question && (
          <div className="rounded-xl border border-line bg-surface p-3.5 text-sm leading-relaxed text-ink">
            <p className="whitespace-pre-wrap break-words">{row.text}</p>
          </div>
        )}

        <InboxAnswer row={row} onSettled={onSettled} />
      </div>
    </div>
  );
}

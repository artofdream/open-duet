"use client";

import { Check, CornerUpLeft, ExternalLink, ShieldAlert, ThumbsDown, ThumbsUp } from "lucide-react";
import { cn } from "@/lib/cn";
import { reasonLabel, type InboxRow } from "@/lib/inbox";
import { relativeTime } from "@/lib/relative-time";
import { useT } from "@/lib/use-i18n";
import { Avatar } from "@/components/ui/Avatar";

export type InboxQuickAction = "open" | "allow" | "deny" | "reply" | "done" | "chat";

const QUICK_BTN =
  "inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-line bg-surface px-2 text-[11px] font-medium text-ink transition-colors hover:bg-hover";

export function InboxRowItem({
  row,
  selected = false,
  onOpen,
  onQuickAction,
}: {
  row: InboxRow;
  selected?: boolean;
  onOpen: (row: InboxRow) => void;
  onQuickAction: (row: InboxRow, action: InboxQuickAction) => void;
}) {
  const t = useT();
  const rel = relativeTime(row.at);
  const when = rel === null ? "" : "date" in rel ? rel.date : t(rel.key, "n" in rel ? { n: rel.n } : undefined);
  const isAsk = row.kind === "ask" && row.tab === "needs-you";
  const isApproval = isAsk && row.reason === "approval" && Boolean(row.approval);
  const canDone = !isAsk && row.tab !== "done";

  return (
    <div
      data-inbox-row={row.id}
      className={cn(
        "group relative flex items-start gap-2.5 rounded-xl px-3 py-2.5 transition-colors",
        selected ? "bg-raised ring-1 ring-inset ring-ink/10" : "hover:bg-hover/70",
      )}
    >
      <div className="mt-1.5 flex w-2 shrink-0 justify-center">
        {isAsk ? (
          <span
            aria-label="Needs your response"
            className="size-2 rounded-full bg-warning"
          />
        ) : row.unread ? (
          <span aria-label="Unread" className="size-2 rounded-full bg-accent" />
        ) : null}
      </div>

      <button
        type="button"
        onClick={() => onOpen(row)}
        className="flex min-w-0 flex-1 cursor-pointer items-start gap-2.5 text-left"
      >
        <div className="mt-0.5 shrink-0">
          <Avatar agentId={row.from_agent_id ?? null} name={row.from_name} size="sm" />
        </div>
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex items-center gap-1.5 text-[11px] text-muted">
            <span className={cn("truncate", (row.unread || isAsk) && "font-semibold text-ink")}>
              {row.from_name}
            </span>
            {row.origin.thread_title && (
              <>
                <span aria-hidden="true">in</span>
                <span className="truncate font-medium text-ink/80">{row.origin.thread_title}</span>
              </>
            )}
            <span className="ml-auto shrink-0 tabular-nums text-[11px] text-faint">
              {when}
            </span>
          </div>

          <p
            className={cn(
              "truncate text-[13px] leading-snug text-ink",
              (row.unread || isAsk) ? "font-semibold" : "font-normal",
            )}
          >
            {row.headline}
          </p>

          <div className="flex items-center gap-1.5 text-[11px] text-muted">
            <span
              className={cn(
                "inline-flex items-center gap-1 rounded px-1.5 py-0.25 font-medium",
                isApproval
                  ? "bg-warning/15 text-warning"
                  : row.reason === "notice"
                    ? "bg-danger/15 text-danger"
                    : "bg-inset text-muted",
              )}
            >
              {isApproval && <ShieldAlert size={11} aria-hidden="true" />}
              {reasonLabel(row.reason)}
            </span>
            {row.outcome && (
              <span className="rounded bg-inset px-1.5 py-0.25 text-[11px] text-muted">
                {row.outcome}
              </span>
            )}
            {row.text && row.text !== row.headline && (
              <span className="min-w-0 truncate text-faint">{row.text}</span>
            )}
          </div>
        </div>
      </button>

      <div className="mt-0.5 flex shrink-0 items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 touch:opacity-100">
        {isApproval && (
          <>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onQuickAction(row, "allow");
              }}
              title="Allow once"
              className={cn(QUICK_BTN, "border-success/40 bg-success/10 text-success hover:bg-success/20")}
            >
              <ThumbsUp size={11} aria-hidden="true" />
              <span>Allow</span>
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onQuickAction(row, "deny");
              }}
              title="Deny"
              className={QUICK_BTN}
            >
              <ThumbsDown size={11} aria-hidden="true" />
            </button>
          </>
        )}
        {!isApproval && isAsk && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onQuickAction(row, "reply");
            }}
            className={QUICK_BTN}
          >
            <CornerUpLeft size={11} aria-hidden="true" />
            <span>Answer</span>
          </button>
        )}
        {canDone && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onQuickAction(row, "done");
            }}
            title="Mark done"
            className={QUICK_BTN}
          >
            <Check size={11} aria-hidden="true" />
          </button>
        )}
        {row.origin.thread_id != null && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onQuickAction(row, "chat");
            }}
            title="Open in chat"
            className={QUICK_BTN}
          >
            <ExternalLink size={11} aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
}

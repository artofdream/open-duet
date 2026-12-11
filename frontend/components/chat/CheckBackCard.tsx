"use client";

import { useState } from "react";
import { Clock } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { ApiError } from "@/lib/api";
import { canCancelCheckBack, cancelCheckBack, checkBackHeading, checkBackWhen } from "@/lib/check-backs";
import type { TranscriptItem } from "@/lib/transcript";

type Item = Extract<TranscriptItem, { kind: "check_back" }>;

// The line an agent's check-back leaves in the conversation: when it will come back and why, with Cancel while it
// waits. Later events with the same id (fired, cancelled, missed) replace this card where it stands.
export function CheckBackCard({ item }: { item: Item }) {
  const [cancelling, setCancelling] = useState<"idle" | "sending" | "error">("idle");
  const [error, setError] = useState<string | null>(null);
  const cancel = async () => {
    if (cancelling === "sending") return;
    setCancelling("sending"); setError(null);
    try {
      await cancelCheckBack(item.id);
    } catch (err) {
      setCancelling("error");
      setError(err instanceof ApiError ? err.message : "Could not cancel this check-back.");
    }
  };
  const waiting = canCancelCheckBack(item.status);
  const bad = item.status === "missed";
  return (
    <div className="flex flex-wrap items-start gap-2 rounded-card border border-line px-3.5 py-2.5 text-sm" data-check-back={item.id}>
      <Clock size={14} className="mt-0.5 shrink-0 text-muted" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className={bad ? "font-medium text-danger" : "font-medium"}>{checkBackHeading(item.status, checkBackWhen(item.dueAt))}</p>
        {item.note && <p className="mt-0.5 whitespace-pre-wrap break-words text-muted">{item.note}</p>}
        {item.detail && item.status !== "pending" && <p className="mt-0.5 text-xs text-muted">{item.detail}</p>}
        {error && <p role="alert" className="mt-1 text-xs text-danger">{error}</p>}
      </div>
      {waiting && (
        <Button size="sm" loading={cancelling === "sending"} onClick={() => void cancel()}>
          Cancel
        </Button>
      )}
    </div>
  );
}

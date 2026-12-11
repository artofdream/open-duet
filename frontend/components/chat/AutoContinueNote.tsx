"use client";

import { RotateCw } from "lucide-react";
import { autoContinueHeading } from "@/lib/auto-continue";
import type { TranscriptItem } from "@/lib/transcript";

type Item = Extract<TranscriptItem, { kind: "auto_continue" }>;

// The line left when the app tries again by itself after a stopped turn ("Continuing by itself, try 1 of 3"), or when it
// stops trying and says why. Nothing to press: the Continue button on the stopped line is what to use next.
export function AutoContinueNote({ item }: { item: Item }) {
  const stopped = item.status === "stopped";
  return (
    <div className="flex items-start gap-2 rounded-card border border-line px-3.5 py-2.5 text-sm" data-auto-continue={item.id}>
      <RotateCw size={14} className="mt-0.5 shrink-0 text-muted" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className={stopped ? "font-medium" : "text-muted"}>{autoContinueHeading(item.status, item.n, item.cap)}</p>
        {stopped && item.detail && <p className="mt-0.5 text-xs text-muted">{item.detail}</p>}
      </div>
    </div>
  );
}

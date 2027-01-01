"use client";

import { ListChecks } from "lucide-react";
import { recordingLabel } from "@/lib/run-trace";

// While a turn runs, how many steps the agent has taken so far. It only reads the live transcript; pressing it
// opens the Steps tab. Saving the steps as a reusable workflow comes later, so there is nothing to save here yet.
export function RecordingPill({ count, onOpen }: { count: number; onOpen: () => void }) {
  const label = recordingLabel(count);
  if (!label) return null;
  return (
    <button
      type="button"
      onClick={onOpen}
      className="inline-flex w-fit cursor-pointer items-center gap-2 rounded-full border border-line px-3 py-1 text-xs text-muted transition-colors hover:bg-hover hover:text-ink"
      aria-label={`${label}. Show the steps`}
      data-recording-pill
    >
      <span className="size-1.5 rounded-full bg-danger motion-safe:animate-pulse" aria-hidden="true" />
      <span aria-live="polite">{label}</span>
      <ListChecks size={12} aria-hidden="true" />
    </button>
  );
}

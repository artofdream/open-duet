// What to say while an answer is being worked on: the phase, and how long it has taken.
import type { TranscriptItem } from "./transcript";

export type WorkingPhase = { kind: "thinking" } | { kind: "tool"; name: string } | { kind: "waiting" };

export function workingPhase(items: TranscriptItem[]): WorkingPhase {
  if (items.some((i) => i.kind === "approval" && i.status === "pending")) return { kind: "waiting" };
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item.kind === "tool" && item.state === "running") return { kind: "tool", name: item.name };
    // Anything else after the last running tool (a message, a turn end) means it is not in a tool now.
    if (item.kind === "assistant" || item.kind === "user" || item.kind === "turn_end") break;
  }
  return { kind: "thinking" };
}

// After this long a turn that is still only thinking gets a hint saying so is normal, and after the second
// threshold a longer one. Engines differ a lot: the same message can take seconds on one and minutes on another.
export const SLOW_AFTER_SECONDS = 60;
export const SLOWER_AFTER_SECONDS = 180;

// The hint to show under the timer, or null. Only while thinking: a running tool or a wait for the person has
// its own label, and a long tool run is not a sign of a slow engine.
export function slowHintKey(phase: WorkingPhase, elapsedSeconds: number): "chat.working.slow" | "chat.working.slower" | null {
  if (phase.kind !== "thinking") return null;
  if (elapsedSeconds >= SLOWER_AFTER_SECONDS) return "chat.working.slower";
  return elapsedSeconds >= SLOW_AFTER_SECONDS ? "chat.working.slow" : null;
}

// 7s, 1m 05s, 12m 00s.
export function formatElapsed(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${String(s % 60).padStart(2, "0")}s`;
}

// The run trace: what an agent did in one turn, as the backend reports it (GET /threads/{id}/trace).
// Pure helpers only (labels, counts, the recording line), so they can be tested without a browser.

export type TraceReplay = "exact" | "ai" | "skip" | "unrecorded" | "review";
export type TraceStatus = "ok" | "failed" | "may_have_run" | "running";

export type TraceStep = {
  seq: number;
  turn_id: number | null;
  call_id: string | null;
  name: string | null;
  kind: string;
  summary: string;
  input: unknown;
  input_chars: number;
  output: unknown;
  output_chars: number;
  output_truncated: boolean;
  status: TraceStatus;
  dialect: "posix" | "powershell" | null;
  approval: string | null;
  replay: TraceReplay;
  replay_reason: string | null;
};

export type TraceTurn = {
  id: number;
  seq: number;
  status: string;
  model: string | null;
  error_code: string | null;
  started_at: string;
  finished_at: string | null;
  usage: Record<string, unknown> | null;
};

export type RunTrace = {
  thread_id: number;
  turn_id: number | null;
  turns: TraceTurn[];
  steps: TraceStep[];
  unlinked_approvals: { seq: number; turn_id: number | null; tool: string | null; status: string }[];
  counts: Record<string, number>;
  truncated: boolean;
};

export const REPLAY_LABEL: Record<TraceReplay, string> = {
  exact: "Repeats exactly",
  ai: "The agent redoes this",
  skip: "Left out",
  unrecorded: "Not recorded",
  review: "Needs a look",
};

const REASON_TEXT: Record<string, string> = {
  file_content_not_recorded: "The file's content was not stored, so the agent writes it again.",
  screen_not_recorded: "Screen steps are not stored, so the agent does them again.",
  browser_targets_change: "Page elements change between runs, so the agent does this again.",
  web_content_changes: "Web content changes between runs, so the agent reads it again.",
  native_desktop_not_recorded: "Actions on this computer's desktop are never recorded.",
  read_only: "It only read something, so it is not part of a repeat.",
  failed: "It failed, so it is not part of a repeat.",
  failed_after_running: "It stopped with an error, but an earlier part of it may have already done its work (a file written, for example). Look at the output before deciding.",
  may_have_run: "It may have run before the turn ended. Check before repeating it.",
  running: "Still running.",
  needs_review: "A person should look at this before it is repeated.",
};

export function replayReasonText(reason: string | null): string {
  return reason ? (REASON_TEXT[reason] ?? "") : "";
}

export function statusText(status: TraceStatus): string {
  switch (status) {
    case "ok": return "Done";
    case "failed": return "Failed";
    case "may_have_run": return "May have run";
    case "running": return "Running";
  }
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "5 steps: 3 repeat exactly, 1 redone by the agent, 1 left out". */
export function traceSummary(counts: Record<string, number>): string {
  const steps = counts.steps ?? 0;
  if (steps === 0) return "No tool steps in this turn";
  const parts = [
    counts.exact ? `${counts.exact} repeat exactly` : "",
    counts.ai ? `${counts.ai} redone by the agent` : "",
    counts.review ? `${counts.review} to look at` : "",
    counts.skip ? `${counts.skip} left out` : "",
    counts.unrecorded ? `${counts.unrecorded} not recorded` : "",
  ].filter(Boolean);
  return `${plural(steps, "step", "steps")}${parts.length ? `: ${parts.join(", ")}` : ""}`;
}

/** Tool calls in the turn that is running now, counted from the live transcript. */
export function recordingCount(items: readonly { kind: string; turnId?: number | null }[], runningTurnId: number | null): number {
  if (runningTurnId === null) return 0;
  return items.reduce((n, item) => (item.kind === "tool" && item.turnId === runningTurnId ? n + 1 : n), 0);
}

/** The pill's line: "Recording · 3 steps". Nothing to say before the first step. */
export function recordingLabel(count: number): string {
  return count > 0 ? `Recording · ${plural(count, "step", "steps")}` : "";
}

/** One line naming a step: the agent's own short description when the call has one, else its summary (the
 *  command itself), else its tool name, kept short. The full input is always in the step's details. */
export function stepTitle(step: { summary: string; name: string | null; input?: unknown }, max = 90): string {
  const described = (step.input as { description?: unknown } | null | undefined)?.description;
  const text = ((typeof described === "string" && described.trim()) || step.summary || step.name || "Tool call")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** A preview value as text: strings as they are, anything else as compact JSON. */
export function previewText(value: unknown): string {
  if (value === null || value === undefined || value === "") return "";
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

/** Which turn the panel should show after a thread loads: the one asked for if it exists, else the newest. */
export function pickTurn(turns: readonly { id: number }[], wanted: number | null): number | null {
  if (wanted !== null && turns.some((t) => t.id === wanted)) return wanted;
  return turns.length ? turns[turns.length - 1].id : null;
}

/** How the approval for a step ended, in plain words. Nothing when the step needed none. */
export function approvalText(approval: string | null): string {
  switch (approval) {
    case "allowed": return "You approved it";
    case "denied": return "You denied it";
    case "pending": return "Waiting for your approval";
    case "expired": return "The approval expired";
    case "cancelled": return "The approval was cancelled";
    default: return "";
  }
}

// Recorded runs: what a person has saved, whether it is switched on, how to run it and how earlier runs went.
// Types follow the backend (`/agents/{id}/workflows`, called "recorded runs" to people); the helpers are pure so they
// can be tested without a browser. The server checks every value again, so the hints here only save a round trip.
import type { DraftStep, SavedInput } from "./workflow-draft.ts";

export type RecordedRunSummary = {
  name: string;
  description: string;
  enabled: boolean;
  source: string;
  quality: string;
  quality_label: string;
  steps: number;
  bytes: number;
  updated_at: string | null;
};

export type RecordedRun = {
  name: string;
  description: string;
  enabled: boolean;
  source: string;
  quality: string;
  quality_label: string;
  provider: string;
  host_os: string;
  dialects: string[];
  request: string;
  outcome: string;
  inputs: SavedInput[];
  warnings: string[];
  steps: DraftStep[];
  created_at: string;
  revision: string;
};

export type RunVerdict = "followed" | "deviated" | "incomplete" | "unverified" | "running";
export type StepResult = "matched" | "failed" | "different" | "missing" | "agent";

export type RunHistoryItem = {
  thread_id: number;
  turn_id: number | null;
  status: string;
  started_at: string | null;
  values: Record<string, string>;
  revision: string | null;
  verdict: RunVerdict | string;
  steps: { index: number; result: StepResult | string }[];
  extra: number;
};

export const VERDICT_TEXT: Record<RunVerdict, string> = {
  followed: "Followed the recording",
  deviated: "Did not match the recording",
  incomplete: "Stopped before finishing",
  unverified: "Done by the agent, not checked",
  running: "Running",
};

export function verdictText(verdict: string): string {
  return VERDICT_TEXT[verdict as RunVerdict] ?? verdict;
}

export function verdictTone(verdict: string): "success" | "warning" | "danger" | "neutral" {
  if (verdict === "followed") return "success";
  if (verdict === "deviated") return "warning";
  if (verdict === "incomplete") return "danger";
  return "neutral";
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

const RESULT_WORDS: [string, string][] = [
  ["matched", "matched"],
  ["failed", "failed"],
  ["different", "different"],
  ["missing", "not done"],
  ["agent", "left to the agent"],
];

/** "2 matched, 1 left to the agent; 1 extra step". Empty when the run has no checked steps yet. */
export function resultSummary(steps: readonly { result: string }[], extra: number): string {
  const parts = RESULT_WORDS.map(([key, words]) => [steps.filter((s) => s.result === key).length, words] as const)
    .filter(([n]) => n > 0)
    .map(([n, words]) => `${n} ${words}`);
  const text = parts.join(", ");
  const more = extra > 0 ? plural(extra, "extra step", "extra steps") : "";
  return [text, more].filter(Boolean).join("; ");
}

/** Today's recorded value for every input: what a run uses when the person does not change it. */
export function initialValues(inputs: readonly SavedInput[]): Record<string, string> {
  return Object.fromEntries(inputs.map((i) => [i.name, i.example]));
}

export const VALUE_MAX_CHARS = 2_000;

/** Why a value cannot be used for its kind, or "" when it looks fine (the server decides in the end). */
export function valueProblem(kind: string, value: string): string {
  if (!value.trim()) return "Enter a value.";
  if (value.length > VALUE_MAX_CHARS) return "That is too long.";
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value) || (kind !== "text" && /[\r\n]/.test(value))) return "That has characters that cannot be used.";
  if (kind === "url" && !/^https?:\/\/\S+$/.test(value)) return "Use a web link that starts with http:// or https://.";
  if (kind === "file") {
    const parts = value.split(/[\\/]+/);
    if (parts.includes("..") || /^[~/\\]/.test(value) || /^[A-Za-z]:/.test(value)) return "Use a file name or a path inside the workspace.";
  }
  return "";
}

export const KIND_LABEL: Record<string, string> = { text: "Text", url: "Web link", file: "File name" };

/** The first problem among all inputs, "" when every one is fine. */
export function valuesProblem(inputs: readonly SavedInput[], values: Record<string, string>): string {
  for (const input of inputs) {
    const problem = valueProblem(input.kind, values[input.name] ?? "");
    if (problem) return `${input.name}: ${problem}`;
  }
  return "";
}

/** The message that goes with a run. The steps travel separately; this is only what shows in the conversation. */
export function runPrompt(name: string): string {
  return `Run the recorded run "${name}"`;
}

/** Why Run is unavailable right now, or "" when it can go. */
export function runBlocker(run: Pick<RecordedRunSummary, "enabled">, canRun: boolean, problem: string): string {
  if (!run.enabled) return "Switch it on to run it.";
  if (!canRun) return "Wait for the current answer to finish, or open a conversation first.";
  return problem;
}

/** Where a recorded run was made, in a line: "Recorded with claude on win32." */
export function provenanceText(run: Pick<RecordedRun, "provider" | "host_os">): string {
  const bits = [run.provider ? `with ${run.provider}` : "", run.host_os ? `on ${run.host_os}` : ""].filter(Boolean);
  return bits.length ? `Recorded ${bits.join(" ")}.` : "";
}

export function runErrorText(err: unknown): string {
  const code = (err as { code?: string | null } | null)?.code;
  if (code === "workflow_disabled") return "This recorded run is switched off. Switch it on first.";
  if (code === "turn_running") return "An answer to the last message is still running.";
  return err instanceof Error && err.message ? err.message : "Could not reach the backend.";
}

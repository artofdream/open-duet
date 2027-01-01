// The review card for saving a run as a workflow: types for the backend's draft (GET /threads/{id}/workflow-draft)
// and saved workflow (POST /agents/{id}/workflows/{name}), plus pure helpers so they can be tested without a browser.
import { isSkillName, slugSkillName } from "./skills.ts";
import type { TraceReplay } from "./run-trace.ts";

export type DraftStep = {
  index: number;
  kind: string;
  name: string | null;
  summary: string;
  input: unknown;
  dialect: "posix" | "powershell" | null;
  approval: string | null;
  replay: TraceReplay;
  replay_reason: string | null;
  included: boolean;
};

/** A value from the request that a step used word for word. Offered; it only becomes an input when ticked. */
export type DraftInput = {
  id: string;
  kind: "text" | "url" | "file";
  example: string;
  label: string;
  /** `index` of every draft step that holds the value. */
  steps: number[];
};

export type SavedInput = { name: string; kind: string; example: string };

/** One input the person ticked: the offered id and the name its blank gets. */
export type InputChoice = { id: string; name: string };

export type WorkflowDraft = {
  thread_id: number;
  turn_id: number;
  provider: string;
  host_os: string;
  dialects: string[];
  request: string;
  outcome: string;
  inputs: DraftInput[];
  steps: DraftStep[];
  left_out: Record<string, number>;
  quality: "exact" | "partial" | "empty";
  quality_label: string;
  warnings: string[];
};

export type SavedWorkflow = {
  name: string;
  description: string;
  enabled: boolean;
  source: string;
  quality: string;
  quality_label: string;
  steps: DraftStep[];
  inputs: SavedInput[];
  revision: string;
};

export const DESCRIPTION_MAX = 300;

const LEFT_OUT_TEXT: Record<string, string> = {
  read_only: "only looked at something",
  failed: "failed",
  may_have_run: "may have run before the turn ended",
  running: "still running",
  native_desktop_not_recorded: "acted on the desktop, which is never recorded",
};

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "Left out: 2 only looked at something, 1 failed." Nothing when no step was left out. */
export function leftOutText(leftOut: Record<string, number>): string {
  const parts = Object.entries(leftOut)
    .filter(([, n]) => n > 0)
    .map(([reason, n]) => `${n} ${LEFT_OUT_TEXT[reason] ?? reason}`);
  return parts.length ? `Left out: ${parts.join(", ")}.` : "";
}

/** The steps the card starts with ticked: the backend's own defaults. */
export function defaultIncluded(steps: readonly DraftStep[]): number[] {
  return steps.filter((s) => s.included).map((s) => s.index);
}

/** A suggested name from the request: its first five words, as a safe name. */
export function suggestName(request: string): string {
  return slugSkillName(request.split(/\s+/).slice(0, 5).join(" "));
}

/** A starting description from the request: one line, kept inside the limit. */
export function suggestDescription(request: string): string {
  const line = request.replace(/\s+/g, " ").trim();
  return line.length > DESCRIPTION_MAX ? `${line.slice(0, DESCRIPTION_MAX - 1)}…` : line;
}

/** How the ticked steps would be repeated, as the card's headline (the backend works it out again on save). */
export function keptSummary(steps: readonly DraftStep[], included: readonly number[]): string {
  const kept = steps.filter((s) => included.includes(s.index));
  if (kept.length === 0) return "No steps chosen";
  const handed = kept.filter((s) => s.replay !== "exact").length;
  if (handed === 0) return kept.length === 1 ? "Repeats exactly (1 step)" : `Repeats exactly (${kept.length} steps)`;
  return `${handed} of ${plural(kept.length, "step", "steps")} handed to the agent`;
}

export type SaveCheck = { ok: boolean; reason: string };

export const INPUT_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/;

/** Offered inputs that a ticked step still uses. An input only the unticked steps use is not shown. */
export function inputsInUse(inputs: readonly DraftInput[], included: readonly number[]): DraftInput[] {
  return inputs.filter((input) => input.steps.some((index) => included.includes(index)));
}

/** The ticked inputs as the server wants them, skipping any whose steps were all unticked since. */
export function inputChoices(inputs: readonly DraftInput[], names: Record<string, string>, ticked: readonly string[], included: readonly number[]): InputChoice[] {
  return inputsInUse(inputs, included)
    .filter((input) => ticked.includes(input.id))
    .map((input) => ({ id: input.id, name: (names[input.id] ?? input.label).trim() }));
}

/** Why an input name cannot be used, or "" when every ticked name is fine. */
export function inputNameProblem(choices: readonly InputChoice[]): string {
  if (choices.some((c) => !INPUT_NAME_RE.test(c.name) || c.name === "workspace")) {
    return "Name each input with lowercase letters, digits and underscores, starting with a letter.";
  }
  if (new Set(choices.map((c) => c.name)).size !== choices.length) return "Two inputs have the same name.";
  return "";
}

/** "steps 2 and 3", from `index` values (shown 1-based, only the ticked steps). */
export function usedInText(steps: readonly number[], included: readonly number[]): string {
  const shown = steps.filter((i) => included.includes(i)).map((i) => i + 1);
  if (shown.length === 0) return "";
  if (shown.length === 1) return `step ${shown[0]}`;
  return `steps ${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
}

/** Whether Save is allowed, and if not, why in one short line. */
export function saveCheck(name: string, description: string, included: readonly number[], inputs: readonly InputChoice[] = []): SaveCheck {
  if (included.length === 0) return { ok: false, reason: "Choose at least one step." };
  if (!isSkillName(name)) return { ok: false, reason: "Name it with lowercase letters, digits and dashes." };
  const text = description.trim();
  if (!text) return { ok: false, reason: "Add a short description." };
  if (text.length > DESCRIPTION_MAX) return { ok: false, reason: `Keep the description under ${DESCRIPTION_MAX} characters.` };
  const problem = inputNameProblem(inputs);
  if (problem) return { ok: false, reason: problem };
  return { ok: true, reason: "" };
}

/** Only a finished, successful turn with something to repeat is offered. */
export function canOfferSave(turnStatus: string | null | undefined, counts: Record<string, number>, agentId: number | null): boolean {
  if (agentId === null || turnStatus !== "succeeded") return false;
  return (counts.exact ?? 0) + (counts.ai ?? 0) + (counts.review ?? 0) > 0;
}

/** Plain words for a save or undo error the backend explained with a code. */
export function workflowErrorText(err: unknown): string {
  const code = (err as { code?: string | null } | null)?.code;
  if (code === "workflow_exists") return "A recorded run with this name already exists. Choose another name.";
  if (code === "workflow_undo_stale") return "This recorded run changed after it was saved, so Undo was refused.";
  if (code === "turn_not_finished") return "Only a finished, successful turn can be saved as a recorded run.";
  return err instanceof Error && err.message ? err.message : "Could not reach the backend.";
}

// Automation hub filtering, sorting, classification, plain-language sentences, status models, and helpers.
import type { Agent, LimitResetEngine, Routine, RoutineRun, WebhookAttempt } from "./api.ts";
import { isCloudProvider } from "./computers.ts";
import { isActiveRun, routineStatus } from "./routines.ts";

export type AutomationTriggerKind = "schedule" | "webhook" | "app_event" | "limit_reset" | "manual";
export type AutomationStatusFilter = "all" | "active" | "paused" | "completed" | "error";
export type AutomationSortKey = "priority" | "next_run" | "last_run" | "name";
export type AutomationTab = "list" | "calendar" | "activity";

export function automationTriggerKind(
  routine: Pick<Routine, "schedule_kind" | "webhook_enabled" | "app_event">
): AutomationTriggerKind {
  if (routine.app_event) return "app_event";
  if (routine.webhook_enabled) return "webhook";
  if (routine.schedule_kind === "limit_reset") return "limit_reset";
  if (routine.schedule_kind === "manual") return "manual";
  return "schedule";
}

export function automationTriggerLabel(kind: AutomationTriggerKind): string {
  switch (kind) {
    case "app_event":
      return "App trigger";
    case "webhook":
      return "Webhook";
    case "limit_reset":
      return "Limit reset";
    case "manual":
      return "Manual";
    default:
      return "Schedule";
  }
}

export function isUnseenRun(run: Pick<RoutineRun, "state" | "seen_at"> | null | undefined): boolean {
  if (!run) return false;
  if (run.seen_at) return false;
  return (
    run.state === "completed" ||
    run.state === "failed" ||
    run.state === "missed" ||
    run.state === "interrupted" ||
    run.state === "needs_input"
  );
}

export function isProblemRunState(state: string | undefined | null): boolean {
  return state === "failed" || state === "missed" || state === "interrupted";
}

export function automationNeedsAttention(
  routine: Pick<Routine, "paused_reason" | "latest_run" | "failure_streak" | "app_event_status">
): boolean {
  if (routine.paused_reason) return true;
  if (routine.app_event_status?.state === "error") return true;
  if ((routine.failure_streak ?? 0) > 0) return true;
  const state = routine.latest_run?.state;
  return state === "failed" || state === "needs_input" || state === "interrupted" || state === "missed";
}

export function automationNormalizedStatus(
  routine: Pick<
    Routine,
    "paused" | "next_run_at" | "schedule_kind" | "status" | "paused_reason" | "latest_run" | "failure_streak" | "app_event_status"
  >
): Exclude<AutomationStatusFilter, "all"> {
  const status = routineStatus(routine);
  if (status === "done") return "completed";
  if (automationNeedsAttention(routine)) return "error";
  if (routine.paused) return "paused";
  return "active";
}

export function automationStatusTone(
  status: Exclude<AutomationStatusFilter, "all">
): "success" | "neutral" | "accent" | "danger" {
  switch (status) {
    case "active":
      return "success";
    case "paused":
      return "neutral";
    case "completed":
      return "accent";
    case "error":
      return "danger";
  }
}

export type AutomationFilterCriteria = {
  query?: string;
  agentId?: number | "all";
  triggerKind?: AutomationTriggerKind | "all";
  status?: AutomationStatusFilter;
};

export function filterAutomations<T extends Routine>(
  items: readonly T[],
  criteria: AutomationFilterCriteria
): T[] {
  const q = (criteria.query ?? "").trim().toLowerCase();
  const agentId = criteria.agentId ?? "all";
  const triggerKind = criteria.triggerKind ?? "all";
  const status = criteria.status ?? "all";

  return items.filter((item) => {
    if (agentId !== "all" && item.agent_id !== agentId) return false;
    if (triggerKind !== "all" && automationTriggerKind(item) !== triggerKind) return false;
    if (status !== "all" && automationNormalizedStatus(item) !== status) return false;
    if (q) {
      const hay = `${item.name}\n${item.prompt}\n${item.summary ?? ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function priorityScore(routine: Routine): number {
  const run = routine.latest_run;
  if (run?.state === "needs_input") return 0;
  if (automationNeedsAttention(routine)) return 1;
  if (isActiveRun(run)) return 2;
  if (!routine.paused && routine.next_run_at) return 3;
  if (!routine.paused) return 4;
  if (routineStatus(routine) === "done") return 6;
  return 5;
}

export function sortAutomations<T extends Routine>(items: readonly T[], sortBy: AutomationSortKey): T[] {
  const copy = [...items];
  copy.sort((a, b) => {
    if (sortBy === "name") {
      return a.name.localeCompare(b.name);
    }
    if (sortBy === "last_run") {
      const at = a.last_run_at ? Date.parse(a.last_run_at) : 0;
      const bt = b.last_run_at ? Date.parse(b.last_run_at) : 0;
      return bt - at || a.name.localeCompare(b.name);
    }
    if (sortBy === "next_run") {
      const at = !a.paused && a.next_run_at ? Date.parse(a.next_run_at) : Number.POSITIVE_INFINITY;
      const bt = !b.paused && b.next_run_at ? Date.parse(b.next_run_at) : Number.POSITIVE_INFINITY;
      return at - bt || a.name.localeCompare(b.name);
    }
    const pa = priorityScore(a);
    const pb = priorityScore(b);
    if (pa !== pb) return pa - pb;
    const at = !a.paused && a.next_run_at ? Date.parse(a.next_run_at) : Number.POSITIVE_INFINITY;
    const bt = !b.paused && b.next_run_at ? Date.parse(b.next_run_at) : Number.POSITIVE_INFINITY;
    return at - bt || a.name.localeCompare(b.name);
  });
  return copy;
}

export function pauseAllTargets(
  routines: readonly Pick<Routine, "id" | "paused" | "schedule_kind" | "next_run_at" | "status">[]
): number[] {
  return routines
    .filter((r) => !r.paused && routineStatus(r) !== "done")
    .map((r) => r.id);
}

export function normalizeImportPayload(raw: unknown): Record<string, unknown>[] {
  if (Array.isArray(raw)) {
    return raw.filter(
      (item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item)
    );
  }
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.automations)) return normalizeImportPayload(obj.automations);
    if (Array.isArray(obj.routines)) return normalizeImportPayload(obj.routines);
    return [obj];
  }
  return [];
}

export function attentionCountForRoutines(routines: readonly Routine[]): number {
  return routines.filter((r) => automationNeedsAttention(r) || isUnseenRun(r.latest_run)).length;
}

// ---- Plain-English Human Formatting & Status Engine ----

const DAY_MS = 86_400_000;
const SHORT_DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const LONG_DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function dayStartMs(at: number): number {
  const d = new Date(at);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function formatClock(at: number, dropZeroMinutes = false): string {
  const date = new Date(at);
  const mins = date.getMinutes();
  try {
    return date.toLocaleTimeString(undefined, {
      hour: "numeric",
      ...(dropZeroMinutes && mins === 0 ? {} : { minute: "2-digit" }),
    });
  } catch {
    return `${date.getHours()}:${String(mins).padStart(2, "0")}`;
  }
}

export function formatClockString(hhmm: string): string {
  const [hStr, mStr] = hhmm.split(":");
  const d = new Date();
  d.setHours(Number(hStr ?? 0), Number(mStr ?? 0), 0, 0);
  return formatClock(d.getTime(), true);
}

export function capital(text: string): string {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : "";
}

/** When something last happened: "today 9:02 AM", "yesterday", "Mon 9:00 AM", or "Oct 3". */
export function lastWhen(isoOrAt: string | number, now = Date.now()): string {
  const at = typeof isoOrAt === "number" ? isoOrAt : Date.parse(isoOrAt);
  if (!Number.isFinite(at)) return "—";
  const days = Math.round((dayStartMs(now) - dayStartMs(at)) / DAY_MS);
  if (days <= 0) return `today ${formatClock(at)}`;
  if (days === 1) return "yesterday";
  if (days < 7) {
    const day = new Date(at).toLocaleDateString(undefined, { weekday: "short" });
    return `${day} ${formatClock(at)}`;
  }
  return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** When something happens next: "today 9:00 AM", "tomorrow 9:00 AM", "Monday 9:00 AM", or "Oct 23". */
export function nextWhen(isoOrAt: string | number, now = Date.now()): string {
  const at = typeof isoOrAt === "number" ? isoOrAt : Date.parse(isoOrAt);
  if (!Number.isFinite(at)) return "—";
  const days = Math.round((dayStartMs(at) - dayStartMs(now)) / DAY_MS);
  if (days <= 0) return `today ${formatClock(at)}`;
  if (days === 1) return `tomorrow ${formatClock(at)}`;
  if (days < 7) {
    const day = new Date(at).toLocaleDateString(undefined, { weekday: "long" });
    return `${day} ${formatClock(at)}`;
  }
  return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** Human schedule description for a routine: "Every weekday at 9 AM", "Every 30 minutes", etc. */
export function plainWhen(
  routine: Pick<Routine, "schedule_kind" | "schedule_spec" | "summary" | "next_run_at">
): string {
  const kind = routine.schedule_kind;
  const spec = routine.schedule_spec ?? {};

  if (kind === "limit_reset") {
    const engine = typeof spec.engine === "string" && spec.engine ? capital(spec.engine) : "your AI";
    const repeat = spec.repeat === "every_reset" ? "every time your limit resets" : "when your limit resets";
    return engine !== "Your AI" ? `When your ${engine} limit resets` : capital(repeat);
  }
  if (kind === "manual") {
    return "When you run it";
  }
  if (kind === "once") {
    const atIso = typeof spec.at === "string" ? spec.at : routine.next_run_at;
    if (atIso && Number.isFinite(Date.parse(atIso))) {
      const ms = Date.parse(atIso);
      const dateStr = new Date(ms).toLocaleDateString(undefined, {
        weekday: "long",
        month: "long",
        day: "numeric",
      });
      return `On ${dateStr} at ${formatClock(ms, true)}`;
    }
    return routine.summary || "Once";
  }
  if (kind === "interval") {
    const mins = typeof spec.every_minutes === "number" ? spec.every_minutes : 60;
    let base =
      mins === 60
        ? "Every hour"
        : mins % 60 === 0
          ? `Every ${mins / 60} hours`
          : `Every ${mins} minutes`;
    const wd = Array.isArray(spec.weekdays) ? spec.weekdays : null;
    if (wd && wd.length === 5 && wd.join(",") === "1,2,3,4,5") {
      base = `${base} on weekdays`;
    }
    const win = spec.window as Record<string, unknown> | undefined;
    if (win && typeof win.start === "string" && typeof win.end === "string") {
      base = `${base} between ${formatClockString(win.start)} and ${formatClockString(win.end)}`;
    }
    return base;
  }
  if (kind === "weekdays") {
    const days = Array.isArray(spec.days)
      ? spec.days.filter((d): d is number => typeof d === "number" && d >= 0 && d <= 6)
      : [1, 2, 3, 4, 5];
    const timeStr = typeof spec.time === "string" ? formatClockString(spec.time) : "9 AM";
    if (days.length === 7) return `Every day at ${timeStr}`;
    if (days.join(",") === "1,2,3,4,5") return `Every weekday at ${timeStr}`;
    if (days.length === 1) return `Every ${LONG_DAY_NAMES[days[0]] ?? "day"} at ${timeStr}`;
    const names = days.map((d) => SHORT_DAY_NAMES[d] ?? String(d));
    return `Every ${names.join(", ")} at ${timeStr}`;
  }
  if (kind === "cron") {
    const expr = typeof spec.expression === "string" ? spec.expression.trim() : "";
    const step = /^\*\/([1-5]?\d) \* \* \* \*$/.exec(expr)?.[1];
    if (step && Number(step) >= 2) return `Every ${step} minutes`;
    return routine.summary || "On a custom schedule";
  }
  return routine.summary || "Scheduled";
}

const IRREGULAR_VERBS: Record<string, string> = { have: "has", do: "does", go: "goes", be: "is" };
const NOT_A_VERB = new Set([
  "if", "when", "whenever", "every", "each", "please", "the", "a", "an",
  "you", "i", "we", "my", "our", "your", "this", "that", "on", "at", "for", "after", "before",
]);
const COMMON_VERBS =
  "add|archive|book|check|create|draft|email|file|flag|forward|label|list|message|move|notify|open|ping|post|reply|report|review|save|schedule|send|share|summarize|tell|update|write";
const TECHNICAL_TAIL =
  /\s+(?:in|from|of|inside)\s+(?:the\s+)?(?:(?:incoming|webhook|trigger|app)\s+)?(?:event(?:'s)?(?:\s+(?:data|payload|body))?|payload|webhook(?:\s+(?:data|body|payload|call))?|trigger(?:\s+(?:data|payload))?)$/i;

function thirdPerson(verb: string): string {
  const lower = verb.toLowerCase();
  if (IRREGULAR_VERBS[lower]) return IRREGULAR_VERBS[lower];
  if (/(s|sh|ch|x|z|o)$/.test(lower)) return `${lower}es`;
  if (/[^aeiou]y$/.test(lower)) return `${lower.slice(0, -1)}ies`;
  return `${lower}s`;
}

export function doesPhrase(instructions: string): string {
  let clause =
    instructions
      .replace(/^\s*please\s+/i, "")
      .split(/[.:;!?\n]|\s[—–-]\s/)[0]
      ?.trim()
      .replace(TECHNICAL_TAIL, "") ?? "";
  if (!clause) return "runs this automation";
  clause = clause
    .replace(/\bme\b/gi, "you")
    .replace(/\bmy\b/gi, "your")
    .replace(/\bmine\b/gi, "yours")
    .replace(/\bI\b/g, "you");
  const [first = "", ...rest] = clause.split(/\s+/);
  const keepsCase = /[A-Z]/.test(first.slice(1));
  if (!keepsCase && /^[A-Za-z]+$/.test(first) && !NOT_A_VERB.has(first.toLowerCase())) {
    clause = [thirdPerson(first), ...rest]
      .join(" ")
      .replace(
        new RegExp(`\\b(and|then) (${COMMON_VERBS})\\b`, "g"),
        (_m, joiner: string, verb: string) => `${joiner} ${thirdPerson(verb)}`
      );
  } else if (!keepsCase) {
    clause = clause.charAt(0).toLowerCase() + clause.slice(1);
  }
  if (clause.length <= 64) return clause;
  const cut = clause.slice(0, 64);
  const space = cut.lastIndexOf(" ");
  return `${cut.slice(0, space > 20 ? space : 64).trimEnd()}…`;
}

const GENERIC_SOURCE_WORDS = new Set([
  "lead", "leads", "trigger", "triggers", "webhook", "webhooks", "hook", "hooks",
  "event", "events", "call", "calls", "request", "requests", "message", "messages",
  "notification", "notifications", "update", "updates",
]);
const SOURCE_WORDS_RE =
  /\b(form|forms|app|site|website|store|shop|crm|inbox|sheet|zapier|typeform|tally|jotform|stripe|github|gitlab|shopify|hubspot|salesforce|slack|gmail|calendar|notion|airtable|webflow|wordpress|n8n|ifttt|make)\b/i;

export function sourcePhrase(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  while (words.length && GENERIC_SOURCE_WORDS.has(words[words.length - 1].toLowerCase())) words.pop();
  while (words.length && GENERIC_SOURCE_WORDS.has(words[0].toLowerCase())) words.shift();
  if (!words.length || words.length > 4 || words.some((w) => /\d/.test(w)) || !SOURCE_WORDS_RE.test(words.join(" "))) {
    return "another app";
  }
  if (words.length > 1 && /^[A-Z][a-z]+$/.test(words[0])) {
    words[0] = words[0].toLowerCase();
  }
  return `your ${words.join(" ")}`;
}

export function appWhen(routine: Pick<Routine, "app_event">): string {
  const ev = routine.app_event as Record<string, unknown> | null | undefined;
  if (!ev) return "When an app event happens";
  const app = typeof ev.app === "string" ? ev.app.toLowerCase() : "";
  const query = typeof ev.query === "string" ? ev.query.trim() : "";
  const filter = (ev.filter && typeof ev.filter === "object" ? ev.filter : {}) as Record<string, unknown>;
  const eventName = typeof ev.event_name === "string" ? ev.event_name : "";

  if (app === "gmail") {
    const bits: string[] = [];
    if (typeof filter.from === "string" && filter.from.trim()) bits.push(`from ${filter.from.trim()}`);
    if (typeof filter.subject === "string" && filter.subject.trim()) bits.push(`about “${filter.subject.trim()}”`);
    if (typeof filter.label === "string" && filter.label.trim()) bits.push(`labeled ${filter.label.trim()}`);
    if (!bits.length && query) bits.push(`matching “${query}”`);
    return bits.length ? `When you get an email ${bits.join(" ")}` : "When a new email arrives";
  }
  const appLabel = app ? capital(app) : "an app";
  if (app === "slack") {
    const textFilter = typeof filter.text === "string" && filter.text.trim() ? ` mentioning “${filter.text.trim()}”` : "";
    return `When a new Slack message arrives${textFilter}`;
  }
  if (eventName) {
    return `When ${eventName} happens in ${appLabel}`;
  }
  return `When something happens in ${appLabel}`;
}

/** One plain English sentence summarizing what the automation does and when. */
export function automationSentence(routine: Routine, agentName: string): string {
  const does = doesPhrase(routine.prompt);
  const kind = automationTriggerKind(routine);
  if (kind === "app_event") {
    return `${appWhen(routine)}, ${agentName} ${does}`;
  }
  if (kind === "webhook") {
    return `When ${sourcePhrase(routine.name)} sends an event, ${agentName} ${does}`;
  }
  return `${plainWhen(routine)}, ${agentName} ${does}`;
}

/** Subtitle under an automation's name inside the details drawer. */
export function automationSubtitle(routine: Routine, agentName: string): string {
  const kind = automationTriggerKind(routine);
  if (kind === "schedule" || kind === "limit_reset" || kind === "manual") {
    return `${plainWhen(routine)} · ${agentName}`;
  }
  return automationSentence(routine, agentName);
}

// ---- Rich Status, Fix Actions, & One-Line Run Summaries ----

export type AutomationFixKind = "answer" | "sign-in" | "usage" | "edit" | "run" | "reconnect";

export type AutomationHumanStatus = {
  state: "working" | "paused" | "needs-you" | "done";
  reason?: string;
  fix?: AutomationFixKind;
};

export const AUTOMATION_FIX_LABEL: Record<AutomationFixKind, string> = {
  answer: "Review & approve",
  "sign-in": "Check sign-in",
  usage: "Check usage",
  edit: "Edit",
  run: "Try again",
  reconnect: "Reconnect app",
};

const SIGNED_OUT_RE =
  /sign(ed)?[ -]?(in|out)\b|log(ged)?[ -]?(in|out)\b|unauthori[sz]ed|\b401\b|not authenticated|authentication (failed|required)|(token|session|credential)s? (has |have )?expired|expired (token|session|credential)|invalid api key|reconnect/i;
const OUT_OF_CREDIT_RE =
  /credit|quota|billing|payment|insufficient|out of tokens|usage limit|rate.?limit|\b429\b|limit (reached|exceeded)|plan limit/i;
const OUT_OF_TIME_RE = /run limit|time limit|timed out|minute limit/i;

function fixForError(errorText: string | null | undefined): { reason: string; fix: AutomationFixKind } | null {
  const err = errorText ?? "";
  if (SIGNED_OUT_RE.test(err)) return { reason: "Needs sign-in to continue", fix: "sign-in" };
  if (OUT_OF_TIME_RE.test(err)) return { reason: "Hit its run time limit", fix: "edit" };
  if (OUT_OF_CREDIT_RE.test(err)) return { reason: "Paused or blocked by usage limit", fix: "usage" };
  return null;
}

export function automationHumanStatus(routine: Routine): AutomationHumanStatus {
  const lifecycle = routineStatus(routine);
  if (lifecycle === "done") return { state: "done" };

  if (routine.paused) {
    if (routine.paused_reason) {
      return {
        state: "needs-you",
        reason: routine.paused_reason,
        fix: fixForError(routine.paused_reason)?.fix ?? "edit",
      };
    }
    return { state: "paused" };
  }

  if (routine.app_event_status?.state === "error") {
    const err = routine.app_event_status.reason || routine.app_event_status.last_error || "App trigger needs reconnection";
    return {
      state: "needs-you",
      reason: err,
      fix: SIGNED_OUT_RE.test(err) ? "reconnect" : "edit",
    };
  }

  const latest = routine.latest_run;
  if (latest?.state === "needs_input") {
    return { state: "needs-you", reason: "Waiting for your approval", fix: "answer" };
  }
  if (latest && isProblemRunState(latest.state)) {
    const ownerFix = fixForError(latest.error);
    if (ownerFix) return { state: "needs-you", ...ownerFix };
    if ((routine.failure_streak ?? 0) >= 2) {
      return {
        state: "needs-you",
        reason: `Failed ${routine.failure_streak} times in a row`,
        fix: "run",
      };
    }
    if (latest.error) {
      return {
        state: "needs-you",
        reason: latest.error.split("\n")[0].slice(0, 90),
        fix: "run",
      };
    }
  }
  if ((routine.failure_streak ?? 0) >= 2) {
    return { state: "needs-you", reason: `Failed ${routine.failure_streak} times in a row`, fix: "run" };
  }
  return { state: "working" };
}

export function firstRunLine(routine: Routine, now = Date.now()): string | null {
  if (!routine.next_run_at || routine.app_event) return null;
  if (automationHumanStatus(routine).state !== "working" || routine.latest_run) return null;
  return `First run ${nextWhen(routine.next_run_at, now)}`;
}

/** A run that has not ended yet: another one cannot be started on top of it. */
export function isRunInProgress(run: Pick<RoutineRun, "state"> | null | undefined): boolean {
  return run?.state === "running" || run?.state === "queued";
}

/** Grey status line under a row: "Working · last ran today 9:02 AM ✓ · next tomorrow 9:00 AM" */
export function statusLine(routine: Routine, now = Date.now()): string {
  const first = firstRunLine(routine, now);
  if (first) return first;

  const status = automationHumanStatus(routine);
  const word =
    status.state === "working"
      ? "Working"
      : status.state === "paused"
        ? "Paused"
        : status.state === "done"
          ? "Done"
          : "Needs you";
  const parts = [word];

  const latest = routine.latest_run;
  if (isRunInProgress(latest)) {
    // A run started by hand goes ahead even when the schedule is off; say both without "Paused" reading as the run.
    if (status.state === "paused") return "Running now · schedule paused";
    parts.push("running now");
  } else if (latest) {
    const at = latest.started_at ?? latest.scheduled_for ?? latest.created_at;
    const mark = isProblemRunState(latest.state) ? " ✗" : latest.state === "needs_input" ? " !" : "";
    parts.push(`last ran ${lastWhen(at, now)}${mark}`);
  } else if (!routine.app_event) {
    parts.push("hasn't run yet");
  }

  if (routine.app_event && !latest && !routine.app_event_status?.last_event_at) {
    parts.push(
      routine.app_event.app === "gmail" ? "waiting for first email" : "waiting for first event"
    );
  }
  if (!routine.paused && routine.next_run_at) {
    parts.push(`next ${nextWhen(routine.next_run_at, now)}`);
  } else if (!routine.paused && routine.schedule_kind === "limit_reset") {
    parts.push("runs when quota resets");
  }
  return parts.join(" · ");
}

/** One compact run summary: { when, mark, text }. */
export function runLine(
  run: RoutineRun,
  now = Date.now()
): { when: string; mark: "✓" | "✗" | "…" | "!"; text: string } {
  const firstLine = (value: string | null | undefined) =>
    (value ?? "")
      .split("\n")
      .map((line) => line.trim())
      .find(Boolean) ?? "";
  const short = (value: string) => (value.length > 100 ? `${value.slice(0, 99).trimEnd()}…` : value);
  const when = capital(lastWhen(run.started_at ?? run.scheduled_for ?? run.created_at, now));

  if (run.state === "completed") {
    return { when, mark: "✓", text: short(firstLine(run.result)) || "Completed" };
  }
  if (run.state === "needs_input") {
    return { when, mark: "!", text: "Waiting for your approval" };
  }
  if (run.state === "running" || run.state === "queued") {
    return { when, mark: "…", text: run.state === "queued" ? "Queued to run" : "Running now" };
  }
  if (run.state === "cancelled" || run.state === "skipped") {
    const reason = short(firstLine(run.error));
    return { when, mark: "✗", text: reason || (run.state === "skipped" ? "Skipped" : "Stopped") };
  }
  const err = short(firstLine(run.error));
  return { when, mark: "✗", text: err || "Failed" };
}

export type WebhookCallEntry = {
  id: number;
  at: string;
  ok: boolean;
  reason: string;
  preview: string;
};

export function webhookCalls(attempts: readonly WebhookAttempt[]): WebhookCallEntry[] {
  return [...attempts]
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
    .slice(0, 30)
    .map((attempt) => {
      let ok = false;
      let reason = "Turned away";
      if (attempt.outcome === "accepted") {
        ok = true;
        reason = "Received";
      } else if (attempt.outcome === "test" || attempt.outcome === "captured") {
        ok = true;
        reason = "Test received";
      } else if (attempt.outcome === "duplicate") {
        reason = "Duplicate ignored";
      } else if (attempt.outcome === "ignored") {
        reason = attempt.event_name ? `Skipped “${attempt.event_name}”` : "Skipped by filter";
      } else if (attempt.status_code === 401) {
        reason = "Wrong secret";
      } else if (attempt.status_code === 409) {
        reason = "Automation paused";
      } else if (attempt.status_code === 410) {
        reason = "Agent unavailable";
      } else if (attempt.status_code === 429) {
        reason = "Rate limited";
      } else if (attempt.status_code === 413) {
        reason = "Payload too large";
      } else if (attempt.status_code === 400) {
        reason = "Unreadable payload";
      } else if (attempt.reason) {
        reason = attempt.reason;
      }
      return {
        id: attempt.id,
        at: attempt.created_at,
        ok,
        reason,
        preview: (attempt.preview ?? "").slice(0, 240),
      };
    });
}

export function limitResetLabel(limit: LimitResetEngine, now = Date.now()): string {
  const used = limit.primary_left_percent != null ? Math.max(0, 100 - limit.primary_left_percent) : null;
  const status =
    limit.tone === "out" || (limit.primary_left_percent !== null && limit.primary_left_percent <= 0)
      ? `${limit.name}: at its limit`
      : used !== null
        ? `${limit.name}: ${used}% used`
        : `${limit.name} near limit`;
  if (limit.resets_at && Date.parse(limit.resets_at) > now) {
    return `${status} · resets ${nextWhen(limit.resets_at, now)}`;
  }
  return status;
}

export function isNearQuotaLimit(limit: LimitResetEngine): boolean {
  if (limit.tone === "near" || limit.tone === "out") return true;
  if (limit.primary_left_percent !== null && limit.primary_left_percent <= 20) return true;
  return limit.windows.some((w) => w.used_percent >= 80 || w.left_percent <= 20);
}

export type RoutineExecutionComputer = "local" | "vm" | "cloud" | "browser";

const COMPUTER_RUN_LABELS: Record<string, string> = {
  local: "Runs on local computer",
  vm: "Runs on isolated VM",
  cloud: "Runs on cloud sandbox",
  browser: "Runs in built-in browser",
};

/** Derives the default execution environment preset from an agent's active configuration. */
export function defaultRoutineComputer(agent: Pick<Agent, "works_on" | "computer">): RoutineExecutionComputer | null {
  if (agent.works_on === "local") return "local";
  if (agent.works_on === "cloud") return "cloud";
  if (agent.works_on === "private") return "vm";
  if (agent.works_on === "browser") return "browser";
  if (agent.works_on === "off") return null;
  if (agent.computer) return isCloudProvider(agent.computer.provider) ? "cloud" : "vm";
  return null;
}

/** Human-readable badge copy when a routine pins a specific execution computer. */
export function routineComputerMeta(computer: string | null | undefined): string | null {
  if (!computer) return null;
  return COMPUTER_RUN_LABELS[computer] ?? `Runs on ${computer}`;
}

/** Formats skipped run count and optional last-skipped timestamp for routine cards. */
export function routineSkippedSummary(routine: Pick<Routine, "skipped_runs" | "last_skipped_at">, now = Date.now()): string | null {
  const count = routine.skipped_runs ?? 0;
  if (count <= 0) return null;
  const base = `${count} skipped ${count === 1 ? "run" : "runs"}`;
  if (!routine.last_skipped_at) return base;
  return `${base} · last skipped ${lastWhen(routine.last_skipped_at, now)}`;
}

/** Returns a concise error or output excerpt when a run contains multi-line or truncated body detail. */
export function routineLatestPreview(run: RoutineRun | null | undefined): { text: string; isError: boolean } | null {
  if (!run) return null;
  const rawError = run.error?.trim();
  if (rawError) return { text: rawError, isError: true };
  const rawResult = run.result?.trim();
  if (rawResult) return { text: rawResult, isError: false };
  return null;
}

/** Picks the highest-signal status line for the Screen tab's Routines shortcut card. */
export function workspaceRoutineQuickSummary(
  routines: readonly Routine[],
  now = Date.now(),
): { text: string; tone: "accent" | "warning" | "muted" } {
  const live = routines.find((r) => {
    const state = r.latest_run?.state;
    return state === "running" || state === "queued" || state === "needs_input";
  });
  if (live?.latest_run) {
    const line = runLine(live.latest_run, now);
    return {
      text: `${live.name} · ${line.text}`,
      tone: line.mark === "!" ? "warning" : "accent",
    };
  }
  const upcoming = [...routines]
    .filter((r) => !r.paused && Boolean(r.next_run_at))
    .sort((a, b) => Date.parse(a.next_run_at!) - Date.parse(b.next_run_at!))[0];
  if (upcoming?.next_run_at) {
    return { text: `${upcoming.name} · Next ${nextWhen(upcoming.next_run_at, now)}`, tone: "muted" };
  }
  return { text: "Opens schedules", tone: "muted" };
}

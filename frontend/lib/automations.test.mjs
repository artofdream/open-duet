import assert from "node:assert/strict";
import { test } from "node:test";
import {
  attentionCountForRoutines,
  automationHumanStatus,
  automationNeedsAttention,
  automationNormalizedStatus,
  automationSentence,
  automationSubtitle,
  automationTriggerKind,
  doesPhrase,
  filterAutomations,
  firstRunLine,
  isNearQuotaLimit,
  limitResetLabel,
  normalizeImportPayload,
  pauseAllTargets,
  plainWhen,
  runLine,
  sortAutomations,
  sourcePhrase,
  statusLine,
  webhookCalls,
  defaultRoutineComputer,
  routineComputerMeta,
  routineSkippedSummary,
  routineLatestPreview,
  workspaceRoutineQuickSummary,
} from "./automations.ts";

function makeRoutine(over = {}) {
  return {
    id: 1,
    agent_id: 10,
    name: "Inbox check",
    prompt: "Check inbox",
    schedule_kind: "weekdays",
    schedule_spec: { days: [1, 2, 3, 4, 5], time: "09:00" },
    timezone: "UTC",
    paused: false,
    paused_reason: null,
    next_run_at: "2026-10-19T09:00:00Z",
    run_limit_minutes: 15,
    approval_mode: "ask",
    approval_timeout_minutes: 15,
    catch_up_minutes: 60,
    retry_limit: 0,
    retry_delay_minutes: 5,
    last_run_at: null,
    created_at: "2026-10-18T00:00:00Z",
    updated_at: "2026-10-18T00:00:00Z",
    summary: "Weekdays at 09:00",
    next_dates: [],
    webhook_enabled: false,
    latest_run: null,
    connected_app_grants: [],
    uninterrupted_access: false,
    ...over,
  };
}

test("automation trigger kind, status normalization, and attention count match rules", () => {
  const webhook = makeRoutine({ id: 2, webhook_enabled: true });
  const appEv = makeRoutine({ id: 3, app_event: { app: "gmail", account_id: "a", debounce_minutes: 5, max_runs_per_day: 12 } });
  const reset = makeRoutine({ id: 4, schedule_kind: "limit_reset", next_run_at: null });
  const failing = makeRoutine({ id: 5, latest_run: { id: 9, routine_id: 5, trigger: "schedule", state: "failed", scheduled_for: null, thread_id: null, turn_id: null, result: null, error: "boom", waiting_since: null, waited_seconds: 0, attempt: 1, retry_of: null, started_at: null, finished_at: null, created_at: "2026-10-18T10:00:00Z" } });

  assert.equal(automationTriggerKind(webhook), "webhook");
  assert.equal(automationTriggerKind(appEv), "app_event");
  assert.equal(automationTriggerKind(reset), "limit_reset");
  assert.equal(automationNeedsAttention(failing), true);
  assert.equal(automationNeedsAttention(makeRoutine({ id: 6, failure_streak: 2 })), true);
  assert.equal(automationNormalizedStatus(failing), "error");
  assert.equal(attentionCountForRoutines([webhook, appEv, failing]), 1);
});

test("filtering, priority sorting, pause-all selection, and import payload normalization work", () => {
  const active = makeRoutine({ id: 1, name: "Daily standup", next_run_at: "2026-10-19T08:00:00Z" });
  const waiting = makeRoutine({
    id: 2,
    agent_id: 20,
    name: "Approval task",
    latest_run: { id: 12, routine_id: 2, trigger: "manual", state: "needs_input", scheduled_for: null, thread_id: 5, turn_id: 1, result: null, error: null, waiting_since: "2026-10-18T08:00:00Z", waited_seconds: 10, attempt: 1, retry_of: null, started_at: null, finished_at: null, created_at: "2026-10-18T08:00:00Z" },
  });
  const paused = makeRoutine({ id: 3, paused: true, next_run_at: null, name: "Nightly backup" });
  const done = makeRoutine({ id: 4, schedule_kind: "once", next_run_at: null, status: "done", name: "One shot" });

  assert.deepEqual(sortAutomations([paused, active, waiting], "priority").map((r) => r.id), [2, 1, 3]);
  assert.deepEqual(filterAutomations([active, waiting, paused], { agentId: 20 }).map((r) => r.id), [2]);
  assert.deepEqual(pauseAllTargets([active, waiting, paused, done]), [1, 2]);
  assert.equal(normalizeImportPayload({ automations: [{ name: "X" }, { name: "Y" }] }).length, 2);
});

test("plain-English automation sentences, human statuses, webhook calls, and quota warnings work", () => {
  const r = makeRoutine({ prompt: "Summarize my unread inbox and post urgent items", schedule_spec: { days: [1, 2, 3, 4, 5], time: "09:00" } });
  assert.match(plainWhen(r), /Every weekday at 9/);
  assert.equal(doesPhrase("Please check my calendar in the webhook payload"), "checks your calendar");
  assert.equal(sourcePhrase("Sales form leads"), "your sales form");
  assert.match(automationSentence(r, "Coder"), /^Every weekday at 9.*Coder summarizes your unread inbox/);
  assert.match(automationSubtitle(r, "Coder"), /Every weekday at 9.*· Coder/);

  const waiting = makeRoutine({ latest_run: { id: 3, routine_id: 1, trigger: "schedule", state: "needs_input", scheduled_for: null, thread_id: 9, turn_id: 1, result: null, error: null, waiting_since: "2026-10-18T09:00:00Z", waited_seconds: 5, attempt: 1, retry_of: null, started_at: "2026-10-18T09:00:00Z", finished_at: null, created_at: "2026-10-18T09:00:00Z" } });
  assert.equal(automationHumanStatus(waiting).fix, "answer");
  assert.equal(firstRunLine(makeRoutine(), Date.parse("2026-10-18T08:00:00Z"))?.startsWith("First run "), true);
  assert.match(statusLine(waiting, Date.parse("2026-10-18T10:00:00Z")), /Needs you/);
  assert.equal(runLine(waiting.latest_run, Date.parse("2026-10-18T10:00:00Z")).mark, "!");

  const calls = webhookCalls([
    { id: 1, routine_id: 1, outcome: "accepted", status_code: 202, event_name: "push", delivery_id: null, preview: '{"ok":true}', reason: null, run_id: 1, thread_id: 1, created_at: "2026-10-18T10:00:00Z" },
    { id: 2, routine_id: 1, outcome: "rejected", status_code: 401, event_name: null, delivery_id: null, preview: null, reason: null, run_id: null, thread_id: null, created_at: "2026-10-18T11:00:00Z" },
  ]);
  assert.equal(calls[0].reason, "Wrong secret");
  assert.equal(calls[0].ok, false);
  assert.equal(calls[1].reason, "Received");
  assert.equal(calls[1].ok, true);

  const engine = { engine: "claude", name: "Claude", tone: "near", primary_left_percent: 8, resets_at: "2026-10-18T15:40:00Z", due_before_reset: 2, windows: [] };
  assert.equal(isNearQuotaLimit(engine), true);
  assert.match(limitResetLabel(engine, Date.parse("2026-10-18T12:00:00Z")), /Claude: 92% used · resets/);
});

test("workspace routine quick summary and card diagnostic helpers format expected copy", () => {
  const now = Date.parse("2026-10-18T12:00:00Z");
  const idle = makeRoutine({ id: 1, name: "Morning", paused: false, next_run_at: "2026-10-18T14:00:00Z" });
  const running = makeRoutine({
    id: 2,
    name: "Inbox sweep",
    latest_run: { id: 9, routine_id: 2, trigger: "manual", state: "running", scheduled_for: null, thread_id: 1, turn_id: 1, result: null, error: null, waiting_since: null, waited_seconds: 0, attempt: 1, retry_of: null, started_at: "2026-10-18T11:58:00Z", finished_at: null, created_at: "2026-10-18T11:58:00Z" },
  });
  const waiting = makeRoutine({
    id: 3,
    name: "Deploy check",
    latest_run: { id: 10, routine_id: 3, trigger: "manual", state: "needs_input", scheduled_for: null, thread_id: 2, turn_id: 1, result: null, error: null, waiting_since: "2026-10-18T11:59:00Z", waited_seconds: 60, attempt: 1, retry_of: null, started_at: "2026-10-18T11:59:00Z", finished_at: null, created_at: "2026-10-18T11:59:00Z" },
  });

  assert.deepEqual(workspaceRoutineQuickSummary([], now), { text: "Opens schedules", tone: "muted" });
  assert.equal(workspaceRoutineQuickSummary([idle], now).tone, "muted");
  assert.match(workspaceRoutineQuickSummary([idle], now).text, /^Morning · Next/);
  assert.deepEqual(workspaceRoutineQuickSummary([idle, running], now), { text: "Inbox sweep · Running now", tone: "accent" });
  assert.deepEqual(workspaceRoutineQuickSummary([idle, waiting], now), { text: "Deploy check · Waiting for your approval", tone: "warning" });

  assert.equal(routineSkippedSummary({ skipped_runs: 0, last_skipped_at: null }, now), null);
  assert.match(routineSkippedSummary({ skipped_runs: 2, last_skipped_at: "2026-10-18T11:00:00Z" }, now), /^2 skipped runs · last skipped/);

  assert.deepEqual(routineLatestPreview(running.latest_run), null);
  assert.deepEqual(routineLatestPreview({ ...running.latest_run, error: "Quota reached\nTry later", result: "partial" }), { text: "Quota reached\nTry later", isError: true });
  assert.deepEqual(routineLatestPreview({ ...running.latest_run, result: "Summary ready", error: null }), { text: "Summary ready", isError: false });

  assert.equal(defaultRoutineComputer({ works_on: "cloud", computer: null }), "cloud");
  assert.equal(defaultRoutineComputer({ works_on: "private", computer: null }), "vm");
  assert.equal(defaultRoutineComputer({ works_on: "auto", computer: { id: 1, kind: "desktop", provider: "boat", name: "x", image: "img", network: "none", state: "running" } }), "cloud");
  assert.equal(defaultRoutineComputer({ works_on: "auto", computer: { id: 2, kind: "desktop", provider: "docker", name: "y", image: "img", network: "none", state: "running" } }), "vm");
  assert.equal(defaultRoutineComputer({ works_on: "off", computer: null }), null);
  assert.equal(routineComputerMeta("cloud"), "Runs on cloud sandbox");
  assert.equal(routineComputerMeta(null), null);
});

test('a run started by hand on a paused routine reads as running', () => {
  const routine = makeRoutine({ paused: true, latest_run: { state: 'running', thread_id: 5 } });
  assert.equal(statusLine(routine), 'Running now · schedule paused');
  assert.match(statusLine(makeRoutine({ latest_run: { state: 'running' } })), /running now/);
});

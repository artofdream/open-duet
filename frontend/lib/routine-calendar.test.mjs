import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assignEventColumns,
  clampCallDuration,
  formatDateKey,
  getMonthGridDays,
  getWeekDays,
  isDraggableCalendarEvent,
  isResizableCalendarEvent,
  localDateTimeToUtcIso,
  minutesFromMidnight,
  snapMinutes,
} from "./routine-calendar.ts";

test("month and week grids generate deterministic day ranges", () => {
  const anchor = new Date(2026, 9, 14, 12, 0, 0);
  const week = getWeekDays(anchor, 0);
  assert.equal(week.length, 7);
  assert.equal(formatDateKey(week[0]), "2026-10-11");
  assert.equal(formatDateKey(week[6]), "2026-10-17");

  const month = getMonthGridDays(2026, 9, 1);
  assert.equal(month.length, 42);
  assert.equal(month[0].getDay(), 1);
});

test("5-minute snapping, timezone conversion, and call duration clamping stay accurate", () => {
  assert.equal(snapMinutes(563), 565);
  assert.equal(snapMinutes(-10), 0);
  assert.equal(snapMinutes(1500), 1435);

  const iso = localDateTimeToUtcIso("2026-10-18", 9 * 60, "Asia/Kolkata");
  assert.equal(formatDateKey(new Date(iso), "Asia/Kolkata"), "2026-10-18");
  assert.equal(minutesFromMidnight(iso, "Asia/Kolkata"), 540);

  assert.equal(clampCallDuration(5), 15);
  assert.equal(clampCallDuration(42), 45);
  assert.equal(clampCallDuration(500), 240);
});

test("overlap lane layout packs overlapping events into non-colliding columns", () => {
  const events = [
    { id: "a", kind: "routine", routine_id: 1, title: "A", at: "2026-10-18T09:00:00Z", duration_minutes: 60, state: "scheduled", thread_id: null, schedule_kind: "weekdays" },
    { id: "b", kind: "call", call_id: 2, title: "B", at: "2026-10-18T09:30:00Z", duration_minutes: 45, state: "scheduled", thread_id: null },
    { id: "c", kind: "run", routine_id: 1, title: "C", at: "2026-10-18T10:00:00Z", duration_minutes: 30, state: "completed", thread_id: 4 },
    { id: "d", kind: "run", routine_id: 1, title: "D", at: "2026-10-18T12:00:00Z", duration_minutes: 30, state: "completed", thread_id: 5 },
  ];
  const placed = assignEventColumns(events, "UTC");
  assert.equal(placed.length, 4);
  const byId = Object.fromEntries(placed.map((p) => [p.event.id, p]));
  assert.equal(byId.a.totalColumns, 2);
  assert.equal(byId.b.totalColumns, 2);
  assert.notEqual(byId.a.column, byId.b.column);
  assert.equal(byId.c.column, byId.a.column);
  assert.equal(byId.c.totalColumns, 2);
  assert.equal(byId.d.totalColumns, 1);

  assert.equal(isDraggableCalendarEvent(events[0]), true);
  assert.equal(isDraggableCalendarEvent({ ...events[0], schedule_kind: "cron" }), false);
  assert.equal(isDraggableCalendarEvent(events[2]), false);
  assert.equal(isResizableCalendarEvent(events[1]), true);
  assert.equal(isResizableCalendarEvent(events[0]), true);
  assert.equal(isResizableCalendarEvent(events[2]), false);
});

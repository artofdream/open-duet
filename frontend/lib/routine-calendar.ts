// Pure calendar geometry, timezone formatting, snap, drag/resize bounds, and overlap layout. Pure: no React, no network.
import type { RoutineCalendarEvent } from "./api.ts";

export const HOUR_HEIGHT_PX = 60;
export const SNAP_MINUTES = 5;
export const DEFAULT_DURATION_MINUTES = 30;
export const MIN_DURATION_MINUTES = 15;
export const MAX_DURATION_MINUTES = 240;

export function pad2(n: number): string {
  return String(Math.trunc(n)).padStart(2, "0");
}

export function formatDateKey(date: Date, timeZone?: string): string {
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).formatToParts(date);
      const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
      return `${get("year")}-${get("month")}-${get("day")}`;
    } catch {
      // Fall through to local date components when timezone string is invalid.
    }
  }
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export function addDays(date: Date, delta: number): Date {
  const next = new Date(date.getTime());
  next.setDate(next.getDate() + delta);
  return next;
}

export function startOfWeek(date: Date, weekStartsOn: 0 | 1 = 0): Date {
  const copy = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 12, 0, 0, 0);
  const diff = (copy.getDay() - weekStartsOn + 7) % 7;
  copy.setDate(copy.getDate() - diff);
  return copy;
}

export function getWeekDays(anchor: Date, weekStartsOn: 0 | 1 = 0): Date[] {
  const start = startOfWeek(anchor, weekStartsOn);
  return Array.from({ length: 7 }, (_, i) => addDays(start, i));
}

export function getMonthGridDays(year: number, monthIndex: number, weekStartsOn: 0 | 1 = 0): Date[] {
  const firstOfMonth = new Date(year, monthIndex, 1, 12, 0, 0, 0);
  const start = startOfWeek(firstOfMonth, weekStartsOn);
  return Array.from({ length: 42 }, (_, i) => addDays(start, i));
}

export function minutesFromMidnight(iso: string, timeZone?: string): number {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 0;
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone,
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).formatToParts(date);
      const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
      const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
      return hour * 60 + minute;
    } catch {
      // Fall through to local time if invalid timezone.
    }
  }
  return date.getHours() * 60 + date.getMinutes();
}

export function snapMinutes(rawMinutes: number, step = SNAP_MINUTES): number {
  const snapped = Math.round(rawMinutes / step) * step;
  return Math.max(0, Math.min(24 * 60 - step, snapped));
}

export function formatMinutesAsTime(totalMinutes: number): string {
  const clamped = Math.max(0, Math.min(24 * 60 - 1, Math.trunc(totalMinutes)));
  return `${pad2(Math.floor(clamped / 60))}:${pad2(clamped % 60)}`;
}

export function formatTimeDisplay(iso: string, timeZone?: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  try {
    return new Intl.DateTimeFormat(undefined, {
      timeZone,
      hour: "numeric",
      minute: "2-digit",
    }).format(date);
  } catch {
    return date.toISOString().slice(11, 16);
  }
}

export function formatDurationLabel(minutes: number): string {
  if (minutes < 60) return `${minutes}m`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

export function localDateTimeToUtcIso(dateKey: string, minutesFromStart: number, timeZone?: string): string {
  const [y, m, d] = dateKey.split("-").map(Number);
  const clamped = Math.max(0, Math.min(24 * 60 - 1, Math.round(minutesFromStart)));
  const hh = Math.floor(clamped / 60);
  const mm = clamped % 60;

  if (!timeZone) {
    return new Date(y, m - 1, d, hh, mm, 0, 0).toISOString();
  }

  // Binary / iterative offset adjustment so wall-clock (y, m, d, hh, mm) in `timeZone` maps to exact UTC ISO.
  let guess = Date.UTC(y, m - 1, d, hh, mm, 0, 0);
  for (let i = 0; i < 3; i += 1) {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(guess));
    const val = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
    const renderedUtc = Date.UTC(val("year"), val("month") - 1, val("day"), val("hour"), val("minute"), 0, 0);
    const desiredUtc = Date.UTC(y, m - 1, d, hh, mm, 0, 0);
    const diff = desiredUtc - renderedUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return new Date(guess).toISOString();
}

export function isTimeRangeInPast(iso: string, nowMs = Date.now()): boolean {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms < nowMs - 60_000;
}

export function clampCallDuration(minutes: number): number {
  const snapped = Math.round(minutes / 15) * 15;
  return Math.max(MIN_DURATION_MINUTES, Math.min(MAX_DURATION_MINUTES, snapped));
}

export function isDraggableCalendarEvent(event: RoutineCalendarEvent): boolean {
  if (event.kind === "run") return false;
  if (event.kind === "call") return true;
  // Cron triggers carry multi-part expressions that cannot shift cleanly with a timestamp drag.
  return event.schedule_kind !== "cron" && event.schedule_kind !== "manual" && event.schedule_kind !== "limit_reset";
}

export function isResizableCalendarEvent(event: RoutineCalendarEvent): boolean {
  return event.kind === "call" || (event.kind === "routine" && Boolean(event.routine_id));
}

export type PlacedCalendarEvent = {
  event: RoutineCalendarEvent;
  startMinutes: number;
  endMinutes: number;
  column: number;
  totalColumns: number;
};

export function assignEventColumns(
  events: readonly RoutineCalendarEvent[],
  timeZone?: string,
): PlacedCalendarEvent[] {
  if (events.length === 0) return [];

  const items = events
    .map((event) => {
      const startMinutes = minutesFromMidnight(event.at, timeZone);
      const duration = Math.max(15, event.duration_minutes || DEFAULT_DURATION_MINUTES);
      const endMinutes = Math.min(24 * 60, startMinutes + duration);
      return { event, startMinutes, endMinutes };
    })
    .sort((a, b) => a.startMinutes - b.startMinutes || b.endMinutes - a.endMinutes || a.event.id.localeCompare(b.event.id));

  // Cluster overlapping events into sweep-line groups, then greedily pack into lanes within each cluster.
  const placed: PlacedCalendarEvent[] = [];
  let cluster: typeof items = [];
  let clusterEnd = -1;

  const flushCluster = () => {
    if (cluster.length === 0) return;
    const laneEnds: number[] = [];
    const laneAssignments: { item: (typeof items)[number]; lane: number }[] = [];
    for (const item of cluster) {
      let lane = laneEnds.findIndex((end) => end <= item.startMinutes);
      if (lane === -1) {
        lane = laneEnds.length;
        laneEnds.push(item.endMinutes);
      } else {
        laneEnds[lane] = item.endMinutes;
      }
      laneAssignments.push({ item, lane });
    }
    const totalColumns = Math.max(1, laneEnds.length);
    for (const { item, lane } of laneAssignments) {
      placed.push({
        event: item.event,
        startMinutes: item.startMinutes,
        endMinutes: item.endMinutes,
        column: lane,
        totalColumns,
      });
    }
    cluster = [];
    clusterEnd = -1;
  };

  for (const item of items) {
    if (cluster.length === 0 || item.startMinutes < clusterEnd) {
      cluster.push(item);
      clusterEnd = Math.max(clusterEnd, item.endMinutes);
    } else {
      flushCluster();
      cluster.push(item);
      clusterEnd = item.endMinutes;
    }
  }
  flushCluster();

  return placed;
}

export function groupEventsByDay(
  events: readonly RoutineCalendarEvent[],
  timeZone?: string,
): Map<string, RoutineCalendarEvent[]> {
  const map = new Map<string, RoutineCalendarEvent[]>();
  for (const event of events) {
    const date = new Date(event.at);
    if (Number.isNaN(date.getTime())) continue;
    const key = formatDateKey(date, timeZone);
    const list = map.get(key) ?? [];
    list.push(event);
    map.set(key, list);
  }
  return map;
}

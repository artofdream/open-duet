// Structured cron preset helpers (monthly, yearly, weekdays, custom 5-field expressions). Pure: no React, no network.

export type CronPresetKind = "monthly" | "yearly" | "weekdays" | "custom";

export const MONTH_OPTIONS = [
  { value: 1, label: "January" },
  { value: 2, label: "February" },
  { value: 3, label: "March" },
  { value: 4, label: "April" },
  { value: 5, label: "May" },
  { value: 6, label: "June" },
  { value: 7, label: "July" },
  { value: 8, label: "August" },
  { value: 9, label: "September" },
  { value: 10, label: "October" },
  { value: 11, label: "November" },
  { value: 12, label: "December" },
] as const;

export const COMMON_TIMEZONES = [
  "UTC",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "Europe/London",
  "Europe/Berlin",
  "Europe/Paris",
  "Asia/Kolkata",
  "Asia/Singapore",
  "Asia/Tokyo",
  "Australia/Sydney",
] as const;

export function parseTimeHHMM(time: string): { hour: number; minute: number } {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(time.trim());
  if (!match) return { hour: 9, minute: 0 };
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

export function formatHHMM(hour: number, minute: number): string {
  const h = Math.max(0, Math.min(23, Math.trunc(hour)));
  const m = Math.max(0, Math.min(59, Math.trunc(minute)));
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function buildMonthlyCron(dayOfMonth: number, time: string): string {
  const day = Math.max(1, Math.min(31, Math.trunc(dayOfMonth)));
  const { hour, minute } = parseTimeHHMM(time);
  return `${minute} ${hour} ${day} * *`;
}

export function buildYearlyCron(month: number, dayOfMonth: number, time: string): string {
  const m = Math.max(1, Math.min(12, Math.trunc(month)));
  const day = Math.max(1, Math.min(31, Math.trunc(dayOfMonth)));
  const { hour, minute } = parseTimeHHMM(time);
  return `${minute} ${hour} ${day} ${m} *`;
}

export function buildWeekdaysCron(days: number[], time: string): string {
  const { hour, minute } = parseTimeHHMM(time);
  const cleanDays = [...new Set(days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b);
  const dow = cleanDays.length === 0 || cleanDays.length === 7 ? "*" : cleanDays.join(",");
  return `${minute} ${hour} * * ${dow}`;
}

export type ParsedCronPreset =
  | { kind: "monthly"; dayOfMonth: number; time: string }
  | { kind: "yearly"; month: number; dayOfMonth: number; time: string }
  | { kind: "weekdays"; days: number[]; time: string }
  | { kind: "custom"; expression: string };

export function parseCronPreset(expression: string): ParsedCronPreset {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) return { kind: "custom", expression: expression.trim() };
  const [minStr, hourStr, domStr, monStr, dowStr] = parts;
  if (!/^\d+$/.test(minStr) || !/^\d+$/.test(hourStr)) {
    return { kind: "custom", expression: expression.trim() };
  }
  const minute = Number(minStr);
  const hour = Number(hourStr);
  if (minute < 0 || minute > 59 || hour < 0 || hour > 23) {
    return { kind: "custom", expression: expression.trim() };
  }
  const time = formatHHMM(hour, minute);

  if (/^\d+$/.test(domStr) && monStr === "*" && dowStr === "*") {
    const dayOfMonth = Number(domStr);
    if (dayOfMonth >= 1 && dayOfMonth <= 31) return { kind: "monthly", dayOfMonth, time };
  }
  if (/^\d+$/.test(domStr) && /^\d+$/.test(monStr) && dowStr === "*") {
    const dayOfMonth = Number(domStr);
    const month = Number(monStr);
    if (dayOfMonth >= 1 && dayOfMonth <= 31 && month >= 1 && month <= 12) {
      return { kind: "yearly", month, dayOfMonth, time };
    }
  }
  if (domStr === "*" && monStr === "*" && /^(\*|[0-6](,[0-6])*)$/.test(dowStr)) {
    const days = dowStr === "*" ? [0, 1, 2, 3, 4, 5, 6] : dowStr.split(",").map(Number);
    return { kind: "weekdays", days, time };
  }
  return { kind: "custom", expression: expression.trim() };
}

export function isValidCronSyntax(expression: string): boolean {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  return parts.every((part) => /^(\*|\d+|\d+-\d+|(\*|\d+|\d+-\d+)\/\d+|[\d,\-*/]+)$/.test(part));
}

export function describeCronPreset(expression: string): string {
  const parsed = parseCronPreset(expression);
  if (parsed.kind === "monthly") {
    return `Monthly on day ${parsed.dayOfMonth} at ${parsed.time}`;
  }
  if (parsed.kind === "yearly") {
    const monthLabel = MONTH_OPTIONS.find((m) => m.value === parsed.month)?.label ?? `Month ${parsed.month}`;
    return `Yearly on ${monthLabel} ${parsed.dayOfMonth} at ${parsed.time}`;
  }
  if (parsed.kind === "weekdays") {
    const labels = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const daysText = parsed.days.length === 7 ? "Every day" : parsed.days.map((d) => labels[d]).join(", ");
    return `${daysText} at ${parsed.time}`;
  }
  return `Cron: ${parsed.expression}`;
}

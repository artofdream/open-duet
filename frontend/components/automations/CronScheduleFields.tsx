"use client";

import { useState } from "react";
import { Button } from "@/components/ui/Button";
import { Select } from "@/components/ui/Select";
import { DAY_LABELS } from "@/lib/routines";
import {
  COMMON_TIMEZONES,
  MONTH_OPTIONS,
  buildMonthlyCron,
  buildWeekdaysCron,
  buildYearlyCron,
  describeCronPreset,
  isValidCronSyntax,
  parseCronPreset,
  type CronPresetKind,
} from "@/lib/cron-presets";

const QUICK_PRESETS = [
  { label: "Every 15 min", expression: "*/15 * * * *" },
  { label: "Weekdays 9 AM", expression: "0 9 * * 1-5" },
  { label: "1st of month", expression: "0 9 1 * *" },
] as const;

export function CronScheduleFields({
  expression,
  timezone,
  onChangeExpression,
  onChangeTimezone,
}: {
  expression: string;
  timezone: string;
  onChangeExpression: (next: string) => void;
  onChangeTimezone?: (next: string) => void;
}) {
  const parsed = parseCronPreset(expression);
  const [selectedKind, setSelectedKind] = useState<CronPresetKind>(parsed.kind);

  const effectiveKind = selectedKind;
  const monthlyDay = parsed.kind === "monthly" ? parsed.dayOfMonth : 1;
  const yearlyMonth = parsed.kind === "yearly" ? parsed.month : 1;
  const yearlyDay = parsed.kind === "yearly" ? parsed.dayOfMonth : 1;
  const weekDays = parsed.kind === "weekdays" ? parsed.days : [1, 2, 3, 4, 5];
  const presetTime = parsed.kind === "custom" ? "09:00" : parsed.time;

  const valid = isValidCronSyntax(expression);
  const tzList = COMMON_TIMEZONES.includes(timezone as (typeof COMMON_TIMEZONES)[number])
    ? COMMON_TIMEZONES
    : [timezone, ...COMMON_TIMEZONES];

  const switchMode = (nextKind: CronPresetKind) => {
    setSelectedKind(nextKind);
    if (nextKind === "monthly") onChangeExpression(buildMonthlyCron(monthlyDay, presetTime));
    else if (nextKind === "yearly") onChangeExpression(buildYearlyCron(yearlyMonth, yearlyDay, presetTime));
    else if (nextKind === "weekdays") onChangeExpression(buildWeekdaysCron(weekDays, presetTime));
  };

  return (
    <div className="space-y-3 rounded-field border border-line bg-inset/40 p-3">
      <div className="flex flex-wrap items-center gap-1.5">
        {(
          [
            ["monthly", "Monthly"],
            ["yearly", "Yearly"],
            ["weekdays", "Days of week"],
            ["custom", "Custom cron"],
          ] as const
        ).map(([mode, label]) => (
          <Button
            key={mode}
            size="sm"
            variant={effectiveKind === mode ? "primary" : "secondary"}
            onClick={() => switchMode(mode)}
          >
            {label}
          </Button>
        ))}
      </div>

      {effectiveKind === "monthly" && (
        <div className="grid grid-cols-2 gap-2">
          <label className="block space-y-1 text-xs">
            <span className="text-muted">Day of month</span>
            <Select
              value={String(monthlyDay)}
              onChange={(e) => onChangeExpression(buildMonthlyCron(Number(e.target.value), presetTime))}
              aria-label="Day of month"
            >
              {Array.from({ length: 31 }, (_, i) => i + 1).map((day) => (
                <option key={day} value={String(day)}>
                  Day {day}
                </option>
              ))}
            </Select>
          </label>
          <label className="block space-y-1 text-xs">
            <span className="text-muted">Time</span>
            <input
              type="time"
              value={presetTime}
              onChange={(e) => onChangeExpression(buildMonthlyCron(monthlyDay, e.target.value || "09:00"))}
              className="w-full rounded-field border border-line bg-raised px-2.5 py-1.5 text-sm text-ink"
            />
          </label>
        </div>
      )}

      {effectiveKind === "yearly" && (
        <div className="grid grid-cols-3 gap-2">
          <label className="block space-y-1 text-xs">
            <span className="text-muted">Month</span>
            <Select
              value={String(yearlyMonth)}
              onChange={(e) => onChangeExpression(buildYearlyCron(Number(e.target.value), yearlyDay, presetTime))}
              aria-label="Month"
            >
              {MONTH_OPTIONS.map((m) => (
                <option key={m.value} value={String(m.value)}>
                  {m.label}
                </option>
              ))}
            </Select>
          </label>
          <label className="block space-y-1 text-xs">
            <span className="text-muted">Day</span>
            <Select
              value={String(yearlyDay)}
              onChange={(e) => onChangeExpression(buildYearlyCron(yearlyMonth, Number(e.target.value), presetTime))}
              aria-label="Day"
            >
              {Array.from({ length: 31 }, (_, i) => i + 1).map((day) => (
                <option key={day} value={String(day)}>
                  {day}
                </option>
              ))}
            </Select>
          </label>
          <label className="block space-y-1 text-xs">
            <span className="text-muted">Time</span>
            <input
              type="time"
              value={presetTime}
              onChange={(e) => onChangeExpression(buildYearlyCron(yearlyMonth, yearlyDay, e.target.value || "09:00"))}
              className="w-full rounded-field border border-line bg-raised px-2.5 py-1.5 text-sm text-ink"
            />
          </label>
        </div>
      )}

      {effectiveKind === "weekdays" && (
        <div className="space-y-2">
          <div className="flex flex-wrap gap-1.5">
            {DAY_LABELS.map((label, idx) => {
              const active = weekDays.includes(idx);
              return (
                <button
                  key={label}
                  type="button"
                  onClick={() => {
                    const next = active ? weekDays.filter((d) => d !== idx) : [...weekDays, idx];
                    onChangeExpression(buildWeekdaysCron(next.length ? next : [idx], presetTime));
                  }}
                  className={`cursor-pointer rounded-field border px-2.5 py-1 text-xs font-medium ${
                    active ? "border-accent bg-accent/15 text-accent" : "border-line bg-raised text-muted hover:text-ink"
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>
          <label className="block space-y-1 text-xs">
            <span className="text-muted">Time</span>
            <input
              type="time"
              value={presetTime}
              onChange={(e) => onChangeExpression(buildWeekdaysCron(weekDays, e.target.value || "09:00"))}
              className="w-40 rounded-field border border-line bg-raised px-2.5 py-1.5 text-sm text-ink"
            />
          </label>
        </div>
      )}

      {effectiveKind === "custom" && (
        <div className="space-y-2">
          <div className="flex flex-wrap gap-1.5">
            {QUICK_PRESETS.map((preset) => (
              <button
                key={preset.expression}
                type="button"
                onClick={() => onChangeExpression(preset.expression)}
                className="cursor-pointer rounded-full border border-line bg-raised px-2.5 py-0.5 text-[11px] text-muted hover:border-accent hover:text-ink"
              >
                {preset.label}
              </button>
            ))}
          </div>
          <label className="block space-y-1 text-xs">
            <span className="text-muted">Cron expression (min hour day month weekday)</span>
            <input
              type="text"
              value={expression}
              onChange={(e) => onChangeExpression(e.target.value)}
              placeholder="0 9 1 * *"
              className="w-full rounded-field border border-line bg-raised px-2.5 py-1.5 font-mono text-sm text-ink"
            />
          </label>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className={valid ? "text-muted" : "text-danger"}>
          {valid ? describeCronPreset(expression) : "Enter a valid 5-field cron expression."}
        </span>
        {onChangeTimezone && (
          <Select
            value={timezone}
            onChange={(e) => onChangeTimezone(e.target.value)}
            aria-label="Schedule timezone"
            containerClassName="w-48"
          >
            {tzList.map((tz) => (
              <option key={tz} value={tz}>
                {tz}
              </option>
            ))}
          </Select>
        )}
      </div>
    </div>
  );
}

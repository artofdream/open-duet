import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildMonthlyCron,
  buildWeekdaysCron,
  buildYearlyCron,
  describeCronPreset,
  isValidCronSyntax,
  parseCronPreset,
} from "./cron-presets.ts";

test("monthly and yearly cron preset builders round-trip through parser", () => {
  const monthly = buildMonthlyCron(15, "08:45");
  assert.equal(monthly, "45 8 15 * *");
  assert.deepEqual(parseCronPreset(monthly), { kind: "monthly", dayOfMonth: 15, time: "08:45" });
  assert.match(describeCronPreset(monthly), /Monthly on day 15 at 08:45/);

  const yearly = buildYearlyCron(11, 5, "14:05");
  assert.equal(yearly, "5 14 5 11 *");
  assert.deepEqual(parseCronPreset(yearly), { kind: "yearly", month: 11, dayOfMonth: 5, time: "14:05" });
  assert.match(describeCronPreset(yearly), /Yearly on November 5 at 14:05/);
});

test("weekdays preset and custom cron expressions parse and validate cleanly", () => {
  const wk = buildWeekdaysCron([5, 1, 3], "09:30");
  assert.equal(wk, "30 9 * * 1,3,5");
  assert.deepEqual(parseCronPreset(wk), { kind: "weekdays", days: [1, 3, 5], time: "09:30" });

  assert.deepEqual(parseCronPreset("*/10 * * * *"), { kind: "custom", expression: "*/10 * * * *" });
  assert.equal(isValidCronSyntax("*/15 9-17 * * 1-5"), true);
  assert.equal(isValidCronSyntax("bad cron"), false);
});

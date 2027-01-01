import assert from "node:assert/strict";
import { test } from "node:test";
import { RECORDED_RUNS_ENABLED_KEY, readRecordedRunsEnabled, saveRecordedRunsEnabled } from "./recorded-runs-preferences.ts";

const memory = (start = {}) => {
  const data = { ...start };
  return { getItem: (key) => (key in data ? data[key] : null), setItem: (key, value) => void (data[key] = String(value)), data };
};

test("recorded runs are off until someone switches them on", () => {
  assert.equal(readRecordedRunsEnabled(memory()), false);
  assert.equal(readRecordedRunsEnabled(memory({ [RECORDED_RUNS_ENABLED_KEY]: "0" })), false);
  assert.equal(readRecordedRunsEnabled(memory({ [RECORDED_RUNS_ENABLED_KEY]: "yes" })), false);
});

test("the switch is saved and read back", () => {
  const storage = memory();
  saveRecordedRunsEnabled(true, storage);
  assert.equal(storage.data[RECORDED_RUNS_ENABLED_KEY], "1");
  assert.equal(readRecordedRunsEnabled(storage), true);
  saveRecordedRunsEnabled(false, storage);
  assert.equal(readRecordedRunsEnabled(storage), false);
});

test("storage that throws, or none, leaves it off", () => {
  const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } };
  assert.equal(readRecordedRunsEnabled(broken), false);
  assert.doesNotThrow(() => saveRecordedRunsEnabled(true, broken));
  assert.equal(readRecordedRunsEnabled(null), false);
});

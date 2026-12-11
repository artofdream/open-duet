import assert from "node:assert/strict";
import { test } from "node:test";
import {
  archivedThreadIds,
  clickThreadSelection,
  closedThreadIds,
  olderThanThreadIds,
  selectAllThreadIds,
} from "./bulk-select.ts";

const rows = [
  { id: 1, updated_at: "2026-01-01T00:00:00Z", archived_at: null, pinned: true },
  { id: 2, updated_at: "2026-12-01T00:00:00Z", archived_at: null, running: true },
  { id: 3, updated_at: "2026-11-30T00:00:00Z", archived_at: "2026-12-01T00:00:00Z" },
  { id: 4, updated_at: "2026-12-01T00:00:00Z", archived_at: null, closed_at: "2026-12-01T01:00:00Z" },
];

test("bulk selection skips running rows and supports shift-click range", () => {
  assert.deepEqual([...selectAllThreadIds(rows)], [1, 3, 4]);
  let picked = clickThreadSelection(new Set(), rows, null, 1, false);
  assert.deepEqual([...picked], [1]);
  picked = clickThreadSelection(picked, rows, 1, 4, true);
  assert.deepEqual([...picked], [1, 3, 4]);
});

test("age, archived and closed filters respect pin and running guards", () => {
  const now = Date.parse("2026-12-01T12:00:00Z");
  assert.deepEqual(olderThanThreadIds(rows, 30, now), [1]);
  assert.deepEqual(archivedThreadIds(rows), [3]);
  assert.deepEqual(closedThreadIds(rows), [4]);
});

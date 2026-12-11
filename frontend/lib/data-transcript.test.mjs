import assert from "node:assert/strict";
import test from "node:test";
import { applyEvent, emptyTranscript } from "./transcript.ts";

test("applyEvent turns data.shown into inline DataResultItem and updates same turn revisions", () => {
  let state = emptyTranscript();
  state = applyEvent(state, {
    seq: 1,
    turn_id: 10,
    type: "data.shown",
    ts: "2026-12-02T12:00:00Z",
    data: {
      card_id: "c_1",
      agent_id: 7,
      title: "Revenue by region",
      kind: "chart",
      sql: "SELECT region, sum(revenue) FROM sales GROUP BY 1",
    },
  });

  assert.equal(state.items.length, 1);
  const first = state.items[0];
  assert.equal(first.kind, "data_result");
  assert.equal(first.cardId, "c_1");
  assert.equal(first.agentId, 7);
  assert.equal(first.resultKind, "chart");
  assert.equal(first.title, "Revenue by region");

  // Updating the same card in the same turn replaces in place without duplicating
  state = applyEvent(state, {
    seq: 2,
    turn_id: 10,
    type: "data.shown",
    ts: "2026-12-02T12:00:05Z",
    data: {
      card_id: "c_1",
      agent_id: 7,
      title: "Revenue by region (updated)",
      kind: "table",
      sql: "SELECT region, sum(revenue) FROM sales GROUP BY 1 ORDER BY 2 DESC",
    },
  });

  assert.equal(state.items.length, 1);
  const updated = state.items[0];
  assert.equal(updated.kind, "data_result");
  assert.equal(updated.resultKind, "table");
  assert.equal(updated.title, "Revenue by region (updated)");
  assert.equal(updated.revision, 2);
});

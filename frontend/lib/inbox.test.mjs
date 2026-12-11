import assert from "node:assert/strict";
import { test } from "node:test";
import {
  filterInboxThreads,
  groupRows,
  matchesInboxSearch,
  nextAfter,
  reasonLabel,
  threadOwnersFromList,
  threadStatusOf,
} from "./inbox.ts";

const makeRow = (overrides = {}) => ({
  id: "row-1",
  kind: "ask",
  tab: "needs-you",
  group: "for_you",
  reason: "approval",
  from_name: "Builder",
  headline: "Run git status",
  text: "git status",
  at: "2026-12-02T10:00:00Z",
  unread: true,
  replies: false,
  origin: { thread_id: 1, thread_title: "Deploy PR" },
  ...overrides,
});

test("groupRows separates For you, Activity, and Done accurately", () => {
  const rows = [
    makeRow({ id: "a", group: "for_you", tab: "needs-you" }),
    makeRow({ id: "b", group: "activity", tab: "info", reason: "finished" }),
    makeRow({ id: "c", group: "for_you", tab: "done", outcome: "Allowed" }),
  ];
  const grouped = groupRows(rows);
  assert.deepEqual(grouped.forYou.map((r) => r.id), ["a"]);
  assert.deepEqual(grouped.activity.map((r) => r.id), ["b"]);
  assert.deepEqual(grouped.done.map((r) => r.id), ["c"]);
});

test("matchesInboxSearch matches across sender, title, headline, body, and options", () => {
  const row = makeRow({
    from_name: "Researcher",
    headline: "Pick cloud vendor",
    question: { source: "work_item", prompt: "Vendor?", options: ["AWS", "GCP"], allow_custom: true, multi_select: false },
  });
  assert.equal(matchesInboxSearch(row, "researcher gcp"), true);
  assert.equal(matchesInboxSearch(row, "azure"), false);
});

test("nextAfter returns adjacent item id cleanly when one is settled", () => {
  assert.equal(nextAfter(["a", "b", "c"], "a"), "b");
  assert.equal(nextAfter(["a", "b", "c"], "c"), "b");
  assert.equal(nextAfter(["a"], "a"), null);
});

test("thread filter helpers compute owners and filter by working/waiting/finished", () => {
  const threads = [
    { id: 1, title: "T1", agent_id: 10, agent_name: "Alpha", kind: "chat", pinned: false, session_state: "active", is_working: true, is_waiting: false, pending_approvals_count: 0, waiting_for_teammates: false, open_asks_count: 0, has_unread: false, updated_at: "2026-12-02T10:00:00Z" },
    { id: 2, title: "T2", agent_id: 20, agent_name: "Beta", kind: "chat", pinned: false, session_state: "active", is_working: false, is_waiting: true, pending_approvals_count: 1, waiting_for_teammates: false, open_asks_count: 1, has_unread: true, updated_at: "2026-12-02T10:00:00Z" },
    { id: 3, title: "T3", agent_id: 10, agent_name: "Alpha", kind: "chat", pinned: false, session_state: "active", is_working: false, is_waiting: false, pending_approvals_count: 0, waiting_for_teammates: false, open_asks_count: 0, has_unread: false, updated_at: "2026-12-02T09:00:00Z" },
  ];
  assert.equal(threadStatusOf(threads[0]), "working");
  assert.equal(threadStatusOf(threads[1]), "waiting");
  assert.equal(threadStatusOf(threads[2]), "finished");
  assert.deepEqual(threadOwnersFromList(threads), [
    { key: "agent:10", name: "Alpha" },
    { key: "agent:20", name: "Beta" },
  ]);
  assert.deepEqual(
    filterInboxThreads(threads, { ownerKey: "agent:10", status: "finished" }).map((t) => t.id),
    [3],
  );
  assert.equal(reasonLabel("approval"), "Approval");
});

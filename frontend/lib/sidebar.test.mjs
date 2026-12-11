import assert from "node:assert/strict";
import { test } from "node:test";
import {
  agentTarget,
  isSnoozedThread,
  orderSections,
  partitionAgentThreads,
  partitionAgents,
  recentConversations,
  recentVisible,
  rowStatus,
  showsUnreadDot,
  sidebarAgents,
} from "./sidebar.ts";

const thread = (id, agent_id, updated_at, archived_at = null) => ({ id, agent_id, updated_at, archived_at });

test("an agent leads to its newest conversation that is not archived", () => {
  const threads = [
    thread(1, 7, "2026-10-01T10:00:00Z"),
    thread(2, 7, "2026-10-03T10:00:00Z"),
    thread(3, 7, "2026-10-09T10:00:00Z", "2026-10-10T00:00:00Z"),
    thread(4, 8, "2026-10-20T10:00:00Z"),
  ];
  assert.deepEqual(agentTarget(threads, 7), { kind: "thread", id: 2 });
  assert.deepEqual(agentTarget(threads, 8), { kind: "thread", id: 4 });
});

test("an agent with no conversation, or only archived ones, starts a new chat", () => {
  assert.deepEqual(agentTarget([], 7), { kind: "new" });
  assert.deepEqual(agentTarget(null, 7), { kind: "new" });
  assert.deepEqual(agentTarget([thread(1, 7, "2026-10-01T10:00:00Z", "2026-10-02T00:00:00Z")], 7), { kind: "new" });
  assert.deepEqual(agentTarget([thread(1, null, "2026-10-01T10:00:00Z")], 7), { kind: "new" });
});

test("the list skips archived agents, puts pinned first, then sorts by name", () => {
  const agents = [
    { id: 1, name: "zed", archived_at: null },
    { id: 2, name: "Atlas", archived_at: null },
    { id: 3, name: "old", archived_at: "2026-10-01T00:00:00Z" },
    { id: 4, name: "mira", pinned: true, archived_at: null },
    { id: 5, name: "Bea", archived_at: null },
  ];
  assert.deepEqual(sidebarAgents(agents).map((a) => a.id), [4, 2, 5, 1]);
  assert.deepEqual(sidebarAgents(null), []);
});

test("sorting does not change the array it was given", () => {
  const agents = [{ id: 1, name: "b", archived_at: null }, { id: 2, name: "a", archived_at: null }];
  sidebarAgents(agents);
  assert.deepEqual(agents.map((a) => a.id), [1, 2]);
});

test("status precedence: waiting, then working, then needs a new session", () => {
  assert.equal(rowStatus({ waiting: true, working: true, brokenSession: true }), "waiting");
  assert.equal(rowStatus({ working: true, brokenSession: true }), "working");
  assert.equal(rowStatus({ brokenSession: true }), "reset");
  assert.equal(rowStatus({}), null);
});

test("unread is the quietest status and gets a second dot beside a louder one", () => {
  assert.equal(rowStatus({ unread: true }), "unread");
  assert.equal(rowStatus({ unread: true, working: true }), "working");
  assert.equal(showsUnreadDot("working", true), true);
  assert.equal(showsUnreadDot("unread", true), false);
  assert.equal(showsUnreadDot(null, true), false);
  assert.equal(showsUnreadDot("working", false), false);
});

test("the short list keeps anything needing attention beyond the limit", () => {
  const threads = [1, 2, 3, 4, 5, 6].map((id) => ({ id }));
  assert.deepEqual(recentVisible(threads, 2, () => false, false).map((x) => x.id), [1, 2]);
  assert.deepEqual(recentVisible(threads, 2, (x) => x.id === 5, false).map((x) => x.id), [1, 2, 5]);
  assert.equal(recentVisible(threads, 2, () => false, true).length, 6);
  assert.equal(recentVisible(threads, 10, () => false, false).length, 6);
});

test("agentTarget prefers explicit main thread when active", () => {
  const threads = [
    thread(1, 7, "2026-10-01T10:00:00Z"),
    thread(2, 7, "2026-10-05T10:00:00Z"),
  ];
  assert.deepEqual(agentTarget(threads, 7, 1), { kind: "thread", id: 1 });
  assert.deepEqual(agentTarget(threads, 7, 999), { kind: "thread", id: 2 });
});

test("partitionAgents groups pinned, sectioned and unsectioned agents and respects custom section order", () => {
  const agents = [
    { id: 1, name: "Writer", pinned: true, section: null, archived_at: null },
    { id: 2, name: "DevOps", pinned: false, section: "Engineering", archived_at: null },
    { id: 3, name: "General", pinned: false, section: null, archived_at: null },
    { id: 4, name: "Researcher", pinned: true, section: "Work", archived_at: null },
  ];
  const parts = partitionAgents(agents, false);
  assert.deepEqual(parts.pinnedAgents.map((a) => a.id), [1]);
  assert.deepEqual(parts.unsectionedAgents.map((a) => a.id), [3]);
  assert.deepEqual(orderSections(parts.sections, ["Work"]), ["Work", "Engineering"]);
});

test("recentConversations filters agent, closed, snoozed, archived and job threads", () => {
  const now = Date.parse("2026-12-01T12:00:00Z");
  const list = [
    { id: 1, agent_id: null, title: "Open", archived_at: null, updated_at: "2026-12-01T10:00:00Z" },
    { id: 2, agent_id: null, title: "Closed", archived_at: null, closed_at: "2026-12-01T11:00:00Z", updated_at: "2026-12-01T11:30:00Z" },
    { id: 3, agent_id: null, title: "Snoozed", archived_at: null, snoozed_until: "2026-12-02T09:00:00Z", updated_at: "2026-12-01T11:45:00Z" },
    { id: 4, agent_id: null, title: "Job", kind: "job", archived_at: null, updated_at: "2026-12-01T11:50:00Z" },
    { id: 5, agent_id: 1, title: "Agent chat", archived_at: null, updated_at: "2026-12-01T11:55:00Z" },
  ];
  assert.equal(isSnoozedThread(list[2], now), true);
  assert.deepEqual(recentConversations(list, 6, now).map((t) => t.id), [1]);
});

test("partitionAgentThreads places main, folders, ungrouped, helpers and handles search", () => {
  const folders = [{ id: "bugs", name: "Bugs", emoji: "🐞" }];
  const list = [
    { id: 1, agent_id: 1, title: "Main hub", archived_at: null, updated_at: "2026-12-01T08:00:00Z" },
    { id: 2, agent_id: 1, title: "Fix login", folder_id: "bugs", archived_at: null, updated_at: "2026-12-01T09:00:00Z" },
    { id: 3, agent_id: 1, title: "Random", archived_at: null, updated_at: "2026-12-01T10:00:00Z" },
    { id: 4, agent_id: 1, title: "Nightly", kind: "job", archived_at: null, updated_at: "2026-12-01T11:00:00Z" },
  ];
  const res = partitionAgentThreads(list, folders, { mainThreadId: 1 });
  assert.equal(res.mainThread?.id, 1);
  assert.deepEqual(res.folderThreads.get("bugs")?.map((t) => t.id), [2]);
  assert.deepEqual(res.ungroupedThreads.map((t) => t.id), [3]);
  assert.deepEqual(res.helperThreads.map((t) => t.id), [4]);

  const liveRes = partitionAgentThreads(
    [
      ...list.slice(0, 3),
      { id: 4, agent_id: 1, title: "Nightly", kind: "job", archived_at: null, updated_at: "2026-12-01T11:00:00Z", is_waiting: true },
    ],
    folders,
    { mainThreadId: 1 },
  );
  assert.equal(liveRes.helperThreads.length, 0);
  assert.equal(liveRes.visibleOwnThreads.some((t) => t.id === 4), true);
});

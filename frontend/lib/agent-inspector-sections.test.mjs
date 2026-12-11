import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AGENT_INSPECTOR_SECTIONS,
  agentInspectorSectionMatches,
} from "./agent-inspector-sections.ts";

test("defines all 13 ordered inspector accordion sections", () => {
  assert.deepEqual(
    AGENT_INSPECTOR_SECTIONS.map((s) => s.id),
    [
      "overview",
      "identity",
      "soul",
      "skills",
      "memory",
      "library",
      "routines",
      "access",
      "model",
      "permissions",
      "voice",
      "history",
      "usage",
    ],
  );
});

test("matches empty query for all sections and narrows by label, keywords, or extra app names", () => {
  const access = AGENT_INSPECTOR_SECTIONS.find((s) => s.id === "access");
  const soul = AGENT_INSPECTOR_SECTIONS.find((s) => s.id === "soul");
  assert.ok(access && soul);
  assert.equal(agentInspectorSectionMatches(access, ""), true);
  assert.equal(agentInspectorSectionMatches(soul, "instructions tone"), true);
  assert.equal(agentInspectorSectionMatches(soul, "billing"), false);
  assert.equal(agentInspectorSectionMatches(access, "linear", "Linear GitHub"), true);
});

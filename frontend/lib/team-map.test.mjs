import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildTeamMapEdges,
  buildTeamMapSections,
  teamMapAgentCount,
  teamMapStatus,
} from "./team-map.ts";
import {
  CARD_WIDTH,
  fitTeamTiles,
  layoutTeamTiles,
  parseStoredOrder,
  parseStoredPositions,
  reorderAgents,
  zoomAt,
} from "./team-canvas.ts";
import { agentCardBoxes, handoffLines } from "./team-canvas-handoffs.ts";
import { polylinePath, teamComputerGeometry } from "./team-canvas-computers.ts";
import { departmentLinkLines } from "./team-canvas-dept-links.ts";
import { parseMapMentions } from "./map-composer.ts";

test("buildTeamMapSections groups departments and separates leads", () => {
  const agents = [
    { id: 1, name: "Lead", section: "Engineering", is_department_lead: false },
    { id: 2, name: "Worker", section: "Engineering", is_department_lead: false },
    { id: 3, name: "Helper", section: null, is_department_lead: false },
    { id: 4, name: "Archived", section: "Ops", archived_at: "2026-12-01T00:00:00Z" },
  ];
  const sections = buildTeamMapSections(agents, ["Engineering", "Research"], 1);
  assert.deepEqual(sections.map((s) => s.key), ["", "Engineering", "Research"]);
  assert.equal(sections[1].leads.map((a) => a.id).join(","), "1");
  assert.equal(sections[1].members.map((a) => a.id).join(","), "2");
  assert.equal(teamMapStatus({ working: true }).tone, "success");
  assert.equal(teamMapAgentCount(1), "1 agent");
});

test("buildTeamMapEdges deduplicates pairs with running > queued > connected priority", () => {
  const agents = [
    { id: 1, name: "A" },
    { id: 2, name: "B" },
  ];
  const edges = buildTeamMapEdges(agents, {
    collaborations: [{ room_id: 10, room_name: "Sync", agent_ids: [1, 2], last_at: 100 }],
    queued: [{ job_id: 5, source_agent_id: 2, target_agent_id: 1, mode: "work", status: "queued", thread_id: null, created_at: null }],
    running: [{ job_id: 6, source_agent_id: 1, target_agent_id: 2, mode: "work", status: "running", thread_id: 99, created_at: null }],
  });
  assert.equal(edges.length, 1);
  assert.equal(edges[0].state, "running");
  assert.equal(edges[0].jobId, 6);
});

test("team canvas layout, zoom, reorder and storage parsers work cleanly", () => {
  const sections = buildTeamMapSections(
    [
      { id: 1, name: "A", section: "Eng" },
      { id: 2, name: "B", section: "Eng" },
      { id: 3, name: "C", section: "Ops" },
    ],
    ["Eng", "Ops"],
    1,
  );
  const tiles = layoutTeamTiles(sections, { Eng: { x: 10, y: 20 } });
  assert.equal(tiles[0].x, 10);
  assert.equal(tiles[0].y, 20);
  assert.ok(tiles[0].width >= CARD_WIDTH * 2);

  const fit = fitTeamTiles(tiles, { width: 1200, height: 800 });
  assert.ok(fit.scale > 0 && fit.scale <= 1.05);

  const zoomed = zoomAt(fit, 1.2, { x: 600, y: 400 });
  assert.equal(zoomed.scale, 1.2);

  const reordered = reorderAgents(
    [{ id: 10, name: "X" }, { id: 20, name: "Y" }],
    [],
    20,
    0,
  );
  assert.deepEqual(reordered, [20, 10]);

  assert.deepEqual(parseStoredPositions('{"Eng":{"x":12,"y":34}}'), { Eng: { x: 12, y: 34 } });
  assert.deepEqual(parseStoredOrder('{"Eng":[2,1]}'), { Eng: [2, 1] });
});

test("handoffLines and departmentLinkLines generate valid SVG paths", () => {
  const sections = buildTeamMapSections(
    [
      { id: 1, name: "Lead", section: "Eng" },
      { id: 2, name: "Spec", section: "Ops" },
    ],
    ["Eng", "Ops"],
    1,
  );
  const tiles = layoutTeamTiles(sections);
  const boxes = agentCardBoxes(sections, tiles);
  const lines = handoffLines(
    [{ sourceAgentId: 1, targetAgentId: 2, state: "running" }],
    boxes,
  );
  assert.equal(lines.length, 1);
  assert.ok(lines[0].path.startsWith("M "));
  assert.ok(lines[0].arrow?.startsWith("M "));

  const deptLinks = departmentLinkLines(sections, tiles, {
    enabled: true,
    mode: "chiefs",
    links: [["Eng", "Ops"]],
  });
  assert.equal(deptLinks.length, 1);
  assert.equal(deptLinks[0].mode, "chiefs");
});

test("parseMapMentions routes @everyone, @department, and @agent cleanly", () => {
  const agents = [
    { id: 1, name: "Commander", section: "Eng" },
    { id: 2, name: "Writer", section: "Content", is_department_lead: true },
  ];
  const teams = [
    { key: "", name: "General", count: 1 },
    { key: "Eng", name: "Eng", count: 1 },
    { key: "Content", name: "Content", count: 1 },
  ];

  const all = parseMapMentions("@everyone check build", agents, teams, 1);
  assert.equal(all?.kind, "everyone");
  assert.deepEqual(all?.targetAgentIds, [1]);

  const dept = parseMapMentions("@Content draft launch post", agents, teams, 1);
  assert.equal(dept?.kind, "department");
  assert.deepEqual(dept?.targetAgentIds, [2]);

  const general = parseMapMentions("@General hello team", [...agents, { id: 3, name: "Helper", section: null }], teams, 1);
  assert.equal(general?.kind, "department");
  assert.equal(general?.section, "");
  assert.deepEqual(general?.targetAgentIds, [3]);

  const direct = parseMapMentions("@Writer review copy", agents, teams, 1);
  assert.equal(direct?.kind, "agent");
  assert.deepEqual(direct?.targetAgentIds, [2]);
});

test("teamComputerGeometry computes tree spine, agent cards, and monitors cleanly", () => {
  const sections = buildTeamMapSections(
    [
      { id: 1, name: "Lead", section: "Eng" },
      { id: 2, name: "Worker", section: "Eng" },
    ],
    ["Eng"],
    1,
  );
  const geom = teamComputerGeometry(sections[0]);
  assert.ok(geom);
  assert.equal(geom.cards.length, 2);
  assert.equal(geom.monitors.length, 1);
  assert.equal(geom.monitors[0].shared, true);
  assert.equal(geom.links.length, 2);
  assert.ok(geom.tree.length >= 2);
  assert.ok(polylinePath(geom.links[0].points).startsWith("M "));

  const sandboxedGeom = teamComputerGeometry(sections[0], [], new Set([1, 2]));
  assert.equal(sandboxedGeom?.monitors.length, 2);
  assert.equal(sandboxedGeom?.monitors[0].shared, false);
});

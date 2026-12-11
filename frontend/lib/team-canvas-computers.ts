// Single-column hierarchy + computer monitor geometry when "Show computers" is active.

import {
  CARD_GAP,
  CARD_HEIGHT,
  CARD_WIDTH,
  HEADER_HEIGHT,
  TEAM_PADDING,
  orderAgents,
  type Point,
} from "./team-canvas.ts";
import type { TeamMapSection } from "./team-map.ts";

export const MONITOR_WIDTH = 212;
export const MONITOR_HEIGHT = 122;
export const MONITOR_GAP = 44;
export const TREE_INDENT = 26;

export type ComputerMonitorLayout = {
  id: string;
  agentIds: number[];
  shared: boolean;
  x: number;
  y: number;
};

export type TeamComputerGeometry = {
  width: number;
  height: number;
  cards: Array<Point & { agentId: number }>;
  monitors: ComputerMonitorLayout[];
  links: Array<{ agentId: number; monitorId: string; points: Point[] }>;
  tree: Point[][];
};

export function teamComputerGeometry(
  section: TeamMapSection,
  savedOrder: readonly number[] = [],
  sandboxedAgentIds: ReadonlySet<number> = new Set(),
): TeamComputerGeometry | null {
  const leads = orderAgents(section.leads, savedOrder);
  const members = orderAgents(section.members, savedOrder);
  const ordered = [...leads, ...members];
  if (ordered.length === 0) return null;

  const hasTree = leads.length > 0 && members.length > 0;
  const rowH = Math.max(CARD_HEIGHT, MONITOR_HEIGHT);
  const cardX = (idx: number) => TEAM_PADDING + (hasTree && idx >= leads.length ? TREE_INDENT : 0);
  const rowTop = (idx: number) => HEADER_HEIGHT + TEAM_PADDING + idx * (rowH + CARD_GAP);
  const rowCenter = (idx: number) => rowTop(idx) + rowH / 2;
  const monitorX = TEAM_PADDING + (hasTree ? TREE_INDENT : 0) + CARD_WIDTH + MONITOR_GAP;

  const cards = ordered.map((agent, idx) => ({
    agentId: agent.id,
    x: cardX(idx),
    y: rowTop(idx) + (rowH - CARD_HEIGHT) / 2,
  }));

  const monitors: ComputerMonitorLayout[] = [];
  const links: Array<{ agentId: number; monitorId: string; points: Point[] }> = [];
  const localIndices: number[] = [];

  ordered.forEach((agent, idx) => {
    if (sandboxedAgentIds.has(agent.id)) {
      const monitorId = `sandbox:${agent.id}`;
      monitors.push({
        id: monitorId,
        agentIds: [agent.id],
        shared: false,
        x: monitorX,
        y: rowTop(idx) + (rowH - MONITOR_HEIGHT) / 2,
      });
      links.push({
        agentId: agent.id,
        monitorId,
        points: [
          { x: cards[idx]!.x + CARD_WIDTH, y: rowCenter(idx) },
          { x: monitorX, y: rowCenter(idx) },
        ],
      });
    } else {
      localIndices.push(idx);
    }
  });

  if (localIndices.length > 0) {
    const monitorId = `host:${section.key || "general"}`;
    const firstCenter = rowCenter(localIndices[0]!);
    const lastCenter = rowCenter(localIndices[localIndices.length - 1]!);
    const midY = (firstCenter + lastCenter) / 2;
    const hostY = midY - MONITOR_HEIGHT / 2;
    const busX = monitorX - MONITOR_GAP / 2;
    const portY = hostY + MONITOR_HEIGHT / 2;

    monitors.push({
      id: monitorId,
      agentIds: localIndices.map((idx) => ordered[idx]!.id),
      shared: true,
      x: monitorX,
      y: hostY,
    });

    for (const idx of localIndices) {
      const start = { x: cards[idx]!.x + CARD_WIDTH, y: rowCenter(idx) };
      const points =
        localIndices.length === 1
          ? [start, { x: monitorX, y: portY }]
          : [start, { x: busX, y: start.y }, { x: busX, y: portY }, { x: monitorX, y: portY }];
      links.push({
        agentId: ordered[idx]!.id,
        monitorId,
        points,
      });
    }
  }

  const tree: Point[][] = [];
  if (hasTree) {
    const spineX = TEAM_PADDING + TREE_INDENT / 2;
    const firstMember = leads.length;
    tree.push([
      { x: spineX, y: cards[firstMember - 1]!.y + CARD_HEIGHT },
      { x: spineX, y: rowCenter(ordered.length - 1) },
    ]);
    for (let i = firstMember; i < ordered.length; i++) {
      tree.push([
        { x: spineX, y: rowCenter(i) },
        { x: cards[i]!.x, y: rowCenter(i) },
      ]);
    }
  }

  const width = monitorX + MONITOR_WIDTH + TEAM_PADDING;
  const height =
    HEADER_HEIGHT +
    TEAM_PADDING * 2 +
    ordered.length * rowH +
    Math.max(0, ordered.length - 1) * CARD_GAP;

  return { width, height, cards, monitors, links, tree };
}

export function polylinePath(points: readonly Point[]): string {
  return points.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x} ${p.y}`).join(" ");
}

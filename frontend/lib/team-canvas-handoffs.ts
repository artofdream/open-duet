// Cubic Bezier SVG routing for active agent delegations and collaborations on the Team Map.

import {
  CARD_GAP,
  CARD_HEIGHT,
  CARD_WIDTH,
  HEADER_HEIGHT,
  LEAD_GAP,
  TEAM_PADDING,
  orderAgents,
  type Point,
  type Tile,
} from "./team-canvas.ts";
import { teamComputerGeometry } from "./team-canvas-computers.ts";
import type { TeamMapEdge, TeamMapSection } from "./team-map.ts";

export type CardBox = Point & { width: number; height: number };

export type HandoffLine = {
  key: string;
  state: TeamMapEdge["state"];
  path: string;
  arrow?: string;
  label: Point;
};

const DETOUR = 44;
const ARROW_LEN = 9;
const ARROW_HALF = 4.5;

type Curve = { start: Point; first: Point; second: Point; end: Point };

const round = (n: number) => Math.round(n * 100) / 100;

export function agentCardBoxes(
  sections: readonly TeamMapSection[],
  tiles: readonly Tile[],
  orders: Record<string, number[]> = {},
  showComputers = false,
): Map<number, CardBox> {
  const boxes = new Map<number, CardBox>();
  sections.forEach((section, index) => {
    const tile = tiles[index];
    if (!tile) return;
    const saved = Object.hasOwn(orders, section.key) ? orders[section.key]! : [];
    if (showComputers) {
      const geom = teamComputerGeometry(section, saved);
      if (geom) {
        for (const card of geom.cards) {
          boxes.set(card.agentId, {
            x: tile.x + card.x,
            y: tile.y + card.y,
            width: CARD_WIDTH,
            height: CARD_HEIGHT,
          });
        }
        return;
      }
    }
    const cols = [section.leads, section.members].filter((col) => col.length > 0);
    const contentH = tile.height - HEADER_HEIGHT - TEAM_PADDING * 2;
    cols.forEach((col, colIndex) => {
      const colH = col.length * (CARD_HEIGHT + CARD_GAP) - CARD_GAP;
      const top = tile.y + HEADER_HEIGHT + TEAM_PADDING + Math.max(0, (contentH - colH) / 2);
      const left = tile.x + TEAM_PADDING + colIndex * (CARD_WIDTH + LEAD_GAP);
      orderAgents(col, saved).forEach((agent, row) => {
        boxes.set(agent.id, {
          x: left,
          y: top + row * (CARD_HEIGHT + CARD_GAP),
          width: CARD_WIDTH,
          height: CARD_HEIGHT,
        });
      });
    });
  });
  return boxes;
}

function curvePoint({ start, first, second, end }: Curve, t: number): Point {
  const u = 1 - t;
  return {
    x: u * u * u * start.x + 3 * u * u * t * first.x + 3 * u * t * t * second.x + t * t * t * end.x,
    y: u * u * u * start.y + 3 * u * u * t * first.y + 3 * u * t * t * second.y + t * t * t * end.y,
  };
}

function inside(point: Point, box: CardBox): boolean {
  return point.x > box.x && point.x < box.x + box.width && point.y > box.y && point.y < box.y + box.height;
}

function crossesCards(curve: Curve, cards: readonly CardBox[]): boolean {
  return cards.some((box) => {
    for (let step = 1; step < 20; step++) {
      if (inside(curvePoint(curve, step / 20), box)) return true;
    }
    return false;
  });
}

function directCurve(from: CardBox, to: CardBox): Curve {
  const sideBySide = from.x + from.width <= to.x || to.x + to.width <= from.x;
  const forward = sideBySide ? from.x < to.x : from.y < to.y;
  const anchor = (box: CardBox, leaving: boolean): Point => {
    const far = leaving === forward;
    return sideBySide
      ? { x: far ? box.x + box.width : box.x, y: box.y + box.height / 2 }
      : { x: box.x + box.width / 2, y: far ? box.y + box.height : box.y };
  };
  const start = anchor(from, true);
  const end = anchor(to, false);
  const bend = sideBySide ? (end.x - start.x) / 2 : (end.y - start.y) / 2;
  return {
    start,
    first: sideBySide ? { x: start.x + bend, y: start.y } : { x: start.x, y: start.y + bend },
    second: sideBySide ? { x: end.x - bend, y: end.y } : { x: end.x, y: end.y - bend },
    end,
  };
}

function detours(from: CardBox, to: CardBox, blocking: readonly CardBox[]): Curve[] {
  const all = [from, to, ...blocking];
  const right = Math.max(...all.map((b) => b.x + b.width)) + DETOUR;
  const left = Math.min(...all.map((b) => b.x)) - DETOUR;
  const bottom = Math.max(...all.map((b) => b.y + b.height)) + DETOUR;
  const top = Math.min(...all.map((b) => b.y)) - DETOUR;

  const hClear = (edgeX: number): Curve => ({
    start: { x: edgeX > from.x ? from.x + from.width : from.x, y: from.y + from.height / 2 },
    first: { x: edgeX, y: from.y + from.height / 2 },
    second: { x: edgeX, y: to.y + to.height / 2 },
    end: { x: edgeX > to.x ? to.x + to.width : to.x, y: to.y + to.height / 2 },
  });
  const vClear = (edgeY: number): Curve => ({
    start: { x: from.x + from.width / 2, y: edgeY > from.y ? from.y + from.height : from.y },
    first: { x: from.x + from.width / 2, y: edgeY },
    second: { x: to.x + to.width / 2, y: edgeY },
    end: { x: to.x + to.width / 2, y: edgeY > to.y ? to.y + to.height : to.y },
  });
  return [hClear(right), hClear(left), vClear(bottom), vClear(top)];
}

function routeEdge(from: CardBox, to: CardBox, cards: readonly CardBox[]): Curve {
  const blocking = cards.filter((b) => b !== from && b !== to);
  const direct = directCurve(from, to);
  if (!crossesCards(direct, blocking)) return direct;
  const found = detours(from, to, blocking).find((candidate) => !crossesCards(candidate, blocking));
  return found ?? direct;
}

function arrowAtEnd(curve: Curve): string {
  const dx = curve.end.x - curve.second.x;
  const dy = curve.end.y - curve.second.y;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;
  const px = -uy;
  const py = ux;
  const bx = curve.end.x - ux * ARROW_LEN;
  const by = curve.end.y - uy * ARROW_LEN;
  return `M ${round(curve.end.x)} ${round(curve.end.y)} L ${round(bx + px * ARROW_HALF)} ${round(by + py * ARROW_HALF)} L ${round(bx - px * ARROW_HALF)} ${round(by - py * ARROW_HALF)} Z`;
}

export function handoffLines(
  edges: readonly TeamMapEdge[],
  boxes: Map<number, CardBox>,
): HandoffLine[] {
  const allBoxes = [...boxes.values()];
  const result: HandoffLine[] = [];
  for (const edge of edges) {
    const from = boxes.get(edge.sourceAgentId);
    const to = boxes.get(edge.targetAgentId);
    if (!from || !to) continue;
    const curve = routeEdge(from, to, allBoxes);
    const path = `M ${round(curve.start.x)} ${round(curve.start.y)} C ${round(curve.first.x)} ${round(curve.first.y)}, ${round(curve.second.x)} ${round(curve.second.y)}, ${round(curve.end.x)} ${round(curve.end.y)}`;
    result.push({
      key: `${edge.sourceAgentId}:${edge.targetAgentId}`,
      state: edge.state,
      path,
      arrow: edge.state === "running" || edge.state === "queued" ? arrowAtEnd(curve) : undefined,
      label: curvePoint(curve, 0.5),
    });
  }
  return result;
}

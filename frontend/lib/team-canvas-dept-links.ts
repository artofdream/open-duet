// Cubic Bezier links between coordinating departments, with Liang-Barsky obstacle avoidance.

import type { DepartmentCoordination } from "./collaboration.ts";
import type { Point, Tile } from "./team-canvas.ts";
import type { TeamMapSection } from "./team-map.ts";

export type DepartmentLinkLine = {
  key: string;
  from: string;
  to: string;
  mode: DepartmentCoordination["mode"];
  path: string;
  label: Point;
};

type Curve = { start: Point; first: Point; second: Point; end: Point };

const DETOUR = 52;
const SAMPLES = 24;
const round = (n: number) => Math.round(n * 100) / 100;

function curvePoint({ start, first, second, end }: Curve, t: number): Point {
  const u = 1 - t;
  return {
    x: u * u * u * start.x + 3 * u * u * t * first.x + 3 * u * t * t * second.x + t * t * t * end.x,
    y: u * u * u * start.y + 3 * u * u * t * first.y + 3 * u * t * t * second.y + t * t * t * end.y,
  };
}

function segmentCrossesTile(a: Point, b: Point, tile: Tile): boolean {
  const xMin = tile.x;
  const xMax = tile.x + tile.width;
  const yMin = tile.y;
  const yMax = tile.y + tile.height;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  let t0 = 0;
  let t1 = 1;
  const clip = (p: number, q: number): boolean => {
    if (p === 0) return q > 0;
    const r = q / p;
    if (p < 0) {
      if (r >= t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r <= t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  return (
    clip(-dx, a.x - xMin) &&
    clip(dx, xMax - a.x) &&
    clip(-dy, a.y - yMin) &&
    clip(dy, yMax - a.y) &&
    t0 < t1
  );
}

function crossesTiles(curve: Curve, tiles: readonly Tile[]): boolean {
  const pts: Point[] = [];
  for (let s = 0; s <= SAMPLES; s++) pts.push(curvePoint(curve, s / SAMPLES));
  return tiles.some((tile) => {
    for (let i = 0; i < SAMPLES; i++) {
      if (segmentCrossesTile(pts[i]!, pts[i + 1]!, tile)) return true;
    }
    return false;
  });
}

function directTileCurve(from: Tile, to: Tile): Curve {
  const sideBySide = from.x + from.width <= to.x || to.x + to.width <= from.x;
  const forward = sideBySide ? from.x < to.x : from.y < to.y;
  const anchor = (tile: Tile, leaving: boolean): Point => {
    const far = leaving === forward;
    return sideBySide
      ? { x: far ? tile.x + tile.width : tile.x, y: tile.y + tile.height / 2 }
      : { x: tile.x + tile.width / 2, y: far ? tile.y + tile.height : tile.y };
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

function tileDetours(from: Tile, to: Tile, blocking: readonly Tile[]): Curve[] {
  const all = [from, to, ...blocking];
  const top = Math.min(...all.map((t) => t.y)) - DETOUR;
  const bottom = Math.max(...all.map((t) => t.y + t.height)) + DETOUR;
  const left = Math.min(...all.map((t) => t.x)) - DETOUR;
  const right = Math.max(...all.map((t) => t.x + t.width)) + DETOUR;

  const vCurve = (yEdge: number): Curve => ({
    start: { x: from.x + from.width / 2, y: yEdge < from.y ? from.y : from.y + from.height },
    first: { x: from.x + from.width / 2, y: yEdge },
    second: { x: to.x + to.width / 2, y: yEdge },
    end: { x: to.x + to.width / 2, y: yEdge < to.y ? to.y : to.y + to.height },
  });
  const hCurve = (xEdge: number): Curve => ({
    start: { x: xEdge < from.x ? from.x : from.x + from.width, y: from.y + from.height / 2 },
    first: { x: xEdge, y: from.y + from.height / 2 },
    second: { x: xEdge, y: to.y + to.height / 2 },
    end: { x: xEdge < to.x ? to.x : to.x + to.width, y: to.y + to.height / 2 },
  });
  return [vCurve(top), vCurve(bottom), hCurve(left), hCurve(right)];
}

export function departmentLinkLines(
  sections: readonly TeamMapSection[],
  tiles: readonly Tile[],
  coordination: DepartmentCoordination,
): DepartmentLinkLine[] {
  if (!coordination.enabled) return [];

  const namedIndices = sections
    .map((sec, idx) => ({ sec, idx }))
    .filter(({ sec }) => sec.key !== "");
  if (namedIndices.length < 2) return [];

  const tileByName = new Map(namedIndices.map(({ sec, idx }) => [sec.key, tiles[idx]!]));
  let pairs: Array<[string, string]> = [];
  if (coordination.links.length > 0) {
    pairs = coordination.links;
  } else {
    const names = namedIndices.map(({ sec }) => sec.key);
    for (let i = 0; i < names.length; i++) {
      for (let j = i + 1; j < names.length; j++) {
        pairs.push([names[i]!, names[j]!]);
      }
    }
  }

  const lines: DepartmentLinkLine[] = [];
  for (const [fromName, toName] of pairs) {
    const fromTile = tileByName.get(fromName);
    const toTile = tileByName.get(toName);
    if (!fromTile || !toTile) continue;
    const blocking = tiles.filter((t) => t !== fromTile && t !== toTile);
    const direct = directTileCurve(fromTile, toTile);
    const curve = crossesTiles(direct, blocking)
      ? (tileDetours(fromTile, toTile, blocking).find((c) => !crossesTiles(c, blocking)) ?? direct)
      : direct;
    lines.push({
      key: `${fromName}::${toName}`,
      from: fromName,
      to: toName,
      mode: coordination.mode,
      path: `M ${round(curve.start.x)} ${round(curve.start.y)} C ${round(curve.first.x)} ${round(curve.first.y)}, ${round(curve.second.x)} ${round(curve.second.y)}, ${round(curve.end.x)} ${round(curve.end.y)}`,
      label: curvePoint(curve, 0.5),
    });
  }
  return lines;
}

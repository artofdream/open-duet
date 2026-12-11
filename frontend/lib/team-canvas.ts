// Pure pan, zoom, and tile layout geometry for the interactive Team Map canvas.

import type { TeamMapAgentLike, TeamMapSection } from "./team-map.ts";

export const CARD_WIDTH = 236;
export const CARD_HEIGHT = 122;
export const CARD_GAP = 18;
export const LEAD_GAP = 40;
export const TEAM_PADDING = 18;
export const HEADER_HEIGHT = 56;
export const TILE_GAP = 56;
export const ROW_WIDTH_LIMIT = 980;
export const FIT_MARGIN = 40;
export const COMPACT_ROW_LIMIT = 10;

export const TEAM_CANVAS_POSITIONS_KEY = "od-team-canvas:positions";
export const TEAM_CANVAS_ORDER_KEY = "od-team-canvas:order";

export type Point = { x: number; y: number };
export type Size = { width: number; height: number };
export type Tile = Point & Size;
export type CanvasView = Point & { scale: number };

export function orderAgents<T extends TeamMapAgentLike>(
  agents: readonly T[],
  savedIds: readonly number[] = [],
): T[] {
  const rank = new Map(savedIds.map((id, index) => [id, index]));
  return [...agents].sort((a, b) => {
    const rA = rank.get(a.id);
    const rB = rank.get(b.id);
    if (rA !== undefined && rB !== undefined) return rA - rB;
    if (rA !== undefined) return -1;
    if (rB !== undefined) return 1;
    return (a.sidebar_order ?? 0) - (b.sidebar_order ?? 0) || a.id - b.id;
  });
}

export function reorderAgents<T extends TeamMapAgentLike>(
  agents: readonly T[],
  savedIds: readonly number[],
  movingId: number,
  targetIndex: number,
): number[] {
  const ids = orderAgents(agents, savedIds).map((a) => a.id);
  const currentIndex = ids.indexOf(movingId);
  if (currentIndex < 0) return ids;
  const clamped = Math.max(0, Math.min(ids.length - 1, targetIndex));
  ids.splice(currentIndex, 1);
  ids.splice(clamped, 0, movingId);
  return ids;
}

export function teamTileSize(section: TeamMapSection, showComputers = false): Size {
  const hasLeads = section.leads.length > 0;
  const hasMembers = section.members.length > 0;
  const total = section.leads.length + section.members.length;

  if (total === 0) {
    return {
      width: TEAM_PADDING * 2 + CARD_WIDTH,
      height: HEADER_HEIGHT + TEAM_PADDING * 2 + CARD_HEIGHT,
    };
  }

  if (showComputers) {
    const hasTree = hasLeads && hasMembers;
    const width = TEAM_PADDING * 2 + (hasTree ? 26 : 0) + CARD_WIDTH + 44 + 212;
    const height =
      HEADER_HEIGHT +
      TEAM_PADDING * 2 +
      total * CARD_HEIGHT +
      Math.max(0, total - 1) * CARD_GAP;
    return { width, height };
  }

  const columns = hasLeads && hasMembers ? 2 : 1;
  const maxRows = Math.max(section.leads.length, section.members.length, 1);
  const width =
    TEAM_PADDING * 2 +
    columns * CARD_WIDTH +
    (columns > 1 ? LEAD_GAP : 0);
  const height =
    HEADER_HEIGHT +
    TEAM_PADDING * 2 +
    maxRows * CARD_HEIGHT +
    Math.max(0, maxRows - 1) * CARD_GAP;

  return { width, height };
}

export function layoutTeamTiles(
  sections: readonly TeamMapSection[],
  savedPositions: Record<string, Point> = {},
  showComputers = false,
): Tile[] {
  const placed: Tile[] = [];
  let cursorX = 0;
  let cursorY = 0;
  let rowHeight = 0;

  for (const section of sections) {
    const size = teamTileSize(section, showComputers);
    const saved = savedPositions[section.key];
    if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
      placed.push({ x: Math.round(saved.x), y: Math.round(saved.y), ...size });
      continue;
    }
    if (cursorX > 0 && cursorX + size.width > ROW_WIDTH_LIMIT) {
      cursorX = 0;
      cursorY += rowHeight + TILE_GAP;
      rowHeight = 0;
    }
    placed.push({ x: cursorX, y: cursorY, ...size });
    cursorX += size.width + TILE_GAP;
    rowHeight = Math.max(rowHeight, size.height);
  }

  return placed;
}

export function fitTeamTiles(
  tiles: readonly Tile[],
  viewport: Size,
  bottomInset = 0,
): CanvasView {
  if (tiles.length === 0 || viewport.width <= 0 || viewport.height <= 0) {
    return { x: 0, y: 0, scale: 1 };
  }
  const minX = Math.min(...tiles.map((t) => t.x));
  const minY = Math.min(...tiles.map((t) => t.y));
  const maxX = Math.max(...tiles.map((t) => t.x + t.width));
  const maxY = Math.max(...tiles.map((t) => t.y + t.height));

  const worldW = Math.max(1, maxX - minX);
  const worldH = Math.max(1, maxY - minY);
  const availW = Math.max(120, viewport.width - FIT_MARGIN * 2);
  const availH = Math.max(120, viewport.height - bottomInset - FIT_MARGIN * 2);
  const scale = Math.max(0.3, Math.min(1.05, availW / worldW, availH / worldH));

  const x = (viewport.width - worldW * scale) / 2 - minX * scale;
  const y = (viewport.height - bottomInset - worldH * scale) / 2 - minY * scale;
  return { x: Math.round(x), y: Math.round(y), scale };
}

export function zoomAt(view: CanvasView, nextScale: number, anchor: Point): CanvasView {
  const clamped = Math.max(0.3, Math.min(1.5, nextScale));
  const worldX = (anchor.x - view.x) / view.scale;
  const worldY = (anchor.y - view.y) / view.scale;
  return {
    scale: clamped,
    x: anchor.x - worldX * clamped,
    y: anchor.y - worldY * clamped,
  };
}

export function parseStoredPositions(raw: string | null): Record<string, Point> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, Point> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (v && typeof v === "object" && Number.isFinite((v as Point).x) && Number.isFinite((v as Point).y)) {
        out[k] = { x: (v as Point).x, y: (v as Point).y };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function parseStoredOrder(raw: string | null): Record<string, number[]> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, number[]> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (Array.isArray(v)) {
        out[k] = v.filter((item): item is number => typeof item === "number" && Number.isFinite(item));
      }
    }
    return out;
  } catch {
    return {};
  }
}

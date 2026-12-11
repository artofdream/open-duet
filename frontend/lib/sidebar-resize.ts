export const SIDEBAR_WIDTH_KEY = "od-sidebar-width";
export const SIDEBAR_MIN_WIDTH = 240;
export const SIDEBAR_DEFAULT_WIDTH = 280;
export const SIDEBAR_MAX_WIDTH = 480;
export const CHAT_MIN_WITH_SIDEBAR = 320;
export const NAV_RAIL_WIDTH = 48;

export function maxSidebarWidth(viewportWidth?: number, rightPanelOpen = false, navRailWidth = 0): number {
  const reserved = (rightPanelOpen ? 680 : CHAT_MIN_WITH_SIDEBAR) + navRailWidth;
  const available = typeof viewportWidth === "number" && Number.isFinite(viewportWidth)
    ? viewportWidth - reserved
    : SIDEBAR_MAX_WIDTH;
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, Math.floor(available)));
}

export function clampSidebarWidth(
  width: number,
  viewportWidth?: number,
  rightPanelOpen = false,
  navRailWidth = 0,
): number {
  if (!Number.isFinite(width)) return SIDEBAR_DEFAULT_WIDTH;
  const cap = maxSidebarWidth(viewportWidth, rightPanelOpen, navRailWidth);
  return Math.min(cap, Math.max(SIDEBAR_MIN_WIDTH, Math.round(width)));
}

export function readSidebarWidth(
  storage?: Pick<Storage, "getItem"> | null,
  fallback = SIDEBAR_DEFAULT_WIDTH,
): number {
  try {
    const target = storage === undefined ? (typeof window !== "undefined" ? window.localStorage : null) : storage;
    const raw = Number(target?.getItem(SIDEBAR_WIDTH_KEY));
    if (Number.isFinite(raw) && raw >= SIDEBAR_MIN_WIDTH) {
      return Math.min(SIDEBAR_MAX_WIDTH, Math.round(raw));
    }
  } catch {
    // storage unavailable
  }
  return fallback;
}

export function saveSidebarWidth(
  width: number,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const target = storage === undefined ? (typeof window !== "undefined" ? window.localStorage : null) : storage;
    target?.setItem(SIDEBAR_WIDTH_KEY, String(Math.round(width)));
  } catch {
    // storage unavailable
  }
}

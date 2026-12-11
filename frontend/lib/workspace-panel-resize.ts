export const PANEL_WIDTH_KEY = "od-workspace-panel-width";
export const PANEL_MIN_WIDTH = 360;
export const PANEL_MAX_WIDTH = 960;
export const CHAT_MIN_WIDTH = 360;
export const PANEL_DEFAULT_WIDTH = 440;

export function readPanelWidth(fallback = PANEL_DEFAULT_WIDTH): number {
  if (typeof window === "undefined") return fallback;
  try {
    const stored = Number(window.localStorage.getItem(PANEL_WIDTH_KEY));
    if (Number.isFinite(stored) && stored >= PANEL_MIN_WIDTH) return Math.min(PANEL_MAX_WIDTH, stored);
  } catch {
    // storage unavailable
  }
  return fallback;
}

export function clampPanelWidth(width: number, maxWidth = PANEL_MAX_WIDTH): number {
  return Math.min(maxWidth, Math.max(PANEL_MIN_WIDTH, width));
}

/** Wire constants, storage keys, ask types, and presence URL cleaning (BL-184). */

export const CONTRACT_VERSION = "chrome-v1";
export const PANEL_PORT_NAME = "suparagent-sidepanel";

export const STORAGE_KEYS = {
  serverUrl: "suparagent.serverUrl",
  token: "suparagent.token",
  deviceLabel: "suparagent.deviceLabel",
  sharingEnabled: "suparagent.sharingEnabled",
  allowedOrigins: "suparagent.allowedOrigins",
} as const;

export const MAX_PRESENCE_TABS = 50;
export const PRESENCE_DEBOUNCE_MS = 400;
export const PRESENCE_MIN_INTERVAL_MS = 5_000;
export const PRESENCE_HEARTBEAT_MS = 25_000;
export const COMMAND_TIMEOUT_MS = 120_000;
export const APPROVAL_MAX_MS = 100_000;
export const DEBUGGER_IDLE_DETACH_MS = 30_000;
export const DEBUGGER_SEND_TIMEOUT_MS = 20_000;
export const MAX_SNAPSHOT_CHARS = 40_000;
export const MAX_SNAPSHOT_REFS = 400;
export const MAX_SCREENSHOT_BYTES = 800_000;

export const RECONNECT_BASE_MS = 1_000;
export const RECONNECT_MAX_MS = 30_000;

export type AskKind = "site" | "password" | "payment" | "download" | "sign-in";
export type AskChoice = "once" | "always" | "deny";

export interface PresenceTab {
  id: number;
  url: string;
  title: string;
  active: boolean;
}

export interface CommandTarget {
  ref?: string;
  selector?: string;
  text?: string;
  x?: number;
  y?: number;
}

export interface ChromeCommand {
  id: string;
  kind:
    | "open"
    | "navigate"
    | "snapshot"
    | "screenshot"
    | "click"
    | "type"
    | "press"
    | "scroll"
    | "wait_for"
    | "close_tab";
  tab_id?: number;
  url?: string;
  direction?: "back" | "forward" | "reload";
  target?: CommandTarget;
  text?: string;
  key?: string;
  delta_x?: number;
  delta_y?: number;
  timeout_ms?: number;
  snapshot?: boolean;
}

export type ErrorCode = "denied" | "not-shared" | "not-found" | "timeout" | "failed";

export interface CommandAnswer {
  id: string;
  ok: boolean;
  result?: {
    text: string;
    image?: string;
    tab?: { id: number; url: string; title: string };
  };
  code?: ErrorCode;
  error?: string;
}

export interface PendingAsk {
  askId: string;
  kind: AskKind;
  origin: string;
  summary: string;
  allowAlways: boolean;
  expiresAt: number;
}

/** Safer default (Decision D2): sharing stays OFF unless explicitly set to `true`. */
export function decodeSharingEnabled(stored: unknown): boolean {
  return stored === true;
}

/** Strip query string, fragment, and userinfo credentials before reporting presence. */
export function sanitizePresenceUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return null;
  }
}

export function normalizePresenceTabs(
  rawTabs: Array<{ id?: number; url?: string; title?: string; active?: boolean }>
): PresenceTab[] {
  const valid: PresenceTab[] = [];
  for (const tab of rawTabs) {
    if (typeof tab.id !== "number" || tab.id < 1 || !tab.url) continue;
    const cleaned = sanitizePresenceUrl(tab.url);
    if (!cleaned) continue;
    valid.push({
      id: tab.id,
      url: cleaned.slice(0, 2048),
      title: (tab.title ?? "").slice(0, 300),
      active: tab.active === true,
    });
  }
  valid.sort((a, b) => Number(b.active) - Number(a.active));
  return valid.slice(0, MAX_PRESENCE_TABS);
}

export function looksLikeOAuthConsentUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    const path = u.pathname.toLowerCase();
    const hasGrantPath = path.includes("authorize") || path.includes("oauth") || path.includes("consent");
    return hasGrantPath && u.searchParams.has("client_id");
  } catch {
    return false;
  }
}

export function nextReconnectDelayMs(attempt: number, random = Math.random()): number {
  const exp = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * Math.pow(2, Math.max(0, attempt)));
  const jitter = Math.floor(exp * 0.25 * random);
  return exp + jitter;
}

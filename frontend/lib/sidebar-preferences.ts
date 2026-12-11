// Device-local sidebar layout preferences with safe SSR snapshots and no runtime UI deps.

export type SidebarDensity = "comfortable" | "icons";
export type SidebarViewMode = "expanded" | "compact";
export type InterfaceMode = "simple" | "advanced";
export type RememberedRightPanel = "inbox" | "agent" | "computer" | "usage";

export const SIDEBAR_DENSITY_KEY = "od-sidebar-density";
export const SIDEBAR_VIEW_MODE_KEY = "od-sidebar-view-mode";
export const INTERFACE_MODE_KEY = "od-interface-mode";
export const RIGHT_PANEL_OPEN_KEY = "od-right-panel-open";
export const SIDEBAR_COLLAPSED_SECTIONS_KEY = "od-sidebar-collapsed-sections";
export const SIDEBAR_SECTION_ORDER_KEY = "od-sidebar-section-order";
export const SIDEBAR_EXPANDED_AGENTS_KEY = "od-sidebar-expanded-agents";
export const SIDEBAR_UNFOLDED_AGENTS_KEY = "od-sidebar-unfolded-agents";
export const SIDEBAR_PINNED_TILES_KEY = "od-sidebar-pinned-tiles";

const PREFS_EVENT = "suparagent:sidebar-prefs-changed";
const EMPTY_STRINGS: string[] = [];
const EMPTY_BOOL_RECORD: Record<string, boolean> = {};
const snapshotCache = new Map<string, { raw: string | null; value: unknown }>();

function notify(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(PREFS_EVENT));
  }
}

export function subscribeSidebarPrefs(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key) snapshotCache.delete(event.key);
    else snapshotCache.clear();
    listener();
  };
  window.addEventListener(PREFS_EVENT, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(PREFS_EVENT, listener);
    window.removeEventListener("storage", onStorage);
  };
}

function readCachedJson<T>(
  key: string,
  normalize: (parsed: unknown) => T,
  fallback: T,
  storage?: Pick<Storage, "getItem"> | null,
): T {
  try {
    const target = storage === undefined ? (typeof window !== "undefined" ? window.localStorage : null) : storage;
    const raw = target?.getItem(key) ?? null;
    if (storage === undefined) {
      const cached = snapshotCache.get(key);
      if (cached && cached.raw === raw) return cached.value as T;
      const value = raw ? normalize(JSON.parse(raw)) : fallback;
      snapshotCache.set(key, { raw, value });
      return value;
    }
    return raw ? normalize(JSON.parse(raw)) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown, storage?: Pick<Storage, "setItem"> | null): void {
  snapshotCache.delete(key);
  try {
    const target = storage === undefined ? (typeof window !== "undefined" ? window.localStorage : null) : storage;
    target?.setItem(key, JSON.stringify(value));
  } catch {
    // storage unavailable
  }
  notify();
}

export function parseSidebarDensity(raw: string | null | undefined): SidebarDensity {
  return raw === "icons" ? "icons" : "comfortable";
}

export function readSidebarDensity(storage?: Pick<Storage, "getItem"> | null): SidebarDensity {
  try {
    const target = storage === undefined ? (typeof window !== "undefined" ? window.localStorage : null) : storage;
    return parseSidebarDensity(target?.getItem(SIDEBAR_DENSITY_KEY));
  } catch {
    return "comfortable";
  }
}

export function saveSidebarDensity(density: SidebarDensity, storage?: Pick<Storage, "setItem"> | null): void {
  try {
    const target = storage === undefined ? (typeof window !== "undefined" ? window.localStorage : null) : storage;
    target?.setItem(SIDEBAR_DENSITY_KEY, density);
  } catch {
    // storage unavailable
  }
  notify();
}

export function parseSidebarViewMode(raw: string | null | undefined): SidebarViewMode {
  return raw === "compact" ? "compact" : "expanded";
}

export function readSidebarViewMode(storage?: Pick<Storage, "getItem"> | null): SidebarViewMode {
  try {
    const target = storage === undefined ? (typeof window !== "undefined" ? window.localStorage : null) : storage;
    return parseSidebarViewMode(target?.getItem(SIDEBAR_VIEW_MODE_KEY));
  } catch {
    return "expanded";
  }
}

export function saveSidebarViewMode(mode: SidebarViewMode, storage?: Pick<Storage, "setItem"> | null): void {
  try {
    const target = storage === undefined ? (typeof window !== "undefined" ? window.localStorage : null) : storage;
    target?.setItem(SIDEBAR_VIEW_MODE_KEY, mode);
  } catch {
    // storage unavailable
  }
  notify();
}

function normalizeStringArray(parsed: unknown): string[] {
  return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : EMPTY_STRINGS;
}

function normalizeBoolMap(parsed: unknown): Record<string, boolean> {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return EMPTY_BOOL_RECORD;
  const result: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v === "boolean") result[k] = v;
  }
  return result;
}

export function readCollapsedSections(storage?: Pick<Storage, "getItem"> | null): string[] {
  return readCachedJson(SIDEBAR_COLLAPSED_SECTIONS_KEY, normalizeStringArray, EMPTY_STRINGS, storage);
}

export function toggleCollapsedSectionList(current: readonly string[], id: string): string[] {
  return current.includes(id) ? current.filter((x) => x !== id) : [...current, id];
}

export function saveCollapsedSections(ids: readonly string[], storage?: Pick<Storage, "setItem"> | null): void {
  writeJson(SIDEBAR_COLLAPSED_SECTIONS_KEY, [...new Set(ids)], storage);
}

export function readSectionOrder(storage?: Pick<Storage, "getItem"> | null): string[] {
  return readCachedJson(SIDEBAR_SECTION_ORDER_KEY, normalizeStringArray, EMPTY_STRINGS, storage);
}

export function saveSectionOrder(order: readonly string[], storage?: Pick<Storage, "setItem"> | null): void {
  writeJson(SIDEBAR_SECTION_ORDER_KEY, [...new Set(order)], storage);
}

export function readAgentMapPref(key: string, storage?: Pick<Storage, "getItem"> | null): Record<string, boolean> {
  return readCachedJson(key, normalizeBoolMap, EMPTY_BOOL_RECORD, storage);
}

export function saveAgentMapPref(
  key: string,
  map: Record<string, boolean>,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  writeJson(key, map, storage);
}

export function readPinnedTilesPref(storage?: Pick<Storage, "getItem"> | null): boolean {
  try {
    const target = storage === undefined ? (typeof window !== "undefined" ? window.localStorage : null) : storage;
    return target?.getItem(SIDEBAR_PINNED_TILES_KEY) === "1";
  } catch {
    return false;
  }
}

export function savePinnedTilesPref(enabled: boolean, storage?: Pick<Storage, "setItem"> | null): void {
  try {
    const target = storage === undefined ? (typeof window !== "undefined" ? window.localStorage : null) : storage;
    target?.setItem(SIDEBAR_PINNED_TILES_KEY, enabled ? "1" : "0");
  } catch {
    // storage unavailable
  }
  notify();
}

export function parseInterfaceMode(raw: string | null | undefined): InterfaceMode {
  return raw === "advanced" ? "advanced" : "simple";
}

export function readInterfaceMode(storage?: Pick<Storage, "getItem"> | null): InterfaceMode {
  try {
    const target = storage === undefined ? (typeof window !== "undefined" ? window.localStorage : null) : storage;
    return parseInterfaceMode(target?.getItem(INTERFACE_MODE_KEY));
  } catch {
    return "simple";
  }
}

export function saveInterfaceMode(mode: InterfaceMode, storage?: Pick<Storage, "setItem"> | null): void {
  try {
    const target = storage === undefined ? (typeof window !== "undefined" ? window.localStorage : null) : storage;
    target?.setItem(INTERFACE_MODE_KEY, mode);
  } catch {
    // storage unavailable
  }
  notify();
}

export function parseRememberedRightPanel(raw: string | null | undefined): RememberedRightPanel | null {
  return raw === "inbox" || raw === "agent" || raw === "computer" || raw === "usage" ? raw : null;
}

export function readRememberedRightPanel(storage?: Pick<Storage, "getItem"> | null): RememberedRightPanel | null {
  try {
    const target = storage === undefined ? (typeof window !== "undefined" ? window.localStorage : null) : storage;
    return parseRememberedRightPanel(target?.getItem(RIGHT_PANEL_OPEN_KEY));
  } catch {
    return null;
  }
}

export function saveRememberedRightPanel(
  panel: RememberedRightPanel | null,
  storage?: Pick<Storage, "setItem" | "removeItem"> | null,
): void {
  try {
    const target = storage === undefined ? (typeof window !== "undefined" ? window.localStorage : null) : storage;
    if (!target) return;
    if (panel) target.setItem(RIGHT_PANEL_OPEN_KEY, panel);
    else target.removeItem(RIGHT_PANEL_OPEN_KEY);
  } catch {
    // storage unavailable
  }
  notify();
}

export function isSidebarToggleShortcut(event: {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}): boolean {
  return (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "b";
}

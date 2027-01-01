// What the live browser view sends to the server: pointer and key events as small JSON messages, with the
// pointer mapped from the canvas on screen to the page's own pixels (the frame size the server reports).

export type FrameSize = { w: number; h: number };
export type Rect = { left: number; top: number; width: number; height: number };
export type KeyEventLike = { key: string; shiftKey?: boolean; ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean };
export type BrowserTab = { id: string; title: string; url: string; active: boolean };
export type BrowserNavState = {
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
};

export const EMPTY_NAV_STATE: BrowserNavState = {
  url: "",
  title: "",
  loading: false,
  canGoBack: false,
  canGoForward: false,
};

export const NAMED_KEYS = ["Enter", "Backspace", "Tab", "Escape", "Delete", "Home", "End", "PageUp", "PageDown", "ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown"];

export type ViewportPreset = "fullHd" | "desktop" | "tablet" | "phone";
export type ViewportSetting =
  | { mode: "fill" }
  | { mode: "preset"; preset: ViewportPreset };

export type DialogState = {
  dialogType: string;
  message: string;
  defaultPrompt: string;
};

export type FileChooserState = {
  mode: string;
  backendNodeId: number;
};

export type DownloadItem = {
  id: number;
  guid: string;
  fileName: string;
};

export const ZOOM_LEVELS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5] as const;

export function nextZoom(current: number, direction: 1 | -1): number {
  if (direction > 0) return ZOOM_LEVELS.find((level) => level > current + 0.001) ?? ZOOM_LEVELS.at(-1)!;
  return [...ZOOM_LEVELS].reverse().find((level) => level < current - 0.001) ?? ZOOM_LEVELS[0];
}

export function letterbox(box: { width: number; height: number }, canvas: { width: number; height: number }) {
  const fit = Math.min(box.width / Math.max(1, canvas.width), box.height / Math.max(1, canvas.height));
  const width = canvas.width * fit;
  const height = canvas.height * fit;
  return { width, height, left: (box.width - width) / 2, top: (box.height - height) / 2 };
}

export function mapToPage(
  rect: Rect,
  size: FrameSize,
  clientX: number,
  clientY: number,
  clamp = false,
): { x: number; y: number } | null {
  if (rect.width <= 0 || rect.height <= 0 || size.w <= 0 || size.h <= 0) return null;
  const shown = letterbox({ width: rect.width, height: rect.height }, { width: size.w, height: size.h });
  if (shown.width <= 0 || shown.height <= 0) return null;
  const x = ((clientX - rect.left - shown.left) * size.w) / shown.width;
  const y = ((clientY - rect.top - shown.top) * size.h) / shown.height;
  const inside = x >= 0 && y >= 0 && x <= size.w && y <= size.h;
  if (!inside && !clamp) return null;
  return {
    x: Math.round(Math.min(Math.max(x, 0), size.w) * 10) / 10,
    y: Math.round(Math.min(Math.max(y, 0), size.h) * 10) / 10,
  };
}

export function framePoint(rect: Rect, size: FrameSize, clientX: number, clientY: number): { x: number; y: number } | null {
  if (rect.width <= 0 || rect.height <= 0 || size.w <= 0 || size.h <= 0) return null;
  const x = ((clientX - rect.left) * size.w) / rect.width;
  const y = ((clientY - rect.top) * size.h) / rect.height;
  if (x < 0 || y < 0 || x > size.w || y > size.h) return null;
  return { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 };
}

export function buttonName(button: number): "left" | "middle" | "right" {
  return button === 1 ? "middle" : button === 2 ? "right" : "left";
}

export function mouseMessage(action: "move" | "down" | "up", point: { x: number; y: number }, button = 0) {
  return { t: "mouse", a: action, x: point.x, y: point.y, b: buttonName(button) };
}

export function wheelMessage(point: { x: number; y: number }, dx: number, dy: number) {
  return { t: "wheel", x: point.x, y: point.y, dx: Math.round(dx), dy: Math.round(dy) };
}

// Modifier bits as the server expects: Alt 1, Ctrl 2, Meta 4, Shift 8.
export function modifiers(event: Omit<KeyEventLike, "key">): number {
  return (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
}

// A key the page understands, or null for keys the view does not relay (function keys, dead keys, IME).
export function keyMessage(event: KeyEventLike, action: "down" | "up") {
  const named = NAMED_KEYS.includes(event.key);
  const printable = [...event.key].length === 1;
  if (!named && !printable) return null;
  return { t: "key", a: action, key: event.key, mods: modifiers(event) };
}

export function textMessage(text: string) {
  return text ? { t: "text", text: text.slice(0, 2000) } : null;
}

export function navMessage(address: string) {
  const trimmed = address.trim();
  if (!trimmed) return null;
  const url = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return { t: "nav", url };
}

export function reloadMessage() {
  return { t: "reload" as const };
}

export function historyMessage(delta: -1 | 1) {
  return { t: "history" as const, delta };
}

export function tabActionMessage(action: "activate" | "new" | "close", id?: string, url?: string) {
  return {
    t: "tab" as const,
    action,
    ...(id ? { id } : {}),
    ...(url ? { url } : {}),
  };
}

export function formatAddressDisplay(url: string): string {
  if (!url || url === "about:blank") return "";
  return url.replace(/^https:\/\//i, "").replace(/\/$/, "");
}

export function tabLabel(tab: Pick<BrowserTab, "title" | "url">): string {
  const title = tab.title.trim();
  if (title && title !== "about:blank") return title;
  if (!tab.url || tab.url === "about:blank") return "New tab";
  try {
    return new URL(tab.url).hostname || tab.url;
  } catch {
    return tab.url;
  }
}

export type ServerTextMessage =
  | { kind: "size"; size: FrameSize }
  | { kind: "refused"; text: string }
  | { kind: "nav"; nav: BrowserNavState }
  | { kind: "tabs"; tabs: BrowserTab[] }
  | { kind: "viewport"; setting: ViewportSetting; zoom: number }
  | { kind: "dialog"; dialog: DialogState }
  | { kind: "dialogClosed" }
  | { kind: "fileChooser"; fileChooser: FileChooserState }
  | { kind: "download"; guid: string; fileName: string };

// Server-to-client control messages sent as JSON text alongside binary JPEG frames.
export function parseServerText(raw: string): ServerTextMessage | null {
  try {
    const message = JSON.parse(raw);
    if (message?.t === "size" && Number.isFinite(message.w) && Number.isFinite(message.h) && message.w > 0 && message.h > 0) {
      return { kind: "size", size: { w: message.w, h: message.h } };
    }
    if (message?.t === "refused" && typeof message.text === "string") {
      return { kind: "refused", text: message.text };
    }
    if (message?.t === "nav" && typeof message.url === "string") {
      return {
        kind: "nav",
        nav: {
          url: message.url,
          title: typeof message.title === "string" ? message.title : "",
          loading: message.loading === true,
          canGoBack: message.canGoBack === true,
          canGoForward: message.canGoForward === true,
        },
      };
    }
    if (message?.t === "tabs" && Array.isArray(message.tabs)) {
      const tabs: BrowserTab[] = [];
      for (const item of message.tabs) {
        if (!item || typeof item.id !== "string" || !item.id) continue;
        tabs.push({
          id: item.id,
          title: typeof item.title === "string" ? item.title : "",
          url: typeof item.url === "string" ? item.url : "",
          active: item.active === true,
        });
      }
      return { kind: "tabs", tabs };
    }
    if (message?.t === "viewport" && message.setting && typeof message.zoom === "number") {
      const s = message.setting;
      const setting: ViewportSetting = s.mode === "preset" && typeof s.preset === "string"
        ? { mode: "preset", preset: s.preset as ViewportPreset }
        : { mode: "fill" };
      return { kind: "viewport", setting, zoom: message.zoom };
    }
    if (message?.t === "dialog" && typeof message.message === "string") {
      return {
        kind: "dialog",
        dialog: {
          dialogType: typeof message.dialogType === "string" ? message.dialogType : "alert",
          message: message.message,
          defaultPrompt: typeof message.defaultPrompt === "string" ? message.defaultPrompt : "",
        },
      };
    }
    if (message?.t === "dialogClosed") {
      return { kind: "dialogClosed" };
    }
    if (message?.t === "fileChooser" && typeof message.backendNodeId === "number") {
      return {
        kind: "fileChooser",
        fileChooser: {
          mode: typeof message.mode === "string" ? message.mode : "selectSingle",
          backendNodeId: message.backendNodeId,
        },
      };
    }
    if (message?.t === "download" && typeof message.guid === "string" && typeof message.fileName === "string") {
      return { kind: "download", guid: message.guid, fileName: message.fileName };
    }
  } catch {
    // not a message the view understands
  }
  return null;
}

// The view has two modes. Watching streams the page and relays nothing, so the agent keeps working; driving holds
// control (the agent's browser calls are refused) and relays pointer, keys, text and addresses.
export type ViewState = "starting" | "waiting" | "watching" | "taking" | "driving" | "lost";
export type ViewEvent = "frame" | "notrunning" | "drop" | "take" | "failed" | "release";

export function viewState(state: ViewState, event: ViewEvent): ViewState {
  if (event === "release") return "starting"; // handing control back goes straight back to watching
  if (event === "frame") return state === "starting" || state === "waiting" ? "watching" : state === "taking" ? "driving" : state;
  if (event === "notrunning") return state === "driving" || state === "taking" || state === "lost" ? state : "waiting";
  if (event === "drop") return state === "driving" || state === "taking" || state === "lost" ? "lost" : "starting";
  if (event === "take") return state === "starting" || state === "waiting" ? state : "taking";
  if (event === "failed") return state === "taking" ? "watching" : state;
  return state;
}

// Watching reconnects by itself: quickly at first, then slower, never louder. A browser that is not running is
// checked every few seconds without any message beyond the plain "not running" line.
export function retryDelayMs(attempt: number, notRunning = false): number {
  if (notRunning) return 5000;
  return Math.min(15000, 1000 * 2 ** Math.max(0, Math.min(attempt, 4)));
}

export function viewNote(state: ViewState): string {
  switch (state) {
    case "waiting": return "The agent's browser is not running right now. It opens when the agent next uses it.";
    case "starting": return "Connecting to the agent's browser…";
    case "watching": return "Watching the agent's browser. The agent keeps working.";
    case "taking": return "Taking control…";
    case "driving": return "You are in control of the browser. The agent's browser calls wait until you hand control back.";
    case "lost": return "Connection lost. Reconnect within 20 seconds to keep control.";
  }
}

// What the person may do in each state: only a held session relays input.
export function canDrive(state: ViewState): boolean {
  return state === "driving";
}

// Watching costs the server a stream and the browser a decode per frame, so it only runs while someone can see it:
// the panel is on screen and the page is in the foreground. A held control session never pauses, because closing it
// would drop the lease.
export function shouldStream(panelShown: boolean, pageVisible: boolean, state: ViewState): boolean {
  if (state === "driving" || state === "taking") return true;
  return panelShown && pageVisible;
}

export const PAUSED_NOTE = "Paused while this view is hidden. It resumes when you come back.";

// Check the serialized upload size before FileReader allocates any data URLs.
export function browserUploadError(files: readonly Pick<File, "name" | "size">[]): string | null {
  if (files.length > 20) return "Choose up to 20 files at a time.";
  if (files.some(({ name }) => !name || Array.from(name).length > 255)) {
    return "File names must contain between 1 and 255 characters.";
  }
  if (files.some(({ size }) => size > 25 * 1024 * 1024)) return "Each file must be 25 MiB or smaller.";

  const metadata = { files: files.map(({ name }) => ({ name, data_base64: "" })) };
  const metadataBytes = new TextEncoder().encode(JSON.stringify(metadata)).byteLength;
  const base64Bytes = files.reduce((sum, file) => sum + 4 * Math.ceil(file.size / 3), 0);
  return metadataBytes + base64Bytes > 60 * 1024 * 1024
    ? "The encoded upload exceeds 60 MiB. Choose fewer or smaller files."
    : null;
}

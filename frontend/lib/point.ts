// Point and ask, browser version: the pure parts. The person shares a screen or window, the app freezes one frame,
// they click or drag on it, and the message carries that picture plus a `screen_pick` (backend/app/schemas/screen_pick.py).
// Coordinates are in the picture's own pixels, so they match what the model sees.

export const POINT = {
  /** A trail is cut to this many points before it is sent (the backend refuses more). */
  maxPathPoints: 64,
  /** Movement within this many pixels of where the pointer went down is still a click. */
  spotRadius: 8,
  /** The picture is at most this wide; wider screens are scaled down. */
  maxFrameWidth: 1600,
  jpegQuality: 0.8,
  windowTitleMax: 200,
} as const;

/** One pointer position: pixels in the picture, and milliseconds since the gesture began. */
export type PointSample = { x: number; y: number; t: number };

export type PointSurface = "monitor" | "window" | "browser";

/** What `POST /threads/{id}/turns` takes as `screen_pick`, minus the picture's attachment id (known after upload). */
export type ScreenPickDraft = {
  kind: "screen";
  what: "spot" | "trail";
  surface?: PointSurface;
  window_title?: string;
  display: { width: number; height: number };
  point: { x: number; y: number };
  path?: Array<[number, number, number]>;
  note?: string;
  said?: { text: string; words?: Array<[string, number, number, number | null]>; marks?: Array<[string, string, number, number]> };
};

export type ScreenPickPayload = ScreenPickDraft & { picture?: string };

/** What a failed send keeps so a retry still carries the pick: the draft and which attachment is the picture. */
export type PointedDraft = { pick: ScreenPickDraft; pictureIndex: number };

const round1 = (value: number) => Math.round(value * 10) / 10;
const clamp = (value: number, max: number) => Math.min(Math.max(value, 0), max);

/** The picture's size: scaled down to `max` wide, never up. Zero for a frame with no size. */
export function frameSize(width: number, height: number, max: number = POINT.maxFrameWidth): { width: number; height: number } {
  if (!(width > 0) || !(height > 0)) return { width: 0, height: 0 };
  const w = Math.min(max, Math.round(width));
  return { width: w, height: Math.max(1, Math.round((height * w) / width)) };
}

/** A click (spot) or a drag (trail). */
export function classifyGesture(samples: readonly PointSample[], radius: number = POINT.spotRadius): "spot" | "trail" {
  if (samples.length < 2) return "spot";
  const start = samples[0];
  return samples.some((sample) => Math.hypot(sample.x - start.x, sample.y - start.y) > radius) ? "trail" : "spot";
}

// Distance from a point to the segment a-b.
function distance(p: PointSample, a: PointSample, b: PointSample): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = dx * dx + dy * dy;
  if (length === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / length));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

// Ramer-Douglas-Peucker: the indexes kept at tolerance `epsilon`. Iterative, so a long drag cannot overflow the stack.
function keep(points: readonly PointSample[], epsilon: number): number[] {
  const kept = new Set<number>([0, points.length - 1]);
  const stack: Array<[number, number]> = [[0, points.length - 1]];
  while (stack.length) {
    const [from, to] = stack.pop()!;
    let far = -1;
    let farDistance = epsilon;
    for (let i = from + 1; i < to; i += 1) {
      const d = distance(points[i], points[from], points[to]);
      if (d > farDistance) {
        far = i;
        farDistance = d;
      }
    }
    if (far !== -1) {
      kept.add(far);
      stack.push([from, far], [far, to]);
    }
  }
  return [...kept].sort((a, b) => a - b);
}

/** A drag cut to at most `max` points that still follow its shape; first and last are always kept. Times start at 0. */
export function simplifyPath(samples: readonly PointSample[], max: number = POINT.maxPathPoints): Array<[number, number, number]> {
  if (samples.length === 0) return [];
  // Drop repeats so a still pointer does not fill the budget.
  const points = samples.filter((s, i) => i === 0 || s.x !== samples[i - 1].x || s.y !== samples[i - 1].y);
  if (points.length === 1) points.push({ ...points[0] });
  let epsilon = 0.5;
  let indexes = keep(points, epsilon);
  while (indexes.length > max) {
    epsilon *= 1.5;
    indexes = keep(points, epsilon);
  }
  const origin = points[0].t;
  return indexes.map((i) => [round1(points[i].x), round1(points[i].y), Math.max(0, Math.round(points[i].t - origin))]);
}

/** The `screen_pick` for one gesture, in the picture's pixels. `label` is the window or tab's own name when the
 * browser gave one; it is that app's word, so the backend keeps it inside the untrusted block. */
export function toScreenPick(input: {
  samples: readonly PointSample[];
  display: { width: number; height: number };
  surface?: PointSurface | null;
  label?: string | null;
}): ScreenPickDraft {
  const { samples, display } = input;
  const what = classifyGesture(samples);
  const last = samples[samples.length - 1] ?? { x: 0, y: 0, t: 0 };
  const label = (input.label ?? "").replace(/\s+/g, " ").trim().slice(0, POINT.windowTitleMax);
  const pick: ScreenPickDraft = {
    kind: "screen",
    what,
    display: { width: display.width, height: display.height },
    point: { x: round1(clamp(last.x, display.width)), y: round1(clamp(last.y, display.height)) },
  };
  if (input.surface) pick.surface = input.surface;
  // A whole display's label is an internal id such as "screen:0:0", not a name.
  if (label && (input.surface === "window" || input.surface === "browser")) pick.window_title = label;
  if (what === "trail") {
    pick.path = simplifyPath(samples).map(([x, y, t]) => [round1(clamp(x, display.width)), round1(clamp(y, display.height)), t]);
  }
  return pick;
}

/** The picture's attachment id put into a draft, or null when its upload is not in `ids`. */
export function withPicture(draft: ScreenPickDraft, ids: readonly string[], pictureIndex: number): ScreenPickPayload | null {
  const picture = ids[pictureIndex];
  return typeof picture === "string" && picture ? { ...draft, picture } : null;
}

export type PointSupport = { ok: true } | { ok: false; reason: "insecure" | "unsupported" | "mobile" };

/** Whether this page can share a screen: a secure page (localhost or https) with getDisplayMedia, not a phone. */
export function pointSupport(env: {
  isSecureContext?: boolean;
  mediaDevices?: { getDisplayMedia?: unknown } | null;
  userAgent?: string;
}): PointSupport {
  if (/Android|iPhone|iPad|iPod/i.test(env.userAgent ?? "")) return { ok: false, reason: "mobile" };
  if (env.isSecureContext === false) return { ok: false, reason: "insecure" };
  if (typeof env.mediaDevices?.getDisplayMedia !== "function") return { ok: false, reason: "unsupported" };
  return { ok: true };
}

/** `pointSupport` for the page this runs in; unsupported when there is no window (server render, tests). */
export function currentPointSupport(): PointSupport {
  if (typeof window === "undefined" || typeof navigator === "undefined") return { ok: false, reason: "unsupported" };
  return pointSupport({ isSecureContext: window.isSecureContext, mediaDevices: navigator.mediaDevices, userAgent: navigator.userAgent });
}

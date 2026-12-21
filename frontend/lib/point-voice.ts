// Point and ask, voice: the pure parts. What the person says while they point is heard on this computer by the local
// speech model, and each word is tied to the stretch of the trail drawn when it was said.

import type { ScreenPickDraft } from "./point.ts";

export type HeardWord = { word: string; start: number; end: number };

type Said = NonNullable<ScreenPickDraft["said"]>;

const MAX_TEXT = 4_000;
const MAX_WORDS = 600;
const MAX_WORD = 64;
const MAX_MARKS = 8;
/** A word said this long after the trail ended is not about the trail. */
const AFTER_GRACE_MS = 400;

/** What the recorder can make, best first. Chrome and Edge give WebM, Safari gives MP4. */
const RECORDER_TYPES = [
  { mime: "audio/webm;codecs=opus", ext: "webm" },
  { mime: "audio/webm", ext: "webm" },
  { mime: "audio/mp4;codecs=mp4a.40.2", ext: "m4a" },
  { mime: "audio/mp4", ext: "m4a" },
  { mime: "audio/ogg;codecs=opus", ext: "ogg" },
] as const;

/** The first recording type this browser supports, with the file extension to name it by; null when it can record
 * but will not say (the recorder's own default is then used and named by what it reports). */
export function pickRecorderType(isSupported: ((mime: string) => boolean) | undefined): { mime: string; ext: string } | null {
  if (!isSupported) return null;
  for (const candidate of RECORDER_TYPES) {
    try {
      if (isSupported(candidate.mime)) return { mime: candidate.mime, ext: candidate.ext };
    } catch {
      // A browser that throws for a type does not support it.
    }
  }
  return null;
}

/** The extension for a recording whose type the recorder reported. */
export function extensionFor(mime: string): string {
  const type = mime.toLowerCase();
  if (type.includes("webm")) return "webm";
  if (type.includes("mp4") || type.includes("aac") || type.includes("m4a")) return "m4a";
  if (type.includes("ogg")) return "ogg";
  if (type.includes("wav")) return "wav";
  return "webm";
}

const TARGETS = new Set(["this", "that", "these", "those"]);
const PLACES = new Set(["here", "there"]);

/** The index of the last path point drawn at or before `ms` on the trail's clock (0 if it was said before). */
function indexAt(path: ReadonlyArray<readonly [number, number, number]>, ms: number): number {
  let index = 0;
  for (let i = 0; i < path.length; i += 1) {
    if (path[i][2] <= ms) index = i;
    else break;
  }
  return index;
}

/**
 * Ties spoken words to a trail.
 *
 * `words` are in seconds from the start of the recording. `offsetMs` is how long after the recording began the
 * gesture began (the trail's clock starts at its first point), so a word's time on the trail is its time minus the
 * offset. A spot has no path, so its words are not tied to anything.
 *
 * Pointing words ("this", "that", "here", "there") get the stretch of the trail drawn while they were said. Only
 * English pointing words are recognised; every other word is still kept and tied.
 */
export function tieWords(
  text: string,
  words: readonly HeardWord[],
  path: ReadonlyArray<readonly [number, number, number]> | undefined,
  offsetMs: number,
): Said | null {
  const spoken = text.replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);
  if (!spoken) return null;
  const trailEnd = path && path.length > 0 ? path[path.length - 1][2] : 0;
  const tied: NonNullable<Said["words"]> = [];
  const marks: Array<{ word: string; kind: "target" | "destination"; start: number; end: number }> = [];
  for (const heard of words.slice(0, MAX_WORDS)) {
    const word = heard.word.trim().slice(0, MAX_WORD);
    if (!word || !Number.isFinite(heard.start) || !Number.isFinite(heard.end)) continue;
    const start = Math.round(heard.start * 1000 - offsetMs);
    const end = Math.round(heard.end * 1000 - offsetMs);
    let at: number | null = null;
    if (path && path.length > 0 && start <= trailEnd + AFTER_GRACE_MS) at = indexAt(path, start);
    tied.push([word, start, end, at]);
    if (at !== null && path) {
      const plain = word.toLowerCase().replace(/[^\p{L}]/gu, "");
      const kind = TARGETS.has(plain) ? "target" : PLACES.has(plain) ? "destination" : null;
      if (kind) marks.push({ word, kind, start: at, end: Math.max(at, indexAt(path, end)) });
    }
  }
  const out: Said = { text: spoken };
  if (tied.length > 0) out.words = tied;
  const picked = marks.slice(0, MAX_MARKS);
  if (picked.length > 0) {
    // "move this here": the first pointing word is where it comes from when a place follows it.
    const hasPlace = picked.some((mark) => mark.kind === "destination");
    out.marks = picked.map((mark, i) => [mark.word, mark.kind === "target" && hasPlace && i === 0 ? "source" : mark.kind, mark.start, mark.end]);
  }
  return out;
}

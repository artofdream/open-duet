// Reads an answer aloud with the phone's own voice; nothing leaves the phone. One answer at a time.

import * as Speech from 'expo-speech';
import { useSyncExternalStore } from 'react';

let reading: string | null = null;
const listeners = new Set<() => void>();

function set(key: string | null) {
  reading = key;
  listeners.forEach((listener) => listener());
}

/** Markdown as it should be heard: no code blocks, link addresses or markers. */
export function speakable(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?(```|$)/g, ' Code block. ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, 'link')
    .replace(/^\s*\|?[\s:|-]+\|[\s:|-]*$/gm, '')
    .replace(/^\s*(#{1,6}|>|[-*+])\s+/gm, '')
    .replace(/[*`~]|__/g, '')
    .replace(/\|/g, ' ')
    .trim();
}

/** Pieces no longer than `limit`, cut after a sentence or at a space where there is one. */
export function chunks(text: string, limit: number): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const head = rest.slice(0, limit);
    const sentence = Math.max(head.lastIndexOf('. '), head.lastIndexOf('\n'));
    const cut = sentence > 0 ? sentence + 1 : head.lastIndexOf(' ') > 0 ? head.lastIndexOf(' ') : limit;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

export function stopReading() {
  if (reading === null) return;
  set(null);
  void Speech.stop();
}

export function toggleReading(key: string, markdown: string) {
  if (reading === key) return stopReading();
  stopReading();
  const limit = Math.min(Speech.maxSpeechInputLength || 4000, 4000);
  const parts = chunks(speakable(markdown), limit);
  if (!parts.length) return;
  set(key);
  const done = () => {
    if (reading === key) set(null);
  };
  parts.forEach((part, index) => Speech.speak(part, { onError: done, ...(index === parts.length - 1 ? { onDone: done } : {}) }));
}

export function useReading(key: string): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => reading === key,
  );
}

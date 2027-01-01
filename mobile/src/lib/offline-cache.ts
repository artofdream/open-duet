// The conversation list and the recently opened conversations, kept to read while the server cannot be reached.

import type { Agent } from './agents';
import type { Thread } from './api';
import { readStored, removeStored, writeStored } from './local-store';
import type { TranscriptItem } from './transcript';

export const MAX_SAVED_THREADS = 20;
export const MAX_SAVED_ITEMS = 200;

export type SavedList = { threads: Thread[]; agents: Agent[] };
export type SavedThread = { thread: Thread; items: TranscriptItem[] };

export function readSavedList(): SavedList | null {
  const value = readStored('list') as SavedList | null;
  return value && Array.isArray(value.threads) && Array.isArray(value.agents) ? value : null;
}

export function saveList(list: SavedList, generation?: number): void {
  writeStored('list', { threads: list.threads.slice(0, 100), agents: list.agents }, generation);
}

export function readSavedThread(threadId: number): SavedThread | null {
  const value = readStored(`thread-${threadId}`) as SavedThread | null;
  return value && value.thread?.id === threadId && Array.isArray(value.items) ? value : null;
}

/** Keeps the newest part of a conversation; the longest-unopened ones beyond the limit are removed. */
export function saveThread(saved: SavedThread, generation?: number): void {
  const id = saved.thread.id;
  writeStored(`thread-${id}`, { thread: saved.thread, items: saved.items.slice(-MAX_SAVED_ITEMS) }, generation);
  const stored = readStored('recent');
  const recent = [id, ...(Array.isArray(stored) ? stored.filter((other) => other !== id) : [])];
  recent.slice(MAX_SAVED_THREADS).forEach((old) => removeStored(`thread-${old}`));
  writeStored('recent', recent.slice(0, MAX_SAVED_THREADS), generation);
}

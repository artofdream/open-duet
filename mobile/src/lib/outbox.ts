// Messages written on this phone that the server has not confirmed. The server has no way to recognise a message
// sent twice, so one whose outcome is unknown is never sent again unless the person says so.

import { ApiError } from './api';
import { onStoreCleared, readStored, writeStored } from './local-store';
import type { TranscriptItem } from './transcript';

export type OutboxState = 'queued' | 'sending' | 'unknown' | 'failed';

export type OutboxItem = {
  id: string;
  threadId: number;
  text: string;
  attachmentIds: string[];
  state: OutboxState;
  error?: string;
  /** The newest event seen when it was sent; null when the conversation was not fully loaded then. */
  afterSeq: number | null;
};

let items: OutboxItem[] | null = null;
const listeners = new Set<() => void>();

function load(): OutboxItem[] {
  const stored = readStored('outbox');
  if (!Array.isArray(stored)) return [];
  return (stored as OutboxItem[])
    .filter((item) => item && typeof item.id === 'string' && typeof item.text === 'string' && Array.isArray(item.attachmentIds))
    // The app was closed while sending: it may or may not have arrived.
    .map((item) => (item.state === 'sending' ? { ...item, state: 'unknown' as const } : item));
}

export function getOutbox(): OutboxItem[] {
  items ??= load();
  return items;
}

export function subscribeOutbox(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function set(next: OutboxItem[], save = true): void {
  items = next;
  if (save) writeStored('outbox', next);
  listeners.forEach((listener) => listener());
}

export function addToOutbox(threadId: number, text: string, attachmentIds: string[]): OutboxItem {
  const item: OutboxItem = { id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, threadId, text, attachmentIds, state: 'queued', afterSeq: null };
  set([...getOutbox(), item]);
  return item;
}

export function updateOutbox(id: string, patch: Partial<OutboxItem>): void {
  if (getOutbox().some((item) => item.id === id)) set(getOutbox().map((item) => (item.id === id ? { ...item, ...patch } : item)));
}

export function removeFromOutbox(id: string): void {
  if (getOutbox().some((item) => item.id === id)) set(getOutbox().filter((item) => item.id !== id));
}

/** What a failed send means: the server did not take it for now, refused it, or may have taken it. */
export function sendFailure(error: unknown): 'later' | 'refused' | 'unknown' {
  if (!(error instanceof ApiError)) return 'unknown';
  if (error.status === 401 || error.errorCode === 'turn_running' || error.errorCode === 'engine_changed' || error.errorCode === 'workspace_unavailable') return 'later';
  if (error.status === 503) return 'refused';
  return error.status === 0 || error.status >= 500 ? 'unknown' : 'refused';
}

/** Whether a message of unknown outcome has since shown up in the conversation. */
export function arrived(item: OutboxItem, transcript: TranscriptItem[]): boolean {
  if (item.afterSeq === null) return false;
  const after = item.afterSeq;
  return transcript.some((row) => row.kind === 'user' && Number(row.key.slice(1)) > after && row.text === item.text);
}

onStoreCleared(() => set([], false));

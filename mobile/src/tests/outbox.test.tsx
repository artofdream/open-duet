import { act, renderHook } from '@testing-library/react-native';

import { ApiError } from '@/lib/api';
import { clearStored, storeGeneration } from '@/lib/local-store';
import { MAX_SAVED_ITEMS, MAX_SAVED_THREADS, readSavedThread, saveThread } from '@/lib/offline-cache';
import { getOutbox, sendFailure } from '@/lib/outbox';
import type { Connection } from '@/lib/sse';
import { emptyTranscript, type Transcript } from '@/lib/transcript';
import { useOutbox } from '@/lib/use-outbox';

const mockFiles = new Map<string, string>();

jest.mock('expo-file-system', () => {
  class Directory {
    path: string;
    constructor(...parts: (string | { path: string })[]) {
      this.path = parts.map((part) => (typeof part === 'string' ? part : part.path)).join('/');
    }
    get exists() {
      return [...mockFiles.keys()].some((key) => key.startsWith(`${this.path}/`));
    }
    create() {}
    delete() {
      [...mockFiles.keys()].filter((key) => key.startsWith(`${this.path}/`)).forEach((key) => mockFiles.delete(key));
    }
  }
  class File {
    path: string;
    constructor(folder: { path: string }, name: string) {
      this.path = `${folder.path}/${name}`;
    }
    get exists() {
      return mockFiles.has(this.path);
    }
    create() {
      mockFiles.set(this.path, '');
    }
    writeSync(content: string) {
      mockFiles.set(this.path, content);
    }
    textSync() {
      return mockFiles.get(this.path) ?? '';
    }
    delete() {
      mockFiles.delete(this.path);
    }
  }
  return { Directory, File, Paths: { document: 'documents' } };
});

const sendTurn = jest.fn();
const api = { sendTurn } as never;
const setError = jest.fn();

type Props = { connection: Connection; transcript: Transcript };
const at = (lastSeq: number, runningTurnId: number | null = null): Transcript => ({ ...emptyTranscript(), lastSeq, runningTurnId });
const open = (initialProps: Props) => renderHook((props: Props) => useOutbox({ api, threadId: 3, loaded: true, setError, ...props }), { initialProps });
const unreachable = new ApiError(0, 'unreachable', '');

beforeEach(() => {
  jest.clearAllMocks();
  clearStored();
  sendTurn.mockResolvedValue({ id: 1 });
});

it('holds messages written during an answer and sends them one turn at a time', async () => {
  const { result, rerender } = await open({ connection: 'live', transcript: at(5, 1) });
  await act(async () => void (await result.current.send('first')));
  await act(async () => void (await result.current.send('second')));
  expect(sendTurn).not.toHaveBeenCalled();

  await rerender({ connection: 'live', transcript: at(6) });
  expect(sendTurn.mock.calls).toEqual([[3, 'first', []]]);
  // The stream has not moved yet, so the second one waits.
  await rerender({ connection: 'live', transcript: at(6) });
  expect(sendTurn).toHaveBeenCalledTimes(1);

  await rerender({ connection: 'live', transcript: at(7, 2) });
  await rerender({ connection: 'live', transcript: at(9) });
  expect(sendTurn.mock.calls[1]).toEqual([3, 'second', []]);
  expect(result.current.outbox).toEqual([]);
});

it('keeps a message written offline and sends it once when the connection returns', async () => {
  const { result, rerender } = await open({ connection: 'reconnecting', transcript: at(5) });
  await act(async () => expect(await result.current.send('hello')).toBe(true));
  expect(sendTurn).not.toHaveBeenCalled();
  await rerender({ connection: 'live', transcript: at(5) });
  await rerender({ connection: 'live', transcript: at(5) });
  expect(sendTurn).toHaveBeenCalledTimes(1);
});

it('never re-sends a message of unknown outcome by itself, and drops it once it shows up', async () => {
  sendTurn.mockRejectedValueOnce(unreachable);
  const { result, rerender } = await open({ connection: 'live', transcript: at(5) });
  await act(async () => expect(await result.current.send('hello')).toBe(true));
  await rerender({ connection: 'reconnecting', transcript: at(5) });
  await rerender({ connection: 'live', transcript: at(5) });
  expect(sendTurn).toHaveBeenCalledTimes(1);
  expect(result.current.outbox[0].state).toBe('unknown');

  const items = [{ kind: 'user' as const, key: 'e6', turnId: 2, text: 'hello', attachments: [] }];
  await rerender({ connection: 'live', transcript: { ...at(6), items } });
  expect(result.current.outbox).toEqual([]);
});

it('sends an unknown one again only when asked', async () => {
  sendTurn.mockRejectedValueOnce(unreachable);
  const { result } = await open({ connection: 'live', transcript: at(5) });
  await act(async () => void (await result.current.send('hello')));
  await act(async () => result.current.retry(result.current.outbox[0].id));
  expect(sendTurn).toHaveBeenCalledTimes(2);
  expect(result.current.outbox).toEqual([]);
});

it('gives a refused message back to the box and keeps a busy one queued', async () => {
  const { result } = await open({ connection: 'live', transcript: at(5) });
  sendTurn.mockRejectedValueOnce(new ApiError(422, null, 'No.'));
  await act(async () => expect(await result.current.send('bad')).toBe(false));
  expect(setError).toHaveBeenLastCalledWith('No.');
  expect(result.current.outbox).toEqual([]);

  sendTurn.mockRejectedValueOnce(new ApiError(409, 'turn_running', ''));
  await act(async () => expect(await result.current.send('later')).toBe(true));
  expect(result.current.outbox[0].state).toBe('queued');
});

it('reads a message that was being sent when the app closed as unknown', () => {
  mockFiles.set('documents/offline/outbox.json', JSON.stringify([{ id: 'a', threadId: 3, text: 'x', attachmentIds: [], state: 'sending', afterSeq: 1 }]));
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fresh = require('@/lib/outbox') as typeof import('@/lib/outbox');
    expect(fresh.getOutbox()[0].state).toBe('unknown');
  });
});

it('treats only clear refusals as not sent', () => {
  expect(sendFailure(unreachable)).toBe('unknown');
  expect(sendFailure(new ApiError(504, null, ''))).toBe('unknown');
  expect(sendFailure(new ApiError(503, 'workspace_unavailable', ''))).toBe('later');
  expect(sendFailure(new ApiError(503, 'provider_unavailable', ''))).toBe('refused');
});

it('keeps a limited copy of recent conversations, all removed on sign-out', async () => {
  const thread = (id: number) => ({ id }) as never;
  const items = Array.from({ length: MAX_SAVED_ITEMS + 5 }, (_, n) => ({ kind: 'note' as const, key: `e${n}`, text: 'n' }));
  for (let id = 1; id <= MAX_SAVED_THREADS + 1; id++) saveThread({ thread: thread(id), items });
  expect(readSavedThread(1)).toBeNull();
  expect(readSavedThread(2)?.items).toHaveLength(MAX_SAVED_ITEMS);

  const { result } = await open({ connection: 'reconnecting', transcript: at(0) });
  await act(async () => void (await result.current.send('private')));
  const before = storeGeneration();
  await act(async () => clearStored());
  expect(mockFiles.size).toBe(0);
  expect(getOutbox()).toEqual([]);
  // A write that was on its way when the person signed out is dropped.
  saveThread({ thread: thread(9), items }, before);
  expect(readSavedThread(9)).toBeNull();
});

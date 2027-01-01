// Sends a conversation's messages in order: at once when the server is free, otherwise when the running answer ends
// or the connection returns. Messages are only sent while the conversation is open on the phone.

import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';

import { describeApiError, type Api } from './api';
import { addToOutbox, arrived, getOutbox, removeFromOutbox, sendFailure, subscribeOutbox, updateOutbox } from './outbox';
import type { Connection } from './sse';
import type { Transcript } from './transcript';

type Args = {
  api: Api | null;
  threadId: number | null;
  connection: Connection;
  loaded: boolean;
  transcript: Transcript;
  setError: (message: string | null) => void;
};

export function useOutbox({ api, threadId, connection, loaded, transcript, setError }: Args) {
  const all = useSyncExternalStore(subscribeOutbox, getOutbox);
  const outbox = useMemo(() => all.filter((item) => item.threadId === threadId), [all, threadId]);
  const running = transcript.runningTurnId !== null;
  // After a send, the next one waits until the stream shows something newer, so it cannot race the turn it started.
  const gate = useRef(-1);
  const latest = useRef({ lastSeq: transcript.lastSeq, loaded });
  useEffect(() => {
    latest.current = { lastSeq: transcript.lastSeq, loaded };
  }, [transcript.lastSeq, loaded]);

  // Claims the message before the first await, so no other screen can send it too.
  const attempt = useCallback(
    async (id: string): Promise<'sent' | 'later' | 'unknown' | { refused: string }> => {
      const item = getOutbox().find((other) => other.id === id);
      if (!api || !item || item.state !== 'queued') return 'later';
      gate.current = latest.current.lastSeq;
      updateOutbox(id, { state: 'sending', error: undefined, afterSeq: latest.current.loaded ? latest.current.lastSeq : null });
      try {
        await api.sendTurn(item.threadId, item.text, item.attachmentIds);
        removeFromOutbox(id);
        setError(null);
        return 'sent';
      } catch (err) {
        const failure = sendFailure(err);
        if (failure === 'refused') return { refused: describeApiError(err) };
        updateOutbox(id, { state: failure === 'later' ? 'queued' : 'unknown' });
        return failure;
      }
    },
    [api, setError],
  );

  /** True once the message is sent or safely kept; false when the server refused it, so it stays in the box. */
  const send = useCallback(
    async (text: string, attachmentIds: string[] = []): Promise<boolean> => {
      if (!api || !threadId) return false;
      const behind = getOutbox().some((item) => item.threadId === threadId);
      const item = addToOutbox(threadId, text, attachmentIds);
      if (running || behind || connection === 'reconnecting') {
        setError(null);
        return true;
      }
      const result = await attempt(item.id);
      if (typeof result !== 'object') return true;
      removeFromOutbox(item.id);
      setError(result.refused);
      return false;
    },
    [api, threadId, running, connection, attempt, setError],
  );

  const head = outbox[0];
  useEffect(() => {
    if (connection !== 'live' && connection !== 'polling') {
      gate.current = -1;
      return;
    }
    if (!head || head.state !== 'queued' || running || !loaded || transcript.lastSeq <= gate.current) return;
    void attempt(head.id).then((result) => {
      if (typeof result === 'object') updateOutbox(head.id, { state: 'failed', error: result.refused });
    });
  }, [head, connection, running, loaded, transcript.lastSeq, attempt]);

  useEffect(() => {
    outbox.filter((item) => item.state === 'unknown' && arrived(item, transcript.items)).forEach((item) => removeFromOutbox(item.id));
  }, [outbox, transcript.items]);

  const retry = useCallback((id: string) => {
    gate.current = -1;
    updateOutbox(id, { state: 'queued', error: undefined });
  }, []);

  return { outbox, send, retry, discard: removeFromOutbox };
}

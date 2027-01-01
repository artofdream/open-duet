import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { AppState } from 'react-native';

import { describeApiError, type Thread, type ThreadEvent } from './api';
import { attachmentProblem, MAX_ATTACHMENTS, type Attachment } from './attachments';
import { useAuth } from './auth-context';
import { storeGeneration } from './local-store';
import { readSavedThread, saveThread } from './offline-cache';
import { useRevoked } from './use-revoked';
import { useWorkspace } from './workspace-context';
import { pickFiles, pickPhotos } from './pick-attachments';
import { followThread, type Connection } from './sse';
import { applyEvents, emptyTranscript } from './transcript';
import { useApi } from './use-api';
import { useOutbox } from './use-outbox';

// Events are applied in small batches: opening a long conversation replays every stored event.
const FLUSH_MS = 40;

export function useThread(threadId: number | null) {
  const api = useApi();
  const { state } = useAuth();
  const revoked = useRevoked();
  const { unavailable } = useWorkspace();
  const [transcript, dispatch] = useReducer(applyEvents, undefined, emptyTranscript);
  const [thread, setThread] = useState<Thread | null>(null);
  const [connection, setConnection] = useState<Connection>('connecting');
  const [error, setError] = useState<string | null>(null);
  const [restart, setRestart] = useState(0);
  const lastSeq = useRef(0);
  useEffect(() => {
    lastSeq.current = transcript.lastSeq;
  }, [transcript.lastSeq]);

  const server = state.status === 'paired' ? state.server : null;
  const token = state.status === 'paired' ? state.token : null;

  // Read when the conversation opens; shown until the stream has caught up.
  const saved = useMemo(() => (threadId ? readSavedThread(threadId) : null), [threadId]);
  const loadError = useRef<string | null>(null);
  // A conversation opened while offline is read again once the server answers.
  const missing = thread === null && (connection === 'live' || connection === 'polling');

  // The conversation's title and how many events it has, so the screen knows when it has caught up.
  useEffect(() => {
    if (!api || !threadId) return;
    let cancelled = false;
    api
      .getThread(threadId)
      .then((detail) => {
        if (cancelled) return;
        setThread(detail);
        const earlier = loadError.current;
        if (earlier) setError((current) => (current === earlier ? null : current));
      })
      .catch((err) => {
        if (cancelled) return;
        loadError.current = describeApiError(err);
        setError(loadError.current);
      });
    return () => {
      cancelled = true;
    };
  }, [api, threadId, restart, missing]);

  // Follow the stream; start over when the app comes back to the foreground, since the OS may have
  // closed the connection while it was away.
  useEffect(() => {
    if (!server || !token || !threadId) return;
    const controller = new AbortController();
    let queue: ThreadEvent[] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      timer = null;
      const events = queue;
      queue = [];
      if (events.length) dispatch(events);
    };
    void followThread({
      session: { server, token },
      threadId,
      after: lastSeq.current,
      signal: controller.signal,
      onEvents: (events) => {
        queue.push(...events);
        if (!timer) timer = setTimeout(flush, FLUSH_MS);
      },
      onConnection: setConnection,
      onRevoked: revoked,
      onUnavailable: unavailable,
    });
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [server, token, threadId, restart, revoked, unavailable]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'active') setRestart((n) => n + 1);
    });
    return () => subscription.remove();
  }, []);

  // Opens a picker and uploads what was chosen. Files that are refused are named; the rest still attach.
  const attach = useCallback(
    async (kind: 'photo' | 'file', room: number): Promise<Attachment[]> => {
      if (!api || !threadId || room <= 0) return [];
      const added: Attachment[] = [];
      const problems: string[] = [];
      try {
        const picked = await (kind === 'photo' ? pickPhotos(Math.min(room, MAX_ATTACHMENTS)) : pickFiles(Math.min(room, MAX_ATTACHMENTS)));
        for (const file of picked) {
          const problem = attachmentProblem(file.name, file.mime, file.size);
          if (problem) {
            problems.push(problem);
            continue;
          }
          try {
            added.push(await api.uploadAttachment(threadId, { name: file.name, mime: file.mime, bytes: await file.read() }));
          } catch (err) {
            problems.push(`${file.name}: ${describeApiError(err)}`);
          }
        }
      } catch {
        problems.push('Could not open your files.');
      }
      setError(problems.length ? problems.join(' ') : null);
      return added;
    },
    [api, threadId],
  );

  const attachmentSource = useCallback((attachmentId: string) => (api && threadId ? api.attachmentSource(threadId, attachmentId) : undefined), [api, threadId]);

  const stop = useCallback(async () => {
    if (!api || !threadId) return;
    try {
      await api.stopTurn(threadId);
      setError(null);
    } catch (err) {
      setError(describeApiError(err));
    }
  }, [api, threadId]);

  const answerApproval = useCallback(
    async (approvalId: string, decision: 'allow' | 'deny'): Promise<boolean> => {
      if (!api || !threadId) return false;
      try {
        await api.answerApproval(threadId, approvalId, decision);
        setError(null);
        return true;
      } catch (err) {
        setError(describeApiError(err));
        return false;
      }
    },
    [api, threadId],
  );

  const decideTeamSetup = useCallback(
    async (requestId: string, version: number, decision: 'approve' | 'decline'): Promise<string | null> => {
      if (!api) return 'Could not reach your server.';
      try {
        await api.decideTeamSetup(requestId, version, decision);
        return null;
      } catch (err) {
        return describeApiError(err);
      }
    },
    [api],
  );

  const updateModel = useCallback(
    async (options: { model?: string | null; effort?: string | null }): Promise<boolean> => {
      if (!api || !threadId) return false;
      try {
        const updated = await api.updateThread(threadId, options);
        setThread(updated);
        setError(null);
        return true;
      } catch (err) {
        setError(describeApiError(err));
        return false;
      }
    },
    [api, threadId],
  );

  const loaded = threadId ? (thread !== null && transcript.lastSeq >= thread.last_seq) : true;

  const { outbox, send, retry, discard } = useOutbox({ api, threadId, connection, loaded, transcript, setError });

  useEffect(() => {
    if (!threadId || !thread || thread.id !== threadId || !loaded || transcript.items.length === 0) return;
    const generation = storeGeneration();
    const timer = setTimeout(() => saveThread({ thread, items: transcript.items }, generation), 500);
    return () => clearTimeout(timer);
  }, [threadId, thread, loaded, transcript.items]);

  const fromSaved = !loaded && saved !== null;

  return {
    transcript: !threadId ? emptyTranscript() : fromSaved ? { ...transcript, items: saved.items, typing: null } : transcript,
    /** True while what is shown is the copy kept on the phone. */
    fromSaved,
    outbox,
    retrySend: retry,
    discardSend: discard,
    thread: thread ?? saved?.thread ?? null,
    setThread,
    connection: threadId ? connection : 'connected',
    error,
    loaded,
    running: threadId ? transcript.runningTurnId !== null : false,
    send,
    attach,
    attachmentSource,
    stop,
    answerApproval,
    decideTeamSetup,
    updateModel,
  };
}

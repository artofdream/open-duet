"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { InboxRow } from "@/lib/inbox";
import { readInboxRow, unreadInboxRow } from "@/lib/inbox-store";

export const READ_AFTER_MS = 2_000;

const isWindowActive = () =>
  typeof document !== "undefined" &&
  document.visibilityState !== "hidden" &&
  document.hasFocus();

/** Holds the opened inbox item in place until user selects another, auto-marking
 * unread items read after 2 seconds of active window viewing with 1-click Undo. */
export function useInboxHold(rows: readonly InboxRow[], readingId: string | null) {
  const [undoState, setUndoState] = useState<{ forId: string | null; undoId: string | null }>({
    forId: null,
    undoId: null,
  });
  const currentRow = readingId ? rows.find((r) => r.id === readingId) : undefined;
  const latest = useRef<{ row: InboxRow | undefined }>({ row: undefined });

  useEffect(() => {
    latest.current = { row: currentRow };
  }, [currentRow]);

  const unreadId = currentRow?.unread ? currentRow.id : null;
  const markedUndoId = undoState.forId === readingId ? undoState.undoId : null;

  useEffect(() => {
    if (!unreadId) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    const start = () => {
      stop();
      if (!isWindowActive()) return;
      timer = setTimeout(() => {
        const target = latest.current.row;
        if (target?.id === unreadId && target.unread) {
          void readInboxRow(target);
          setUndoState({ forId: readingId, undoId: target.id });
        }
      }, READ_AFTER_MS);
    };
    start();
    window.addEventListener("focus", start);
    window.addEventListener("blur", stop);
    document.addEventListener("visibilitychange", start);
    return () => {
      stop();
      window.removeEventListener("focus", start);
      window.removeEventListener("blur", stop);
      document.removeEventListener("visibilitychange", start);
    };
  }, [unreadId, readingId]);

  const undoRead = useCallback(() => {
    if (!markedUndoId) return;
    void unreadInboxRow(markedUndoId);
    setUndoState({ forId: null, undoId: null });
  }, [markedUndoId]);

  return {
    markedUndoId,
    undoRead,
    clearUndo: () => setUndoState({ forId: null, undoId: null }),
  };
}

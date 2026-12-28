"use client";

import { useState } from "react";
import {
  ALLOW_DRAFTS_BUTTON, gapsLine, SAVE_DRAFT_BUTTON, SAVE_TOO_LONG, saveDraftMessage, sourcesLine, SUGGEST_AGAIN_BUTTON, SUGGESTION_HINT, SUGGESTION_STALE, SUGGESTION_TEXT, suggestionFolded,
  type Suggestion, type SuggestionView,
} from "@/lib/support-tickets";

const BUTTON = "cursor-pointer rounded-field border border-line px-2.5 py-1 text-xs font-medium hover:bg-hover disabled:cursor-not-allowed disabled:opacity-60";

// The 'Suggested reply' card under a ticket's conversation. The agent wrote it from the saved answers, the reference sources and the thread; nothing is
// sent. The owner can ignore it, ask for changes in the chat below, copy it, or save it as a Gmail draft (the agent does that, after the owner's approval).
export function SuggestedReplyCard({ view, suggestion, mayDraft, busy, queued, connected, problem, onSaveDraft, onAllowDrafts, onCopy, onDismiss, onRetry }: {
  view: Exclude<SuggestionView, "hidden">; suggestion: Suggestion | null; mayDraft: boolean; busy: boolean; queued: boolean;   // a 'Suggest again' click is waiting for another run
  connected: string | null; problem: string | null;   // what a new suggestion would look in; why the last 'Suggest again' started nothing
  onSaveDraft: (message: string) => void; onAllowDrafts: () => void; onCopy: (text: string) => Promise<boolean>; onDismiss: () => void; onRetry: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const body = view === "ready" && suggestion ? suggestion.text : "";
  const folded = suggestionFolded(body);
  const sources = suggestion && view === "ready" ? sourcesLine(suggestion.sources) : null;
  const gaps = suggestion && view === "ready" ? gapsLine(suggestion.gaps) : null;

  const save = () => {
    const message = saveDraftMessage(body);
    if (message === null) { setNote(SAVE_TOO_LONG); return; }
    setNote(null);
    onSaveDraft(message);
  };
  const copy = async () => { setNote((await onCopy(body)) ? "Copied." : "Could not copy."); };

  return (
    <section aria-label="Suggested reply" className="space-y-2 rounded-field border border-line p-3">
      <h4 className="text-xs font-semibold uppercase tracking-wide text-muted">Suggested reply</h4>
      {view !== "ready" && (
        <p className="text-xs text-muted" role="status" aria-live="polite">{SUGGESTION_TEXT[view]}</p>
      )}
      {view === "failed" && <button type="button" className={BUTTON} onClick={onRetry}>Try again</button>}
      {(view === "dismissed" || view === "limit") && <button type="button" className={BUTTON} onClick={onRetry}>{SUGGEST_AGAIN_BUTTON}</button>}
      {view === "ready" && (
        <>
          {suggestion?.stale && <p className="text-xs text-muted">{SUGGESTION_STALE}</p>}
          <div className={`rounded-field bg-inset p-2 ${folded && !expanded ? "" : "max-h-72 overflow-y-auto"}`}>
            <p className={`whitespace-pre-wrap break-words text-sm ${folded && !expanded ? "line-clamp-4" : ""}`}>{body}</p>
          </div>
          {folded && <button type="button" className="cursor-pointer text-xs font-medium text-accent hover:underline" onClick={() => setExpanded((v) => !v)}>{expanded ? "Show less" : "Show more"}</button>}
          {sources && <p className="text-xs text-muted">{sources}</p>}
          {gaps && <p className="text-xs text-muted">{gaps}</p>}
          <div className="flex flex-wrap items-center gap-2">
            {mayDraft
              ? <button type="button" className={BUTTON} disabled={busy} onClick={save}>{SAVE_DRAFT_BUTTON}</button>
              : <button type="button" className={BUTTON} disabled={busy} onClick={onAllowDrafts}>{ALLOW_DRAFTS_BUTTON}</button>}
            <button type="button" className={BUTTON} onClick={() => void copy()}>Copy</button>
            <button type="button" className={BUTTON} disabled={busy || queued} onClick={onRetry}>{SUGGEST_AGAIN_BUTTON}</button>
            <button type="button" className={`${BUTTON} text-muted`} onClick={onDismiss}>Not useful</button>
          </div>
          {connected && <p className="text-xs text-muted">{connected}</p>}
          {note && <p role="status" className="text-xs text-muted">{note}</p>}
          <p className="text-xs text-muted">{SUGGESTION_HINT} Nothing is sent; a draft waits in Gmail for you.</p>
        </>
      )}
      {problem && <p role="status" className="text-xs text-muted">{problem}</p>}
    </section>
  );
}

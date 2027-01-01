"use client";

import { useEffect, useRef, useState } from "react";
import { api, ApiError } from "@/lib/api";
import { markResumed, settingContinueText, wasResumed } from "@/lib/app-connection";
import {
  DRAFTS_ALLOW, DRAFTS_DECLINE, DRAFTS_DECLINE_MESSAGE, DRAFTS_DECLINED_TEXT, DRAFTS_OFFER, DRAFTS_OTHER_NOTE, draftsDoneText, draftsOfferTitle,
} from "@/lib/gmail-drafts";

const BUTTON = "cursor-pointer rounded-md border border-line px-2 py-1 text-[11px] font-medium hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50";

// An agent asked, in the chat, to save reply drafts in Gmail. The agent changes nothing: the owner's click calls the owner-only route that
// raises this agent's Gmail level (and only that), then the agent is asked to try the draft again. "Not now" changes nothing.
export function GmailDraftsCard({ requestId, agentId, agentName, reason, onContinue, onDone, sendDisabled = false, canContinue = true }: {
  requestId: string; agentId: number; agentName: string; reason?: string;
  onContinue?: (message: string) => Promise<boolean>;
  onDone?: (allowed: boolean) => void;
  sendDisabled?: boolean;
  canContinue?: boolean;
}) {
  const declinedKey = `${requestId}:declined`;
  const storage = typeof window === "undefined" ? null : window.localStorage;
  const [state, setState] = useState<"ask" | "allowed" | "declined">(() => (wasResumed(declinedKey, storage) ? "declined" : wasResumed(requestId, storage) ? "allowed" : "ask"));
  const [sent, setSent] = useState(() => wasResumed(requestId, storage) || wasResumed(declinedKey, storage));
  const [busy, setBusy] = useState<"allow" | "decline" | "continue" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const live = useRef(true);
  const sending = useRef(false);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const proceed = async (message: string, key: string) => {
    if (!onContinue || sending.current) return false;
    sending.current = true;
    setBusy("continue"); setError(null);
    try {
      const ok = await onContinue(message);
      if (ok) { markResumed(key, storage); if (live.current) setSent(true); }
      else if (live.current) setError("Could not send that now. Press the button again to try.");
      return ok;
    } finally { sending.current = false; if (live.current) setBusy(null); }
  };

  const allow = async () => {
    setBusy("allow"); setError(null);
    try {
      await api.allowGmailDrafts(agentId);
      if (!live.current) return;
      setState("allowed"); onDone?.(true);
      if (canContinue) await proceed(settingContinueText("gmail_drafts"), requestId);
    } catch (err) {
      if (live.current) setError(err instanceof ApiError ? err.message : "Could not allow drafts.");
    } finally { if (live.current) setBusy((now) => (now === "allow" ? null : now)); }
  };

  const decline = async () => {
    setState("declined"); onDone?.(false);
    if (canContinue) await proceed(DRAFTS_DECLINE_MESSAGE, declinedKey);
  };

  return (
    <article className="space-y-2 rounded-field border border-line p-3 text-sm" aria-label="Allow Gmail drafts">
      <p><strong>{draftsOfferTitle(agentName)}</strong></p>
      {reason && <p className="text-muted">{reason}</p>}
      {state === "ask" && <>
        <p className="text-xs leading-5 text-muted">{DRAFTS_OFFER} {DRAFTS_OTHER_NOTE}</p>
        <div className="flex gap-2">
          <button type="button" className={BUTTON} disabled={busy !== null || sendDisabled} onClick={() => void allow()}>{busy === "allow" ? "Allowing…" : DRAFTS_ALLOW}</button>
          <button type="button" className={BUTTON} disabled={busy !== null || sendDisabled} onClick={() => void decline()}>{DRAFTS_DECLINE}</button>
        </div>
      </>}
      {state === "allowed" && <p>{draftsDoneText(sent)}</p>}
      {state === "declined" && <p>{DRAFTS_DECLINED_TEXT}</p>}
      {state === "allowed" && !sent && onContinue && canContinue && (
        <button type="button" className={BUTTON} disabled={busy !== null || sendDisabled} onClick={() => void proceed(settingContinueText("gmail_drafts"), requestId)}>Continue</button>
      )}
      {error && <p role="alert" className="text-danger">{error}</p>}
    </article>
  );
}

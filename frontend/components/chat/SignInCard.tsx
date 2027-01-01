"use client";

import { useRef, useState } from "react";
import { api } from "@/lib/api";
import { markResumed, wasResumed } from "@/lib/app-connection";
import type { TranscriptItem } from "@/lib/transcript";

const BUTTON = "cursor-pointer rounded-md border border-line px-2 py-1 text-[11px] font-medium hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50";

export type SignInPlace = "browser" | "computer" | "chrome";

const WHERE: Record<SignInPlace, string> = {
  browser: "Open the sign-in window, press Take over, sign in, then press I've signed in.",
  computer: "Open the screen, take control, sign in, then hand control back.",
  chrome: "Sign in on that site in your own Chrome tab.",
};

// An agent met a login page. The person signs in themselves; nothing typed there goes through the chat or the model.
export function SignInCard({ item, onOpen, onContinue, sendDisabled = false }: {
  item: Extract<TranscriptItem, { kind: "sign_in" }>;
  onOpen?: (place: SignInPlace) => void;
  onContinue?: (message: string) => Promise<boolean>;
  sendDisabled?: boolean;
}) {
  const who = item.agentName || `Agent ${item.agentId}`;
  const storage = typeof window === "undefined" ? null : window.localStorage;
  const [sent, setSent] = useState(() => wasResumed(item.requestId, storage));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sending = useRef(false);

  const open = async () => {
    setBusy(true); setError(null);
    try {
      if (item.place === "browser") await api.openSignInBrowser(item.agentId, item.site);
      onOpen?.(item.place);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not open the sign-in window.");
    } finally { setBusy(false); }
  };

  const proceed = async () => {
    if (!onContinue || sent || sending.current) return;
    sending.current = true;
    setBusy(true); setError(null);
    try {
      if (await onContinue(`I signed in to ${item.host}. Please continue.`)) { markResumed(item.requestId, storage); setSent(true); }
      else setError("Could not send that now. Try again.");
    } finally { sending.current = false; setBusy(false); }
  };

  return (
    <article className="space-y-2 rounded-field border border-line p-3 text-sm" aria-label="Sign in needed">
      <p><strong>{who} needs you to sign in to {item.host}</strong></p>
      {item.reason && <p className="text-muted">{item.reason}</p>}
      {sent ? <p>{who} was asked to continue.</p> : <>
        <p className="text-xs leading-5 text-muted">
          {WHERE[item.place]} Type your password only on the site, never in this chat. {who} can use the signed-in site afterwards.
        </p>
        <div className="flex flex-wrap gap-2">
          {item.place !== "chrome" && onOpen && (
            <button type="button" className={BUTTON} disabled={busy} onClick={() => void open()}>
              {item.place === "browser" ? "Open sign-in window" : "Open screen"}
            </button>
          )}
          {onContinue && (
            <button type="button" className={BUTTON} disabled={busy || sendDisabled} onClick={() => void proceed()}>
              I&apos;ve signed in
            </button>
          )}
        </div>
      </>}
      {error && <p role="alert" className="text-danger">{error}</p>}
    </article>
  );
}

"use client";

import { useEffect, useRef, useState } from "react";
import { api, ApiError } from "@/lib/api";
import { markResumed, MUAPI_NEEDS, settingContinueText, wasResumed } from "@/lib/app-connection";

const BUTTON = "cursor-pointer rounded-md border border-line px-2 py-1 text-[11px] font-medium hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50";
const LINK = "underline underline-offset-2 hover:opacity-80";

// An agent asked, in the chat, for MuAPI. The key is typed here and goes straight to the owner-only route, never into
// the conversation; the click also allows this one agent the tools listed. Then the agent is asked to carry on.
export function MuapiConnectCard({ requestId, agentId, agentName, reason, needs, tools, onContinue, sendDisabled = false, canContinue = true }: {
  requestId: string; agentId: number; agentName: string; reason?: string; needs: string[]; tools: string[];
  onContinue?: (message: string) => Promise<boolean>;
  sendDisabled?: boolean;
  canContinue?: boolean;
}) {
  const storage = typeof window === "undefined" ? null : window.localStorage;
  const who = agentName.trim() || `Agent ${agentId}`;
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [key, setKey] = useState("");
  const [allowed, setAllowed] = useState(() => wasResumed(requestId, storage));
  const [sent, setSent] = useState(() => wasResumed(requestId, storage));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sending = useRef(false);

  useEffect(() => {
    let alive = true;
    api.getMuapiIntegration()
      .then((status) => alive && setConfigured(status.configured))
      .catch((err) => alive && setError(err instanceof ApiError ? err.message : "Could not check MuAPI."));
    return () => { alive = false; };
  }, []);

  const proceed = async () => {
    if (!onContinue || !canContinue || sending.current) return;
    sending.current = true;
    try {
      if (await onContinue(settingContinueText("muapi"))) { markResumed(requestId, storage); setSent(true); }
      else setError("Could not send that now. Press Continue to try again.");
    } finally { sending.current = false; }
  };

  const allow = async () => {
    setBusy(true); setError(null);
    try {
      if (!configured) {
        await api.saveMuapiIntegration(key.trim());
        setKey(""); setConfigured(true);
      }
      // Saving grants replaces the list, so keep what the agent already had.
      const current = (await api.getMuapiAgentGrants(agentId)).tool_names;
      await api.setMuapiAgentGrants(agentId, [...new Set([...current, ...tools])]);
      setAllowed(true);
      await proceed();
    } catch (err) {
      setError(err instanceof ApiError ? err.message || "Could not connect MuAPI." : "Could not connect MuAPI.");
    } finally { setBusy(false); }
  };

  return (
    <article className="space-y-2 rounded-field border border-line p-3 text-sm" aria-label="Connect MuAPI">
      <p><strong>{who} would like to use MuAPI</strong></p>
      {reason && <p className="text-muted">{reason}</p>}
      {!allowed && <>
        <ul className="list-disc space-y-1 pl-4 text-xs leading-5 text-muted">
          {needs.map((need) => MUAPI_NEEDS[need] && <li key={need}>{MUAPI_NEEDS[need]}</li>)}
        </ul>
        {configured === false && (
          <label className="block text-xs font-medium">
            MuAPI API key
            <input type="password" autoComplete="off" value={key} disabled={busy} onChange={(event) => { setKey(event.target.value); setError(null); }}
              className="mt-1 w-full rounded-field border border-line bg-surface px-2 py-1 text-sm" />
            <span className="mt-1 block font-normal text-muted">
              Get one at <a className={LINK} href="https://muapi.ai/access-keys" target="_blank" rel="noopener noreferrer">muapi.ai/access-keys</a>. It is stored encrypted and is not sent to the agent.
            </span>
          </label>
        )}
        {needs.includes("posting") && (
          <p className="text-xs text-muted">
            Connect your social accounts on <a className={LINK} href="https://muapi.ai" target="_blank" rel="noopener noreferrer">muapi.ai</a>; this app does not sign in to them.
          </p>
        )}
        <button type="button" className={BUTTON} disabled={busy || sendDisabled || configured === null || tools.length === 0 || (!configured && !key.trim())} onClick={() => void allow()}>
          {busy ? "Connecting…" : configured ? "Allow" : "Connect and allow"}
        </button>
      </>}
      {allowed && <p>MuAPI is connected and allowed for {who}.{sent ? ` ${who} was asked to continue.` : ""}</p>}
      {allowed && !sent && onContinue && canContinue && (
        <button type="button" className={BUTTON} disabled={sendDisabled} onClick={() => void proceed()}>Continue</button>
      )}
      {error && <p role="alert" className="text-danger">{error}</p>}
    </article>
  );
}

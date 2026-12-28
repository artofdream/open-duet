"use client";

import { useEffect, useRef, useState } from "react";
import { api, ApiError } from "@/lib/api";
import { markResumed, settingContinueText, wasResumed } from "@/lib/app-connection";
import { OFFER_DETAIL, OFFER_SHORT, SEARCH_HELP, cleanQuery } from "@/lib/history-learning";
import type { TranscriptItem } from "@/lib/transcript";
import { GmailDraftsCard } from "./GmailDraftsCard";
import { MuapiConnectCard } from "./MuapiConnectCard";

const BUTTON = "cursor-pointer rounded-md border border-line px-2 py-1 text-[11px] font-medium hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50";
const fail = (err: unknown, fallback: string) => (err instanceof ApiError ? err.message : fallback);

// An agent asked, in the chat, for one setting to be switched on. The agent changes nothing: the person's click here
// calls the same owner-only route as the settings page, then asks the agent to carry on.
function HistoryLearningCard({ item, threadId, onContinue, sendDisabled = false }: {
  item: Extract<TranscriptItem, { kind: "setting_request" }>;
  threadId?: number | null;
  onContinue?: (message: string) => Promise<boolean>;
  sendDisabled?: boolean;
}) {
  const who = item.agentName || `Agent ${item.agentId}`;
  const storage = typeof window === "undefined" ? null : window.localStorage;
  const [query, setQuery] = useState("label:support");
  const [done, setDone] = useState(false);
  const [sent, setSent] = useState(() => wasResumed(item.requestId, storage));
  const [busy, setBusy] = useState<"allow" | "continue" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [auto, setAuto] = useState(false);
  const sending = useRef(false);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const allow = async () => {
    const clean = cleanQuery(query);
    if (clean === null) { setError("Add the Gmail label or search that finds your support mail."); return; }
    setBusy("allow"); setError(null);
    try {
      const agent = (await api.listAgents()).find((candidate) => candidate.id === item.agentId);
      if (!agent) throw new Error("That agent is no longer here.");
      const ids = agent.connector_account_scopes?.gmail ?? [];
      if (ids.length === 0) throw new Error("Allow this agent to use Gmail first.");
      for (const id of ids) await api.updateHistoryLearning(agent.id, id, { enabled: true, query: clean });
      if (live.current) { setDone(true); setAuto(true); }
    } catch (err) { if (live.current) setError(fail(err, err instanceof Error ? err.message : "Could not turn it on.")); }
    finally { if (live.current) setBusy(null); }
  };

  const proceed = async () => {
    if (!onContinue || sent || sending.current) return;
    sending.current = true;
    setBusy("continue"); setError(null);
    try {
      if (await onContinue(settingContinueText(item.setting))) { markResumed(item.requestId, storage); if (live.current) setSent(true); }
      else if (live.current) setError("Could not send that now. Press Continue to try again.");
    } finally { sending.current = false; if (live.current) { setBusy(null); setAuto(false); } }
  };

  useEffect(() => {
    if (auto && !sent && !sendDisabled && onContinue && threadId != null) void proceed();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auto, sent, sendDisabled]);

  return (
    <article className="space-y-2 rounded-field border border-line p-3 text-sm" aria-label="Learn from past replies">
      <p><strong>{who} would like to learn from your past replies</strong></p>
      {item.reason && <p className="text-muted">{item.reason}</p>}
      {!done && !sent && <>
        <p className="text-xs text-muted">{OFFER_SHORT} Nothing is used until you accept what it learns.</p>
        <label className="block text-xs font-medium">
          Gmail label or search for your support mail
          <input className={`mt-1 w-full rounded-field border bg-surface px-2 py-1 text-sm ${error ? "border-danger" : "border-line"}`} value={query} maxLength={200}
            disabled={busy !== null} placeholder="label:support" onChange={(event) => { setQuery(event.target.value); setError(null); }} />
        </label>
        <p className="text-xs leading-5 text-muted">{SEARCH_HELP} {OFFER_DETAIL}</p>
        <button type="button" className={BUTTON} disabled={busy !== null || cleanQuery(query) === null} onClick={() => void allow()}>
          {busy === "allow" ? "Saving…" : "Turn on"}
        </button>
      </>}
      {(done || sent) && <p>Learning from past replies is on.{sent ? ` ${who} was asked to continue.` : ""}</p>}
      {done && onContinue && threadId != null && !sent && (
        <button type="button" className={BUTTON} disabled={busy !== null || sendDisabled} onClick={() => void proceed()}>Continue</button>
      )}
      {error && <p role="alert" className="text-danger">{error}</p>}
    </article>
  );
}

// Which card a setting request shows: the Gmail drafts card has its own file; the history learning card is the one above.
export function SettingRequestCard(props: Parameters<typeof HistoryLearningCard>[0]) {
  const { item, onContinue, sendDisabled, threadId } = props;
  if (item.setting === "gmail_drafts") {
    return <GmailDraftsCard requestId={item.requestId} agentId={item.agentId} agentName={item.agentName} reason={item.reason}
      onContinue={onContinue} sendDisabled={sendDisabled} canContinue={threadId != null} />;
  }
  if (item.setting === "muapi") {
    return <MuapiConnectCard requestId={item.requestId} agentId={item.agentId} agentName={item.agentName} reason={item.reason}
      needs={item.needs ?? []} tools={item.tools ?? []} onContinue={onContinue} sendDisabled={sendDisabled} canContinue={threadId != null} />;
  }
  return <HistoryLearningCard {...props} />;
}

"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { api, ApiError } from "@/lib/api";
import { RECOMMENDED_START, START_PRESETS, continueText, isSupportWorker, markResumed, readGrant, stepFor, wasResumed } from "@/lib/app-connection";
import { OFFER_DETAIL, OFFER_QUESTION, OFFER_SHORT, SEARCH_HELP, canOffer, cleanQuery, learnAccountIds } from "@/lib/history-learning";
import {
  POLL_INTERVAL_MS, accountsOf, appLabel, outcomeFor, pollDeadline, reservePage, supportsShare,
  AGENT_APPS, type ComposioAccount, type TabWindow,
} from "@/lib/connected-apps";
import type { TranscriptItem } from "@/lib/transcript";

const BUTTON = "rounded-field border border-line px-3 py-1.5 text-sm font-medium hover:bg-hover disabled:opacity-60";
const fail = (err: unknown, fallback: string) => err instanceof ApiError ? err.message : fallback;

// An agent asked for an app it cannot use yet. The person signs in to the app and allows the agent themselves: this
// card never takes a credential and never grants anything without a click.
export function AppConnectionCard({ item, threadId, onContinue, sendDisabled = false }: {
  item: Extract<TranscriptItem, { kind: "app_connection" }>;
  threadId?: number | null;
  onContinue?: (message: string) => Promise<boolean>;
  sendDisabled?: boolean;
}) {
  const label = appLabel(item.app);
  const who = item.agentName || `Agent ${item.agentId}`;
  const level = item.level ?? "read";
  const writing = level === "write";
  const changes = AGENT_APPS.find((app) => app.slug === item.app)?.write ?? "Also run its actions that change things. You approve each one first.";
  const [accounts, setAccounts] = useState<ComposioAccount[] | null>(null);
  const [granted, setGranted] = useState(false);
  const [connectedId, setConnectedId] = useState<string | null>(null);
  const [waiting, setWaiting] = useState<{ accountId: string; expiresIn: number } | null>(null);
  const [busy, setBusy] = useState<"connect" | "allow" | "continue" | null>(null);
  const storage = typeof window === "undefined" ? null : window.localStorage;
  const [sent, setSent] = useState(() => wasResumed(item.requestId, storage));
  // How much of a mailbox to start with (Gmail only). All mail unless this is the Customer support worker, which
  // starts at a tenth; a choice the person already made is never replaced by that suggestion.
  const [startPercent, setStartPercent] = useState(100);
  const [suggested, setSuggested] = useState(false);
  const chose = useRef(false);
  // The support worker may also be allowed to learn from the owner's past replies (BL-174): an explicit, unticked choice made
  // together with Allow. It needs the support search, since it never reads the whole mailbox.
  const [learn, setLearn] = useState(false);
  const [learnQuery, setLearnQuery] = useState("");
  // Set only by the person's own click on Allow: the last step only they can do. A card that merely loads, such as an old
  // one in the history, never sends anything by itself.
  const [auto, setAuto] = useState(false);
  const sending = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  useEffect(() => {
    if (!supportsShare(item.app) || !item.agentId) return;
    let cancelled = false;
    api.listSkills(item.agentId).then((skills) => {
      if (cancelled || chose.current || !isSupportWorker(skills)) return;
      setStartPercent(RECOMMENDED_START); setSuggested(true);
    }, () => { /* no suggestion; All mail stays selected */ });
    return () => { cancelled = true; };
  }, [item.app, item.agentId]);

  // A card for a second account: sign in again first, then allow the new account (the old one stays as it was).
  const step = granted ? "continue" : item.another && !connectedId ? "connect" : item.another ? "allow" : stepFor(item.state, accounts, item.state === "ready" ? { [item.app]: level } : null, item.app, level);

  // After the person starts signing in: watch the account until it is active, the link fails or expires.
  const accountId = waiting?.accountId;
  const expiresIn = waiting?.expiresIn;
  useEffect(() => {
    if (!accountId || expiresIn === undefined) return;
    const deadline = pollDeadline(expiresIn, Date.now());
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const latest = await api.listComposioAccounts();
        if (cancelled) return;
        setAccounts(latest);
        const outcome = outcomeFor(latest, accountId);
        if (outcome === "connected") { setConnectedId(accountId); setWaiting(null); return; }
        if (outcome !== "waiting") { setWaiting(null); setError("The connection did not complete. Try again."); return; }
      } catch (err) { if (!cancelled) { setWaiting(null); setError(fail(err, "Could not check the connection.")); } return; }
      if (Date.now() > deadline) { setWaiting(null); setError("The connect link expired before it was finished. Try again."); return; }
      timer = setTimeout(() => void poll(), POLL_INTERVAL_MS);
    };
    timer = setTimeout(() => void poll(), POLL_INTERVAL_MS);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [accountId, expiresIn]);

  const connect = async () => {
    setBusy("connect"); setError(null);
    // Opened during the click so a browser does not block it.
    const page = reservePage(window.suparagent, (url, target) => window.open(url, target) as TabWindow | null);
    try {
      const link = await api.connectComposioApp(item.app);
      await page.navigate(link.redirect_url);
      if (live.current) setWaiting({ accountId: link.account_id, expiresIn: link.expires_in_seconds });
    } catch (err) { page.cancel(); if (live.current) setError(fail(err, "Could not start the connection.")); }
    finally { if (live.current) setBusy(null); }
  };

  // The level the card names, merged into what the agent already has; an explicit click, never automatic.
  const allow = async () => {
    setBusy("allow"); setError(null);
    try {
      const [agents, found] = await Promise.all([api.listAgents(), accounts ?? api.listComposioAccounts()]);
      const agent = agents.find((candidate) => candidate.id === item.agentId);
      if (!agent) throw new Error("That agent is no longer here.");
      if (accountsOf(found, item.app).every((account) => account.status !== "ACTIVE")) throw new Error(`No ${label} account is connected yet.`);
      await api.updateAgent(agent.id, readGrant(agent, item.app, found, connectedId, startPercent, level));
      const query = learn && canOffer(suggested, supportsShare(item.app)) ? cleanQuery(learnQuery) : null;
      if (query !== null) {
        // The access is already saved: a problem here is reported, and never undoes the Allow.
        try { for (const id of learnAccountIds(found, item.app, connectedId)) await api.updateHistoryLearning(agent.id, id, { enabled: true, query }); }
        catch (err) { if (live.current) setError(`Access saved, but learning from your past replies was not turned on: ${fail(err, "try again in the agent's settings.")}`); }
      }
      // Other conversations of this agent that stopped to ask for this access go on too. Saving already worked,
      // so a failure here only leaves them waiting for an answer as before.
      void api.resumeJobsAfterAccess(agent.id, threadId ?? null).catch(() => {});
      if (live.current) { setAccounts(found); setGranted(true); setAuto(true); }
    } catch (err) { if (live.current) setError(fail(err, err instanceof Error ? err.message : "Could not save the access.")); }
    finally { if (live.current) setBusy(null); }
  };

  const proceed = async () => {
    if (!onContinue || sent || sending.current) return;
    sending.current = true;
    setBusy("continue"); setError(null);
    try {
      if (await onContinue(continueText(item.app, level))) { markResumed(item.requestId, storage); if (live.current) setSent(true); }
      else if (live.current) setError("Could not send that now. Press Continue to try again.");
    } finally { sending.current = false; if (live.current) { setBusy(null); setAuto(false); } }
  };

  // Resume the agent as soon as the person has allowed it; if another reply is still running, wait for it to finish.
  useEffect(() => {
    if (auto && !sent && !sendDisabled && onContinue && threadId != null) void proceed();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auto, sent, sendDisabled]);

  return (
    <article className="space-y-2 rounded-field border border-line p-3 text-sm" aria-label={`Connect ${label}`}>
      <p><strong>{who} needs {label}</strong></p>
      {item.reason && <p className="text-muted">{item.reason}</p>}
      {step === "key" && <>
        <p>Connected apps are not set up on this computer yet. Add your Composio key on the Apps page, then ask {who} again.</p>
        <Link href="/apps/" className={`${BUTTON} inline-block`}>Open Apps</Link>
      </>}
      {step === "connect" && <>
        <p>{waiting ? `Finish signing in to ${label} in your browser. This card updates when it is done.` : `Sign in to ${label} in your browser. ${who} never sees your password.`}</p>
        <button type="button" className={BUTTON} disabled={busy !== null || waiting !== null} onClick={() => void connect()}>
          {waiting ? "Waiting for sign-in…" : `Connect ${label}`}
        </button>
      </>}
      {step === "allow" && <>
        {writing ? <>
          <p>Let {who} make changes in {label}? You can lower this again in the agent&apos;s settings.</p>
          <p className="text-xs leading-5 text-muted">{changes} A routine you set to run uninterrupted does not ask.</p>
        </> : <p>{label} is connected. Let {who} look at it? It can only read; you can change this in the agent&apos;s settings.</p>}
        {supportsShare(item.app) && (
          <fieldset className="space-y-1">
            <legend className="text-xs font-medium">Start with</legend>
            <div role="radiogroup" aria-label={`Share of ${label} to start with`} className="inline-flex max-w-full flex-wrap gap-1 rounded-md border border-line bg-inset p-1">
              {START_PRESETS.map((preset) => (
                <label key={preset} className="relative">
                  <input type="radio" name={`start-${item.requestId}`} className="peer sr-only" disabled={busy !== null} checked={startPercent === preset}
                    onChange={() => { chose.current = true; setStartPercent(preset); }} />
                  <span className="inline-flex min-h-8 cursor-pointer items-center rounded border border-transparent px-2.5 text-xs font-medium text-muted hover:bg-hover hover:text-ink peer-checked:border-accent peer-checked:bg-hover peer-checked:text-ink">
                    {preset === 100 ? "All mail" : `${preset}%`}
                  </span>
                </label>
              ))}
            </div>
            <p className="text-xs leading-5 text-muted">
              {startPercent < 100
                ? `${who} will see a fixed ${startPercent}% of threads${suggested && startPercent === RECOMMENDED_START ? " (about a tenth of threads; raise it later)" : ""}. Raise it any time in the agent's settings; it cannot send email while the share is below All mail.`
                : "A smaller share is a safer start. You can change it later in the agent's settings."}
            </p>
          </fieldset>
        )}
        {canOffer(suggested, supportsShare(item.app)) && (
          <fieldset className="space-y-1">
            <label className="flex items-start gap-2 text-xs">
              <input type="checkbox" className="mt-0.5" checked={learn} disabled={busy !== null} onChange={(event) => setLearn(event.target.checked)} />
              <span><span className="font-medium">{OFFER_QUESTION}</span> {OFFER_SHORT}</span>
            </label>
            {learn && (
              <>
                <label className="block text-xs font-medium">
                  Gmail label or search for your support mail
                  <input className="mt-1 w-full rounded-field border border-line bg-surface px-2 py-1 text-sm" value={learnQuery} maxLength={200}
                    disabled={busy !== null} placeholder="label:support" onChange={(event) => setLearnQuery(event.target.value)} />
                </label>
                <p className="text-xs leading-5 text-muted">{SEARCH_HELP} {OFFER_DETAIL}</p>
                {cleanQuery(learnQuery) === null && <p className="text-xs text-muted">Add the search above, or untick this to skip it.</p>}
              </>
            )}
          </fieldset>
        )}
        <button type="button" className={BUTTON} disabled={busy !== null || (learn && canOffer(suggested, supportsShare(item.app)) && cleanQuery(learnQuery) === null)} onClick={() => void allow()}>
          {busy === "allow" ? "Saving…" : `Allow ${who} to ${writing ? `make changes in ${label}` : `read ${label}`}${startPercent < 100 && supportsShare(item.app) ? ` (${startPercent}% of mail)` : ""}`}
        </button>
      </>}
      {step === "continue" && <>
        <p>{label} is connected and {who} may {writing ? "make changes there" : "read it"}.{sent ? ` ${who} was asked to continue.` : auto && busy === "continue" ? ` Asking ${who} to continue…` : ""}</p>
        {onContinue && threadId != null && (
          <button type="button" className={BUTTON} disabled={busy !== null || sent || sendDisabled} onClick={() => void proceed()}>
            {sent ? "Continued" : "Continue"}
          </button>
        )}
      </>}
      {error && <p role="alert" className="text-danger">{error}</p>}
    </article>
  );
}

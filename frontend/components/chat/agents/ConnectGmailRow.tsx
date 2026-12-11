"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { api, ApiError } from "@/lib/api";
import { RECOMMENDED_START, isSupportWorker, readGrant } from "@/lib/app-connection";
import { POLL_INTERVAL_MS, accountsOf, outcomeFor, pollDeadline, reservePage, type ComposioAccount, type TabWindow } from "@/lib/connected-apps";

const BUTTON = "cursor-pointer rounded-md border border-line px-2 py-1 text-[11px] font-medium hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50";
const fail = (err: unknown, fallback: string) => (err instanceof ApiError ? err.message : fallback);

// The Customer support worker reads a support inbox through Gmail, but until now the only way to connect it was to wait
// for the agent to ask in a chat. This row is the visible way in: connect Gmail, then allow this worker to read it. It
// never takes a credential and grants read access only on a click. Shown for the Customer support worker only.
export function ConnectGmailRow({ agentId }: { agentId: number }) {
  const app = "gmail";
  const [support, setSupport] = useState(false);
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [accounts, setAccounts] = useState<ComposioAccount[] | null>(null);
  const [allowed, setAllowed] = useState<boolean | null>(null);
  const [waiting, setWaiting] = useState<{ accountId: string; expiresIn: number } | null>(null);
  const [busy, setBusy] = useState<"connect" | "allow" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const skills = await api.listSkills(agentId);
        if (cancelled || !isSupportWorker(skills)) return;
        setSupport(true);
        const status = await api.getComposioStatus();
        if (cancelled) return;
        setConfigured(status.configured);
        if (!status.configured) return;
        const [found, agents] = await Promise.all([api.listComposioAccounts(), api.listAgents()]);
        if (cancelled) return;
        setAccounts(found);
        const agent = agents.find((candidate) => candidate.id === agentId);
        setAllowed(Boolean(agent?.connector_scopes && agent.connector_scopes[app] && agent.connector_scopes[app] !== "off"));
      } catch { /* the row stays hidden when the lookup fails */ }
    })();
    return () => { cancelled = true; };
  }, [agentId]);

  const waitingId = waiting?.accountId;
  const waitingFor = waiting?.expiresIn;
  useEffect(() => {
    if (!waitingId || waitingFor === undefined) return;
    const deadline = pollDeadline(waitingFor, Date.now());
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const latest = await api.listComposioAccounts();
        if (cancelled) return;
        setAccounts(latest);
        const outcome = outcomeFor(latest, waitingId);
        if (outcome === "connected") { setWaiting(null); return; }
        if (outcome !== "waiting") { setWaiting(null); setError("The connection did not complete. Try again."); return; }
      } catch (err) { if (!cancelled) { setWaiting(null); setError(fail(err, "Could not check the connection.")); } return; }
      if (Date.now() > deadline) { setWaiting(null); setError("The connect link expired before it was finished. Try again."); return; }
      timer = setTimeout(() => void poll(), POLL_INTERVAL_MS);
    };
    timer = setTimeout(() => void poll(), POLL_INTERVAL_MS);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [waitingId, waitingFor]);

  if (!support || configured === null) return null;

  const connected = accountsOf(accounts ?? [], app).some((account) => account.status === "ACTIVE");

  const connect = async () => {
    setBusy("connect"); setError(null);
    const page = reservePage(window.suparagent, (url, target) => window.open(url, target) as TabWindow | null);
    try {
      const link = await api.connectComposioApp(app);
      await page.navigate(link.redirect_url);
      if (live.current) setWaiting({ accountId: link.account_id, expiresIn: link.expires_in_seconds });
    } catch (err) { page.cancel(); if (live.current) setError(fail(err, "Could not start the connection.")); }
    finally { if (live.current) setBusy(null); }
  };

  const allow = async () => {
    setBusy("allow"); setError(null);
    try {
      const [agents, found] = await Promise.all([api.listAgents(), accounts ?? api.listComposioAccounts()]);
      const agent = agents.find((candidate) => candidate.id === agentId);
      if (!agent) throw new Error("That agent is no longer here.");
      // Read access, starting with a tenth of the mailbox like the in-chat card does for this worker.
      await api.updateAgent(agent.id, readGrant(agent, app, found, null, RECOMMENDED_START));
      if (live.current) setAllowed(true);
    } catch (err) { if (live.current) setError(fail(err, err instanceof Error ? err.message : "Could not save the access.")); }
    finally { if (live.current) setBusy(null); }
  };

  return (
    <div className="rounded-field border border-line p-3 text-xs" aria-label="Connect Gmail">
      <p className="font-medium text-ink">Gmail inbox</p>
      {configured === false ? (
        <p className="mt-1 text-muted">
          This worker reads your support inbox through Gmail. Connected apps are not set up on this computer yet: add your Composio key on the{" "}
          <Link href="/apps/" className="underline">Apps page</Link>, then connect Gmail here.
        </p>
      ) : allowed && connected ? (
        <p className="mt-1 text-muted">Gmail is connected and this worker can read a tenth of the inbox to start. Change the share under Apps.</p>
      ) : (
        <>
          <p className="mt-1 text-muted">
            This worker reads your support inbox through Gmail. {connected ? "Gmail is connected. Allow this worker to read it." : "Connect your Gmail account first."} You approve each step.
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {!connected && (
              <button type="button" className={BUTTON} disabled={busy !== null || waiting !== null} onClick={() => void connect()}>
                {waiting ? "Waiting for sign-in…" : busy === "connect" ? "Opening…" : "Connect Gmail"}
              </button>
            )}
            {connected && !allowed && (
              <button type="button" className={BUTTON} disabled={busy !== null} onClick={() => void allow()}>
                {busy === "allow" ? "Saving…" : "Allow this worker to read Gmail"}
              </button>
            )}
          </div>
        </>
      )}
      {error && <p role="alert" className="mt-1 text-danger">{error}</p>}
    </div>
  );
}

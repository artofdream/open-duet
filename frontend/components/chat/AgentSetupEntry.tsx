"use client";

import { Select } from "@/components/ui/Select";
import { Button } from "@/components/ui/Button";

import Link from "next/link";
import { useEffect, useState } from "react";
import { ApiError, type Agent, type Engine } from "@/lib/api";
import { collaboration, type TeamState } from "@/lib/collaboration";
import { eligibleLeadAgents, setupView } from "@/lib/setup-lead";
import { useT } from "@/lib/use-i18n";

export const SETUP_STARTER = "I'd like to create an agent. Help me define its purpose, expected output and constraints. Ask only the questions you need before creating it.";

const LINK = "w-fit text-xs underline underline-offset-4 disabled:opacity-50";

// Create by chatting. With a lead it is one button into the lead's chat. Without one, the
// button asks the user to pick an existing agent as lead or create a new agent with the
// lead role through the normal form; no agent is created automatically.
export function AgentSetupEntry({ agents, engines, onStart, onCreateLead, onUseForm }: {
  agents: Agent[]; engines: Engine[]; onStart: (id: number) => void; onCreateLead: () => void; onUseForm?: () => void;
}) {
  const t = useT();
  const [team, setTeam] = useState<TeamState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [choice, setChoice] = useState("");
  useEffect(() => { let live = true; collaboration.team().then(value => { if (live) setTeam(value); }, () => { if (live) setError("Could not check your team. Reopen Agents to try again."); }); return () => { live = false; }; }, []);
  const lead = agents.find(agent => agent.id === team?.team?.lead_agent_id && !agent.archived_at);
  const engine = engines.find(item => item.id === lead?.provider);
  const ready = team?.enabled !== false && team?.lead_ready.ok && engine?.available;
  const candidates = eligibleLeadAgents(agents, engines);
  const view = team ? setupView(team.enabled, lead !== undefined) : null;
  const makeLeadAndStart = async () => {
    setBusy(true); setError(null);
    try {
      const updated = await collaboration.lead(Number(choice));
      setTeam(updated);
      if (updated.lead_ready.ok) onStart(Number(choice));
    }
    catch (err) { setError(err instanceof ApiError ? err.message : "Could not choose a lead."); }
    finally { setBusy(false); }
  };
  const formLink = onUseForm && <button type="button" className={LINK} onClick={onUseForm}>{t("agentTeam.setupFillForm")}</button>;
  return <section className="w-full min-w-0 space-y-2 rounded-field border border-line bg-surface/40 p-3 text-sm" aria-label="Create by chatting">
    <strong>Create by chatting</strong>
    {view === "disabled" && <>
      <p className="text-xs text-warning">Team tools are disabled. Enable Teams in settings, or use the manual form.</p>
      {formLink}
    </>}
    {view === "chat" && lead && <>
      <p className="text-xs text-muted">{t("agentTeam.setupGuidance")}</p>
      {!ready && <p className="text-xs text-warning">{!engine?.available ? engine?.reason ?? "Checking the lead's engine…" : team?.lead_ready.reason} <Link href="/settings/engines/" className="underline">Engine settings</Link></p>}
      <div className="flex flex-col items-start gap-2">
        <Button variant="primary" disabled={!ready || busy} onClick={() => onStart(lead.id)}>{t("agentTeam.setupStartChat", { name: lead.name })}</Button>
        {formLink}
      </div>
    </>}
    {view === "choose-lead" && <>
      <p className="text-xs text-muted">{t("agentTeam.setupNoLead")}</p>
      {!choosing ? <div className="flex flex-col items-start gap-2">
        <Button variant="primary" onClick={() => setChoosing(true)}>{t("agentTeam.setupLeadButton")}</Button>
        {formLink}
      </div> : <>
        <p className="text-xs text-muted">{t("agentTeam.chooseLeadGuidance")}</p>
        {candidates.length > 0 && <>
          <Select aria-label="Choose setup lead" value={choice} disabled={busy} onChange={event => setChoice(event.target.value)} className="w-full rounded-field border border-line bg-raised p-2">
            <option value="">Choose an existing agent…</option>
            {candidates.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
          </Select>
          <Button variant="primary" disabled={!choice || busy} onClick={() => void makeLeadAndStart()}>{t("agentTeam.setupUseExisting")}</Button>
        </>}
        <div className="flex flex-wrap items-center gap-3">
          <Button disabled={busy} onClick={onCreateLead}>{t("agentTeam.setupCreateLead")}</Button>
          {formLink}
        </div>
      </>}
    </>}
    {!team && !error && <p role="status" className="text-xs text-muted">Checking team…</p>}
    {error && <p role="alert" className="text-xs text-danger">{error}</p>}
  </section>;
}

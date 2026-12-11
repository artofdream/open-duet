// @mention autocomplete & target resolution for the Team Map Composer.

import type { TeamMapAgentLike } from "./team-map.ts";

export type ComposerTeam = {
  key: string;
  name: string;
  count: number;
};

export type ResolvedMapTarget =
  | { kind: "everyone"; targetAgentIds: number[]; summary: string }
  | { kind: "department"; section: string; targetAgentIds: number[]; summary: string }
  | { kind: "agent"; agentId: number; targetAgentIds: number[]; summary: string };

export function parseMapMentions(
  text: string,
  agents: readonly TeamMapAgentLike[],
  teams: readonly ComposerTeam[],
  globalLeadId: number | null,
): ResolvedMapTarget | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  if (/(^|\s)@(?:everyone|all)\b/i.test(trimmed)) {
    const lead = agents.find((a) => a.id === globalLeadId);
    const targetIds = lead
      ? [lead.id]
      : agents.filter((a) => a.is_department_lead).map((a) => a.id);
    const resolvedIds = targetIds.length > 0 ? targetIds : agents.slice(0, 6).map((a) => a.id);
    return {
      kind: "everyone",
      targetAgentIds: resolvedIds,
      summary: lead ? `Routed via Lead (${lead.name})` : `Broadcast (${resolvedIds.length} agents)`,
    };
  }

  // Longest name first prevents partial prefix collisions.
  const sortedTeams = [...teams]
    .filter((t) => t.name.trim() !== "")
    .sort((a, b) => b.name.length - a.name.length);
  for (const team of sortedTeams) {
    const escaped = team.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(`(^|\\s)@${escaped}(?=$|\\s|[.,!?;:])`, "i");
    if (regex.test(trimmed)) {
      const deptAgents = agents.filter((a) => (a.section?.trim() || "") === team.key);
      const deptLeads = deptAgents.filter((a) => a.id === globalLeadId || a.is_department_lead);
      const picked = deptLeads.length > 0 ? deptLeads : deptAgents;
      return {
        kind: "department",
        section: team.key,
        targetAgentIds: picked.map((a) => a.id),
        summary: `${team.name} (${picked.length})`,
      };
    }
  }

  const sortedAgents = [...agents].sort((a, b) => b.name.length - a.name.length);
  for (const agent of sortedAgents) {
    const escaped = agent.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(`(^|\\s)@${escaped}(?=$|\\s|[.,!?;:])`, "i");
    if (regex.test(trimmed)) {
      return {
        kind: "agent",
        agentId: agent.id,
        targetAgentIds: [agent.id],
        summary: agent.name,
      };
    }
  }

  // Plain message without @mention defaults to the workspace lead or first active agent.
  const lead = agents.find((a) => a.id === globalLeadId) ?? agents[0];
  if (!lead) return null;
  return {
    kind: "agent",
    agentId: lead.id,
    targetAgentIds: [lead.id],
    summary: lead.name,
  };
}

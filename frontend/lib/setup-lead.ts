import type { Agent, Engine } from "./api";

// Agents that can be made the team lead for Create by chatting: not archived, and on an
// engine that is available and has team (MCP) tools.
export function eligibleLeadAgents(agents: Agent[], engines: Engine[]): Agent[] {
  return agents.filter(
    (agent) => !agent.archived_at && engines.some((engine) => engine.id === agent.provider && engine.capabilities.mcp && engine.available),
  );
}

// What the Create by chatting card shows once the team state is known.
export type SetupView = "disabled" | "chat" | "choose-lead";

export function setupView(teamEnabled: boolean | undefined, hasLead: boolean): SetupView {
  if (teamEnabled === false) return "disabled";
  return hasLead ? "chat" : "choose-lead";
}

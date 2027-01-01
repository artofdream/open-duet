// The shared knowledge base (BL-197): entries the owner writes once and chooses which agents may read.

export type KnowledgeEntry = {
  id: number;
  title: string;
  body: string;
  all_agents: boolean;
  agent_ids: number[];
  created_at: string;
  updated_at: string;
};

export type KnowledgeList = { entries: KnowledgeEntry[]; max_entries: number; max_title: number; max_body: number };

export type KnowledgeDraft = { title: string; body: string; all_agents: boolean; agent_ids: number[] };

export const EMPTY_DRAFT: KnowledgeDraft = { title: "", body: "", all_agents: true, agent_ids: [] };

export function draftOf(entry: KnowledgeEntry): KnowledgeDraft {
  return { title: entry.title, body: entry.body, all_agents: entry.all_agents, agent_ids: [...entry.agent_ids] };
}

// "All agents", "Only Alex", "Only Alex and Sam", "3 agents" or "No agents" (an entry nobody can read).
export function sharedWithLabel(entry: Pick<KnowledgeEntry, "all_agents" | "agent_ids">, names: Record<number, string>): string {
  if (entry.all_agents) return "All agents";
  const known = entry.agent_ids.map((id) => names[id]).filter((name): name is string => Boolean(name));
  if (entry.agent_ids.length === 0) return "No agents";
  if (known.length === entry.agent_ids.length && known.length <= 2) return `Only ${known.join(" and ")}`;
  return `${entry.agent_ids.length} agents`;
}

export function toggleAgent(ids: number[], id: number): number[] {
  return ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id];
}

// A draft can be saved when it has a title and text within the server's limits.
export function draftProblem(draft: KnowledgeDraft, limits: { max_title: number; max_body: number }): string | null {
  if (!draft.title.trim() || !draft.body.trim()) return "Add a title and some text.";
  if (draft.title.trim().length > limits.max_title) return `The title can be at most ${limits.max_title} characters.`;
  if (draft.body.trim().length > limits.max_body) return `The text can be at most ${limits.max_body.toLocaleString()} characters.`;
  return null;
}

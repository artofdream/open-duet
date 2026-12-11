// Pure projection helpers for Team Map sections, delegation/collaboration edges, and status labels.

export type TeamMapAgentLike = {
  id: number;
  name: string;
  title?: string | null;
  section?: string | null;
  sidebar_order?: number;
  provider?: string;
  model?: string | null;
  is_department_lead?: boolean;
  archived_at?: string | null;
};

export type TeamMapEdgeInput = {
  job_id: number;
  source_agent_id: number;
  target_agent_id: number;
  mode: string;
  status: string;
  thread_id: number | null;
  created_at: string | null;
};

export type TeamMapCollabInput = {
  room_id: number;
  room_name: string;
  agent_ids: number[];
  last_at: number;
};

export type TeamMapDataInput = {
  collaborations: readonly TeamMapCollabInput[];
  queued: readonly TeamMapEdgeInput[];
  running: readonly TeamMapEdgeInput[];
};

export type TeamMapSection<T extends TeamMapAgentLike = TeamMapAgentLike> = {
  key: string;
  name: string;
  leads: T[];
  members: T[];
};

export type TeamMapEdge = {
  sourceAgentId: number;
  targetAgentId: number;
  state: "running" | "queued" | "connected";
  roomId?: number;
  roomName?: string;
  threadId?: number | null;
  jobId?: number;
  mode?: string;
  lastAt?: number;
};

export type TeamMapAgentStatus = {
  label: string;
  tone: "success" | "warning" | "idle";
};

export const EMPTY_TEAM_MAP_DATA: TeamMapDataInput = {
  collaborations: [],
  queued: [],
  running: [],
};

export function isAgentLeadForMap(
  agent: Pick<TeamMapAgentLike, "id" | "is_department_lead">,
  globalLeadId: number | null,
): boolean {
  return agent.id === globalLeadId || Boolean(agent.is_department_lead);
}

export function buildTeamMapSections<T extends TeamMapAgentLike>(
  agents: readonly T[],
  sectionOrder: readonly string[] = [],
  globalLeadId: number | null = null,
): TeamMapSection<T>[] {
  const grouped = new Map<string, T[]>();
  for (const agent of agents) {
    if (agent.archived_at) continue;
    const key = agent.section?.trim() || "";
    grouped.set(key, [...(grouped.get(key) ?? []), agent]);
  }
  for (const raw of sectionOrder) {
    const key = raw.trim();
    if (key && !grouped.has(key)) grouped.set(key, []);
  }

  const orderedKeys = [...grouped.keys()].sort((a, b) => {
    if (a === "" && b !== "") return -1;
    if (b === "" && a !== "") return 1;
    const idxA = sectionOrder.indexOf(a);
    const idxB = sectionOrder.indexOf(b);
    if (idxA !== -1 && idxB !== -1) return idxA - idxB;
    if (idxA !== -1) return -1;
    if (idxB !== -1) return 1;
    return a.localeCompare(b);
  });

  return orderedKeys.map((key) => {
    const list = grouped.get(key) ?? [];
    return {
      key,
      name: key || "General",
      leads: list.filter((agent) => isAgentLeadForMap(agent, globalLeadId)),
      members: list.filter((agent) => !isAgentLeadForMap(agent, globalLeadId)),
    };
  });
}

export function buildTeamMapEdges(
  agents: readonly TeamMapAgentLike[],
  snapshot: TeamMapDataInput,
): TeamMapEdge[] {
  const visible = new Set(agents.filter((a) => !a.archived_at).map((a) => a.id));
  const edges = new Map<string, TeamMapEdge>();
  const pairKey = (a: number, b: number) => (a < b ? `${a}:${b}` : `${b}:${a}`);

  for (const collab of snapshot.collaborations) {
    const valid = collab.agent_ids.filter((id) => visible.has(id));
    for (let i = 0; i < valid.length; i++) {
      for (let j = i + 1; j < valid.length; j++) {
        const src = valid[i]!;
        const dst = valid[j]!;
        const k = pairKey(src, dst);
        if (!edges.has(k)) {
          edges.set(k, {
            sourceAgentId: src,
            targetAgentId: dst,
            state: "connected",
            roomId: collab.room_id,
            roomName: collab.room_name,
            lastAt: collab.last_at,
          });
        }
      }
    }
  }

  for (const item of snapshot.queued) {
    if (!visible.has(item.source_agent_id) || !visible.has(item.target_agent_id)) continue;
    edges.set(pairKey(item.source_agent_id, item.target_agent_id), {
      sourceAgentId: item.source_agent_id,
      targetAgentId: item.target_agent_id,
      state: "queued",
      jobId: item.job_id,
      mode: item.mode,
      threadId: item.thread_id,
    });
  }

  for (const item of snapshot.running) {
    if (!visible.has(item.source_agent_id) || !visible.has(item.target_agent_id)) continue;
    edges.set(pairKey(item.source_agent_id, item.target_agent_id), {
      sourceAgentId: item.source_agent_id,
      targetAgentId: item.target_agent_id,
      state: "running",
      jobId: item.job_id,
      mode: item.mode,
      threadId: item.thread_id,
    });
  }

  const priority = { running: 0, queued: 1, connected: 2 } as const;
  return [...edges.values()].sort(
    (a, b) => priority[a.state] - priority[b.state] || (b.lastAt ?? 0) - (a.lastAt ?? 0),
  );
}

export function teamMapStatus(state: {
  working?: boolean;
  waiting?: boolean;
}): TeamMapAgentStatus {
  if (state.waiting) return { label: "Waiting for you", tone: "warning" };
  if (state.working) return { label: "Working", tone: "success" };
  return { label: "Ready", tone: "idle" };
}

export function teamMapAgentCount(count: number): string {
  return count === 1 ? "1 agent" : `${count} agents`;
}

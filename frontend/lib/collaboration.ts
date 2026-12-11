import { request, type Agent } from "@/lib/api";
import type { TeamSetupPlan } from "@/lib/transcript";

export type TeamAgent = Agent & { is_lead: boolean; state: string; delegation_enabled: boolean; created_by_agent_id?: number | null; instructions_reviewed?: boolean };
export type TeamState = { enabled?: boolean; team: { id: number; name: string; lead_agent_id: number | null } | null; agents: TeamAgent[]; limits: Record<string, number>; lead_ready: { ok: boolean; reason?: string | null } };
export type SharedApproval = { id: string; thread_id: number; turn_id: number; tool: string; summary: string | null; input: Record<string, unknown>; kind: string | null; status: "pending" | "allowed" | "denied" | "expired" | "cancelled" };
export type TeamJob = { id: number; root_id: number | null; parent_id: number | null; depth: number; kind?: string; reply?: string; requester_agent_id: number; requester_thread_id: number | null; assignee_agent_id: number; assignee_thread_id: number | null; mode: string; brief: string; status: string; created_at: string; started_at: string | null; finished_at: string | null; result?: string | null; outcome?: string | null; outcome_detail?: string | null; question?: string | null; children?: TeamJob[]; approvals?: SharedApproval[] };
export type RoomMember = { agent_id: number; name: string; held: boolean; member_thread_id: number | null };
export type RoomDispatch = { id: number; agent_id: number; status: string; reason: string; turn_id: number | null; error_code: string | null };
export type Room = { id: number; name: string; bulletin: string; thread_id: number; default_responder_kind: "member" | "everyone" | "mentions" | "auto"; default_responder_agent_id: number | null; last_read_seq: number; last_seq: number; unread: number; webhook_enabled?: boolean; members: RoomMember[]; dispatches: RoomDispatch[] };
export type RoomMessage = { seq: number; text: string; author?: { kind: string; agent_id?: number; label?: string }; source?: { thread_id?: number; routine_id?: number } | null; created_at: string };
export type RoomInput = { name: string; member_ids: number[]; bulletin?: string; default_responder_kind?: Room["default_responder_kind"]; default_responder_agent_id?: number | null };
export type TeamMapEdgeSnapshot = {
  job_id: number;
  source_agent_id: number;
  target_agent_id: number;
  mode: string;
  status: string;
  thread_id: number | null;
  created_at: string | null;
};

export type TeamMapCollaborationSnapshot = {
  room_id: number;
  room_name: string;
  agent_ids: number[];
  last_at: number;
};

export type TeamMapComputerSnapshot = {
  id: number;
  agent_id: number;
  provider: string;
  kind: string;
  state: string;
  browser_enabled: boolean;
};

export type TeamMapSnapshot = {
  collaborations: TeamMapCollaborationSnapshot[];
  queued: TeamMapEdgeSnapshot[];
  running: TeamMapEdgeSnapshot[];
  computers: TeamMapComputerSnapshot[];
  active_browsers?: number[];
};

export type DepartmentCoordination = {
  enabled: boolean;
  mode: "all" | "chiefs";
  links: Array<[string, string]>;
};

export type DepartmentDefaults = {
  provider?: string;
  model?: string;
  effort?: string;
  approval_mode?: string;
  soul?: string;
};

export type DepartmentMemorySnapshot = {
  section: string;
  memory_key: string | null;
  text: string;
  max_bytes: number;
  updated_at: string | null;
};

export type DepartmentMetaSnapshot = {
  sections: string[];
  briefs: Record<string, { text: string; updated_at: string }>;
  memory_keys: Record<string, string>;
  defaults: Record<string, DepartmentDefaults>;
  coordination: DepartmentCoordination;
};

export type MapDispatchTarget =
  | { target_kind: "everyone" }
  | { target_kind: "department"; target_section: string }
  | { target_kind: "agent"; target_agent_id: number };

export type MapDispatchResult = {
  dispatched: Array<{ agent_id: number; agent_name: string; thread_id: number; turn_id: number }>;
  skipped: Array<{ agent_id: number; agent_name: string; reason: string }>;
};

const post = (body: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body) });
const patch = (body: unknown): RequestInit => ({ method: "PATCH", body: JSON.stringify(body) });
const put = (body: unknown): RequestInit => ({ method: "PUT", body: JSON.stringify(body) });

export const collaboration = {
  team: () => request<TeamState>("/team"),
  lead: (agent_id: number) => request<TeamState>("/team/lead", post({ agent_id })),
  clearLead: (id: number) => request<TeamState>(`/team/lead?agent_id=${id}`, { method: "DELETE" }),
  setupReceipt: (id: string) => request<{ state: string; undo_available: boolean; undo_reason: string | null }>(`/team/setup/${encodeURIComponent(id)}`),
  updateSetupProposal: (id: string, version: number, plan: TeamSetupPlan) => request<{ request_id: string; state: "pending"; version: number; plan: TeamSetupPlan }>(`/team/setup/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ version, plan }) }),
  approveSetupProposal: (id: string, version: number) => request<unknown>(`/team/setup/${encodeURIComponent(id)}/approve`, post({ version })),
  declineSetupProposal: (id: string, version: number) => request<{ request_id?: string; state?: string; version?: number }>(`/team/setup/${encodeURIComponent(id)}/decline`, post({ version })),
  addMember: (agent_id: number) => request<unknown>("/team/members", post({ agent_id })),
  removeMember: (id: number) => request<void>(`/team/members/${id}`, { method: "DELETE" }),
  delegation: (id: number, delegation_enabled: boolean) => request<unknown>(`/team/members/${id}`, patch({ delegation_enabled })),
  undoCreate: (id: number) => request<{ removed: string }>(`/team/agents/${id}/undo-create`, post({})),
  undoState: (id: number) => request<{ available: boolean }>(`/team/agents/${id}/undo-state`),
  undoSetup: (requestId: string) => request<{ state: string }>(`/team/setup/${encodeURIComponent(requestId)}/undo`, post({})),
  jobs: () => request<TeamJob[]>("/team/jobs"),
  job: (id: number) => request<TeamJob>(`/team/jobs/${id}`),
  cancelJob: (id: number) => request<void>(`/team/jobs/${id}/cancel`, post({})),
  activity: () => request<{ id: number; kind: string; agent_id?: number; job_id?: number; thread_id?: number; created_at: string }[]>("/team/activity"),
  map: () => request<TeamMapSnapshot>("/team/map"),
  departments: () => request<DepartmentMetaSnapshot>("/team/departments"),
  departmentMemory: (section: string) =>
    request<DepartmentMemorySnapshot>(`/team/departments/memory?section=${encodeURIComponent(section)}`),
  saveDepartmentMemory: (section: string, text: string) =>
    request<DepartmentMemorySnapshot>("/team/departments/memory", put({ section, text })),
  saveDepartmentBrief: (section: string, brief: string) =>
    request<DepartmentMetaSnapshot>("/team/departments/brief", put({ section, brief })),
  saveDepartmentDefaults: (section: string, defaults: DepartmentDefaults | null) =>
    request<DepartmentMetaSnapshot>("/team/departments/defaults", put({ section, defaults })),
  saveCoordination: (coordination: DepartmentCoordination) =>
    request<DepartmentMetaSnapshot>("/team/departments/coordination", put(coordination)),
  assignDepartment: (section: string | null, agent_ids: number[]) =>
    request<DepartmentMetaSnapshot>("/team/departments/assign", post({ section, agent_ids })),
  dispatchMapMessage: (text: string, target: MapDispatchTarget) =>
    request<MapDispatchResult>("/team/map/dispatch", post({ text, ...target })),
  rooms: () => request<Room[]>("/rooms"),
  room: (id: number) => request<Room>(`/rooms/${id}`),
  createRoom: (input: RoomInput) => request<Room>("/rooms", post(input)),
  saveRoom: (id: number, input: Partial<RoomInput> & { expected_member_ids?: number[] }) => request<Room>(`/rooms/${id}`, patch(input)),
  deleteRoom: (id: number) => request<void>(`/rooms/${id}`, { method: "DELETE" }),
  messages: (id: number) => request<RoomMessage[]>(`/rooms/${id}/messages`),
  postMessage: (id: number, text: string) => request<{ seq: number }>(`/rooms/${id}/messages`, post({ text })),
  readRoom: (id: number, seq: number) => request<void>(`/rooms/${id}/read`, post({ seq })),
  holdMember: (room: number, agent: number, held: boolean) => request<unknown>(`/rooms/${room}/members/${agent}`, patch({ held })),
  stopRoom: (room: number, agent_id?: number) => request<void>(`/rooms/${room}/stop`, post({ agent_id })),
  retryDispatch: (room: number, dispatch: number) => request<unknown>(`/rooms/${room}/dispatches/${dispatch}/retry`, post({})),
  roomApprovals: (id: number) => request<SharedApproval[]>(`/rooms/${id}/approvals`),
};

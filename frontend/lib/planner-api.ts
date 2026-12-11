import { request } from "./api";

export type WorkExecutionMode = "manual" | "auto_dispatch";
export type WorkBoardMove = "cancel" | "reopen" | "release" | "done" | "answer";
export type WorkColumn = { id: number; key: string; name: string; position: number };
export type WorkBoard = { id: number; name: string; columns: WorkColumn[] };
export type WorkItem = {
  id: number; board_id: number; column_id: number; title: string; description: string;
  priority: "low" | "normal" | "high" | "urgent"; due_date: string | null; due_at: string | null;
  timezone: string; agent_id: number | null; team_id: number | null; thread_id: number | null;
  room_id?: number | null;
  needs_ids?: number[];
  labels?: Record<string, string>;
  execution_mode?: WorkExecutionMode;
  approval_mode?: WorkRunInput["approval_mode"];
  holder_agent_id?: number | null;
  holder_since?: string | null;
  attempts?: number;
  question_text?: string | null;
  question_asked_at?: string | null;
  later_at?: string | null;
  later_note?: string | null;
  later_count?: number;
  result_text?: string | null;
  created_by_kind?: string;
  created_by_id?: string | null;
  blocked_by_titles?: string[];
  pending_approvals_count?: number;
  position: number; revision: number; archived: boolean; completed_at: string | null;
  created_at: string; updated_at: string;
  execution_state?: string | null; execution_thread_id?: number | null; execution_attempt?: number | null;
};
export type WorkInput = Pick<WorkItem, "board_id" | "column_id" | "title" | "description" | "priority" | "due_date" | "due_at" | "timezone" | "agent_id" | "team_id" | "thread_id"> & {
  needs_ids?: number[];
  labels?: Record<string, string>;
  execution_mode?: WorkExecutionMode;
  approval_mode?: WorkRunInput["approval_mode"];
};
export type WorkChanges = Partial<Omit<WorkInput, "board_id">> & { archived?: boolean };
export type CalendarEvent = { id: string; kind: "routine" | "run" | "call"; routine_id: number; agent_id?: number | null; title: string; at: string; state: string; thread_id: number | null; work_item_id?: number | null };
export type RoutineCalendar = { events: CalendarEvent[]; warnings: string[] };
export type WorkRunInput = { revision: number; idempotency_key: string; agent_id: number; prompt: string; approval_mode: "ask" | "accept_edits" | "approve_for_me" | "plan"; scheduled_for: string | null };
export type WorkEvent = { id: number; receipt_id: number | null; kind: string; actor: string; detail: string | null; created_at: string };
export type WorkRun = { id: number; work_item_id: number; attempt: number; routine_id: number; run_id: number | null; agent_id: number; prompt: string; approval_mode: WorkRunInput["approval_mode"]; state: string; scheduled_for: string | null; thread_id: number | null; result: string | null; error: string | null; started_at: string | null; finished_at: string | null; created_at: string };

export const planner = {
  events: (item: number) => request<WorkEvent[]>(`/planner/items/${item}/events`),
  runs: (item: number) => request<WorkRun[]>(`/planner/items/${item}/runs`),
  start: (item: number, data: WorkRunInput) => request<WorkRun>(`/planner/items/${item}/runs`, { method: "POST", body: JSON.stringify(data) }),
  cancelRun: (item: number, run: number) => request<WorkRun>(`/planner/items/${item}/runs/${run}/cancel`, { method: "POST" }),
  board: () => request<WorkBoard>("/planner/board"),
  items: (board: number, archived = false) => request<WorkItem[]>(`/planner/items?board_id=${board}&archived=${archived}`),
  item: (id: number) => request<WorkItem>(`/planner/items/${id}`),
  create: (data: WorkInput) => request<WorkItem>("/planner/items", { method: "POST", body: JSON.stringify(data) }),
  update: (item: Pick<WorkItem, "id" | "revision">, data: WorkChanges) => request<WorkItem>(`/planner/items/${item.id}`, { method: "PATCH", body: JSON.stringify({ ...data, revision: item.revision }) }),
  move: (item: Pick<WorkItem, "id" | "revision">, move: WorkBoardMove, extra?: { result?: string; answer?: string }) =>
    request<WorkItem>(`/planner/items/${item.id}/move`, { method: "POST", body: JSON.stringify({ revision: item.revision, move, ...extra }) }),
  calendar: (start: string, end: string) => request<RoutineCalendar>(`/planner/routine-calendar?${new URLSearchParams({ start, end })}`),
};

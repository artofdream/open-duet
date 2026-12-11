"use client";

import Link from "next/link";
import { useId, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { Select } from "@/components/ui/Select";
import type { Agent, Thread } from "@/lib/api";
import { localDateTime } from "@/lib/planner";
import type { WorkBoard, WorkExecutionMode, WorkInput, WorkItem, WorkRunInput } from "@/lib/planner-api";
import { planner } from "@/lib/planner-api";
import { browserTimezone } from "@/lib/routines";

const input = "w-full rounded-field border border-line bg-surface px-3 py-2 text-sm text-ink disabled:opacity-50";
type DeadlineKind = "none" | "date" | "time";

function draftOf(item: WorkItem | null, board: WorkBoard, seedDate?: string, seedColumn?: number) {
  return {
    title: item?.title ?? "",
    description: item?.description ?? "",
    columnId: item?.column_id ?? seedColumn ?? board.columns[0]?.id ?? 0,
    priority: item?.priority ?? "normal" as WorkItem["priority"],
    deadlineKind: (item?.due_at ? "time" : item?.due_date || seedDate ? "date" : "none") as DeadlineKind,
    date: item?.due_date ?? seedDate ?? "",
    time: item?.due_at ? localDateTime(item.due_at) : seedDate ? `${seedDate}T09:00` : "",
    assignee: item?.agent_id ? `agent:${item.agent_id}` : item?.team_id ? `team:${item.team_id}` : "",
    threadId: item?.thread_id ?? null,
    executionMode: (item?.execution_mode ?? "manual") as WorkExecutionMode,
    approvalMode: (item?.approval_mode ?? "ask") as WorkRunInput["approval_mode"],
    needsIds: item?.needs_ids ?? ([] as number[]),
    labelsText: Object.entries(item?.labels ?? {}).map(([k, v]) => `${k}=${v}`).join(", "),
  };
}

function parseLabels(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0) {
      const k = trimmed.slice(0, eq).trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
      const v = trimmed.slice(eq + 1).trim();
      if (k) out[k] = v;
    } else {
      const k = trimmed.toLowerCase().replace(/[^a-z0-9_-]/g, "_");
      if (k) out[k] = "yes";
    }
  }
  return out;
}

export type WorkItemEditorProps = {
  item: WorkItem | null;
  allItems?: readonly WorkItem[];
  board: WorkBoard;
  agents: Agent[];
  threads: Thread[];
  team: { id: number; name: string } | null;
  seedDate?: string;
  seedColumn?: number;
  latestItem?: WorkItem;
  onReload?: (item: WorkItem) => void;
  onMoved?: (item: WorkItem) => void;
  onOpenThread?: () => void;
  onRun?: (item: WorkItem) => void;
  onSave: (data: WorkInput) => Promise<void>;
  onClose: () => void;
};

export function WorkItemEditor({ item, allItems = [], board, agents, threads, team, seedDate, seedColumn, latestItem, onReload, onMoved, onOpenThread, onRun, onSave, onClose }: WorkItemEditorProps) {
  const id = useId();
  const [draft, setDraft] = useState(() => draftOf(item, board, seedDate, seedColumn));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const timezone = browserTimezone();
  const stale = !!item && !!latestItem && latestItem.revision !== item.revision;
  const dirty = JSON.stringify(draft) !== JSON.stringify(draftOf(item, board, seedDate, seedColumn));
  const unavailableAgent = item?.agent_id && !agents.some(agent => agent.id === item.agent_id);
  const unavailableTeam = item?.team_id && team?.id !== item.team_id;
  const unavailableThread = item?.thread_id && !threads.some(thread => thread.id === item.thread_id);
  const change = <K extends keyof typeof draft>(key: K, value: typeof draft[K]) => setDraft(current => ({ ...current, [key]: value }));

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || stale) return;
    setError(null);
    if (!draft.title.trim()) { setError("Give the task a title."); return; }
    let dueAt: string | null = null;
    let dueDate: string | null = null;
    let savedZone = timezone;
    if (draft.deadlineKind === "date") {
      if (!draft.date) { setError("Choose a deadline date."); return; }
      dueDate = draft.date;
    } else if (draft.deadlineKind === "time") {
      if (!draft.time) { setError("Choose a deadline date and time."); return; }
      if (item?.due_at && localDateTime(item.due_at) === draft.time) {
        dueAt = item.due_at;
        savedZone = item.timezone;
      } else {
        const date = new Date(draft.time);
        if (!Number.isFinite(date.getTime()) || localDateTime(date.toISOString()) !== draft.time) {
          setError("That local time does not exist on this date. Choose another time.");
          return;
        }
        dueAt = date.toISOString();
      }
    }
    const [kind, assigneeId] = draft.assignee.split(":");
    const data: WorkInput = {
      board_id: board.id, column_id: draft.columnId, title: draft.title.trim(), description: draft.description,
      priority: draft.priority, due_at: dueAt, due_date: dueDate, timezone: savedZone,
      agent_id: kind === "agent" ? Number(assigneeId) : null,
      team_id: kind === "team" ? Number(assigneeId) : null,
      thread_id: draft.threadId,
      execution_mode: draft.executionMode,
      approval_mode: draft.approvalMode,
      needs_ids: draft.needsIds,
      labels: parseLabels(draft.labelsText),
    };
    setBusy(true);
    try { await onSave(data); }
    catch (err) { setError(err instanceof Error ? err.message : "Could not save this task. Try again."); }
    finally { setBusy(false); }
  }

  async function quickMove(move: "done" | "release" | "reopen") {
    if (!item || busy) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await planner.move(item, move);
      onMoved?.(updated);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update task state.");
    } finally {
      setBusy(false);
    }
  }

  const dependencyOptions = allItems.filter((candidate) => candidate.id !== item?.id && !candidate.archived);

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }} title={item ? "Edit task" : "New task"} size="wide"
      description="Plan work, set a deadline, and link a conversation.">
      <form onSubmit={save} className="space-y-4">
        {stale && <div role="alert" className="space-y-2 rounded-field border border-warning/50 bg-warning/10 p-3 text-sm">
          <p>This task changed in another window. Load the latest version before saving. This replaces your unsaved edits.</p>
          {onReload && <Button size="sm" onClick={() => { setDraft(draftOf(latestItem!, board)); setError(null); onReload(latestItem!); }}>Load latest version</Button>}
        </div>}
        <fieldset disabled={busy} className="space-y-4">
          <div>
            <label htmlFor={`${id}-title`} className="mb-1 block text-sm font-medium">Title</label>
            <input id={`${id}-title`} value={draft.title} onChange={event => change("title", event.target.value)} required maxLength={240} className={input} placeholder="What needs to happen?" />
          </div>
          <div>
            <label htmlFor={`${id}-description`} className="mb-1 block text-sm font-medium">Description</label>
            <textarea id={`${id}-description`} value={draft.description} onChange={event => change("description", event.target.value)} maxLength={50000} rows={4} className={input} placeholder="Add context, a checklist, or the expected result…" />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor={`${id}-status`} className="mb-1 block text-sm font-medium">Status</label>
              <Select id={`${id}-status`} value={draft.columnId} onChange={event => change("columnId", Number(event.target.value))} className={input}>
                {board.columns.map(column => <option key={column.id} value={column.id}>{column.name}</option>)}
              </Select>
            </div>
            <div>
              <label htmlFor={`${id}-priority`} className="mb-1 block text-sm font-medium">Priority</label>
              <Select id={`${id}-priority`} value={draft.priority} onChange={event => change("priority", event.target.value as WorkItem["priority"])} className={input}>
                <option value="low">Low</option><option value="normal">Normal</option><option value="high">High</option><option value="urgent">Urgent</option>
              </Select>
            </div>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor={`${id}-deadline-kind`} className="mb-1 block text-sm font-medium">Deadline</label>
              <Select id={`${id}-deadline-kind`} value={draft.deadlineKind} onChange={event => change("deadlineKind", event.target.value as DeadlineKind)} className={input}>
                <option value="none">No deadline</option><option value="date">Date only</option><option value="time">Date and time</option>
              </Select>
            </div>
            {draft.deadlineKind === "date" && <div>
              <label htmlFor={`${id}-date`} className="mb-1 block text-sm font-medium">Due date</label>
              <input id={`${id}-date`} type="date" required value={draft.date} onChange={event => change("date", event.target.value)} className={input} />
            </div>}
            {draft.deadlineKind === "time" && <div>
              <label htmlFor={`${id}-time`} className="mb-1 block text-sm font-medium">Due at · {timezone}</label>
              <input id={`${id}-time`} type="datetime-local" required value={draft.time} onChange={event => change("time", event.target.value)} className={input} />
            </div>}
          </div>
          <p className="text-xs text-muted">Manual tasks only start from Run &amp; history. Auto-dispatch tasks claim automatically once dependencies are Done.</p>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor={`${id}-exec-mode`} className="mb-1 block text-sm font-medium">Dispatch mode</label>
              <Select id={`${id}-exec-mode`} value={draft.executionMode} onChange={event => change("executionMode", event.target.value as WorkExecutionMode)} className={input}>
                <option value="manual">Manual only</option>
                <option value="auto_dispatch">Auto-dispatch when ready</option>
              </Select>
            </div>
            <div>
              <label htmlFor={`${id}-approval-mode`} className="mb-1 block text-sm font-medium">Approval mode</label>
              <Select id={`${id}-approval-mode`} value={draft.approvalMode} onChange={event => change("approvalMode", event.target.value as WorkRunInput["approval_mode"])} className={input}>
                <option value="ask">Ask first</option>
                <option value="accept_edits">Accept edits</option>
                <option value="approve_for_me">Approve automatically</option>
                <option value="plan">Plan only</option>
                <option value="full_access">Full access</option>
              </Select>
            </div>
          </div>
          {dependencyOptions.length > 0 && (
            <div>
              <span className="mb-1 block text-sm font-medium">Blocked by prerequisites</span>
              <div className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto rounded-field border border-line bg-inset/40 p-2">
                {dependencyOptions.map((dep) => {
                  const selected = draft.needsIds.includes(dep.id);
                  return (
                    <button
                      key={dep.id}
                      type="button"
                      onClick={() =>
                        change(
                          "needsIds",
                          selected
                            ? draft.needsIds.filter((x) => x !== dep.id)
                            : [...draft.needsIds, dep.id],
                        )
                      }
                      className={`cursor-pointer rounded-md border px-2 py-1 text-xs transition-colors ${
                        selected
                          ? "border-accent bg-accent/15 font-medium text-accent"
                          : "border-line bg-surface text-muted hover:text-ink"
                      }`}
                    >
                      #{dep.id} {dep.title}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          <div>
            <label htmlFor={`${id}-labels`} className="mb-1 block text-sm font-medium">Labels <span className="font-normal text-muted">(key=value, comma-separated)</span></label>
            <input id={`${id}-labels`} value={draft.labelsText} onChange={event => change("labelsText", event.target.value)} className={input} placeholder="area=docs, priority=p1" />
          </div>
          {item?.question_text && (
            <div className="rounded-field border border-warning/40 bg-warning/10 p-3 text-xs">
              <p className="font-semibold text-warning">Waiting for your answer</p>
              <p className="mt-1 whitespace-pre-wrap text-ink">{item.question_text}</p>
            </div>
          )}
          {item?.later_note && (
            <div className="rounded-field border border-line bg-inset p-3 text-xs">
              <p className="font-semibold text-ink">Scheduled check-in ({item.later_at ? new Date(item.later_at).toLocaleString() : ""})</p>
              <p className="mt-1 text-muted">{item.later_note}</p>
            </div>
          )}
          {item?.result_text && (
            <div className="rounded-field border border-line bg-inset p-3 text-xs">
              <p className="font-semibold text-ink">Result</p>
              <p className="mt-1 whitespace-pre-wrap text-muted">{item.result_text}</p>
            </div>
          )}
          <div>
            <label htmlFor={`${id}-assignee`} className="mb-1 block text-sm font-medium">Assigned to</label>
            <Select id={`${id}-assignee`} value={draft.assignee} onChange={event => change("assignee", event.target.value)} className={input}>
              <option value="">Unassigned</option>
              {team && <option value={`team:${team.id}`}>Team · {team.name}</option>}
              {agents.map(agent => <option key={agent.id} value={`agent:${agent.id}`}>{agent.name}</option>)}
              {unavailableAgent && <option value={`agent:${item!.agent_id}`}>Unavailable agent · #{item!.agent_id}</option>}
              {unavailableTeam && <option value={`team:${item!.team_id}`}>Unavailable team · #{item!.team_id}</option>}
            </Select>
          </div>
          <div>
            <label htmlFor={`${id}-thread`} className="mb-1 block text-sm font-medium">Linked conversation</label>
            <Select id={`${id}-thread`} value={draft.threadId ?? ""} onChange={event => change("threadId", event.target.value ? Number(event.target.value) : null)} className={input}>
              <option value="">No linked conversation</option>
              {threads.map(thread => <option key={thread.id} value={thread.id}>{thread.title || `Conversation #${thread.id}`}</option>)}
              {unavailableThread && <option value={item!.thread_id!}>Unavailable conversation · #{item!.thread_id}</option>}
            </Select>
            {draft.threadId !== null && threads.some(thread => thread.id === draft.threadId) && <Link href={`/chat?thread=${draft.threadId}`} className="mt-2 inline-block text-xs text-accent underline" onClick={event => {
              if (busy) { event.preventDefault(); return; }
              (onOpenThread ?? onClose)();
            }}>Open linked conversation</Link>}
          </div>
        </fieldset>
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2 border-t border-line pt-4">
          {item && !item.archived && (
            <>
              <Button disabled={busy || stale} onClick={() => void quickMove("done")}>Mark done</Button>
              <Button disabled={busy || stale} onClick={() => void quickMove("release")}>Release to Ready</Button>
            </>
          )}
          {item && onRun && <Button disabled={busy || stale || dirty} onClick={() => onRun(item)}>Run & history</Button>}
          <Button disabled={busy} onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" loading={busy} disabled={stale || !draft.title.trim()}>{item ? "Save changes" : "Create task"}</Button>
        </div>
      </form>
    </Dialog>
  );
}

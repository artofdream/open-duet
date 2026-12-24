"use client";

import Link from "next/link";
import { CalendarClock, ChevronRight, Cloud, FileText, Globe, Laptop, Loader2, Play, Plus, RotateCcw, Square, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { NewAutomationDialog } from "@/components/automations/NewAutomationDialog";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Dialog } from "@/components/ui/Dialog";
import { Switch } from "@/components/ui/Switch";
import {
  api,
  ApiError,
  subscribeRoutineEvents,
  type Agent,
  type Routine,
  type RoutineRun,
  type Thread,
} from "@/lib/api";
import {
  automationHumanStatus,
  defaultRoutineComputer,
  isProblemRunState,
  lastWhen,
  nextWhen,
  plainWhen,
  routineComputerMeta,
  routineLatestPreview,
  routineSkippedSummary,
  runLine,
} from "@/lib/automations";
import { cn } from "@/lib/cn";
import type { ComposioAccount } from "@/lib/connected-apps";
import { formatWhen, isActiveRun, routineStatus, triggerLabel } from "@/lib/routines";

export function WorkspaceRoutines({
  agent,
}: {
  agent: Agent;
}) {
  const [routines, setRoutines] = useState<Routine[] | null>(null);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [accounts, setAccounts] = useState<ComposioAccount[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [editingRoutine, setEditingRoutine] = useState<Routine | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Routine | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [runningId, setRunningId] = useState<number | null>(null);
  const [historyRoutine, setHistoryRoutine] = useState<Routine | null>(null);
  const [runs, setRuns] = useState<RoutineRun[] | null>(null);
  const [runsLoading, setRunsLoading] = useState(false);

  const historyRequest = useRef(0);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [actionPending, setActionPending] = useState(false);

  const load = useCallback(async () => {
    try {
      const all = await api.listRoutines({ agent_id: agent.id });
      setRoutines(all.filter((r) => r.agent_id === agent.id));
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not load routines.");
    } finally {
      setLoading(false);
    }
  }, [agent.id]);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const [all, threadList, acctList] = await Promise.all([
          api.listRoutines({ agent_id: agent.id }),
          api.listThreads(false).catch(() => [] as Thread[]),
          api.listComposioAccounts().catch(() => null),
        ]);
        if (active) {
          setRoutines(all.filter((r) => r.agent_id === agent.id));
          setThreads(threadList);
          setAccounts(acctList);
          setError(null);
        }
      } catch (err) {
        if (active) {
          setError(err instanceof ApiError ? err.message : "Could not load routines.");
        }
      } finally {
        if (active) setLoading(false);
      }
    })();
    const unsubscribe = subscribeRoutineEvents((ev) => {
      if (ev.event === "hello") return;
      if (active) void load();
    });
    const timer = setInterval(() => void load(), 30_000);
    return () => {
      active = false;
      unsubscribe();
      clearInterval(timer);
    };
  }, [agent.id, load]);

  const togglePause = async (routine: Routine) => {
    try {
      if (routine.paused) {
        await api.resumeRoutine(routine.id);
      } else {
        await api.pauseRoutine(routine.id);
      }
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not update routine.");
    }
  };

  const runNow = async (routineId: number) => {
    setRunningId(routineId);
    try {
      await api.runRoutineNow(routineId);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not trigger routine run.");
    } finally {
      setRunningId(null);
    }
  };

  const confirmDeleteRoutine = async () => {
    if (!pendingDelete) return;
    setDeleting(true);
    try {
      await api.deleteRoutine(pendingDelete.id);
      setPendingDelete(null);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not delete routine.");
    } finally {
      setDeleting(false);
    }
  };

  const openHistory = async (routine: Routine) => {
    const request = ++historyRequest.current;
    setHistoryRoutine(routine);
    setRuns(null);
    setRunsLoading(true);
    setActionPending(false);
    setHistoryError(null);
    try {
      const items = await api.listRoutineRuns(routine.id, 20);
      if (request === historyRequest.current) setRuns(items);
    } catch (err) {
      if (request === historyRequest.current) {
        setHistoryError(err instanceof Error ? err.message : "Could not load execution history.");
      }
    } finally {
      if (request === historyRequest.current) setRunsLoading(false);
    }
  };

  const changeRun = async (run: RoutineRun, action: "rerun" | "stop") => {
    if (!historyRoutine || actionPending) return;
    const request = historyRequest.current;
    setActionPending(true);
    setHistoryError(null);
    try {
      if (action === "stop") {
        await api.cancelRoutineRun(historyRoutine.id, run.id);
      } else {
        await api.runRoutineNow(historyRoutine.id, {
          ...(run.trigger_payload ? { payload: JSON.stringify(run.trigger_payload) } : {}),
        });
      }
      if (request === historyRequest.current) await openHistory(historyRoutine);
    } catch (err) {
      if (request === historyRequest.current) {
        setHistoryError(err instanceof Error ? err.message : `Could not ${action} this run.`);
      }
    } finally {
      if (request === historyRequest.current) setActionPending(false);
    }
  };

  const sorted = [...(routines ?? [])].sort(
    (a, b) =>
      Number(!a.paused) - Number(!b.paused) ||
      (a.next_run_at ? Date.parse(a.next_run_at) : Infinity) -
        (b.next_run_at ? Date.parse(b.next_run_at) : Infinity) ||
      a.name.localeCompare(b.name)
  );

  return (
    <div className="flex flex-col gap-4">
      {/* Header card */}
      <div className="rounded-xl border border-line bg-raised p-4">
        <div className="flex items-center gap-2">
          <CalendarClock size={16} className="text-accent" aria-hidden="true" />
          <h2 className="min-w-0 flex-1 text-sm font-medium text-ink">Routines</h2>
          <span className="text-xs text-muted">{sorted.length}</span>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => {
              setEditingRoutine(null);
              setCreating(true);
            }}
            className="flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-accent px-3 py-2 text-xs font-medium text-accent-fg hover:brightness-110"
          >
            <Plus size={14} aria-hidden="true" />
            <span>Create routine</span>
          </button>
          <Link
            href="/automations?tab=activity"
            className="flex items-center gap-1.5 rounded-lg border border-line bg-surface px-3 py-2 text-xs text-ink hover:bg-hover"
          >
            <FileText size={13} aria-hidden="true" />
            <span>Logs</span>
          </Link>
        </div>
      </div>

      {error && (
        <div role="alert" className="flex items-center justify-between gap-2 rounded-lg bg-danger/10 px-3 py-2 text-xs text-danger">
          <span className="min-w-0 flex-1">{error}</span>
          <button
            type="button"
            onClick={() => void load()}
            className="shrink-0 cursor-pointer font-medium underline underline-offset-2 hover:opacity-80"
          >
            Retry
          </button>
        </div>
      )}

      {/* Routine list matching clean card layout */}
      {loading && !routines ? (
        <div className="flex items-center gap-2 p-3 text-xs text-muted">
          <Loader2 size={14} className="animate-spin text-accent" />
          <span>Loading routines…</span>
        </div>
      ) : sorted.length > 0 ? (
        <div className="space-y-3">
          {sorted.map((routine) => {
            const lifecycle = routineStatus(routine);
            const human = automationHumanStatus(routine);
            const latest = routine.latest_run;
            const latestLine = latest ? runLine(latest) : null;
            const latestPreview = latest ? routineLatestPreview(latest) : null;
            const skippedSummary = routineSkippedSummary(routine);
            const computerMeta = routineComputerMeta(routine.computer);
            const failureCount = routine.failure_streak ?? 0;
            const isRunning = runningId === routine.id;

            return (
              <article
                key={routine.id}
                aria-label={routine.name}
                className="rounded-xl border border-line bg-surface p-3.5"
              >
                <div className="flex items-start gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setEditingRoutine(routine);
                      setCreating(true);
                    }}
                    className="min-w-0 flex-1 cursor-pointer text-left hover:text-accent"
                  >
                    <span className="block truncate text-[13px] font-semibold text-ink">
                      {routine.name}
                    </span>
                    <span className="mt-1 block text-xs leading-relaxed text-muted">
                      {agent.name} · {plainWhen(routine)}
                    </span>
                  </button>
                  {lifecycle !== "done" ? (
                    <Switch
                      checked={!routine.paused}
                      aria-label={`Toggle ${routine.name}`}
                      onChange={() => void togglePause(routine)}
                    />
                  ) : (
                    <span className="shrink-0 rounded-full bg-inset px-2 py-0.5 text-[10px] text-muted">
                      Done
                    </span>
                  )}
                </div>

                <div className="mt-2 text-xs text-muted">
                  {routine.paused
                    ? "Paused"
                    : routine.next_run_at
                      ? `Next: ${nextWhen(routine.next_run_at)}`
                      : routine.schedule_kind === "limit_reset"
                        ? "Runs when usage limit resets"
                        : "On demand"}
                </div>

                <div className="mt-1.5 flex items-start justify-between gap-2">
                  <div className="min-w-0 text-xs">
                    {latest && latestLine ? (
                      <>
                        <span
                          className={cn(
                            "font-medium",
                            isProblemRunState(latest.state)
                              ? "text-danger"
                              : latest.state === "needs_input"
                                ? "text-warning"
                                : "text-ink"
                          )}
                        >
                          {latestLine.mark} {latestLine.text}
                        </span>
                        <span className="block text-[11px] text-muted">
                          {lastWhen(latest.finished_at ?? latest.started_at ?? latest.created_at)}
                        </span>
                      </>
                    ) : (
                      <span className="text-muted">Never run</span>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      disabled={isRunning || routine.paused}
                      onClick={() => void runNow(routine.id)}
                      aria-label={`Run ${routine.name} now`}
                      className="flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-[11px] text-muted hover:bg-hover hover:text-ink disabled:opacity-40"
                    >
                      {isRunning ? <Loader2 size={11} className="animate-spin" /> : <Play size={11} />}
                      <span>Run</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void openHistory(routine)}
                      aria-label={`Logs for ${routine.name}`}
                      className="flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-[11px] text-muted hover:bg-hover hover:text-ink"
                    >
                      <FileText size={11} />
                      <span>Logs</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setPendingDelete(routine)}
                      aria-label={`Delete ${routine.name}`}
                      className="flex cursor-pointer items-center rounded-md p-1 text-muted hover:bg-hover hover:text-danger"
                    >
                      <Trash2 size={11} />
                    </button>
                  </div>
                </div>

                {human.state === "needs-you" && human.reason && (
                  <p className="mt-2 text-xs text-warning">{human.reason}</p>
                )}

                {latestPreview && latestPreview.text !== latestLine?.text && latestPreview.text !== human.reason && (
                  <p
                    className={cn(
                      "mt-2 line-clamp-2 whitespace-pre-wrap text-xs leading-relaxed",
                      latestPreview.isError ? "text-danger" : "text-muted",
                    )}
                  >
                    {latestPreview.text}
                  </p>
                )}

                {routine.paused && routine.paused_reason && (
                  <p className="mt-2 text-xs leading-relaxed text-muted">{routine.paused_reason}</p>
                )}

                {failureCount > 0 && !human.reason?.includes(`${failureCount} times`) && (
                  <p className="mt-2 text-xs text-danger">
                    Failed {failureCount} {failureCount === 1 ? "time" : "times"} in a row
                  </p>
                )}

                {skippedSummary && (
                  <p className="mt-2 text-xs text-muted">{skippedSummary}</p>
                )}

                {computerMeta && (
                  <p className="mt-2 flex items-center gap-1.5 text-xs text-muted">
                    {routine.computer === "cloud" ? (
                      <Cloud size={12} aria-hidden="true" />
                    ) : routine.computer === "browser" ? (
                      <Globe size={12} aria-hidden="true" />
                    ) : (
                      <Laptop size={12} aria-hidden="true" />
                    )}
                    <span>{computerMeta}</span>
                  </p>
                )}
              </article>
            );
          })}
        </div>
      ) : (
        <div className="rounded-xl border border-dashed border-line p-5 text-center text-[13px] text-muted">
          <CalendarClock size={20} className="mx-auto mb-2 opacity-50" aria-hidden="true" />
          No routines configured for {agent.name}.
        </div>
      )}

      <Link
        href="/automations"
        className="inline-flex items-center gap-0.5 self-start text-xs text-accent hover:underline"
      >
        <span>Manage all automations</span>
        <ChevronRight size={14} aria-hidden="true" />
      </Link>

      {/* Create / Edit Dialog */}
      <NewAutomationDialog
        open={creating}
        onOpenChange={(open) => {
          setCreating(open);
          if (!open) setEditingRoutine(null);
        }}
        agents={[agent]}
        threads={threads}
        accounts={accounts}
        editing={editingRoutine}
        preset={
          editingRoutine
            ? null
            : {
                agentId: agent.id,
                initialStep: "choose",
                computer: defaultRoutineComputer(agent),
              }
        }
        onSaved={() => {
          void load();
        }}
      />

      {/* Confirm Delete */}
      <ConfirmDialog
        open={Boolean(pendingDelete)}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
        title={pendingDelete ? `Delete “${pendingDelete.name}”?` : "Delete routine?"}
        description="This deletes future schedules and webhooks. Past threads remain untouched."
        confirmLabel="Delete"
        danger
        loading={deleting}
        onConfirm={confirmDeleteRoutine}
      />

      {/* Routine history / runs dialog */}
      <Dialog
        open={historyRoutine !== null}
        onOpenChange={(open) => {
          if (!open) {
            historyRequest.current++;
            setHistoryRoutine(null);
          }
        }}
        title={`Execution Logs · ${historyRoutine?.name ?? ""}`}
      >
        <div className="max-h-[70vh] overflow-y-auto p-4 text-xs">
          {historyError && (
            <div role="alert" className="mb-2 text-danger">
              {historyError}
              {historyRoutine && runs === null && (
                <button type="button" onClick={() => void openHistory(historyRoutine)} className="ml-2 text-accent hover:underline">
                  Retry
                </button>
              )}
            </div>
          )}
          {runsLoading ? (
            <div className="flex items-center justify-center py-8 text-muted">
              <Loader2 size={16} className="animate-spin text-accent" />
              <span className="ml-2">Loading execution history…</span>
            </div>
          ) : runs && runs.length > 0 ? (
            <div className="space-y-2">
              {runs.map((run) => (
                <div
                  key={run.id}
                  className="space-y-1.5 rounded-xl border border-line bg-raised/50 p-2.5 text-[11px]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-ink">
                      Run #{run.id} · {triggerLabel(run.trigger)}
                    </span>
                    <span className="text-muted">
                      {formatWhen(run.started_at || run.created_at)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-muted">
                    <span>
                      State: {run.state}
                      {run.outcome ? ` · Outcome: ${run.outcome}` : ""}
                    </span>
                    <div className="flex items-center gap-2">
                      {run.thread_id && (
                        <Link
                          href={`/chat?thread=${run.thread_id}`}
                          className="text-accent hover:underline"
                        >
                          Open thread
                        </Link>
                      )}
                      {historyRoutine && (
                        <button
                          type="button"
                          disabled={actionPending}
                          onClick={() => void changeRun(run, "rerun")}
                          className="inline-flex cursor-pointer items-center gap-1 text-accent hover:underline"
                        >
                          <RotateCcw size={10} /> Rerun
                        </button>
                      )}
                      {historyRoutine && isActiveRun(run) && (
                        <button
                          type="button"
                          disabled={actionPending}
                          onClick={() => void changeRun(run, "stop")}
                          className="inline-flex cursor-pointer items-center gap-1 text-danger hover:underline"
                        >
                          <Square size={10} /> Stop
                        </button>
                      )}
                    </div>
                  </div>
                  {run.prompt && (
                    <pre className="max-h-24 overflow-y-auto whitespace-pre-wrap rounded border border-line bg-inset/40 p-1.5 font-sans text-[10px] text-muted">
                      {run.prompt}
                    </pre>
                  )}
                  {run.result && (
                    <div className="whitespace-pre-wrap text-ink">{run.result}</div>
                  )}
                  {run.error && <p className="break-words text-danger">{run.error}</p>}
                </div>
              ))}
            </div>
          ) : runs && (
            <p className="py-6 text-center text-muted">No past execution logs for this routine.</p>
          )}
        </div>
      </Dialog>
    </div>
  );
}

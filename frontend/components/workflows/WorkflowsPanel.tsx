"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  api,
  type Agent,
  type Engine,
  type Workflow,
  type WorkflowRun,
} from "@/lib/api";
import {
  buildWorkflowModelGroups,
  defaultWorkflowModelSelection,
} from "@/lib/workflow-canvas";
import { WorkflowCanvas } from "./WorkflowCanvas";

interface WorkflowsPanelProps {
  agents: Agent[];
  engines?: Engine[];
}

export function WorkflowsPanel({ agents, engines = [] }: WorkflowsPanelProps) {
  const [workflows, setWorkflows] = useState<Workflow[] | null>(null);
  const workflowsRef = useRef<Workflow[] | null>(null);
  const [selectedWorkflowId, setSelectedWorkflowId] = useState<number | null>(null);
  const [runsByWorkflowId, setRunsByWorkflowId] = useState<Record<number, WorkflowRun[]>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [savingWorkflowIds, setSavingWorkflowIds] = useState<number[]>([]);
  const [pendingWorkflowIds, setPendingWorkflowIds] = useState<number[]>([]);
  const [saveErrors, setSaveErrors] = useState<Record<number, string>>({});
  const revisionsRef = useRef(new Map<number, number>());
  const timersRef = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const inFlightRef = useRef(new Set<number>());
  const savesInFlightRef = useRef(new Map<number, Promise<boolean>>());

  const setWorkflowCollection = useCallback((next: Workflow[] | null) => {
    workflowsRef.current = next || null;
    setWorkflows(next || null);
  }, []);

  const persistWorkflow = useCallback((workflowId: number): Promise<boolean> => {
    const existingSave = savesInFlightRef.current.get(workflowId);
    if (existingSave) return existingSave;

    const save = (async (): Promise<boolean> => {
      inFlightRef.current.add(workflowId);
      setSavingWorkflowIds((current) => current.includes(workflowId) ? current : [...current, workflowId]);
      try {
        // Drain newer edits too when Run or webhook setup flushes during an active save.
        while (true) {
          const timer = timersRef.current.get(workflowId);
          if (timer) clearTimeout(timer);
          timersRef.current.delete(workflowId);

          const snapshot = workflowsRef.current?.find((item) => item.id === workflowId);
          if (!snapshot) return true;
          const revision = revisionsRef.current.get(workflowId) || 0;
          try {
            const saved = await api.updateWorkflow(workflowId, {
              name: snapshot.name,
              description: snapshot.description,
              trigger_type: snapshot.trigger_type,
              trigger_spec: snapshot.trigger_spec,
              steps: snapshot.steps,
              paused: snapshot.paused,
            });
            if ((revisionsRef.current.get(workflowId) || 0) !== revision) continue;

            const current = workflowsRef.current;
            if (current) {
              const next = current.map((item) => item.id === workflowId
                ? { ...item, updated_at: saved.updated_at }
                : item);
              workflowsRef.current = next;
              setWorkflows(next);
            }
            setSaveErrors((currentErrors) => {
              if (!(workflowId in currentErrors)) return currentErrors;
              const next = { ...currentErrors };
              delete next[workflowId];
              return next;
            });
            setPendingWorkflowIds((current) => current.filter((id) => id !== workflowId));
            return true;
          } catch (err) {
            if ((revisionsRef.current.get(workflowId) || 0) !== revision) continue;
            setSaveErrors((currentErrors) => ({
              ...currentErrors,
              [workflowId]: err instanceof Error ? err.message : String(err),
            }));
            return false;
          }
        }
      } finally {
        inFlightRef.current.delete(workflowId);
        setSavingWorkflowIds((current) => current.filter((id) => id !== workflowId));
      }
    })();
    savesInFlightRef.current.set(workflowId, save);
    const clearSavedPromise = () => {
      if (savesInFlightRef.current.get(workflowId) === save) {
        savesInFlightRef.current.delete(workflowId);
      }
    };
    void save.then(clearSavedPromise, clearSavedPromise);
    return save;
  }, []);

  const loadData = useCallback(async () => {
    try {
      const wfs = await api.listWorkflows();

      if (wfs.length === 0) {
        setWorkflowCollection([]);
        setSelectedWorkflowId(null);
      } else {
        setWorkflowCollection(wfs);
        setSelectedWorkflowId((prev) => (prev !== null ? prev : wfs[0].id));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [setWorkflowCollection]);

  useEffect(() => {
    let active = true;
    void (async () => {
      await loadData();
    })();
    const workflowInterval = setInterval(() => {
      void api.listWorkflows().then((fresh) => {
        if (!active) return;
        const serverById = new Map(fresh.map((item) => [item.id, item]));
        const current = workflowsRef.current;
        if (!current) return;
        const next = current.map((item) => {
          if (timersRef.current.has(item.id) || inFlightRef.current.has(item.id)) return item;
          const server = serverById.get(item.id);
          if (!server) return item;
          return {
            ...item,
            trigger_spec: {
              ...item.trigger_spec,
              ...(server.trigger_spec.schedule_state
                ? { schedule_state: server.trigger_spec.schedule_state }
                : {}),
            },
          };
        });
        workflowsRef.current = next;
        setWorkflows(next);
      }).catch(() => {});
    }, 15000);
    return () => {
      active = false;
      clearInterval(workflowInterval);
    };
  }, [loadData]);

  const activeWorkflow = workflows?.find((w) => w.id === selectedWorkflowId) || workflows?.[0];
  const runs = activeWorkflow ? (runsByWorkflowId[activeWorkflow.id] ?? []) : [];

  useEffect(() => {
    let active = true;
    const workflowId = activeWorkflow?.id;
    if (workflowId === undefined) return;
    const refreshRuns = async () => {
      try {
        const fresh = await api.listWorkflowRuns(workflowId, 50);
        if (active) {
          setRunsByWorkflowId((current) => ({ ...current, [workflowId]: fresh }));
        }
      } catch {
        // The workflow canvas remains usable while run history is temporarily unavailable.
      }
    };
    void refreshRuns();
    const interval = setInterval(() => void refreshRuns(), 4000);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [activeWorkflow?.id]);

  const handleCreateWorkflow = async () => {
    try {
      const defaultModel = defaultWorkflowModelSelection(
        buildWorkflowModelGroups(engines),
        agents[0]?.provider
      );
      const newWf = await api.createWorkflow({
        name: `Untitled workflow`,
        description: "New visual automation workflow",
        trigger_type: "manual",
        steps: [
          {
            id: "trigger_1",
            name: "Trigger",
            type: "trigger",
            trigger_type: "manual",
            schedule_kind: "daily",
            schedule_days: "every_day",
            schedule_time: "09:00",
            schedule_timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
            next_step_id: "step_1",
            x: 60,
            y: 140,
          },
          {
            id: "step_1",
            name: "LLM Step",
            type: "llm",
            agent_id: agents[0]?.id ?? 1,
            ...(defaultModel ? { provider: defaultModel.provider, model: defaultModel.model } : {}),
            prompt: "Type your prompt here...",
            next_step_id: null,
            x: 440,
            y: 140,
          },
        ],
      });
      setWorkflowCollection([newWf, ...(workflowsRef.current || [])]);
      setSelectedWorkflowId(newWf.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleUpdateWorkflow = useCallback(async (partial: Partial<Workflow>) => {
    if (!activeWorkflow) return;
    const workflowId = activeWorkflow.id;
    const current = workflowsRef.current || workflows || [];
    const base = current.find((item) => item.id === workflowId) || activeWorkflow;
    const updated = { ...base, ...partial };
    setWorkflowCollection(current.map((item) => item.id === workflowId ? updated : item));
    setPendingWorkflowIds((currentIds) => currentIds.includes(workflowId) ? currentIds : [...currentIds, workflowId]);
    revisionsRef.current.set(workflowId, (revisionsRef.current.get(workflowId) || 0) + 1);
    setSaveErrors((previous) => {
      if (!(workflowId in previous)) return previous;
      const next = { ...previous };
      delete next[workflowId];
      return next;
    });
    const priorTimer = timersRef.current.get(workflowId);
    if (priorTimer) clearTimeout(priorTimer);
    timersRef.current.set(workflowId, setTimeout(() => {
      timersRef.current.delete(workflowId);
      void persistWorkflow(workflowId);
    }, 350));
  }, [activeWorkflow, persistWorkflow, setWorkflowCollection, workflows]);

  const handleRunWorkflow = async (input: Record<string, unknown>): Promise<WorkflowRun> => {
    if (!activeWorkflow) throw new Error("Select a workflow before running it.");
    if (!(await persistWorkflow(activeWorkflow.id))) {
      throw new Error("The latest workflow edits could not be saved. Retry saving before you run it.");
    }
    const run = await api.startWorkflowRun(activeWorkflow.id, input, true);
    setRunsByWorkflowId((current) => {
      const workflowRuns = current[activeWorkflow.id] ?? [];
      return {
        ...current,
        [activeWorkflow.id]: [run, ...workflowRuns.filter((item) => item.id !== run.id)],
      };
    });
    return run;
  };

  const handleRefreshRuns = async () => {
    if (!activeWorkflow) return;
    const workflowId = activeWorkflow.id;
    const fresh = await api.listWorkflowRuns(workflowId, 50);
    setRunsByWorkflowId((current) => ({ ...current, [workflowId]: fresh }));
  };

  useEffect(() => () => {
    for (const timer of timersRef.current.values()) clearTimeout(timer);
    const pending = Array.from(timersRef.current.keys());
    timersRef.current.clear();
    for (const workflowId of pending) void persistWorkflow(workflowId);
  }, [persistWorkflow]);

  if (loading && !workflows) {
    return (
      <div className="fixed inset-y-0 left-12 right-0 z-40 flex items-center justify-center bg-app text-ink">
        <div className="flex flex-col items-center gap-3">
          <span className="w-8 h-8 border-2 border-accent border-t-transparent rounded-full animate-spin" />
          <span className="text-xs text-muted">Loading visual workflow canvas...</span>
        </div>
      </div>
    );
  }

  if (error && !workflows) {
    return (
      <div className="fixed inset-y-0 left-12 right-0 z-40 flex items-center justify-center bg-app text-ink p-4">
        <div className="rounded-2xl border border-rose-500/40 bg-raised p-6 max-w-md flex flex-col gap-4 text-center shadow-lg">
          <span className="text-danger font-semibold text-sm">Failed to load workflows</span>
          <p className="text-xs text-muted">{error}</p>
          <button
            type="button"
            onClick={loadData}
            className="px-4 py-2 bg-inset hover:bg-hover border border-line rounded-xl text-xs font-semibold text-ink transition-colors"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  if (!activeWorkflow) {
    return (
      <div className="fixed inset-y-0 left-12 right-0 z-40 flex items-center justify-center bg-app p-6 text-ink">
        <div className="max-w-md rounded-2xl border border-line bg-raised p-7 text-center shadow-lg">
          <h2 className="text-lg font-semibold">No workflows yet</h2>
          <p className="mt-2 text-sm text-muted">Create a workflow to define its trigger, steps, approvals, and run history.</p>
          <button type="button" onClick={() => void handleCreateWorkflow()} className="mt-5 rounded-xl bg-ink px-4 py-2 text-sm font-semibold text-app hover:opacity-90">
            Create workflow
          </button>
        </div>
      </div>
    );
  }

  return (
    <WorkflowCanvas
      workflow={activeWorkflow}
      workflows={workflows || []}
      agents={agents}
      engines={engines}
      runs={runs}
      onSelectWorkflow={(id) => setSelectedWorkflowId(id)}
      onCreateWorkflow={handleCreateWorkflow}
      onUpdateWorkflow={handleUpdateWorkflow}
      onSaveWorkflow={() => persistWorkflow(activeWorkflow.id)}
      onRunWorkflow={handleRunWorkflow}
      isSaving={savingWorkflowIds.includes(activeWorkflow.id)}
      hasPendingChanges={pendingWorkflowIds.includes(activeWorkflow.id)}
      saveError={saveErrors[activeWorkflow.id] || null}
      onRetrySave={() => void persistWorkflow(activeWorkflow.id)}
      onRefreshRuns={handleRefreshRuns}
    />
  );
}

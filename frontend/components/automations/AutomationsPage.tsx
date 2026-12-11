"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { useRouter } from "next/navigation";
import {
  Activity,
  ArrowLeft,
  Calendar as CalendarIcon,
  List,
  Pause,
  Play,
  Plus,
  Upload,
} from "lucide-react";
import { AutomationDetailsPanel } from "@/components/automations/AutomationDetailsPanel";
import { AutomationList } from "@/components/automations/AutomationList";
import { AutomationsCalendar } from "@/components/automations/AutomationsCalendar";
import { CalendarCallEditor } from "@/components/automations/CalendarCallEditor";
import { GlobalActivityView } from "@/components/automations/GlobalActivityView";
import {
  NewAutomationDialog,
  type AutomationPreset,
} from "@/components/automations/NewAutomationDialog";
import { Button } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Dialog } from "@/components/ui/Dialog";
import { Select } from "@/components/ui/Select";
import { useToast } from "@/components/ui/Toast";
import { activeAgents } from "@/lib/agents";
import {
  ApiError,
  api,
  subscribeRoutineEvents,
  type Agent,
  type CalendarCall,
  type LimitResetEngine,
  type Routine,
  type Thread,
} from "@/lib/api";
import {
  isUnseenRun,
  normalizeImportPayload,
  pauseAllTargets,
  type AutomationTab,
} from "@/lib/automations";
import type { ComposioAccount } from "@/lib/connected-apps";
import { cn } from "@/lib/cn";
import { formatWhen } from "@/lib/routines";

const PAUSED_BATCH_STORAGE_KEY = "suparagent.automations.last_paused_batch";
const FILTER_FROM_COUNT = 9;

function readPausedBatch(): number[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.sessionStorage.getItem(PAUSED_BATCH_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id): id is number => typeof id === "number") : [];
  } catch {
    return [];
  }
}

function writePausedBatch(ids: number[]): void {
  if (typeof window === "undefined") return;
  try {
    if (ids.length === 0) window.sessionStorage.removeItem(PAUSED_BATCH_STORAGE_KEY);
    else window.sessionStorage.setItem(PAUSED_BATCH_STORAGE_KEY, JSON.stringify(ids));
  } catch {
    // Ignore storage quota errors.
  }
}

export function AutomationsPage({
  agents,
  threads,
  accounts,
  embedded = false,
  initialTab = "list",
  initialRoutineId = null,
  onClose,
  onOpenThread,
  onOpenRoom,
  onOpenChatWithAgent,
}: {
  agents: readonly Agent[];
  threads: readonly Thread[];
  accounts: ComposioAccount[] | null;
  embedded?: boolean;
  initialTab?: AutomationTab;
  initialRoutineId?: number | null;
  onClose?: () => void;
  onOpenThread?: (threadId: number) => void;
  onOpenRoom?: (roomId: number) => void;
  onOpenChatWithAgent?: (agentId: number, draftPrompt: string) => void;
}) {
  const router = useRouter();
  const toast = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [tab, setTab] = useState<AutomationTab>(initialTab);
  const [agentFilter, setAgentFilter] = useState<number | "all">("all");
  const [routines, setRoutines] = useState<Routine[]>([]);
  const [calls, setCalls] = useState<CalendarCall[]>([]);
  const [limitResets, setLimitResets] = useState<LimitResetEngine[]>([]);
  const [selectedRoutineId, setSelectedRoutineId] = useState<number | null>(initialRoutineId);
  const [selectedCallId, setSelectedCallId] = useState<number | null>(null);
  const [selectedCalendarEventId, setSelectedCalendarEventId] = useState<string | null>(null);
  const [refreshVersion, setRefreshVersion] = useState(0);

  const [createOpen, setCreateOpen] = useState(false);
  const [editingRoutine, setEditingRoutine] = useState<Routine | null>(null);
  const [preset, setPreset] = useState<AutomationPreset | null>(null);

  const [callOpen, setCallOpen] = useState(false);
  const [editingCall, setEditingCall] = useState<CalendarCall | null>(null);
  const [callPresetIso, setCallPresetIso] = useState<string | null>(null);

  const [pendingDelete, setPendingDelete] = useState<Routine | null>(null);
  const [importDocs, setImportDocs] = useState<Record<string, unknown>[] | null>(null);
  const [importAgentId, setImportAgentId] = useState<number | null>(null);
  const [pausedBatchIds, setPausedBatchIds] = useState<number[]>(() => readPausedBatch());
  const [busyBulk, setBusyBulk] = useState(false);
  const [busyRoutineId, setBusyRoutineId] = useState<number | null>(null);

  const refreshData = useCallback(async () => {
    const [routineList, callList, resetList] = await Promise.all([
      api.listRoutines().catch(() => [] as Routine[]),
      api.listCalendarCalls().catch(() => [] as CalendarCall[]),
      api.getRoutineLimitResets().catch(() => [] as LimitResetEngine[]),
    ]);
    setRoutines(routineList);
    setCalls(callList);
    setLimitResets(resetList);
    setRefreshVersion((v) => v + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      api.listRoutines().catch(() => [] as Routine[]),
      api.listCalendarCalls().catch(() => [] as CalendarCall[]),
      api.getRoutineLimitResets().catch(() => [] as LimitResetEngine[]),
    ]).then(([routineList, callList, resetList]) => {
      if (!cancelled) {
        setRoutines(routineList);
        setCalls(callList);
        setLimitResets(resetList);
      }
    });

    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        if (!cancelled) void refreshData();
      }, 180);
    };
    const unsubscribe = subscribeRoutineEvents((ev) => {
      if (ev.event === "hello") return;
      scheduleRefresh();
    });
    const fallbackTimer = setInterval(() => {
      if (!cancelled) void refreshData();
    }, 30_000);

    return () => {
      cancelled = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      unsubscribe();
      clearInterval(fallbackTimer);
    };
  }, [refreshData]);

  const selectableAgents = useMemo(() => activeAgents(agents), [agents]);
  const showAgentFilter =
    tab === "list" &&
    routines.length >= FILTER_FROM_COUNT &&
    new Set(routines.map((r) => r.agent_id)).size > 1;
  const scopedRoutines = useMemo(
    () => (agentFilter === "all" ? routines : routines.filter((r) => r.agent_id === agentFilter)),
    [routines, agentFilter]
  );

  const selectedRoutine = useMemo(
    () => routines.find((r) => r.id === selectedRoutineId) ?? null,
    [routines, selectedRoutineId]
  );
  const selectedCall = useMemo(
    () => calls.find((c) => c.id === selectedCallId) ?? null,
    [calls, selectedCallId]
  );

  const pauseTargets = useMemo(() => pauseAllTargets(scopedRoutines), [scopedRoutines]);
  const resumableBatch = useMemo(
    () => pausedBatchIds.filter((id) => scopedRoutines.some((r) => r.id === id && r.paused)),
    [pausedBatchIds, scopedRoutines]
  );

  const handlePauseAll = async () => {
    if (pauseTargets.length === 0) return;
    setBusyBulk(true);
    try {
      const res = await api.bulkPauseRoutines(pauseTargets, true);
      const updatedIds = res.updated.map((r) => r.id);
      writePausedBatch(updatedIds);
      setPausedBatchIds(updatedIds);
      toast(`Paused ${updatedIds.length} automation(s)`);
      await refreshData();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : "Could not pause automations.", "danger");
    } finally {
      setBusyBulk(false);
    }
  };

  const handleResumeBatch = async () => {
    const targets = resumableBatch.length > 0 ? resumableBatch : [];
    if (targets.length === 0) return;
    setBusyBulk(true);
    try {
      const res = await api.bulkPauseRoutines(targets, false);
      writePausedBatch([]);
      setPausedBatchIds([]);
      toast(`Resumed ${res.updated.length} automation(s)`);
      await refreshData();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : "Could not resume automations.", "danger");
    } finally {
      setBusyBulk(false);
    }
  };

  const handleRunNow = async (routine: Routine) => {
    setBusyRoutineId(routine.id);
    try {
      await api.runRoutineNow(routine.id);
      toast(`Started “${routine.name}”`);
      await refreshData();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : "Could not trigger run.", "danger");
    } finally {
      setBusyRoutineId(null);
    }
  };

  const handleTogglePause = async (routine: Routine) => {
    setBusyRoutineId(routine.id);
    try {
      if (routine.paused) {
        await api.resumeRoutine(routine.id);
        writePausedBatch(pausedBatchIds.filter((id) => id !== routine.id));
        setPausedBatchIds((prev) => prev.filter((id) => id !== routine.id));
        toast(`Resumed “${routine.name}”`);
      } else {
        await api.pauseRoutine(routine.id);
        toast(`Paused “${routine.name}”`);
      }
      await refreshData();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : "Could not update routine.", "danger");
    } finally {
      setBusyRoutineId(null);
    }
  };

  const handleDeleteRoutine = async (routine: Routine) => {
    try {
      await api.deleteRoutine(routine.id);
      if (selectedRoutineId === routine.id) setSelectedRoutineId(null);
      setPendingDelete(null);
      toast(`Deleted “${routine.name}”`);
      await refreshData();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : "Could not delete automation.", "danger");
    }
  };

  const handleDuplicate = async (routine: Routine) => {
    try {
      const copy = await api.duplicateRoutine(routine.id);
      setSelectedRoutineId(copy.id);
      toast(`Created copy “${copy.name}”`);
      await refreshData();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : "Could not duplicate automation.", "danger");
    }
  };

  const handleExport = async (routine: Routine) => {
    try {
      const doc = await api.exportRoutine(routine.id);
      const blob = new Blob([JSON.stringify(doc, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${routine.name.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "automation"}.json`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
      toast("Exported automation JSON");
    } catch (err) {
      toast(err instanceof ApiError ? err.message : "Could not export automation.", "danger");
    }
  };

  const executeImport = async (targetAgentId: number, documents: Record<string, unknown>[]) => {
    try {
      const created = await api.importRoutines(targetAgentId, documents);
      toast(`Imported ${created.length} automation(s)`);
      setImportDocs(null);
      await refreshData();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : "Could not import automations.", "danger");
    }
  };

  const handleImportFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as unknown;
      const docs = normalizeImportPayload(parsed);
      if (docs.length === 0) {
        toast("JSON file contained no automation definitions.", "danger");
        return;
      }
      if (selectableAgents.length === 1) {
        await executeImport(selectableAgents[0].id, docs);
      } else if (selectableAgents.length > 1) {
        setImportAgentId(selectableAgents[0].id);
        setImportDocs(docs);
      } else {
        toast("Create an agent before importing automations.", "danger");
      }
    } catch {
      toast("Could not parse automation JSON file.", "danger");
    }
  };

  const closePanels = () => {
    setSelectedRoutineId(null);
    setSelectedCallId(null);
    setSelectedCalendarEventId(null);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-canvas text-ink">
      {/* Clean Top Bar */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-b border-line bg-raised px-4 py-3 sm:px-5">
        <div className="flex min-w-0 items-center gap-2.5">
          {!embedded && (
            <button
              type="button"
              onClick={() => (onClose ? onClose() : router.push("/chat"))}
              aria-label="Back to workspace"
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium text-muted hover:bg-hover hover:text-ink"
            >
              <ArrowLeft size={14} aria-hidden="true" />
              <span>Back</span>
            </button>
          )}
          <h1 className="text-[17px] font-semibold text-ink">Automations</h1>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {showAgentFilter && (
            <Select
              aria-label="Filter by agent"
              value={agentFilter === "all" ? "all" : String(agentFilter)}
              onChange={(e) =>
                setAgentFilter(e.target.value === "all" ? "all" : Number(e.target.value))
              }
              className="max-w-44"
            >
              <option value="all">All agents</option>
              {selectableAgents.map((a) => (
                <option key={a.id} value={String(a.id)}>
                  {a.name}
                </option>
              ))}
            </Select>
          )}

          {tab === "list" && resumableBatch.length > 0 ? (
            <Button
              size="sm"
              loading={busyBulk}
              icon={<Play size={13} aria-hidden="true" />}
              onClick={() => void handleResumeBatch()}
            >
              Resume all
            </Button>
          ) : tab === "list" && pauseTargets.length >= 2 ? (
            <Button
              size="sm"
              loading={busyBulk}
              icon={<Pause size={13} aria-hidden="true" />}
              onClick={() => void handlePauseAll()}
            >
              Pause all
            </Button>
          ) : null}

          <div
            role="tablist"
            aria-label="Automations view"
            className="inline-flex items-center rounded-lg border border-line bg-inset/60 p-0.5"
          >
            {(
              [
                ["list", "List", List],
                ["calendar", "Calendar", CalendarIcon],
                ["activity", "Activity", Activity],
              ] as const
            ).map(([key, label, Icon]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={tab === key}
                onClick={() => {
                  setTab(key);
                  if (key !== "calendar") setSelectedCalendarEventId(null);
                }}
                className={cn(
                  "inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1 text-[13px] font-medium transition-colors",
                  tab === key
                    ? "bg-raised text-ink shadow-xs"
                    : "text-muted hover:text-ink"
                )}
              >
                <Icon size={13} aria-hidden="true" />
                <span>{label}</span>
              </button>
            ))}
          </div>

          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            className="hidden"
            onChange={(e) => void handleImportFile(e)}
          />
          {tab === "list" && (
            <Button
              size="sm"
              variant="ghost"
              icon={<Upload size={13} aria-hidden="true" />}
              onClick={() => fileInputRef.current?.click()}
              title="Import automation JSON"
            >
              Import
            </Button>
          )}

          <Button
            size="sm"
            variant="primary"
            icon={<Plus size={14} aria-hidden="true" />}
            onClick={() => {
              setEditingRoutine(null);
              setPreset({ initialStep: "chat" });
              setCreateOpen(true);
            }}
          >
            New
          </Button>
        </div>
      </header>

      {/* Main Content + Right Details Drawer */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {tab === "list" && (
          <AutomationList
            routines={routines}
            calls={calls}
            agents={agents}
            limitResets={limitResets}
            agentFilter={agentFilter}
            selectedRoutineId={selectedRoutineId}
            selectedCallId={selectedCallId}
            busyRoutineId={busyRoutineId}
            onSelectRoutine={(r) => {
              setSelectedCallId(null);
              setSelectedRoutineId(r.id);
              if (r.latest_run && isUnseenRun(r.latest_run)) {
                void api.markRoutineRunSeen(r.latest_run.id).catch(() => {});
              }
            }}
            onSelectCall={(c) => {
              setSelectedRoutineId(null);
              setSelectedCallId(c.id);
            }}
            onCreateNew={() => {
              setEditingRoutine(null);
              setPreset({ initialStep: "chat" });
              setCreateOpen(true);
            }}
            onTryExample={(examplePrompt) => {
              setEditingRoutine(null);
              setPreset({ initialStep: "chat", initialChatGoal: examplePrompt });
              setCreateOpen(true);
            }}
            onEditRoutine={(r) => {
              setEditingRoutine(r);
              setPreset(null);
              setCreateOpen(true);
            }}
            onRunNow={(r) => void handleRunNow(r)}
            onTogglePause={(r) => void handleTogglePause(r)}
            onOpenThread={onOpenThread}
            onOpenSettings={(section) =>
              router.push(section ? `/settings?tab=${encodeURIComponent(section)}` : "/settings")
            }
            onReconnectApps={() => router.push("/apps")}
            onMovedAfterReset={refreshData}
          />
        )}

        {tab === "calendar" && (
          <AutomationsCalendar
            agents={agents}
            routines={routines}
            threads={threads}
            limitResets={limitResets}
            refreshVersion={refreshVersion}
            selectedEventId={selectedCalendarEventId}
            onSelectEvent={(ev) => {
              setSelectedCalendarEventId(ev.id);
              if (ev.kind === "call" && ev.call_id) {
                setSelectedRoutineId(null);
                setSelectedCallId(ev.call_id);
              } else if (ev.routine_id) {
                setSelectedCallId(null);
                setSelectedRoutineId(ev.routine_id);
                void api.markAllRoutineRunsSeen(ev.routine_id).catch(() => {});
              }
            }}
            onOpenNewAutomation={(nextPreset) => {
              setEditingRoutine(null);
              setPreset({ initialStep: "manual", ...nextPreset });
              setCreateOpen(true);
            }}
            onEditRoutine={(r) => {
              setEditingRoutine(r);
              setPreset(null);
              setCreateOpen(true);
            }}
            onOpenNewCall={(atIso) => {
              setEditingCall(null);
              setCallPresetIso(atIso ?? null);
              setCallOpen(true);
            }}
            onRefreshParent={refreshData}
            onRunNow={async (id) => {
              const target = routines.find((r) => r.id === id);
              if (target) await handleRunNow(target);
            }}
            onTogglePause={async (id) => {
              const target = routines.find((r) => r.id === id);
              if (target) await handleTogglePause(target);
            }}
            onOpenThread={onOpenThread}
          />
        )}

        {tab === "activity" && (
          <GlobalActivityView
            routines={routines}
            agents={agents}
            refreshVersion={refreshVersion}
            onSelectRoutineId={(id) => {
              setSelectedCallId(null);
              setSelectedRoutineId(id);
            }}
            onOpenThread={onOpenThread}
            onRunsChanged={() => void refreshData()}
          />
        )}

        {(selectedRoutine || selectedCall) && (
          <div className="absolute inset-y-0 right-0 z-30 flex shadow-2xl lg:static lg:shadow-none">
            <AutomationDetailsPanel
              routine={selectedRoutine}
              call={selectedCall}
              agents={agents}
              onClose={closePanels}
              onEditRoutine={(r) => {
                setEditingRoutine(r);
                setPreset(null);
                setCreateOpen(true);
              }}
              onEditCall={(c) => {
                setEditingCall(c);
                setCallPresetIso(null);
                setCallOpen(true);
              }}
              onRefresh={refreshData}
              onDuplicateRoutine={(r) => void handleDuplicate(r)}
              onExportRoutine={(r) => void handleExport(r)}
              onDeletedRoutine={(id) => {
                if (selectedRoutineId === id) setSelectedRoutineId(null);
                void refreshData();
              }}
              onOpenThread={onOpenThread}
              onOpenRoom={onOpenRoom}
              onOpenSettings={(section) =>
                router.push(section ? `/settings?tab=${encodeURIComponent(section)}` : "/settings")
              }
              onReconnectApps={() => router.push("/apps")}
            />
          </div>
        )}
      </div>

      {/* Create / Edit Routine Modal */}
      <NewAutomationDialog
        open={createOpen}
        onOpenChange={(open) => {
          setCreateOpen(open);
          if (!open) {
            setEditingRoutine(null);
            setPreset(null);
          }
        }}
        agents={agents}
        threads={threads}
        accounts={accounts}
        editing={editingRoutine}
        preset={preset}
        onSaved={(saved, created) => {
          setSelectedCallId(null);
          setSelectedRoutineId(saved.id);
          if (created && tab === "calendar" && saved.next_run_at) {
            toast(`Scheduled on calendar for ${formatWhen(saved.next_run_at, saved.timezone)}`);
          }
          void refreshData();
        }}
        onOpenCallModal={() => {
          setEditingCall(null);
          setCallPresetIso(null);
          setCallOpen(true);
        }}
        onOpenChatWithAgent={onOpenChatWithAgent}
      />

      {/* Create / Edit Multi-Agent Call Modal */}
      <CalendarCallEditor
        open={callOpen}
        onOpenChange={(open) => {
          setCallOpen(open);
          if (!open) {
            setEditingCall(null);
            setCallPresetIso(null);
          }
        }}
        agents={agents}
        editing={editingCall}
        presetAtIso={callPresetIso}
        onSaved={(saved) => {
          setSelectedRoutineId(null);
          setSelectedCallId(saved.id);
          void refreshData();
        }}
      />

      <ConfirmDialog
        open={Boolean(pendingDelete)}
        onOpenChange={(open) => !open && setPendingDelete(null)}
        title={`Delete “${pendingDelete?.name ?? ""}”?`}
        description="Deletes future schedules and its webhook address. Past chat transcripts stay intact."
        confirmLabel="Delete"
        danger
        onConfirm={() => {
          if (pendingDelete) void handleDeleteRoutine(pendingDelete);
        }}
      />

      <Dialog
        open={Boolean(importDocs)}
        onOpenChange={(open) => !open && setImportDocs(null)}
        title={`Import ${importDocs?.length ?? 0} automation(s)`}
        description="Choose which agent owns the imported automations."
        size="sm"
      >
        <div className="space-y-4">
          <label className="block space-y-1 text-sm">
            <span className="font-medium text-ink">Assign to agent</span>
            <Select
              value={importAgentId ? String(importAgentId) : ""}
              onChange={(e) => setImportAgentId(Number(e.target.value))}
            >
              {selectableAgents.map((a) => (
                <option key={a.id} value={String(a.id)}>
                  {a.name}
                </option>
              ))}
            </Select>
          </label>
          <div className="flex justify-end gap-2">
            <Button onClick={() => setImportDocs(null)}>Cancel</Button>
            <Button
              variant="primary"
              disabled={!importAgentId || !importDocs}
              onClick={() => importAgentId && importDocs && void executeImport(importAgentId, importDocs)}
            >
              Import
            </Button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}

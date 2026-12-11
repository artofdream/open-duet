"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { CheckCheck, ChevronDown, ChevronUp, ExternalLink, RefreshCw, RotateCcw, Search, Square } from "lucide-react";
import { Avatar } from "@/components/ui/Avatar";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { EmptyState } from "@/components/ui/EmptyState";
import { Select } from "@/components/ui/Select";
import { useToast } from "@/components/ui/Toast";
import { ApiError, api, type Agent, type Routine, type RoutineRun } from "@/lib/api";
import { isUnseenRun } from "@/lib/automations";
import {
  formatWhen,
  isActiveRun,
  runStateLabel,
  runStateTone,
  triggerLabel,
} from "@/lib/routines";

const PAGE_SIZE = 40;
const RUN_BADGE: Record<ReturnType<typeof runStateTone>, "success" | "warning" | "danger" | "accent" | "neutral"> = {
  ok: "success",
  warn: "warning",
  bad: "danger",
  busy: "accent",
  muted: "neutral",
};

export function GlobalActivityView({
  routines,
  agents,
  refreshVersion,
  onSelectRoutineId,
  onOpenThread,
  onRunsChanged,
}: {
  routines: readonly Routine[];
  agents: readonly Agent[];
  refreshVersion: number;
  onSelectRoutineId: (routineId: number) => void;
  onOpenThread?: (threadId: number) => void;
  onRunsChanged: () => void;
}) {
  const router = useRouter();
  const toast = useToast();
  const [routineFilter, setRoutineFilter] = useState<string>("all");
  const [agentFilter, setAgentFilter] = useState<string>("all");
  const [stateFilter, setStateFilter] = useState<string>("all");
  const [triggerFilter, setTriggerFilter] = useState<string>("all");
  const [rangePreset, setRangePreset] = useState<"all" | "24h" | "7d" | "30d">("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [expandedRunId, setExpandedRunId] = useState<number | null>(null);
  const [runs, setRuns] = useState<RoutineRun[]>([]);
  const [loading, setLoading] = useState(true);
  const [hasMore, setHasMore] = useState(false);

  const rangeStartFor = (preset: "all" | "24h" | "7d" | "30d"): string | undefined => {
    if (preset === "all") return undefined;
    const hours = preset === "24h" ? 24 : preset === "7d" ? 24 * 7 : 24 * 30;
    return new Date(Date.now() - hours * 3_600_000).toISOString();
  };

  const loadRuns = useCallback(
    async (offset = 0, append = false) => {
      setLoading(true);
      try {
        const start = rangeStartFor(rangePreset);
        const res = await api.listAllRoutineRuns({
          ...(routineFilter !== "all" ? { routine_id: Number(routineFilter) } : {}),
          ...(agentFilter !== "all" ? { agent_id: Number(agentFilter) } : {}),
          ...(stateFilter !== "all" ? { state: stateFilter } : {}),
          ...(triggerFilter !== "all" ? { trigger: triggerFilter } : {}),
          ...(start ? { start } : {}),
          limit: PAGE_SIZE,
          offset,
        });
        setRuns((prev) => (append ? [...prev, ...res] : res));
        setHasMore(res.length === PAGE_SIZE);
      } catch {
        if (!append) setRuns([]);
        setHasMore(false);
      } finally {
        setLoading(false);
      }
    },
    [routineFilter, agentFilter, stateFilter, triggerFilter, rangePreset]
  );

  useEffect(() => {
    let cancelled = false;
    const start = rangeStartFor(rangePreset);
    api
      .listAllRoutineRuns({
        ...(routineFilter !== "all" ? { routine_id: Number(routineFilter) } : {}),
        ...(agentFilter !== "all" ? { agent_id: Number(agentFilter) } : {}),
        ...(stateFilter !== "all" ? { state: stateFilter } : {}),
        ...(triggerFilter !== "all" ? { trigger: triggerFilter } : {}),
        ...(start ? { start } : {}),
        limit: PAGE_SIZE,
        offset: 0,
      })
      .then((res) => {
        if (!cancelled) {
          setRuns(res);
          setHasMore(res.length === PAGE_SIZE);
          setLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setRuns([]);
          setHasMore(false);
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [routineFilter, agentFilter, stateFilter, triggerFilter, rangePreset, refreshVersion]);

  const routineMap = new Map(routines.map((r) => [r.id, r]));
  const agentMap = new Map(agents.map((a) => [a.id, a]));
  const qLower = searchQuery.trim().toLowerCase();
  const visibleRuns = qLower
    ? runs.filter((run) => {
        const routine = routineMap.get(run.routine_id);
        const hay = `${routine?.name ?? ""}\n${run.prompt ?? ""}\n${run.result ?? ""}\n${run.error ?? ""}`.toLowerCase();
        return hay.includes(qLower);
      })
    : runs;
  const unseenCount = visibleRuns.filter((r) => isUnseenRun(r)).length;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-raised px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-44">
            <Search
              size={13}
              aria-hidden="true"
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted"
            />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search runs or errors…"
              aria-label="Search runs"
              className="w-full rounded-field border border-line bg-canvas py-1.5 pl-8 pr-2.5 text-xs text-ink placeholder:text-muted"
            />
          </div>

          <Select value={routineFilter} onChange={(e) => setRoutineFilter(e.target.value)} aria-label="Filter by automation" containerClassName="w-40">
            <option value="all">All automations</option>
            {routines.map((r) => (
              <option key={r.id} value={String(r.id)}>
                {r.name}
              </option>
            ))}
          </Select>

          <Select value={agentFilter} onChange={(e) => setAgentFilter(e.target.value)} aria-label="Filter by agent" containerClassName="w-36">
            <option value="all">All agents</option>
            {agents.map((a) => (
              <option key={a.id} value={String(a.id)}>
                {a.name}
              </option>
            ))}
          </Select>

          <Select value={stateFilter} onChange={(e) => setStateFilter(e.target.value)} aria-label="Filter by run state" containerClassName="w-36">
            <option value="all">All states</option>
            <option value="running">Running</option>
            <option value="needs_input">Needs approval</option>
            <option value="completed">Completed</option>
            <option value="failed">Failed</option>
            <option value="cancelled">Cancelled</option>
            <option value="missed">Missed</option>
            <option value="skipped">Skipped</option>
          </Select>

          <Select value={triggerFilter} onChange={(e) => setTriggerFilter(e.target.value)} aria-label="Filter by trigger" containerClassName="w-36">
            <option value="all">All triggers</option>
            <option value="schedule">Scheduled</option>
            <option value="manual">Manual</option>
            <option value="webhook">Webhook</option>
            <option value="app_event">App event</option>
            <option value="limit_reset">Limit reset</option>
            <option value="startup">On startup</option>
            <option value="retry">Retry</option>
          </Select>

          <Select
            value={rangePreset}
            onChange={(e) => setRangePreset(e.target.value as "all" | "24h" | "7d" | "30d")}
            aria-label="Filter by date range"
            containerClassName="w-32"
          >
            <option value="all">All time</option>
            <option value="24h">Last 24 hours</option>
            <option value="7d">Last 7 days</option>
            <option value="30d">Last 30 days</option>
          </Select>
        </div>

        <div className="flex items-center gap-2">
          {unseenCount > 0 && (
            <Button
              size="sm"
              icon={<CheckCheck size={13} />}
              onClick={async () => {
                await api.markAllRoutineRunsSeen();
                toast("All runs marked seen");
                onRunsChanged();
                loadRuns(0, false);
              }}
            >
              Mark all seen ({unseenCount})
            </Button>
          )}
          <Button size="sm" variant="ghost" icon={<RefreshCw size={13} />} onClick={() => loadRuns(0, false)}>
            Refresh
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {visibleRuns.length === 0 && !loading ? (
          <EmptyState
            title="No automation runs found"
            description="Execution history across all automations will appear here as runs execute."
          />
        ) : (
          <div className="space-y-2">
            {visibleRuns.map((run) => {
              const routine = routineMap.get(run.routine_id);
              const agent = routine ? agentMap.get(routine.agent_id) : undefined;
              const tone = runStateTone(run.state);
              const unseen = isUnseenRun(run);
              const active = isActiveRun(run);
              const expanded = expandedRunId === run.id;

              return (
                <div
                  key={run.id}
                  className="space-y-2 rounded-card border border-line bg-raised p-3 text-xs"
                >
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        {agent && <Avatar agentId={agent.id} name={agent.name} size="sm" />}
                        <button
                          type="button"
                          onClick={() => onSelectRoutineId(run.routine_id)}
                          className="cursor-pointer truncate text-sm font-semibold text-ink hover:text-accent hover:underline"
                        >
                          {routine?.name ?? `Automation #${run.routine_id}`}
                        </button>
                        {unseen && <span className="size-2 rounded-full bg-accent" title="Unseen run" />}
                        <Badge tone={RUN_BADGE[tone]}>{runStateLabel(run.state)}</Badge>
                        <Badge>{triggerLabel(run.trigger)}</Badge>
                        {run.outcome && <Badge>{run.outcome}</Badge>}
                      </div>
                      {run.error && <div className="text-danger">{run.error}</div>}
                      {run.result && (
                        <div className={expanded ? "whitespace-pre-wrap text-ink" : "line-clamp-2 text-muted"}>
                          {run.result}
                        </div>
                      )}
                      <div className="text-[11px] text-muted">
                        {formatWhen(run.started_at || run.created_at, routine?.timezone)}
                        {run.attempt > 1 ? ` · Attempt #${run.attempt}` : ""}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                        onClick={() => setExpandedRunId(expanded ? null : run.id)}
                      >
                        {expanded ? "Hide" : "Inspect"}
                      </Button>
                      <Button
                        size="sm"
                        icon={<RotateCcw size={11} />}
                        onClick={async () => {
                          try {
                            await api.runRoutineNow(run.routine_id, {
                              ...(run.trigger_payload
                                ? { payload: JSON.stringify(run.trigger_payload) }
                                : {}),
                            });
                            toast("Rerun started");
                            onRunsChanged();
                            loadRuns(0, false);
                          } catch (err) {
                            toast(err instanceof ApiError ? err.message : "Could not rerun", "danger");
                          }
                        }}
                      >
                        Rerun
                      </Button>
                      {run.thread_id && (
                        <Button
                          size="sm"
                          icon={<ExternalLink size={12} />}
                          onClick={() => {
                            if (unseen) api.markRoutineRunSeen(run.id).catch(() => {});
                            if (onOpenThread) onOpenThread(run.thread_id!);
                            else router.push(`/chat?thread=${run.thread_id}`);
                          }}
                        >
                          Thread
                        </Button>
                      )}
                      {active && (
                        <Button
                          size="sm"
                          variant="danger"
                          icon={<Square size={11} />}
                          onClick={async () => {
                            try {
                              await api.cancelRoutineRun(run.routine_id, run.id);
                              toast("Run cancelled");
                              onRunsChanged();
                              loadRuns(0, false);
                            } catch (err) {
                              toast(err instanceof ApiError ? err.message : "Could not cancel run", "danger");
                            }
                          }}
                        >
                          Stop
                        </Button>
                      )}
                    </div>
                  </div>

                  {expanded && (
                    <div className="space-y-2 border-t border-line/60 pt-2 text-[11px]">
                      {run.prompt && (
                        <div className="space-y-0.5">
                          <div className="font-medium text-muted">Effective prompt</div>
                          <pre className="max-h-36 overflow-y-auto whitespace-pre-wrap rounded border border-line bg-inset/40 p-2 font-sans text-ink">
                            {run.prompt}
                          </pre>
                        </div>
                      )}
                      {run.trigger_payload && (
                        <div className="space-y-0.5">
                          <div className="font-medium text-muted">Trigger payload</div>
                          <pre className="max-h-28 overflow-y-auto whitespace-pre-wrap rounded border border-line bg-inset/40 p-2 font-mono text-[10px] text-ink">
                            {JSON.stringify(run.trigger_payload, null, 2)}
                          </pre>
                        </div>
                      )}
                      {run.outcome_details && (
                        <div className="space-y-0.5">
                          <div className="font-medium text-muted">Outcome details</div>
                          <pre className="max-h-24 overflow-y-auto whitespace-pre-wrap rounded border border-line bg-inset/40 p-2 font-mono text-[10px] text-ink">
                            {JSON.stringify(run.outcome_details, null, 2)}
                          </pre>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}

            {hasMore && (
              <div className="pt-2 text-center">
                <Button size="sm" loading={loading} onClick={() => loadRuns(runs.length, true)}>
                  Load older runs
                </Button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

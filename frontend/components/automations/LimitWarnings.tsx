"use client";

import { useState } from "react";
import { Hourglass } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { ApiError, api, type Agent, type LimitResetEngine, type Routine } from "@/lib/api";
import { isNearQuotaLimit, limitResetLabel } from "@/lib/automations";

/** Shows each AI engine near/at its usage limit, with one button to reschedule due routines until after reset. */
export function LimitWarnings({
  limitResets,
  routines,
  agents,
  agentFilter = "all",
  onMoved,
}: {
  limitResets: readonly LimitResetEngine[];
  routines: readonly Routine[];
  agents: readonly Agent[];
  agentFilter?: number | "all";
  onMoved: () => Promise<void> | void;
}) {
  const [busyEngine, setBusyEngine] = useState<string | null>(null);
  const [movedEngine, setMovedEngine] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const visible = limitResets.filter(isNearQuotaLimit);
  if (visible.length === 0) return null;

  const moveDueAfterReset = async (limit: LimitResetEngine, due: Routine[]) => {
    setBusyEngine(limit.engine);
    setError(null);
    try {
      for (const r of due) {
        await api.moveRoutineAfterReset({
          routine_id: r.id,
          engine: limit.engine,
          ...(limit.resets_at ? { reset_at: limit.resets_at } : {}),
        });
      }
      setMovedEngine(limit.engine);
      await onMoved();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not reschedule routines.");
    } finally {
      setBusyEngine(null);
    }
  };

  return (
    <section aria-label="AI usage limits" className="mb-4 space-y-2">
      {visible.map((limit) => {
        const resetMs = limit.resets_at ? Date.parse(limit.resets_at) : null;
        const due = routines.filter((r) => {
          if (agentFilter !== "all" && r.agent_id !== agentFilter) return false;
          if (r.paused || !r.next_run_at || r.schedule_kind === "manual" || r.schedule_kind === "limit_reset") {
            return false;
          }
          const agent = agents.find((a) => a.id === r.agent_id);
          if (!agent || agent.provider !== limit.engine) return false;
          if (!resetMs || !Number.isFinite(resetMs)) return false;
          return Date.parse(r.next_run_at) <= resetMs;
        });

        const count = agentFilter === "all" ? Math.max(due.length, limit.due_before_reset) : due.length;

        return (
          <div
            key={limit.engine}
            role="status"
            className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl border border-warning/40 bg-warning/10 px-3.5 py-2.5 text-[13px] text-ink"
          >
            <Hourglass size={15} aria-hidden="true" className="shrink-0 text-warning" />
            <span className="font-medium tabular-nums">{limitResetLabel(limit)}</span>
            {count > 0 ? (
              <>
                <span className="text-muted">
                  {count === 1 ? "1 automation due before reset" : `${count} automations due before reset`}
                </span>
                {due.length > 0 && (
                  <Button
                    size="sm"
                    variant="primary"
                    loading={busyEngine === limit.engine}
                    onClick={() => void moveDueAfterReset(limit, due)}
                    className="ml-auto"
                  >
                    Move after reset
                  </Button>
                )}
              </>
            ) : movedEngine === limit.engine ? (
              <span className="text-muted">Moved to run after reset</span>
            ) : null}
          </div>
        );
      })}
      {error && (
        <p role="alert" className="text-xs text-danger">
          {error}
        </p>
      )}
    </section>
  );
}

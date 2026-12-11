"use client";

import { useState } from "react";
import { PhoneCall, Plus, Search, Zap } from "lucide-react";
import { FixButton, StatusMark } from "@/components/automations/AutomationStatusControls";
import { LimitWarnings } from "@/components/automations/LimitWarnings";
import { Button } from "@/components/ui/Button";
import { Switch } from "@/components/ui/Switch";
import type { Agent, CalendarCall, LimitResetEngine, Routine } from "@/lib/api";
import {
  automationHumanStatus,
  automationSentence,
  filterAutomations,
  isProblemRunState,
  isUnseenRun,
  runLine,
  sortAutomations,
  statusLine,
} from "@/lib/automations";
import { cn } from "@/lib/cn";
import { formatWhen, routineStatus } from "@/lib/routines";

const EXAMPLE_PROMPT = "Every weekday at 9 AM, summarize my unread emails and post the top three.";

export function AutomationList({
  routines,
  calls,
  agents,
  limitResets = [],
  agentFilter = "all",
  selectedRoutineId,
  selectedCallId,
  busyRoutineId = null,
  onSelectRoutine,
  onSelectCall,
  onCreateNew,
  onTryExample,
  onEditRoutine,
  onRunNow,
  onTogglePause,
  onOpenThread,
  onOpenSettings,
  onReconnectApps,
  onMovedAfterReset,
}: {
  routines: readonly Routine[];
  calls: readonly CalendarCall[];
  agents: readonly Agent[];
  limitResets?: readonly LimitResetEngine[];
  agentFilter?: number | "all";
  selectedRoutineId: number | null;
  selectedCallId: number | null;
  busyRoutineId?: number | null;
  onSelectRoutine: (routine: Routine) => void;
  onSelectCall: (call: CalendarCall) => void;
  onCreateNew: () => void;
  onTryExample?: (examplePrompt: string) => void;
  onEditRoutine: (routine: Routine) => void;
  onRunNow: (routine: Routine) => void;
  onTogglePause: (routine: Routine) => void;
  onOpenThread?: (threadId: number) => void;
  onOpenSettings?: (section?: string) => void;
  onReconnectApps?: () => void;
  onMovedAfterReset: () => Promise<void> | void;
}) {
  const [query, setQuery] = useState("");

  const agentName = (id: number) => agents.find((a) => a.id === id)?.name ?? "Agent";
  const scoped = sortAutomations(
    filterAutomations(routines, { agentId: agentFilter, query }),
    "priority"
  );
  const showSearch = routines.length >= 6 || query.trim().length > 0;
  const emptyWorkspace = routines.length === 0 && calls.length === 0;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto bg-canvas">
      <div className="mx-auto w-full max-w-3xl p-4 sm:p-6">
        <LimitWarnings
          limitResets={limitResets}
          routines={routines}
          agents={agents}
          agentFilter={agentFilter}
          onMoved={onMovedAfterReset}
        />

        {emptyWorkspace ? (
          <section aria-label="No automations yet" className="px-6 py-16 text-center">
            <div className="mx-auto mb-4 flex size-12 items-center justify-center rounded-2xl bg-accent/10 text-accent">
              <Zap size={22} aria-hidden="true" />
            </div>
            <h2 className="text-[17px] font-semibold text-ink">
              Turn repetitive work into automations
            </h2>
            {onTryExample ? (
              <button
                type="button"
                onClick={() => onTryExample(EXAMPLE_PROMPT)}
                className="mt-3 cursor-pointer text-sm text-accent underline-offset-4 hover:underline"
              >
                Try: “{EXAMPLE_PROMPT}”
              </button>
            ) : (
              <p className="mt-2 text-sm text-muted">{EXAMPLE_PROMPT}</p>
            )}
            <div className="mt-6">
              <Button
                variant="primary"
                icon={<Plus size={15} aria-hidden="true" />}
                onClick={onCreateNew}
              >
                New automation
              </Button>
            </div>
          </section>
        ) : (
          <div className="space-y-4">
            {showSearch && (
              <div className="relative">
                <Search
                  size={14}
                  aria-hidden="true"
                  className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted"
                />
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search automations…"
                  aria-label="Search automations"
                  className="h-9 w-full rounded-xl border border-line bg-raised pl-9 pr-3 text-sm text-ink outline-none placeholder:text-muted focus:border-accent"
                />
              </div>
            )}

            {scoped.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-line bg-raised/50 p-8 text-center text-sm text-muted">
                No automations match your filter.
              </div>
            ) : (
              <ul
                aria-label="Automations"
                className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-raised"
              >
                {scoped.map((routine) => {
                  const status = automationHumanStatus(routine);
                  const sentence = automationSentence(routine, agentName(routine.agent_id));
                  const name = routine.name.trim();
                  const latest = routine.latest_run;
                  const unseenProblem =
                    latest && isUnseenRun(latest) && isProblemRunState(latest.state)
                      ? runLine(latest)
                      : null;
                  const lifecycle = routineStatus(routine);
                  const isSelected = selectedRoutineId === routine.id;

                  return (
                    <li
                      key={routine.id}
                      data-automation={routine.id}
                      data-automation-status={status.state}
                      className={cn(
                        "relative flex items-start gap-3 px-4 py-3.5 transition-colors hover:bg-hover/60",
                        isSelected && "bg-accent/[0.06]"
                      )}
                    >
                      <StatusMark status={status} className="mt-[6px]" />

                      <div className="min-w-0 flex-1">
                        <button
                          type="button"
                          onClick={() => onSelectRoutine(routine)}
                          className="block cursor-pointer text-left text-[15px] font-medium leading-snug text-ink after:absolute after:inset-0 hover:text-accent"
                        >
                          {name || sentence}
                        </button>

                        {name && (
                          <div className="mt-0.5 text-[13px] text-ink/85">{sentence}</div>
                        )}

                        {status.state === "needs-you" ? (
                          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[13px] text-warning">
                            <span>Needs you — {status.reason}</span>
                            <FixButton
                              routine={routine}
                              status={status}
                              busy={busyRoutineId === routine.id}
                              onAnswer={onOpenThread}
                              onOpenSettings={onOpenSettings}
                              onReconnectApps={onReconnectApps}
                              onEdit={() => onEditRoutine(routine)}
                              onRunNow={() => onRunNow(routine)}
                              className="relative z-10"
                            />
                          </div>
                        ) : (
                          <div className="mt-0.5 text-[13px] text-muted">
                            {statusLine(routine)}
                          </div>
                        )}

                        {unseenProblem && (
                          <button
                            type="button"
                            onClick={() => onSelectRoutine(routine)}
                            className="relative z-10 mt-1 flex items-baseline gap-2 text-left text-[13px] text-danger hover:underline"
                          >
                            <span
                              aria-hidden="true"
                              className="size-2 shrink-0 self-center rounded-full bg-danger"
                            />
                            <span>
                              {unseenProblem.when} {unseenProblem.mark} {unseenProblem.text}
                            </span>
                          </button>
                        )}
                      </div>

                      {lifecycle !== "done" && (
                        <div className="relative z-10 mt-0.5 shrink-0">
                          <Switch
                            checked={!routine.paused}
                            disabled={busyRoutineId === routine.id}
                            aria-label={`${routine.paused ? "Resume" : "Pause"} ${routine.name}`}
                            onChange={() => onTogglePause(routine)}
                          />
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}

            {calls.length > 0 && (
              <section className="space-y-2 pt-2">
                <h2 className="px-1 text-xs font-semibold uppercase tracking-wide text-muted">
                  Scheduled calls ({calls.length})
                </h2>
                <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-raised">
                  {calls.map((call) => (
                    <li key={call.id}>
                      <button
                        type="button"
                        onClick={() => onSelectCall(call)}
                        className={cn(
                          "flex w-full cursor-pointer items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-hover/60",
                          selectedCallId === call.id && "bg-accent/[0.06]"
                        )}
                      >
                        <PhoneCall size={15} aria-hidden="true" className="shrink-0 text-accent" />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-sm font-medium text-ink">{call.name}</div>
                          <div className="text-xs text-muted">
                            {call.next_run_at ? `Next ${formatWhen(call.next_run_at, call.timezone)}` : "Completed"}
                            {" · "}
                            {call.duration_minutes}m
                            {" · "}
                            {call.agent_ids.length} {call.agent_ids.length === 1 ? "agent" : "agents"}
                          </div>
                        </div>
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

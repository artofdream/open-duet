"use client";

import { useState, type DragEvent } from "react";
import { GripVertical, Hourglass, Search, UsersRound } from "lucide-react";
import { MiniMonth } from "@/components/automations/MiniMonth";
import { Avatar } from "@/components/ui/Avatar";
import { activeAgents } from "@/lib/agents";
import type { Agent, LimitResetEngine, RoutineCalendarEvent } from "@/lib/api";
import { formatTimeDisplay } from "@/lib/routine-calendar";

export type CalendarVisibilityFilter = {
  showRoutines: boolean;
  showRuns: boolean;
  showCalls: boolean;
  showPaused: boolean;
  agentId: number | "all";
};

export function CalendarSidebar({
  selectedDate,
  onSelectDate,
  monthCursor,
  onChangeMonth,
  eventCountsByDay,
  agents,
  limitResets = [],
  filter,
  onChangeFilter,
  onQuickScheduleAgent,
  onDropEventOnDate,
  onDropAgentOnDate,
  onDropAgentLimitReset,
  onDropRoutineAtLimitReset,
}: {
  selectedDate: Date;
  onSelectDate: (date: Date) => void;
  monthCursor: Date;
  onChangeMonth: (date: Date) => void;
  eventCountsByDay: Map<string, number>;
  agents: readonly Agent[];
  limitResets?: readonly LimitResetEngine[];
  filter: CalendarVisibilityFilter;
  onChangeFilter: (next: CalendarVisibilityFilter) => void;
  onQuickScheduleAgent?: (agentId: number) => void;
  onDropEventOnDate?: (event: RoutineCalendarEvent, dateKey: string) => void;
  onDropAgentOnDate?: (agentId: number, dateKey: string) => void;
  onDropAgentLimitReset?: (agentId: number, engine?: string, engineName?: string) => void;
  onDropRoutineAtLimitReset?: (routineId: number, engine: LimitResetEngine) => void;
}) {
  const [query, setQuery] = useState("");
  const [overEngine, setOverEngine] = useState<string | null>(null);
  const selectable = activeAgents(agents);
  const q = query.trim().toLowerCase();
  const filteredAgents = q
    ? selectable.filter((a) => `${a.name} ${a.title ?? ""} ${a.description ?? ""}`.toLowerCase().includes(q))
    : selectable;

  const handleResetDragOver = (engine: string, e: DragEvent<HTMLDivElement>) => {
    const types = e.dataTransfer.types;
    if (
      types.includes("application/x-agent-id") ||
      types.includes("application/x-calendar-event")
    ) {
      e.preventDefault();
      if (overEngine !== engine) setOverEngine(engine);
    }
  };

  const handleResetDrop = (limit: LimitResetEngine, e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setOverEngine(null);
    const agentRaw = e.dataTransfer.getData("application/x-agent-id");
    if (agentRaw && onDropAgentLimitReset) {
      const aid = Number(agentRaw);
      if (Number.isFinite(aid) && aid > 0) {
        onDropAgentLimitReset(aid, limit.engine, limit.name);
        return;
      }
    }
    const evRaw = e.dataTransfer.getData("application/x-calendar-event");
    if (evRaw && onDropRoutineAtLimitReset) {
      try {
        const parsed = JSON.parse(evRaw) as RoutineCalendarEvent;
        if (parsed.kind === "routine" && parsed.routine_id) {
          onDropRoutineAtLimitReset(parsed.routine_id, limit);
        }
      } catch {
        // ignore malformed drag payload
      }
    }
  };

  return (
    <aside className="hidden w-64 shrink-0 flex-col overflow-hidden border-r border-line bg-inset/20 lg:flex">
      <div className="p-3">
        <MiniMonth
          selectedDate={selectedDate}
          onSelectDate={onSelectDate}
          monthCursor={monthCursor}
          onChangeMonth={onChangeMonth}
          eventCountsByDay={eventCountsByDay}
          onDropEventOnDate={onDropEventOnDate}
          onDropAgentOnDate={onDropAgentOnDate}
        />
      </div>

      <div className="mx-3 border-t border-line" />

      <section
        aria-labelledby="calendar-agents-heading"
        className="flex min-h-0 flex-1 flex-col px-3 pb-3 pt-3"
      >
        <div className="mb-2 flex items-center justify-between px-1">
          <div
            id="calendar-agents-heading"
            className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted"
          >
            <UsersRound size={12} aria-hidden="true" />
            <span>My agents</span>
          </div>
          <div className="flex items-center gap-1.5">
            {filter.agentId !== "all" && (
              <button
                type="button"
                onClick={() => onChangeFilter({ ...filter, agentId: "all" })}
                className="cursor-pointer text-[11px] font-medium text-accent hover:underline"
              >
                Show all
              </button>
            )}
            <span className="rounded-full bg-raised px-1.5 py-0.5 text-[10px] tabular-nums text-muted">
              {selectable.length}
            </span>
          </div>
        </div>

        <label className="relative mb-2 block">
          <span className="sr-only">Search agents</span>
          <Search
            size={12}
            aria-hidden="true"
            className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted"
          />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search agents…"
            className="h-8 w-full rounded-lg border border-line bg-raised pl-7 pr-2.5 text-xs text-ink outline-none placeholder:text-muted focus:border-accent"
          />
        </label>

        <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto pr-0.5">
          {filteredAgents.map((agent) => {
            const active = filter.agentId === agent.id;
            return (
              <div
                key={agent.id}
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.setData("application/x-agent-id", String(agent.id));
                  e.dataTransfer.effectAllowed = "copy";
                }}
                onClick={() =>
                  onChangeFilter({
                    ...filter,
                    agentId: active ? "all" : agent.id,
                  })
                }
                onDoubleClick={() => onQuickScheduleAgent?.(agent.id)}
                title={`Drag ${agent.name} onto any calendar slot`}
                className={`group flex cursor-grab items-center gap-2 rounded-xl px-2 py-1.5 text-xs transition active:cursor-grabbing ${
                  active ? "bg-accent/15 font-medium text-ink" : "text-ink hover:bg-hover"
                }`}
              >
                <GripVertical
                  size={12}
                  aria-hidden="true"
                  className="shrink-0 text-muted/50 group-hover:text-muted"
                />
                <Avatar agentId={agent.id} name={agent.name} size="sm" />
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium text-ink">{agent.name}</div>
                  {agent.title && (
                    <div className="truncate text-[10px] text-muted">{agent.title}</div>
                  )}
                </div>
                <span className="shrink-0 rounded-full border border-line px-1.5 py-0.5 text-[9px] text-muted">
                  Drag
                </span>
              </div>
            );
          })}

          {filteredAgents.length === 0 && (
            <div className="px-2 py-6 text-center text-xs text-muted">
              {selectable.length === 0 ? "No active agents." : "No matching agents."}
            </div>
          )}
        </div>

        {/* Droppable Limit-Reset Targets */}
        {limitResets.length > 0 && (
          <div className="mt-2 space-y-1 border-t border-line pt-2">
            <div className="px-1 text-[10px] font-semibold uppercase tracking-wider text-muted">
              Drop to run after reset
            </div>
            {limitResets.map((limit) => (
              <div
                key={limit.engine}
                data-drop-reset={limit.engine}
                onDragOver={(e) => handleResetDragOver(limit.engine, e)}
                onDragLeave={() => {
                  if (overEngine === limit.engine) setOverEngine(null);
                }}
                onDrop={(e) => handleResetDrop(limit, e)}
                className={`flex items-center gap-1.5 rounded-lg border border-dashed px-2 py-1.5 text-[11px] transition-colors ${
                  overEngine === limit.engine
                    ? "border-accent bg-accent/15 text-accent"
                    : "border-warning/50 bg-warning/[0.06] text-ink"
                }`}
              >
                <Hourglass size={12} className="shrink-0 text-warning" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate font-medium">
                  {limit.name}
                  {limit.resets_at ? ` · ${formatTimeDisplay(limit.resets_at)}` : ""}
                </span>
              </div>
            ))}
          </div>
        )}

        <p className="mt-2 px-1 text-[10px] leading-relaxed text-muted">
          Drag events to reschedule, or drag an agent onto any slot.
        </p>

        <details className="mt-2 border-t border-line pt-2 text-xs">
          <summary className="cursor-pointer select-none px-1 text-[11px] font-medium text-muted hover:text-ink">
            Layers
          </summary>
          <div className="mt-1.5 space-y-1">
            {(
              [
                ["showRoutines", "Scheduled routines"],
                ["showCalls", "Scheduled calls"],
                ["showRuns", "Past runs"],
                ["showPaused", "Paused"],
              ] as const
            ).map(([key, label]) => (
              <label
                key={key}
                className="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 text-xs text-ink hover:bg-hover"
              >
                <input
                  type="checkbox"
                  checked={filter[key]}
                  onChange={(e) => onChangeFilter({ ...filter, [key]: e.target.checked })}
                  className="accent-accent"
                />
                <span>{label}</span>
              </label>
            ))}
          </div>
        </details>
      </section>
    </aside>
  );
}

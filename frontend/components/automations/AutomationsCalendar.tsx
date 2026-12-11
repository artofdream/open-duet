"use client";

import { useCallback, useEffect, useMemo, useState, type DragEvent, type PointerEvent as ReactPointerEvent } from "react";
import { ChevronLeft, ChevronRight, GripVertical, PauseCircle, PanelLeft, PhoneCall, Plus } from "lucide-react";
import { CalendarGrid } from "@/components/automations/CalendarGrid";
import {
  CalendarSidebar,
  type CalendarVisibilityFilter,
} from "@/components/automations/CalendarSidebar";
import type { AutomationPreset } from "@/components/automations/NewAutomationDialog";
import { PausedListModal } from "@/components/automations/PausedListModal";
import {
  QuickComposer,
  type QuickComposerSeed,
} from "@/components/automations/QuickComposer";
import { Banner } from "@/components/ui/Banner";
import { Button } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { useToast } from "@/components/ui/Toast";
import {
  ApiError,
  api,
  type Agent,
  type LimitResetEngine,
  type Routine,
  type RoutineCalendarEvent,
  type Thread,
} from "@/lib/api";
import { cn } from "@/lib/cn";
import { identityVar } from "@/lib/identity";
import {
  addDays,
  formatDateKey,
  formatMinutesAsTime,
  formatTimeDisplay,
  getMonthGridDays,
  getWeekDays,
  groupEventsByDay,
  isDraggableCalendarEvent,
  isTimeRangeInPast,
  localDateTimeToUtcIso,
  minutesFromMidnight,
} from "@/lib/routine-calendar";
import { browserTimezone } from "@/lib/routines";

type CalendarViewMode = "day" | "week" | "month";

export function AutomationsCalendar({
  agents,
  routines = [],
  threads = [],
  limitResets = [],
  refreshVersion,
  selectedEventId,
  onSelectEvent,
  onOpenNewAutomation,
  onEditRoutine,
  onOpenNewCall,
  onRefreshParent,
  onRunNow,
  onTogglePause,
  onOpenThread,
}: {
  agents: readonly Agent[];
  routines?: readonly Routine[];
  threads?: readonly Thread[];
  limitResets?: readonly LimitResetEngine[];
  refreshVersion: number;
  selectedEventId?: string | null;
  onSelectEvent: (event: RoutineCalendarEvent) => void;
  onOpenNewAutomation: (preset: AutomationPreset) => void;
  onEditRoutine?: (routine: Routine) => void;
  onOpenNewCall: (presetAtIso?: string | null) => void;
  onRefreshParent?: () => Promise<void> | void;
  onRunNow?: (routineId: number) => Promise<void> | void;
  onTogglePause?: (routineId: number, currentlyPaused: boolean) => Promise<void> | void;
  onOpenThread?: (threadId: number) => void;
}) {
  const toast = useToast();
  const timeZone = browserTimezone();

  const [view, setView] = useState<CalendarViewMode>("week");
  const [anchorDate, setAnchorDate] = useState<Date>(() => new Date());
  const [monthCursor, setMonthCursor] = useState<Date>(() => new Date());
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [quickSeed, setQuickSeed] = useState<QuickComposerSeed | null>(null);
  const [pausedOpen, setPausedOpen] = useState(false);
  const [pendingSeriesMove, setPendingSeriesMove] = useState<{
    event: RoutineCalendarEvent;
    targetIso: string;
  } | null>(null);
  const [movingBusy, setMovingBusy] = useState(false);
  const [filter, setFilter] = useState<CalendarVisibilityFilter>({
    showRoutines: true,
    showRuns: true,
    showCalls: true,
    showPaused: false,
    agentId: "all",
  });

  const [events, setEvents] = useState<RoutineCalendarEvent[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [calendarError, setCalendarError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const visibleDays = useMemo(() => {
    if (view === "day") return [anchorDate];
    if (view === "week") return getWeekDays(anchorDate, 0);
    return getMonthGridDays(anchorDate.getFullYear(), anchorDate.getMonth(), 0);
  }, [view, anchorDate]);

  const rangeStartIso = useMemo(() => {
    const first = visibleDays[0];
    return new Date(first.getFullYear(), first.getMonth(), first.getDate(), 0, 0, 0, 0).toISOString();
  }, [visibleDays]);

  const rangeEndIso = useMemo(() => {
    const last = visibleDays[visibleDays.length - 1];
    return new Date(last.getFullYear(), last.getMonth(), last.getDate(), 23, 59, 59, 999).toISOString();
  }, [visibleDays]);

  const fetchCalendar = useCallback(async () => {
    try {
      const res = await api.getRoutineCalendar({
        start: rangeStartIso,
        end: rangeEndIso,
        include_paused: filter.showPaused,
        ...(filter.agentId !== "all" ? { agent_id: filter.agentId } : {}),
      });
      setEvents(res.events);
      setWarnings(res.warnings ?? []);
      setCalendarError(null);
    } catch (err) {
      setEvents([]);
      setWarnings([]);
      setCalendarError(
        err instanceof ApiError
          ? err.status === 404
            ? "Calendar endpoint unavailable on the running backend."
            : err.message
          : "Could not load calendar events."
      );
    } finally {
      setLoading(false);
    }
  }, [rangeStartIso, rangeEndIso, filter.showPaused, filter.agentId]);

  useEffect(() => {
    let cancelled = false;
    api
      .getRoutineCalendar({
        start: rangeStartIso,
        end: rangeEndIso,
        include_paused: filter.showPaused,
        ...(filter.agentId !== "all" ? { agent_id: filter.agentId } : {}),
      })
      .then((res) => {
        if (!cancelled) {
          setEvents(res.events);
          setWarnings(res.warnings ?? []);
          setCalendarError(null);
          setLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setCalendarError(
            err instanceof ApiError
              ? err.status === 404
                ? "Calendar endpoint unavailable on the running backend."
                : err.message
              : "Could not load calendar events."
          );
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [rangeStartIso, rangeEndIso, filter.showPaused, filter.agentId, refreshVersion]);

  const filteredEvents = useMemo(
    () =>
      events.filter((ev) => {
        if (ev.kind === "routine" && !filter.showRoutines) return false;
        if (ev.kind === "run" && !filter.showRuns) return false;
        if (ev.kind === "call" && !filter.showCalls) return false;
        if (!filter.showPaused && ev.paused) return false;
        return true;
      }),
    [events, filter]
  );

  const eventCountsByDay = useMemo(() => {
    const grouped = groupEventsByDay(filteredEvents, timeZone);
    const counts = new Map<string, number>();
    for (const [k, list] of grouped.entries()) counts.set(k, list.length);
    return counts;
  }, [filteredEvents, timeZone]);

  const pausedRoutines = useMemo(
    () => routines.filter((r) => r.paused),
    [routines]
  );

  const shiftAnchor = (delta: number) => {
    setAnchorDate((prev) => {
      if (view === "day") return addDays(prev, delta);
      if (view === "week") return addDays(prev, delta * 7);
      const next = new Date(prev.getFullYear(), prev.getMonth() + delta, 1);
      setMonthCursor(next);
      return next;
    });
  };

  const performMoveEvent = async (event: RoutineCalendarEvent, targetIso: string) => {
    try {
      if (event.kind === "call" && event.call_id) {
        const targetMins = minutesFromMidnight(targetIso, timeZone);
        const targetTime = formatMinutesAsTime(targetMins);
        const targetDow = new Date(targetIso).getDay();
        if (event.schedule_kind === "daily") {
          await api.updateCalendarCall(event.call_id, {
            schedule_kind: "daily",
            schedule_spec: { time: targetTime },
            timezone: timeZone,
          });
        } else if (event.schedule_kind === "weekdays") {
          await api.updateCalendarCall(event.call_id, {
            schedule_kind: "weekdays",
            schedule_spec: { days: [targetDow], time: targetTime },
            timezone: timeZone,
          });
        } else {
          await api.updateCalendarCall(event.call_id, {
            schedule_kind: "once",
            schedule_spec: { at: targetIso },
            timezone: timeZone,
          });
        }
        toast(`Moved call “${event.title}”`);
      } else if (event.kind === "routine" && event.routine_id) {
        if (event.schedule_kind === "limit_reset") {
          await api.updateRoutine(event.routine_id, {
            schedule_kind: "once",
            schedule_spec: { at: targetIso },
          });
        } else {
          await api.moveRoutine(event.routine_id, targetIso, event.at);
        }
        toast(`Rescheduled “${event.title}”`);
      }
      await fetchCalendar();
      await onRefreshParent?.();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : "Could not reschedule item.", "danger");
    }
  };

  const handleDropCalendarEvent = async (event: RoutineCalendarEvent, targetIso: string) => {
    if (isTimeRangeInPast(targetIso)) {
      toast("Cannot reschedule into the past.", "danger");
      return;
    }
    if (
      (event.kind === "routine" || event.kind === "call") &&
      event.schedule_kind &&
      event.schedule_kind !== "once" &&
      event.schedule_kind !== "limit_reset"
    ) {
      setPendingSeriesMove({ event, targetIso });
      return;
    }
    await performMoveEvent(event, targetIso);
  };

  const handleDropEventOnDate = (event: RoutineCalendarEvent, dateKey: string) => {
    const origMins = minutesFromMidnight(event.at, timeZone);
    const targetIso = localDateTimeToUtcIso(dateKey, origMins, timeZone);
    void handleDropCalendarEvent(event, targetIso);
  };

  const handleDropAgentOnDate = (agentId: number, dateKey: string) => {
    const atIso = localDateTimeToUtcIso(dateKey, 9 * 60, timeZone);
    const weekday = new Date(`${dateKey}T09:00:00`).getDay();
    setQuickSeed({
      kind: "routine",
      atIso,
      dateKey,
      hhmm: "09:00",
      weekday,
      durationMinutes: 30,
      agentIds: [agentId],
    });
  };

  const handleResizeCall = async (callId: number, durationMinutes: number) => {
    try {
      await api.updateCalendarCall(callId, { duration_minutes: durationMinutes });
      toast(`Call duration updated to ${durationMinutes}m`);
      await fetchCalendar();
      await onRefreshParent?.();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : "Could not update duration.", "danger");
    }
  };

  const handleResizeRoutine = async (routineId: number, durationMinutes: number) => {
    try {
      await api.updateRoutine(routineId, { duration_minutes: durationMinutes });
      toast(`Automation duration updated to ${durationMinutes}m`);
      await fetchCalendar();
      await onRefreshParent?.();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : "Could not update duration.", "danger");
    }
  };

  const handleDropRoutineAtLimitReset = async (routineId: number, engine: LimitResetEngine) => {
    try {
      await api.moveRoutineAfterReset({
        routine_id: routineId,
        engine: engine.engine,
        reset_at: engine.resets_at,
      });
      toast(`Scheduled after ${engine.name} quota reset`);
      await fetchCalendar();
      await onRefreshParent?.();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : "Could not move routine after reset.", "danger");
    }
  };

  const rangeLabel = useMemo(() => {
    if (view === "day") {
      return new Intl.DateTimeFormat(undefined, {
        weekday: "long",
        month: "short",
        day: "numeric",
        year: "numeric",
      }).format(anchorDate);
    }
    if (view === "month") {
      return new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" }).format(anchorDate);
    }
    const first = visibleDays[0];
    const last = visibleDays[visibleDays.length - 1];
    const fmt = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
    return `${fmt.format(first)} – ${fmt.format(last)}, ${last.getFullYear()}`;
  }, [view, anchorDate, visibleDays]);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {/* Calendar Header Controls */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-raised px-4 py-2.5">
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="ghost"
            icon={<PanelLeft size={14} aria-hidden="true" />}
            onClick={() => setSidebarOpen((s) => !s)}
            aria-label="Toggle calendar sidebar"
          />
          <Button
            size="sm"
            onClick={() => {
              const now = new Date();
              setAnchorDate(now);
              setMonthCursor(now);
            }}
          >
            Today
          </Button>
          <div className="flex items-center gap-0.5">
            <Button size="sm" variant="ghost" icon={<ChevronLeft size={15} />} onClick={() => shiftAnchor(-1)} aria-label="Previous period" />
            <Button size="sm" variant="ghost" icon={<ChevronRight size={15} />} onClick={() => shiftAnchor(1)} aria-label="Next period" />
          </div>
          <h3 className="text-sm font-semibold text-ink">{rangeLabel}</h3>
          {loading && <span className="text-xs text-muted">Syncing…</span>}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {pausedRoutines.length > 0 && (
            <Button
              size="sm"
              variant="ghost"
              icon={<PauseCircle size={13} aria-hidden="true" />}
              onClick={() => setPausedOpen(true)}
            >
              Paused ({pausedRoutines.length})
            </Button>
          )}

          <div className="inline-flex rounded-field border border-line bg-inset p-0.5">
            {(["day", "week", "month"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => setView(mode)}
                className={cn(
                  "cursor-pointer rounded-field px-2.5 py-1 text-xs font-medium capitalize",
                  view === mode ? "bg-raised text-ink shadow-xs" : "text-muted hover:text-ink"
                )}
              >
                {mode}
              </button>
            ))}
          </div>

          <Button
            size="sm"
            icon={<PhoneCall size={13} aria-hidden="true" />}
            onClick={() => onOpenNewCall(localDateTimeToUtcIso(formatDateKey(anchorDate, timeZone), 10 * 60, timeZone))}
          >
            Schedule call
          </Button>
          <Button
            size="sm"
            variant="primary"
            icon={<Plus size={13} aria-hidden="true" />}
            onClick={() =>
              onOpenNewAutomation({
                initialStep: "manual",
                triggerCategory: "schedule",
                scheduleKind: "weekdays",
                agentId: filter.agentId !== "all" ? filter.agentId : undefined,
              })
            }
          >
            Add
          </Button>
        </div>
      </div>

      {calendarError && (
        <div className="border-b border-line px-4 py-2">
          <Banner tone="danger">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>{calendarError}</span>
              <Button size="sm" variant="secondary" onClick={() => void fetchCalendar()}>
                Retry
              </Button>
            </div>
          </Banner>
        </div>
      )}

      {warnings.length > 0 && (
        <div className="border-b border-line px-4 py-2">
          <Banner tone="info">{warnings.join(" ")}</Banner>
        </div>
      )}

      {/* Body */}
      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        {sidebarOpen && (
          <CalendarSidebar
            selectedDate={anchorDate}
            onSelectDate={(d) => {
              setAnchorDate(d);
              setMonthCursor(d);
              if (view === "month") setView("day");
            }}
            monthCursor={monthCursor}
            onChangeMonth={setMonthCursor}
            eventCountsByDay={eventCountsByDay}
            agents={agents}
            limitResets={limitResets}
            filter={filter}
            onChangeFilter={setFilter}
            onQuickScheduleAgent={(agentId) =>
              onOpenNewAutomation({
                initialStep: "manual",
                agentId,
                triggerCategory: "schedule",
                scheduleKind: "weekdays",
              })
            }
            onDropEventOnDate={handleDropEventOnDate}
            onDropAgentOnDate={handleDropAgentOnDate}
            onDropAgentLimitReset={(agentId, engine, engineName) =>
              setQuickSeed({
                kind: "routine",
                atIso: new Date().toISOString(),
                dateKey: formatDateKey(new Date(), timeZone),
                hhmm: "09:00",
                weekday: new Date().getDay(),
                durationMinutes: 30,
                agentIds: [agentId],
                limitReset: { engine: engine ?? "claude", name: engineName ?? "AI" },
              })
            }
            onDropRoutineAtLimitReset={handleDropRoutineAtLimitReset}
          />
        )}

        {view === "month" ? (
          <MonthGrid
            days={visibleDays}
            monthIndex={anchorDate.getMonth()}
            events={filteredEvents}
            limitResets={limitResets}
            timeZone={timeZone}
            selectedEventId={selectedEventId}
            onSelectEvent={onSelectEvent}
            onClickDay={(day) => {
              setAnchorDate(day);
              setView("day");
            }}
            onCreateOnDay={(day) => {
              const key = formatDateKey(day, timeZone);
              setQuickSeed({
                kind: "routine",
                atIso: localDateTimeToUtcIso(key, 9 * 60, timeZone),
                dateKey: key,
                hhmm: "09:00",
                weekday: day.getDay(),
                durationMinutes: 30,
                agentIds: filter.agentId !== "all" ? [filter.agentId] : [],
              });
            }}
            onDropEventOnDate={handleDropEventOnDate}
            onDropAgentOnDate={handleDropAgentOnDate}
            onDropRoutineAtLimitReset={handleDropRoutineAtLimitReset}
          />
        ) : (
          <CalendarGrid
            days={visibleDays}
            events={filteredEvents}
            agents={agents}
            limitResets={limitResets}
            timeZone={timeZone}
            selectedEventId={selectedEventId}
            onSelectEvent={onSelectEvent}
            onClickSlot={(utcIso, dateKey, hhmm, weekday, durationMinutes = 30, anchor) =>
              setQuickSeed({
                kind: "routine",
                atIso: utcIso,
                dateKey,
                hhmm,
                weekday,
                durationMinutes,
                agentIds: filter.agentId !== "all" ? [filter.agentId] : [],
                anchor,
              })
            }
            onDropCalendarEvent={handleDropCalendarEvent}
            onDropAgentAtSlot={(agentId, utcIso, hhmm, weekday, anchor) =>
              setQuickSeed({
                kind: "routine",
                atIso: utcIso,
                dateKey: formatDateKey(new Date(utcIso), timeZone),
                hhmm,
                weekday,
                durationMinutes: 30,
                agentIds: [agentId],
                anchor,
              })
            }
            onDropAgentLimitReset={(agentId, engine, engineName, anchor) =>
              setQuickSeed({
                kind: "routine",
                atIso: new Date().toISOString(),
                dateKey: formatDateKey(new Date(), timeZone),
                hhmm: "09:00",
                weekday: new Date().getDay(),
                durationMinutes: 30,
                agentIds: [agentId],
                limitReset: { engine: engine ?? "claude", name: engineName ?? "AI" },
                anchor,
              })
            }
            onDropRoutineAtLimitReset={handleDropRoutineAtLimitReset}
            onResizeCall={handleResizeCall}
            onResizeRoutine={handleResizeRoutine}
            onRunNow={onRunNow}
            onTogglePause={onTogglePause}
            onOpenThread={onOpenThread}
          />
        )}
      </div>

      {/* Floating Cursor-Anchored QuickComposer */}
      {quickSeed && (
        <QuickComposer
          seed={quickSeed}
          agents={agents}
          threads={threads}
          onClose={() => setQuickSeed(null)}
          onMoreOptions={(payload) => {
            setQuickSeed(null);
            if (payload.kind === "call") {
              onOpenNewCall(payload.seed.atIso);
            } else {
              onOpenNewAutomation({
                initialStep: "manual",
                agentId: payload.agentIds[0] ?? undefined,
                triggerCategory: payload.seed.limitReset ? "limit_reset" : "schedule",
                scheduleKind: payload.seed.limitReset
                  ? "limit_reset"
                  : payload.seed.durationMinutes !== 30
                    ? "once"
                    : "weekdays",
                atIso: payload.seed.atIso,
                scheduleTime: payload.seed.hhmm,
                scheduleDays: [payload.seed.weekday],
                durationMinutes: payload.seed.durationMinutes,
                initialName: payload.name,
                initialPrompt: payload.description,
                resultsThreadId: payload.resultsThreadId,
              });
            }
          }}
          onSavedRoutine={async (created) => {
            toast(`Scheduled “${created.name}”`);
            await fetchCalendar();
            await onRefreshParent?.();
          }}
          onSavedCall={async (created) => {
            toast(`Scheduled call “${created.name}”`);
            await fetchCalendar();
            await onRefreshParent?.();
          }}
        />
      )}

      <PausedListModal
        open={pausedOpen}
        onOpenChange={setPausedOpen}
        pausedRoutines={pausedRoutines}
        agents={agents}
        onEdit={(r) => {
          if (onEditRoutine) {
            onEditRoutine(r);
          } else {
            onSelectEvent({
              id: `routine:${r.id}`,
              kind: "routine",
              routine_id: r.id,
              agent_id: r.agent_id,
              thread_id: null,
              title: r.name,
              at: r.next_run_at ?? r.created_at,
              duration_minutes: r.duration_minutes ?? 30,
              paused: r.paused,
              state: "paused",
              schedule_kind: r.schedule_kind,
            });
          }
        }}
        onResumed={async () => {
          await fetchCalendar();
          await onRefreshParent?.();
        }}
      />

      <ConfirmDialog
        open={Boolean(pendingSeriesMove)}
        onOpenChange={(open) => {
          if (!open) setPendingSeriesMove(null);
        }}
        title={pendingSeriesMove ? `Move recurring schedule “${pendingSeriesMove.event.title}”?` : "Move schedule?"}
        description={
          pendingSeriesMove
            ? `This updates its recurring schedule to run around ${formatTimeDisplay(pendingSeriesMove.targetIso, timeZone)} in ${timeZone}.`
            : ""
        }
        confirmLabel="Move schedule"
        loading={movingBusy}
        onConfirm={async () => {
          if (!pendingSeriesMove) return;
          setMovingBusy(true);
          try {
            await performMoveEvent(pendingSeriesMove.event, pendingSeriesMove.targetIso);
            setPendingSeriesMove(null);
          } finally {
            setMovingBusy(false);
          }
        }}
      />
    </div>
  );
}

function MonthGrid({
  days,
  monthIndex,
  events,
  limitResets,
  timeZone,
  selectedEventId,
  onSelectEvent,
  onClickDay,
  onCreateOnDay,
  onDropEventOnDate,
  onDropAgentOnDate,
  onDropRoutineAtLimitReset,
}: {
  days: readonly Date[];
  monthIndex: number;
  events: readonly RoutineCalendarEvent[];
  limitResets: readonly LimitResetEngine[];
  timeZone: string;
  selectedEventId?: string | null;
  onSelectEvent: (event: RoutineCalendarEvent) => void;
  onClickDay: (day: Date) => void;
  onCreateOnDay: (day: Date) => void;
  onDropEventOnDate: (event: RoutineCalendarEvent, dateKey: string) => void;
  onDropAgentOnDate: (agentId: number, dateKey: string) => void;
  onDropRoutineAtLimitReset: (routineId: number, engine: LimitResetEngine) => void;
}) {
  const [overKey, setOverKey] = useState<string | null>(null);
  const [pointerDrag, setPointerDrag] = useState<{
    event: RoutineCalendarEvent;
    targetDateKey: string | null;
    overResetEngine: LimitResetEngine | null;
    clientX: number;
    clientY: number;
  } | null>(null);

  const byDay = useMemo(() => groupEventsByDay(events, timeZone), [events, timeZone]);
  const todayKey = formatDateKey(new Date(), timeZone);
  const weekLabels = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

  const startPillDrag = (ev: RoutineCalendarEvent, e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const startX = e.clientX;
    const startY = e.clientY;
    let active = false;
    let latest: {
      event: RoutineCalendarEvent;
      targetDateKey: string | null;
      overResetEngine: LimitResetEngine | null;
      clientX: number;
      clientY: number;
    } | null = null;

    const resolveTarget = (clientX: number, clientY: number) => {
      const stack = document.elementsFromPoint(clientX, clientY);
      let targetDateKey: string | null = null;
      let overResetEngine: LimitResetEngine | null = null;
      for (const el of stack) {
        if (!(el instanceof HTMLElement)) continue;
        if ((el.dataset.monthDay || el.dataset.miniDay) && !targetDateKey) {
          targetDateKey = el.dataset.monthDay || el.dataset.miniDay || null;
        }
        if (el.dataset.dropReset && !overResetEngine) {
          overResetEngine = limitResets.find((l) => l.engine === el.dataset.dropReset) ?? null;
        }
      }
      return { targetDateKey, overResetEngine };
    };

    const onMove = (moveEv: globalThis.PointerEvent) => {
      if (!active) {
        if (Math.hypot(moveEv.clientX - startX, moveEv.clientY - startY) < 5) return;
        active = true;
      }
      const { targetDateKey, overResetEngine } = resolveTarget(moveEv.clientX, moveEv.clientY);
      latest = {
        event: ev,
        targetDateKey,
        overResetEngine,
        clientX: moveEv.clientX,
        clientY: moveEv.clientY,
      };
      setPointerDrag(latest);
    };

    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      if (!active || !latest) return;
      const suppressClick = (clickEv: MouseEvent) => {
        clickEv.stopPropagation();
        clickEv.preventDefault();
      };
      window.addEventListener("click", suppressClick, { capture: true, once: true });
      setTimeout(() => window.removeEventListener("click", suppressClick, true), 50);

      setPointerDrag(null);
      if (latest.overResetEngine && latest.event.kind === "routine" && latest.event.routine_id) {
        onDropRoutineAtLimitReset(latest.event.routine_id, latest.overResetEngine);
        return;
      }
      const sourceKey = formatDateKey(new Date(latest.event.at), timeZone);
      if (latest.targetDateKey && latest.targetDateKey !== sourceKey) {
        onDropEventOnDate(latest.event, latest.targetDateKey);
      }
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp, { once: true });
  };

  const handleCellDragOver = (key: string, e: DragEvent<HTMLDivElement>) => {
    const types = e.dataTransfer.types;
    if (
      types.includes("application/x-calendar-event") ||
      types.includes("application/x-agent-id")
    ) {
      e.preventDefault();
      e.dataTransfer.dropEffect = types.includes("application/x-agent-id") ? "copy" : "move";
      if (overKey !== key) setOverKey(key);
    }
  };

  const handleCellDrop = (key: string, e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setOverKey(null);
    const agentRaw = e.dataTransfer.getData("application/x-agent-id");
    if (agentRaw) {
      const aid = Number(agentRaw);
      if (Number.isFinite(aid) && aid > 0) {
        onDropAgentOnDate(aid, key);
        return;
      }
    }
    const evRaw = e.dataTransfer.getData("application/x-calendar-event");
    if (evRaw) {
      try {
        const parsed = JSON.parse(evRaw) as RoutineCalendarEvent;
        onDropEventOnDate(parsed, key);
      } catch {
        // ignore malformed drag payload
      }
    }
  };

  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-canvas"
      onDragEnd={() => setOverKey(null)}
    >
      <div className="grid shrink-0 grid-cols-7 border-b border-line bg-raised text-center text-xs font-medium text-muted">
        {weekLabels.map((lbl) => (
          <div key={lbl} className="min-w-0 truncate border-r border-line py-2 last:border-r-0">
            {lbl}
          </div>
        ))}
      </div>
      <div className="grid min-h-0 min-w-0 flex-1 grid-cols-7 grid-rows-[repeat(6,minmax(0,1fr))] overflow-hidden">
        {days.map((day) => {
          const key = formatDateKey(day, timeZone);
          const dayEvents = byDay.get(key) ?? [];
          const inMonth = day.getMonth() === monthIndex;
          const isToday = key === todayKey;
          const visible = dayEvents.slice(0, 3);
          const overflow = dayEvents.length - visible.length;
          const isDropTarget = overKey === key || pointerDrag?.targetDateKey === key;

          return (
            <div
              key={key}
              data-month-day={key}
              onClick={() => onCreateOnDay(day)}
              onDragOver={(e) => handleCellDragOver(key, e)}
              onDragLeave={() => {
                if (overKey === key) setOverKey(null);
              }}
              onDrop={(e) => handleCellDrop(key, e)}
              className={cn(
                "flex min-h-0 min-w-0 cursor-pointer flex-col gap-1 overflow-hidden border-b border-r border-line p-1.5 text-xs transition-colors hover:bg-hover/40",
                !inMonth && "bg-inset/30 text-muted",
                isDropTarget && "bg-accent/20 ring-2 ring-inset ring-accent"
              )}
            >
              <div className="flex items-center justify-between">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onClickDay(day);
                  }}
                  className={cn(
                    "inline-flex size-6 cursor-pointer items-center justify-center rounded-full text-xs font-medium",
                    isToday ? "bg-accent text-accent-fg" : "hover:bg-hover"
                  )}
                >
                  {day.getDate()}
                </button>
              </div>
              <div className="space-y-1">
                {visible.map((ev) => {
                  const canDrag = isDraggableCalendarEvent(ev) || ev.schedule_kind === "limit_reset";
                  const accentColor =
                    ev.kind === "call"
                      ? "var(--color-accent)"
                      : ev.agent_id
                        ? identityVar(ev.agent_id)
                        : "var(--color-accent)";
                  const attention =
                    ev.state === "failed" ||
                    ev.state === "missed" ||
                    ev.state === "interrupted" ||
                    ev.state === "needs_input";
                  const isDragging = pointerDrag?.event.id === ev.id;

                  return (
                    <div
                      key={ev.id}
                      role="button"
                      tabIndex={0}
                      onPointerDown={(e) => {
                        e.stopPropagation();
                        if (canDrag) startPillDrag(ev, e);
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectEvent(ev);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onSelectEvent(ev);
                        }
                      }}
                      style={{
                        borderLeftWidth: "3px",
                        borderLeftColor: accentColor,
                        backgroundColor: ev.paused
                          ? "color-mix(in srgb, var(--color-inset) 90%, transparent)"
                          : `color-mix(in srgb, ${accentColor} 22%, var(--color-raised))`,
                        borderColor: `color-mix(in srgb, ${accentColor} 48%, var(--color-line))`,
                      }}
                      className={cn(
                        "group flex w-full select-none items-center gap-1 truncate rounded-md border px-1.5 py-1 text-left text-[11px] text-ink shadow-2xs transition-all hover:brightness-110",
                        canDrag ? "cursor-grab active:cursor-grabbing" : "cursor-pointer",
                        ev.paused && "border-dashed text-muted opacity-75",
                        isDragging && "opacity-35 ring-2 ring-accent",
                        selectedEventId === ev.id && "ring-2 ring-accent"
                      )}
                      title={`${formatTimeDisplay(ev.at, timeZone)} · ${ev.title}`}
                    >
                      {canDrag && (
                        <GripVertical
                          size={10}
                          aria-hidden="true"
                          className="shrink-0 opacity-60 group-hover:opacity-100"
                        />
                      )}
                      <span
                        aria-hidden="true"
                        className={cn(
                          "size-1.5 shrink-0 rounded-full",
                          ev.paused
                            ? "bg-muted"
                            : attention
                              ? "bg-warning"
                              : "bg-success"
                        )}
                      />
                      <span className="shrink-0 text-[10px] tabular-nums text-ink/75">
                        {formatTimeDisplay(ev.at, timeZone)}
                      </span>
                      <span className="min-w-0 flex-1 truncate font-semibold text-ink">
                        {ev.title}
                      </span>
                    </div>
                  );
                })}
                {overflow > 0 && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onClickDay(day);
                    }}
                    className="cursor-pointer px-1 text-[10px] font-medium text-accent hover:underline"
                  >
                    +{overflow} more
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Floating Cursor Pill While Dragging in Month View */}
      {pointerDrag && (
        <div
          style={{
            left: `${pointerDrag.clientX + 14}px`,
            top: `${pointerDrag.clientY + 14}px`,
          }}
          className="pointer-events-none fixed z-50 rounded-lg border border-accent bg-raised px-2.5 py-1.5 text-xs font-medium text-ink shadow-xl"
        >
          <div className="truncate font-semibold">{pointerDrag.event.title}</div>
          <div className="text-[11px] text-accent">
            {pointerDrag.overResetEngine
              ? `Drop to run after ${pointerDrag.overResetEngine.name} resets`
              : pointerDrag.targetDateKey
                ? `Move to ${pointerDrag.targetDateKey} · ${formatTimeDisplay(pointerDrag.event.at, timeZone)}`
                : "Drag onto a day to reschedule"}
          </div>
        </div>
      )}
    </div>
  );
}

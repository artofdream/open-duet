"use client";

import { useEffect, useRef, useState, type DragEvent, type PointerEvent as ReactPointerEvent } from "react";
import { CalendarEventCard } from "@/components/automations/CalendarEventCard";
import type { Agent, LimitResetEngine, RoutineCalendarEvent } from "@/lib/api";
import { cn } from "@/lib/cn";
import {
  HOUR_HEIGHT_PX,
  assignEventColumns,
  clampCallDuration,
  formatDateKey,
  formatDurationLabel,
  formatMinutesAsTime,
  formatTimeDisplay,
  groupEventsByDay,
  localDateTimeToUtcIso,
  minutesFromMidnight,
  snapMinutes,
  type PlacedCalendarEvent,
} from "@/lib/routine-calendar";

const HOURS = Array.from({ length: 24 }, (_, h) => h);

function formatHourLabel(hour: number): string {
  if (hour === 0) return "12 AM";
  if (hour < 12) return `${hour} AM`;
  if (hour === 12) return "12 PM";
  return `${hour - 12} PM`;
}

export function CalendarGrid({
  days,
  events,
  agents,
  limitResets = [],
  timeZone,
  selectedEventId,
  onSelectEvent,
  onClickSlot,
  onDropCalendarEvent,
  onDropAgentAtSlot,
  onDropAgentLimitReset,
  onDropRoutineAtLimitReset,
  onResizeCall,
  onResizeRoutine,
  onRunNow,
  onTogglePause,
  onOpenThread,
}: {
  days: readonly Date[];
  events: readonly RoutineCalendarEvent[];
  agents: readonly Agent[];
  limitResets?: readonly LimitResetEngine[];
  timeZone?: string;
  selectedEventId?: string | null;
  onSelectEvent: (event: RoutineCalendarEvent) => void;
  onClickSlot: (
    utcIso: string,
    dateKey: string,
    hhmm: string,
    weekday: number,
    durationMinutes?: number,
    anchor?: { x: number; y: number }
  ) => void;
  onDropCalendarEvent: (event: RoutineCalendarEvent, targetIso: string) => void;
  onDropAgentAtSlot: (
    agentId: number,
    utcIso: string,
    hhmm: string,
    weekday: number,
    anchor?: { x: number; y: number }
  ) => void;
  onDropAgentLimitReset?: (
    agentId: number,
    engine?: string,
    engineName?: string,
    anchor?: { x: number; y: number }
  ) => void;
  onDropRoutineAtLimitReset?: (routineId: number, engine: LimitResetEngine) => void;
  onResizeCall: (callId: number, durationMinutes: number) => void;
  onResizeRoutine?: (routineId: number, durationMinutes: number) => void;
  onRunNow?: (routineId: number) => void;
  onTogglePause?: (routineId: number, currentlyPaused: boolean) => void;
  onOpenThread?: (threadId: number) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [nowTick, setNowTick] = useState<number>(() => Date.now());
  const [hoverSlot, setHoverSlot] = useState<{ dayKey: string; minutes: number } | null>(null);
  const [dragSelect, setDragSelect] = useState<{
    dayKey: string;
    startMinutes: number;
    endMinutes: number;
  } | null>(null);
  const [pointerDrag, setPointerDrag] = useState<{
    event: RoutineCalendarEvent;
    durationMinutes: number;
    targetDayKey: string;
    targetMinutes: number;
    clientX: number;
    clientY: number;
    overResetEngine: LimitResetEngine | null;
    overMiniDayKey: string | null;
  } | null>(null);
  const [limitDropActive, setLimitDropActive] = useState<string | null>(null);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) {
      const currentHour = new Date().getHours();
      const targetHour = Math.max(0, Math.min(18, currentHour > 2 ? currentHour - 2 : 7));
      el.scrollTop = targetHour * HOUR_HEIGHT_PX;
    }
    const timer = setInterval(() => setNowTick(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const byDay = groupEventsByDay(events, timeZone);
  const todayKey = formatDateKey(new Date(nowTick), timeZone);
  const nowMinutes = minutesFromMidnight(new Date(nowTick).toISOString(), timeZone);
  const nowTopPx = (nowMinutes / 60) * HOUR_HEIGHT_PX;

  const resolveMinutesFromPointer = (clientY: number, containerTop: number): number => {
    const offsetY = Math.max(0, clientY - containerTop);
    return snapMinutes((offsetY / HOUR_HEIGHT_PX) * 60);
  };

  /** Unified pointer drag-and-drop for events on Day & Week views (also supports dropping onto reset markers & MiniMonth!). */
  const handleStartPointerDrag = (
    placed: PlacedCalendarEvent,
    e: ReactPointerEvent<HTMLDivElement>
  ) => {
    if (e.button !== 0) return;
    const startX = e.clientX;
    const startY = e.clientY;
    const durationMinutes = Math.max(15, placed.endMinutes - placed.startMinutes);
    const grabOffsetMin = Math.max(0, Math.min(durationMinutes - 5, 10));
    let active = false;
    let latestState: {
      event: RoutineCalendarEvent;
      durationMinutes: number;
      targetDayKey: string;
      targetMinutes: number;
      clientX: number;
      clientY: number;
      overResetEngine: LimitResetEngine | null;
      overMiniDayKey: string | null;
    } | null = null;

    const findTarget = (clientX: number, clientY: number) => {
      const stack = document.elementsFromPoint(clientX, clientY);
      let overResetEngine: LimitResetEngine | null = null;
      let overMiniDayKey: string | null = null;
      let colEl: HTMLElement | null = null;

      for (const el of stack) {
        if (!(el instanceof HTMLElement)) continue;
        const resetEng = el.dataset.dropReset || el.dataset.limitMarker;
        if (resetEng && !overResetEngine) {
          overResetEngine = limitResets.find((l) => l.engine === resetEng) ?? null;
        }
        if (el.dataset.miniDay && !overMiniDayKey) {
          overMiniDayKey = el.dataset.miniDay;
        }
        if (el.dataset.calDay && !colEl) {
          colEl = el;
        }
      }

      const dayKey =
        colEl?.dataset.calDay ?? formatDateKey(new Date(placed.event.at), timeZone);
      const mins = colEl
        ? snapMinutes(
            ((Math.max(0, clientY - colEl.getBoundingClientRect().top)) / HOUR_HEIGHT_PX) * 60 -
              grabOffsetMin
          )
        : placed.startMinutes;

      return { dayKey, mins, overResetEngine, overMiniDayKey };
    };

    const onMove = (ev: globalThis.PointerEvent) => {
      if (!active) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
        active = true;
      }
      const { dayKey, mins, overResetEngine, overMiniDayKey } = findTarget(ev.clientX, ev.clientY);
      latestState = {
        event: placed.event,
        durationMinutes,
        targetDayKey: dayKey,
        targetMinutes: mins,
        clientX: ev.clientX,
        clientY: ev.clientY,
        overResetEngine,
        overMiniDayKey,
      };
      setPointerDrag(latestState);
    };

    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      if (!active || !latestState) return;
      // Suppress synthetic click immediately after drag
      const suppressClick = (clickEv: MouseEvent) => {
        clickEv.stopPropagation();
        clickEv.preventDefault();
      };
      window.addEventListener("click", suppressClick, { capture: true, once: true });
      setTimeout(() => window.removeEventListener("click", suppressClick, true), 50);

      setPointerDrag(null);

      if (
        latestState.overResetEngine &&
        latestState.event.kind === "routine" &&
        latestState.event.routine_id &&
        onDropRoutineAtLimitReset
      ) {
        onDropRoutineAtLimitReset(latestState.event.routine_id, latestState.overResetEngine);
        return;
      }

      if (latestState.overMiniDayKey) {
        const origMins = minutesFromMidnight(latestState.event.at, timeZone);
        const targetIso = localDateTimeToUtcIso(latestState.overMiniDayKey, origMins, timeZone);
        onDropCalendarEvent(latestState.event, targetIso);
        return;
      }

      const targetIso = localDateTimeToUtcIso(
        latestState.targetDayKey,
        latestState.targetMinutes,
        timeZone
      );
      if (targetIso !== latestState.event.at) {
        onDropCalendarEvent(latestState.event, targetIso);
      }
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp, { once: true });
  };

  const handleColumnPointerDown = (day: Date, dayKey: string, e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("[data-event-card]")) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const anchor = resolveMinutesFromPointer(e.clientY, rect.top);
    let current = anchor;
    let moved = false;
    setDragSelect({ dayKey, startMinutes: anchor, endMinutes: Math.min(24 * 60, anchor + 30) });

    const onMove = (ev: globalThis.PointerEvent) => {
      const next = resolveMinutesFromPointer(ev.clientY, rect.top);
      if (Math.abs(next - anchor) >= 10) moved = true;
      current = next;
      const startM = Math.min(anchor, next);
      const endM = moved ? Math.max(startM + 15, Math.max(anchor, next)) : Math.min(24 * 60, anchor + 30);
      setDragSelect({ dayKey, startMinutes: startM, endMinutes: endM });
    };
    const onUp = (ev: globalThis.PointerEvent) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      setDragSelect(null);
      const startM = moved ? Math.min(anchor, current) : anchor;
      const durationMinutes = moved
        ? clampCallDuration(Math.max(15, Math.abs(current - anchor)))
        : 30;
      const utcIso = localDateTimeToUtcIso(dayKey, startM, timeZone);
      onClickSlot(utcIso, dayKey, formatMinutesAsTime(startM), day.getDay(), durationMinutes, {
        x: ev.clientX,
        y: ev.clientY,
      });
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp, { once: true });
  };

  const handleColumnDragOver = (dayKey: string, e: DragEvent<HTMLDivElement>) => {
    const types = e.dataTransfer.types;
    if (types.includes("application/x-calendar-event") || types.includes("application/x-agent-id")) {
      e.preventDefault();
      e.dataTransfer.dropEffect = types.includes("application/x-agent-id") ? "copy" : "move";
      const rect = e.currentTarget.getBoundingClientRect();
      setHoverSlot({ dayKey, minutes: resolveMinutesFromPointer(e.clientY, rect.top) });
    }
  };

  const handleColumnDrop = (day: Date, dayKey: string, e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setHoverSlot(null);
    const rect = e.currentTarget.getBoundingClientRect();
    const minutes = resolveMinutesFromPointer(e.clientY, rect.top);
    const utcIso = localDateTimeToUtcIso(dayKey, minutes, timeZone);

    const agentIdRaw = e.dataTransfer.getData("application/x-agent-id");
    if (agentIdRaw) {
      const agentId = Number(agentIdRaw);
      if (Number.isFinite(agentId) && agentId > 0) {
        onDropAgentAtSlot(agentId, utcIso, formatMinutesAsTime(minutes), day.getDay(), {
          x: e.clientX,
          y: e.clientY,
        });
      }
      return;
    }

    const eventRaw = e.dataTransfer.getData("application/x-calendar-event");
    if (eventRaw) {
      try {
        const parsed = JSON.parse(eventRaw) as RoutineCalendarEvent;
        onDropCalendarEvent(parsed, utcIso);
      } catch {
        // Ignore malformed drag payload.
      }
    }
  };

  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      onDragEnd={() => {
        setHoverSlot(null);
        setLimitDropActive(null);
      }}
    >
      {/* Day Header Row */}
      <div className="flex shrink-0 border-b border-line bg-raised">
        <div className="w-16 shrink-0 border-r border-line" />
        <div
          className="grid min-w-0 flex-1"
          style={{ gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))` }}
        >
          {days.map((day) => {
            const key = formatDateKey(day, timeZone);
            const isToday = key === todayKey;
            const weekday = new Intl.DateTimeFormat(undefined, { weekday: "short" }).format(day);
            return (
              <div
                key={key}
                className={cn(
                  "flex items-center justify-center gap-1.5 border-r border-line py-2 text-xs last:border-r-0",
                  isToday ? "bg-accent/5 font-semibold text-accent" : "text-ink"
                )}
              >
                <span className="uppercase tracking-wide text-muted">{weekday}</span>
                <span
                  className={cn(
                    "inline-flex size-6 items-center justify-center rounded-full",
                    isToday && "bg-accent text-accent-fg"
                  )}
                >
                  {day.getDate()}
                </span>
              </div>
            );
          })}
        </div>
      </div>

      {/* 24h Scrollable Time Grid */}
      <div ref={scrollRef} className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto bg-canvas">
        <div className="relative flex min-w-0" style={{ height: `${24 * HOUR_HEIGHT_PX}px` }}>
          {/* Hour Gutter */}
          <div className="w-16 shrink-0 select-none border-r border-line bg-raised/60">
            {HOURS.map((hour) => (
              <div
                key={hour}
                style={{ height: `${HOUR_HEIGHT_PX}px` }}
                className="relative pr-2 text-right text-[10px] text-muted"
              >
                <span className="relative -top-2">{hour === 0 ? "" : formatHourLabel(hour)}</span>
              </div>
            ))}
          </div>

          {/* Day Columns */}
          <div
            className="relative grid min-w-0 flex-1"
            style={{ gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))` }}
          >
            {days.map((day) => {
              const key = formatDateKey(day, timeZone);
              const dayEvents = byDay.get(key) ?? [];
              const placed = assignEventColumns(dayEvents, timeZone);
              const isToday = key === todayKey;
              const activeHover = hoverSlot?.dayKey === key ? hoverSlot.minutes : null;
              const activeRange = dragSelect?.dayKey === key ? dragSelect : null;
              const activeMovePreview =
                pointerDrag &&
                !pointerDrag.overResetEngine &&
                !pointerDrag.overMiniDayKey &&
                pointerDrag.targetDayKey === key
                  ? pointerDrag
                  : null;
              const dayResetMarkers = limitResets.filter(
                (lr) => lr.resets_at && formatDateKey(new Date(lr.resets_at), timeZone) === key
              );

              return (
                <div
                  key={key}
                  data-cal-day={key}
                  onPointerDown={(e) => handleColumnPointerDown(day, key, e)}
                  onDragOver={(e) => handleColumnDragOver(key, e)}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                      setHoverSlot(null);
                    }
                  }}
                  onDrop={(e) => handleColumnDrop(day, key, e)}
                  className={cn(
                    "relative cursor-crosshair border-r border-line last:border-r-0",
                    isToday && "bg-accent/[0.02]"
                  )}
                >
                  {/* Hour horizontal grid lines */}
                  {HOURS.map((hour) => (
                    <div
                      key={hour}
                      style={{ height: `${HOUR_HEIGHT_PX}px` }}
                      className="pointer-events-none border-b border-line/50"
                    />
                  ))}

                  {/* Drag-to-select time range preview */}
                  {activeRange && (
                    <div
                      style={{
                        top: `${(activeRange.startMinutes / 60) * HOUR_HEIGHT_PX}px`,
                        height: `${Math.max(15, ((activeRange.endMinutes - activeRange.startMinutes) / 60) * HOUR_HEIGHT_PX)}px`,
                      }}
                      className="pointer-events-none absolute inset-x-1 z-20 rounded border border-accent bg-accent/20 px-1.5 py-0.5 text-[10px] font-medium text-accent"
                    >
                      {formatMinutesAsTime(activeRange.startMinutes)} –{" "}
                      {formatMinutesAsTime(activeRange.endMinutes)} (
                      {formatDurationLabel(activeRange.endMinutes - activeRange.startMinutes)})
                    </div>
                  )}

                  {/* Pointer-drag target preview matching dragged event's height */}
                  {activeMovePreview && (
                    <div
                      style={{
                        top: `${(activeMovePreview.targetMinutes / 60) * HOUR_HEIGHT_PX}px`,
                        height: `${Math.max(22, (activeMovePreview.durationMinutes / 60) * HOUR_HEIGHT_PX)}px`,
                      }}
                      className="pointer-events-none absolute inset-x-1 z-30 rounded-md border-2 border-accent bg-accent/25 px-1.5 py-0.5 text-[10px] font-semibold text-ink shadow-md"
                    >
                      <div className="truncate">{activeMovePreview.event.title}</div>
                      <div className="text-accent">
                        {formatMinutesAsTime(activeMovePreview.targetMinutes)} –{" "}
                        {formatMinutesAsTime(
                          Math.min(
                            24 * 60,
                            activeMovePreview.targetMinutes + activeMovePreview.durationMinutes
                          )
                        )}
                      </div>
                    </div>
                  )}

                  {/* HTML5 drop hover snap guide */}
                  {activeHover !== null && (
                    <div
                      style={{ top: `${(activeHover / 60) * HOUR_HEIGHT_PX}px` }}
                      className="pointer-events-none absolute inset-x-1 z-20 rounded border border-dashed border-accent bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-accent"
                    >
                      {formatMinutesAsTime(activeHover)}
                    </div>
                  )}

                  {/* Limit reset timeline markers (droppable targets for both pointer & HTML5 drag) */}
                  {dayResetMarkers.map((marker) => {
                    const resetMin = minutesFromMidnight(marker.resets_at!, timeZone);
                    const markerTop = (resetMin / 60) * HOUR_HEIGHT_PX;
                    const markerId = `${key}:${marker.engine}`;
                    const isOver =
                      limitDropActive === markerId ||
                      pointerDrag?.overResetEngine?.engine === marker.engine;
                    return (
                      <div
                        key={markerId}
                        data-limit-marker={marker.engine}
                        onPointerDown={(e) => e.stopPropagation()}
                        onDragOver={(e) => {
                          if (
                            e.dataTransfer.types.includes("application/x-agent-id") ||
                            e.dataTransfer.types.includes("application/x-calendar-event")
                          ) {
                            e.preventDefault();
                            e.stopPropagation();
                            setLimitDropActive(markerId);
                          }
                        }}
                        onDragLeave={(e) => {
                          e.stopPropagation();
                          setLimitDropActive(null);
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          setLimitDropActive(null);
                          const agentRaw = e.dataTransfer.getData("application/x-agent-id");
                          if (agentRaw && onDropAgentLimitReset) {
                            const aid = Number(agentRaw);
                            if (Number.isFinite(aid) && aid > 0) {
                              onDropAgentLimitReset(aid, marker.engine, marker.name, {
                                x: e.clientX,
                                y: e.clientY,
                              });
                              return;
                            }
                          }
                          const evRaw = e.dataTransfer.getData("application/x-calendar-event");
                          if (evRaw && onDropRoutineAtLimitReset) {
                            try {
                              const parsed = JSON.parse(evRaw) as RoutineCalendarEvent;
                              if (parsed.kind === "routine" && parsed.routine_id) {
                                onDropRoutineAtLimitReset(parsed.routine_id, marker);
                              }
                            } catch {
                              // ignore malformed payload
                            }
                          }
                        }}
                        style={{ top: `${markerTop}px` }}
                        className={cn(
                          "absolute inset-x-0 z-20 -translate-y-1/2 border-t-2 border-dashed px-1 transition-colors",
                          isOver ? "border-accent bg-accent/15" : "border-warning/80"
                        )}
                      >
                        <span className="inline-block rounded bg-warning/20 px-1.5 py-0.5 text-[10px] font-medium text-warning">
                          {marker.name} resets · {formatTimeDisplay(marker.resets_at!, timeZone)}
                        </span>
                      </div>
                    );
                  })}

                  {/* Current time indicator */}
                  {isToday && (
                    <div
                      style={{ top: `${nowTopPx}px` }}
                      className="pointer-events-none absolute inset-x-0 z-20 flex items-center"
                    >
                      <span className="-ml-1 size-2 rounded-full bg-danger" />
                      <span className="h-px flex-1 bg-danger" />
                    </div>
                  )}

                  {/* Placed overlapping events */}
                  {placed.map((p) => (
                    <CalendarEventCard
                      key={p.event.id}
                      placed={p}
                      agents={agents}
                      timeZone={timeZone}
                      selected={selectedEventId === p.event.id}
                      dragging={pointerDrag?.event.id === p.event.id}
                      onSelect={onSelectEvent}
                      onStartPointerDrag={handleStartPointerDrag}
                      onResizeCall={onResizeCall}
                      onResizeRoutine={onResizeRoutine}
                      onRunNow={onRunNow}
                      onTogglePause={onTogglePause}
                      onOpenThread={onOpenThread}
                    />
                  ))}
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Floating Cursor Ghost Pill While Dragging */}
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
              : pointerDrag.overMiniDayKey
                ? `Move to ${pointerDrag.overMiniDayKey}`
                : `${pointerDrag.targetDayKey} · ${formatMinutesAsTime(pointerDrag.targetMinutes)} – ${formatMinutesAsTime(Math.min(24 * 60, pointerDrag.targetMinutes + pointerDrag.durationMinutes))}`}
          </div>
        </div>
      )}
    </div>
  );
}

"use client";

import { useState, type PointerEvent as ReactPointerEvent } from "react";
import { ExternalLink, GripVertical, Pause, PhoneCall, Play } from "lucide-react";
import { Avatar } from "@/components/ui/Avatar";
import type { Agent, RoutineCalendarEvent } from "@/lib/api";
import { cn } from "@/lib/cn";
import { identityVar } from "@/lib/identity";
import {
  HOUR_HEIGHT_PX,
  clampCallDuration,
  formatDurationLabel,
  formatTimeDisplay,
  isDraggableCalendarEvent,
  isResizableCalendarEvent,
  type PlacedCalendarEvent,
} from "@/lib/routine-calendar";

function eventToneClass(event: RoutineCalendarEvent): string {
  if (event.paused) {
    return "border-dashed text-muted opacity-75";
  }
  if (event.kind === "run") {
    if (event.state === "failed" || event.state === "missed" || event.state === "interrupted") {
      return "text-ink";
    }
    if (event.state === "needs_input") {
      return "text-ink";
    }
    if (event.state === "completed") {
      return "text-ink";
    }
  }
  return "text-ink shadow-sm";
}

export function CalendarEventCard({
  placed,
  agents,
  selected,
  dragging = false,
  timeZone,
  onSelect,
  onStartPointerDrag,
  onResizeCall,
  onResizeRoutine,
  onRunNow,
  onTogglePause,
  onOpenThread,
}: {
  placed: PlacedCalendarEvent;
  agents: readonly Agent[];
  selected?: boolean;
  dragging?: boolean;
  timeZone?: string;
  onSelect: (event: RoutineCalendarEvent) => void;
  onStartPointerDrag?: (placed: PlacedCalendarEvent, e: ReactPointerEvent<HTMLDivElement>) => void;
  onResizeCall?: (callId: number, durationMinutes: number) => void;
  onResizeRoutine?: (routineId: number, durationMinutes: number) => void;
  onRunNow?: (routineId: number) => void;
  onTogglePause?: (routineId: number, currentlyPaused: boolean) => void;
  onOpenThread?: (threadId: number) => void;
}) {
  const { event, startMinutes, endMinutes, column, totalColumns } = placed;
  const durationMinutes = Math.max(15, endMinutes - startMinutes);
  const [previewDuration, setPreviewDuration] = useState<number | null>(null);
  const effectiveDuration = previewDuration ?? durationMinutes;

  const topPx = (startMinutes / 60) * HOUR_HEIGHT_PX;
  const heightPx = Math.max(24, (effectiveDuration / 60) * HOUR_HEIGHT_PX);
  const widthPct = 100 / Math.max(1, totalColumns);
  const leftPct = column * widthPct;

  const draggable = isDraggableCalendarEvent(event) || event.schedule_kind === "limit_reset";
  const canResizeCall = Boolean(event.kind === "call" && event.call_id && onResizeCall);
  const canResizeRoutine = Boolean(event.kind === "routine" && event.routine_id && onResizeRoutine);
  const resizable = isResizableCalendarEvent(event) && (canResizeCall || canResizeRoutine);
  const agent = agents.find((a) => a.id === event.agent_id);
  const accentColor =
    event.kind === "call"
      ? "var(--color-accent)"
      : event.agent_id
        ? identityVar(event.agent_id)
        : "var(--color-accent)";

  const attention =
    event.state === "failed" ||
    event.state === "missed" ||
    event.state === "interrupted" ||
    event.state === "needs_input";

  const compact = heightPx < 38;
  const medium = heightPx >= 38 && heightPx < 56;
  const cronHint =
    event.kind === "routine" && event.schedule_kind === "cron"
      ? "\nCustom cron schedule — open details to edit"
      : "";

  const handleResizePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!resizable) return;
    e.preventDefault();
    e.stopPropagation();
    const startY = e.clientY;
    const initialDuration = durationMinutes;
    let latestDuration = initialDuration;

    const onMove = (ev: globalThis.PointerEvent) => {
      const deltaMinutes = ((ev.clientY - startY) / HOUR_HEIGHT_PX) * 60;
      latestDuration = clampCallDuration(initialDuration + deltaMinutes);
      setPreviewDuration(latestDuration);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      setPreviewDuration(null);
      if (latestDuration !== initialDuration) {
        if (event.kind === "call" && event.call_id && onResizeCall) {
          onResizeCall(event.call_id, latestDuration);
        } else if (event.kind === "routine" && event.routine_id && onResizeRoutine) {
          onResizeRoutine(event.routine_id, latestDuration);
        }
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp, { once: true });
  };

  return (
    <div
      data-event-card={event.id}
      role="button"
      tabIndex={0}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.stopPropagation();
        if (draggable && onStartPointerDrag) {
          onStartPointerDrag(placed, e);
        }
      }}
      onClick={(e) => {
        e.stopPropagation();
        onSelect(event);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect(event);
        }
      }}
      style={{
        top: `${topPx}px`,
        height: `${heightPx}px`,
        left: `${leftPct}%`,
        width: `calc(${widthPct}% - 4px)`,
        borderLeftWidth: "4px",
        borderLeftColor: accentColor,
        backgroundColor: event.paused
          ? "color-mix(in srgb, var(--color-inset) 90%, transparent)"
          : `color-mix(in srgb, ${accentColor} 22%, var(--color-raised))`,
        borderColor: `color-mix(in srgb, ${accentColor} 48%, var(--color-line))`,
      }}
      className={cn(
        "group absolute z-10 flex select-none flex-col justify-between overflow-hidden rounded-md border px-1.5 py-1 text-left text-[11px] transition-shadow hover:z-20 hover:brightness-110",
        draggable ? "cursor-grab active:cursor-grabbing" : "cursor-pointer",
        eventToneClass(event),
        dragging && "opacity-35 ring-2 ring-accent",
        selected && "z-20 ring-2 ring-accent"
      )}
      title={`${event.title} (${formatTimeDisplay(event.at, timeZone)} · ${formatDurationLabel(effectiveDuration)})${cronHint}`}
    >
      <div className="flex min-w-0 items-center gap-1">
        {draggable && (
          <GripVertical
            size={11}
            aria-hidden="true"
            className="shrink-0 opacity-50 transition-opacity group-hover:opacity-100"
          />
        )}
        {event.kind === "call" ? (
          <PhoneCall size={11} aria-hidden="true" className="shrink-0 text-accent" />
        ) : agent ? (
          <Avatar agentId={agent.id} name={agent.name} size="sm" className="size-4 text-[9px]" />
        ) : null}

        <span
          aria-hidden="true"
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            event.paused
              ? "bg-muted"
              : attention
                ? "bg-warning"
                : "bg-success"
          )}
        />

        <span className="min-w-0 flex-1 truncate font-semibold text-ink">{event.title}</span>

        {compact && (
          <span className="shrink-0 text-[10px] tabular-nums text-ink/75 group-hover:hidden">
            {formatTimeDisplay(event.at, timeZone)}
          </span>
        )}

        <div
          className="hidden shrink-0 items-center gap-0.5 group-hover:flex group-focus-within:flex touch:flex"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
        >
          {event.kind === "routine" && event.routine_id && onRunNow && (
            <button
              type="button"
              onClick={() => onRunNow(event.routine_id!)}
              title="Run now"
              aria-label={`Run ${event.title} now`}
              className="inline-flex size-4 cursor-pointer items-center justify-center rounded bg-raised text-ink hover:bg-accent hover:text-accent-fg"
            >
              <Play size={9} />
            </button>
          )}
          {event.kind === "routine" && event.routine_id && onTogglePause && (
            <button
              type="button"
              onClick={() => onTogglePause(event.routine_id!, Boolean(event.paused))}
              title={event.paused ? "Resume" : "Pause"}
              aria-label={event.paused ? `Resume ${event.title}` : `Pause ${event.title}`}
              className="inline-flex size-4 cursor-pointer items-center justify-center rounded bg-raised text-ink hover:bg-hover"
            >
              {event.paused ? <Play size={9} /> : <Pause size={9} />}
            </button>
          )}
          {event.thread_id && onOpenThread && (
            <button
              type="button"
              onClick={() => onOpenThread(event.thread_id!)}
              title="Open thread"
              aria-label={`Open thread for ${event.title}`}
              className="inline-flex size-4 cursor-pointer items-center justify-center rounded bg-raised text-ink hover:bg-hover"
            >
              <ExternalLink size={9} />
            </button>
          )}
        </div>
      </div>

      {!compact && (
        <div className="flex items-center justify-between gap-1 text-[10px] text-ink/75">
          <span className="truncate tabular-nums">
            {formatTimeDisplay(event.at, timeZone)}
            {!medium && ` · ${formatDurationLabel(effectiveDuration)}`}
          </span>
          {event.paused && <span className="font-medium">Paused</span>}
        </div>
      )}

      {resizable && (
        <div
          onPointerDown={handleResizePointerDown}
          title="Drag bottom edge to resize duration"
          className="h-1.5 w-full shrink-0 cursor-ns-resize rounded-b hover:bg-accent/50"
        />
      )}
    </div>
  );
}

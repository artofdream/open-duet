"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { Clock3, FileText, Hourglass, Loader2, UserRoundPlus, X } from "lucide-react";
import { Avatar } from "@/components/ui/Avatar";
import { Button } from "@/components/ui/Button";
import { Select } from "@/components/ui/Select";
import { ApiError, api, type Agent, type CalendarCall, type Routine, type Thread } from "@/lib/api";
import { cn } from "@/lib/cn";
import { activeAgents } from "@/lib/agents";
import { formatDurationLabel, formatTimeDisplay } from "@/lib/routine-calendar";
import { browserTimezone } from "@/lib/routines";

export type QuickComposerSeed = {
  kind: "routine" | "call";
  atIso: string;
  dateKey: string;
  hhmm: string;
  weekday: number;
  durationMinutes: number;
  agentIds: number[];
  limitReset?: { engine: string; name: string };
  anchor?: { x: number; y: number };
};

export type QuickComposerEscalation = {
  kind: "routine" | "call";
  seed: QuickComposerSeed;
  name: string;
  description: string;
  agentIds: number[];
  resultsThreadId: number | null;
};

export function QuickComposer({
  seed,
  agents,
  threads,
  onClose,
  onMoreOptions,
  onSavedRoutine,
  onSavedCall,
}: {
  seed: QuickComposerSeed;
  agents: readonly Agent[];
  threads: readonly Thread[];
  onClose: () => void;
  onMoreOptions: (payload: QuickComposerEscalation) => void;
  onSavedRoutine: (routine: Routine) => Promise<void> | void;
  onSavedCall: (call: CalendarCall) => Promise<void> | void;
}) {
  const selectable = activeAgents(agents);
  const timeZone = browserTimezone();

  const [kind, setKind] = useState<"routine" | "call">(
    seed.limitReset ? "routine" : seed.kind
  );
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [agentIds, setAgentIds] = useState<number[]>(() =>
    seed.agentIds.length > 0
      ? seed.agentIds
      : selectable[0]
        ? [selectable[0].id]
        : []
  );
  const [resultsThreadId, setResultsThreadId] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  const durationMinutes = kind === "routine" ? Math.max(15, seed.durationMinutes) : seed.durationMinutes;
  const primaryAgentId = agentIds[0] ?? selectable[0]?.id ?? null;
  const agentThreads = threads.filter((t) => primaryAgentId && t.agent_id === primaryAgentId);

  useLayoutEffect(() => {
    const anchor = seed.anchor;
    const el = dialogRef.current;
    if (!anchor || !el) return;
    const place = () => {
      const gap = 12;
      const rect = el.getBoundingClientRect();
      let left = anchor.x + gap;
      let top = anchor.y + gap;
      if (left + rect.width > window.innerWidth - gap) {
        left = anchor.x - rect.width - gap;
      }
      if (top + rect.height > window.innerHeight - gap) {
        top = anchor.y - rect.height - gap;
      }
      el.style.left = `${Math.max(gap, Math.min(left, window.innerWidth - rect.width - gap))}px`;
      el.style.top = `${Math.max(gap, Math.min(top, window.innerHeight - rect.height - gap))}px`;
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [kind, seed.anchor]);

  const valid = Boolean(
    name.trim() && agentIds.length > 0 && (kind === "call" || description.trim())
  );

  const save = async () => {
    if (!valid || saving) return;
    setSaving(true);
    setError(null);
    try {
      if (kind === "routine") {
        const primary = selectable.find((a) => a.id === agentIds[0]);
        const created = await api.createRoutine({
          agent_id: agentIds[0],
          name: name.trim(),
          prompt: description.trim(),
          schedule_kind: seed.limitReset ? "limit_reset" : "once",
          schedule_spec: seed.limitReset
            ? { engine: seed.limitReset.engine || primary?.provider || "claude", repeat: "once" }
            : { at: seed.atIso },
          timezone: timeZone,
          duration_minutes: durationMinutes,
          results_thread_id: resultsThreadId,
          run_limit_minutes: 30,
          approval_mode: "ask",
          approval_timeout_minutes: 30,
          catch_up_minutes: 60,
          retry_limit: 0,
          retry_delay_minutes: 5,
          connected_app_grants: [],
          uninterrupted_access: false,
        });
        await onSavedRoutine(created);
      } else {
        const created = await api.createCalendarCall({
          name: name.trim(),
          description: description.trim(),
          agent_ids: agentIds,
          schedule_kind: "once",
          schedule_spec: { at: seed.atIso },
          timezone: timeZone,
          duration_minutes: durationMinutes,
        });
        await onSavedCall(created);
      }
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not create item.");
    } finally {
      setSaving(false);
    }
  };

  const dateLabel = new Date(seed.atIso).toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
  const endIso = new Date(Date.parse(seed.atIso) + durationMinutes * 60_000).toISOString();

  return (
    <div
      className="fixed inset-0 z-50"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Quick create"
        className={cn(
          "fixed max-h-[calc(100vh-24px)] w-[min(420px,calc(100vw-24px))] overflow-y-auto rounded-2xl border border-line bg-raised shadow-2xl",
          !seed.anchor && "left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2"
        )}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-line bg-inset/50 px-4 py-2.5">
          <span className="text-xs font-medium text-muted">Quick create</span>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close quick composer"
            className="cursor-pointer rounded-full p-1 text-muted hover:bg-hover hover:text-ink"
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>

        <div className="space-y-3.5 p-4">
          {/* Title */}
          <input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            aria-label="Title"
            placeholder="Add title"
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Enter" && valid) {
                e.preventDefault();
                void save();
              } else if (e.key === "Escape") {
                onClose();
              }
            }}
            className="w-full border-b border-line bg-transparent pb-2 text-[17px] font-medium text-ink outline-none placeholder:text-muted focus:border-accent"
          />

          {/* Routine vs Call toggle */}
          {!seed.limitReset && (
            <div className="flex items-center gap-1 border-b border-line/60 pb-2">
              <button
                type="button"
                onClick={() => {
                  setKind("routine");
                  setAgentIds((ids) => ids.slice(0, 1));
                }}
                className={cn(
                  "cursor-pointer rounded-lg px-3 py-1.5 text-xs font-medium",
                  kind === "routine"
                    ? "bg-accent/15 text-accent"
                    : "text-muted hover:bg-hover hover:text-ink"
                )}
              >
                Routine
              </button>
              <button
                type="button"
                onClick={() => setKind("call")}
                className={cn(
                  "cursor-pointer rounded-lg px-3 py-1.5 text-xs font-medium",
                  kind === "call"
                    ? "bg-accent/15 text-accent"
                    : "text-muted hover:bg-hover hover:text-ink"
                )}
              >
                Call
              </button>
            </div>
          )}

          {/* Date/Time or Limit reset */}
          <div className="flex items-start gap-2.5 text-[13px] text-ink">
            {seed.limitReset ? (
              <>
                <Hourglass size={15} className="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
                <div>Runs automatically when your {seed.limitReset.name} limit resets</div>
              </>
            ) : (
              <>
                <Clock3 size={15} className="mt-0.5 shrink-0 text-muted" aria-hidden="true" />
                <div>
                  <div>{dateLabel}</div>
                  <div className="text-xs text-muted">
                    {formatTimeDisplay(seed.atIso, timeZone)}
                    {kind === "call"
                      ? ` – ${formatTimeDisplay(endIso, timeZone)} (${formatDurationLabel(durationMinutes)})`
                      : ""}
                  </div>
                </div>
              </>
            )}
          </div>

          {/* Agent picker */}
          <div className="flex items-start gap-2.5">
            <UserRoundPlus size={15} className="mt-2 shrink-0 text-muted" aria-hidden="true" />
            {kind === "routine" ? (
              <Select
                aria-label="Assign agent"
                value={primaryAgentId ? String(primaryAgentId) : ""}
                onChange={(e) => {
                  const id = Number(e.target.value);
                  setAgentIds(id ? [id] : []);
                  setResultsThreadId(null);
                }}
                className="flex-1"
              >
                {selectable.map((a) => (
                  <option key={a.id} value={String(a.id)}>
                    {a.name}
                  </option>
                ))}
              </Select>
            ) : (
              <div className="flex min-w-0 flex-1 flex-wrap gap-1.5">
                {selectable.map((a) => {
                  const picked = agentIds.includes(a.id);
                  return (
                    <button
                      key={a.id}
                      type="button"
                      onClick={() =>
                        setAgentIds((prev) =>
                          prev.includes(a.id) ? prev.filter((x) => x !== a.id) : [...prev, a.id]
                        )
                      }
                      className={cn(
                        "inline-flex cursor-pointer items-center gap-1.5 rounded-full border py-0.5 pl-1 pr-2.5 text-xs",
                        picked
                          ? "border-accent bg-accent/15 font-medium text-ink"
                          : "border-line bg-inset text-muted hover:text-ink"
                      )}
                    >
                      <Avatar agentId={a.id} name={a.name} size="sm" />
                      <span>{a.name}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Prompt / Agenda */}
          <div className="flex items-start gap-2.5">
            <FileText size={15} className="mt-2 shrink-0 text-muted" aria-hidden="true" />
            <textarea
              rows={3}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              aria-label={kind === "routine" ? "What should the agent do?" : "Call agenda"}
              placeholder={
                kind === "routine" ? "What should the agent do?" : "Agenda or topics (optional)"
              }
              className="min-w-0 flex-1 resize-none rounded-lg border border-line bg-inset/60 px-3 py-2 text-[13px] leading-relaxed text-ink outline-none placeholder:text-muted focus:border-accent"
            />
          </div>

          {/* Results destination for routines */}
          {kind === "routine" && (
            <div className="space-y-1 pl-6">
              <label htmlFor="quick-results-dest" className="block text-xs font-medium text-muted">
                Post results to
              </label>
              <Select
                id="quick-results-dest"
                value={resultsThreadId ? String(resultsThreadId) : "new"}
                onChange={(e) =>
                  setResultsThreadId(e.target.value === "new" ? null : Number(e.target.value))
                }
                className="w-full"
              >
                <option value="new">New chat thread for each run</option>
                {agentThreads.map((t) => (
                  <option key={t.id} value={String(t.id)}>
                    {t.title}
                  </option>
                ))}
              </Select>
            </div>
          )}

          {error && (
            <p role="alert" className="rounded-lg bg-danger/10 px-3 py-2 text-xs text-danger">
              {error}
            </p>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-line px-4 py-3">
          <button
            type="button"
            onClick={() =>
              onMoreOptions({
                kind,
                seed,
                name: name.trim(),
                description: description.trim(),
                agentIds,
                resultsThreadId,
              })
            }
            className="mr-auto cursor-pointer rounded-lg px-2.5 py-1.5 text-xs font-medium text-accent hover:bg-accent/10"
          >
            More options…
          </button>
          <Button
            size="sm"
            variant="primary"
            disabled={!valid || saving}
            icon={saving ? <Loader2 size={13} className="animate-spin" /> : undefined}
            onClick={() => void save()}
          >
            Save
          </Button>
        </div>
      </div>
    </div>
  );
}

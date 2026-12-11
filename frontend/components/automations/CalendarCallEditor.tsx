"use client";

import { useState } from "react";
import { Avatar } from "@/components/ui/Avatar";
import { Banner } from "@/components/ui/Banner";
import { Button } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Dialog } from "@/components/ui/Dialog";
import { Select } from "@/components/ui/Select";
import { useToast } from "@/components/ui/Toast";
import { ApiError, api, type Agent, type CalendarCall } from "@/lib/api";
import { activeAgents } from "@/lib/agents";
import { DAY_LABELS, browserTimezone, localInputValue } from "@/lib/routines";

const DURATIONS = [15, 30, 45, 60, 90, 120] as const;

export function CalendarCallEditor({
  open,
  onOpenChange,
  agents,
  editing,
  presetAtIso,
  onSaved,
  onDeleted,
  onOpenRoom,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  agents: readonly Agent[];
  editing: CalendarCall | null;
  presetAtIso?: string | null;
  onSaved: (call: CalendarCall) => void;
  onDeleted?: (callId: number) => void;
  onOpenRoom?: (roomId: number) => void;
}) {
  if (!open) return null;
  const formKey = `${editing?.id ?? "new"}:${presetAtIso ?? ""}`;
  return (
    <CalendarCallForm
      key={formKey}
      open={open}
      onOpenChange={onOpenChange}
      agents={agents}
      editing={editing}
      presetAtIso={presetAtIso}
      onSaved={onSaved}
      onDeleted={onDeleted}
      onOpenRoom={onOpenRoom}
    />
  );
}

function CalendarCallForm({
  open,
  onOpenChange,
  agents,
  editing,
  presetAtIso,
  onSaved,
  onDeleted,
  onOpenRoom,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  agents: readonly Agent[];
  editing: CalendarCall | null;
  presetAtIso?: string | null;
  onSaved: (call: CalendarCall) => void;
  onDeleted?: (callId: number) => void;
  onOpenRoom?: (roomId: number) => void;
}) {
  const toast = useToast();
  const selectable = activeAgents(agents);
  const initialTz = editing?.timezone || browserTimezone();
  const rawKind = editing?.schedule_kind;
  const initialKind: "once" | "daily" | "weekdays" =
    rawKind === "daily" || rawKind === "weekdays" ? rawKind : "once";
  const initialSpec = editing?.schedule_spec || {};
  const defaultOnceAt =
    typeof initialSpec.at === "string"
      ? localInputValue(initialSpec.at, initialTz)
      : presetAtIso
        ? localInputValue(presetAtIso, initialTz)
        : "";

  const [name, setName] = useState(editing?.name ?? "");
  const [description, setDescription] = useState(editing?.description ?? "");
  const [agentIds, setAgentIds] = useState<number[]>(
    editing?.agent_ids?.length ? editing.agent_ids : selectable.slice(0, 2).map((a) => a.id)
  );
  const [scheduleKind, setScheduleKind] = useState<"once" | "daily" | "weekdays">(initialKind);
  const [onceAt, setOnceAt] = useState(defaultOnceAt);
  const [days, setDays] = useState<number[]>(
    Array.isArray(initialSpec.days)
      ? initialSpec.days.filter((d): d is number => typeof d === "number")
      : [1, 2, 3, 4, 5]
  );
  const [time, setTime] = useState(typeof initialSpec.time === "string" ? initialSpec.time : "10:00");
  const [durationMinutes, setDurationMinutes] = useState<number>(editing?.duration_minutes ?? 30);
  const [paused, setPaused] = useState<boolean>(editing?.paused ?? false);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggleAgent = (id: number) => {
    setAgentIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const handleSave = async () => {
    setError(null);
    if (!name.trim()) {
      setError("Enter a name for the call.");
      return;
    }
    if (agentIds.length === 0) {
      setError("Select at least one participant agent.");
      return;
    }
    let schedule_spec: Record<string, unknown> = {};
    if (scheduleKind === "once") {
      if (!onceAt.trim()) {
        setError("Choose the date and time for the call.");
        return;
      }
      schedule_spec = { at: onceAt };
    } else if (scheduleKind === "daily") {
      schedule_spec = { time: time || "10:00" };
    } else if (scheduleKind === "weekdays") {
      schedule_spec = { days: days.length ? days : [1, 2, 3, 4, 5], time: time || "10:00" };
    }

    setBusy(true);
    try {
      const payload = {
        name: name.trim(),
        description: description.trim(),
        agent_ids: agentIds,
        schedule_kind: scheduleKind,
        schedule_spec,
        timezone: initialTz,
        duration_minutes: durationMinutes,
        paused,
      };
      const saved = editing
        ? await api.updateCalendarCall(editing.id, payload)
        : await api.createCalendarCall(payload);
      toast(editing ? "Scheduled call updated" : "Scheduled call created");
      onSaved(saved);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save scheduled call.");
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!editing) return;
    setBusy(true);
    try {
      await api.deleteCalendarCall(editing.id);
      toast("Scheduled call deleted");
      setConfirmDelete(false);
      onDeleted?.(editing.id);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not delete call.");
    } finally {
      setBusy(false);
    }
  };

  const handleOpenRoom = async () => {
    if (!editing) return;
    setBusy(true);
    try {
      const updated = await api.openCalendarCallRoom(editing.id);
      if (updated.room_id && onOpenRoom) {
        onOpenRoom(updated.room_id);
        onOpenChange(false);
      } else {
        toast("Call room prepared", "info");
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not open call room.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={onOpenChange}
        title={editing ? "Edit scheduled call" : "New scheduled call"}
        description="Bring multiple agents together in a shared room on schedule."
        size="md"
        footer={
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {editing && (
                <>
                  <Button variant="danger" size="sm" onClick={() => setConfirmDelete(true)} disabled={busy}>
                    Delete
                  </Button>
                  <Button variant="secondary" size="sm" onClick={handleOpenRoom} disabled={busy}>
                    Open room
                  </Button>
                </>
              )}
            </div>
            <div className="flex items-center gap-2">
              <Button onClick={() => onOpenChange(false)} disabled={busy}>
                Cancel
              </Button>
              <Button variant="primary" loading={busy} onClick={handleSave}>
                {editing ? "Save call" : "Schedule call"}
              </Button>
            </div>
          </div>
        }
      >
        <div className="space-y-4">
          {error && <Banner tone="danger">{error}</Banner>}

          <label className="block space-y-1 text-sm">
            <span className="font-medium text-ink">Call title</span>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Weekly sprint sync"
              className="w-full rounded-field border border-line bg-raised px-3 py-2 text-sm text-ink"
            />
          </label>

          <label className="block space-y-1 text-sm">
            <span className="font-medium text-ink">Agenda / kickoff prompt (optional)</span>
            <textarea
              rows={2}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Review blockers, align on releases, and capture next owners."
              className="w-full rounded-field border border-line bg-raised px-3 py-2 text-sm text-ink"
            />
          </label>

          <div className="space-y-1.5">
            <div className="text-sm font-medium text-ink">Participants</div>
            <div className="flex flex-wrap gap-2">
              {selectable.map((agent) => {
                const checked = agentIds.includes(agent.id);
                return (
                  <button
                    key={agent.id}
                    type="button"
                    onClick={() => toggleAgent(agent.id)}
                    className={`inline-flex cursor-pointer items-center gap-2 rounded-full border px-2.5 py-1 text-xs font-medium ${
                      checked
                        ? "border-accent bg-accent/15 text-accent"
                        : "border-line bg-raised text-muted hover:text-ink"
                    }`}
                  >
                    <Avatar agentId={agent.id} name={agent.name} size="sm" />
                    <span>{agent.name}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block space-y-1 text-xs">
              <span className="font-medium text-ink">Cadence</span>
              <Select
                value={scheduleKind}
                onChange={(e) => {
                  const val = e.target.value;
                  setScheduleKind(val === "daily" || val === "weekdays" ? val : "once");
                }}
                aria-label="Call cadence"
              >
                <option value="once">One-time call</option>
                <option value="daily">Daily</option>
                <option value="weekdays">Recurring weekdays</option>
              </Select>
            </label>

            <label className="block space-y-1 text-xs">
              <span className="font-medium text-ink">Duration</span>
              <Select
                value={String(durationMinutes)}
                onChange={(e) => setDurationMinutes(Number(e.target.value))}
                aria-label="Call duration"
              >
                {DURATIONS.map((mins) => (
                  <option key={mins} value={String(mins)}>
                    {mins} minutes
                  </option>
                ))}
              </Select>
            </label>
          </div>

          {scheduleKind === "once" && (
            <label className="block space-y-1 text-xs">
              <span className="font-medium text-ink">Date &amp; time ({initialTz})</span>
              <input
                type="datetime-local"
                value={onceAt}
                onChange={(e) => setOnceAt(e.target.value)}
                className="w-full rounded-field border border-line bg-raised px-2.5 py-1.5 text-sm text-ink"
              />
            </label>
          )}

          {scheduleKind === "daily" && (
            <label className="block space-y-1 text-xs">
              <span className="font-medium text-ink">Daily time ({initialTz})</span>
              <input
                type="time"
                value={time}
                onChange={(e) => setTime(e.target.value || "10:00")}
                className="w-40 rounded-field border border-line bg-raised px-2.5 py-1.5 text-sm text-ink"
              />
            </label>
          )}

          {scheduleKind === "weekdays" && (
            <div className="space-y-2 rounded-field border border-line bg-inset/40 p-3">
              <div className="flex flex-wrap gap-1.5">
                {DAY_LABELS.map((label, idx) => {
                  const active = days.includes(idx);
                  return (
                    <button
                      key={label}
                      type="button"
                      onClick={() =>
                        setDays((prev) =>
                          prev.includes(idx) ? prev.filter((d) => d !== idx) : [...prev, idx].sort()
                        )
                      }
                      className={`cursor-pointer rounded-field border px-2.5 py-1 text-xs font-medium ${
                        active ? "border-accent bg-accent/15 text-accent" : "border-line bg-raised text-muted"
                      }`}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
              <label className="block space-y-1 text-xs">
                <span className="text-muted">Start time ({initialTz})</span>
                <input
                  type="time"
                  value={time}
                  onChange={(e) => setTime(e.target.value || "10:00")}
                  className="w-40 rounded-field border border-line bg-raised px-2.5 py-1.5 text-sm text-ink"
                />
              </label>
            </div>
          )}

          <label className="flex cursor-pointer items-center gap-2 text-xs text-ink">
            <input
              type="checkbox"
              checked={paused}
              onChange={(e) => setPaused(e.target.checked)}
              className="accent-accent"
            />
            <span>Pause this scheduled call</span>
          </label>
        </div>
      </Dialog>

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title="Delete scheduled call?"
        description="This stops future meeting sessions from being scheduled. Existing room history stays intact."
        confirmLabel="Delete call"
        danger
        loading={busy}
        onConfirm={handleDelete}
      />
    </>
  );
}

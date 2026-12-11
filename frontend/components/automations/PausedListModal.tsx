"use client";

import { useState } from "react";
import { Pencil, Play } from "lucide-react";
import { Avatar } from "@/components/ui/Avatar";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { ApiError, api, type Agent, type Routine } from "@/lib/api";
import { plainWhen } from "@/lib/automations";

export function PausedListModal({
  open,
  onOpenChange,
  pausedRoutines,
  agents,
  onEdit,
  onResumed,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  pausedRoutines: readonly Routine[];
  agents: readonly Agent[];
  onEdit: (routine: Routine) => void;
  onResumed: () => Promise<void> | void;
}) {
  const [busyId, setBusyId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const resumeOne = async (routine: Routine) => {
    setBusyId(routine.id);
    setError(null);
    try {
      await api.resumeRoutine(routine.id);
      await onResumed();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not resume automation.");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Paused automations"
      description="Turn paused schedules back on or adjust their settings."
      size="md"
    >
      <div className="space-y-2">
        {pausedRoutines.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted">No paused automations.</p>
        ) : (
          <div className="max-h-[55vh] space-y-1 overflow-y-auto">
            {pausedRoutines.map((routine) => {
              const agent = agents.find((a) => a.id === routine.agent_id);
              return (
                <div
                  key={routine.id}
                  className="flex items-center gap-3 rounded-xl px-3 py-2.5 hover:bg-hover/60"
                >
                  <Avatar agentId={routine.agent_id} name={agent?.name ?? "Agent"} size="md" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-ink">{routine.name}</div>
                    <div className="mt-0.5 truncate text-xs text-muted">
                      {agent?.name ? `${agent.name} · ` : ""}
                      {plainWhen(routine)}
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={busyId === routine.id}
                    icon={<Play size={12} aria-hidden="true" />}
                    onClick={() => void resumeOne(routine)}
                  >
                    Resume
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<Pencil size={12} aria-hidden="true" />}
                    onClick={() => {
                      onOpenChange(false);
                      onEdit(routine);
                    }}
                  >
                    Edit
                  </Button>
                </div>
              );
            })}
          </div>
        )}
        {error && (
          <p role="alert" className="text-xs text-danger">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}

"use client";

import { ArchiveRestore, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { api, ApiError, type Agent } from "@/lib/api";
import { Avatar } from "@/components/ui/Avatar";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";

export function ArchivedAgentsDialog({
  open,
  onOpenChange,
  onChanged,
  onRestored,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChanged: () => void;
  onRestored?: (name: string) => void;
}) {
  const [archived, setArchived] = useState<Agent[] | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    api
      .listAgents(true)
      .then((all) => {
        if (!cancelled) {
          setError(null);
          setArchived(all.filter((a) => a.archived_at !== null));
        }
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof ApiError ? err.message : "Could not load archived agents.");
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const restore = async (agent: Agent) => {
    if (busyId !== null) return;
    setBusyId(agent.id);
    setError(null);
    try {
      await api.updateAgent(agent.id, { archived: false });
      setArchived((prev) => prev?.filter((item) => item.id !== agent.id) ?? null);
      onChanged();
      onRestored?.(agent.name);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not restore this agent.");
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (agent: Agent) => {
    if (busyId !== null) return;
    setBusyId(agent.id);
    setError(null);
    try {
      await api.deleteAgent(agent.id);
      setArchived((prev) => prev?.filter((item) => item.id !== agent.id) ?? null);
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not delete this agent.");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Archived agents"
      description="Archived agents keep their conversations and notes and can be restored anytime."
      size="sm"
    >
      {error && (
        <p role="alert" className="mb-3 rounded-field border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
          {error}
        </p>
      )}
      {archived === null ? (
        <p className="py-4 text-center text-sm text-muted">Loading…</p>
      ) : archived.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted">No archived agents.</p>
      ) : (
        <ul className="space-y-2">
          {archived.map((agent) => (
            <li
              key={agent.id}
              className="flex items-center gap-3 rounded-field border border-line bg-surface px-3 py-2.5"
            >
              <Avatar agentId={agent.id} name={agent.name} size="md" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-ink">{agent.name}</p>
                {agent.title && <p className="truncate text-xs text-muted">{agent.title}</p>}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  size="sm"
                  onClick={() => void restore(agent)}
                  disabled={busyId !== null}
                  loading={busyId === agent.id}
                  icon={<ArchiveRestore size={13} />}
                >
                  Restore
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Delete ${agent.name}`}
                  onClick={() => void remove(agent)}
                  disabled={busyId !== null}
                  icon={<Trash2 size={13} className="text-danger" />}
                />
              </div>
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}

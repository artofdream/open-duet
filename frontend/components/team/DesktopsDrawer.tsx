"use client";

import {
  Box,
  ExternalLink,
  Loader2,
  Monitor,
  Play,
  Plus,
  RefreshCw,
  Square,
  Trash2,
  X,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import {
  api,
  ApiError,
  type Agent,
  type Computer,
  type ComputerHealth,
  type ComputerKind,
} from "@/lib/api";
import { computerStateLabel, effectiveState } from "@/lib/computers";
import { cn } from "@/lib/cn";
import { Button } from "@/components/ui/Button";
import { Select } from "@/components/ui/Select";
import { useToast } from "@/components/ui/Toast";

type CloudProviderId = "boat" | "boxd" | "muapi" | "docker";

const PROVIDER_META: Array<{ id: CloudProviderId; label: string; kind: ComputerKind }> = [
  { id: "boat", label: "Boat cloud desktop", kind: "desktop" },
  { id: "boxd", label: "boxd VM", kind: "desktop" },
  { id: "muapi", label: "Muapi shell", kind: "shell" },
  { id: "docker", label: "Docker sandbox", kind: "desktop" },
];

export function DesktopsDrawer({
  agents,
  createRequestNonce = 0,
  onOpenAgentScreen,
  onChanged,
  onClose,
}: {
  agents: readonly Agent[];
  createRequestNonce?: number;
  onOpenAgentScreen: (agentId: number) => void;
  onChanged: () => void;
  onClose: () => void;
}) {
  const toast = useToast();
  const [computers, setComputers] = useState<Computer[]>([]);
  const [health, setHealth] = useState<ComputerHealth | null>(null);
  const [boatConfigured, setBoatConfigured] = useState<boolean | null>(null);
  const [boxdConfigured, setBoxdConfigured] = useState<boolean | null>(null);
  const [muapiConfigured, setMuapiConfigured] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [connectingBoat, setConnectingBoat] = useState(false);
  const [boatKey, setBoatKey] = useState("");
  const [creating, setCreating] = useState(createRequestNonce > 0);
  const [prevCreateNonce, setPrevCreateNonce] = useState(createRequestNonce);
  if (createRequestNonce !== prevCreateNonce) {
    setPrevCreateNonce(createRequestNonce);
    if (createRequestNonce > 0) setCreating(true);
  }
  const [selectedAgentId, setSelectedAgentId] = useState<number>(0);
  const targetAgentId = selectedAgentId || agents[0]?.id || 0;
  const [provider, setProvider] = useState<CloudProviderId>("boat");
  const [kind, setKind] = useState<ComputerKind>("desktop");

  const loadDesktopData = useCallback(async () => {
    const [list, h, boat, boxd, muapi] = await Promise.all([
      api.listComputers().catch(() => [] as Computer[]),
      api.computersHealth().catch(() => null),
      api.boatCredentialStatus().catch(() => ({ configured: false })),
      api.boxdCredentialStatus().catch(() => ({ configured: false })),
      api.muapiCredentialStatus().catch(() => ({ configured: false })),
    ]);
    return { list, h, boat, boxd, muapi };
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await loadDesktopData();
      setComputers(data.list);
      setHealth(data.h);
      setBoatConfigured(data.boat.configured);
      setBoxdConfigured(data.boxd.configured);
      setMuapiConfigured(data.muapi.configured);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not load desktops.");
    } finally {
      setLoading(false);
    }
  }, [loadDesktopData]);

  useEffect(() => {
    let active = true;
    void loadDesktopData()
      .then((data) => {
        if (!active) return;
        setComputers(data.list);
        setHealth(data.h);
        setBoatConfigured(data.boat.configured);
        setBoxdConfigured(data.boxd.configured);
        setMuapiConfigured(data.muapi.configured);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof ApiError ? err.message : "Could not load desktops.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [loadDesktopData]);

  const handleSaveBoatKey = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = boatKey.trim();
    if (!trimmed) return;
    setBusyKey("boat-connect");
    setError(null);
    try {
      await api.saveBoatCredential(trimmed);
      setBoatKey("");
      setConnectingBoat(false);
      toast("Connected Boat account");
      await refresh();
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save Boat API key.");
    } finally {
      setBusyKey(null);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!targetAgentId) {
      setError("Create or pick an agent first.");
      return;
    }
    setBusyKey("create");
    setError(null);
    try {
      await api.createAgentComputer(targetAgentId, { provider, kind, start: true });
      setCreating(false);
      toast("Desktop created and starting");
      await refresh();
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not create desktop.");
    } finally {
      setBusyKey(null);
    }
  };

  const runAction = async (comp: Computer, action: "start" | "stop" | "delete") => {
    setBusyKey(`${action}-${comp.id}`);
    setError(null);
    try {
      if (action === "delete") {
        await api.deleteComputer(comp.id);
        toast("Removed computer");
      } else {
        await api.computerAction(comp.id, action);
        toast(action === "start" ? "Starting computer..." : "Stopping computer...");
      }
      await refresh();
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : `Could not ${action} computer.`);
    } finally {
      setBusyKey(null);
    }
  };

  const agentNameById = new Map(agents.map((a) => [a.id, a.name]));
  const selectedAgentHasComputer = computers.some((c) => c.agent_id === targetAgentId);
  const boatReady = boatConfigured === true;

  return (
    <aside
      aria-label="Desktops"
      className="flex h-full w-[320px] max-w-[92vw] shrink-0 animate-inline-panel-in flex-col border-l border-line bg-surface text-ink"
    >
      <header className="flex shrink-0 items-center gap-2 border-b border-line px-4 py-3">
        <Monitor size={16} className="text-muted" aria-hidden="true" />
        <h2 className="flex-1 text-[14px] font-semibold">Desktops</h2>
        <button
          type="button"
          onClick={() => void refresh()}
          disabled={loading || busyKey !== null}
          aria-label="Refresh desktops"
          className="flex size-7 cursor-pointer items-center justify-center rounded-md text-muted hover:bg-hover hover:text-ink disabled:opacity-40"
        >
          <RefreshCw size={14} className={loading ? "animate-spin" : ""} />
        </button>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close desktops"
          className="flex size-7 cursor-pointer items-center justify-center rounded-md text-muted hover:bg-hover hover:text-ink"
        >
          <X size={15} />
        </button>
      </header>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 text-xs">
        <p className="leading-relaxed text-muted">
          Provision isolated cloud or Docker desktops for your agents and monitor them on the map.
        </p>

        {error && (
          <div role="alert" className="rounded-lg border border-danger/30 bg-danger/10 p-2.5 text-danger">
            {error}
          </div>
        )}

        {boatConfigured === false && (
          <div className="space-y-2.5 rounded-xl border border-line bg-raised p-3">
            <p className="leading-relaxed text-muted">
              Connect your Boat account before creating a cloud desktop.
            </p>
            {connectingBoat ? (
              <form onSubmit={(e) => void handleSaveBoatKey(e)} className="space-y-2">
                <input
                  type="password"
                  value={boatKey}
                  onChange={(e) => setBoatKey(e.target.value)}
                  placeholder="Boat API key"
                  autoFocus
                  className="w-full rounded-lg border border-line bg-inset px-2.5 py-1.5 text-xs text-ink outline-none focus:border-accent"
                />
                <div className="flex justify-end gap-1.5">
                  <Button size="sm" variant="ghost" onClick={() => setConnectingBoat(false)}>
                    Cancel
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    type="submit"
                    loading={busyKey === "boat-connect"}
                    disabled={!boatKey.trim()}
                  >
                    Save key
                  </Button>
                </div>
              </form>
            ) : (
              <Button size="sm" onClick={() => setConnectingBoat(true)}>
                Connect Boat
              </Button>
            )}
          </div>
        )}

        {creating ? (
          <form onSubmit={(e) => void handleCreate(e)} className="space-y-2.5 rounded-xl border border-line bg-raised p-3">
            <p className="font-medium text-ink">New agent desktop</p>
            <label className="block space-y-1 text-muted">
              <span>Agent</span>
              <Select
                value={String(targetAgentId)}
                onChange={(e) => setSelectedAgentId(Number(e.target.value))}
                className="h-8 w-full text-xs"
              >
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                    {a.section ? ` (${a.section})` : ""}
                  </option>
                ))}
              </Select>
            </label>
            <label className="block space-y-1 text-muted">
              <span>Provider</span>
              <Select
                value={provider}
                onChange={(e) => {
                  const next = e.target.value as CloudProviderId;
                  setProvider(next);
                  const found = PROVIDER_META.find((p) => p.id === next);
                  if (found) setKind(found.kind);
                }}
                className="h-8 w-full text-xs"
              >
                <option value="boat">
                  Boat cloud desktop {boatReady ? "(Connected)" : "(Key needed)"}
                </option>
                <option value="boxd">
                  boxd VM {boxdConfigured ? "(Connected)" : "(Key needed)"}
                </option>
                <option value="muapi">
                  Muapi container {muapiConfigured ? "(Connected)" : "(Key needed)"}
                </option>
                <option value="docker">
                  Docker sandbox {health?.available ? "(Ready)" : "(Unavailable)"}
                </option>
              </Select>
            </label>
            <label className="block space-y-1 text-muted">
              <span>Environment</span>
              <Select
                value={kind}
                onChange={(e) => setKind(e.target.value as ComputerKind)}
                className="h-8 w-full text-xs"
              >
                <option value="desktop">Full Desktop (with live screen)</option>
                <option value="shell">Shell container</option>
              </Select>
            </label>
            {selectedAgentHasComputer && (
              <p className="text-[11px] text-warning">
                This agent already has a computer assigned.
              </p>
            )}
            <div className="flex justify-end gap-1.5 pt-1">
              <Button size="sm" variant="ghost" disabled={busyKey === "create"} onClick={() => setCreating(false)}>
                Cancel
              </Button>
              <Button
                size="sm"
                variant="primary"
                type="submit"
                loading={busyKey === "create"}
                disabled={!targetAgentId || selectedAgentHasComputer}
              >
                Create
              </Button>
            </div>
          </form>
        ) : (
          <button
            type="button"
            disabled={busyKey !== null}
            onClick={() => setCreating(true)}
            className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-dashed border-line px-3 py-2.5 text-xs font-medium text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-40"
          >
            <Plus size={14} />
            New cloud desktop
          </button>
        )}

        <div className="space-y-2">
          {loading && computers.length === 0 ? (
            <div className="flex items-center justify-center py-6 text-muted">
              <Loader2 size={16} className="animate-spin" />
            </div>
          ) : computers.length === 0 ? (
            <p className="rounded-xl border border-line/60 bg-inset/40 px-3 py-4 text-center text-muted">
              No isolated computers yet. Agents without a sandbox run directly on{" "}
              <strong className="font-medium text-ink">This computer</strong> or built-in browser.
            </p>
          ) : (
            computers.map((comp) => {
              const agentName = agentNameById.get(comp.agent_id) ?? `Agent #${comp.agent_id}`;
              const isRunning = effectiveState(comp) === "running";
              const stateText = computerStateLabel(effectiveState(comp));
              return (
                <article key={comp.id} className="space-y-2 rounded-xl border border-line bg-raised p-3">
                  <div className="flex items-center gap-2.5">
                    <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-inset text-muted">
                      <Box size={16} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-semibold text-ink">{agentName}</p>
                      <p className="truncate text-[11px] text-muted">
                        {comp.provider} · {comp.kind} ·{" "}
                        <span className={cn(isRunning ? "text-success font-medium" : "")}>{stateText}</span>
                      </p>
                    </div>
                  </div>
                  {(comp.problem || comp.last_error) && (
                    <p className="rounded bg-danger/10 px-2 py-1 text-[11px] text-danger">
                      {comp.problem || comp.last_error}
                    </p>
                  )}
                  <div className="flex flex-wrap items-center gap-1.5">
                    {!isRunning ? (
                      <Button
                        size="sm"
                        loading={busyKey === `start-${comp.id}`}
                        disabled={busyKey !== null}
                        icon={<Play size={12} />}
                        onClick={() => void runAction(comp, "start")}
                      >
                        Start
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        loading={busyKey === `stop-${comp.id}`}
                        disabled={busyKey !== null}
                        icon={<Square size={12} />}
                        onClick={() => void runAction(comp, "stop")}
                      >
                        Stop
                      </Button>
                    )}
                    <Button
                      size="sm"
                      icon={<ExternalLink size={12} />}
                      onClick={() => onOpenAgentScreen(comp.agent_id)}
                    >
                      Open
                    </Button>
                    <button
                      type="button"
                      disabled={busyKey !== null}
                      onClick={() => void runAction(comp, "delete")}
                      aria-label={`Remove desktop for ${agentName}`}
                      title="Remove computer"
                      className="ml-auto flex size-7 cursor-pointer items-center justify-center rounded-md text-muted hover:bg-danger/10 hover:text-danger disabled:opacity-40"
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </article>
              );
            })
          )}
        </div>
      </div>

      <footer className="shrink-0 border-t border-line px-4 py-3">
        <Link
          href="/settings/engines/"
          className="block rounded-lg px-2 py-1.5 text-xs font-medium text-muted hover:bg-hover hover:text-ink"
        >
          More desktop settings...
        </Link>
      </footer>
    </aside>
  );
}

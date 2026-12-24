"use client";

import { Select } from "@/components/ui/Select";
import {
  AlertTriangle,
  Box,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  Cloud,
  Globe,
  KeyRound,
  Loader2,
  Monitor,
  Moon,
  Play,
  Power,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  api,
  ApiError,
  subscribeRoutineEvents,
  type Agent,
  type Computer,
  type ComputerHealth,
  type ComputerKind,
  type ComputerNetwork,
  type Routine,
} from "@/lib/api";
import { workspaceRoutineQuickSummary } from "@/lib/automations";
import { cn } from "@/lib/cn";
import { isDesktopApp } from "@/lib/desktop-notifications";
import {
  ACTION_LABEL,
  NETWORK_MODES,
  computerCreationGate,
  computerStateLabel,
  computersUnsupported,
  effectiveState,
  hostedBrowserLine,
  imageLabel,
  initialWorksOnPlace,
  isCloudProvider,
  lastCommandText,
  limitsText,
  nextActions,
  type WorksOnPlace,
} from "@/lib/computers";
import { BoatDesktop } from "./BoatDesktop";
import { DesktopPicture } from "./DesktopPicture";
import { LiveBrowser } from "./LiveBrowser";
import { LiveDesktop } from "./LiveDesktop";
import { NativeComputer } from "./NativeComputer";

const NATIVE_DESKTOP_PROVIDERS = new Set([
  "claude",
  "codex",
  "antigravity",
  "gemini",
  "cursor",
  "opencode",
  "devin",
  "acp",
]);

const MUAPI_SIZES = [
  { memory_mb: 4096, label: "Small", detail: "2 vCPU · 4 GB · $0.036/hr" },
  { memory_mb: 8192, label: "Default", detail: "4 vCPU · 8 GB · $0.072/hr" },
  { memory_mb: 16384, label: "Large", detail: "8 vCPU · 16 GB · $0.144/hr" },
] as const;

const CLOUD_PROVIDERS = {
  boat: {
    label: "Boat",
    description:
      "Boat cloud desktops run in your Boat account with internet access and auto-archive after one hour.",
    status: () => api.boatCredentialStatus(),
    save: (key: string) => api.saveBoatCredential(key),
    remove: () => api.deleteBoatCredential(),
  },
  boxd: {
    label: "boxd",
    description:
      "boxd computers are Linux virtual machines in your boxd account that hibernate cleanly when stopped.",
    status: () => api.boxdCredentialStatus(),
    save: (key: string) => api.saveBoxdCredential(key),
    remove: () => api.deleteBoxdCredential(),
  },
  muapi: {
    label: "Muapi",
    description:
      "Muapi cloud containers are shell-only, have internet access, and bill per second while running.",
    status: () => api.muapiCredentialStatus(),
    save: (key: string) => api.saveMuapiCredential(key),
    remove: () => api.deleteMuapiCredential(),
  },
} as const;

const FIELD =
  "w-full rounded-lg border border-line bg-inset px-2.5 py-1.5 text-xs text-ink outline-none placeholder:text-muted focus:border-focus";
const SMALL =
  "inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-line bg-raised px-2.5 py-1.5 text-xs font-medium text-ink hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50";
const PRIMARY =
  "inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-accent px-3.5 py-2 text-xs font-medium text-accent-fg hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50";

const REFRESH_MS = 10_000;

type Phase =
  | { kind: "loading" }
  | { kind: "unsupported" }
  | { kind: "none"; health: ComputerHealth | null }
  | { kind: "ready"; computer: Computer };

type Limits = { cpus: string; memory_mb: string; pids_limit: string; idle_minutes: string; image: string };

function limitsOf(computer: Computer): Limits {
  return {
    cpus: String(computer.cpus),
    memory_mb: String(computer.memory_mb),
    pids_limit: String(computer.pids_limit),
    idle_minutes: String(computer.idle_minutes),
    image: computer.image,
  };
}

function errorText(err: unknown): string {
  if (err instanceof ApiError) return err.message || "That did not work.";
  return err instanceof Error ? err.message : "Could not reach the backend.";
}

export function ComputerView({
  agent,
  onChanged,
  engineSupportsComputers,
  engineLabel,
  hideInlineBrowser,
  onOpenRoutines,
  onOpenBrowser,
}: {
  agent: Agent;
  onChanged?: () => void;
  engineSupportsComputers: boolean | undefined;
  engineLabel: string;
  hideInlineBrowser?: boolean;
  onOpenRoutines?: () => void;
  onOpenBrowser?: () => void;
}) {
  return (
    <div className="space-y-3.5">
      <DockerComputerView
        key={agent.id}
        agent={agent}
        onChanged={onChanged}
        engineSupportsComputers={engineSupportsComputers}
        engineLabel={engineLabel}
        hideInlineBrowser={hideInlineBrowser}
        onOpenBrowser={onOpenBrowser}
      />
      {onOpenRoutines && <RoutinesQuickCard agentId={agent.id} onOpen={onOpenRoutines} />}
    </div>
  );
}

function RoutinesQuickCard({ agentId, onOpen }: { agentId: number; onOpen: () => void }) {
  const [routines, setRoutines] = useState<Routine[] | null>(null);

  useEffect(() => {
    let active = true;
    const load = () => {
      void api
        .listRoutines({ agent_id: agentId })
        .then((all) => {
          if (active) setRoutines(all.filter((item) => item.agent_id === agentId));
        })
        .catch(() => {});
    };
    load();
    const unsubscribe = subscribeRoutineEvents((ev) => {
      if (ev.event === "hello") return;
      if (active) load();
    });
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") load();
    }, 15_000);
    return () => {
      active = false;
      unsubscribe();
      clearInterval(timer);
    };
  }, [agentId]);

  const total = routines?.length ?? 0;
  const quick = workspaceRoutineQuickSummary(routines ?? []);

  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex w-full cursor-pointer items-center gap-3 rounded-xl border border-line/60 bg-surface p-3.5 text-left transition-colors hover:bg-raised"
    >
      <CalendarClock size={17} className="shrink-0 text-accent" aria-hidden="true" />
      <span className="min-w-0 flex-1">
        <span className="block text-[13px] font-medium text-ink">
          Routines <span className="ml-1 text-[11px] text-muted">{total}</span>
        </span>
        <span
          className={cn(
            "mt-0.5 block truncate text-[12px]",
            quick.tone === "warning"
              ? "text-warning"
              : quick.tone === "accent"
                ? "text-accent"
                : "text-muted",
          )}
        >
          {quick.text}
        </span>
      </span>
      <ChevronRight size={14} className="shrink-0 text-muted" aria-hidden="true" />
    </button>
  );
}

function LocalScreenPreview({ agent }: { agent: Agent }) {
  const [localFrame, setLocalFrame] = useState<string | null>(null);
  const [localCaptureAttempted, setLocalCaptureAttempted] = useState(false);
  const [localCaptureError, setLocalCaptureError] = useState<string | null>(null);
  const [localCaptureTick, setLocalCaptureTick] = useState(0);

  // Live local screen frame capture when viewing "this computer" in the desktop app.
  useEffect(() => {
    if (typeof window === "undefined" || !window.suparagent?.screenFrame) {
      return;
    }
    let alive = true;
    let capturing = false;
    let needsPermission = false;
    const capture = async () => {
      if (capturing || needsPermission || document.visibilityState !== "visible") return;
      capturing = true;
      try {
        const dataUrl = await window.suparagent?.screenFrame?.();
        if (alive) {
          setLocalCaptureAttempted(true);
          setLocalFrame(dataUrl || null);
          setLocalCaptureError(null);
        }
      } catch (err) {
        if (alive) {
          setLocalCaptureAttempted(true);
          const raw = err instanceof Error ? err.message : String(err);
          setLocalFrame(null);
          needsPermission = raw.includes("Enable native desktop control");
          setLocalCaptureError(needsPermission
            ? "Screen preview requires native desktop access. Enable it below if available."
            : raw.includes("Screen Recording")
              ? "Allow Screen Recording for Suparagent in System Settings."
              : raw.includes("No handler registered")
                ? "Restart the desktop app to load screen preview."
                : "Could not capture this screen. Check screen access and try again.");
        }
      } finally {
        capturing = false;
      }
    };
    void capture();
    const timer = setInterval(() => void capture(), 4000);
    const onVisible = () => {
      if (document.visibilityState === "visible") void capture();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [localCaptureTick]);

  const refresh = () => {
    setLocalFrame(null);
    setLocalCaptureError(null);
    setLocalCaptureAttempted(false);
    setLocalCaptureTick((tick) => tick + 1);
  };
  return (
    <>
      <div className="relative flex aspect-[16/10] w-full items-center justify-center overflow-hidden rounded-xl border border-line/60 bg-surface">
        {localFrame ? (
          /* eslint-disable-next-line @next/next/no-img-element */
          <img
            src={localFrame}
            alt={`${agent.name}'s screen`}
            className="h-full w-full bg-black object-contain"
          />
        ) : (
          <div className="flex flex-col items-center gap-2.5 px-6 text-center text-xs text-muted">
            <Monitor size={22} className="text-muted" aria-hidden="true" />
            <span>
              {typeof window !== "undefined" && window.suparagent?.screenFrame
                ? localCaptureError
                  ? localCaptureError
                  : localCaptureAttempted
                    ? "Screen preview permission or capture unavailable"
                    : "Connecting to this computer's screen…"
                : isDesktopApp()
                  ? "Restart the desktop app to enable live screen capture"
                  : "Running on this computer · local files & apps"}
            </span>
            <div className="flex flex-wrap items-center justify-center gap-2">
              {typeof window !== "undefined" && window.suparagent?.screenFrame && (
                <button
                  type="button"
                  onClick={refresh}
                  className={SMALL}
                >
                  <RefreshCw size={12} aria-hidden="true" />
                  Refresh preview
                </button>
              )}
            </div>
          </div>
        )}
      </div>
      <NativeComputer agent={agent.id} supported={NATIVE_DESKTOP_PROVIDERS.has(agent.provider)} onAccessChanged={refresh} />
    </>
  );
}

function DockerComputerView({
  agent,
  onChanged,
  engineSupportsComputers,
  engineLabel,
  hideInlineBrowser,
  onOpenBrowser,
}: {
  agent: Agent;
  onChanged?: () => void;
  engineSupportsComputers: boolean | undefined;
  engineLabel: string;
  hideInlineBrowser?: boolean;
  onOpenBrowser?: () => void;
}) {
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const [placeOverride, setPlaceOverride] = useState<WorksOnPlace | null>(null);
  const [limits, setLimits] = useState<Limits | null>(null);
  const [kind, setKind] = useState<ComputerKind>("desktop");
  const [advanced, setAdvanced] = useState(false);
  const [network, setNetwork] = useState<ComputerNetwork>("none");
  const [cloudProvider, setCloudProvider] = useState<"boat" | "boxd" | "muapi">("boat");
  const [configured, setConfigured] = useState<Record<"muapi" | "boat" | "boxd", boolean | null>>({
    muapi: null,
    boat: null,
    boxd: null,
  });
  const [cloudKey, setCloudKey] = useState("");
  const cloudStartRef = useRef<HTMLButtonElement>(null);
  const [keySavedNote, setKeySavedNote] = useState<string | null>(null);
  const [muapiSize, setMuapiSize] = useState<number>(8192);
  const [busy, setBusy] = useState(false);
  const [savingPlace, setSavingPlace] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const cloudKeyInputRef = useRef<HTMLInputElement>(null);
  const capabilityHelpId = useId();
  const createGate = computerCreationGate(engineSupportsComputers, engineLabel);

  const load = useCallback(async () => {
    try {
      const computer = await api.getAgentComputer(agent.id);
      setPhase({ kind: "ready", computer });
      setLimits((current) => current ?? limitsOf(computer));
    } catch (err) {
      if (err instanceof ApiError && computersUnsupported(err.status, err.code)) {
        setPhase({ kind: "unsupported" });
      } else if (err instanceof ApiError && err.code === "no_computer") {
        const health = await api.computersHealth().catch(() => null);
        setPhase({ kind: "none", health });
      } else {
        setError(errorText(err));
      }
    }
  }, [agent.id]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial fetch populates panel state
    void load();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);

  const currentComputer = phase.kind === "ready" ? phase.computer : null;
  const currentLiveState = currentComputer ? effectiveState(currentComputer) : null;

  // Poll rapidly while a computer is starting up so readiness appears smoothly.
  useEffect(() => {
    if (currentLiveState !== "creating") return;
    const timer = setInterval(() => void load(), 2000);
    return () => clearInterval(timer);
  }, [currentLiveState, load]);

  const isHostedNone = phase.kind === "none" && Boolean(phase.health?.hosted);
  useEffect(() => {
    if (isHostedNone) return;
    let active = true;
    (["boat", "boxd", "muapi"] as const).forEach((key) => {
      void CLOUD_PROVIDERS[key]
        .status()
        .then((result) => {
          if (active) setConfigured((current) => ({ ...current, [key]: result.configured }));
        })
        .catch(() => {
          if (active) setConfigured((current) => ({ ...current, [key]: false }));
        });
    });
    return () => {
      active = false;
    };
  }, [isHostedNone]);

  const derivedPlace = initialWorksOnPlace(currentComputer, agent.tools_off, agent.works_on ?? null);
  const selectedPlace: WorksOnPlace = placeOverride ?? derivedPlace;
  const showingLocalPreview =
    (selectedPlace === "auto" && !currentComputer) || selectedPlace === "local";

  const act = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      const result = await action();
      if (result && typeof result === "object" && "id" in result && "agent_id" in result) {
        setPhase({ kind: "ready", computer: result as Computer });
        setLimits(limitsOf(result as Computer));
      } else {
        setLimits(null);
        await load();
      }
      onChanged?.();
    } catch (err) {
      setError(errorText(err));
      await load();
    } finally {
      setBusy(false);
    }
  };

  if (phase.kind === "loading") {
    return (
      <div className="flex items-center gap-2 rounded-xl border border-line/60 bg-surface p-4 text-xs text-muted">
        <Loader2 size={14} className="animate-spin" aria-hidden="true" />
        <span>Loading screen…</span>
      </div>
    );
  }

  if (phase.kind === "unsupported") {
    return (
      <div className="rounded-xl border border-line/60 bg-surface p-4 text-xs text-muted">
        This backend does not offer computers yet. Update it to give agents their own computer.
      </div>
    );
  }

  const docker = phase.kind === "none" ? phase.health : null;
  if (docker?.hosted) {
    return (
      <div className="space-y-3 rounded-xl border border-line/60 bg-surface p-4 text-xs text-muted">
        <p>{docker.error}</p>
        <p data-testid="hosted-browser-state">{hostedBrowserLine(docker)}</p>
        {docker.browser_local && !hideInlineBrowser && <LiveBrowser agentId={agent.id} />}
      </div>
    );
  }

  const cloud = CLOUD_PROVIDERS[cloudProvider];
  const cloudConfigured = configured[cloudProvider];
  const anyCloudConfigured = Boolean(configured.boat || configured.boxd || configured.muapi);
  const computer = currentComputer;
  const state = computer ? effectiveState(computer) : null;
  const hasCloudComputer = Boolean(computer && isCloudProvider(computer.provider));
  const hasDockerComputer = Boolean(computer && computer.provider === "docker");

  const screenMatchesComputer =
    Boolean(computer) &&
    (selectedPlace === "auto" ||
      (selectedPlace === "cloud" && hasCloudComputer) ||
      (selectedPlace === "private" && hasDockerComputer));

  const rightLabel =
    screenMatchesComputer && state
      ? computerStateLabel(state).toLowerCase()
      : selectedPlace === "auto" || selectedPlace === "local"
        ? "this computer"
        : selectedPlace === "cloud"
          ? "cloud desktop"
          : selectedPlace === "private"
            ? "private desktop"
            : selectedPlace === "browser"
              ? "browser"
              : "off";

  const alert = error && (
    <div
      role="alert"
      className="flex items-start gap-2 rounded-xl border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger"
    >
      <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1">{error}</span>
    </div>
  );

  const actions = computer ? nextActions(computer) : [];
  const canSleepOrWake =
    computer && state
      ? state === "running"
        ? actions.includes("stop")
        : actions.includes("start")
      : false;
  const sleepWakeButton =
    computer && state && canSleepOrWake ? (
      <button
        type="button"
        disabled={busy || (state === "running" && computer.busy)}
        onClick={() => void act(() => api.computerAction(computer.id, state === "running" ? "stop" : "start"))}
        className={cn(
          "inline-flex cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border px-3 py-2 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
          state === "running"
            ? "border-line bg-raised text-ink hover:bg-hover"
            : "border-accent/40 bg-accent text-accent-fg hover:brightness-110",
        )}
      >
        {busy ? (
          <Loader2 size={13} className="animate-spin" aria-hidden="true" />
        ) : state === "running" ? (
          <Moon size={13} aria-hidden="true" />
        ) : (
          <Play size={13} aria-hidden="true" />
        )}
        {state === "running" ? "Sleep" : "Start"}
      </button>
    ) : null;

  const last = computer ? lastCommandText(computer) : null;
  const draft = computer ? (limits ?? limitsOf(computer)) : null;

  const worksOnCards: {
    id: WorksOnPlace;
    label: string;
    subtitle: string;
    icon: ReactNode;
  }[] = [
    {
      id: "auto",
      label: "Auto",
      subtitle: "Choose automatically",
      icon: <Sparkles size={14} className="shrink-0" aria-hidden="true" />,
    },
    {
      id: "cloud",
      label: "Cloud desktop",
      subtitle:
        hasCloudComputer && state
          ? computerStateLabel(state)
          : anyCloudConfigured
            ? "Ready to start"
            : "Connect Boat first",
      icon: <Cloud size={14} className="shrink-0" aria-hidden="true" />,
    },
    {
      id: "private",
      label: "Private desktop",
      subtitle:
        hasDockerComputer && state
          ? computerStateLabel(state)
          : docker?.available === false
            ? "Docker not available"
            : "Sandboxed, can't see your files",
      icon: <Box size={14} className="shrink-0" aria-hidden="true" />,
    },
    {
      id: "local",
      label: "This computer",
      subtitle: "Your files and apps",
      icon: <Monitor size={14} className="shrink-0" aria-hidden="true" />,
    },
    {
      id: "browser",
      label: "Browser",
      subtitle: "Only websites",
      icon: <Globe size={14} className="shrink-0" aria-hidden="true" />,
    },
    {
      id: "off",
      label: "Off",
      subtitle: "No computer access",
      icon: <Power size={14} className="shrink-0" aria-hidden="true" />,
    },
  ];

  const handleSelectPlace = async (next: WorksOnPlace) => {
    setPlaceOverride(next);
    setConfirmRemove(false);
    setError(null);
    setSavingPlace(true);
    try {
      const existingOff = agent.tools_off ?? [];
      const nextToolsOff =
        next === "off"
          ? Array.from(new Set([...existingOff, "computers"]))
          : existingOff.filter((item) => item !== "computers");

      await api.updateAgent(agent.id, {
        works_on: next,
        tools_off: nextToolsOff,
      });

      if (next === "off" && computer && state === "running" && !computer.busy) {
        await api.computerAction(computer.id, "stop");
        await load();
      }
      onChanged?.();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSavingPlace(false);
    }
  };

  const startCloudDesktopNow = () =>
    void act(() =>
      api.createAgentComputer(agent.id, {
        provider: cloudProvider,
        ...(cloudProvider === "muapi" ? { memory_mb: muapiSize, kind: "shell" } : { kind }),
        start: true,
      }),
    );

  const startPrivateDesktopNow = () =>
    void act(() =>
      api.createAgentComputer(agent.id, {
        provider: "docker",
        network,
        kind,
        start: true,
      }),
    );

  const focusCloudKeyInput = () => {
    cloudKeyInputRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    cloudKeyInputRef.current?.focus();
  };

  const saveCloudKey = async () => {
    if (!cloudKey.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await cloud.save(cloudKey.trim());
      setConfigured((current) => ({ ...current, [cloudProvider]: true }));
      setCloudKey("");
      setKeySavedNote(cloudProvider);
      // Re-read the computer and the server's state now, so the panel moves on without a page reload.
      await load();
      onChanged?.();
      // Take the user to the next step: the Start button at the top of the panel.
      setTimeout(() => {
        cloudStartRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
        cloudStartRef.current?.focus();
      }, 50);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3.5 text-sm">
      {alert}

      {/* Top "<Agent>'s screen" viewer */}
      <section className="space-y-2">
        <div className="flex items-center justify-between gap-2 text-[13px]">
          <span className="min-w-0 truncate text-muted">{agent.name}&apos;s screen</span>
          <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-muted">
            {savingPlace && <Loader2 size={11} className="animate-spin" aria-hidden="true" />}
            {rightLabel}
          </span>
        </div>

        {screenMatchesComputer && computer ? (
          state === "stopped" || state === "missing" ? (
            <div className="flex aspect-[16/10] w-full flex-col items-center justify-center gap-2.5 rounded-xl border border-line/60 bg-surface px-6 text-center">
              <Moon size={22} className="text-muted" aria-hidden="true" />
              <span className="text-xs text-muted">
                {computer.provider === "docker" ? "Private desktop is asleep" : "Cloud desktop is asleep"}
              </span>
              {sleepWakeButton}
            </div>
          ) : computer.kind === "desktop" ? (
            computer.provider === "boat" ? (
              <BoatDesktop computer={computer} agentName={agent.name} extraActions={sleepWakeButton} />
            ) : computer.provider === "boxd" ? (
              <DesktopPicture computer={computer} agentName={agent.name} extraActions={sleepWakeButton} />
            ) : (
              <LiveDesktop computer={computer} agentName={agent.name} extraActions={sleepWakeButton} />
            )
          ) : (
            <div className="space-y-2.5">
              <div className="flex aspect-[16/10] w-full flex-col overflow-hidden rounded-xl border border-line/60 bg-inset">
                <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-surface/70 px-3 py-2 text-[11px]">
                  <span className="flex items-center gap-1.5 font-medium text-ink">
                    <Terminal size={12} className="text-muted" aria-hidden="true" />
                    Shell container
                  </span>
                  {computer.provider === "docker" && (
                    <span className="truncate font-mono text-[10px] text-muted" title={computer.image}>
                      {imageLabel(computer.image)}
                    </span>
                  )}
                </div>
                <div className="min-h-0 flex-1 overflow-auto p-3 font-mono text-xs">
                  {last ? (
                    <div className="space-y-2">
                      <div className="text-[11px] text-muted">$ {last}</div>
                      {computer.last_command?.output ? (
                        <pre className="whitespace-pre-wrap break-words text-ink">
                          {computer.last_command.output}
                        </pre>
                      ) : (
                        <p className="text-[11px] text-faint">(no command output)</p>
                      )}
                    </div>
                  ) : (
                    <div className="flex h-full flex-col items-center justify-center gap-1.5 text-center font-sans text-xs text-muted">
                      <Terminal size={18} className="text-faint" aria-hidden="true" />
                      <span>{state === "running" ? "Terminal ready" : "Shell container is asleep"}</span>
                    </div>
                  )}
                </div>
              </div>
              {sleepWakeButton && <div className="flex items-center gap-2">{sleepWakeButton}</div>}
            </div>
          )
        ) : showingLocalPreview ? (
          <LocalScreenPreview key={agent.id} agent={agent} />
        ) : selectedPlace === "browser" ? (
          <div className="flex aspect-[16/10] w-full flex-col items-center justify-center gap-2.5 rounded-xl border border-line/60 bg-surface px-6 text-center">
            <Globe size={22} className="text-muted" aria-hidden="true" />
            <span className="text-xs text-muted">Uses the built-in browser</span>
            {onOpenBrowser && (
              <button type="button" onClick={onOpenBrowser} className={PRIMARY}>
                Open Browser tab
              </button>
            )}
          </div>
        ) : selectedPlace === "off" ? (
          <div className="flex aspect-[16/10] w-full flex-col items-center justify-center gap-2.5 rounded-xl border border-line/60 bg-surface px-6 text-center">
            <Power size={22} className="text-muted" aria-hidden="true" />
            <span className="text-xs text-muted">No computer access</span>
            <button
              type="button"
              disabled={savingPlace}
              onClick={() => void handleSelectPlace("auto")}
              className={SMALL}
            >
              Turn back on (Auto)
            </button>
          </div>
        ) : selectedPlace === "cloud" ? (
          <div className="flex aspect-[16/10] w-full flex-col items-center justify-center gap-2.5 rounded-xl border border-line/60 bg-surface px-6 text-center">
            <Cloud size={22} className="text-muted" aria-hidden="true" />
            <span className="text-xs text-muted">
              {cloudConfigured
                ? `${cloud.label} is ready`
                : `Connect ${cloud.label} to run ${agent.name} in the cloud`}
            </span>
            {cloudConfigured ? (
              <button
                ref={cloudStartRef}
                type="button"
                disabled={busy || !createGate.enabled || hasDockerComputer}
                onClick={startCloudDesktopNow}
                className={PRIMARY}
              >
                {busy ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <Play size={13} aria-hidden="true" />}
                {busy ? "Starting…" : `Start ${cloud.label} desktop`}
              </button>
            ) : (
              <button type="button" onClick={focusCloudKeyInput} className={PRIMARY}>
                <KeyRound size={13} aria-hidden="true" />
                Connect {cloud.label} key
              </button>
            )}
            {cloudConfigured && !createGate.enabled && <span className="text-[11px] text-warning">{createGate.reason}</span>}
            {cloudConfigured && hasDockerComputer && (
              <span className="text-[11px] text-warning">Remove the private desktop first, then start the cloud one.</span>
            )}
          </div>
        ) : (
          <div className="flex aspect-[16/10] w-full flex-col items-center justify-center gap-2.5 rounded-xl border border-line/60 bg-surface px-6 text-center">
            <Box size={22} className="text-muted" aria-hidden="true" />
            <span className="text-xs text-muted">
              {docker?.available === false
                ? "Docker is needed to create a private desktop"
                : "Sandboxed container — can't see your other files"}
            </span>
            {docker?.available === false ? (
              <button type="button" onClick={() => void load()} className={SMALL}>
                <RefreshCw size={12} aria-hidden="true" />
                Check Docker again
              </button>
            ) : (
              <button
                type="button"
                disabled={busy || !createGate.enabled || hasCloudComputer}
                onClick={startPrivateDesktopNow}
                className={PRIMARY}
              >
                {busy ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <Play size={13} aria-hidden="true" />}
                {busy ? "Creating…" : "Create private desktop"}
              </button>
            )}
          </div>
        )}
      </section>

      {/* "Works on" 6-card selector grid */}
      <section className="rounded-xl border border-line/60 bg-surface p-3.5" data-testid="works-on">
        <div className="text-[14px] font-medium text-ink">Works on</div>
        <p className="mt-0.5 text-xs text-muted">Choose where {agent.name} works.</p>

        <div
          role="group"
          aria-label="Where agent works"
          className="mt-2.5 grid auto-rows-fr grid-cols-2 gap-2"
        >
          {worksOnCards.map((card) => {
            const selected = selectedPlace === card.id;
            return (
              <button
                key={card.id}
                type="button"
                aria-pressed={selected}
                onClick={() => void handleSelectPlace(card.id)}
                className={cn(
                  "min-w-0 cursor-pointer rounded-lg border px-2.5 py-2.5 text-left transition-colors focus-visible:outline-2 focus-visible:outline-focus",
                  selected
                    ? "border-accent/70 bg-accent/10 text-ink"
                    : "border-line/70 bg-inset/40 text-muted hover:border-accent/40 hover:bg-hover/60",
                )}
              >
                <span className="flex items-center gap-2 text-xs font-medium leading-4">
                  {selected ? (
                    <Check size={14} className="shrink-0 text-accent" aria-hidden="true" />
                  ) : (
                    <span className="text-muted">{card.icon}</span>
                  )}
                  <span className={selected ? "text-ink" : "text-ink/85"}>{card.label}</span>
                </span>
                <span className="mt-1 block text-[11px] leading-4 text-muted">
                  {card.subtitle}
                </span>
              </button>
            );
          })}
        </div>

        {/* Dynamic contextual section below Works on cards */}
        <div className="mt-3 border-t border-line/50 pt-3 text-xs leading-5 text-muted">
          {selectedPlace === "auto" && (
            <div className="space-y-2">
              <p>
                Uses the built-in browser, a private desktop on this computer, or this computer&apos;s screen, whichever the task needs.
              </p>
              {computer && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-inset/50 px-3 py-2 text-[11px]">
                  <span>
                    Active sandbox: <strong className="font-medium text-ink">{computer.provider}</strong> ·{" "}
                    {computerStateLabel(state)}
                  </span>
                  {sleepWakeButton}
                </div>
              )}
            </div>
          )}

          {selectedPlace === "local" && (
            <div className="space-y-3">
              <p>
                Runs directly with your workspace files and apps on this computer.
                {agent.workspace_path && (
                  <span className="mt-1 block truncate font-mono text-[11px] text-faint" title={agent.workspace_path}>
                    {agent.workspace_path}
                  </span>
                )}
              </p>
              {computer && (
                <div className="space-y-2 rounded-lg border border-warning/30 bg-warning/10 p-2.5 text-warning">
                  <p className="text-[11px]">
                    An attached container ({computer.provider}) is currently skipped while {agent.name} uses This computer. You can remove it here if no longer needed.
                  </p>
                  {confirmRemove ? (
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={busy}
                        className="cursor-pointer rounded-lg bg-danger px-2.5 py-1 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
                        onClick={() => void act(() => api.deleteComputer(computer.id)).then(() => setConfirmRemove(false))}
                      >
                        Remove container
                      </button>
                      <button type="button" disabled={busy} className={SMALL} onClick={() => setConfirmRemove(false)}>
                        Keep
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={busy || computer.busy}
                      className={SMALL}
                      onClick={() => setConfirmRemove(true)}
                    >
                      Remove container…
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {selectedPlace === "browser" && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>Restricts container tools and uses the built-in Browser for web tasks.</span>
              {onOpenBrowser && (
                <button type="button" onClick={onOpenBrowser} className={SMALL}>
                  Open Browser
                </button>
              )}
            </div>
          )}

          {selectedPlace === "off" && (
            <p>
              Computer access is off. Remote computer tools are disabled and any active container is asleep.
            </p>
          )}

          {selectedPlace === "cloud" && (
            hasCloudComputer && computer ? (
              <div className="space-y-3">
                <p>
                  {computer.provider === "boat"
                    ? "Cloud · Boat desktop · Internet enabled · auto-archives after 1 hour"
                    : computer.provider === "boxd"
                      ? "Cloud · boxd Linux VM · Internet enabled · hibernates when stopped"
                      : `Cloud · Muapi ${MUAPI_SIZES.find((s) => s.memory_mb === computer.memory_mb)?.label ?? "Default"} · Internet enabled · auto-stops after 15m idle`}
                </p>
                {computer.health && !computer.health.available && (
                  <p className="text-warning">Cloud provider unavailable: {computer.health.error}</p>
                )}
                {computer.problem && <p className="text-warning">{computer.problem}</p>}
                {!computer.problem && computer.last_error && state !== "running" && (
                  <p className="text-warning">{computer.last_error}</p>
                )}
                <div className="flex flex-wrap gap-1.5">
                  {actions.map((action) => (
                    <button
                      key={action}
                      type="button"
                      disabled={busy || (computer.busy && action !== "start")}
                      className={SMALL}
                      onClick={() => void act(() => api.computerAction(computer.id, action))}
                    >
                      {ACTION_LABEL[action]}
                    </button>
                  ))}
                  <button type="button" disabled={busy} className={SMALL} onClick={() => void load()}>
                    <RefreshCw size={12} aria-hidden="true" />
                    Refresh
                  </button>
                </div>
                {last && (
                  <div className="border-t border-line/50 pt-2">
                    <div className="text-[11px] font-medium text-muted">Last command</div>
                    <div className="truncate font-mono text-[11px] text-ink">{last}</div>
                    {computer.last_command?.output && (
                      <pre className="mt-1 max-h-32 overflow-auto rounded-lg border border-line bg-inset p-2 font-mono text-[11px] whitespace-pre-wrap text-ink">
                        {computer.last_command.output}
                      </pre>
                    )}
                  </div>
                )}
                <div className="border-t border-line/50 pt-2">
                  {confirmRemove ? (
                    <div className="space-y-2 rounded-lg border border-danger/30 bg-danger/10 p-2.5 text-ink">
                      <p>Permanently remove this cloud computer and its provider data?</p>
                      <div className="flex gap-2">
                        <button
                          type="button"
                          disabled={busy}
                          className="cursor-pointer rounded-lg bg-danger px-2.5 py-1 text-xs font-medium text-white"
                          onClick={() => void act(() => api.deleteComputer(computer.id)).then(() => setConfirmRemove(false))}
                        >
                          Remove permanently
                        </button>
                        <button type="button" disabled={busy} className={SMALL} onClick={() => setConfirmRemove(false)}>
                          Keep
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={busy || computer.busy}
                      className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted hover:text-danger disabled:opacity-50"
                      onClick={() => setConfirmRemove(true)}
                    >
                      <Trash2 size={12} aria-hidden="true" />
                      Remove cloud computer…
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="flex gap-1 rounded-lg border border-line bg-inset p-1">
                  {(["boat", "boxd", "muapi"] as const).map((p) => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => {
                        setCloudProvider(p);
                        if (p === "muapi") setKind("shell");
                        setCloudKey("");
                      }}
                      className={cn(
                        "flex-1 cursor-pointer rounded-md px-2 py-1 text-xs font-medium transition-colors",
                        cloudProvider === p ? "bg-raised text-ink shadow-sm" : "text-muted hover:text-ink",
                      )}
                    >
                      {CLOUD_PROVIDERS[p].label}
                    </button>
                  ))}
                </div>

                <p className="text-[11px]">{cloud.description}</p>

                <div className="space-y-2 rounded-lg border border-line bg-inset/50 p-2.5">
                  <div className="flex items-center gap-1.5 font-medium text-ink">
                    <KeyRound size={12} aria-hidden="true" />
                    <span>{cloud.label} API key</span>
                    {cloudConfigured && <span className="ml-auto text-[11px] text-success">Saved</span>}
                  </div>
                  <form
                    className="flex gap-2"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void saveCloudKey();
                    }}
                  >
                    <input
                      ref={cloudKeyInputRef}
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      aria-label={`${cloud.label} API key`}
                      placeholder={cloudConfigured ? "Enter new key to replace" : `${cloud.label} API key`}
                      value={cloudKey}
                      onChange={(event) => setCloudKey(event.target.value)}
                      className={`${FIELD} min-w-0 flex-1`}
                    />
                    <button type="submit" disabled={busy || !cloudKey.trim()} className={SMALL}>
                      Save key
                    </button>
                  </form>
                  {keySavedNote === cloudProvider && cloudConfigured && (
                    <p role="status" className="text-[11px] text-success">
                      Key saved. Next: {cloudProvider === "muapi" ? "pick a size, then " : ""}press Start {cloud.label} computer below.
                    </p>
                  )}
                  {cloudConfigured && (
                    <button
                      type="button"
                      disabled={busy}
                      className="cursor-pointer text-[11px] text-muted underline hover:text-ink"
                      onClick={() =>
                        void act(async () => {
                          await cloud.remove();
                          setConfigured((current) => ({ ...current, [cloudProvider]: false }));
                        })
                      }
                    >
                      Remove saved key
                    </button>
                  )}
                </div>

                {cloudProvider === "muapi" ? (
                  <div className="grid grid-cols-3 gap-1.5">
                    {MUAPI_SIZES.map((size) => (
                      <button
                        key={size.memory_mb}
                        type="button"
                        onClick={() => setMuapiSize(size.memory_mb)}
                        className={cn(
                          "cursor-pointer rounded-lg border px-2 py-1.5 text-left",
                          muapiSize === size.memory_mb ? "border-accent bg-accent/10 text-ink" : "border-line bg-raised text-muted",
                        )}
                      >
                        <div className="font-medium text-ink">{size.label}</div>
                        <div className="text-[10px]">{size.detail}</div>
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="flex gap-2">
                    {(["desktop", "shell"] as const).map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        onClick={() => setKind(mode)}
                        className={cn(
                          "flex-1 cursor-pointer rounded-lg border px-2.5 py-1.5 text-xs font-medium",
                          kind === mode ? "border-accent bg-accent/10 text-ink" : "border-line bg-raised text-muted",
                        )}
                      >
                        {mode === "desktop" ? "Desktop screen" : "Shell only"}
                      </button>
                    ))}
                  </div>
                )}

                {!createGate.enabled && <p className="text-warning">{createGate.reason}</p>}
                {hasDockerComputer && (
                  <p className="text-[11px] text-warning">
                    Remove the existing Docker container under Private desktop first to switch to Cloud desktop.
                  </p>
                )}

                <button
                  type="button"
                  disabled={busy || !createGate.enabled || !cloudConfigured || hasDockerComputer}
                  className={`${PRIMARY} w-full`}
                  onClick={startCloudDesktopNow}
                >
                  {busy ? "Setting up…" : `Start ${cloud.label} computer`}
                </button>
              </div>
            )
          )}

          {selectedPlace === "private" && (
            hasDockerComputer && computer && draft ? (
              <div className="space-y-3">
                <p>
                  {NETWORK_MODES.find((m) => m.value === computer.network)?.label ?? computer.network} · {limitsText(computer)}
                  {computer.idle_minutes > 0 ? ` · sleeps after ${computer.idle_minutes}m idle` : ""}
                </p>
                {computer.workspace_path && (
                  <p className="truncate font-mono text-[10px] text-faint" title={computer.workspace_path}>
                    {computer.workspace_path} → {computer.guest_workspace}
                  </p>
                )}
                {computer.health && !computer.health.available && (
                  <p className="text-warning">Docker is not available: {computer.health.error}</p>
                )}
                {computer.problem && <p className="text-warning">{computer.problem}</p>}
                {!computer.problem && computer.last_error && state !== "running" && (
                  <p className="text-warning">{computer.last_error}</p>
                )}
                {computer.needs_recreate && (
                  <p className="text-warning">Settings changed; recreate for them to apply.</p>
                )}
                <div className="flex flex-wrap gap-1.5">
                  {actions.map((action) => (
                    <button
                      key={action}
                      type="button"
                      disabled={busy || (computer.busy && action !== "start")}
                      className={SMALL}
                      onClick={() => void act(() => api.computerAction(computer.id, action))}
                    >
                      {ACTION_LABEL[action]}
                    </button>
                  ))}
                  <button type="button" disabled={busy} className={SMALL} onClick={() => void load()}>
                    <RefreshCw size={12} aria-hidden="true" />
                    Refresh
                  </button>
                </div>

                {last && (
                  <div className="border-t border-line/50 pt-2">
                    <div className="text-[11px] font-medium text-muted">Last command</div>
                    <div className="truncate font-mono text-[11px] text-ink">{last}</div>
                    {computer.last_command?.output && (
                      <pre className="mt-1 max-h-32 overflow-auto rounded-lg border border-line bg-inset p-2 font-mono text-[11px] whitespace-pre-wrap text-ink">
                        {computer.last_command.output}
                      </pre>
                    )}
                  </div>
                )}

                <div className="border-t border-line/50 pt-2">
                  <button
                    type="button"
                    aria-expanded={advanced}
                    onClick={() => setAdvanced((prev) => !prev)}
                    className="flex cursor-pointer items-center gap-1.5 text-xs font-medium text-muted hover:text-ink"
                  >
                    <SlidersHorizontal size={12} aria-hidden="true" />
                    <span>Settings & limits</span>
                    {advanced ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
                  </button>
                  {advanced && (
                    <form
                      className="mt-2.5 grid grid-cols-2 gap-2"
                      onSubmit={(event) => {
                        event.preventDefault();
                        void act(() =>
                          api.updateComputer(computer.id, {
                            cpus: Number(draft.cpus),
                            memory_mb: Math.round(Number(draft.memory_mb)),
                            pids_limit: Math.round(Number(draft.pids_limit)),
                            idle_minutes: Math.round(Number(draft.idle_minutes)),
                            ...(draft.image.trim() && draft.image.trim() !== computer.image
                              ? { image: draft.image.trim() }
                              : {}),
                          }),
                        );
                      }}
                    >
                      <label className="text-[11px]">
                        CPUs
                        <input
                          type="number"
                          step="0.1"
                          min="0.1"
                          max="64"
                          value={draft.cpus}
                          onChange={(e) => setLimits({ ...draft, cpus: e.target.value })}
                          className={`${FIELD} mt-1`}
                        />
                      </label>
                      <label className="text-[11px]">
                        Memory (MB)
                        <input
                          type="number"
                          min="128"
                          max="262144"
                          value={draft.memory_mb}
                          onChange={(e) => setLimits({ ...draft, memory_mb: e.target.value })}
                          className={`${FIELD} mt-1`}
                        />
                      </label>
                      <label className="text-[11px]">
                        Processes
                        <input
                          type="number"
                          min="32"
                          max="65536"
                          value={draft.pids_limit}
                          onChange={(e) => setLimits({ ...draft, pids_limit: e.target.value })}
                          className={`${FIELD} mt-1`}
                        />
                      </label>
                      <label className="text-[11px]">
                        Idle sleep (min)
                        <input
                          type="number"
                          min="0"
                          max="10080"
                          value={draft.idle_minutes}
                          onChange={(e) => setLimits({ ...draft, idle_minutes: e.target.value })}
                          className={`${FIELD} mt-1`}
                        />
                      </label>
                      <label className="col-span-2 text-[11px]">
                        Image
                        <input
                          value={draft.image}
                          onChange={(e) => setLimits({ ...draft, image: e.target.value })}
                          className={`${FIELD} mt-1 font-mono`}
                        />
                      </label>
                      <div className="col-span-2 flex flex-wrap items-center gap-2 pt-1">
                        <button type="submit" disabled={busy} className={SMALL}>
                          Save limits
                        </button>
                        <Select
                          aria-label="Network"
                          value={computer.network}
                          disabled={busy}
                          onChange={(e) =>
                            void act(() =>
                              api.updateComputer(computer.id, { network: e.target.value as ComputerNetwork }),
                            )
                          }
                          className="cursor-pointer rounded-lg border border-line bg-inset px-2 py-1 text-xs text-ink"
                        >
                          {NETWORK_MODES.map((mode) => (
                            <option key={mode.value} value={mode.value}>
                              {mode.label}
                            </option>
                          ))}
                        </Select>
                        <label className="flex cursor-pointer items-center gap-1.5 text-xs">
                          <input
                            type="checkbox"
                            checked={computer.auto_start}
                            disabled={busy}
                            onChange={() =>
                              void act(() =>
                                api.updateComputer(computer.id, { auto_start: !computer.auto_start }),
                              )
                            }
                          />
                          Auto-start
                        </label>
                        {computer.kind === "desktop" && (
                          <label className="flex cursor-pointer items-center gap-1.5 text-xs">
                            <input
                              type="checkbox"
                              checked={computer.browser_enabled}
                              disabled={busy || computer.busy}
                              onChange={() =>
                                void act(() =>
                                  api.updateComputer(computer.id, {
                                    browser_enabled: !computer.browser_enabled,
                                  }),
                                )
                              }
                            />
                            Browser tools
                          </label>
                        )}
                      </div>
                    </form>
                  )}
                </div>

                <div className="border-t border-line/50 pt-2">
                  {confirmRemove ? (
                    <div className="space-y-2 rounded-lg border border-danger/30 bg-danger/10 p-2.5 text-ink">
                      <p>Remove this private desktop container? Workspace files stay on this computer.</p>
                      <div className="flex gap-2">
                        <button
                          type="button"
                          disabled={busy}
                          className="cursor-pointer rounded-lg bg-danger px-2.5 py-1 text-xs font-medium text-white"
                          onClick={() => void act(() => api.deleteComputer(computer.id)).then(() => setConfirmRemove(false))}
                        >
                          Remove permanently
                        </button>
                        <button type="button" disabled={busy} className={SMALL} onClick={() => setConfirmRemove(false)}>
                          Keep
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={busy || computer.busy}
                      className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted hover:text-danger disabled:opacity-50"
                      onClick={() => setConfirmRemove(true)}
                    >
                      <Trash2 size={12} aria-hidden="true" />
                      Remove container…
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                {docker && !docker.available && (
                  <p className="rounded-lg border border-warning/30 bg-warning/10 px-2.5 py-2 text-warning">
                    Docker is not available: {docker.error}
                  </p>
                )}
                <p>Runs inside an isolated Docker container so it cannot see other folders on your computer.</p>

                <div className="flex gap-2">
                  {(["desktop", "shell"] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => setKind(mode)}
                      className={cn(
                        "flex-1 cursor-pointer rounded-lg border px-2.5 py-1.5 text-xs font-medium",
                        kind === mode ? "border-accent bg-accent/10 text-ink" : "border-line bg-raised text-muted",
                      )}
                    >
                      {mode === "desktop" ? "Desktop screen" : "Shell only"}
                    </button>
                  ))}
                </div>

                <div>
                  <button
                    type="button"
                    aria-expanded={advanced}
                    onClick={() => setAdvanced((prev) => !prev)}
                    className="flex cursor-pointer items-center gap-1.5 text-xs font-medium text-muted hover:text-ink"
                  >
                    <SlidersHorizontal size={12} aria-hidden="true" />
                    <span>Network isolation</span>
                    {advanced ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
                  </button>
                  {advanced && (
                    <div className="mt-2 space-y-1.5">
                      {NETWORK_MODES.map((mode) => (
                        <label
                          key={mode.value}
                          className={cn(
                            "flex cursor-pointer items-start gap-2 rounded-lg border px-2.5 py-2",
                            network === mode.value ? "border-accent bg-accent/10 text-ink" : "border-line bg-raised",
                          )}
                        >
                          <input
                            type="radio"
                            name="network"
                            className="mt-0.5"
                            checked={network === mode.value}
                            onChange={() => setNetwork(mode.value)}
                          />
                          <span>
                            <span className="font-medium text-ink">{mode.label}</span>
                            <span className="block text-[11px] text-muted">{mode.description}</span>
                          </span>
                        </label>
                      ))}
                    </div>
                  )}
                </div>

                {!createGate.enabled && (
                  <p id={capabilityHelpId} className="text-warning">
                    {createGate.reason}
                  </p>
                )}
                {hasCloudComputer && (
                  <p className="text-[11px] text-warning">
                    Remove the existing cloud computer under Cloud desktop first to create a Private desktop.
                  </p>
                )}

                <button
                  type="button"
                  disabled={busy || !createGate.enabled || hasCloudComputer || docker?.available === false}
                  aria-describedby={!createGate.enabled ? capabilityHelpId : undefined}
                  className={`${PRIMARY} w-full`}
                  onClick={startPrivateDesktopNow}
                >
                  {busy ? "Creating container…" : "Create private desktop"}
                </button>
              </div>
            )
          )}
        </div>
      </section>
    </div>
  );
}

// Words for agent computers. Pure: no React, no network.
import type { Computer, ComputerNetwork, ComputerSummary } from "./api";

export const COMPUTER_TOOL_PREFIX = "mcp__computer__";
export const HOST_MOTION_TOOL_PREFIX = "mcp__motion__";

export const NETWORK_MODES: { value: ComputerNetwork; label: string; description: string }[] = [
  { value: "none", label: "No network", description: "The computer cannot reach the internet or anything else." },
  { value: "default", label: "Internet", description: "Docker's default network: it can reach the internet; nothing can reach it." },
];

export function computerCreationGate(supported: boolean | undefined, engineLabel: string): { enabled: boolean; reason: string | null } {
  if (supported === true) return { enabled: true, reason: null };
  if (supported === false) {
    return {
      enabled: false,
      reason: `${engineLabel} can't run its tools in an agent computer. Choose an engine that supports computers to create one.`,
    };
  }
  return {
    enabled: false,
    reason: `Computer support for ${engineLabel} could not be confirmed. Refresh engine details before creating one.`,
  };
}

// The hosted branch of the Computer panel: the server's own words, then whether agents here can browse.
export function hostedBrowserLine(health: { hosted?: boolean; browser_local?: boolean } | null | undefined): string | null {
  if (!health?.hosted) return null;
  return health.browser_local
    ? "Browser: on. Agents browse with a headless browser inside this server; pages on the server's own network are refused."
    : "Browser: off. Agents here cannot browse until the server turns it on.";
}

const STATE_LABEL: Record<string, string> = {
  missing: "Not made yet",
  creating: "Starting…",
  running: "Running",
  stopped: "Stopped",
  error: "Problem",
  deleting: "Removing…",
  foreign: "Name taken",
  unsafe: "Unsafe",
  unavailable: "Unreachable",
};

export function computerStateLabel(state: string | null | undefined): string {
  if (!state) return "Unknown";
  return STATE_LABEL[state] ?? state;
}

// What to show: what Docker says now when known, else what the app last saw.
export function effectiveState(computer: Pick<Computer, "state" | "live_state">): string {
  return computer.live_state ?? computer.state;
}

export function computerChip(summary: ComputerSummary | null | undefined, liveState?: string | null): string | null {
  if (!summary) return null;
  return `${summary.kind === "desktop" ? "Desktop" : "Computer"} · ${computerStateLabel(liveState ?? summary.state).toLowerCase()}`;
}

// Short image name for a narrow space: "python:3.12-slim-bookworm" from a pinned reference.
export function imageLabel(image: string): string {
  const withoutDigest = image.split("@")[0];
  const parts = withoutDigest.split("/");
  return parts[parts.length - 1] || image;
}

export function limitsText(computer: Pick<Computer, "cpus" | "memory_mb" | "pids_limit">): string {
  const memory = computer.memory_mb >= 1024 && computer.memory_mb % 1024 === 0 ? `${computer.memory_mb / 1024} GB` : `${computer.memory_mb} MB`;
  return `${computer.cpus} CPU · ${memory} · ${computer.pids_limit} processes`;
}

export function isComputerTool(tool: string | null | undefined): boolean {
  return typeof tool === "string" && tool.startsWith(COMPUTER_TOOL_PREFIX);
}

const TOOL_LABEL: Record<string, string> = {
  exec: "run a command",
  read_file: "read a file",
  write_file: "write a file",
  list_files: "list a folder",
};

// The motion graphics tools (backend/app/computers/host_motion_server.py) arrive under the motion server prefix (mcp__motion__)
// but run on THIS machine, not in an isolated container.
export const HOST_MOTION_RENDERER_VERSION = "0.9.104"; // keep equal to PINNED_VERSION in backend/app/computers/host_motion.py

const HOST_MOTION_TOOLS: Record<string, string> = {
  motion_install: `install the video renderer (HyperFrames ${HOST_MOTION_RENDERER_VERSION}) on this computer, once. It downloads from npm into your user folder and needs Node, Chrome and ffmpeg already installed`,
  motion_render: "render a video on this computer using its Chrome and ffmpeg, from a project folder in the workspace to a file in the workspace",
};

export function isHostMotionTool(tool: string | null | undefined): boolean {
  return typeof tool === "string" && tool.startsWith(HOST_MOTION_TOOL_PREFIX) && tool.slice(HOST_MOTION_TOOL_PREFIX.length) in HOST_MOTION_TOOLS;
}

// "Your agent wants to ..." sentence for an approval card; empty for any other tool.
export function hostMotionRequest(tool: string): string {
  if (!isHostMotionTool(tool)) return "";
  return `Your agent wants to ${HOST_MOTION_TOOLS[tool.slice(HOST_MOTION_TOOL_PREFIX.length)]}. This runs on this computer, not in an isolated machine.`;
}

// "run a command in its computer" for mcp__computer__exec; the name itself otherwise.
export function toolLabel(tool: string): string {
  if (isHostMotionTool(tool)) return tool.endsWith("motion_install") ? "install the video renderer on this computer" : "render a video on this computer";
  if (!isComputerTool(tool)) return tool;
  const name = tool.slice(COMPUTER_TOOL_PREFIX.length);
  return `${TOOL_LABEL[name] ?? name} in its computer`;
}

// What the person can do next, in check order.
export type ComputerAction = "prepare-image" | "start" | "stop" | "recreate";

export function nextActions(computer: Computer): ComputerAction[] {
  const state = effectiveState(computer);
  if (computer.health && !computer.health.available) return [];
  const actions: ComputerAction[] = [];
  if (state === "missing" || state === "error") actions.push("prepare-image", "start");
  else if (state === "stopped") actions.push("start");
  else if (state === "running") actions.push("stop");
  // A machine that exists (or is unusable) can be made again from the settings.
  if (["running", "stopped", "unsafe", "error"].includes(state)) actions.push("recreate");
  return actions;
}

export const ACTION_LABEL: Record<ComputerAction, string> = {
  "prepare-image": "Download image",
  start: "Start",
  stop: "Stop",
  recreate: "Recreate",
};

export function lastCommandText(computer: Pick<Computer, "last_command">): string | null {
  const last = computer.last_command;
  if (!last || !last.subject) return null;
  const outcome = last.timed_out ? "timed out" : last.exit_code === null ? "no exit code" : `exit ${last.exit_code}`;
  const verb = last.tool === "exec" || last.tool === null ? "" : `${last.tool} `;
  return `${verb}${last.subject} (${outcome})`;
}

// An older backend has no computer routes: it answers 404 for all of them.
export function computersUnsupported(status: number, code: string | null): boolean {
  return status === 404 && code !== "no_computer";
}

export type ComputeEnvironmentOption = "docker-desktop" | "docker-shell" | "boat" | "boxd" | "muapi";

export function activeEnvironmentOption(computer: Pick<Computer, "provider" | "kind">): ComputeEnvironmentOption {
  if (computer.provider === "boat") return "boat";
  if (computer.provider === "boxd") return "boxd";
  if (computer.provider === "muapi") return "muapi";
  return computer.kind === "desktop" ? "docker-desktop" : "docker-shell";
}

const ENVIRONMENT_LABELS: Record<ComputeEnvironmentOption, { label: string; badge: string; description: string }> = {
  "docker-desktop": {
    label: "Local desktop",
    badge: "Docker",
    description: "Isolated Linux desktop with screen and browser.",
  },
  "docker-shell": {
    label: "Local shell",
    badge: "Docker",
    description: "Isolated Linux terminal and workspace.",
  },
  boat: {
    label: "Boat cloud",
    badge: "Cloud",
    description: "Managed cloud desktop sandbox.",
  },
  boxd: {
    label: "Boxd cloud",
    badge: "Cloud",
    description: "Managed cloud sandbox.",
  },
  muapi: {
    label: "Muapi cloud",
    badge: "Cloud",
    description: "Cloud execution container.",
  },
};

export function environmentDetails(option: ComputeEnvironmentOption) {
  return ENVIRONMENT_LABELS[option];
}

export function isDesktopComputer(computer: Pick<Computer, "provider" | "kind"> | null | undefined): boolean {
  if (!computer) return false;
  return computer.kind === "desktop" || computer.provider === "boat";
}

export function isCloudProvider(provider: string | null | undefined): provider is "boat" | "boxd" | "muapi" {
  return provider === "boat" || provider === "boxd" || provider === "muapi";
}

export type WorksOnPlace = "auto" | "cloud" | "private" | "local" | "browser" | "off";

export function initialWorksOnPlace(
  computer: Pick<Computer, "provider" | "state" | "live_state"> | null | undefined,
  toolsOff: readonly string[] | null | undefined,
  savedWorksOn?: WorksOnPlace | null,
): WorksOnPlace {
  if (savedWorksOn && ["auto", "cloud", "private", "local", "browser", "off"].includes(savedWorksOn)) {
    return savedWorksOn;
  }
  if (computer) {
    return isCloudProvider(computer.provider) ? "cloud" : "private";
  }
  if (toolsOff?.includes("computers")) {
    return "off";
  }
  return "auto";
}

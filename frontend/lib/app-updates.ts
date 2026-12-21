export type UpdateState = {
  status: "idle" | "checking" | "available" | "downloading" | "downloaded" | "installing" | "error";
  current: string;
  version?: string;
  percent?: number;
  message?: string;
  canDownload?: boolean;
  verified?: boolean;
  notesUrl?: string;
};

export function clampDownloadPercent(percent: number | undefined): number {
  if (typeof percent !== "number" || !Number.isFinite(percent)) return 0;
  return Math.min(100, Math.max(0, Math.round(percent)));
}

export function progressFillWidth(percent: number | undefined): string {
  const clamped = clampDownloadPercent(percent);
  if (clamped <= 0) return "0%";
  // Keep low percentages (e.g. 1-3%) clearly visible on the progress track.
  return `${Math.max(3, clamped)}%`;
}

export function getDownloadStageCopy(percent: number | undefined, version?: string): {
  heading: string;
  detail: string;
} {
  const clamped = clampDownloadPercent(percent);
  const heading = version ? `Downloading version ${version}` : "Downloading update";
  if (clamped >= 99) {
    return {
      heading,
      detail: "Finalizing and verifying the installer… Nothing installs without your confirmation.",
    };
  }
  if (clamped === 0) {
    return {
      heading,
      detail: "Connecting to GitHub releases… Installation still requires your confirmation.",
    };
  }
  return {
    heading,
    detail: "Downloading installer from GitHub releases. Nothing installs without your confirmation.",
  };
}

export function formatUpdateSummary(state: UpdateState): string {
  switch (state.status) {
    case "checking":
      return "Checking GitHub releases for updates…";
    case "available":
      return state.version ? `Version ${state.version} is available.` : "A newer version is available.";
    case "downloading": {
      const percent = clampDownloadPercent(state.percent);
      return state.version
        ? `Downloading version ${state.version}… ${percent}%`
        : `Downloading update… ${percent}%`;
    }
    case "downloaded":
      return `Version ${state.version ?? ""} is ready${state.verified ? " and verified" : ""}. Restart to finish updating.`.replace(/\s+/g, " ").trim();
    case "installing":
      return state.message ?? "Restarting to finish the update…";
    case "error":
      return state.message ?? "The update failed.";
    default:
      return state.message ?? "Suparagent checks for new versions in the background.";
  }
}

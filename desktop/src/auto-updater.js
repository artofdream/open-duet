// In-app updates. Release builds are signed and notarized, so the app can replace
// itself: it asks electron-updater (GitHub releases) for a newer version,
// downloads it on request, and restarts into it. The electron-updater object is
// passed in so this state machine is testable without Electron or the network.
// It has the same surface as the assisted updater in ./updater.js.

const { describeError } = require("./updater");

const RELEASES_PAGE = "https://github.com/Anil-matcha/suparagent/releases/tag/";

// How long a restart may take before the person is asked what to do. Staging a large download on macOS is slow.
const SLOW_RESTART_MS = 2 * 60 * 1000;

// `beforeInstall` closes the windows and stops the server, so after it nothing inside the app can speak to the person:
// `onInstallFailed` and `onSlowRestart` are how the caller tells them and brings the app back.
function createAutoUpdater({
  autoUpdater, currentVersion, beforeInstall = async () => {}, onState = () => {},
  onInstallFailed = () => {}, onSlowRestart = () => {}, setTimer = setTimeout, clearTimer = clearTimeout,
}) {
  let slowTimer = null;
  let state = { status: "idle", current: currentVersion };
  let busy = false;
  let manualCheck = false;

  const set = (patch) => {
    state = { ...state, ...patch };
    onState(state);
  };

  // Releases are published as GitHub pre-releases, and the user decides when to download.
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowPrerelease = true;
  autoUpdater.allowDowngrade = false;

  autoUpdater.on("update-available", (info) => {
    const version = String(info?.version ?? "");
    set({
      status: "available",
      version,
      notesUrl: version ? `${RELEASES_PAGE}v${version}` : undefined,
      canDownload: true,
      message: undefined,
      percent: undefined,
      checkedAt: Date.now(),
    });
  });
  autoUpdater.on("update-not-available", () => {
    set({ status: "idle", version: undefined, notesUrl: undefined, canDownload: undefined, message: manualCheck ? "You have the latest version." : undefined, checkedAt: Date.now() });
  });
  autoUpdater.on("download-progress", (progress) => {
    const percent = Math.min(99, Math.max(0, Math.floor(Number(progress?.percent) || 0)));
    if (percent !== state.percent) set({ status: "downloading", percent });
  });
  autoUpdater.on("update-downloaded", () => {
    set({ status: "downloaded", percent: 100, verified: true, message: undefined });
  });

  // Once per attempt: the same failure can arrive both as a thrown error and as an event.
  function installFailed(error) {
    if (state.status !== "installing") return;
    clearTimer(slowTimer);
    busy = false;
    const message = describeError(error);
    set({ status: "error", message });
    onInstallFailed(message);
  }
  // quitAndInstall returns nothing and, on macOS, reports a failure only through this event. Check and download
  // failures also arrive here, and their own promises already handle them.
  autoUpdater.on("error", installFailed);

  async function check({ manual = false } = {}) {
    if (busy || ["downloading", "downloaded", "installing"].includes(state.status)) return state;
    busy = true;
    manualCheck = manual;
    if (manual) set({ status: "checking", message: undefined });
    try {
      await autoUpdater.checkForUpdates();
    } catch (error) {
      // Background checks stay quiet (offline is normal); a click gets the reason.
      if (manual) set({ status: "error", message: describeError(error) });
      else if (state.status === "checking") set({ status: "idle" });
    } finally {
      busy = false;
    }
    return state;
  }

  async function download() {
    if (busy || !(state.status === "available" || (state.status === "error" && state.canDownload))) return state;
    busy = true;
    try {
      set({ status: "downloading", percent: 0, message: undefined });
      await autoUpdater.downloadUpdate();
    } catch (error) {
      set({ status: "error", percent: undefined, canDownload: true, message: describeError(error) });
    } finally {
      busy = false;
    }
    return state;
  }

  async function install() {
    if (busy || state.status !== "downloaded") return state;
    busy = true;
    try {
      set({ status: "installing", message: "Restarting to finish the update…" });
      await beforeInstall();
      autoUpdater.quitAndInstall(false, true);
      if (state.status === "installing") slowTimer = setTimer(() => onSlowRestart(), SLOW_RESTART_MS);
    } catch (error) {
      installFailed(error);
    }
    return state;
  }

  function reset() {
    if (state.status === "error" || state.status === "installing") set({ status: "idle", message: undefined, percent: undefined });
    return state;
  }

  return { check, download, install, reset, getState: () => state };
}

module.exports = { createAutoUpdater, SLOW_RESTART_MS };

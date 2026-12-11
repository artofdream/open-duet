const { sameOrigin } = require("./origin");

const PANES = {
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  screen_recording: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
};

function registerDesktopPermissions({ ipcMain, systemPreferences, openExternal, getWindow, getOrigin, requestScreenAccess, platform = process.platform }) {
  ipcMain.handle("suparagent:desktop-permissions", async (event, action = "status") => {
    const window = getWindow();
    const origin = getOrigin();
    if (!window || !origin || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || !sameOrigin(event.senderFrame?.url, origin)) throw new Error("Open permissions from the app window.");
    const page = new URL(event.senderFrame.url).pathname.replace(/\/$/, "");
    if (!["/onboarding", "/settings/account"].includes(page) || !["status", ...Object.keys(PANES)].includes(action)) throw new Error("Permission action is unavailable here.");
    if (platform !== "darwin") return { supported: false, accessibility: false, screen_recording: false };
    // macOS lists an app under Screen Recording only after it has tried to capture the screen once, so
    // opening the pane alone shows a list without Suparagent. Try one tiny capture first. Status reads never do.
    if (action === "screen_recording" && requestScreenAccess && systemPreferences.getMediaAccessStatus("screen") !== "granted") {
      try { await Promise.race([requestScreenAccess(), new Promise(resolve => setTimeout(resolve, 3000))]); } catch { /* the pane still opens */ }
    }
    if (action !== "status") await openExternal(PANES[action]);
    return { supported: true, accessibility: systemPreferences.isTrustedAccessibilityClient(false), screen_recording: systemPreferences.getMediaAccessStatus("screen") === "granted" };
  });
}

module.exports = { registerDesktopPermissions };

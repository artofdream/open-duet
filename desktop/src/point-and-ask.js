// Point and ask, desktop side. The page asks for one picture of the screen when the person presses the Point button or
// the shortcut; this takes it in the main process, with the app's own window out of the way, and hands back one JPEG.
// Nothing is kept, nothing runs in the background, and the shortcut exists only while the person has the setting on.
const { sameOrigin } = require("./origin");

// Shift is included so it is never an AltGr character on keyboard layouts that have one.
const SHORTCUT = "CommandOrControl+Alt+Shift+P";
const MAX_WIDTH = 1600;
const HIDE_MS = 300;

function trusted({ event, getWindow, getOrigin }) {
  const window = getWindow();
  const origin = getOrigin();
  const url = event?.senderFrame?.url;
  return !!window && !window.isDestroyed?.() && !!origin && event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame && typeof url === "string" && sameOrigin(url, origin);
}

function registerPointAndAsk({ ipcMain, desktopCapturer, systemPreferences, screen, globalShortcut, getWindow, getOrigin, platform = process.platform, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  const supported = platform === "darwin" || platform === "win32";
  let registered = false;

  const refuse = () => {
    throw new Error("Point and ask is only available in the Suparagent window.");
  };

  ipcMain.handle("suparagent:point-capture", async (event) => {
    if (!trusted({ event, getWindow, getOrigin })) refuse();
    if (!supported) return { ok: false, reason: "unsupported" };
    // Windows asks for nothing; macOS needs Screen Recording.
    if (platform === "darwin" && systemPreferences.getMediaAccessStatus("screen") !== "granted") {
      // macOS lists an app under Screen Recording only after it has tried once.
      try { await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 1, height: 1 } }); } catch { /* the message below says what to do */ }
      return { ok: false, reason: "permission" };
    }
    const window = getWindow();
    const hidden = window.isVisible() && !window.isMinimized();
    // The picture should show what they want to point at, not this window.
    if (hidden) {
      window.hide();
      await wait(HIDE_MS);
    }
    try {
      const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      const scale = display.scaleFactor || 1;
      const full = { width: Math.round(display.size.width * scale), height: Math.round(display.size.height * scale) };
      const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: full });
      const source = sources.find((item) => String(item.display_id) === String(display.id)) ?? sources[0];
      if (!source || source.thumbnail.isEmpty()) return { ok: false, reason: "empty" };
      let image = source.thumbnail;
      const size = image.getSize();
      if (size.width > MAX_WIDTH) image = image.resize({ width: MAX_WIDTH, quality: "best" });
      const out = image.getSize();
      return { ok: true, width: out.width, height: out.height, jpeg: image.toJPEG(85).toString("base64") };
    } finally {
      if (hidden && !window.isDestroyed()) {
        window.show();
        window.focus();
      }
    }
  });

  // The page turns the shortcut on and off as the setting changes, so it cannot outlive the setting.
  ipcMain.handle("suparagent:point-shortcut", (event, on) => {
    if (!trusted({ event, getWindow, getOrigin })) refuse();
    if (!supported) return { ok: false };
    if (on === true && !registered) {
      registered = globalShortcut.register(SHORTCUT, () => {
        const window = getWindow();
        if (window && !window.isDestroyed()) window.webContents.send("suparagent:point-requested");
      });
      return { ok: registered, shortcut: SHORTCUT };
    }
    if (on !== true && registered) {
      globalShortcut.unregister(SHORTCUT);
      registered = false;
    }
    return { ok: true, shortcut: SHORTCUT };
  });

  return {
    dispose() {
      if (registered) globalShortcut.unregister(SHORTCUT);
      registered = false;
    },
  };
}

module.exports = { registerPointAndAsk, SHORTCUT };

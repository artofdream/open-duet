// Always-On Home controller for Electron: keeps a dedicated computer awake on AC power
// and manages Open at Login without disturbing user-configured login items on disable.
const fs = require("node:fs");
const path = require("node:path");
const { sameOrigin } = require("./origin");

const ALWAYS_ON_FILE = "always-on.json";
const BLOCKER_TYPE = "prevent-app-suspension";

function parseAlwaysOn(raw) {
  if (!raw || typeof raw !== "object" || raw.v !== 1) {
    return { v: 1, enabled: false, addedLogin: false };
  }
  return {
    v: 1,
    enabled: raw.enabled === true,
    addedLogin: raw.enabled === true && raw.addedLogin === true,
  };
}

function createAlwaysOn({ file, app, powerSaveBlocker, powerMonitor, platform = process.platform }) {
  let saved = read();
  let blockerId = null;

  function read() {
    try {
      return parseAlwaysOn(JSON.parse(fs.readFileSync(file, "utf8")));
    } catch {
      return parseAlwaysOn(null);
    }
  }

  function write(next) {
    saved = next;
    const tmp = `${file}.${process.pid}.tmp`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  function loginAvailable() {
    return (
      typeof app?.getLoginItemSettings === "function" &&
      typeof app?.setLoginItemSettings === "function" &&
      (platform === "darwin" || platform === "win32")
    );
  }

  function isOpenAtLogin() {
    if (!loginAvailable()) return false;
    try {
      return app.getLoginItemSettings()?.openAtLogin === true;
    } catch {
      return false;
    }
  }

  function onBattery() {
    try {
      return powerMonitor?.isOnBatteryPower?.() === true;
    } catch {
      return false;
    }
  }

  function syncPower() {
    const hold = saved.enabled && !onBattery();
    if (hold && blockerId === null && typeof powerSaveBlocker?.start === "function") {
      blockerId = powerSaveBlocker.start(BLOCKER_TYPE);
    } else if (!hold && blockerId !== null) {
      if (powerSaveBlocker?.isStarted?.(blockerId)) {
        powerSaveBlocker.stop(blockerId);
      }
      blockerId = null;
    }
  }

  function state() {
    return {
      enabled: saved.enabled,
      platform,
      loginAvailable: loginAvailable(),
      openAtLogin: isOpenAtLogin(),
      awake: !saved.enabled ? "off" : onBattery() ? "battery" : blockerId !== null ? "holding" : "ready",
    };
  }

  function setEnabled(want) {
    const nextEnabled = want === true;
    if (nextEnabled === saved.enabled) {
      syncPower();
      return state();
    }
    let addedLogin = saved.addedLogin;
    if (nextEnabled) {
      if (loginAvailable() && !isOpenAtLogin()) {
        try {
          app.setLoginItemSettings({ openAtLogin: true });
          addedLogin = true;
        } catch {
          addedLogin = false;
        }
      } else {
        addedLogin = false;
      }
      write({ v: 1, enabled: true, addedLogin });
    } else {
      if (loginAvailable() && saved.addedLogin) {
        try {
          app.setLoginItemSettings({ openAtLogin: false });
        } catch {
          // leave OS setting untouched if clearing fails
        }
      }
      write({ v: 1, enabled: false, addedLogin: false });
    }
    syncPower();
    return state();
  }

  function close() {
    if (blockerId !== null && powerSaveBlocker?.isStarted?.(blockerId)) {
      powerSaveBlocker.stop(blockerId);
    }
    blockerId = null;
  }

  if (saved.enabled) syncPower();
  powerMonitor?.on?.("on-ac", syncPower);
  powerMonitor?.on?.("on-battery", syncPower);

  return { state, setEnabled, syncPower, close };
}

function registerAlwaysOnIpc({ ipcMain, service, getWindow, getOrigin }) {
  ipcMain.handle("suparagent:always-on", async (event, payload) => {
    const win = getWindow();
    if (
      !win ||
      event.sender !== win.webContents ||
      event.senderFrame !== win.webContents.mainFrame ||
      !sameOrigin(event.senderFrame?.url, getOrigin())
    ) {
      throw new Error("Always-on settings are only accessible from the local Suparagent window.");
    }
    const method = payload?.method;
    if (method === "status") return service.state();
    if (method === "set") return service.setEnabled(payload?.enabled === true);
    throw new Error("Unknown always-on action.");
  });
}

module.exports = {
  ALWAYS_ON_FILE,
  parseAlwaysOn,
  createAlwaysOn,
  registerAlwaysOnIpc,
};

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createAlwaysOn, registerAlwaysOnIpc } = require("../src/always-on");

test("always-on toggles awake blocker on AC power and preserves user login items", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sup-always-on-"));
  const file = path.join(dir, "always-on.json");
  let loginOpen = false;
  const loginCalls = [];
  let battery = false;
  let nextBlockerId = 0;
  const activeBlockers = new Set();
  const listeners = {};

  const app = {
    getLoginItemSettings: () => ({ openAtLogin: loginOpen }),
    setLoginItemSettings: (opts) => {
      loginOpen = opts.openAtLogin;
      loginCalls.push(opts.openAtLogin);
    },
  };
  const powerSaveBlocker = {
    start: () => {
      const id = ++nextBlockerId;
      activeBlockers.add(id);
      return id;
    },
    isStarted: (id) => activeBlockers.has(id),
    stop: (id) => activeBlockers.delete(id),
  };
  const powerMonitor = {
    isOnBatteryPower: () => battery,
    on: (ev, fn) => {
      listeners[ev] = fn;
    },
  };

  const service = createAlwaysOn({ file, app, powerSaveBlocker, powerMonitor, platform: "win32" });
  assert.equal(service.state().enabled, false);
  assert.equal(service.state().awake, "off");

  const enabled = service.setEnabled(true);
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.openAtLogin, true);
  assert.equal(enabled.awake, "holding");
  assert.equal(activeBlockers.size, 1);

  battery = true;
  listeners["on-battery"]();
  assert.equal(service.state().awake, "battery");
  assert.equal(activeBlockers.size, 0);

  battery = false;
  listeners["on-ac"]();
  assert.equal(service.state().awake, "holding");
  assert.equal(activeBlockers.size, 1);

  const disabled = service.setEnabled(false);
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.openAtLogin, false);
  assert.equal(disabled.awake, "off");
  assert.equal(activeBlockers.size, 0);
  assert.deepEqual(loginCalls, [true, false]);

  service.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("always-on IPC enforces same-origin mainFrame access", async () => {
  const handlers = {};
  const win = {
    webContents: { id: 1, mainFrame: { url: "http://127.0.0.1:8000/settings/" } },
  };
  registerAlwaysOnIpc({
    ipcMain: {
      handle: (ch, fn) => {
        handlers[ch] = fn;
      },
    },
    service: {
      state: () => ({ enabled: false, awake: "off" }),
      setEnabled: (v) => ({ enabled: v, awake: v ? "holding" : "off" }),
    },
    getWindow: () => win,
    getOrigin: () => "http://127.0.0.1:8000",
  });

  const okEvent = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  const state = await handlers["suparagent:always-on"](okEvent, { method: "status" });
  assert.equal(state.enabled, false);

  await assert.rejects(
    handlers["suparagent:always-on"](
      { sender: win.webContents, senderFrame: { url: "https://evil.example/settings/" } },
      { method: "set", enabled: true },
    ),
  );
});

const test = require("node:test");
const assert = require("node:assert/strict");
const { registerPointAndAsk, SHORTCUT } = require("../src/point-and-ask");
const { lockDown } = require("../src/origin");

const ORIGIN = "http://127.0.0.1:1234";

function image(width, height, { empty = false } = {}) {
  const made = {
    isEmpty: () => empty,
    getSize: () => ({ width, height }),
    resize: ({ width: w }) => image(w, Math.round((height * w) / width)),
    toJPEG: () => Buffer.from("jpeg"),
  };
  return made;
}

function setup({ platform = "darwin", access = "granted", sources, hidden = true } = {}) {
  const handlers = {};
  const calls = [];
  const mainFrame = { url: `${ORIGIN}/chat/` };
  const sent = [];
  const window = {
    webContents: { mainFrame, send: (channel) => sent.push(channel) },
    isDestroyed: () => false,
    isVisible: () => hidden,
    isMinimized: () => false,
    hide: () => calls.push("hide"),
    show: () => calls.push("show"),
    focus: () => calls.push("focus"),
  };
  const shortcuts = {};
  const service = registerPointAndAsk({
    ipcMain: { handle: (name, fn) => (handlers[name] = fn) },
    desktopCapturer: {
      getSources: async (options) => {
        calls.push(`capture:${options.thumbnailSize.width}x${options.thumbnailSize.height}`);
        return sources ?? [{ display_id: "2", thumbnail: image(3024, 1964) }];
      },
    },
    systemPreferences: { getMediaAccessStatus: () => access },
    screen: { getCursorScreenPoint: () => ({ x: 1, y: 1 }), getDisplayNearestPoint: () => ({ id: 2, scaleFactor: 2, size: { width: 1512, height: 982 } }) },
    globalShortcut: {
      register: (accelerator, fn) => ((shortcuts[accelerator] = fn), true),
      unregister: (accelerator) => delete shortcuts[accelerator],
    },
    getWindow: () => window,
    getOrigin: () => ORIGIN,
    platform,
    wait: async () => calls.push("wait"),
  });
  const event = { sender: window.webContents, senderFrame: mainFrame };
  return { handlers, calls, event, shortcuts, sent, service };
}

test("takes one picture with the app window out of the way, and brings the window back", async () => {
  const { handlers, calls, event } = setup();
  const result = await handlers["suparagent:point-capture"](event);
  assert.equal(result.ok, true);
  assert.ok(result.width <= 1600);
  assert.equal(result.jpeg, Buffer.from("jpeg").toString("base64"));
  // hide, wait, capture the real pixels of the display, then show again
  assert.deepEqual(calls, ["hide", "wait", "capture:3024x1964", "show", "focus"]);
});

test("a window that was not showing is left alone", async () => {
  const { handlers, calls, event } = setup({ hidden: false });
  await handlers["suparagent:point-capture"](event);
  assert.ok(!calls.includes("hide") && !calls.includes("show"));
});

test("without Screen Recording permission nothing is captured and the person is told why", async () => {
  const { handlers, calls, event } = setup({ access: "denied" });
  assert.deepEqual(await handlers["suparagent:point-capture"](event), { ok: false, reason: "permission" });
  assert.ok(!calls.includes("hide"));
  assert.deepEqual(calls, ["capture:1x1"]); // only the one tiny try that makes macOS list the app
});

test("an empty picture is reported, and the window still comes back", async () => {
  const { handlers, calls, event } = setup({ sources: [{ display_id: "2", thumbnail: image(10, 10, { empty: true }) }] });
  assert.deepEqual(await handlers["suparagent:point-capture"](event), { ok: false, reason: "empty" });
  assert.ok(calls.includes("show"));
});

test("only the app's own window may ask; other frames and origins are refused", async () => {
  const { handlers, event } = setup();
  await assert.rejects(handlers["suparagent:point-capture"]({ ...event, senderFrame: { url: `${ORIGIN}/chat/` } }));
  await assert.rejects(handlers["suparagent:point-capture"]({ ...event, senderFrame: { ...event.senderFrame, url: "https://evil.example/" } }));
  assert.throws(() => handlers["suparagent:point-shortcut"]({ ...event, sender: {} }, true));
});

test("Windows takes the picture the same way and asks for no permission", async () => {
  const { handlers, calls, event } = setup({ platform: "win32", access: "denied" });
  assert.equal((await handlers["suparagent:point-capture"](event)).ok, true);
  assert.deepEqual(calls, ["hide", "wait", "capture:3024x1964", "show", "focus"]);
});

test("not available on other systems", async () => {
  const { handlers, event, shortcuts } = setup({ platform: "linux" });
  assert.deepEqual(await handlers["suparagent:point-capture"](event), { ok: false, reason: "unsupported" });
  assert.deepEqual(await handlers["suparagent:point-shortcut"](event, true), { ok: false });
  assert.deepEqual(shortcuts, {});
});

test("the shortcut exists only while the setting is on, and tells the page when pressed", async () => {
  const { handlers, event, shortcuts, sent, service } = setup();
  assert.equal((await handlers["suparagent:point-shortcut"](event, true)).ok, true);
  assert.equal(typeof shortcuts[SHORTCUT], "function");
  shortcuts[SHORTCUT]();
  assert.deepEqual(sent, ["suparagent:point-requested"]);
  await handlers["suparagent:point-shortcut"](event, false);
  assert.deepEqual(shortcuts, {});
  await handlers["suparagent:point-shortcut"](event, true);
  service.dispose();
  assert.deepEqual(shortcuts, {});
});

test("the microphone is allowed for the app's page, audio only; nothing else is", () => {
  const permissions = {};
  const checks = {};
  const contents = { on() {}, setWindowOpenHandler() {} };
  lockDown(contents, ORIGIN, {
    setPermissionRequestHandler: (fn) => (permissions.request = fn),
    setPermissionCheckHandler: (fn) => (checks.check = fn),
  });
  const ask = (permission, details) => {
    let granted;
    permissions.request({}, permission, (value) => (granted = value), details);
    return granted;
  };
  assert.equal(ask("media", { mediaTypes: ["audio"], requestingUrl: `${ORIGIN}/chat/` }), true);
  assert.equal(ask("media", { mediaTypes: ["audio", "video"], requestingUrl: `${ORIGIN}/chat/` }), false);
  assert.equal(ask("media", { mediaTypes: ["video"], requestingUrl: `${ORIGIN}/chat/` }), false);
  assert.equal(ask("media", { mediaTypes: ["audio"], requestingUrl: "https://evil.example/" }), false);
  assert.equal(ask("media", undefined), false);
  assert.equal(ask("geolocation", { requestingUrl: `${ORIGIN}/` }), false);
  assert.equal(checks.check({}, "media", ORIGIN, { mediaType: "audio" }), true);
  assert.equal(checks.check({}, "media", ORIGIN, { mediaType: "video" }), false);
  assert.equal(checks.check({}, "media", "https://evil.example", { mediaType: "audio" }), false);
  assert.equal(checks.check({}, "notifications", ORIGIN, {}), false);
});

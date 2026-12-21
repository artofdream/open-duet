// Point and ask, end to end in a real Chrome or Edge: the Point button, the frozen picture, a drag, Speak, and the
// attached picture with the words in the message box.
//
//   node e2e/point-and-ask.mjs [chrome|msedge]
//
// It starts its own backend (a throwaway SQLite file, loopback sign-in) and the web UI on ports 8000 and 3000, so
// stop any you have running first. Chrome's fake media flags stand in for the screen picker and the microphone: the
// shared "screen" is a generated test picture, so nothing on the real desktop is captured. The speech model and the
// transcription are stubbed here (they are covered by backend tests and a real download check); what this checks is
// the page. Needs `desktop/npm run setup` for Playwright and a Chrome or Edge install. It starts no engine.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const frontend = path.resolve(here, "..");
const root = path.resolve(frontend, "..");
const { chromium } = createRequire(path.join(root, "desktop", "package.json"))("playwright-core");
const channel = process.argv[2] || "chrome";

const scratch = mkdtempSync(path.join(tmpdir(), "point-e2e-"));
const children = [];
const failures = [];

function check(ok, what) {
  console.log(`${ok ? "ok    " : "FAILED"} ${what}`);
  if (!ok) failures.push(what);
}

function start(command, args, options) {
  const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"], shell: process.platform === "win32" });
  child.output = "";
  child.stdout.on("data", (chunk) => (child.output += chunk));
  child.stderr.on("data", (chunk) => (child.output += chunk));
  children.push(child);
  return child;
}

function stopAll() {
  for (const child of children) {
    if (child.exitCode !== null || !child.pid) continue;
    // Only what this script started: its own process tree.
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"]);
    else child.kill("SIGTERM");
  }
}

async function until(url, what, ms = 180_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
      if (response.status < 500) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(`${what} did not start in time`);
}

let browser;
let page;
try {
  const backendEnv = {
    ...process.env,
    DATABASE_BACKEND: "sqlite",
    SQLITE_PATH: path.join(scratch, "e2e.db"),
    TOKEN_ENCRYPTION_KEYS: "3n3b2YkQd0xVv8m1c1m0nq1l4Z3xk9q0n7xv7y5q8wE=",
    LOOPBACK_TRUST: "all",
    FRONTEND_ORIGINS: "http://localhost:3000",
  };
  // A new database file needs its migrations first (docs/SETUP.md).
  const migrated = spawnSync("uv", ["run", "alembic", "upgrade", "head"], { cwd: path.join(root, "backend"), env: backendEnv, shell: process.platform === "win32" });
  if (migrated.status !== 0) throw new Error(`migrations failed: ${String(migrated.stderr).slice(-400)}`);
  start("uv", ["run", "fastapi", "dev", "app/main.py"], { cwd: path.join(root, "backend"), env: backendEnv });
  start("npx", ["next", "dev", "-p", "3000"], { cwd: frontend, env: process.env });
  await until("http://127.0.0.1:8000/docs", "the backend");
  // A new database sends the browser to onboarding; one agent is enough to open the chat.
  const made = await fetch("http://127.0.0.1:8000/api/v1/agents", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost:3000" },
    body: JSON.stringify({ name: "E2E Agent", instructions: "A test agent." }),
  });
  if (!made.ok) throw new Error(`could not create the test agent: ${made.status} ${(await made.text()).slice(0, 300)}`);
  await until("http://localhost:3000/chat/", "the web UI");

  browser = await chromium.launch({
    channel,
    headless: false,
    args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--window-size=1280,860"],
  });
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  page = await context.newPage();
  await page.addInitScript(() => localStorage.setItem("od-point-and-ask", "1"));

  // The speech model and its transcription are stubbed; the requests are kept to see what the page asked for.
  let modelInstalled = false;
  const model = () => ({ id: "whisper-tiny", bytes: 78_203_619, licence: "MIT", installed: modelInstalled, installing: null, error: null });
  const asked = { install: 0, dictate: [] };
  await page.route("**/api/v1/threads/audio/voice-model", async (route) => {
    if (route.request().method() === "POST") {
      asked.install += 1;
      modelInstalled = true;
    }
    await route.fulfill({ status: route.request().method() === "POST" ? 202 : 200, contentType: "application/json", body: JSON.stringify(model()) });
  });
  await page.route("**/api/v1/threads/audio/dictate", async (route) => {
    asked.dictate.push(route.request().postData() ?? "");
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        text: "move this here",
        duration_seconds: 1.2,
        device: "cpu",
        words: [
          { word: "move", start: 0.0, end: 0.2 },
          { word: "this", start: 0.2, end: 0.4 },
          { word: "here", start: 0.4, end: 0.6 },
        ],
      }),
    });
  });

  await page.goto("http://localhost:3000/chat/");
  const point = page.getByRole("button", { name: "Point at something on your screen" });
  await point.waitFor({ state: "visible", timeout: 90_000 });
  check(true, "the Point button shows when the device setting is on");

  await point.click();
  const dialog = page.getByRole("dialog", { name: "Point at something" });
  await dialog.waitFor({ state: "visible", timeout: 30_000 });
  check(true, "a screen is shared and the frozen picture opens");
  const canvas = dialog.locator("canvas");
  const box = await canvas.boundingBox();

  // Speak the first time: asks before downloading, nothing is fetched until Download is pressed.
  await dialog.getByRole("button", { name: "Speak" }).click();
  await dialog.getByRole("group", { name: "Download the speech model?" }).waitFor({ timeout: 15_000 });
  check(asked.install === 0, "the speech model is not downloaded before the person agrees");
  await dialog.getByRole("button", { name: "Download" }).click();
  await dialog.getByText("The speech model is ready. Press Speak.").waitFor({ timeout: 15_000 });
  check(asked.install === 1, "Download installs it once");

  await dialog.getByRole("button", { name: "Speak" }).click();
  await dialog.getByText(/^Listening\./).waitFor({ timeout: 15_000 });
  check(true, "Speak records the microphone");

  // A drag across the picture.
  await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.3);
  await page.mouse.down();
  for (let step = 1; step <= 12; step += 1) {
    await page.mouse.move(box.x + box.width * (0.2 + step * 0.04), box.y + box.height * (0.3 + step * 0.02), { steps: 2 });
  }
  await page.mouse.up();
  await dialog.getByRole("button", { name: "Stop" }).click();
  await dialog.getByRole("button", { name: "Use this" }).click();
  await dialog.waitFor({ state: "hidden", timeout: 30_000 });
  check(true, "Use this closes the picture");

  check(await page.getByText("screen-pointed.jpg").first().isVisible(), "the picture is attached");
  const box2 = page.getByPlaceholder("Message your agent");
  check((await box2.inputValue()).includes("move this here"), "the words are in the message box");
  const request = asked.dictate[0] ?? "";
  check(request.includes('name="word_timestamps"') && request.includes('name="installed_only"'), "the page asked for word times from the installed model only");
  check(request.includes("recording.webm"), "the recording is named for the type the browser made");

  // Cancelling a picture ends the share and leaves nothing attached.
  const attachedBefore = await page.getByText("screen-pointed.jpg").count();
  await point.click();
  await dialog.waitFor({ state: "visible", timeout: 30_000 });
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden", timeout: 10_000 });
  check((await page.getByText("screen-pointed.jpg").count()) === attachedBefore, "Escape discards the picture");
} catch (error) {
  failures.push(String(error?.stack ?? error));
  if (page && process.env.POINT_E2E_DEBUG) {
    await page.screenshot({ path: process.env.POINT_E2E_DEBUG }).catch(() => {});
    console.log("URL", page.url(), "\n", (await page.locator("body").innerText().catch(() => "")).slice(0, 1500));
  }
  console.log("FAILED", error?.message ?? error);
} finally {
  await browser?.close().catch(() => {});
  stopAll();
  rmSync(scratch, { recursive: true, force: true });
}

console.log(failures.length ? `\n${failures.length} check(s) failed` : "\nall checks passed");
process.exit(failures.length ? 1 : 0);

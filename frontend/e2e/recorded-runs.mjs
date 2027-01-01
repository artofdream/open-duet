// Recorded runs, end to end in a real Chrome or Edge: a finished turn's steps, the review card with an input,
// Save, Undo, the Recorded runs view, the switch, and Run.
//
//   node e2e/recorded-runs.mjs [chrome|msedge]
//
// It starts its own backend (a throwaway SQLite file, loopback sign-in) and the web UI on ports 8000 and 3000, so
// stop any you have running first. No engine runs: the finished turn (two tool calls) is stored straight in the
// database the way an adapter stores it, so this checks the page and the routes, not an engine. Run only checks
// the request the page sends; that request is dropped, so no engine is ever started. Needs `desktop/npm run setup` for Playwright and a Chrome or Edge install.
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
const api = "http://127.0.0.1:8000/api/v1";

const scratch = mkdtempSync(path.join(tmpdir(), "recorded-e2e-"));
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

async function post(url, body) {
  const response = await fetch(`${api}${url}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost:3000" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${url}: ${response.status} ${(await response.text()).slice(0, 300)}`);
  return response.json();
}

// The tab row scrolls sideways in a narrow panel, so a click on a half-hidden tab can land while it is still moving.
async function openSteps(page) {
  const tab = page.getByRole("tab", { name: "Steps" });
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await tab.click();
    await page.waitForTimeout(400);
    if ((await tab.getAttribute("aria-selected")) === "true") return;
  }
  throw new Error("the Steps tab did not open");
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
    PYTHONPATH: path.join(root, "backend"),
    // Agent folders (where recorded runs are stored) go under the scratch folder, not the real workspace.
    LOCAL_WORKSPACE_ROOT: path.join(scratch, "workspace"),
  };
  const migrated = spawnSync("uv", ["run", "alembic", "upgrade", "head"], { cwd: path.join(root, "backend"), env: backendEnv, shell: process.platform === "win32" });
  if (migrated.status !== 0) throw new Error(`migrations failed: ${String(migrated.stderr).slice(-400)}`);
  // No reload: a started backend keeps serving the code it started with.
  start("uv", ["run", "fastapi", "run", "app/main.py", "--host", "127.0.0.1", "--port", "8000"], { cwd: path.join(root, "backend"), env: backendEnv });
  start("npx", ["next", "dev", "-p", "3000"], { cwd: frontend, env: process.env });
  await until("http://127.0.0.1:8000/docs", "the backend");

  const agent = await post("/agents", { name: "E2E Agent", instructions: "A test agent." });
  const thread = await post("/threads", { agent_id: agent.id, title: "Recorded run e2e" });
  const seeded = spawnSync("uv", ["run", "python", path.join(here, "recorded-runs-seed.py"), String(thread.id)], {
    cwd: path.join(root, "backend"),
    env: backendEnv,
    shell: process.platform === "win32",
  });
  if (seeded.status !== 0) throw new Error(`seeding failed: ${String(seeded.stderr).slice(-600)}`);
  await until("http://localhost:3000/chat/", "the web UI");

  browser = await chromium.launch({ channel, headless: false, args: ["--window-size=1400,900"] });
  const context = await browser.newContext({ viewport: { width: 1400, height: 880 } });
  page = await context.newPage();
  // Recorded runs are an experimental device setting, off by default.
  await page.addInitScript(() => {
    if (localStorage.getItem("od-recorded-runs") === null) localStorage.setItem("od-recorded-runs", "1");
  });

  await page.goto(`http://localhost:3000/chat/?thread=${thread.id}`);
  await page.getByRole("button", { name: /^Workspace/ }).first().click();
  await openSteps(page);
  check(true, "the Steps tab opens");

  await page.getByText("Write the plan", { exact: true }).first().waitFor({ timeout: 90_000 });
  await page.getByText("Copy the plan", { exact: true }).first().waitFor({ timeout: 15_000 });
  check(true, "the finished turn's two steps are listed with their descriptions");

  await page.getByRole("button", { name: "Save as recorded run" }).click();
  await page.getByText("Inputs", { exact: true }).waitFor({ timeout: 30_000 });
  check(await page.getByText("notes.md").first().isVisible(), "the review card offers notes.md as an input");
  check(await page.getByText(/Repeats exactly/).first().isVisible(), "both steps are marked as repeating exactly");

  // Make notes.md a blank called doc.
  await page.getByRole("checkbox", { name: /notes\.md/ }).check();
  await page.getByLabel("Blank name").fill("doc");
  const name = page.getByLabel("Name", { exact: true });
  await name.fill("make-notes");
  await page.getByRole("button", { name: "Save recorded run", exact: true }).click();
  await page.getByText(/It is switched off, so it cannot run/).waitFor({ timeout: 30_000 });
  check(true, "Save stores it, switched off");

  let list = await (await fetch(`${api}/agents/${agent.id}/workflows`, { headers: { origin: "http://localhost:3000" } })).json();
  const items = Array.isArray(list) ? list : list.workflows ?? list.items ?? [];
  check(items.length === 1 && items[0].name === "make-notes" && items[0].enabled === false, "the backend holds one switched-off recorded run");

  // Undo removes what was just saved.
  await page.getByRole("button", { name: "Undo save" }).click();
  const again = page.getByRole("button", { name: "Save recorded run", exact: true });
  await again.waitFor({ timeout: 30_000 });
  list = await (await fetch(`${api}/agents/${agent.id}/workflows`, { headers: { origin: "http://localhost:3000" } })).json();
  check((Array.isArray(list) ? list : list.workflows ?? list.items ?? []).length === 0, "Undo removes it and returns to the review card");
  check((await page.getByLabel("Name", { exact: true }).inputValue()) === "make-notes", "the review card keeps what was typed");

  // Save again, then use it from the Recorded runs view.
  await again.click();
  await page.getByText(/It is switched off, so it cannot run/).waitFor({ timeout: 30_000 });

  await page.getByRole("group", { name: "Steps view" }).getByRole("button", { name: "Recorded runs" }).click();
  await page.getByText("make-notes").first().click();
  await page.getByText("It cannot run until you switch it on.").waitFor({ timeout: 15_000 });
  check(true, "a new recorded run is shown switched off");
  check(await page.getByRole("button", { name: "Run", exact: true }).isDisabled(), "Run is not available while it is switched off");

  await page.getByText("Switched off").first().click();
  await page.getByText("You can run it from this conversation.").waitFor({ timeout: 15_000 });
  check(true, "the switch turns it on");

  const value = page.locator("label", { hasText: "doc" }).locator("input").first();
  check((await value.inputValue()) === "notes.md", "the blank starts with the recorded example");
  await value.fill("report.md");

  // The turn request is looked at and then dropped, so Run never starts an engine, even on a machine that has one.
  await page.route(/\/threads\/\d+\/turns$/, (route) => (route.request().method() === "POST" ? route.abort() : route.continue()));
  const sent = page.waitForRequest((request) => request.method() === "POST" && /\/threads\/\d+\/turns$/.test(request.url()), { timeout: 30_000 });
  await page.getByRole("button", { name: "Run", exact: true }).click();
  const request = await sent;
  const body = JSON.parse(request.postData() ?? "{}");
  check(body.workflow?.name === "make-notes" && body.workflow?.inputs?.doc === "report.md", "Run sends the recorded run's name and the new value");
  check(/make-notes/.test(body.prompt_text ?? ""), "the message names the recorded run");

  // Switched off on this device: the steps stay visible, the save button and the Recorded runs view go away.
  await page.evaluate(() => localStorage.setItem("od-recorded-runs", "0"));
  await page.reload();
  // The panel may or may not reopen by itself after a reload: wait for it, then open it if it did not.
  const stepsTab = page.getByRole("tab", { name: "Steps" });
  await stepsTab.waitFor({ timeout: 15_000 }).catch(() => page.getByRole("button", { name: /^Workspace/ }).first().click());
  await openSteps(page);
  await page.getByText("Write the plan", { exact: true }).waitFor({ timeout: 30_000 });
  check((await page.getByRole("button", { name: "Save as recorded run" }).count()) === 0, "switched off: no Save as recorded run button");
  check((await page.getByRole("group", { name: "Steps view" }).count()) === 0, "switched off: no Recorded runs view");
} catch (error) {
  failures.push(String(error?.stack ?? error));
  if (page && process.env.RECORDED_E2E_DEBUG) {
    await page.screenshot({ path: process.env.RECORDED_E2E_DEBUG }).catch(() => {});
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

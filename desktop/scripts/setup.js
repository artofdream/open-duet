// `npm run setup`: install everything the desktop app needs from a source checkout.
// Run it once, and again after the dependencies change. Starting the app never
// does this for you.

const { spawnSync } = require("node:child_process");
const { layout } = require("../src/paths");
const { nodeIsNewEnough, NODE_MAJOR_NEEDED } = require("../src/preflight");

const paths = layout();
const isWindows = process.platform === "win32";

function fail(message) {
  console.error(`\n${message}`);
  process.exit(1);
}

function step(title, command, args, cwd) {
  console.log(`\n==> ${title}`);
  // npm is a .cmd file on Windows, which only a shell can start.
  const result = spawnSync(command, args, { cwd, stdio: "inherit", shell: isWindows && command === "npm" });
  if (result.error || result.status !== 0) {
    fail(`That step failed: ${command} ${args.join(" ")} (in ${cwd}).`);
  }
}

if (!nodeIsNewEnough()) {
  fail(`Node ${NODE_MAJOR_NEEDED} or newer is needed (this is ${process.version}). Get it from https://nodejs.org/.`);
}

const uv = spawnSync("uv", ["--version"], { encoding: "utf8", shell: false });
if (uv.error || uv.status !== 0) {
  fail(
    "uv is needed to set up the backend and was not found on PATH.\n" +
      "Install it from https://docs.astral.sh/uv/getting-started/installation/ and run this again.\n" +
      "(uv downloads the Python the backend needs; you do not have to install Python yourself.)",
  );
}

step("Backend: Python environment (uv sync)", "uv", ["sync", "--locked"], paths.backend);
const meetings = require("node:path").join(paths.backend, "app", "meetings");
step("Meetings: browser driver (npm ci)", "npm", ["ci", "--ignore-scripts"], meetings);
step("Meetings: Chromium", "npm", ["run", "setup"], meetings);
step("Page: dependencies (npm ci)", "npm", ["ci"], paths.frontend);
step("Desktop shell: dependencies (npm ci)", "npm", ["ci"], paths.desktop);
// Electron downloads its own binary the first time it is used. Do it here, where
// the download is expected, so that starting the app never does.
step(
  "Desktop shell: Electron binary",
  process.execPath,
  [require("node:path").join(paths.desktop, "node_modules", "electron", "install.js")],
  paths.desktop,
);
// Native control is optional for a source checkout, so a failure here is reported loudly but does not stop setup.
// A dev checkout may regenerate the pin (--update-pin, announced); packaging never does.
console.log("\n==> Desktop shell: Native desktop driver");
const native = spawnSync(
  process.execPath,
  [require("node:path").join(paths.desktop, "scripts", "prepare-native.js"), "--update-pin"],
  { cwd: paths.desktop, stdio: "inherit" },
);
const nativeFailed = Boolean(native.error) || native.status !== 0;
if (nativeFailed) {
  console.error(
    `\nWARNING: native desktop driver staging FAILED (${native.error?.message || `exit ${native.status}`}). ` +
      "The desktop app works, but native host control is unavailable until `npm run prepare:native -- --update-pin` succeeds.",
  );
}

console.log(
  (nativeFailed ? "\nSetup finished WITHOUT native desktop control (see the warning above)." : "") +
    "\nSetup is done. Next:\n" +
    "  npm run build    build the page the app shows (again after the page's code changes)\n" +
    "  npm run start    open Suparagent\n" +
    "Chat needs a ready engine. For Claude Code or Codex CLI, install it and sign in on this computer.\n" +
    "You can also configure an ACP or API engine in Settings → Engines. See docs/ENGINES.md for setup and capabilities.",
);

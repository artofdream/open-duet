// node --test desktop-image/motion/bin/render-project.test.mjs
// Uses a stand-in renderer (a node script behind a launcher shim) so it runs on macOS, Linux and Windows.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "render-project.mjs");
const win = process.platform === "win32";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "rp test "));  // a space on purpose
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

// fake behaviour comes from FAKE_MODE: ok | big | hang | empty
const fakeJs = path.join(root, "fake-hf.mjs");
fs.writeFileSync(fakeJs, `
import fs from "node:fs";
const a = process.argv.slice(2);
if (a[0] === "render") {
  const out = a[a.indexOf("-o") + 1], m = process.env.FAKE_MODE;
  if (m === "hang") setInterval(() => {}, 1000);
  else { if (m !== "empty") fs.writeFileSync(out, Buffer.alloc(m === "big" ? 2_500_000 : 1000)); }
} else console.log("{}");
`);
const shim = path.join(root, win ? "fake-hf.cmd" : "fake-hf");
fs.writeFileSync(shim, win ? `@"${process.execPath}" "${fakeJs}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${fakeJs}" "$@"\n`);
if (!win) fs.chmodSync(shim, 0o755);

function proj(name) {
  const d = path.join(root, name);
  fs.mkdirSync(d);
  fs.writeFileSync(path.join(d, "index.html"), "<html></html>");
  return d;
}
function launch(args, mode = "ok") {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, HYPERFRAMES_BIN: shim, FAKE_MODE: mode },
  });
}
async function waitDone(d, ms = 15000) {
  const f = path.join(d, ".render.done");
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fs.existsSync(f)) return fs.readFileSync(f, "utf8").trim();
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("timed out waiting for .render.done");
}

test("bad arguments exit 2", () => {
  assert.equal(launch([]).status, 2);
  assert.equal(launch([proj("a"), "o.mp4", "x"]).status, 2);
  assert.equal(launch([path.join(root, "nope"), "o.mp4"]).status, 2);
});

test("render ok exits 0 and keeps the file", async () => {
  const d = proj("ok");
  assert.equal(launch([d, "out file.mp4"]).status, 0);
  assert.equal(await waitDone(d), "0");
  assert.ok(fs.existsSync(path.join(d, "out file.mp4")));
  assert.ok(!fs.existsSync(path.join(d, ".render.lock")));
});

test("over the size cap: 90 and the file is deleted", async () => {
  const d = proj("big");
  assert.equal(launch([d, "o.mp4", "30", "1"], "big").status, 0);
  assert.equal(await waitDone(d), "90");
  assert.ok(!fs.existsSync(path.join(d, "o.mp4")));
});

test("time limit: 124 and lock removed", async () => {
  const d = proj("hang");
  assert.equal(launch([d, "o.mp4", "2"], "hang").status, 0);
  assert.equal(await waitDone(d), "124");
  assert.ok(!fs.existsSync(path.join(d, ".render.lock")));
});

test("second launch while running exits 5", async () => {
  const d = proj("lock");
  assert.equal(launch([d, "o.mp4", "4"], "hang").status, 0);
  assert.equal(launch([d, "o.mp4", "4"], "hang").status, 5);
  assert.equal(await waitDone(d), "124");
});

test("render ends 0 but no output: 91", async () => {
  const d = proj("empty");
  assert.equal(launch([d, "o.mp4"], "empty").status, 0);
  assert.equal(await waitDone(d), "91");
});

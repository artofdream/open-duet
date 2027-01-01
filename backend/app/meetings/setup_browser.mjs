import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("./node_modules/playwright/cli.js", import.meta.url));
const install = spawnSync(process.execPath, [cli, "install", "chromium"], {
  env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_GC: "1" },
  stdio: "inherit",
});
if (install.error) console.error(install.error.message);
process.exitCode = install.status ?? 1;

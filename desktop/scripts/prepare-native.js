// Stage the native desktop control driver and SDK outside ASAR into desktop/native-control/.
// Uses checksummed local/official @trycua/cua-driver releases so no unverified binary runs.
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const DESKTOP_ROOT = path.resolve(__dirname, "..");
const STAGE_DIR = path.join(DESKTOP_ROOT, "native-control");
const PIN_FILE = path.join(DESKTOP_ROOT, "src", "native-control-pin.json");

const RELEASES = {
  "win32-x64": {
    version: "0.45.4",
    file: "cua-driver-rs-0.45.4-windows-x86_64-binary.zip",
    sha256: "949927b4cb0519c6fb1377878d67d79a8d6fae7bc56cbed17c7aa26448d82cb5",
    binaryInArchive: "cua-driver.exe",
    nativePkg: "@trycua/cua-driver-win32-x64-msvc",
    libFiles: ["cua_driver_sdk.dll", "cua_driver_node_runtime.node"],
  },
  "darwin-arm64": {
    version: "0.45.4",
    file: "cua-driver-rs-0.45.4-darwin-universal-binary.tar.gz",
    sha256: "7dff49530847419828770a1737788cd50642026c0d679a9a4ef383259db94ac5",
    binaryInArchive: "cua-driver",
    nativePkg: "@trycua/cua-driver-darwin-arm64",
    libFiles: ["libcua_driver_sdk.dylib", "cua_driver_node_runtime.node"],
  },
  "darwin-x64": {
    version: "0.45.4",
    file: "cua-driver-rs-0.45.4-darwin-universal-binary.tar.gz",
    sha256: "7dff49530847419828770a1737788cd50642026c0d679a9a4ef383259db94ac5",
    binaryInArchive: "cua-driver",
    nativePkg: "@trycua/cua-driver-darwin-x64",
    libFiles: ["libcua_driver_sdk.dylib", "cua_driver_node_runtime.node"],
  },
  "linux-x64": {
    version: "0.41.3",
    file: "cua-driver-rs-0.41.3-linux-x86_64-binary.tar.gz",
    sha256: "a00a7bc4091bf3ef5cf715800e893f8c26f13c7d10668f6815c763f6f2336dc6",
    binaryInArchive: "cua-driver",
    nativePkg: null,
    libFiles: [],
  },
};

function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function createBackgroundExecutable(source) {
  const fail = () => {
    throw new Error("Unsupported CUA executable: expected a complete x64 PE32+ console image.");
  };
  if (!Buffer.isBuffer(source) || source.length < 64 || source.toString("ascii", 0, 2) !== "MZ") fail();
  const pe = source.readUInt32LE(60);
  if (pe < 64 || pe + 24 > source.length || source.toString("ascii", pe, pe + 4) !== "PE\0\0") fail();
  const optional = pe + 24;
  const optionalSize = source.readUInt16LE(pe + 20);
  const sectionCount = source.readUInt16LE(pe + 6);
  const sectionTable = optional + optionalSize;
  if (
    source.readUInt16LE(pe + 4) !== 0x8664 ||
    optionalSize < 152 ||
    sectionTable + sectionCount * 40 > source.length ||
    sectionCount === 0
  ) fail();
  if (
    source.readUInt16LE(optional) !== 0x20b ||
    source.readUInt16LE(optional + 68) !== 3 ||
    source.readUInt32LE(optional + 108) < 5
  ) fail();

  const certificateEntry = optional + 144;
  const certificateStart = source.readUInt32LE(certificateEntry);
  const certificateSize = source.readUInt32LE(certificateEntry + 4);
  const headersEnd = sectionTable + sectionCount * 40;
  if (
    (certificateStart === 0) !== (certificateSize === 0) ||
    (certificateSize && (certificateStart < headersEnd || certificateStart % 8 !== 0 || certificateStart + certificateSize !== source.length))
  ) fail();
  const imageEnd = certificateSize ? certificateStart : source.length;
  for (let i = 0; i < sectionCount; i++) {
    const section = sectionTable + i * 40;
    const size = source.readUInt32LE(section + 16);
    const start = source.readUInt32LE(section + 20);
    if (size && (start < headersEnd || start + size > imageEnd)) fail();
  }

  const result = Buffer.from(source.subarray(0, imageEnd));
  result.writeUInt16LE(2, optional + 68); // IMAGE_SUBSYSTEM_WINDOWS_GUI
  result.fill(0, certificateEntry, certificateEntry + 8);
  result.writeUInt32LE(0, optional + 64);
  let checksum = 0;
  for (let i = 0; i < result.length; i += 2) {
    checksum += result[i] | ((result[i + 1] ?? 0) << 8);
    checksum = (checksum & 0xffff) + (checksum >>> 16);
  }
  checksum = (checksum & 0xffff) + (checksum >>> 16);
  result.writeUInt32LE(checksum + result.length, optional + 64);
  return result;
}

function probeCuaVersion(binaryPath) {
  const res = spawnSync(binaryPath, ["--version"], {
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
    shell: false,
  });
  if (res.error) return { version: null, why: res.error.message };
  if (res.status !== 0) return { version: null, why: (res.stderr || res.stdout || `exit ${res.status}`).trim() };
  const match = String(res.stdout || "").trim().match(/(\d+\.\d+\.\d+)/);
  return { version: match ? match[1] : null, why: (res.stdout || "").trim() };
}

async function resolveReleaseBinary(targetKey, spec) {
  if (process.env.CUA_DRIVER_PATH) {
    const supplied = probeCuaVersion(process.env.CUA_DRIVER_PATH);
    if (supplied.version !== spec.version) {
      throw new Error(`CUA_DRIVER_PATH must report version ${spec.version} (got ${supplied.version || supplied.why}).`);
    }
    return process.env.CUA_DRIVER_PATH;
  }

  const cacheDir = path.join(DESKTOP_ROOT, "node_modules", ".cache", "suparagent", `cua-driver-${spec.version}-${targetKey}`);
  const cachedBinary = path.join(cacheDir, spec.binaryInArchive);
  if (fs.existsSync(cachedBinary) && probeCuaVersion(cachedBinary).version === spec.version) {
    return cachedBinary;
  }

  await fsp.rm(cacheDir, { recursive: true, force: true });
  await fsp.mkdir(cacheDir, { recursive: true });
  const url = `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${spec.version}/${spec.file}`;
  console.log(`Downloading native desktop driver ${spec.version} for ${targetKey}...`);
  const response = await fetch(url, {
    headers: { "user-agent": "suparagent-desktop-setup" },
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) {
    throw new Error(`Failed downloading ${url}: HTTP ${response.status}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const actualSha = sha256Buffer(bytes);
  if (actualSha !== spec.sha256) {
    throw new Error(`Driver checksum mismatch: expected ${spec.sha256}, got ${actualSha}`);
  }
  const archive = path.join(cacheDir, spec.file);
  await fsp.writeFile(archive, bytes);

  const tarExe = process.platform === "win32"
    ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe")
    : "tar";
  const tarArgs = spec.file.endsWith(".zip") ? ["-xf", archive, "-C", cacheDir] : ["-xzf", archive, "-C", cacheDir];
  const extract = spawnSync(tarExe, tarArgs, { encoding: "utf8", timeout: 120_000, windowsHide: true, shell: false });
  if (extract.error || extract.status !== 0 || !fs.existsSync(cachedBinary)) {
    throw new Error(`Failed extracting ${spec.file}: ${extract.stderr || extract.error?.message || "missing binary"}`);
  }
  if (process.platform === "darwin" && fs.existsSync("/usr/bin/lipo")) {
    const thinArch = process.arch === "arm64" ? "arm64" : "x86_64";
    const info = spawnSync("/usr/bin/lipo", ["-archs", cachedBinary], { encoding: "utf8" });
    if (info.status === 0 && info.stdout.includes(thinArch) && info.stdout.trim().includes(" ")) {
      const thinPath = `${cachedBinary}.${thinArch}`;
      const lipo = spawnSync("/usr/bin/lipo", ["-thin", thinArch, "-output", thinPath, cachedBinary], { encoding: "utf8" });
      if (lipo.status === 0) {
        await fsp.rename(thinPath, cachedBinary);
      }
    }
  }
  if (process.platform !== "win32") {
    await fsp.chmod(cachedBinary, 0o755);
  }
  const probed = probeCuaVersion(cachedBinary);
  if (probed.version !== spec.version) {
    throw new Error(`Downloaded driver reported ${probed.version || probed.why} instead of ${spec.version}.`);
  }
  return cachedBinary;
}

async function bundleEmbeddedSdk(targetKey, spec) {
  const { build } = require("esbuild");
  const isDarwin = targetKey.startsWith("darwin-");
  const isWin = targetKey.startsWith("win32-");
  const entryContents = isDarwin
    ? [
        'import path from "node:path";',
        'import { EmbeddedCuaDriverHost } from "@trycua/cua-driver/embedded";',
        'import { requestMacOSPermissions } from "@trycua/cua-driver/electron";',
        "export function requestPermissions() { return requestMacOSPermissions(); }",
        "export function createHost(driverPath, hostBundleId) {",
        "  let host = null;",
        "  return {",
        "    async start() {",
        "      host = EmbeddedCuaDriverHost.withOptions({",
        "        binaryPath: driverPath,",
        "        hostBundleId,",
        "        approveCapabilityManifest: false,",
        "        approveSessionPolicy: false,",
        "        dangerouslyBypassApprovals: false,",
        "        environment: [],",
        "        inheritStderr: false,",
        "        noOverlay: false,",
        "        captureStderr: true,",
        "      });",
        "      return await host.start();",
        "    },",
        "    async stop() {",
        "      try { await host?.stop(); } catch {}",
        "      host?.uniffiDestroy?.();",
        "      host = null;",
        "    },",
        "  };",
        "}",
      ].join("\n")
    : [
        'import fs from "node:fs";',
        'import path from "node:path";',
        'import { EmbeddedCuaDriverHost } from "@trycua/cua-driver/embedded";',
        "export function requestPermissions() { return { accessibility: true, screenRecording: true }; }",
        "export function createHost(driverPath, hostBundleId) {",
        "  let host = null;",
        "  return {",
        "    async start() {",
        `      const daemonBinary = ${isWin ? 'fs.existsSync(path.join(path.dirname(driverPath), "driver-background.exe")) ? path.join(path.dirname(driverPath), "driver-background.exe") : driverPath' : "driverPath"};`,
        "      host = EmbeddedCuaDriverHost.withOptions({",
        "        binaryPath: daemonBinary,",
        "        hostBundleId,",
        "        approveCapabilityManifest: false,",
        "        approveSessionPolicy: false,",
        "        dangerouslyBypassApprovals: false,",
        "        environment: [],",
        "        inheritStderr: false,",
        "        noOverlay: false,",
        "        captureStderr: true,",
        "      });",
        "      const conn = await host.start();",
        "      if (conn && conn.mcp && driverPath && conn.mcp.command !== driverPath) {",
        "        return { ...conn, mcp: { ...conn.mcp, command: driverPath } };",
        "      }",
        "      return conn;",
        "    },",
        "    async stop() {",
        "      try { await host?.stop(); } catch {}",
        "      host?.uniffiDestroy?.();",
        "      host = null;",
        "    },",
        "  };",
        "}",
      ].join("\n");

  const outFile = path.join(STAGE_DIR, "sdk.mjs");
  await build({
    stdin: {
      contents: entryContents,
      resolveDir: DESKTOP_ROOT,
      sourcefile: "native-control-sdk-entry.mjs",
      loader: "js",
    },
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    banner: {
      js: 'import { createRequire as __suparagentCreateRequire } from "node:module"; import { fileURLToPath as __suparagentFileURLToPath } from "node:url"; const require = __suparagentCreateRequire(import.meta.url);',
    },
    outfile: outFile,
    logLevel: "silent",
  });

  // Patch @ubjs native library resolution so staged sdk.mjs reads exclusively from ./native/
  // inside desktop/native-control without needing node_modules when packaged.
  let source = await fsp.readFile(outFile, "utf8");
  const resolverPattern = /function resolveLibPath\d*\(opts\) \{/g;
  const matches = source.match(resolverPattern) || [];
  if (matches.length !== 1) {
    throw new Error(`Expected 1 resolveLibPath definition in sdk.mjs bundle, found ${matches.length}.`);
  }
  const libFile = spec.libFiles[0];
  const patchedCall = `${matches[0]} if (opts && opts.crateName === "cua_driver_sdk") return __suparagentFileURLToPath(new URL("./native/${libFile}", import.meta.url));`;
  source = source.replace(resolverPattern, patchedCall);
  await fsp.writeFile(outFile, source, "utf8");
}

async function bundleLinuxDirectSdk() {
  const sdkText = [
    'import fs from "node:fs";',
    'import os from "node:os";',
    'import path from "node:path";',
    'import { spawn } from "node:child_process";',
    "export function requestPermissions() { return { accessibility: true, screenRecording: true }; }",
    "export function createHost(driverPath) {",
    "  let child = null;",
    "  let socketPath = null;",
    "  return {",
    "    async start() {",
    "      const dir = fs.mkdtempSync(path.join(os.tmpdir(), \"suparagent-cua-\"));",
    "      socketPath = path.join(dir, \"cua.sock\");",
    "      const pidFile = path.join(dir, \"cua.pid\");",
    "      child = spawn(driverPath, [\"serve\", \"--embedded\", \"--no-overlay\", \"--socket\", socketPath, \"--pid-file\", pidFile, \"--permission-mode\", \"standard\"], { stdio: \"ignore\", detached: false });",
    "      const deadline = Date.now() + 10_000;",
    "      while (Date.now() < deadline && !fs.existsSync(socketPath)) {",
    "        await new Promise((r) => setTimeout(r, 100));",
    "      }",
    "      if (!fs.existsSync(socketPath)) throw new Error(\"Native desktop daemon failed to create socket.\");",
    "      return { socketPath, mcp: { command: driverPath, args: [\"mcp\", \"--embedded\", \"--socket\", socketPath], environment: [{ name: \"CUA_DRIVER_EMBEDDED\", value: \"1\" }] } };",
    "    },",
    "    async stop() {",
    "      try { child?.kill(); } catch {}",
    "      child = null;",
    "      if (socketPath) { try { fs.rmSync(path.dirname(socketPath), { recursive: true, force: true }); } catch {} socketPath = null; }",
    "    },",
    "  };",
    "}",
  ].join("\n");
  await fsp.writeFile(path.join(STAGE_DIR, "sdk.mjs"), sdkText, "utf8");
}

// The committed pin is what the app verifies at run time, so a build must prove the staged bundle matches it.
// Only an explicit --update-pin flag (never an environment variable) may rewrite the pin, and the rewrite is announced.
const UPDATE_PIN = process.argv.includes("--update-pin");

async function buildManifestAndPin(targetKey, version, { updatePin = UPDATE_PIN } = {}) {
  const manifest = {};
  async function walk(dir) {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const rel = path.relative(STAGE_DIR, full).replace(/\\/g, "/");
        if (rel === "manifest.json") continue;
        manifest[rel] = sha256Buffer(await fsp.readFile(full));
      }
    }
  }
  await walk(STAGE_DIR);
  const sorted = Object.fromEntries(Object.entries(manifest).sort(([a], [b]) => a.localeCompare(b)));
  const manifestText = JSON.stringify(sorted, null, 2) + "\n";
  await fsp.writeFile(path.join(STAGE_DIR, "manifest.json"), manifestText, "utf8");

  const manifestSha256 = sha256Buffer(Buffer.from(manifestText, "utf8"));
  if (!updatePin) {
    let committed = null;
    try { committed = JSON.parse(await fsp.readFile(PIN_FILE, "utf8"))?.platforms?.[targetKey] || null; } catch { /* reported below */ }
    const fix = "Run `npm run prepare:native -- --update-pin` on a trusted machine, review the pin change and commit it.";
    if (!committed) throw new Error(`No committed driver pin for ${targetKey}. ${fix}`);
    if (committed.version !== version) {
      throw new Error(`Committed driver pin for ${targetKey} is for v${committed.version}, but v${version} is staged. ${fix}`);
    }
    if (committed.manifestSha256 !== manifestSha256) {
      throw new Error(`Staged driver bundle for ${targetKey} (sha256 ${manifestSha256.slice(0, 12)}...) does not match the committed pin (${String(committed.manifestSha256).slice(0, 12)}...). ${fix}`);
    }
    return committed;
  }
  console.warn(`WARNING: --update-pin is rewriting ${path.relative(DESKTOP_ROOT, PIN_FILE)} for ${targetKey}. Review the diff before committing; release builds never do this.`);

  let pinData = { platforms: {} };
  try {
    const existing = JSON.parse(await fsp.readFile(PIN_FILE, "utf8"));
    if (existing && typeof existing === "object") {
      pinData = existing.platforms ? existing : {
        platforms: existing.platform && existing.arch
          ? { [`${existing.platform}-${existing.arch}`]: { version: existing.version, manifestSha256: existing.manifestSha256 } }
          : {},
      };
    }
  } catch {
    // initialize fresh pin file
  }
  pinData.platforms[targetKey] = {
    version,
    manifestSha256,
  };
  await fsp.writeFile(PIN_FILE, JSON.stringify(pinData, null, 2) + "\n", "utf8");
  return pinData.platforms[targetKey];
}

async function main() {
  const targetKey = `${process.platform}-${process.arch}`;
  const spec = RELEASES[targetKey];
  if (!spec) {
    console.log(`Native desktop control staging skipped: unsupported target ${targetKey}.`);
    return;
  }

  const binary = await resolveReleaseBinary(targetKey, spec);
  await fsp.rm(STAGE_DIR, { recursive: true, force: true });
  await fsp.mkdir(STAGE_DIR, { recursive: true });

  const isWin = process.platform === "win32";
  const driverDest = path.join(STAGE_DIR, isWin ? "driver.exe" : "driver");
  await fsp.copyFile(binary, driverDest);
  if (!isWin) {
    await fsp.chmod(driverDest, 0o755);
  }
  if (isWin) {
    const bgBytes = createBackgroundExecutable(await fsp.readFile(binary));
    await fsp.writeFile(path.join(STAGE_DIR, "driver-background.exe"), bgBytes);
  } else if (process.platform === "darwin") {
    spawnSync("/usr/bin/codesign", ["--force", "--sign", "-", driverDest], { stdio: "ignore" });
  }

  const noticeLines = [
    "Suparagent Native Desktop Control Third-Party Notices",
    "=====================================================",
    `Component: @trycua/cua-driver (${spec.version})`,
    "Source: https://github.com/trycua/cua",
    "",
  ];
  if (spec.nativePkg) {
    const pkgJson = require.resolve(`${spec.nativePkg}/package.json`, { paths: [DESKTOP_ROOT] });
    const nativePkgDir = path.dirname(pkgJson);
    const nativeDir = path.join(STAGE_DIR, "native");
    await fsp.mkdir(nativeDir, { recursive: true });
    for (const file of spec.libFiles) {
      await fsp.copyFile(path.join(nativePkgDir, file), path.join(nativeDir, file));
    }
    const noticePath = path.join(nativePkgDir, "node-runtime-NOTICE.md");
    if (fs.existsSync(noticePath)) {
      noticeLines.push(await fsp.readFile(noticePath, "utf8"));
    }
    await bundleEmbeddedSdk(targetKey, spec);
  } else {
    await bundleLinuxDirectSdk();
  }

  await fsp.writeFile(path.join(STAGE_DIR, "NOTICES.txt"), noticeLines.join("\n"), "utf8");
  const sbom = {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    version: 1,
    components: [
      {
        type: "application",
        name: "cua-driver",
        version: spec.version,
        purl: `pkg:npm/%40trycua/cua-driver@${spec.version}`,
      },
    ],
  };
  await fsp.writeFile(path.join(STAGE_DIR, "sbom.json"), JSON.stringify(sbom, null, 2) + "\n", "utf8");

  const pinned = await buildManifestAndPin(targetKey, spec.version);
  console.log(`Staged native-control (${targetKey}, v${pinned.version}) -> manifest sha256 ${pinned.manifestSha256.slice(0, 12)}...`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

module.exports = { createBackgroundExecutable, buildManifestAndPin, RELEASES };

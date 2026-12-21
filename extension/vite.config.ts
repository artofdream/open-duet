import { defineConfig, type Plugin } from "vite";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SERVER_ORIGIN = process.env.VITE_SERVER_ORIGIN || "http://127.0.0.1:8000";

function mv3ManifestPlugin(serverOrigin: string): Plugin {
  const parsedServerOrigin = new URL(serverOrigin);
  const originPattern = `${parsedServerOrigin.protocol}//${parsedServerOrigin.hostname}/*`;
  const manifest = {
    manifest_version: 3,
    name: "Suparagent Side Panel",
    version: "0.1.0",
    description: "Side-panel agent chat and person-approved browser tab sharing.",
    permissions: [
      "sidePanel",
      "storage",
      "tabs",
      "tabGroups",
      "debugger",
      "notifications",
      "downloads",
    ],
    optional_host_permissions: [originPattern, "http://*/*", "https://*/*"],
    icons: {
      "16": "icons/icon-16.png",
      "32": "icons/icon-32.png",
      "48": "icons/icon-48.png",
      "128": "icons/icon-128.png",
    },
    background: {
      service_worker: "background.js",
      type: "module",
    },
    action: {
      default_title: "Open Suparagent",
      default_icon: {
        "16": "icons/icon-16.png",
        "32": "icons/icon-32.png",
        "48": "icons/icon-48.png",
      },
    },
    side_panel: {
      default_path: "sidepanel.html",
    },
  };

  return {
    name: "suparagent-mv3-manifest",
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "manifest.json",
        source: JSON.stringify(manifest, null, 2),
      });
    },
  };
}

export default defineConfig({
  plugins: [mv3ManifestPlugin(DEFAULT_SERVER_ORIGIN)],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      input: {
        background: resolve(HERE, "src/background.ts"),
        sidepanel: resolve(HERE, "sidepanel.html"),
      },
      output: {
        entryFileNames: "[name].js",
        chunkFileNames: "chunks/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]",
      },
    },
  },
});

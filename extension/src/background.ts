/** Extension MV3 background service worker: panel ports, presence watching, and approval routing (BL-184). */

import { DebuggerExecutor } from "./chrome/executor.ts";
import { ServerLink } from "./chrome/link.ts";
import {
  PANEL_PORT_NAME,
  type AskChoice,
  type PendingAsk,
  normalizePresenceTabs,
} from "./chrome/messages.ts";
import { isSharingEnabled, setSharingEnabled } from "./chrome/storage.ts";
import { ChromeWorker } from "./chrome/worker.ts";

const openPanelPorts = new Set<chrome.runtime.Port>();
const pendingAsks = new Map<string, { ask: PendingAsk; resolve: (choice: AskChoice) => void }>();

const executor = new DebuggerExecutor();
const worker = new ChromeWorker(executor, {
  ask(req: PendingAsk): Promise<AskChoice> {
    return new Promise((resolve) => {
      pendingAsks.set(req.askId, { ask: req, resolve });
      broadcastToPanels({ type: "ask", ask: req });
      if (openPanelPorts.size === 0 && chrome.notifications?.create) {
        chrome.notifications.create(req.askId, {
          type: "basic",
          iconUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
          title: "Suparagent needs approval",
          message: req.summary,
        });
      }
    });
  },
});

const link = new ServerLink({
  onCommand: (cmd) => worker.enqueue(cmd),
  onSignedOut: () => broadcastToPanels({ type: "signed-out" }),
  onStatusChange: (connected) => broadcastToPanels({ type: "status", connected }),
});

function broadcastToPanels(msg: unknown): void {
  for (const port of openPanelPorts) {
    try {
      port.postMessage(msg);
    } catch {
      openPanelPorts.delete(port);
    }
  }
}

async function refreshPresence(immediate = false): Promise<void> {
  const sharing = await isSharingEnabled();
  await updateBadge(sharing);
  if (!sharing) {
    link.schedulePresence(false, [], immediate);
    return;
  }
  const tabs = await chrome.tabs.query({});
  link.schedulePresence(true, normalizePresenceTabs(tabs), immediate);
}

async function updateBadge(sharing: boolean): Promise<void> {
  if (!chrome.action?.setBadgeText) return;
  await chrome.action.setBadgeText({ text: sharing ? "ON" : "" });
  if (sharing) {
    await chrome.action.setBadgeBackgroundColor({ color: "#2563eb" });
  }
}

chrome.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== PANEL_PORT_NAME) return;
  openPanelPorts.add(port);
  for (const entry of pendingAsks.values()) {
    port.postMessage({ type: "ask", ask: entry.ask });
  }
  port.onMessage.addListener(async (msg) => {
    if (msg?.type === "ask-response" && typeof msg.askId === "string") {
      const pending = pendingAsks.get(msg.askId);
      if (pending) {
        pendingAsks.delete(msg.askId);
        pending.resolve(msg.choice as AskChoice);
      }
    } else if (msg?.type === "reconnect") {
      link.stop();
      await link.start();
      await refreshPresence(true);
    } else if (msg?.type === "set-sharing") {
      await setSharingEnabled(Boolean(msg.enabled));
      await refreshPresence(true);
    }
  });
  port.onDisconnect.addListener(() => {
    openPanelPorts.delete(port);
  });
});

chrome.tabs?.onUpdated.addListener(() => {
  void refreshPresence(false);
});
chrome.tabs?.onRemoved.addListener(() => {
  void refreshPresence(false);
});
chrome.tabs?.onActivated.addListener(() => {
  void refreshPresence(false);
});

void link.start().then(() => refreshPresence(true));

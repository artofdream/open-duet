/** Server WebSocket + HTTP presence/result transport with reconnect backoff and debounce (BL-184). */

import {
  CONTRACT_VERSION,
  PRESENCE_DEBOUNCE_MS,
  PRESENCE_HEARTBEAT_MS,
  PRESENCE_MIN_INTERVAL_MS,
  type ChromeCommand,
  type CommandAnswer,
  type PresenceTab,
  nextReconnectDelayMs,
} from "./messages.ts";
import { clearAuthState, loadAuthState } from "./storage.ts";

export interface LinkCallbacks {
  onCommand: (command: ChromeCommand) => Promise<CommandAnswer>;
  onSignedOut: () => void;
  onStatusChange?: (connected: boolean) => void;
}

export class ServerLink {
  private ws: WebSocket | null = null;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPresenceAt = 0;
  private stopped = true;
  private latestPresence: { sharing: boolean; tabs: PresenceTab[] } = { sharing: false, tabs: [] };

  constructor(private readonly callbacks: LinkCallbacks) {}

  async start(): Promise<void> {
    this.stopped = false;
    await this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.debounceTimer = null;
    if (this.ws) {
      try {
        this.ws.close(1000);
      } catch {
        // ignore close errors
      }
      this.ws = null;
    }
    this.callbacks.onStatusChange?.(false);
  }

  schedulePresence(sharing: boolean, tabs: PresenceTab[], immediate = false): void {
    this.latestPresence = { sharing, tabs: sharing ? tabs : [] };
    if (immediate) {
      if (this.debounceTimer) clearTimeout(this.debounceTimer);
      void this.flushPresence(true);
      return;
    }
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    const sinceLast = Date.now() - this.lastPresenceAt;
    const delay = Math.max(PRESENCE_DEBOUNCE_MS, PRESENCE_MIN_INTERVAL_MS - sinceLast);
    this.debounceTimer = setTimeout(() => {
      void this.flushPresence(false);
    }, delay);
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const auth = await loadAuthState();
    if (!auth.serverUrl || !auth.token) {
      this.callbacks.onStatusChange?.(false);
      return;
    }
    const base = auth.serverUrl.replace(/\/+$/, "");
    const wsUrl = base.replace(/^http/, "ws") + "/api/v1/chrome/commands";

    try {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      ws.addEventListener("open", () => {
        // Send bearer in the first message, never in the URL.
        ws.send(JSON.stringify({ type: "auth", token: auth.token }));
      });

      ws.addEventListener("message", async (ev) => {
        try {
          const msg = JSON.parse(String(ev.data));
          if (msg.type === "ready") {
            if (msg.contract && msg.contract !== CONTRACT_VERSION) {
              this.stop();
              return;
            }
            this.reconnectAttempt = 0;
            this.callbacks.onStatusChange?.(true);
            void this.flushPresence(true);
            this.startHeartbeat();
          } else if (msg.type === "ping") {
            ws.send(JSON.stringify({ type: "pong" }));
          } else if (msg.type === "command" && msg.command) {
            const answer = await this.callbacks.onCommand(msg.command as ChromeCommand);
            await this.sendAnswer(answer);
          }
        } catch {
          // ignore malformed messages
        }
      });

      ws.addEventListener("close", async (ev) => {
        if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
        this.ws = null;
        this.callbacks.onStatusChange?.(false);
        if (ev.code === 4401) {
          await clearAuthState();
          this.callbacks.onSignedOut();
          return;
        }
        this.scheduleReconnect();
      });

      ws.addEventListener("error", () => {
        // close listener handles reconnect
      });
    } catch {
      this.scheduleReconnect();
    }
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      void this.flushPresence(true);
    }, PRESENCE_HEARTBEAT_MS);
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const wait = nextReconnectDelayMs(this.reconnectAttempt++);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, wait);
  }

  private async flushPresence(force: boolean): Promise<void> {
    if (!force && Date.now() - this.lastPresenceAt < PRESENCE_MIN_INTERVAL_MS) return;
    const auth = await loadAuthState();
    if (!auth.serverUrl || !auth.token) return;
    this.lastPresenceAt = Date.now();
    const payload = {
      sharing: this.latestPresence.sharing,
      tabs: this.latestPresence.sharing ? this.latestPresence.tabs : [],
    };
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: "presence", payload }));
      return;
    }
    try {
      const resp = await fetch(`${auth.serverUrl.replace(/\/+$/, "")}/api/v1/chrome/presence`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${auth.token}`,
        },
        body: JSON.stringify(payload),
      });
      if (resp.status === 401) {
        await clearAuthState();
        this.stop();
        this.callbacks.onSignedOut();
      }
    } catch {
      // retry on next interval
    }
  }

  private async sendAnswer(answer: CommandAnswer): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: "result", payload: answer }));
      return;
    }
    const auth = await loadAuthState();
    if (!auth.serverUrl || !auth.token) return;
    try {
      await fetch(`${auth.serverUrl.replace(/\/+$/, "")}/api/v1/chrome/result`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${auth.token}`,
        },
        body: JSON.stringify(answer),
      });
    } catch {
      // ignore delivery failure after deadline
    }
  }
}

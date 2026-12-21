/** Chrome debugger executor (protocol 1.3): attach/detach, isolated world, snapshots, screenshots, and real input (BL-184). */

import {
  DEBUGGER_IDLE_DETACH_MS,
  DEBUGGER_SEND_TIMEOUT_MS,
  MAX_SCREENSHOT_BYTES,
  MAX_SNAPSHOT_CHARS,
  MAX_SNAPSHOT_REFS,
  type ChromeCommand,
  type CommandTarget,
} from "./messages.ts";

export interface SensitiveCheckResult {
  kind: "password" | "payment" | "ok";
  origin: string;
}

const SNAPSHOT_SCRIPT = `(() => {
  const MAX_REFS = ${MAX_SNAPSHOT_REFS};
  const MAX_CHARS = ${MAX_SNAPSHOT_CHARS};
  const interactive = [];
  const candidates = document.querySelectorAll('a,button,input,textarea,select,[role=button],[role=link],[tabindex]');
  let count = 0;
  for (const el of candidates) {
    if (interactive.length >= MAX_REFS) break;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    count++;
    const ref = 'e' + count;
    el.setAttribute('data-suparagent-ref', ref);
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    const name = (el.getAttribute('name') || el.getAttribute('autocomplete') || '').toLowerCase();
    let desc = '';
    if (tag === 'input' && type === 'password') {
      desc = '[password field]';
    } else if (/cc-number|cardnumber|cvc|cvv|card-number/i.test(name)) {
      desc = '[payment field]';
    } else {
      desc = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.value || '').trim().slice(0, 120);
    }
    interactive.push({ ref, tag, role: el.getAttribute('role') || tag, text: desc });
  }
  const rawText = (document.body?.innerText || '').trim().slice(0, MAX_CHARS);
  return { refs: interactive, text: rawText, url: location.href, title: document.title };
})()`;

export class DebuggerExecutor {
  private attachedTabs = new Map<number, ReturnType<typeof setTimeout>>();

  constructor() {
    if (typeof chrome !== "undefined" && chrome.debugger?.onDetach) {
      chrome.debugger.onDetach.addListener((source) => {
        if (typeof source.tabId === "number") {
          this.clearDetachTimer(source.tabId);
        }
      });
    }
  }

  private clearDetachTimer(tabId: number): void {
    const t = this.attachedTabs.get(tabId);
    if (t) clearTimeout(t);
    this.attachedTabs.delete(tabId);
  }

  private scheduleDetach(tabId: number): void {
    const prev = this.attachedTabs.get(tabId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.attachedTabs.delete(tabId);
      chrome.debugger.detach({ tabId }).catch(() => {});
    }, DEBUGGER_IDLE_DETACH_MS);
    this.attachedTabs.set(tabId, timer);
  }

  async attach(tabId: number): Promise<void> {
    if (!this.attachedTabs.has(tabId)) {
      await chrome.debugger.attach({ tabId }, "1.3");
      await this.send(tabId, "Page.enable", {});
    }
    this.scheduleDetach(tabId);
  }

  async detach(tabId: number): Promise<void> {
    this.clearDetachTimer(tabId);
    await chrome.debugger.detach({ tabId }).catch(() => {});
  }

  async send<T = Record<string, unknown>>(tabId: number, method: string, params: Record<string, unknown>): Promise<T> {
    this.scheduleDetach(tabId);
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const result = await Promise.race([
        chrome.debugger.sendCommand({ tabId }, method, params),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Debugger command ${method} timed out`)), DEBUGGER_SEND_TIMEOUT_MS);
        }),
      ]);
      return (result || {}) as T;
    } catch (err) {
      await this.detach(tabId);
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async evalIsolated<T = unknown>(tabId: number, expression: string): Promise<T> {
    const res = await this.send<{ result?: { value?: T }; exceptionDetails?: { text?: string } }>(
      tabId,
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
        awaitPromise: true,
      }
    );
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.text || "Script evaluation failed");
    }
    return res.result?.value as T;
  }

  async inspectTargetSensitivity(tabId: number, target?: CommandTarget): Promise<"password" | "payment" | "ok"> {
    if (!target) return "ok";
    const selectorJson = JSON.stringify(target);
    const expr = `(() => {
      const t = ${selectorJson};
      let el = null;
      if (t.ref) el = document.querySelector('[data-suparagent-ref="' + CSS.escape(t.ref) + '"]');
      else if (t.selector) el = document.querySelector(t.selector);
      if (!el) return 'ok';
      if (el.getRootNode && el.getRootNode() instanceof ShadowRoot && el.getRootNode().mode === 'closed') return 'payment';
      const tag = (el.tagName || '').toLowerCase();
      const type = (el.getAttribute('type') || '').toLowerCase();
      const name = (el.getAttribute('name') || el.getAttribute('autocomplete') || '').toLowerCase();
      if (tag === 'input' && type === 'password') return 'password';
      if (/cc-number|cardnumber|cvc|cvv|card-number|cc-exp/i.test(name)) return 'payment';
      return 'ok';
    })()`;
    return (await this.evalIsolated<"password" | "payment" | "ok">(tabId, expr)) || "ok";
  }

  async locateCenter(tabId: number, target: CommandTarget): Promise<{ x: number; y: number }> {
    if (typeof target.x === "number" && typeof target.y === "number") {
      return { x: target.x, y: target.y };
    }
    const targetJson = JSON.stringify(target);
    const pt = await this.evalIsolated<{ x: number; y: number } | null>(
      tabId,
      `(() => {
        const t = ${targetJson};
        let el = null;
        if (t.ref) el = document.querySelector('[data-suparagent-ref="' + CSS.escape(t.ref) + '"]');
        else if (t.selector) el = document.querySelector(t.selector);
        else if (t.text) {
          for (const cand of document.querySelectorAll('a,button,label,span,[role=button]')) {
            if ((cand.innerText || '').trim().includes(t.text)) { el = cand; break; }
          }
        }
        if (!el) return null;
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`
    );
    if (!pt) throw new Error("not-found");
    return pt;
  }

  async snapshot(tabId: number): Promise<{ text: string; url: string; title: string }> {
    await this.attach(tabId);
    const data = await this.evalIsolated<{ refs: Array<{ ref: string; tag: string; role: string; text: string }>; text: string; url: string; title: string }>(
      tabId,
      SNAPSHOT_SCRIPT
    );
    const header = data.refs.map((r) => `[${r.ref}] <${r.tag}> ${r.text}`).join("\n");
    const combined = `${header}\n\n--- Page Text ---\n${data.text}`.slice(0, MAX_SNAPSHOT_CHARS);
    return { text: combined, url: data.url, title: data.title };
  }

  async screenshot(tabId: number): Promise<string> {
    await this.attach(tabId);
    for (const quality of [80, 60, 40, 25]) {
      const res = await this.send<{ data?: string }>(tabId, "Page.captureScreenshot", {
        format: "jpeg",
        quality,
      });
      const b64 = res.data || "";
      const approxBytes = Math.floor((b64.length * 3) / 4);
      if (approxBytes <= MAX_SCREENSHOT_BYTES) {
        return b64;
      }
    }
    throw new Error("Screenshot exceeded 800 KB limit");
  }

  async execute(cmd: ChromeCommand): Promise<{ text: string; image?: string; tab?: { id: number; url: string; title: string } }> {
    if (cmd.kind === "open" && cmd.url) {
      const created = await chrome.tabs.create({ url: cmd.url, active: true });
      if (!created.id) throw new Error("not-found");
      return {
        text: `Opened tab ${created.id}: ${created.url || cmd.url}`,
        tab: { id: created.id, url: created.url || cmd.url, title: created.title || "" },
      };
    }

    const tabId = cmd.tab_id;
    if (typeof tabId !== "number") throw new Error("not-found");

    if (cmd.kind === "close_tab") {
      await this.detach(tabId);
      await chrome.tabs.remove(tabId);
      return { text: `Closed tab ${tabId}` };
    }

    if (cmd.kind === "navigate") {
      if (cmd.url) {
        await chrome.tabs.update(tabId, { url: cmd.url });
      } else if (cmd.direction === "back") {
        await chrome.tabs.goBack(tabId);
      } else if (cmd.direction === "forward") {
        await chrome.tabs.goForward(tabId);
      } else {
        await chrome.tabs.reload(tabId);
      }
      const tab = await chrome.tabs.get(tabId);
      return { text: `Navigated tab ${tabId}`, tab: { id: tabId, url: tab.url || "", title: tab.title || "" } };
    }

    if (cmd.kind === "snapshot") {
      const snap = await this.snapshot(tabId);
      return { text: snap.text, tab: { id: tabId, url: snap.url, title: snap.title } };
    }

    if (cmd.kind === "screenshot") {
      const image = await this.screenshot(tabId);
      const tab = await chrome.tabs.get(tabId);
      return { text: "Captured screenshot.", image, tab: { id: tabId, url: tab.url || "", title: tab.title || "" } };
    }

    await this.attach(tabId);
    if (cmd.kind === "click" && cmd.target) {
      const pt = await this.locateCenter(tabId, cmd.target);
      await this.send(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
      await this.send(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
    } else if (cmd.kind === "type" && cmd.target && typeof cmd.text === "string") {
      const pt = await this.locateCenter(tabId, cmd.target);
      await this.send(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
      await this.send(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
      await this.send(tabId, "Input.insertText", { text: cmd.text });
    } else if (cmd.kind === "press" && cmd.key) {
      if (cmd.target) {
        const pt = await this.locateCenter(tabId, cmd.target);
        await this.send(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
        await this.send(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
      }
      await this.send(tabId, "Input.dispatchKeyEvent", { type: "keyDown", key: cmd.key });
      await this.send(tabId, "Input.dispatchKeyEvent", { type: "keyUp", key: cmd.key });
    } else if (cmd.kind === "scroll") {
      await this.evalIsolated(tabId, `window.scrollBy(${cmd.delta_x || 0}, ${cmd.delta_y || 400})`);
    } else if (cmd.kind === "wait_for") {
      const timeoutMs = Math.min(30_000, Math.max(100, cmd.timeout_ms || 3000));
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (cmd.text) {
          const found = await this.evalIsolated<boolean>(
            tabId,
            `(document.body?.innerText || '').includes(${JSON.stringify(cmd.text)})`
          );
          if (found) break;
        } else {
          await new Promise((r) => setTimeout(r, timeoutMs));
          break;
        }
        await new Promise((r) => setTimeout(r, 200));
      }
    }

    const tab = await chrome.tabs.get(tabId);
    if (cmd.snapshot) {
      const snap = await this.snapshot(tabId);
      return { text: snap.text, tab: { id: tabId, url: snap.url, title: snap.title } };
    }
    return { text: `Completed ${cmd.kind}.`, tab: { id: tabId, url: tab.url || "", title: tab.title || "" } };
  }
}

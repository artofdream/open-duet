/** Extension worker: command queue, approval ladder, tab group tagging, and download guard (BL-184). */

import {
  APPROVAL_MAX_MS,
  COMMAND_TIMEOUT_MS,
  type AskChoice,
  type AskKind,
  type ChromeCommand,
  type CommandAnswer,
  type PendingAsk,
  looksLikeOAuthConsentUrl,
} from "./messages.ts";
import { addAllowedOrigin, isSharingEnabled, loadAllowedOrigins } from "./storage.ts";
import { DebuggerExecutor } from "./executor.ts";

export interface AskPresenter {
  ask(request: PendingAsk): Promise<AskChoice>;
}

export class ChromeWorker {
  private queue: Promise<void> = Promise.resolve();
  private groupId: number | null = null;
  private approvedDownloadAt = 0;
  private activeCommand = false;

  constructor(
    private readonly executor: DebuggerExecutor,
    private readonly presenter: AskPresenter
  ) {
    if (typeof chrome !== "undefined" && chrome.downloads?.onDeterminingFilename) {
      chrome.downloads.onDeterminingFilename.addListener((item) => {
        // Cancel browser downloads triggered unexpectedly during an active agent command without approval (Rule A9).
        if (this.activeCommand && Date.now() - this.approvedDownloadAt > 15_000) {
          chrome.downloads.cancel?.(item.id).catch(() => {});
        }
      });
    }
  }

  enqueue(command: ChromeCommand): Promise<CommandAnswer> {
    const run = this.queue.then(() => this.handleCommand(command));
    this.queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  async handleCommand(command: ChromeCommand): Promise<CommandAnswer> {
    if (!(await isSharingEnabled())) {
      return { id: command.id, ok: false, code: "not-shared", error: "Tab sharing is turned off." };
    }

    const deadlineMs = Math.min(COMMAND_TIMEOUT_MS - 10_000, command.timeout_ms ?? COMMAND_TIMEOUT_MS - 10_000);
    const deadline = Date.now() + Math.max(5_000, deadlineMs);

    this.activeCommand = true;
    try {
      const allowed = await this.checkApprovals(command, deadline);
      if (!allowed) {
        return { id: command.id, ok: false, code: "denied", error: "The person denied this action." };
      }

      if (Date.now() >= deadline) {
        return { id: command.id, ok: false, code: "timeout", error: "Approval deadline exceeded." };
      }

      const result = await this.executor.execute(command);
      if (result.tab?.id) {
        await this.markTabInAgentGroup(result.tab.id);
      }
      return { id: command.id, ok: true, result };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message === "not-found") {
        return { id: command.id, ok: false, code: "not-found", error: "Tab or element not found." };
      }
      if (message.toLowerCase().includes("timed out")) {
        return { id: command.id, ok: false, code: "timeout", error: message };
      }
      return { id: command.id, ok: false, code: "failed", error: message };
    } finally {
      this.activeCommand = false;
    }
  }

  private async askWithDeadline(kind: AskKind, origin: string, summary: string, deadline: number): Promise<boolean> {
    const remaining = Math.min(APPROVAL_MAX_MS, deadline - Date.now());
    if (remaining <= 0) {
      throw new Error("timed out waiting for approval");
    }
    const allowAlways = kind === "site";
    const req: PendingAsk = {
      askId: crypto.randomUUID(),
      kind,
      origin,
      summary,
      allowAlways,
      expiresAt: Date.now() + remaining,
    };

    const choice = await Promise.race([
      this.presenter.ask(req),
      new Promise<AskChoice>((resolve) => setTimeout(() => resolve("deny"), remaining)),
    ]);

    if (Date.now() >= deadline) {
      throw new Error("timed out waiting for approval");
    }
    if (choice === "deny") return false;
    if (choice === "always" && allowAlways) {
      await addAllowedOrigin(origin);
    }
    if (kind === "download") {
      this.approvedDownloadAt = Date.now();
    }
    return true;
  }

  async checkApprovals(command: ChromeCommand, deadline: number): Promise<boolean> {
    let tabUrl = command.url || "";
    if (!tabUrl && typeof command.tab_id === "number" && typeof chrome !== "undefined") {
      const tab = await chrome.tabs.get(command.tab_id);
      tabUrl = tab.url || "";
    }
    let origin = "unknown";
    try {
      origin = new URL(tabUrl).origin;
    } catch {
      origin = tabUrl || "unknown";
    }

    // 1. Site-level approval (unless already Always-allowed)
    const allowedOrigins = await loadAllowedOrigins();
    if (!allowedOrigins.includes(origin)) {
      const ok = await this.askWithDeadline("site", origin, `Allow agent action '${command.kind}' on ${origin}?`, deadline);
      if (!ok) return false;
    }

    // 2. OAuth consent gate (never "always")
    if (looksLikeOAuthConsentUrl(tabUrl)) {
      const ok = await this.askWithDeadline("sign-in", origin, `Approve sign-in / OAuth page on ${origin}?`, deadline);
      if (!ok) return false;
    }

    // 3. Navigate to another origin asks separately for destination origin
    if (command.kind === "navigate" && command.url) {
      const destOrigin = new URL(command.url).origin;
      if (destOrigin !== origin && !(await loadAllowedOrigins()).includes(destOrigin)) {
        const ok = await this.askWithDeadline("site", destOrigin, `Allow agent to navigate to ${destOrigin}?`, deadline);
        if (!ok) return false;
      }
    }

    // 4. Sensitive field inspection for type / press / click
    if ((command.kind === "type" || command.kind === "press") && typeof command.tab_id === "number" && command.target) {
      const sensitivity = await this.executor.inspectTargetSensitivity(command.tab_id, command.target);
      if (sensitivity === "password") {
        return this.askWithDeadline("password", origin, `Allow typing/key into a password field on ${origin}?`, deadline);
      }
      if (sensitivity === "payment") {
        return this.askWithDeadline("payment", origin, `Allow typing/key into a card or closed field on ${origin}?`, deadline);
      }
    }

    return true;
  }

  private async markTabInAgentGroup(tabId: number): Promise<void> {
    if (typeof chrome === "undefined" || !chrome.tabs?.group) return;
    try {
      const gid = await chrome.tabs.group({
        tabIds: [tabId],
        ...(this.groupId !== null ? { groupId: this.groupId } : {}),
      });
      this.groupId = gid;
      if (chrome.tabGroups?.update) {
        await chrome.tabGroups.update(gid, { title: "Suparagent", color: "blue" });
      }
    } catch {
      // Ignore if tab cannot be grouped (e.g. incognito or closing).
    }
  }
}

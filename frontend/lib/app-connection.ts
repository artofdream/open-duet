// The "connect an app" card an agent asks for with request_app_connection: the plain logic, apart from the component.
import { accountScopesToSend, accountsOf, appLabel, levelOf, scopesToSend, shareOf, sharesToSend, supportsShare, withAccount, withApp, withShare } from "./connected-apps.ts";
import type { AccountScopes, ComposioAccount, Scopes, Shares } from "./connected-apps.ts";

export type AppConnectionState = "needs_key" | "needs_connection" | "needs_access" | "ready";
const STATES: readonly string[] = ["needs_key", "needs_connection", "needs_access", "ready"];
const APP = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function isAppConnectionState(value: unknown): value is AppConnectionState {
  return typeof value === "string" && STATES.includes(value);
}

// A well-formed event, or null: anything else is ignored rather than shown half-drawn.
export function parseAppConnection(data: Record<string, unknown>) {
  if (typeof data.request_id !== "string" || !data.request_id || typeof data.app !== "string" || !APP.test(data.app)
      || !isAppConnectionState(data.state)) return null;
  return {
    requestId: data.request_id, app: data.app, state: data.state,
    reason: typeof data.reason === "string" ? data.reason : "",
    agentId: typeof data.agent_id === "number" ? data.agent_id : 0,
    agentName: typeof data.agent_name === "string" ? data.agent_name : "",
    another: data.another_account === true,
    level: data.level === "write" ? "write" as const : "read" as const,
  };
}

// Where the person is: what is already true decides the step, whatever state the agent saw.
export type Step = "key" | "connect" | "allow" | "continue";

export function stepFor(state: AppConnectionState, accounts: ComposioAccount[] | null, scopes: Scopes | null | undefined, app: string,
                        wanted: "read" | "write" = "read"): Step {
  if (state === "needs_key") return "key";
  if (accounts) {
    if (!accountsOf(accounts, app).some((account) => account.status === "ACTIVE")) return "connect";
    const level = levelOf(scopes, app);
    return level === "off" || (wanted === "write" && level !== "write") ? "allow" : "continue";
  }
  return state === "needs_connection" ? "connect" : state === "needs_access" ? "allow" : "continue";
}

// The first grant of a mailbox can already be narrow (BL-172). All mail is the default; the Customer support worker
// starts at a tenth, because a smaller share gives too little to judge it by. The page knows that worker only by the
// skill it was hired with (source "template:<id>"); anything else, or a failed lookup, starts at all mail.
export const START_PRESETS: readonly number[] = [100, 25, 10, 5];
export const RECOMMENDED_START = 10;
const SUPPORT_WORKER_SOURCE = "template:support-customer-satisfaction";
export function isSupportWorker(skills: readonly { source?: string }[] | null | undefined): boolean {
  return Boolean(skills?.some((skill) => skill.source === SUPPORT_WORKER_SOURCE));
}

// What to save to let the agent use the app. It raises to "write" only when that was asked for, and never lowers a level
// (an app already at "write" or "labels" stays; this card never offers "labels", it only keeps it). It keeps every
// other app and account the agent has. Account ids: the one just connected, else every active account of the app.
// `startPercent` (Gmail only) can narrow the share of an account but never widen one the agent already has; when it
// changes nothing, connector_shares is left out so the saved shares stay as they are.
export function readGrant(agent: { provider: string; connector_scopes?: Scopes | null; connector_account_scopes?: AccountScopes; connector_shares?: Shares | null },
                          app: string, accounts: ComposioAccount[], connectedId?: string | null, startPercent = 100,
                          wanted: "read" | "write" = "read") {
  const current = levelOf(agent.connector_scopes, app);
  const level = wanted === "write" || current === "write" ? "write" : current === "labels" ? current : "read";
  const active = accountsOf(accounts, app).filter((account) => account.status === "ACTIVE").map((account) => account.id);
  // Allowing changes must not also widen which accounts the agent may use.
  const chosen = wanted === "write" ? (agent.connector_account_scopes?.[app] ?? []).filter((id) => active.includes(id)) : [];
  const ids = connectedId ? [connectedId] : chosen.length ? chosen : active;
  let accountScopes: AccountScopes = { ...(agent.connector_account_scopes ?? {}) };
  for (const id of ids) accountScopes = withAccount(accountScopes, app, id, true);
  const scopes = withApp(agent.connector_scopes, app, level);
  let shares: Shares = { ...(agent.connector_shares ?? {}) };
  let narrowed = false;
  if (supportsShare(app) && Number.isInteger(startPercent) && startPercent >= 1 && startPercent < 100) {
    for (const id of ids) {
      const current = shareOf(shares, app, id);
      if (startPercent < current) { shares = withShare(shares, app, id, startPercent); narrowed = true; }
    }
  }
  return {
    connector_scopes: scopesToSend(scopes, agent.provider),
    connector_account_scopes: accountScopesToSend(accountScopes, scopes, agent.provider),
    ...(narrowed ? { connector_shares: sharesToSend(shares, accountScopes, scopes, agent.provider) } : {}),
  };
}

// Remembered per card, so a reload or a second tab never asks the agent to continue twice. Storage can be blocked or
// empty, in which case the card simply offers the Continue button again.
export const resumedKey = (requestId: string) => `app-connection-resumed:${requestId}`;
export function wasResumed(requestId: string, storage?: Pick<Storage, "getItem"> | null): boolean {
  try { return storage?.getItem(resumedKey(requestId)) === "1"; } catch { return false; }
}
export function markResumed(requestId: string, storage?: Pick<Storage, "setItem"> | null): void {
  try { storage?.setItem(resumedKey(requestId), "1"); } catch { /* keep going; the button is the fallback */ }
}

export function continueText(app: string, level: "read" | "write" = "read"): string {
  return `I connected ${appLabel(app)} and allowed you to ${level === "write" ? "make changes there" : "use it"}. Please continue.`;
}

// A setting an agent asked for with request_setting_change. The card, not the agent, makes the change.
export const SETTING_NAMES = ["history_learning", "gmail_drafts", "muapi"] as const;
export type SettingName = (typeof SETTING_NAMES)[number];

export function parseSettingRequest(data: Record<string, unknown>) {
  if (typeof data.request_id !== "string" || !data.request_id || typeof data.setting !== "string"
      || !(SETTING_NAMES as readonly string[]).includes(data.setting)) return null;
  return {
    requestId: data.request_id, setting: data.setting as SettingName,
    reason: typeof data.reason === "string" ? data.reason : "",
    agentId: typeof data.agent_id === "number" ? data.agent_id : 0,
    agentName: typeof data.agent_name === "string" ? data.agent_name : "",
    // The MuAPI card only: what the owner is asked to allow.
    ...(data.setting === "muapi" ? {
      needs: Array.isArray(data.needs) ? data.needs.filter((n): n is string => typeof n === "string") : [],
      tools: Array.isArray(data.tools) ? data.tools.filter((n): n is string => typeof n === "string") : [],
    } : {}),
  };
}

// What each kind of MuAPI access lets an agent do, in the owner's words.
export const MUAPI_NEEDS: Record<string, string> = {
  data: "Research and lookups. Each paid call asks for your approval in chat.",
  media: "Make images, video or audio. Each paid call asks for your approval in chat.",
  posting: "See your connected social accounts and schedule or cancel posts. You approve every post.",
};

export const settingContinueText = (setting: SettingName): string =>
  setting === "history_learning" ? "I turned on learning from my past replies. Please continue."
    : setting === "gmail_drafts" ? "I allowed Gmail drafts. Please save the draft now."
    : setting === "muapi" ? "I connected MuAPI and allowed you to use it. Please continue."
    : "I changed the setting. Please continue.";

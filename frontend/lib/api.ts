import { readCachedPreference, resolveEngineModel } from "./engine-selection.ts";
import { WORKSPACE_OFFLINE_CODE, WORKSPACE_OFFLINE_MESSAGE, isWorkspaceOfflineBody } from "./workspace-offline.ts";
import type { ScreenPickPayload } from "./point.ts";
import type { SlackLinkCode, SlackStatus } from "./slack";
import type { DiscordLinkCode, DiscordStatus } from "./discord";
import type { SkillDoc, SkillPreview, SkillSave, SkillSummary, SkillLearnPreview, SkillLearnSource } from "./skills";
import type { SpendLimits, SpendLimitsChange, SpendOverview, WorkerSpend } from "./spend";
import type { HireReceipt, LatestSuggestion, SuggestGoal, Suggestion, TemplateCatalog, TemplateSkill } from "./templates";
import type { ComposioAccount, ComposioApp, ComposioLink } from "./connected-apps";
import type { AppEventConfig, AppEventStatus, GenericAppEventConfig } from "./app-event";
import type { ShadowReport } from "./shadow-report";
import type { FeedbackBody, FeedbackResult, ShareSuggestion } from "./shadow-feedback";
import type { UndoResult, WorkerLabels } from "./worker-labels";
import type { Ticket, TicketChat, TicketList, TicketSettings, TicketSort, TicketSyncResult, TicketThread } from "./support-tickets";
import type { KnowledgeDraft, KnowledgeEntry, KnowledgeList } from "./knowledge-base";
import type { AccountUpdate, ForgetResult, HistoryAccount, HistoryLearning, Lesson, Lessons } from "./history-learning";
import type { MarketplaceCatalog, MarketplaceConnection, MarketplaceSection, MarketplaceTool } from "./marketplace";
import type { CustomMcpConnection, CustomMcpDraft, CustomMcpTool } from "./custom-mcp";
import type { ServiceAudit, ServiceCandidate, ServiceKind, ServicePreset, ServiceProvider, ServiceResource } from "./agent-services";
export const API_BASE =
  process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://localhost:8000/api/v1";

export function isLocalApiEndpoint(): boolean {
  try {
    const hostname = new URL(API_BASE).hostname.toLowerCase();
    return hostname === "localhost" || hostname.endsWith(".localhost") || hostname.startsWith("127.") || hostname === "[::1]";
  } catch {
    return false;
  }
}

class ApiError extends Error {
  status: number;
  // The backend's machine-readable cause when it gives one (for example
  // "turn_running"); null otherwise.
  code: string | null;
  // The error's own object when it has extra fields (for example summary and confirmation on a page's needs_approval);
  // null otherwise.
  detail: Record<string, unknown> | null;

  constructor(status: number, message: string, code: string | null = null, detail: Record<string, unknown> | null = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

// The desktop app's backend answers every request that lacks its launch token with
// this code: the page was opened somewhere other than the app's own window.
export function isLaunchTokenMissing(err: unknown): boolean {
  return err instanceof ApiError && err.code === "launch_token_required";
}

function formatErrorDetail(detail: unknown, fallback: string): string {
  if (typeof detail === "string") return detail;
  if (detail && typeof detail === "object" && !Array.isArray(detail)) {
    // {"error_code": ..., "message": ...}, the shape of errors a client acts on.
    const message = (detail as { message?: unknown }).message;
    return typeof message === "string" && message ? message : fallback;
  }
  if (!Array.isArray(detail)) return fallback;
  const messages = detail.flatMap((issue: unknown) => {
    if (!issue || typeof issue !== "object" || !("msg" in issue) || typeof issue.msg !== "string") {
      return [];
    }
    const location = "loc" in issue && Array.isArray(issue.loc) ? issue.loc.join(".") : "";
    return [location ? `${location}: ${issue.msg}` : issue.msg];
  });
  return messages.join("; ") || fallback;
}

// --- Server-sent events (live local runs) ---
// Reads them from a fetch() body; EventSource is not used because it cannot
// report an HTTP error status.

export type RunEvent = {
  run_id: number;
  seq: number;
  type: string;
  data: Record<string, unknown>;
  ts: string;
};

// What every stream frame has in common: the parser checks nothing else.
export type StreamEnvelope = { type: string; data: Record<string, unknown> };

function parseBlock<T extends StreamEnvelope>(block: string): T | null {
  const data: string[] = [];
  for (const line of block.split("\n")) {
    if (line === "" || line.startsWith(":")) continue; // blank or keep-alive comment
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") data.push(value);
  }
  if (data.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(data.join("\n"));
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof (parsed as StreamEnvelope).type === "string" &&
      (parsed as StreamEnvelope).data &&
      typeof (parsed as StreamEnvelope).data === "object"
    ) {
      return parsed as T;
    }
  } catch {
    // a frame that is not valid JSON is skipped, not fatal
  }
  return null;
}

// Feed it decoded text in any chunking (a frame, half a frame, "\r\n" split
// across chunks); it calls onEvent once per complete frame.
export function createSseParser<T extends StreamEnvelope = RunEvent>(onEvent: (event: T) => void) {
  let buffer = "";
  return {
    push(chunk: string) {
      buffer = (buffer + chunk).replace(/\r\n/g, "\n");
      // A trailing "\r" may be the first half of "\r\n": keep it for later.
      const heldBack = buffer.endsWith("\r") ? "\r" : "";
      if (heldBack) buffer = buffer.slice(0, -1);
      buffer = buffer.replace(/\r/g, "\n");
      const blocks = buffer.split("\n\n");
      buffer = (blocks.pop() ?? "") + heldBack;
      for (const block of blocks) {
        const event = parseBlock<T>(block);
        if (event) onEvent(event);
      }
    },
  };
}

// --- Owner session (docs/AUTH.md) ---
// The session itself is an HttpOnly cookie the page never sees. Writes carry
// the CSRF token the server returned with the session; it lives in memory only.
let csrfToken: string | null = null;
let onSignedOut: (() => void) | null = null;

export function setCsrfToken(token: string | null) {
  csrfToken = token;
}

// Called when the server says this browser is not (or no longer) signed in.
export function setSignedOutHandler(handler: (() => void) | null) {
  onSignedOut = handler;
}

export function isSignedOutError(err: unknown): boolean {
  return err instanceof ApiError && (err.code === "auth_required" || err.code === "session_invalid" || err.code === "account_sign_in_required");
}

function authHeaders(method: string | undefined): Record<string, string> {
  const safe = !method || ["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase());
  return !safe && csrfToken ? { "X-CSRF-Token": csrfToken } : {};
}

export type ShadowReportResponse = ShadowReport;
export type ShadowFeedbackBody = FeedbackBody;
export type ShadowFeedbackResult = FeedbackResult;
export type ShareSuggestionResponse = ShareSuggestion;
export type WorkerLabelsResponse = WorkerLabels;
export type WorkerLabelsUndoResponse = UndoResult;
export type TicketListResponse = TicketList;
export type TicketSyncResponse = TicketSyncResult;
export type TicketChatResponse = TicketChat;
export type TicketResponse = Ticket;
export type HistoryLearningResponse = HistoryLearning;
export type HistoryAccountResponse = HistoryAccount;
export type LessonsResponse = Lessons;
export type LessonResponse = Lesson;
export type HistoryForgetResponse = ForgetResult;

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    credentials: "include",
    headers: { "Content-Type": "application/json", ...authHeaders(init?.method), ...(init?.headers ?? {}) },
  });

  if (!res.ok) {
    let detail = res.statusText;
    let code: string | null = null;
    let extra: Record<string, unknown> | null = null;
    try {
      const body = await res.json();
      if (body?.detail && typeof body.detail === "object" && !Array.isArray(body.detail)) extra = body.detail;
      detail = formatErrorDetail(body?.detail, detail);
      if (typeof body?.detail?.error_code === "string") code = body.detail.error_code;
      if (isWorkspaceOfflineBody(body)) {
        code = WORKSPACE_OFFLINE_CODE;
        detail = WORKSPACE_OFFLINE_MESSAGE;
      }
    } catch {
      // response body wasn't JSON — fall back to statusText
    }
    const error = new ApiError(res.status, detail, code, extra);
    if (res.status === 401 && isSignedOutError(error)) onSignedOut?.();
    throw error;
  }

  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

// For a body that is not JSON (a CSV export). Errors are read like request()'s.
async function requestText(path: string): Promise<string> {
  const res = await fetch(`${API_BASE}${path}`, { credentials: "include" });
  if (!res.ok) {
    let detail = res.statusText;
    let code: string | null = null;
    try {
      const body = await res.json();
      detail = formatErrorDetail(body?.detail, detail);
      if (typeof body?.detail?.error_code === "string") code = body.detail.error_code;
      if (isWorkspaceOfflineBody(body)) {
        code = WORKSPACE_OFFLINE_CODE;
        detail = WORKSPACE_OFFLINE_MESSAGE;
      }
    } catch {
      // not JSON
    }
    throw new ApiError(res.status, detail, code);
  }
  return res.text();
}

export type DecisionEvent =
  | "shown"
  | "allowed"
  | "denied"
  | "auto_allowed"
  | "expired"
  | "cancelled"
  | "undone";

export type DecisionFilter = {
  limit?: number;
  // The page cursor: `next_before` of the previous page.
  before?: string | null;
  event?: DecisionEvent | null;
  thread_id?: number | null;
};

export function decisionQuery(filter: DecisionFilter): string {
  const params = new URLSearchParams();
  if (filter.limit != null) params.set("limit", String(filter.limit));
  if (filter.before) params.set("before", filter.before);
  if (filter.event) params.set("event", filter.event);
  if (filter.thread_id != null) params.set("thread_id", String(filter.thread_id));
  const query = params.toString();
  return query ? `?${query}` : "";
}

// One line of the decision log. Never the call's full input: `summary` is one
// line with secrets removed.
export type DecisionEntry = {
  id: string;
  at: string;
  event: DecisionEvent;
  thread_id: number | null;
  turn_id: number | null;
  approval_id: string | null;
  tool: string | null;
  kind: string | null;
  summary: string | null;
  // user | saved_rule | timeout | provider
  source: string | null;
  rule: string | null;
  remembered: boolean | null;
  mode?: string | null;
};

export type DecisionsPage = { items: DecisionEntry[]; next_before: string | null };

export type ApprovalRule = {
  id: number;
  match: "exact" | "prefix";
  command: string;
  // null: applies in every folder.
  workspace: string | null;
  created_at: string;
};

export type ApprovalRuleInput = {
  match: "exact" | "prefix";
  command: string;
  workspace?: string | null;
};

export type ApprovalAnswer = {
  status: string;
  decision: "allow" | "deny";
  rule_id?: number | null;
  remember_error?: string | null;
};

export type SentinelIssue = {
  sig: string;
  kind: "tool_error" | "retry_loop" | "repeated_denial" | "turn_failure";
  // Normalized: paths, numbers, ids and quoted text replaced. Never raw output.
  title: string;
  severity: "high" | "medium" | "low";
  tool: string | null;
  thread_id: number | null;
  turn_id: number | null;
  count: number;
  first_at: string;
  last_at: string;
  evidence: { source: string; id: string | number };
};

export type SentinelReport = {
  since: string;
  scanned_events: number;
  scanned_decisions: number;
  issues: SentinelIssue[];
};

export type LinkCode = {
  code: string;
  expires_at: string;
  bot_username: string | null;
};

export type LinkStatus = {
  status: "pending" | "claimed" | "expired";
  user_id: string | null;
};

export type Sandbox = {
  box_id: string;
  state: string | null;
  machine_type: string | null;
  user_id: string | null;
  ttl_seconds: number | null;
  expires_at: string | null;
  is_active: boolean | null;
};

export type AuthStatus = { connected: boolean };

export type Schedule = {
  id: number;
  user_id: string;
  provider: string;
  box_id: string;
  prompt_text: string;
  cron_expression: string;
  timezone: string;
  is_active: boolean;
  next_run_at: string;
  last_run_at: string | null;
  last_error: string | null;
  consecutive_failures: number;
  paused_reason: string | null;
  created_at: string;
  updated_at: string;
};

export type DeviceLogin = { url: string; code: string };

export type Task = {
  id: number;
  user_id: string;
  provider: string;
  box_id: string;
  prompt_text: string;
  status:
    | "queued"
    | "starting"
    | "pending"
    | "running"
    | "waiting_approval"
    | "succeeded"
    | "failed";
  prompt_id: string | null;
  session_id: string | null;
  schedule_id: number | null;
  scheduled_for: string | null;
  result: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
};

export type LocalStatus = {
  // LOCAL_EXECUTION_ENABLED on the backend.
  enabled: boolean;
  // Enabled, allowed for this browser, and the Claude CLI is installed and signed in.
  available: boolean;
  reason: string | null;
  cli_version: string | null;
  // LOCAL_TOOLS_ENABLED: Claude may use tools, each call waiting for Allow/Deny.
  // Absent on a backend older than this feature, which means chat only.
  tools_enabled?: boolean;
};

// A tool call local Claude is waiting for a person to allow or deny.
export type LocalApproval = {
  id: string;
  task_id: number;
  tool: string;
  // One line naming what the call acts on (a command, a file path).
  summary: string;
  // The exact input the tool will run with if allowed.
  input: Record<string, unknown>;
  created_at: string;
};

export type Providers = {
  // Boat sandboxes: needs BOAT_API_KEY on the backend. `reason` says why it is off.
  boat: { enabled: boolean; reason: string | null };
};

export type PermissionAsk = {
  id: number;
  task_id: number;
  user_id: string;
  bucket: string;
  connector: string | null;
  tool: string | null;
  status: "pending" | "answered" | "expired";
  decision: "allow" | "deny" | null;
  created_at: string;
  answered_at: string | null;
};

export type AgentDraft = { name: string; title: string; instructions: string; source: "model" | "fallback" };

export type ApprovalMode = "ask" | "accept_edits" | "approve_for_me" | "plan" | "full_access";

// An agent's own isolated machine (a Docker container) where its turns run
// their commands and file edits. Older backends never send these fields.
export type ComputerNetwork = "none" | "default";

export type ControlSnapshot = { held: boolean; since: number | null; viewers: number };
export type TakeControl = ControlSnapshot & { owned: boolean; lease_id?: string; ticket?: string };
export function browserViewerUrl(agentId: number, ticket: string, pageUrl: string): string {
  const url = new URL(`${API_BASE}/agents/${agentId}/browser/viewer`, pageUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("ticket", ticket);
  return url.toString();
}

export function desktopViewerUrl(id: number, ticket: string, pageUrl: string): string {
  const url = new URL(`${API_BASE}/computers/${id}/viewer`, pageUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("ticket", ticket);
  return url.toString();
}

export function browserDownloadUrl(agentId: number, guid: string, fileName: string): string {
  return `${API_BASE}/agents/${agentId}/browser/downloads/${encodeURIComponent(guid)}?name=${encodeURIComponent(fileName)}`;
}

export type BrowserProfileMode = "persistent" | "guest";
export type BrowserProfileInfo = { mode: BrowserProfileMode; running: boolean; shared: boolean };

export type ComputerKind = "shell" | "desktop";

export type ComputerSummary = {
  kind?: ComputerKind;
  id: number;
  provider: string;
  name: string;
  image: string;
  network: ComputerNetwork;
  // missing | creating | running | stopped | error | deleting
  state: string;
};

export type ComputerHealth = {
  provider: string;
  available: boolean;
  version: string | null;
  error: string | null;
  hosted?: boolean;
  browser_local?: boolean;
};

export type ComputerLastCommand = {
  tool: string | null;
  subject: string | null;
  exit_code: number | null;
  timed_out: boolean;
  output: string;
  at: string | null;
};

export type Computer = ComputerSummary & {
  agent_id: number;
  image_pinned: boolean;
  image_id: string | null;
  cpus: number;
  memory_mb: number;
  pids_limit: number;
  idle_minutes: number;
  auto_start: boolean;
  browser_enabled: boolean;
  // What Docker reports now; null when it was not asked or cannot be reached.
  live_state: string | null;
  needs_recreate: boolean;
  problem: string | null;
  last_error: string | null;
  workspace_path: string | null;
  guest_workspace: string;
  container_id: string | null;
  busy: boolean;
  screen_busy?: boolean;
  last_used_at: string | null;
  last_command: ComputerLastCommand | null;
  health: ComputerHealth | null;
};

export type ComputerSettings = {
  image?: string;
  cpus?: number;
  memory_mb?: number;
  pids_limit?: number;
  network?: ComputerNetwork;
  idle_minutes?: number;
  auto_start?: boolean;
  browser_enabled?: boolean;
};

// A named agent: instructions, model, workspace and how much it asks first.
// Conversations started with it keep using it.
export type ClaudeAccount = { id: string; label: string; created_at: string | null };

export type OutboundPolicy = "ask" | "allow";
export type ReplyStyle = "default" | "conversational";
export type ToolScope = { allow?: string[]; deny?: string[] } | null;
export type AgentWorksOn = "auto" | "cloud" | "private" | "local" | "browser" | "off";
export type CheckWorkConfig = { enabled: boolean; checker_agent_id: number | null } | null;

export type AgentOverview = {
  agent_id: number;
  who: {
    name: string;
    title: string | null;
    description: string | null;
    instructions_lead: string | null;
  };
  setup: { id: string; label: string; done: boolean; section: string }[];
  summary: {
    provider: string;
    provider_label: string;
    model: string | null;
    effort: string | null;
    approval_mode: ApprovalMode;
    workspace_path: string | null;
    memory_enabled: boolean;
    skills_count: number;
    apps_count: number;
    routines_count: number;
    revisions_count: number;
  };
};

export type AgentPromptPreview = {
  sections: { id: string; label: string; text: string; bytes: number }[];
  total_bytes: number;
  approx_tokens: number;
  note: string;
};

export type AgentFolder = {
  id: string;
  name: string;
  emoji?: string | null;
};

export type Agent = {
  id: number;
  name: string;
  // A short role line and a longer description; neither is sent to Claude.
  title?: string | null;
  description?: string | null;
  instructions: string | null;
  provider: string;
  model: string | null;
  effort?: string | null;
  workspace_path: string | null;
  approval_mode: ApprovalMode;
  pinned?: boolean;
  section?: string | null;
  sidebar_order?: number;
  main_thread_id?: number | null;
  folders?: AgentFolder[];
  // Off: the agent's notes (MEMORY.md) are not loaded into its conversations.
  memory_enabled?: boolean;
  // Off: no notes or earlier conversations are recalled before a turn.
  recall_enabled?: boolean;
  // Derived by the server: the agent has a Customer support skill. Decides whether the Tickets tab is offered.
  is_support_worker?: boolean;
  // Connected apps (Composio) the agent may read, {app: "read"}; null for none.
  connector_scopes?: Record<string, string> | null;
  // Exact connected accounts this agent may use, keyed by Composio app slug.
  connector_account_scopes?: Record<string, string[]>;
  // The share of a mailbox it may see, {app: {accountId: {percent, pins}}}; no entry means all mail. Never a seed.
  connector_shares?: Record<string, Record<string, { percent: number; pins?: string[] }>>;
  // Off: no quick model call files facts noticed in its conversations.
  memory_upkeep?: boolean;
  compaction_summary?: boolean;
  use_helper?: boolean;
  coding_tools?: boolean;
  // Another engine (and model) a turn moves to when this agent's engine
  // refuses it for a limit before starting on it (docs/ENGINES.md).
  fallback_provider?: string | null;
  fallback_model?: string | null;
  // A named Claude account id; null or missing is the default account.
  claude_account?: string | null;
  tool_scope?: ToolScope;
  tools_off?: string[];
  works_on?: AgentWorksOn;
  outbound_policy?: OutboundPolicy;
  reply_style?: ReplyStyle;
  check_work?: CheckWorkConfig;
  cache_keep_warm?: boolean | null;
  team_id?: number | null;
  delegation_enabled?: boolean;
  is_department_lead?: boolean;
  managed_sections?: string[] | null;
  auto_continue?: boolean;
  archived_at: string | null;
  created_at?: string;
  updated_at?: string;
  // Its computer, when it has one; its turns then run their tools there.
  computer_id?: number | null;
  computer?: ComputerSummary | null;
};

export type AgentMigrationFileProfilePreview = {
  key: string;
  name: string;
  title: string | null;
  document: Record<string, unknown>;
  skipped: string[];
  redacted: string[];
};

export type AgentMigrationFilePreview = {
  format: "suparagent.agent-migration";
  version: number;
  source: "grok" | "hermes";
  profiles: AgentMigrationFileProfilePreview[];
  skipped: string[];
};

export type OpenBotDatabaseProfilePreview = {
  key: string;
  name: string;
  title: string;
  instructions: string;
  document: Record<string, unknown>;
};

export type OpenBotDatabasePreview = {
  schema_version: number;
  profiles: OpenBotDatabaseProfilePreview[];
};

export type AgentInput = {
  make_lead?: boolean;
  name: string;
  title?: string | null;
  description?: string | null;
  instructions?: string;
  provider?: string;
  model?: string | null;
  effort?: string | null;
  workspace_path?: string | null;
  approval_mode?: ApprovalMode;
  pinned?: boolean;
  section?: string | null;
  sidebar_order?: number;
  main_thread_id?: number | null;
  folders?: AgentFolder[];
  memory_enabled?: boolean;
  recall_enabled?: boolean;
  memory_upkeep?: boolean;
  compaction_summary?: boolean;
  use_helper?: boolean;
  coding_tools?: boolean;
  fallback_provider?: string | null;
  fallback_model?: string | null;
  // A named Claude account id; null or missing is the default account.
  claude_account?: string | null;
  tool_scope?: ToolScope;
  tools_off?: string[];
  works_on?: AgentWorksOn;
  outbound_policy?: OutboundPolicy;
  reply_style?: ReplyStyle;
  check_work?: CheckWorkConfig;
  cache_keep_warm?: boolean | null;
  is_department_lead?: boolean;
  managed_sections?: string[] | null;
  auto_continue?: boolean;
  // Update only: connected apps this agent may read, {app: "read"}; null or {} for none.
  connector_scopes?: Record<string, string> | null;
  // Update only: exact connected account IDs this agent may use, keyed by app.
  connector_account_scopes?: Record<string, string[]>;
  // Update only: the share of a mailbox it may see per account ({gmail: {accountId: {percent}}}); omit to leave it unchanged.
  connector_shares?: Record<string, Record<string, { percent: number; pins?: string[] }>>;
  // Create only: the first contents of the agent's notes.
  starter_notes?: string | null;
};

export type EngineModel = {
  id: string;
  label: string;
  default: boolean;
  default_reasoning_effort?: string | null;
  supported_reasoning_efforts?: string[];
  reasoning_effort_configurable?: boolean;
};
export type EngineConfigField = {
  name: keyof EngineConfigInput;
  label: string;
  kind?: "text" | "secret" | "url";
  required?: boolean;
  advanced?: boolean;
  placeholder?: string | null;
  help?: string | null;
};
export type Engine = {
  id: string;
  label: string;
  kind: "cli" | "acp" | "api";
  installed: boolean;
  version: string | null;
  signed_in: boolean | null;
  available: boolean;
  reason: string | null;
  models: EngineModel[];
  default_model: string | null;
  custom_models: boolean;
  capabilities: { tools: boolean; approvals: boolean; mcp: boolean; images: boolean; resume: boolean; computers: boolean; steering?: boolean };
  configurable: boolean;
  can_write_text?: boolean;
  config: Record<string, unknown> | null;
  preset?: boolean;
  setup?: { managed_install?: boolean; install?: string | null; sign_in?: string | null; docs_url?: string | null; credential?: string; notes?: string[] } | null;
  config_fields?: EngineConfigField[];
  // Set while the engine refuses turns for a usage or rate limit or no credits.
  limit?: EngineLimit | null;
};
export type EnginePreference = {
  provider: string | null;
  model: string | null;
  effort?: string | null;
};
export type EngineLimit = {
  kind: "usage_limit" | "rate_limit" | "credits";
  resets_at: string | null;
  since: string;
  message: string;
};
export type EngineUsageWindow = {
  name: string;
  left_percent: number;
  used_percent: number;
  resets_at: string | null;
};
export type EngineUsageReport = {
  engine: string;
  name: string;
  user_email?: string | null;
  checked_at: number;
  windows: EngineUsageWindow[];
  primary_left_percent: number;
  tone: "fine" | "near" | "out";
};
export type EngineConfigInput = {
  command?: string;
  label?: string;
  base_url?: string;
  model?: string;
  api_key?: string;
  clear_api_key?: boolean;
  context_tokens?: number;
};

export type ComposioStatus = { configured: boolean; apps: ComposioApp[] };
export type { CatalogApp as ComposioCatalogApp, CatalogPage as ComposioCatalogPage, CatalogTool as ComposioCatalogTool } from "./apps-catalog";

export type CodexLoginOperation = {
  id: string;
  phase: "running" | "succeeded" | "failed" | "expired" | "cancelled";
  authorization_url?: string;
  user_code?: string;
  error?: string;
};

export type ClaudeLoginOperation = Omit<CodexLoginOperation, "user_code"> & { code_sent?: boolean };

export type VersionInfo = {
  current_version: string;
  commit?: string | null;
  latest_version?: string | null;
  update_available: boolean;
  install_kind: "docker" | "service" | "git" | "source";
  update_command: string;
  release_notes_url: string;
};

export type GoogleSetupOperation = {
  id: string;
  kind: "install" | "sign_in" | "models";
  phase: "running" | "succeeded" | "failed" | "cancelled";
  authorization_url: string | null;
  error: string | null;
  progress?: number | null;
  detail?: string | null;
};

// Topic notes (memory/<topic>.md), the journal and proposed notes (docs/MEMORY.md).
export type TopicInfo = { name: string; title: string | null; aliases: string[]; bytes: number; modified_at: string };
export type TopicList = { topics: TopicInfo[]; max_topics: number; max_bytes: number; folder: string };
export type TopicDoc = {
  name: string;
  path: string;
  text: string;
  // Send back as expected_hash; a note not created yet has the hash of "".
  hash: string;
  bytes: number;
  exists: boolean;
  redacted: number;
};
export type MemoryJournalRow = {
  id: string;
  at: string;
  path: string;
  actor: string;
  // For upkeep rows, the step that wrote it.
  via?: string | null;
  kind: "created" | "edited" | "deleted";
  before_hash: string | null;
  after_hash: string | null;
  diff: string;
  added: number;
  removed: number;
  can_undo: boolean;
  reason: string | null;
};
export type MemoryJournalVia = "capture" | "tidy" | "organize";
export type TidyReport = {
  at: number;
  expired: number;
  duplicates: number;
  superseded: number;
  deferred: number;
  organized: number;
  note: string | null;
};
export type CaptureReport = { at: number; added: number; topics: number; about_me?: number; note: string | null; via?: "engine" | "helper" | null };
export type MemoryUpkeepStatus = {
  enabled: boolean;
  engine_can_call: boolean;
  engine?: string;
  quiet_seconds: number;
  last_capture: CaptureReport | null;
  last_tidy: TidyReport | null;
  tidy_hour: number;
  helper_model?: string | null;
  // The helper model (docs/MEMORY.md): another engine that writes the texts this agent's own engine cannot.
  helper?: { engine: string; label: string; model: string | null; source: "environment" | "settings"; usable: boolean } | null;
  // True when the helper is in use for this agent now (its own engine has no quick call, the agent allows it).
  helper_used?: boolean;
};
// Installation-wide: the same for every agent.
export type MemorySettings = {
  learn_from_rooms: boolean;
  // Keep recent Claude and Codex chats cached with a tiny message every few minutes (off by default).
  keep_cache_warm?: boolean;
  tidy_hour: number;
  helper_models: Record<string, string>;
  // The saved helper, and the one in force (the environment can set or switch it off).
  helper?: { engine: string; model: string } | null;
  helper_active?: { engine: string; model: string | null; source: "environment" | "settings" } | null;
};
export type LearnedFact = { id: string; text: string; line: string; agent_id: number | null; agent_name: string; at: number };
// The workspace's business profile: one short note per field that every agent reads and only the person writes.
export type BusinessProfile = {
  fields: Record<string, string>;
  hash: string;
  limits: Record<string, number>;
  labels: Record<string, string>;
  updated_at: number;
  empty: boolean;
};
// A change a worker suggested to one profile field. It waits for the person; nothing is applied until they accept.
export type ProfileProposal = {
  id: string;
  field: string;
  label: string;
  text: string;
  reason: string;
  agent_id: number | null;
  agent_name: string;
  // What the field said when the suggestion was made.
  base_text: string;
  created_at: number;
};
export type ProfileProposals = { items: ProfileProposal[]; max_pending: number };
export type AboutMe = { text: string; hash: string; learned: LearnedFact[]; max_chars: number; redacted?: number };
export type MemoryProposal = {
  id: string;
  at: string;
  text: string;
  line: string;
  target: string;
  thread_id: number | null;
  thread_title: string | null;
  turn_id: number | null;
};

// An agent's notes and how much of them loads into each turn.
export type AgentMemory = {
  path: string;
  text: string;
  // Send back as expected_hash so a save never overwrites the agent's own edit.
  hash: string;
  lines: number;
  bytes: number;
  loaded_lines: number;
  loaded_bytes: number;
  truncated: boolean;
  max_lines: number;
  max_bytes: number;
  enabled: boolean;
  // Entries past their `until` day: not loaded, still in the file (and their lines).
  expired?: number;
  expired_lines?: number;
  // After a save: how many things that looked like secrets were replaced.
  redacted: number;
};

// One agent as a portable file. `redacted` names the parts where something that
// looked like a secret was replaced.
export type AgentExport = {
  file_name: string;
  document: Record<string, unknown>;
  redacted: string[];
  // Topic notes left out because the file would be too large.
  skipped?: string[];
};

export type Thread = {
  id: number;
  kind?: string;
  // Present once the backend supports named agents; null for a plain chat.
  agent_id?: number | null;
  title: string | null;
  provider: string;
  model: string | null;
  effort?: string | null;
  // The folder Claude works in; saved command rules can be tied to it.
  workspace_path?: string | null;
  // The conversation this one was branched from (edit and resend), if any.
  branched_from_thread_id?: number | null;
  // The computer this conversation's tools run in (its agent's), or null.
  computer?: ComputerSummary | null;
  // new | active | broken | none. "broken": the Claude session cannot be found
  // and must be reset before the thread takes another message.
  session_state: string;
  last_seq: number;
  last_read_seq?: number;
  pinned?: boolean;
  folder_id?: string | null;
  closed_at?: string | null;
  snoozed_until?: string | null;
  team_id?: number | null;
  delegation_enabled?: boolean;
  is_department_lead?: boolean;
  managed_sections?: string[] | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
  is_working?: boolean;
  is_waiting?: boolean;
  waiting_kind?: string | null;
  pending_approvals_count?: number;
  waiting_for_teammates?: boolean;
  open_asks_count?: number;
  has_unread?: boolean;
  active_turn_started_at?: string | null;
};

export type ThreadTurn = {
  id: number;
  seq: number;
  prompt_text: string;
  // running | succeeded | failed | cancelled | interrupted
  status: string;
  error_code: string | null;
  error: string | null;
  result: string | null;
  model: string | null;
  usage: Record<string, unknown> | null;
  started_at: string;
  finished_at: string | null;
};

export type ThreadDetail = Thread & {
  turns: ThreadTurn[];
  active_turn_id: number | null;
};

export type MeetingAction = { text: string; owner: string | null };
export type Meeting = {
  stopping: boolean;
  id: string;
  thread_id: number;
  provider: "meet";
  title: string;
  url: string;
  state: "scheduled" | "queued" | "joining" | "authenticating" | "waiting" | "live" | "ended" | "failed" | "cancelled";
  join_at: string | null;
  reply_name: string | null;
  recap_status: "pending" | "running" | "ready" | "failed" | null;
  transcript_path: string | null;
  recap: { summary: string; actions: MeetingAction[] } | null;
  failure: string | null;
  created_at: string;
  ended_at: string | null;
};

// One frame of a thread's stream. Stored events have a seq and a timestamp;
// typing frames (text.delta) and runtime.status have neither.
export type ThreadEvent = {
  thread_id: number;
  seq?: number;
  type: string;
  turn_id?: number | null;
  data: Record<string, unknown>;
  ts?: string;
};

// A GET that returns server-sent events. No Content-Type header: it is a plain
// GET and stays a simple cross-origin request (Last-Event-ID, when given, is
// the only extra header). Resolves when the stream ends for any reason; a
// dropped connection rejects, it is never a success.
async function readEventStream<T extends StreamEnvelope>(
  path: string,
  extraHeaders: Record<string, string>,
  onEvent: (event: T) => void,
  signal?: AbortSignal,
  onOpen?: () => void
): Promise<void> {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { Accept: "text/event-stream", ...extraHeaders },
    credentials: "include",
    signal,
  });
  if (!res.ok || !res.body) {
    // The hosted router names its own cause at the top level of the body ({"error": "sandbox_unreachable"}).
    let code: string | null = null;
    try {
      const body = await res.json();
      if (typeof body?.error === "string") code = body.error;
      else if (typeof body?.detail?.error_code === "string") code = body.detail.error_code;
    } catch {
      // not JSON
    }
    throw new ApiError(res.status, res.statusText || "Could not open the live stream", code);
  }
  onOpen?.();
  const parser = createSseParser<T>(onEvent);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parser.push(decoder.decode(value, { stream: true }));
  }
  parser.push(decoder.decode());
}

export type ApplicationSetting = {
  key: string;
  value: unknown;
  effective_value: unknown;
  source: "database" | "default" | "environment";
  default: unknown;
  applies: "immediate" | "next_run" | "restart";
  sensitive: boolean;
  version: number;
  error: string | null;
  resolved_path?: string | null;
};

export type DesktopSettings = {
  settings: ApplicationSetting[];
  storage: Record<string, string>;
};

// --- Routines (docs/ROUTINES.md) ---

export type ScheduleKind = "cron" | "weekdays" | "interval" | "once" | "manual" | "limit_reset";
export type RoutineRunTrigger = "schedule" | "manual" | "webhook" | "app_event" | "startup" | "limit_reset" | "retry";
export type RoutineRunState =
  | "queued"
  | "running"
  | "needs_input"
  | "completed"
  | "failed"
  | "missed"
  | "skipped"
  | "interrupted"
  | "cancelled";

export type RoutineRun = {
  id: number;
  routine_id: number;
  trigger: RoutineRunTrigger;
  state: RoutineRunState;
  scheduled_for: string | null;
  prompt?: string | null;
  thread_id: number | null;
  turn_id: number | null;
  outcome?: "no_change" | "report" | "unknown" | "source_failed" | "failed" | "interrupted" | "partial" | null;
  outcome_details?: Record<string, unknown> | null;
  result: string | null;
  error: string | null;
  waiting_since: string | null;
  waited_seconds: number;
  attempt: number;
  retry_of: number | null;
  seen_at?: string | null;
  trigger_payload?: Record<string, unknown> | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
};

// A routine run paused on questions, for the agent's own chat. Answer through
// answerThreadApproval with thread_id.
export type WaitingRoutineRun = {
  run_id: number;
  routine_id: number;
  routine_name: string;
  thread_id: number;
  waiting_since: string | null;
  approval_timeout_minutes: number;
  approvals: { id: string; tool: string; summary: string | null; kind: string | null; input: Record<string, unknown>; created_at: string }[];
};

// Routine connector grants are exact read tools, each bound to one connected account.
export type ConnectedAppGrant = { tool: string; account_id: string };
export type RoutineAppAction = {
  id: number;
  tool: string;
  account_id: string;
  status: string;
  code: string | null;
  result: Record<string, unknown> | null;
  created_at: string;
};

export type RoutineQuietWindow = { from?: string; to?: string; start?: string; end?: string };

export type Routine = {
  id: number;
  agent_id: number;
  name: string;
  prompt: string;
  schedule_kind: ScheduleKind;
  schedule_spec: Record<string, unknown>;
  timezone: string;
  duration_minutes?: number;
  computer?: "local" | "vm" | "cloud" | "browser" | string | null;
  model_override?: string | null;
  effort_override?: string | null;
  same_conversation?: boolean;
  results_thread_id?: number | null;
  delivery_mode?: "run" | "post" | string;
  group_id?: number | null;
  overlap_policy?: "skip" | "queue" | string;
  run_on_startup?: boolean;
  max_runs?: number | null;
  expires_at?: string | null;
  quiet_window?: RoutineQuietWindow | null;
  paused: boolean;
  paused_reason: string | null;
  next_run_at: string | null;
  run_limit_minutes: number;
  approval_mode: ApprovalMode;
  approval_timeout_minutes: number;
  catch_up_minutes: number;
  quiet_reporting?: boolean;
  retry_limit: number;
  retry_delay_minutes: number;
  last_run_at: string | null;
  created_at: string;
  updated_at: string;
  summary: string;
  status?: "on" | "off" | "done";
  next_dates: string[];
  webhook_enabled: boolean;
  webhook_hmac_enabled?: boolean;
  webhook_path?: string | null;
  webhook_event_types?: string[];
  webhook_payload_filter?: Record<string, unknown> | null;
  webhook_max_pending?: number;
  webhook_delivery_count?: number;
  failure_streak?: number;
  skipped_runs?: number;
  last_skipped_at?: string | null;
  latest_run: RoutineRun | null;
  connected_app_grants: ConnectedAppGrant[];
  uninterrupted_access: boolean;
  never_wait?: boolean;
  // Optional app-event trigger and live health metrics.
  app_event?: AppEventConfig | GenericAppEventConfig | null;
  app_event_status?: AppEventStatus | null;
};

export type RoutineInput = {
  agent_id: number;
  name: string;
  prompt: string;
  schedule_kind: ScheduleKind;
  schedule_spec: Record<string, unknown>;
  timezone: string;
  duration_minutes?: number;
  computer?: "local" | "vm" | "cloud" | "browser" | null;
  model_override?: string | null;
  effort_override?: string | null;
  same_conversation?: boolean;
  results_thread_id?: number | null;
  delivery_mode?: "run" | "post" | string;
  group_id?: number | null;
  overlap_policy?: "skip" | "queue";
  run_on_startup?: boolean;
  max_runs?: number | null;
  expires_at?: string | null;
  quiet_window?: RoutineQuietWindow | null;
  run_limit_minutes: number;
  approval_mode: ApprovalMode;
  approval_timeout_minutes: number;
  catch_up_minutes: number;
  quiet_reporting?: boolean;
  retry_limit: number;
  retry_delay_minutes: number;
  connected_app_grants: ConnectedAppGrant[];
  uninterrupted_access: boolean;
  never_wait?: boolean;
  webhook_event_types?: string[];
  webhook_payload_filter?: Record<string, string> | null;
  webhook_max_pending?: number;
  // A config turns the trigger on, null removes it, leaving it out keeps what the routine has.
  app_event?: AppEventConfig | GenericAppEventConfig | null;
};

export type SchedulePreview = { summary: string; next_dates: string[] };
export type WebhookSecret = { routine: Routine; secret: string; path: string };
export type WebhookHmacSecret = { routine: Routine; hmac_secret: string };
export type WebhookAttempt = {
  id: number;
  routine_id: number;
  outcome: string;
  status_code: number;
  event_name: string | null;
  delivery_id: string | null;
  preview: string | null;
  reason: string | null;
  run_id: number | null;
  thread_id: number | null;
  created_at: string;
};
export type WebhookTestResult = {
  accepted: boolean;
  run_id: number | null;
};
export type BulkPauseResult = { updated: Routine[]; skipped: { id?: number; routine_id?: number; reason?: string }[] };
export type LimitResetWindow = {
  name: string;
  left_percent: number;
  used_percent: number;
  resets_at: string | null;
};
export type LimitResetEngine = {
  engine: string;
  name: string;
  tone: string | null;
  primary_left_percent: number | null;
  resets_at: string | null;
  due_before_reset: number;
  windows: LimitResetWindow[];
};
export type RoutineStreamEvent = {
  event: string;
  data: Record<string, unknown>;
};
export type RoutineCalendarEvent = {
  id: string;
  kind: "routine" | "run" | "call";
  routine_id?: number | null;
  call_id?: number | null;
  agent_id?: number | null;
  agent_ids?: number[];
  title: string;
  at: string;
  duration_minutes: number;
  paused?: boolean;
  schedule_kind?: string | null;
  trigger_kind?: string | null;
  state: string;
  thread_id: number | null;
  room_id?: number | null;
  work_item_id?: number | null;
};
export type RoutineCalendarResponse = { events: RoutineCalendarEvent[]; warnings: string[] };
export type AppEventReadiness = { can_receive: boolean; public_base: string | null; reason: string | null };
export type AppEventCatalogField = {
  name: string;
  label?: string | null;
  type?: string | null;
  required?: boolean;
  description?: string | null;
  options?: string[];
  default?: unknown;
};
export type AppEventCatalogItem = {
  slug: string;
  name: string;
  description?: string | null;
  toolkit: string;
  app?: string;
  delivery?: "webhook" | "poll" | string | null;
  config_fields?: AppEventCatalogField[];
  config?: Record<string, unknown>;
  payload?: Record<string, unknown>;
};
export type CalendarCall = {
  id: number;
  owner_id?: string;
  name: string;
  description: string;
  agent_ids: number[];
  schedule_kind: "once" | "daily" | "weekdays" | string;
  schedule_spec: Record<string, unknown>;
  timezone: string;
  duration_minutes: number;
  paused: boolean;
  room_id: number | null;
  next_run_at: string | null;
  last_run_at: string | null;
  created_at: string;
  updated_at: string;
};
export type CalendarCallInput = {
  name: string;
  description?: string;
  agent_ids: number[];
  schedule_kind?: "once" | "daily" | "weekdays";
  schedule_spec?: Record<string, unknown>;
  timezone?: string;
  duration_minutes?: number;
  paused?: boolean;
};


export type WorkflowStepPort = "out" | "true" | "false" | "approve" | "reject";
export type WorkflowTargetPortType = "text" | "image" | "file";
export type WorkflowStepEdge = {
  port: WorkflowStepPort;
  target_step_id: string;
  target_port: WorkflowTargetPortType;
};

export type WorkflowStep = {
  id: string;
  name: string;
  type: "action" | "llm" | "agent" | "condition" | "approval" | "end" | "note" | "shape" | "trigger" | "section" | "text";
  trigger_type?: "manual" | "schedule" | "webhook" | "message";
  schedule_kind?: "daily" | "hourly" | "weekly" | "monthly" | "cron";
  schedule_days?: string;
  schedule_time?: string;
  schedule_hours?: number;
  schedule_cron?: string;
  schedule_timezone?: string | null;
  webhook_url?: string;
  webhook_secret?: string;
  message_keyword?: string;
  agent_id?: number;
  prompt?: string;
  text?: string;
  font_size?: string;
  shape?: "rectangle" | "circle" | "diamond" | "triangle" | "inverted" | "oval" | "star";
  tone?: string;
  ink?: string;
  font?: string;
  size?: string | number;
  align?: string;
  bold?: boolean;
  provider?: string | null;
  model?: string | null;
  effort?: string | null;
  system_prompt?: string | null;
  approval_mode?: ApprovalMode;
  next_step_id?: string | null;
  target_port?: "text" | "image" | "file";
  edges?: WorkflowStepEdge[];
  rule?: string | null;
  target?: string;
  operator?: "contains" | "not_contains" | "equals" | "not_equals" | "matches_regex" | "is_empty" | "is_not_empty";
  value?: string;
  if_true?: string;
  if_true_target_port?: "text" | "image" | "file";
  if_false?: string;
  if_false_target_port?: "text" | "image" | "file";
  timeout_minutes?: number;
  on_approve?: string;
  on_approve_target_port?: "text" | "image" | "file";
  on_reject?: string | null;
  on_reject_target_port?: "text" | "image" | "file";
  status?: "completed" | "failed";
  message?: string;
  color?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
};

export type Workflow = {
  id: number;
  owner_id: string;
  name: string;
  description: string | null;
  trigger_type: "manual" | "schedule" | "webhook";
  trigger_spec: Record<string, unknown>;
  steps: WorkflowStep[];
  paused: boolean;
  created_at: string;
  updated_at: string;
};

export type WorkflowRun = {
  id: number;
  workflow_id: number;
  owner_id: string;
  trigger: string;
  status: "running" | "waiting_approval" | "completed" | "failed" | "cancelled";
  current_step_id: string | null;
  context: Record<string, unknown>;
  step_states: Record<string, {
    id: string;
    name: string;
    type: string;
    status: string;
    output?: string;
    error?: string;
    result?: boolean;
    branch?: "yes" | "no";
    branch_taken?: string;
    decision?: string;
    notes?: string;
    prompt?: string;
    message?: string;
    started_at?: string;
    finished_at?: string;
  }>;
  pending_approval: {
    step_id: string;
    name: string;
    prompt: string;
    timeout_minutes: number;
    on_approve?: string;
    on_reject?: string | null;
    requested_at: string;
  } | null;
  error: string | null;
  started_at: string;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
};

export type AppNotification = {
  id: number;
  kind: string;
  title: string;
  body: string | null;
  routine_id: number | null;
  run_id: number | null;
  thread_id: number | null;
  read_at: string | null;
  created_at: string;
};

export type NotificationPreferences = {
  desktop_enabled: boolean;
  notify_needs_you: boolean;
  notify_failures: boolean;
  notify_task_due: boolean;
  notify_turn_completed?: boolean;
  sound_enabled: boolean;
  quiet_hours_enabled?: boolean;
  quiet_hours_start?: string;
  quiet_hours_end?: string;
};

export type {
  DataCard,
  DataChartSpec,
  DataColumn,
  DataColumnStats,
  DataError,
  DataExportFormat,
  DataHistogram,
  DataPage,
  DataPageRequest,
  DataReduction,
  DataRunRequest,
  DataRunResponse,
  DataSheet,
  DataSheetResponse,
  DataSource,
  DataTable,
} from "./data-types";

export const api = {
  speak: (body: { text: string; voice?: string }, signal?: AbortSignal) => requestSpeech(body, signal),
  speechVoices: () => request<import("./speechReplies").SpeechVoices>("/speech/voices"),
  clearSavedSpeech: () => request<{ removed: number }>("/speech/cache", { method: "DELETE" }),
  listImageProviders: () => request<import("./image-gen").ImageProvider[]>("/images/providers"),
  generateImage: (body: { prompt: string; provider?: string; size?: string }) =>
    request<import("./image-gen").GeneratedImage>("/images/generate", { method: "POST", body: JSON.stringify(body) }),
  generatedImageUrl: (imageId: string) => requestBlobUrl(`/images/${encodeURIComponent(imageId)}`),
  setAgentAvatar: (agentId: number, imageId: string) =>
    request<void>(`/agents/${agentId}/avatar`, { method: "PUT", body: JSON.stringify({ image_id: imageId }) }),
  clearAgentAvatar: (agentId: number) => request<void>(`/agents/${agentId}/avatar`, { method: "DELETE" }),
  agentAvatarUrl: (agentId: number) => requestBlobUrl(`/agents/${agentId}/avatar`),
  listAgentRevisions: (agentId: number) => request<import("./agent-history").AgentRevision[]>(`/agents/${agentId}/revisions`),
  restoreAgentRevision: (agentId: number, number: number, expectedRevision: number | null) =>
    request<Agent>(`/agents/${agentId}/revisions/${number}/restore`, {
      method: "POST",
      body: JSON.stringify({ expected_revision: expectedRevision }),
    }),
  listWorkspaceSnapshots: (threadId: number) => request<import("./workspace-undo").WorkspaceSnapshot[]>(`/threads/${threadId}/snapshots`),
  restoreWorkspaceSnapshot: (threadId: number, snapshotId: string) =>
    request<import("./workspace-undo").RestoreResult>(`/threads/${threadId}/snapshots/${encodeURIComponent(snapshotId)}/restore`, { method: "POST" }),
  getVersionInfo: (refresh = false) => request<VersionInfo>(`/version${refresh ? "?refresh=true" : ""}`),
  roomExportUrl: (id: number, format: "md" | "json") => requestBlobUrl(`/rooms/${id}/export?format=${format}`),
  getNeedsYou: () => request<import("./needs-you").NeedsYouSnapshot>("/needs-you?refresh=true"),
  requestTeamLead: (agentId: number) => request<{ id: number; lead_agent_id: number }>("/team/lead", { method: "POST", body: JSON.stringify({ agent_id: agentId }) }),
  getEngines: (refresh = false) => request<Engine[]>(`/engines${refresh ? "?refresh=true" : ""}`),
  getEngine: (engineId: string, refresh = false) =>
    request<Engine>(`/engines/${encodeURIComponent(engineId)}${refresh ? "?refresh=true" : ""}`),
  refreshEngineModels: (engineId: string) =>
    request<Engine>(`/engines/${encodeURIComponent(engineId)}/refresh-models`, {
      method: "POST",
    }),
  getEngineUsageLimits: (engineId: string, refresh = false, account?: string | null) => {
    const params = new URLSearchParams();
    if (refresh) params.set("refresh", "true");
    if (engineId === "claude" && account) params.set("account", account);
    const query = params.toString();
    return request<EngineUsageReport | null>(
      `/engines/${encodeURIComponent(engineId)}/usage-limits${query ? `?${query}` : ""}`,
    );
  },
  getEnginePreference: () => request<EnginePreference>("/engines/preference"),
  setEnginePreference: (preference: EnginePreference) => request<EnginePreference>("/engines/preference", { method: "PUT", body: JSON.stringify(preference) }),
  logoutClaudeEngine: () => request<void>("/engines/claude/logout", { method: "POST" }),
  logoutCodexEngine: () => request<void>("/engines/codex/logout", { method: "POST" }),
  startClaudeEngineLogin: () => request<ClaudeLoginOperation>("/engines/claude/login", { method: "POST" }),
  claudeLoginStatus: (id: string) => request<ClaudeLoginOperation>(`/engines/claude/login/${encodeURIComponent(id)}`),
  completeClaudeLogin: (id: string, code: string) => request<void>(`/engines/claude/login/${encodeURIComponent(id)}/code`, { method: "POST", body: JSON.stringify({ code }) }),
  cancelClaudeLogin: (id: string) => request<void>(`/engines/claude/login/${encodeURIComponent(id)}`, { method: "DELETE" }),
  startCodexLogin: () => request<CodexLoginOperation>("/engines/codex/login", { method: "POST" }),
  codexLoginStatus: (id: string) => request<CodexLoginOperation>(`/engines/codex/login/${encodeURIComponent(id)}`),
  cancelCodexLogin: (id: string) => request<void>(`/engines/codex/login/${encodeURIComponent(id)}`, { method: "DELETE" }),
  startGoogleSetup: (action: "install" | "sign_in" | "models") => request<GoogleSetupOperation>(`/engines/antigravity/setup/${action}`, { method: "POST" }),
  googleSetupStatus: () => request<GoogleSetupOperation | null>("/engines/antigravity/setup/status"),
  cancelGoogleSetup: () => request<void>("/engines/antigravity/setup", { method: "DELETE" }),
  completeGoogleSetup: (operationId: string, callbackUrl: string) => request<void>("/engines/antigravity/callback", { method: "POST", body: JSON.stringify({ operation_id: operationId, callback_url: callbackUrl }) }),
  saveEngineConfig: (engineId: string, config: EngineConfigInput) =>
    request<Engine>(`/engines/${encodeURIComponent(engineId)}/config`, { method: "PUT", body: JSON.stringify(config) }),
  deleteEngineConfig: (engineId: string) => request<void>(`/engines/${encodeURIComponent(engineId)}/config`, { method: "DELETE" }),
  getComposioCatalog: (query: { search?: string; category?: string | null; cursor?: string | null; limit?: number } = {}) => {
    const params = new URLSearchParams();
    if (query.search) params.set("search", query.search);
    if (query.category) params.set("category", query.category);
    if (query.cursor) params.set("cursor", query.cursor);
    if (query.limit) params.set("limit", String(query.limit));
    const text = params.toString();
    return request<import("./apps-catalog").CatalogPage>(`/integrations/composio/catalog${text ? `?${text}` : ""}`);
  },
  getComposioStatus: () => request<ComposioStatus>("/integrations/composio"),
  saveComposioKey: (apiKey: string) => request<ComposioStatus>("/integrations/composio/key", { method: "PUT", body: JSON.stringify({ api_key: apiKey }) }),
  deleteComposioKey: () => request<void>("/integrations/composio/key", { method: "DELETE" }),
  listComposioAccounts: () => request<ComposioAccount[]>("/integrations/composio/accounts"),
  // Which allowed account an agent uses for each app when a call names none.
  getComposioDefaults: (agentId: number) => request<Record<string, string>>(`/integrations/composio/defaults/${agentId}`),
  setComposioDefault: (agentId: number, app: string, accountId: string | null) =>
    request<void>("/integrations/composio/defaults", { method: "PUT", body: JSON.stringify({ agent_id: agentId, app, account_id: accountId }) }),
  // A support worker's shadow-mode comparison (numbers and thread ids only). `refresh` asks the server to recompute; it may answer 429.
  getShadowReport: (agentId: number, options: { days?: number; refresh?: boolean } = {}) =>
    request<ShadowReportResponse>(`/agents/${agentId}/shadow-report?days=${options.days ?? 28}&refresh=${options.refresh ? "true" : "false"}`),
  // The owner's "that was wrong, and why" about a thread the worker predicted, and the proposal to raise or lower its share of the
  // mailbox (a proposal only: the share changes when the owner saves it through updateAgent).
  sendShadowFeedback: (agentId: number, body: ShadowFeedbackBody) =>
    request<ShadowFeedbackResult>(`/agents/${agentId}/shadow-feedback`, { method: "POST", body: JSON.stringify(body) }),
  getShareSuggestion: (agentId: number, options: { refresh?: boolean } = {}) =>
    request<ShareSuggestionResponse>(`/agents/${agentId}/share-suggestion?refresh=${options.refresh ? "true" : "false"}`),
  // The labels a support worker added under Worker/ (counts and names only), and the one-click removal of exactly those.
  getWorkerLabels: (agentId: number) => request<WorkerLabelsResponse>(`/agents/${agentId}/worker-labels`),
  undoWorkerLabels: (agentId: number) => request<WorkerLabelsUndoResponse>(`/agents/${agentId}/worker-labels/undo`, { method: "POST" }),
  // Support tickets (BL-196): Gmail threads with a status kept in Open Dots only, and a chat about each one.
  getTickets: (agentId: number) => request<TicketListResponse>(`/agents/${agentId}/tickets`),
  syncTickets: (agentId: number) => request<TicketSyncResponse>(`/agents/${agentId}/tickets/sync`, { method: "POST" }),
  getTicketThread: (agentId: number, ticketId: number) => request<TicketThread>(`/agents/${agentId}/tickets/${ticketId}/thread`),
  getTicketSettings: (agentId: number) => request<TicketSettings>(`/agents/${agentId}/tickets/settings`),
  setTicketFilter: (agentId: number, filter: string) => request<TicketSettings>(`/agents/${agentId}/tickets/settings`, { method: "PUT", body: JSON.stringify({ filter }) }),
  setTicketAutoSort: (agentId: number, enabled: boolean, dailyCap?: number) =>
    request<TicketSettings>(`/agents/${agentId}/tickets/auto-sort`, { method: "PUT", body: JSON.stringify(dailyCap === undefined ? { enabled } : { enabled, daily_cap: dailyCap }) }),
  setTicketAutoDraft: (agentId: number, enabled: boolean, dailyCap?: number) =>
    request<TicketSettings>(`/agents/${agentId}/tickets/auto-draft`, { method: "PUT", body: JSON.stringify(dailyCap === undefined ? { enabled } : { enabled, daily_cap: dailyCap }) }),
  setTicketSuggestReplies: (agentId: number, mode: "on_open" | "on_sort" | "off", dailyCap?: number) =>
    request<TicketSettings>(`/agents/${agentId}/tickets/suggest-replies`, { method: "PUT", body: JSON.stringify(dailyCap === undefined ? { mode } : { mode, daily_cap: dailyCap }) }),
  // The suggested reply of a ticket (the agent writes it; nothing is sent). POST starts it when there is none (idempotent; `force` is "Try again" and "Suggest again"), GET reads it.
  startTicketSuggestion: (agentId: number, ticketId: number, force = false) =>
    request<unknown>(`/agents/${agentId}/tickets/${ticketId}/suggestion${force ? "?force=true" : ""}`, { method: "POST" }),
  getTicketSuggestion: (agentId: number, ticketId: number) => request<unknown>(`/agents/${agentId}/tickets/${ticketId}/suggestion`),
  dismissTicketSuggestion: (agentId: number, ticketId: number) => request<unknown>(`/agents/${agentId}/tickets/${ticketId}/suggestion/dismiss`, { method: "POST" }),
  // The owner's click on the "Allow drafts" card: raises this agent's Gmail level to read and change, nothing else.
  allowGmailDrafts: (agentId: number) => request<Agent>(`/agents/${agentId}/gmail-drafts`, { method: "POST" }),
  setTicketAutoSync: (agentId: number, minutes: number) =>
    request<TicketSettings>(`/agents/${agentId}/tickets/auto-sync`, { method: "PUT", body: JSON.stringify({ minutes }) }),
  allowTicketSender: (agentId: number, sender: string) => request<TicketSettings>(`/agents/${agentId}/tickets/ignored-senders?sender=${encodeURIComponent(sender)}`, { method: "DELETE" }),
  addTicketReferenceSource: (agentId: number, repo: string, path?: string | null) =>
    request<TicketSettings>(`/agents/${agentId}/tickets/reference-sources`, { method: "POST", body: JSON.stringify({ repo, path: path ?? null }) }),
  getTicketReferenceRepositories: (agentId: number) => request<{ repositories: unknown; error: string | null }>(`/agents/${agentId}/tickets/reference-repositories`),
  getTicketSavedAnswers: (agentId: number) => request<{ saved_answers: unknown }>(`/agents/${agentId}/tickets/saved-answers`),
  removeTicketReferenceSource: (agentId: number, repo: string, path?: string | null) =>
    request<TicketSettings>(`/agents/${agentId}/tickets/reference-sources?repo=${encodeURIComponent(repo)}${path ? `&path=${encodeURIComponent(path)}` : ""}`, { method: "DELETE" }),
  // The chat box of the Tickets tab: one message to the queue conversation, or (with a ticket id) to that ticket's own one.
  // With a ticket id the message goes to that ticket's own conversation (created on its first message).
  ticketsChat: (agentId: number, message: string, ticketId?: number | null) =>
    request<TicketChatResponse>(`/agents/${agentId}/tickets/chat`, { method: "POST", body: JSON.stringify(ticketId ? { message, ticket_id: ticketId } : { message }) }),
  getTicketReceipts: (agentId: number) => request<unknown>(`/agents/${agentId}/tickets/receipts`),
  undoTicketReceipt: (agentId: number, receiptId: string) =>
    request<{ restored: number; skipped: { id: number; reason: string }[] }>(`/agents/${agentId}/tickets/receipts/${encodeURIComponent(receiptId)}/undo`, { method: "POST" }),
  sortTickets: (agentId: number) => request<TicketSort>(`/agents/${agentId}/tickets/sort`, { method: "POST" }),
  // Learning from the owner's past replies (BL-174): the opt-in per Gmail account, and the lessons to review.
  getHistoryLearning: (agentId: number) => request<HistoryLearningResponse>(`/agents/${agentId}/history-learning`),
  updateHistoryLearning: (agentId: number, accountId: string, body: AccountUpdate) =>
    request<HistoryAccountResponse>(`/agents/${agentId}/history-learning/${encodeURIComponent(accountId)}`, { method: "PUT", body: JSON.stringify(body) }),
  forgetHistoryLearning: (agentId: number) => request<HistoryForgetResponse>(`/agents/${agentId}/history-learning`, { method: "DELETE" }),
  getLessons: (agentId: number) => request<LessonsResponse>(`/agents/${agentId}/lessons`),
  acceptLesson: (agentId: number, lessonId: string, text?: string) =>
    request<LessonResponse>(`/agents/${agentId}/lessons/${encodeURIComponent(lessonId)}/accept`, { method: "POST", body: JSON.stringify(text === undefined ? {} : { text }) }),
  dismissLesson: (agentId: number, lessonId: string) =>
    request<void>(`/agents/${agentId}/lessons/${encodeURIComponent(lessonId)}/dismiss`, { method: "POST" }),
  connectComposioApp: (toolkit: string, alias?: string) =>
    request<ComposioLink>("/integrations/composio/connect", { method: "POST", body: JSON.stringify(alias ? { toolkit, alias } : { toolkit }) }),
  disconnectComposioAccount: (id: string) => request<void>(`/integrations/composio/accounts/${encodeURIComponent(id)}`, { method: "DELETE" }),
  // Community MCP marketplace. Credentials are sent only to the signed-in backend.
  getMarketplaceCatalog: () => request<MarketplaceCatalog>("/integrations/marketplace"),
  listMarketplaceConnections: () => request<MarketplaceConnection[]>("/integrations/marketplace/connections"),
  installMarketplaceListing: (section: MarketplaceSection, slug: string, manifestDigest: string) =>
    request<MarketplaceConnection>(`/integrations/marketplace/${section}/${encodeURIComponent(slug)}/install`, {
      method: "POST", body: JSON.stringify({ manifest_digest: manifestDigest }),
    }),
  disconnectMarketplaceListing: (connectionId: string) =>
    request<void>(`/integrations/marketplace/connections/${encodeURIComponent(connectionId)}`, { method: "DELETE" }),
  discoverMarketplaceTools: (connectionId: string) =>
    request<MarketplaceTool[]>(`/integrations/marketplace/connections/${encodeURIComponent(connectionId)}/tools`),
  saveMarketplaceCredential: (connectionId: string, credential: string) =>
    request<MarketplaceConnection>(`/integrations/marketplace/connections/${encodeURIComponent(connectionId)}/credential`, {
      method: "PUT", body: JSON.stringify({ credential }),
    }),
  removeMarketplaceCredential: (connectionId: string) =>
    request<void>(`/integrations/marketplace/connections/${encodeURIComponent(connectionId)}/credential`, { method: "DELETE" }),
  getMarketplaceAgentGrants: (connectionId: string, agentId: number) =>
    request<{ tool_names: string[] }>(`/integrations/marketplace/connections/${encodeURIComponent(connectionId)}/agents/${agentId}/grants`),
  saveMarketplaceAgentGrants: (connectionId: string, agentId: number, tools: { name: string; schema_digest: string }[]) =>
    request<{ tool_names: string[] }>(`/integrations/marketplace/connections/${encodeURIComponent(connectionId)}/agents/${agentId}/grants`, {
      method: "PUT", body: JSON.stringify({ tools }),
    }),
  // First-party MuAPI data API. The key stays in the backend's encrypted credential store.
  getMuapiIntegration: () => request<{ configured: boolean }>("/integrations/muapi"),
  saveMuapiIntegration: (apiKey: string) =>
    request<{ configured: boolean }>("/integrations/muapi", { method: "PUT", body: JSON.stringify({ api_key: apiKey }) }),
  deleteMuapiIntegration: () => request<void>("/integrations/muapi", { method: "DELETE" }),
  getMuapiAgentGrants: (agentId: number) =>
    request<{ tool_names: string[] }>(`/integrations/muapi/agents/${agentId}/grants`),
  setMuapiAgentGrants: (agentId: number, tools: string[]) =>
    request<{ tool_names: string[] }>(`/integrations/muapi/agents/${agentId}/grants`, {
      method: "PUT", body: JSON.stringify({ tools }),
    }),
  // Social posts queued through MuAPI. The owner can look and cancel; scheduling is done by an agent behind an approval card.
  getMuapiSocialAccounts: () => request<{ accounts: MuapiSocialAccount[] }>("/integrations/muapi/social/accounts"),
  getMuapiSocialPosts: () => request<{ posts: MuapiSocialPost[] }>("/integrations/muapi/social/posts"),
  scheduleMuapiSocialPost: (post: { account_id: number; scheduled_at: string; caption: string; media_url: string }) =>
    request<{ post_id: number; status: string; scheduled_at: string }>("/integrations/muapi/social/posts", {
      method: "POST", body: JSON.stringify(post),
    }),
  cancelMuapiSocialPost: (postId: number) =>
    request<{ post_id: number; deleted: boolean }>(`/integrations/muapi/social/posts/${postId}`, { method: "DELETE" }),
  // The Slack channel. Both tokens are write-only: no route ever returns one.
  getSlackIntegration: () => request<SlackStatus>("/integrations/slack"),
  saveSlackIntegration: (botToken: string, appToken: string) =>
    request<SlackStatus>("/integrations/slack/credentials", { method: "PUT", body: JSON.stringify({ bot_token: botToken, app_token: appToken }) }),
  createSlackLinkCode: () => request<SlackLinkCode>("/integrations/slack/link-code", { method: "POST" }),
  setSlackAgent: (agentId: number) =>
    request<SlackStatus>("/integrations/slack/agent", { method: "PUT", body: JSON.stringify({ agent_id: agentId }) }),
  deleteSlackIntegration: () => request<void>("/integrations/slack", { method: "DELETE" }),
  getDiscordIntegration: () => request<DiscordStatus>("/integrations/discord"),
  saveDiscordIntegration: (botToken: string) =>
    request<DiscordStatus>("/integrations/discord/credentials", { method: "PUT", body: JSON.stringify({ bot_token: botToken }) }),
  createDiscordLinkCode: () => request<DiscordLinkCode>("/integrations/discord/link-code", { method: "POST" }),
  setDiscordAgent: (agentId: number) =>
    request<DiscordStatus>("/integrations/discord/agent", { method: "PUT", body: JSON.stringify({ agent_id: agentId }) }),
  deleteDiscordIntegration: () => request<void>("/integrations/discord", { method: "DELETE" }),
  // Owner-added custom MCP servers. Secrets are write-only: no route ever returns one.
  listCustomMcp: () => request<CustomMcpConnection[]>("/integrations/custom-mcp/connections"),
  createCustomMcp: (draft: CustomMcpDraft) =>
    request<CustomMcpConnection>("/integrations/custom-mcp/connections", { method: "POST", body: JSON.stringify(draft) }),
  updateCustomMcp: (id: string, body: Record<string, unknown>) =>
    request<CustomMcpConnection>(`/integrations/custom-mcp/connections/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(body) }),
  testCustomMcp: (id: string, revision: number) =>
    request<CustomMcpConnection>(`/integrations/custom-mcp/connections/${encodeURIComponent(id)}/test`, { method: "POST", body: JSON.stringify({ revision }) }),
  setCustomMcpEnabled: (id: string, revision: number, enabled: boolean) =>
    request<CustomMcpConnection>(`/integrations/custom-mcp/connections/${encodeURIComponent(id)}/${enabled ? "enable" : "disable"}`, {
      method: "POST", body: JSON.stringify({ revision }),
    }),
  getCustomMcpRedirect: () =>
    request<{ redirect_uri: string | null; fixed: boolean; pattern: string | null }>("/integrations/custom-mcp/oauth/redirect-uri"),
  startCustomMcpSignIn: (id: string, revision: number) =>
    request<{ authorization_url: string }>(`/integrations/custom-mcp/connections/${encodeURIComponent(id)}/oauth/start`, {
      method: "POST", body: JSON.stringify({ revision }),
    }),
  signOutCustomMcp: (id: string, revision: number) =>
    request<CustomMcpConnection>(`/integrations/custom-mcp/connections/${encodeURIComponent(id)}/oauth/sign-out`, {
      method: "POST", body: JSON.stringify({ revision }),
    }),
  setCustomMcpSharing: (id: string, revision: number, shared: boolean) =>
    request<CustomMcpConnection>(`/integrations/custom-mcp/connections/${encodeURIComponent(id)}/sharing`, {
      method: "POST", body: JSON.stringify({ revision, shared }),
    }),
  removeCustomMcpCredential: (id: string, revision: number) =>
    request<CustomMcpConnection>(`/integrations/custom-mcp/connections/${encodeURIComponent(id)}/credential?revision=${revision}`, { method: "DELETE" }),
  deleteCustomMcp: (id: string) =>
    request<void>(`/integrations/custom-mcp/connections/${encodeURIComponent(id)}`, { method: "DELETE" }),
  getCustomMcpTools: (id: string) =>
    request<CustomMcpTool[]>(`/integrations/custom-mcp/connections/${encodeURIComponent(id)}/tools`),
  getCustomMcpGrants: (id: string, agentId: number) =>
    request<{ tool_names: string[] }>(`/integrations/custom-mcp/connections/${encodeURIComponent(id)}/agents/${agentId}/grants`),
  saveCustomMcpGrants: (id: string, agentId: number, revision: number, tools: { name: string; schema_digest: string }[]) =>
    request<{ tool_names: string[] }>(`/integrations/custom-mcp/connections/${encodeURIComponent(id)}/agents/${agentId}/grants`, {
      method: "PUT", body: JSON.stringify({ revision, tools }),
    }),
  listServicePresets: () => request<ServicePreset[]>("/integrations/agent-services/presets"),
  listServiceProviders: () => request<ServiceProvider[]>("/integrations/agent-services/providers"),
  addServiceProvider: (preset: string, resourceLimit: number) =>
    request<ServiceProvider>("/integrations/agent-services/providers", { method: "POST", body: JSON.stringify({ preset, resource_limit: resourceLimit }) }),
  setServiceProviderLimit: (connectionId: string, provider: string, resourceLimit: number) =>
    request<ServiceProvider>(`/integrations/agent-services/providers/${encodeURIComponent(connectionId)}`, {
      method: "PUT", body: JSON.stringify({ provider, resource_limit: resourceLimit }),
    }),
  clearServiceProvider: (connectionId: string) =>
    request<void>(`/integrations/agent-services/providers/${encodeURIComponent(connectionId)}`, { method: "DELETE" }),
  listServiceResources: () => request<ServiceResource[]>("/integrations/agent-services/resources"),
  addServiceResource: (body: { connection_id: string; kind: ServiceKind; address: string; label: string; provider_resource_id?: string }) =>
    request<ServiceResource>("/integrations/agent-services/resources", { method: "POST", body: JSON.stringify(body) }),
  deleteServiceResource: (id: string) =>
    request<void>(`/integrations/agent-services/resources/${encodeURIComponent(id)}`, { method: "DELETE" }),
  assignServiceResource: (id: string, agentIds: number[]) =>
    request<ServiceResource>(`/integrations/agent-services/resources/${encodeURIComponent(id)}/agents`, {
      method: "PUT", body: JSON.stringify({ agent_ids: agentIds }),
    }),
  listServiceAudit: (limit = 20, offset = 0, agentId?: number) =>
    request<ServiceAudit[]>(`/integrations/agent-services/audit?limit=${limit}&offset=${offset}${agentId !== undefined ? `&agent_id=${agentId}` : ""}`),
  lookUpServiceProvider: (connectionId: string) =>
    request<ServiceCandidate[]>(`/integrations/agent-services/providers/${encodeURIComponent(connectionId)}/lookup`),
  getDesktopSettings: () => request<DesktopSettings>("/settings"),
  saveDesktopSetting: (key: string, value: unknown, expectedVersion: number) =>
    request<ApplicationSetting>(`/settings/${encodeURIComponent(key)}`, {
      method: "PUT", body: JSON.stringify({ value, expected_version: expectedVersion }),
    }),
  testDesktopClaude: () => request<{ available: boolean; version: string | null; error: string | null }>("/settings/test/claude", { method: "POST" }),
  createLinkCode: () => request<LinkCode>("/link", { method: "POST" }),

  getLinkStatus: (code: string) => request<LinkStatus>(`/link/${code}`),

  ensureSandbox: (userId: string) =>
    request<Sandbox>("/sandboxes/ensure", {
      method: "POST",
      body: JSON.stringify({ user_id: userId }),
    }),

  getClaudeStatus: (boxId: string) =>
    request<AuthStatus>(`/sandboxes/${boxId}/auth/claude/status`),

  getAuthStatus: (boxId: string, provider: string) =>
    request<AuthStatus>(`/sandboxes/${boxId}/auth/${provider}/status`),

  startDeviceLogin: (boxId: string, provider: string) =>
    request<DeviceLogin>(`/sandboxes/${boxId}/auth/${provider}/device/start`, {
      method: "POST",
    }),

  startClaudeLogin: (boxId: string) =>
    request<{ login_url: string }>(`/sandboxes/${boxId}/auth/claude/start`, {
      method: "POST",
    }),

  submitClaudeCode: (boxId: string, code: string) =>
    request<{ status: string }>(`/sandboxes/${boxId}/auth/claude/submit`, {
      method: "POST",
      body: JSON.stringify({ code }),
    }),

  submitTask: (
    userId: string,
    boxId: string,
    promptText: string,
    parentTaskId?: number
  ) =>
    request<Task>("/tasks", {
      method: "POST",
      body: JSON.stringify({
        user_id: userId,
        provider: "claude",
        box_id: boxId,
        prompt_text: promptText,
        parent_task_id: parentTaskId ?? null,
      }),
    }),

  getTask: (taskId: number) => request<Task>(`/tasks/${taskId}`),

  getProviders: () => request<Providers>("/providers"),

  getLocalStatus: () => request<LocalStatus>("/local/status"),

  createLocalTask: (userId: string, promptText: string) =>
    request<Task>("/local/tasks", {
      method: "POST",
      body: JSON.stringify({ user_id: userId, prompt_text: promptText }),
    }),

  getLocalTask: (taskId: number) => request<Task>(`/local/tasks/${taskId}`),

  listLocalTasks: (userId: string) =>
    request<Task[]>(`/local/tasks?user_id=${encodeURIComponent(userId)}`),

  listLocalApprovals: (taskId: number) =>
    request<LocalApproval[]>(`/local/tasks/${taskId}/approvals`),

  // 404 means the question is no longer waiting (answered, expired or the run ended).
  answerLocalApproval: (taskId: number, approvalId: string, decision: "allow" | "deny") =>
    request<{ status: string; decision: string }>(
      `/local/tasks/${taskId}/approvals/${encodeURIComponent(approvalId)}`,
      { method: "POST", body: JSON.stringify({ decision }) }
    ),

  // Live events for one local run. Resolves when the stream ends for any
  // reason, so the caller must then read the task to learn the real outcome.
  // A dropped connection rejects; it is never a success.
  streamLocalTask: (
    taskId: number,
    onEvent: (event: RunEvent) => void,
    signal?: AbortSignal
  ): Promise<void> =>
    readEventStream<RunEvent>(`/local/tasks/${taskId}/events`, {}, onEvent, signal),

  // --- Durable threads (/threads) ---

  // Newest activity first. Archived conversations are left out unless asked for.
  listThreads: (includeArchived = false) =>
    request<Thread[]>(`/threads${includeArchived ? "?include_archived=true" : ""}`),

  getThread: (threadId: number) => request<ThreadDetail>(`/threads/${threadId}`),

  createMeeting: (threadId: number, input: { url: string; title?: string; join_at?: string; reply_name?: string }) =>
    request<Meeting>(`/threads/${threadId}/meetings`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  previewMeetingInvite: (threadId: number, invite: string, time_zone: string) =>
    request<{ url: string; title: string; join_at: string }>(`/threads/${threadId}/meetings/invite`, {
      method: "POST",
      body: JSON.stringify({ invite, time_zone }),
    }),
  listMeetings: (threadId: number) =>
    request<{ meetings: Meeting[] }>(`/threads/${threadId}/meetings`, { signal: AbortSignal.timeout(8000) }),
  cancelMeeting: (threadId: number, meetingId: string) =>
    request<Meeting>(`/threads/${threadId}/meetings/${encodeURIComponent(meetingId)}/cancel`, {
      method: "POST", signal: AbortSignal.timeout(8000),
    }),

  // What the agent did in one turn (the newest unless one is named), read-only.
  getThreadTrace: (threadId: number, turnId?: number | null) =>
    request<import("./run-trace").RunTrace>(`/threads/${threadId}/trace${turnId ? `?turn_id=${turnId}` : ""}`),

  // A reviewable workflow draft from one finished turn. Saves and runs nothing.
  getWorkflowDraft: (threadId: number, turnId?: number | null) =>
    request<import("./workflow-draft").WorkflowDraft>(`/threads/${threadId}/workflow-draft${turnId ? `?turn_id=${turnId}` : ""}`),

  // Save the chosen steps of a finished turn as a workflow, switched off. The answer holds the receipt Undo needs.
  saveWorkflow: (agentId: number, name: string, body: { thread_id: number; turn_id: number; description: string; included: number[]; inputs: import("./workflow-draft").InputChoice[]; reviewed: boolean }) =>
    request<import("./workflow-draft").SavedWorkflow>(`/agents/${agentId}/workflows/${encodeURIComponent(name)}`, { method: "POST", body: JSON.stringify(body) }),
  undoWorkflow: (agentId: number, name: string, revision: string) =>
    request<void>(`/agents/${agentId}/workflows/${encodeURIComponent(name)}/undo`, { method: "POST", body: JSON.stringify({ revision }) }),

  // Saved recordings of an agent ("recorded runs" to people). Switched off when saved; a run is only offered once on.
  listRecordedRuns: (agentId: number) =>
    request<import("./recorded-runs").RecordedRunSummary[]>(`/agents/${agentId}/workflows`),
  getRecordedRun: (agentId: number, name: string) =>
    request<import("./recorded-runs").RecordedRun>(`/agents/${agentId}/workflows/${encodeURIComponent(name)}`),
  setRecordedRunEnabled: (agentId: number, name: string, enabled: boolean) =>
    request<import("./recorded-runs").RecordedRunSummary>(`/agents/${agentId}/workflows/${encodeURIComponent(name)}/enabled`, { method: "PUT", body: JSON.stringify({ enabled }) }),
  deleteRecordedRun: (agentId: number, name: string) =>
    request<void>(`/agents/${agentId}/workflows/${encodeURIComponent(name)}`, { method: "DELETE" }),
  // The latest runs of one recorded run, newest first, each compared with its recording.
  listRecordedRunHistory: (agentId: number, name: string) =>
    request<import("./recorded-runs").RunHistoryItem[]>(`/agents/${agentId}/workflows/${encodeURIComponent(name)}/runs`),

  markThreadSeen: (threadId: number) =>
    request<void>(`/threads/${threadId}/seen`, { method: "POST" }),

  // Edit a past message and resend it in a new conversation that keeps the
  // history before it. The original is not changed.
  branchThread: (
    threadId: number,
    turnId: number,
    promptText?: string | null,
    options?: { inclusive?: boolean },
  ) =>
    request<Thread>(`/threads/${threadId}/branch`, {
      method: "POST",
      body: JSON.stringify({
        turn_id: turnId,
        ...(promptText !== undefined && promptText !== null ? { prompt_text: promptText } : {}),
        ...(options?.inclusive ? { inclusive: true } : {}),
      }),
    }),

  createThread: (
    agentId?: number | null,
    selection?: {
      provider?: string;
      model?: string | null;
      effort?: string | null;
      pinned?: boolean;
      folder_id?: string | null;
    },
  ) =>
    request<Thread>("/threads", {
      method: "POST",
      body: JSON.stringify({ ...(agentId != null ? { agent_id: agentId } : {}), ...selection }),
    }),

  // --- Named agents (/agents). An older backend answers 404: callers treat that
  // as "no agents here" and keep working. ---

  listAgents: (includeArchived = false) =>
    request<Agent[]>(`/agents${includeArchived ? "?include_archived=true" : ""}`),

  createAgent: (input: AgentInput) =>
    request<Agent>("/agents", { method: "POST", body: JSON.stringify(input) }),

  // A first draft (name, title, instructions) from one sentence. Nothing is created.
  draftAgent: (description: string, provider?: string | null) =>
    request<AgentDraft>("/agents/draft", { method: "POST", body: JSON.stringify({ description, ...(provider ? { provider } : {}) }) }),

  // After the person allowed an app from a card: the agent's other jobs that were waiting for it go on.
  resumeJobsAfterAccess: (agentId: number, threadId: number | null) =>
    request<{ continued: number[] }>("/team/jobs/access-granted", { method: "POST", body: JSON.stringify({ agent_id: agentId, thread_id: threadId }) }),
  // Only the fields given change; `archived` archives or restores.
  updateAgent: (agentId: number, change: Partial<AgentInput> & { archived?: boolean }) =>
    request<Agent>(`/agents/${agentId}`, { method: "PATCH", body: JSON.stringify(change) }),

  getSidebarSections: () =>
    request<{ sections: string[] }>("/agents/sidebar-sections"),

  saveSidebarSections: (sections: string[]) =>
    request<{ sections: string[] }>("/agents/sidebar-sections", {
      method: "PUT",
      body: JSON.stringify({ sections }),
    }),

  renameSidebarSection: (oldName: string, newName: string) =>
    request<{ sections: string[] }>("/agents/sidebar-sections/rename", {
      method: "POST",
      body: JSON.stringify({ old_name: oldName, new_name: newName }),
    }),

  removeSidebarSection: (name: string) =>
    request<{ sections: string[] }>("/agents/sidebar-sections/remove", {
      method: "POST",
      body: JSON.stringify({ name }),
    }),

  getAgentOverview: (agentId: number) =>
    request<AgentOverview>(`/agents/${agentId}/overview`),

  getAgentPromptPreview: (agentId: number) =>
    request<AgentPromptPreview>(`/agents/${agentId}/prompt-preview`),

  // Ready-made agents (/templates): a bundled, read-only catalog.
  listTemplates: () => request<TemplateCatalog>("/templates"),
  // Spending limits for paid tools. Owner only; changing the limits works in the desktop app (404 elsewhere).
  getSpend: () => request<SpendOverview>("/spend-limits"),
  saveSpendLimits: (limits: SpendLimitsChange) => request<SpendLimits>("/spend-limits", { method: "PUT", body: JSON.stringify(limits) }),
  setWorkerPaidUse: (agentId: number, scheduledPaidUse: boolean) =>
    request<WorkerSpend>(`/spend-limits/workers/${agentId}`, { method: "PUT", body: JSON.stringify({ scheduled_paid_use: scheduledPaidUse }) }),
  // With no engine named, hire onto the engine this person has connected (their saved choice if it is ready, else
  // the first ready one). The server's own fallback is Claude, which may not be signed in.
  hireTemplates: async (templateIds: string[], provider?: string, model?: string | null) => {
    if (!provider) {
      try {
        const choice = resolveEngineModel(readCachedPreference(), await api.getEngines());
        provider = choice.provider;
        model = model ?? choice.model;
      } catch { /* the server's default applies */ }
    }
    return request<HireReceipt>("/templates/hire", { method: "POST", body: JSON.stringify({ template_ids: templateIds, ...(provider ? { provider } : {}), ...(model ? { model } : {}) }) });
  },
  suggestGoals: () => request<SuggestGoal[]>("/templates/suggest/goals"),
  latestWorkerSuggestion: () => request<LatestSuggestion | null>("/templates/suggest/latest"),
  suggestTemplates: (goals: string[], about: string, maxSetup: "express" | "guided") =>
    request<{ suggestions: Suggestion[] }>("/templates/suggest", {
      method: "POST",
      body: JSON.stringify({ goals, about, max_setup: maxSetup }),
    }),
  undoHire: (agentIds: number[]) =>
    request<{ removed: number[] }>("/templates/hire/undo", { method: "POST", body: JSON.stringify({ agent_ids: agentIds }) }),

  // A template's suggested skill, saved on the new agent after it exists. An older
  // backend with no skills library answers 404.
  installTemplateSkill: (agentId: number, templateId: string, skill: TemplateSkill) =>
    request<unknown>(`/agents/${agentId}/skills/${encodeURIComponent(skill.name)}`, {
      method: "PUT",
      body: JSON.stringify({ description: skill.description, body: skill.body, enabled: true, source: `template:${templateId}` }),
    }),

  deleteAgent: (agentId: number) => request<void>(`/agents/${agentId}`, { method: "DELETE" }),

  // A copy with the same settings, named "<name> copy". Notes are not copied.
  duplicateAgent: (agentId: number) =>
    request<Agent>(`/agents/${agentId}/duplicate`, { method: "POST" }),

  getAgentMemory: (agentId: number) => request<AgentMemory>(`/agents/${agentId}/memory`),

  // 409 memory_changed when the notes changed since `expectedHash` was read;
  // leave it out to overwrite on purpose.
  saveAgentMemory: (agentId: number, text: string, expectedHash?: string | null) =>
    request<AgentMemory>(`/agents/${agentId}/memory`, {
      method: "PUT",
      body: JSON.stringify(expectedHash ? { text, expected_hash: expectedHash } : { text }),
    }),

  listTopics: (agentId: number) => request<TopicList>(`/agents/${agentId}/memory/topics`),

  getTopic: (agentId: number, name: string) =>
    request<TopicDoc>(`/agents/${agentId}/memory/topics/${encodeURIComponent(name)}`),

  // 409 memory_changed when the note changed since `expectedHash` was read.
  saveTopic: (agentId: number, name: string, text: string, expectedHash?: string | null) =>
    request<TopicDoc>(`/agents/${agentId}/memory/topics/${encodeURIComponent(name)}`, {
      method: "PUT",
      body: JSON.stringify(expectedHash ? { text, expected_hash: expectedHash } : { text }),
    }),

  deleteTopic: (agentId: number, name: string) =>
    request<void>(`/agents/${agentId}/memory/topics/${encodeURIComponent(name)}`, { method: "DELETE" }),

  memoryJournal: (agentId: number) => request<MemoryJournalRow[]>(`/agents/${agentId}/memory/journal`),

  undoMemoryChange: (agentId: number, entryId: string) =>
    request<MemoryJournalRow | null>(`/agents/${agentId}/memory/journal/${encodeURIComponent(entryId)}/undo`, {
      method: "POST",
    }),

  // Organize, expire, de-duplicate and reconcile contradictions now (409 while
  // the agent is working or upkeep is off).
  tidyAgentMemory: (agentId: number) =>
    request<TidyReport>(`/agents/${agentId}/memory/tidy`, { method: "POST" }),

  memoryUpkeep: (agentId: number) => request<MemoryUpkeepStatus>(`/agents/${agentId}/memory/upkeep`),

  memorySettings: () => request<MemorySettings>("/memory/settings"),

  saveMemorySettings: (change: Partial<MemorySettings>) =>
    request<MemorySettings>("/memory/settings", { method: "PUT", body: JSON.stringify(change) }),

  // The shared knowledge base: entries the owner writes and chooses which agents may read (BL-197).
  knowledgeBase: () => request<KnowledgeList>("/knowledge-base"),
  addKnowledgeEntry: (draft: KnowledgeDraft) =>
    request<KnowledgeEntry>("/knowledge-base", { method: "POST", body: JSON.stringify(draft) }),
  saveKnowledgeEntry: (id: number, draft: KnowledgeDraft) =>
    request<KnowledgeEntry>(`/knowledge-base/${id}`, { method: "PUT", body: JSON.stringify(draft) }),
  deleteKnowledgeEntry: (id: number) => request<void>(`/knowledge-base/${id}`, { method: "DELETE" }),

  businessProfile: () => request<BusinessProfile>("/business-profile"),

  // `expectedHash` is the hash of the profile that was opened; a stale one is a 409 (code profile_changed).
  saveBusinessProfile: (fields: Record<string, string>, expectedHash: string | null) =>
    request<BusinessProfile>("/business-profile", {
      method: "PUT",
      body: JSON.stringify(expectedHash ? { fields, expected_hash: expectedHash } : { fields }),
    }),

  profileProposals: () => request<ProfileProposals>("/business-profile/proposals"),

  // A stale one (the field changed since it was suggested) is a 409 with code proposal_stale; pass overwrite to apply it anyway.
  acceptProfileProposal: (id: string, overwrite = false) =>
    request<BusinessProfile>(`/business-profile/proposals/${encodeURIComponent(id)}/accept`, {
      method: "POST",
      body: JSON.stringify({ overwrite }),
    }),

  dismissProfileProposal: (id: string) =>
    request<{ ok: boolean }>(`/business-profile/proposals/${encodeURIComponent(id)}/dismiss`, { method: "POST" }),

  aboutMe: () => request<AboutMe>("/memory/about-me"),

  // `expectedHash` is the hash of the text that was opened; a stale one is a 409 (code memory_changed).
  saveAboutMe: (text: string, expectedHash: string | null) =>
    request<AboutMe>("/memory/about-me", {
      method: "PUT",
      body: JSON.stringify(expectedHash ? { text, expected_hash: expectedHash } : { text }),
    }),

  removeLearnedFact: (id: string) =>
    request<AboutMe>(`/memory/about-me/learned/${encodeURIComponent(id)}`, { method: "DELETE" }),

  memoryProposals: (agentId: number) => request<MemoryProposal[]>(`/agents/${agentId}/memory/proposals`),

  acceptProposal: (agentId: number, proposalId: string, line?: string) =>
    request<{ path: string; hash: string }>(
      `/agents/${agentId}/memory/proposals/${encodeURIComponent(proposalId)}/accept`,
      { method: "POST", body: JSON.stringify(line ? { line } : {}) }
    ),

  rejectProposal: (agentId: number, proposalId: string) =>
    request<void>(`/agents/${agentId}/memory/proposals/${encodeURIComponent(proposalId)}/reject`, { method: "POST" }),

  exportAgent: (agentId: number, includeNotes = false) =>
    request<AgentExport>(`/agents/${agentId}/export${includeNotes ? "?include_notes=true" : ""}`),

  // A new agent from an agent file; it always starts on "Ask first".
  // 422 invalid_agent_file when the file is not one.
  importAgent: (document: unknown, includeNotes = true, includeSkills = false) =>
    request<Agent>("/agents/import", {
      method: "POST",
      body: JSON.stringify({ document, include_notes: includeNotes, include_skills: includeSkills }),
    }),

  previewAgentMigration: (file: File) =>
    request<AgentMigrationFilePreview>("/agents/import/migration/preview", {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: file,
    }),

  previewOpenBotDatabase: (file: File) => {
    const form = new FormData();
    form.append("file", file, file.name);
    return requestForm<OpenBotDatabasePreview>("/agents/import/openbot/preview", form);
  },

  // --- Agent computers. An older backend answers 404 here: callers treat that
  // as "computers are not available" and keep working. ---

  computersHealth: () => request<ComputerHealth>("/computers/health"),
  listComputers: () => request<Computer[]>("/computers"),
  muapiCredentialStatus: () => request<{ configured: boolean }>("/computers/muapi-credentials"),
  saveMuapiCredential: (apiKey: string) => request<{ configured: boolean }>("/computers/muapi-credentials", { method: "PUT", body: JSON.stringify({ api_key: apiKey }) }),
  deleteMuapiCredential: () => request<void>("/computers/muapi-credentials", { method: "DELETE" }),
  boatCredentialStatus: () => request<{ configured: boolean }>("/computers/boat-credentials"),
  saveBoatCredential: (apiKey: string) => request<{ configured: boolean }>("/computers/boat-credentials", { method: "PUT", body: JSON.stringify({ api_key: apiKey }) }),
  deleteBoatCredential: () => request<void>("/computers/boat-credentials", { method: "DELETE" }),
  boxdCredentialStatus: () => request<{ configured: boolean }>("/computers/boxd-credentials"),
  saveBoxdCredential: (apiKey: string) => request<{ configured: boolean }>("/computers/boxd-credentials", { method: "PUT", body: JSON.stringify({ api_key: apiKey }) }),
  deleteBoxdCredential: () => request<void>("/computers/boxd-credentials", { method: "DELETE" }),
  boatDesktopUrl: (id: number, leaseId: string) => request<{ url: string }>(`/computers/${id}/boat-desktop-url`, { method: "POST", body: JSON.stringify({ lease_id: leaseId }) }),

  getAgentComputer: (agentId: number) => request<Computer>(`/agents/${agentId}/computer`),

  // Idempotent: an agent that already has a computer gets it back unchanged.
  getComputerControl: (id: number) => request<ControlSnapshot>(`/computers/${id}/control`),
  takeComputerControl: (id: number, leaseId?: string) => request<TakeControl>(`/computers/${id}/control`, { method: "POST", body: JSON.stringify({ action: "take", start: true, ...(leaseId ? { lease_id: leaseId } : {}) }) }),
  releaseComputerControl: (id: number, leaseId: string) => request<ControlSnapshot>(`/computers/${id}/control`, { method: "POST", keepalive: true, body: JSON.stringify({ action: "release", lease_id: leaseId }) }),
  computerControlHeartbeat: (id: number, leaseId: string) => request<void>(`/computers/${id}/control/heartbeat`, { method: "POST", body: JSON.stringify({ lease_id: leaseId }) }),
  computerViewerTicket: (id: number, leaseId: string) => request<{ ticket: string }>(`/computers/${id}/viewer-ticket`, { method: "POST", body: JSON.stringify({ mode: "control", lease_id: leaseId }) }),
  startBrowser: (agentId: number, url?: string, profileMode?: BrowserProfileMode) =>
    request<{ status: string; port: number }>(`/agents/${agentId}/browser/start`, {
      method: "POST",
      body: JSON.stringify({ url: url ?? null, ...(profileMode ? { profile_mode: profileMode } : {}) }),
    }),
  restartBrowser: (agentId: number, profileMode?: BrowserProfileMode) =>
    request<{ status: string; port: number }>(`/agents/${agentId}/browser/restart`, {
      method: "POST",
      body: JSON.stringify({ ...(profileMode ? { profile_mode: profileMode } : {}) }),
    }),
  openSignInBrowser: (agentId: number, url: string) =>
    request<{ status: string }>(`/agents/${agentId}/browser/sign-in`, { method: "POST", body: JSON.stringify({ url }) }),
  getBrowserProfile: (agentId: number) =>
    request<BrowserProfileInfo>(`/agents/${agentId}/browser/profile`),
  updateBrowserProfile: (agentId: number, payload: { action: "switch" | "reset" | "share" | "unshare"; mode?: BrowserProfileMode }) =>
    request<{ mode: BrowserProfileMode; running?: boolean; cleared?: boolean; restarted?: boolean }>(`/agents/${agentId}/browser/profile`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  uploadBrowserFiles: (agentId: number, files: Array<{ name: string; data_base64: string }>) =>
    request<{ paths: string[] }>(`/agents/${agentId}/browser/upload`, {
      method: "POST",
      body: JSON.stringify({ files }),
    }),
  browserViewTicket: (agentId: number, start = false) =>
    request<{ ticket: string; view_only: boolean }>(
      `/agents/${agentId}/browser/view${start ? "?start=true" : ""}`,
      { method: "POST" },
    ),
  takeBrowserControl: (agentId: number, leaseId?: string) => request<TakeControl>(`/agents/${agentId}/browser/control`, { method: "POST", body: JSON.stringify({ action: "take", ...(leaseId ? { lease_id: leaseId } : {}) }) }),
  releaseBrowserControl: (agentId: number, leaseId: string) => request<ControlSnapshot>(`/agents/${agentId}/browser/control`, { method: "POST", keepalive: true, body: JSON.stringify({ action: "release", lease_id: leaseId }) }),
  browserControlHeartbeat: (agentId: number, leaseId: string) => request<void>(`/agents/${agentId}/browser/control/heartbeat`, { method: "POST", body: JSON.stringify({ lease_id: leaseId }) }),
  computerScreenshot: (id: number) => requestBlobUrl(`/computers/${id}/screenshot`),
  createAgentComputer: (agentId: number, settings: ComputerSettings & { provider?: "docker" | "muapi" | "boat" | "boxd"; kind?: ComputerKind; start?: boolean } = {}) =>
    request<Computer>(`/agents/${agentId}/computer`, { method: "POST", body: JSON.stringify(settings) }),

  getComputer: (computerId: number) => request<Computer>(`/computers/${computerId}`),

  updateComputer: (computerId: number, change: ComputerSettings) =>
    request<Computer>(`/computers/${computerId}`, { method: "PATCH", body: JSON.stringify(change) }),

  // start (makes it from a local image if missing), stop, recreate, or
  // prepare-image (the only step that downloads).
  computerAction: (computerId: number, action: "start" | "stop" | "recreate" | "prepare-image") =>
    request<Computer>(`/computers/${computerId}/${action}`, { method: "POST" }),

  // removed: false when Docker is not answering; it is removed later.
  deleteComputer: (computerId: number) =>
    request<{ removed: boolean }>(`/computers/${computerId}`, { method: "DELETE" }),

  // An agent's saved skills (docs/SKILLS.md). Preview reads a pasted SKILL.md and saves nothing.
  listSkills: (agentId: number) => request<SkillSummary[]>(`/agents/${agentId}/skills`),
  getSkill: (agentId: number, name: string) =>
    request<SkillDoc>(`/agents/${agentId}/skills/${encodeURIComponent(name)}`),
  saveSkill: (agentId: number, name: string, body: SkillSave) =>
    request<SkillDoc>(`/agents/${agentId}/skills/${encodeURIComponent(name)}`, { method: "PUT", body: JSON.stringify(body) }),
  // Enabled skills whose trigger phrase appears in the text. Suggests only; nothing is picked or run.
  suggestSkills: (agentId: number, text: string) =>
    request<SkillSummary[]>(`/agents/${agentId}/skills/suggest`, { method: "POST", body: JSON.stringify({ text }) }),
  deleteSkill: (agentId: number, name: string) =>
    request<void>(`/agents/${agentId}/skills/${encodeURIComponent(name)}`, { method: "DELETE" }),
  learnSkill: (agentId: number, source: SkillLearnSource) =>
    request<SkillLearnPreview>(`/agents/${agentId}/skills/learn`, { method: "POST", body: JSON.stringify(source) }),
  saveLearnedSkill: (agentId: number, name: string, body: SkillLearnSource & { description: string; body: string; reviewed: boolean }) =>
    request<SkillDoc>(`/agents/${agentId}/skills/learn/${encodeURIComponent(name)}`, { method: "POST", body: JSON.stringify(body) }),
  undoLearnedSkill: (agentId: number, name: string, revision: string) =>
    request<void>(`/agents/${agentId}/skills/${encodeURIComponent(name)}/undo`, { method: "POST", body: JSON.stringify({ revision }) }),
  previewSkill: (agentId: number, markdown: string) =>
    request<SkillPreview>(`/agents/${agentId}/skills/import`, { method: "POST", body: JSON.stringify({ markdown }) }),

  // 202 once the turn has started; its answer arrives on the stream. Errors with
  // a code: turn_running, session_broken, provider_unavailable (see ApiError.code).
  // `attachmentIds` from uploadAttachment. 422 images_unsupported: this
  // conversation's engine cannot read images.
  // `skills`: names of the agent's enabled skills the person picked for this message
  // (at most 3); 422 skill_unavailable when one is missing or off.
  // `screenPick`: where the person pointed on their screen (Point and ask). Its `picture` must be one of
  // `attachmentIds`, else 422 invalid_screen_pick.
  // `workflow`: run one of the agent's switched-on recorded runs with this message, with values for its inputs by
  // name; 422 workflow_disabled / workflow_unavailable / invalid_input_value / input_looks_secret / unknown_input.
  sendTurn: (threadId: number, promptText: string, attachmentIds: string[] = [], skills: string[] = [], screenPick?: ScreenPickPayload, workflow?: { name: string; inputs: Record<string, string> }) =>
    request<ThreadTurn>(`/threads/${threadId}/turns`, {
      method: "POST",
      body: JSON.stringify({
        prompt_text: promptText,
        ...(attachmentIds.length ? { attachment_ids: attachmentIds } : {}),
        ...(skills.length ? { skills } : {}),
        ...(screenPick ? { screen_pick: screenPick } : {}),
        ...(workflow ? { workflow } : {}),
      }),
    }),

  // Send text into the active turn for engines that support live steering.
  steerThread: (threadId: number, text: string) =>
    request<{ status: "steered"; turn_id: number }>(`/threads/${threadId}/steer`, {
      method: "POST",
      body: JSON.stringify({ text }),
    }),

  // Stop the running answer. 202 once Claude was told to stop; the end arrives as
  // a turn.cancelled event. 409 no_running_turn: it had already ended.
  // 409 turn_not_stoppable: it is running in another process.
  stopThread: (threadId: number) =>
    request<{ status: string; turn_id: number }>(`/threads/${threadId}/stop`, { method: "POST" }),

  // Rename, archive, pin, move to folder, close, snooze or change model.
  updateThread: (
    threadId: number,
    change: {
      provider?: string;
      title?: string;
      archived?: boolean;
      pinned?: boolean;
      folder_id?: string | null;
      closed?: boolean;
      snoozed_until?: string | null;
      model?: string | null;
      effort?: string | null;
    },
  ) =>
    request<Thread>(`/threads/${threadId}`, { method: "PATCH", body: JSON.stringify(change) }),

  bulkDeleteThreads: (threadIds: number[], scope: "all" | "closed" = "all") =>
    request<{
      deleted_ids: number[];
      busy_ids: number[];
      missing_ids: number[];
      not_closed_ids: number[];
    }>("/threads/bulk-delete", {
      method: "POST",
      body: JSON.stringify({ thread_ids: threadIds, scope }),
    }),

  // Permanent: the conversation's messages, tool calls and approvals in this app's
  // database. 409 turn_running: stop the answer first.
  deleteThread: (threadId: number) =>
    request<void>(`/threads/${threadId}`, { method: "DELETE" }),

  // The way out of session_state "broken": a new Claude session, same transcript.
  resetThreadSession: (threadId: number) =>
    request<Thread>(`/threads/${threadId}/session/reset`, { method: "POST" }),

  // 409 approval_not_waiting: already answered, expired, or its turn ended.
  // `remember` with an allow also saves the exact shell command as an "always
  // allow" rule for the conversation's folder; the answer says which rule, or
  // why none was saved (it was then allowed this once only).
  answerThreadApproval: (
    threadId: number,
    approvalId: string,
    decision: "allow" | "deny",
    remember = false
  ) =>
    request<ApprovalAnswer>(
      `/threads/${threadId}/approvals/${encodeURIComponent(approvalId)}`,
      { method: "POST", body: JSON.stringify(remember ? { decision, remember } : { decision }) }
    ),

  // --- Approval rules, the decision log and the health scan (local only) ---

  // With `workspace`: the rules that apply in that folder (its own and the
  // ones with no folder).
  listApprovalRules: (workspace?: string | null) =>
    request<ApprovalRule[]>(
      `/approval-rules${workspace ? `?workspace=${encodeURIComponent(workspace)}` : ""}`
    ),

  // 422 with a reason: a credential, the safety floor, shell operators in a prefix...
  addApprovalRule: (input: ApprovalRuleInput) =>
    request<ApprovalRule>("/approval-rules", { method: "POST", body: JSON.stringify(input) }),

  // Logged as `undone`; `threadId` says which conversation it was undone from.
  deleteApprovalRule: (ruleId: number, threadId?: number | null) =>
    request<void>(
      `/approval-rules/${ruleId}${threadId != null ? `?thread_id=${threadId}` : ""}`,
      { method: "DELETE" }
    ),

  listDecisions: (filter: DecisionFilter = {}) =>
    request<DecisionsPage>(`/decisions${decisionQuery(filter)}`),

  // The same filters as listDecisions, as CSV text (newest first).
  exportDecisionsCsv: (filter: DecisionFilter = {}) =>
    requestText(`/decisions/export.csv${decisionQuery({ ...filter, before: undefined, limit: undefined })}`),

  scanHealth: (hours = 24) => request<SentinelReport>(`/sentinel/scan?hours=${hours}`),

  // Every stored event after `afterSeq` (null: from the start), then live. The
  // server replays in order, so a reconnect with the last seq seen misses nothing
  // and repeats nothing. Resolves when the stream ends for any reason.
  streamThread: (
    threadId: number,
    afterSeq: number | null,
    onEvent: (event: ThreadEvent) => void,
    signal?: AbortSignal,
    onOpen?: () => void
  ): Promise<void> =>
    readEventStream<ThreadEvent>(
      `/threads/${threadId}/events/stream`,
      afterSeq === null ? {} : { "Last-Event-ID": String(afterSeq) },
      onEvent,
      signal,
      onOpen
    ),

  getPendingAsk: (taskId: number) =>
    request<PermissionAsk | null>(`/permissions/ask/task/${taskId}`),

  answerAsk: (askId: number, decision: "allow" | "deny", always: boolean) =>
    request<PermissionAsk>(`/permissions/ask/${askId}/answer`, {
      method: "POST",
      body: JSON.stringify({ decision, always }),
    }),

  listTasks: (userId: string) =>
    request<Task[]>(`/tasks?user_id=${encodeURIComponent(userId)}`),

  createSchedule: (
    userId: string,
    boxId: string,
    promptText: string,
    cronExpression: string,
    timezone: string
  ) =>
    request<Schedule>("/schedules", {
      method: "POST",
      body: JSON.stringify({
        user_id: userId,
        provider: "claude",
        box_id: boxId,
        prompt_text: promptText,
        cron_expression: cronExpression,
        timezone,
      }),
    }),

  listSchedules: (userId: string) =>
    request<Schedule[]>(`/schedules?user_id=${encodeURIComponent(userId)}`),

  pauseSchedule: (userId: string, scheduleId: number) =>
    request<Schedule>(
      `/schedules/${scheduleId}/pause?user_id=${encodeURIComponent(userId)}`,
      { method: "POST" }
    ),

  resumeSchedule: (userId: string, scheduleId: number) =>
    request<Schedule>(
      `/schedules/${scheduleId}/resume?user_id=${encodeURIComponent(userId)}`,
      { method: "POST" }
    ),

  deleteSchedule: (userId: string, scheduleId: number) =>
    request<void>(
      `/schedules/${scheduleId}?user_id=${encodeURIComponent(userId)}`,
      { method: "DELETE" }
    ),
  listRoutines: (params?: { agent_id?: number; paused?: boolean; trigger_kind?: string; q?: string }) => {
    const search = new URLSearchParams();
    if (params?.agent_id !== undefined) search.set("agent_id", String(params.agent_id));
    if (params?.paused !== undefined) search.set("paused", String(params.paused));
    if (params?.trigger_kind) search.set("trigger_kind", params.trigger_kind);
    if (params?.q) search.set("q", params.q);
    const qs = search.toString();
    return request<Routine[]>(qs ? `/routines?${qs}` : "/routines");
  },
  getRoutine: (id: number) => request<Routine>(`/routines/${id}`),
  createRoutine: (input: RoutineInput & { paused?: boolean }) =>
    request<Routine>("/routines", { method: "POST", body: JSON.stringify(input) }),
  updateRoutine: (id: number, input: Partial<RoutineInput>) =>
    request<Routine>(`/routines/${id}`, { method: "PATCH", body: JSON.stringify(input) }),
  deleteRoutine: (id: number) => request<void>(`/routines/${id}`, { method: "DELETE" }),
  pauseRoutine: (id: number) => request<Routine>(`/routines/${id}/pause`, { method: "POST" }),
  resumeRoutine: (id: number) => request<Routine>(`/routines/${id}/resume`, { method: "POST" }),
  bulkPauseRoutines: (routine_ids: number[], paused: boolean) =>
    request<BulkPauseResult>("/routines/bulk-pause", {
      method: "POST",
      body: JSON.stringify({ routine_ids, paused }),
    }),
  duplicateRoutine: (id: number) => request<Routine>(`/routines/${id}/duplicate`, { method: "POST" }),
  moveRoutine: (id: number, target_at: string, original_at?: string | null) =>
    request<Routine>(`/routines/${id}/move`, {
      method: "POST",
      body: JSON.stringify({ target_at, original_at: original_at ?? undefined }),
    }),
  exportRoutine: (id: number) => request<Record<string, unknown>>(`/routines/${id}/export`),
  importRoutines: (agent_id: number, documents: Record<string, unknown>[]) =>
    request<Routine[]>("/routines/import", {
      method: "POST",
      body: JSON.stringify({ agent_id, documents }),
    }),
  listWaitingRoutineRuns: (agentId: number) => request<WaitingRoutineRun[]>(`/routines/waiting?agent_id=${agentId}`),
  runRoutineNow: (
    id: number,
    input?: { payload?: string; content_type?: string; event_name?: string; override_prompt?: string }
  ) =>
    request<RoutineRun>(
      `/routines/${id}/run`,
      input ? { method: "POST", body: JSON.stringify(input) } : { method: "POST" }
    ),
  listRoutineRuns: (id: number, limit = 50, opts?: { state?: string; trigger?: string; offset?: number }) => {
    const search = new URLSearchParams({ limit: String(limit) });
    if (opts?.state) search.set("state", opts.state);
    if (opts?.trigger) search.set("trigger", opts.trigger);
    if (opts?.offset !== undefined) search.set("offset", String(opts.offset));
    return request<RoutineRun[]>(`/routines/${id}/runs?${search.toString()}`);
  },
  listAllRoutineRuns: (params?: {
    routine_id?: number;
    agent_id?: number;
    state?: string;
    trigger?: string;
    start?: string;
    end?: string;
    limit?: number;
    offset?: number;
  }) => {
    const search = new URLSearchParams();
    if (params?.routine_id !== undefined) search.set("routine_id", String(params.routine_id));
    if (params?.agent_id !== undefined) search.set("agent_id", String(params.agent_id));
    if (params?.state) search.set("state", params.state);
    if (params?.trigger) search.set("trigger", params.trigger);
    if (params?.start) search.set("start", params.start);
    if (params?.end) search.set("end", params.end);
    if (params?.limit !== undefined) search.set("limit", String(params.limit));
    if (params?.offset !== undefined) search.set("offset", String(params.offset));
    const qs = search.toString();
    return request<RoutineRun[]>(qs ? `/routines/runs?${qs}` : "/routines/runs");
  },
  cancelRoutineRun: (routineId: number, runId: number) =>
    request<RoutineRun>(`/routines/${routineId}/runs/${runId}/cancel`, { method: "POST" }),
  markRoutineRunSeen: (runId: number) => request<RoutineRun>(`/routines/runs/${runId}/seen`, { method: "POST" }),
  markAllRoutineRunsSeen: (routineId?: number) => {
    const qs = routineId !== undefined ? `?routine_id=${routineId}` : "";
    return request<{ updated: number }>(`/routines/runs/seen-all${qs}`, { method: "POST" });
  },
  listRoutineRunAppActions: (routineId: number, runId: number) =>
    request<RoutineAppAction[]>(`/routines/${routineId}/runs/${runId}/app-actions`),
  previewSchedule: (kind: ScheduleKind, spec: Record<string, unknown>, timezone: string) =>
    request<SchedulePreview>("/routines/preview", {
      method: "POST",
      body: JSON.stringify({ schedule_kind: kind, schedule_spec: spec, timezone }),
    }),
  getRoutineCalendar: (params: {
    start: string;
    end: string;
    agent_id?: number;
    include_paused?: boolean;
    kind?: string;
    trigger_kind?: string;
  }) => {
    const search = new URLSearchParams({ start: params.start, end: params.end });
    if (params.agent_id !== undefined) search.set("agent_id", String(params.agent_id));
    if (params.include_paused !== undefined) search.set("include_paused", String(params.include_paused));
    if (params.kind) search.set("kind", params.kind);
    if (params.trigger_kind) search.set("trigger_kind", params.trigger_kind);
    return request<RoutineCalendarResponse>(`/routines/calendar?${search.toString()}`);
  },
  listWebhookAttempts: (routineId: number, limit = 30) =>
    request<WebhookAttempt[]>(`/routines/${routineId}/webhook/attempts?limit=${limit}`),
  testRoutineWebhook: (
    routineId: number,
    input: { payload?: Record<string, unknown> | string; content_type?: string; event_name?: string | null } = {}
  ) => {
    const serialized =
      typeof input.payload === "string"
        ? input.payload
        : JSON.stringify(input.payload ?? {});
    return request<WebhookTestResult>(`/routines/${routineId}/webhook/test`, {
      method: "POST",
      body: JSON.stringify({
        payload: serialized,
        content_type: input.content_type ?? "application/json",
        event_name: input.event_name ?? null,
      }),
    });
  },
  getRoutineLimitResets: () => request<LimitResetEngine[]>("/routines/limit-resets"),
  moveRoutineAfterReset: (input: { routine_id: number; engine?: string | null; reset_at?: string | null }) =>
    request<Routine>("/routines/limit-resets/after-reset", { method: "POST", body: JSON.stringify(input) }),
  enableRoutineWebhookHmac: (id: number) =>
    request<WebhookHmacSecret>(`/routines/${id}/webhook/hmac`, { method: "POST" }),
  disableRoutineWebhookHmac: (id: number) =>
    request<Routine>(`/routines/${id}/webhook/hmac`, { method: "DELETE" }),
  getAppEventReadiness: () => request<AppEventReadiness>("/routines/app-event/readiness"),
  listAppEventCatalog: (agentId?: number | null) => {
    const qs = agentId !== undefined && agentId !== null ? `?agent_id=${agentId}` : "";
    return request<{ events: AppEventCatalogItem[] }>(`/routines/app-event/events${qs}`);
  },
  listCalendarCalls: () => request<CalendarCall[]>("/calendar-calls"),
  createCalendarCall: (input: CalendarCallInput) =>
    request<CalendarCall>("/calendar-calls", { method: "POST", body: JSON.stringify(input) }),
  updateCalendarCall: (id: number, input: Partial<CalendarCallInput>) =>
    request<CalendarCall>(`/calendar-calls/${id}`, { method: "PATCH", body: JSON.stringify(input) }),
  deleteCalendarCall: (id: number) => request<void>(`/calendar-calls/${id}`, { method: "DELETE" }),
  openCalendarCallRoom: (id: number) => request<CalendarCall>(`/calendar-calls/${id}/room`, { method: "POST" }),
  listClaudeAccounts: () => request<ClaudeAccount[]>("/engines/claude/accounts"),
  createClaudeAccount: (label: string) => request<ClaudeAccount>("/engines/claude/accounts", { method: "POST", body: JSON.stringify({ label }) }),
  renameClaudeAccount: (id: string, label: string) => request<ClaudeAccount>(`/engines/claude/accounts/${id}`, { method: "PATCH", body: JSON.stringify({ label }) }),
  deleteClaudeAccount: (id: string) => request<void>(`/engines/claude/accounts/${id}`, { method: "DELETE" }),
  startClaudeAccountLogin: (id: string) => request<{ id: string; phase: string; authorization_url?: string }>(`/engines/claude/accounts/${id}/login`, { method: "POST" }),
  enableRoomWebhook: (id: number) => request<{ secret: string; path: string }>(`/rooms/${id}/webhook`, { method: "POST" }),
  disableRoomWebhook: (id: number) => request<void>(`/rooms/${id}/webhook`, { method: "DELETE" }),
  enableRoutineWebhook: (id: number) => request<WebhookSecret>(`/routines/${id}/webhook`, { method: "POST" }),
  disableRoutineWebhook: (id: number) => request<Routine>(`/routines/${id}/webhook`, { method: "DELETE" }),
  // --- Multi-step Workflows ---
  listWorkflows: () => request<Workflow[]>("/workflows"),
  getWorkflow: (id: number) => request<Workflow>(`/workflows/${id}`),
  createWorkflow: (data: Partial<Workflow>) =>
    request<Workflow>("/workflows", { method: "POST", body: JSON.stringify(data) }),
  updateWorkflow: (id: number, data: Partial<Workflow>) =>
    request<Workflow>(`/workflows/${id}`, { method: "PUT", body: JSON.stringify(data) }),
  deleteWorkflow: (id: number) => request<void>(`/workflows/${id}`, { method: "DELETE" }),
  rotateWorkflowWebhookSecret: (workflowId: number, stepId: string) =>
    request<{ url: string; secret: string }>(`/workflows/${workflowId}/triggers/${encodeURIComponent(stepId)}/webhook-secret`, {
      method: "POST",
    }),
  startWorkflowRun: (id: number, input: Record<string, unknown> = {}, background = false) =>
    request<WorkflowRun>(`/workflows/${id}/runs`, {
      method: "POST",
      body: JSON.stringify({ input, background }),
    }),
  listWorkflowRuns: (id: number, limit = 50) =>
    request<WorkflowRun[]>(`/workflows/${id}/runs?limit=${limit}`),
  listAllWorkflowRuns: (limit = 50) =>
    request<WorkflowRun[]>(`/workflows/runs/all?limit=${limit}`),
  getWorkflowRun: (runId: number) => request<WorkflowRun>(`/workflows/runs/${runId}`),
  approveWorkflowRun: (runId: number, decision: "approve" | "reject", notes?: string) =>
    request<WorkflowRun>(`/workflows/runs/${runId}/approve`, {
      method: "POST",
      body: JSON.stringify({ decision, notes }),
    }),
  cancelWorkflowRun: (runId: number) =>
    request<WorkflowRun>(`/workflows/runs/${runId}/cancel`, { method: "POST" }),
  runWorkflowStep: (workflowId: number, stepId: string, input: Record<string, unknown> = {}) =>
    request<{ step_id: string; status: string; output: string; result?: boolean; branch?: "yes" | "no" }>(
      `/workflows/${workflowId}/steps/${stepId}/run`,
      { method: "POST", body: JSON.stringify({ input }) }
    ),
  // --- Workspace Data Surface ---
  getAgentData: (agentId: number) =>
    request<import("./data-types").DataSheetResponse>(`/agents/${agentId}/data`),
  importAgentDataFile: (
    agentId: number,
    file: File,
    options?: { name?: string; sheet?: string; replace?: boolean },
    signal?: AbortSignal,
  ) => {
    const form = new FormData();
    form.append("file", file, file.name);
    if (options?.name) form.append("name", options.name);
    if (options?.sheet) form.append("sheet", options.sheet);
    if (options?.replace !== undefined) form.append("replace", String(options.replace));
    return requestForm<import("./data-types").DataSheetResponse>(`/agents/${agentId}/data/import`, form, signal);
  },
  importAgentCsv: (agentId: number, tableName: string, csvContent: string) =>
    request<{ agent_id: number; tables: import("./data-types").DataTable[] }>(`/agents/${agentId}/data/import`, {
      method: "POST",
      body: JSON.stringify({ table_name: tableName, csv_content: csvContent }),
    }),
  pageAgentData: (agentId: number, body: import("./data-types").DataPageRequest, signal?: AbortSignal) =>
    request<import("./data-types").DataPage>(`/agents/${agentId}/data/page`, {
      method: "POST",
      signal,
      body: JSON.stringify(body),
    }),
  runAgentDataSql: (agentId: number, body: import("./data-types").DataRunRequest, signal?: AbortSignal) =>
    request<import("./data-types").DataRunResponse>(`/agents/${agentId}/data/run`, {
      method: "POST",
      signal,
      body: JSON.stringify(body),
    }),
  cancelAgentDataRun: (agentId: number, cardId: string) =>
    request<{ card: import("./data-types").DataCard; sheet: import("./data-types").DataSheet }>(`/agents/${agentId}/data/cancel`, {
      method: "POST",
      body: JSON.stringify({ cardId }),
    }),
  patchAgentDataCard: (agentId: number, cardId: string, patch: { title?: string; pinned?: boolean }) =>
    request<{ card: import("./data-types").DataCard; sheet: import("./data-types").DataSheet }>(
      `/agents/${agentId}/data/cards/${encodeURIComponent(cardId)}`,
      { method: "PATCH", body: JSON.stringify(patch) },
    ),
  deleteAgentDataCard: (agentId: number, cardId: string) =>
    request<{ ok: boolean; sheet: import("./data-types").DataSheet }>(
      `/agents/${agentId}/data/cards/${encodeURIComponent(cardId)}`,
      { method: "DELETE" },
    ),
  getAgentTableStats: (agentId: number, table: string, signal?: AbortSignal) =>
    request<import("./data-types").DataColumnStats>(`/agents/${agentId}/data/tables/${encodeURIComponent(table)}/stats`, { signal }),
  getAgentTableHistogram: (agentId: number, table: string, column: string, bins = 20, signal?: AbortSignal) =>
    request<import("./data-types").DataHistogram>(
      `/agents/${agentId}/data/tables/${encodeURIComponent(table)}/histogram?column=${encodeURIComponent(column)}&bins=${bins}`,
      { signal },
    ),
  exportAgentData: (
    agentId: number,
    body: { cardId?: string; table?: string; format: import("./data-types").DataExportFormat },
  ) =>
    request<{ path: string; bytes: number; rowCount?: number }>(`/agents/${agentId}/data/export`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  exportAgentDataBlob: async (
    agentId: number,
    body: { cardId?: string; table?: string; format: import("./data-types").DataExportFormat },
    theme: "light" | "dark" = "light",
  ): Promise<Blob> => {
    const res = await fetch(`${API_BASE}/agents/${agentId}/data/export?download=true&theme=${theme}`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json", ...authHeaders("POST") },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw await errorFrom(res);
    }
    return res.blob();
  },

  listNotifications: (limit = 30) => request<AppNotification[]>(`/notifications?limit=${limit}`),
  unreadNotifications: () => request<{ unread: number }>("/notifications/unread-count"),
  readNotification: (id: number) => request<void>(`/notifications/${id}/read`, { method: "POST" }),
  readAllNotifications: () => request<{ unread: number }>("/notifications/read-all", { method: "POST" }),
  getNotificationPreferences: () => request<NotificationPreferences>("/notifications/preferences"),
  updateNotificationPreferences: (prefs: NotificationPreferences) =>
    request<NotificationPreferences>("/notifications/preferences", { method: "PUT", body: JSON.stringify(prefs) }),

  // --- Everyday features (docs/EVERYDAY.md) ---
  searchConversations: (query: string, filter: SearchFilter = {}) =>
    request<SearchResponse>(`/search${searchQuery(query, filter)}`),
  uploadAttachment: (threadId: number, file: File, consentProvider?: string, signal?: AbortSignal) => {
    const form = new FormData();
    form.append("file", file, file.name);
    if (consentProvider) form.append("consent_provider", consentProvider);
    return requestForm<UploadedAttachment>(`/threads/${threadId}/attachments`, form, signal);
  },
  audioCapabilities: () => request<{ provider: string; provider_label: string; available: boolean; retention: string }>("/threads/audio/capabilities"),
  dictateAudio: (file: Blob | File, filename = "recording.webm", signal?: AbortSignal, options: { wordTimestamps?: boolean; installedOnly?: boolean } = {}) => {
    const form = new FormData();
    form.append("file", file, filename);
    if (options.wordTimestamps) form.append("word_timestamps", "true");
    if (options.installedOnly) form.append("installed_only", "true");
    return requestForm<{ text: string; duration_seconds: number; device: string; words?: Array<{ word: string; start: number; end: number }> | null }>("/threads/audio/dictate", form, signal);
  },
  // The speech model Point and ask listens with. Nothing is downloaded until `installVoiceModel` is called, which the
  // person must have agreed to.
  voiceModel: () => request<VoiceModelStatus>("/threads/audio/voice-model"),
  removeVoiceModel: () => request<VoiceModelStatus>("/threads/audio/voice-model", { method: "DELETE" }),
  installVoiceModel: () => request<VoiceModelStatus>("/threads/audio/voice-model", { method: "POST", body: JSON.stringify({ consent: true }) }),
  importAudioUrl: (threadId: number, url: string, consentProvider: string, signal?: AbortSignal) => request<UploadedAttachment>(`/threads/${threadId}/attachments/audio-url`, { method: "POST", signal, body: JSON.stringify({ url, consent_provider: consentProvider }) }),
  // Object URLs for bytes behind the session (an <img> cannot send the CSRF or
  // launch headers some setups need). The caller revokes them.
  attachmentBlobUrl: (threadId: number, attachmentId: string) =>
    requestBlobUrl(`/threads/${threadId}/attachments/${encodeURIComponent(attachmentId)}`),
  listWorkspaceFiles: (threadId: number, path = "") =>
    request<FolderListing>(`/threads/${threadId}/files?path=${encodeURIComponent(path)}`),
  previewWorkspaceFile: (threadId: number, path: string) =>
    request<FilePreview>(`/threads/${threadId}/files/content?path=${encodeURIComponent(path)}`),
  workspaceImageUrl: (threadId: number, path: string) =>
    requestBlobUrl(`/threads/${threadId}/files/raw?path=${encodeURIComponent(path)}`),
  // The same raw endpoint serves videos (mp4, webm, mov) for the player.
  workspaceMediaUrl: (threadId: number, path: string) =>
    requestBlobUrl(`/threads/${threadId}/files/raw?path=${encodeURIComponent(path)}`),
  workspaceDownloadUrl: (threadId: number, path: string) =>
    requestBlobUrl(`/threads/${threadId}/files/download?path=${encodeURIComponent(path)}`),
  // A folder (the whole workspace for "") as a zip; secrets and links out are left out.
  workspaceZipUrl: (threadId: number, path: string) =>
    requestBlobUrl(`/threads/${threadId}/files/zip?path=${encodeURIComponent(path)}`),
  getUsage: (month?: string) => request<UsageSummary>(`/usage${month ? `?month=${encodeURIComponent(month)}` : ""}`),
  usageCsv: (month: string) => requestText(`/usage.csv?month=${encodeURIComponent(month)}`),
};

export type SearchFilter = { agentId?: number | null; since?: string; until?: string; includeArchived?: boolean; limit?: number };

export function searchQuery(query: string, filter: SearchFilter = {}): string {
  const params = new URLSearchParams({ q: query });
  if (filter.agentId != null) params.set("agent_id", String(filter.agentId));
  if (filter.since) params.set("since", filter.since);
  if (filter.until) params.set("until", filter.until);
  if (filter.includeArchived) params.set("include_archived", "true");
  if (filter.limit != null) params.set("limit", String(filter.limit));
  return `?${params.toString()}`;
}

export type SearchHit = {
  thread_id: number;
  thread_title: string | null;
  agent_id: number | null;
  archived: boolean;
  kind: "title" | "user" | "assistant";
  at: string;
  snippet: string;
  // [start, length] pairs into `snippet`.
  highlights: number[][];
  seq: number | null;
  turn_id: number | null;
};

export type SearchResponse = { query: string; hits: SearchHit[] };

export type VoiceModelStatus = { id: string; bytes: number; licence: string; installed: boolean; installing: { done: number; total: number } | null; error: string | null };
export type UploadedAttachment = { id: string; name: string; mime: string; bytes: number; kind: "image" | "text" | "audio" };

export type FileEntry = {
  name: string;
  path: string;
  // "hidden": a secret file, listed but never shown.
  type: "dir" | "file" | "hidden";
  bytes: number | null;
  modified: string | null;
};

export type FolderListing = { path: string; entries: FileEntry[]; truncated: boolean };

export type FilePreview = {
  path: string;
  name: string;
  bytes: number;
  mime: string;
  kind: "text" | "image" | "video" | "binary";
  text: string | null;
  truncated: boolean;
};

export type UsageTotals = {
  key: string;
  label: string;
  turns: number;
  reported_turns: number;
  unreported_turns: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  // null: no turn in this group reported a cost.
  cost_usd: number | null;
  thread_id?: number;
  provider?: string;
  model?: string;
};

export type UsageSummary = {
  month: string;
  total: UsageTotals;
  by_thread: UsageTotals[];
  by_engine: UsageTotals[];
  by_day: UsageTotals[];
  // Calls the helper model made (docs/MEMORY.md): when none was set, calls is 0.
  helper?: HelperUsage;
};

export type HelperUsage = {
  calls: number;
  failed: number;
  reported_calls: number;
  input_tokens: number;
  output_tokens: number;
  groups: { engine: string; model: string; job: string; agent: string; calls: number; failed: number; input_tokens: number; output_tokens: number }[];
};

async function errorFrom(res: Response): Promise<ApiError> {
  let detail = res.statusText;
  let code: string | null = null;
  try {
    const body = await res.json();
    detail = formatErrorDetail(body?.detail, detail);
    if (typeof body?.detail?.error_code === "string") code = body.detail.error_code;
    if (isWorkspaceOfflineBody(body)) {
      code = WORKSPACE_OFFLINE_CODE;
      detail = WORKSPACE_OFFLINE_MESSAGE;
    }
  } catch {
    // not JSON
  }
  const error = new ApiError(res.status, detail, code);
  if (res.status === 401 && isSignedOutError(error)) onSignedOut?.();
  return error;
}

// A multipart POST: the browser sets the Content-Type with its boundary.
async function requestForm<T>(path: string, body: FormData, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    method: "POST",
    body,
    signal,
    credentials: "include",
    headers: authHeaders("POST"),
  });
  if (!res.ok) throw await errorFrom(res);
  return (await res.json()) as T;
}

async function requestBlobUrl(path: string): Promise<string> {
  const res = await fetch(`${API_BASE}${path}`, { credentials: "include" });
  if (!res.ok) throw await errorFrom(res);
  return URL.createObjectURL(await res.blob());
}

// Read one reply aloud (BL-53). The server keeps the audio so the same reply can be played again for
// free; the cost, whether the text was cut and whether it came from saved audio come back as headers.
// The caller revokes the object URL.
async function requestSpeech(body: { text: string; voice?: string }, signal?: AbortSignal): Promise<import("./speechReplies").SpokenReply> {
  const res = await fetch(`${API_BASE}/speech/speak`, {
    method: "POST",
    credentials: "include",
    signal,
    headers: { "Content-Type": "application/json", ...authHeaders("POST") },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await errorFrom(res);
  const quoted = res.headers.get("X-Speech-Cost-Usd");
  const cost = quoted === null ? Number.NaN : Number(quoted);
  return {
    url: URL.createObjectURL(await res.blob()),
    costUsd: Number.isFinite(cost) ? cost : null,
    truncated: res.headers.get("X-Speech-Truncated") === "1",
    cached: res.headers.get("X-Speech-Cached") === "1",
  };
}

export { ApiError };

export function subscribeRoutineEvents(
  onEvent: (event: RoutineStreamEvent) => void,
  onError?: (err: unknown) => void,
): () => void {
  const controller = new AbortController();
  let stopped = false;

  const runLoop = async () => {
    let reconnectDelay = 2000;
    while (!stopped && !controller.signal.aborted) {
      try {
        const res = await fetch(`${API_BASE}/routines/stream`, {
          credentials: "include",
          headers: authHeaders("GET"),
          signal: controller.signal,
        });
        if (!res.ok || !res.body) {
          throw new ApiError(res.status, res.statusText || "Routine stream unavailable");
        }
        reconnectDelay = 2000;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (!stopped && !controller.signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, "\n");
          const blocks = buffer.split("\n\n");
          buffer = blocks.pop() ?? "";
          for (const block of blocks) {
            let eventName = "message";
            const dataLines: string[] = [];
            for (const line of block.split("\n")) {
              if (!line || line.startsWith(":")) continue;
              const idx = line.indexOf(":");
              const field = idx === -1 ? line : line.slice(0, idx);
              let val = idx === -1 ? "" : line.slice(idx + 1);
              if (val.startsWith(" ")) val = val.slice(1);
              if (field === "event") eventName = val;
              else if (field === "data") dataLines.push(val);
            }
            if (dataLines.length === 0) continue;
            try {
              const parsed = JSON.parse(dataLines.join("\n"));
              if (parsed && typeof parsed === "object") {
                onEvent({ event: eventName, data: parsed as Record<string, unknown> });
              }
            } catch {
              // ignore malformed SSE frame
            }
          }
        }
      } catch (err) {
        if (stopped || controller.signal.aborted) break;
        onError?.(err);
        await new Promise((resolve) => setTimeout(resolve, reconnectDelay));
        reconnectDelay = Math.min(reconnectDelay * 2, 15_000);
      }
    }
  };

  void runLoop();
  return () => {
    stopped = true;
    controller.abort();
  };
}

export type MuapiSocialAccount = { account_id: number; network: string; name: string; connected: boolean; listed_price_usd: number | null };
export type MuapiSocialPost = {
  post_id: number; account_id: number; status: string; scheduled_at: string | null; published_at: string | null;
  caption: string; media_url: string; error: string | null;
};

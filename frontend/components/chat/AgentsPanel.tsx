"use client";

import Link from "next/link";
import { Ellipsis } from "lucide-react";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { IconButton } from "@/components/ui/IconButton";
import { Menu, MenuItem, MenuSeparator } from "@/components/ui/Menu";
import { Select } from "@/components/ui/Select";
import { Tab, TabList, TabPanel, Tabs } from "@/components/ui/Tabs";
import { useEffect, useRef, useState } from "react";
import { readCachedPreference, resolveEngineModel } from "@/lib/engine-selection";
import { useToast } from "@/components/ui/Toast";
import { api, ApiError, isLocalApiEndpoint, type Agent, type AgentInput, type AgentMemory, type ApprovalMode, type CheckWorkConfig, type ClaudeAccount, type Engine, type OpenBotDatabasePreview, type OpenBotDatabaseProfilePreview, type OutboundPolicy, type ReplyStyle, type ToolScope } from "@/lib/api";
import { type AgentMigrationFilePreview, type AgentMigrationFileProfilePreview } from "@/lib/api";
import {
  approvalModesForProvider,
  agentFileHasNotes,
  agentFileText,
  approvalModeLabel,
  memoryGauge,
  modelLabel,
  parseAgentFile,
  redactionNotice,
} from "@/lib/agents";
import {
  GROK_AGENT_EXPORT_PROMPT,
  HERMES_AGENT_EXPORT_PROMPT,
  GROK_AGENT_BASIC_EXPORT_PROMPT,
  HERMES_AGENT_BASIC_EXPORT_PROMPT,
  parseExternalAgentSetup,
  type AgentMigrationPreview,
  type AgentMigrationSource,
} from "@/lib/agent-migration";
import { accountScopesToSend, scopesToSend, sharesToSend, supportsConnectedApps, type AccountScopes, type ComposioAccount, type Scopes, type Shares } from "@/lib/connected-apps";
import { ComputerView } from "./ComputerPanel";
import { EngineModelFields } from "./EngineModelFields";
import { MemoryPanel } from "./MemoryPanel";
import { ChooseTeam } from "./ChooseTeam";
import { TemplateAppChoice, TemplateSkillChoices, TemplatesGallery } from "./TemplatesGallery";
import { DescribeStep, ReviewStep, type DescribeResult } from "./agents/NewAgentWizard";
import { templateAppGrant, templateAppLabel } from "@/lib/template-app";
import { hireSummary, installTemplateSkills, skillInstallNotice, uniqueAgentName, type AgentTemplate } from "@/lib/templates";
import { useSession } from "@/components/AuthGate";
import { collaboration, type TeamState } from "@/lib/collaboration";
import { AgentSetupEntry } from "./AgentSetupEntry";
import { SkillsPanel } from "./SkillsPanel";
import { AgentHistory } from "./AgentHistory";
import { AgentImage } from "./AgentImage";
import { AgentImageGenerator } from "./AgentImageGenerator";
import { useT } from "@/lib/use-i18n";
import { AgentEditorFooter } from "./agents/AgentEditorFooter";
import { ConnectedAppsSection } from "./agents/ConnectedAppsSection";
import { ShadowResultsPanel } from "./agents/ShadowResultsPanel";
import { WorkerLabelsPanel } from "./agents/WorkerLabelsPanel";
import { TicketsPanel } from "./agents/TicketsPanel";
import { HistoryLearningPanel, LessonsPanel } from "./agents/HistoryLearningPanel";
import { filterAgents, shouldShowAgentSearch, unavailableEnginesInUse } from "./agents/agent-list";
import { draftSignature } from "./agents/draft-state";
import { AgentOverviewSection } from "./agents/AgentOverviewSection";
import { SETTINGS_SECTIONS, sectionMatchesQuery, type EditorSection } from "./agents/AgentSettingsSections";
import { CheckWorkSetting } from "./agents/CheckWorkSetting";
import { OutboundPolicyControl } from "./agents/OutboundPolicyControl";
import { ReplyStyleField } from "./agents/ReplyStyleField";
import { ToolScopeSection } from "./agents/ToolScopeSection";
import { ApprovalRules } from "../approvals/ApprovalRules";

type Draft = {
  id: number | null;
  name: string;
  title: string;
  description: string;
  instructions: string;
  provider: string;
  model: string | null;
  effort: string | null;
  workspace_path: string;
  approval_mode: ApprovalMode;
  memory_enabled: boolean;
  coding_tools: boolean;
  fallback_provider: string | null;
  fallback_model: string | null;
  // A named Claude account id; null is the default account (owner only).
  claude_account: string | null;
  // Connected apps this agent may read; changed only on an existing agent.
  connector_scopes: Scopes;
  // Exact connected account IDs this agent may use.
  connector_account_scopes: AccountScopes;
  // The share of a mailbox it may see, per app and account; no entry means all mail.
  connector_shares: Shares;
  tool_scope: ToolScope;
  tools_off: string[];
  outbound_policy: OutboundPolicy;
  reply_style: ReplyStyle;
  check_work: CheckWorkConfig;
  cache_keep_warm: boolean | null;
  auto_continue: boolean;
  // Create only: the first contents of the agent's notes.
  starter_notes: string;
};

// A new agent starts on the engine that is connected, not on Claude when only another one is ready. Only moves a new
// agent (no id) whose engine cannot run; an engine the person picked that is ready is kept.
function onConnectedEngine(value: Draft, engines: Engine[]): Draft {
  if (value.id !== null || engines.length === 0) return value;
  if (engines.some((engine) => engine.id === value.provider && engine.available)) return value;
  if (!engines.some((engine) => engine.available)) return value;
  const choice = resolveEngineModel(readCachedPreference(), engines);
  return { ...value, provider: choice.provider, model: choice.model, effort: choice.effort ?? null };
}

const EMPTY: Draft = {
  id: null,
  name: "",
  title: "",
  description: "",
  instructions: "",
  provider: "claude",
  model: null,
  effort: null,
  workspace_path: "",
  approval_mode: "ask",
  memory_enabled: true,
  coding_tools: false,
  fallback_provider: null,
  fallback_model: null,
  claude_account: null,
  connector_scopes: {},
  connector_account_scopes: {},
  connector_shares: {},
  tool_scope: null,
  tools_off: [],
  outbound_policy: "ask",
  reply_style: "default",
  check_work: null,
  cache_keep_warm: null,
  auto_continue: false,
  starter_notes: "",
};

function toDraft(agent: Agent): Draft {
  return {
    id: agent.id,
    name: agent.name,
    title: agent.title ?? "",
    description: agent.description ?? "",
    instructions: agent.instructions ?? "",
    provider: agent.provider,
    model: agent.model,
    effort: agent.effort ?? null,
    workspace_path: agent.workspace_path ?? "",
    approval_mode: !approvalModesForProvider(agent.provider).some((mode) => mode.value === agent.approval_mode) ? "ask" : agent.approval_mode,
    memory_enabled: agent.memory_enabled ?? true,
    coding_tools: agent.coding_tools ?? false,
    fallback_provider: agent.fallback_provider ?? null,
    fallback_model: agent.fallback_model ?? null,
    claude_account: agent.claude_account ?? null,
    connector_scopes: agent.connector_scopes ?? {},
    connector_account_scopes: agent.connector_account_scopes ?? {},
    connector_shares: agent.connector_shares ?? {},
    tool_scope: agent.tool_scope ?? null,
    tools_off: agent.tools_off ?? [],
    outbound_policy: agent.outbound_policy ?? "ask",
    reply_style: agent.reply_style ?? "default",
    check_work: agent.check_work ?? null,
    cache_keep_warm: agent.cache_keep_warm ?? null,
    auto_continue: agent.auto_continue ?? false,
    starter_notes: "",
  };
}

function toInput(draft: Draft, admin = false): AgentInput {
  const input: AgentInput = {
    name: draft.name.trim(),
    title: draft.title.trim() || null,
    description: draft.description.trim() || null,
    instructions: draft.instructions.trim(),
    provider: draft.provider,
    model: draft.model?.trim() || null,
    effort: draft.effort,
    workspace_path: draft.workspace_path.trim() || null,
    approval_mode: draft.approval_mode,
    memory_enabled: draft.memory_enabled,
    tools_off: draft.tools_off,
    reply_style: draft.reply_style,
    cache_keep_warm: draft.cache_keep_warm,
    auto_continue: draft.auto_continue,
    // The agent's own engine cannot be its fallback.
    fallback_provider: draft.fallback_provider && draft.fallback_provider !== draft.provider ? draft.fallback_provider : null,
    fallback_model: draft.fallback_provider && draft.fallback_provider !== draft.provider ? draft.fallback_model?.trim() || null : null,
  };
  // Only the owner may choose the account or security policies; other devices never send those fields.
  if (admin) {
    input.claude_account = draft.provider === "claude" ? draft.claude_account : null;
    input.tool_scope = draft.tool_scope;
    input.outbound_policy = draft.outbound_policy;
    input.check_work = draft.check_work;
    input.coding_tools = draft.coding_tools;
  }
  if (draft.id === null && draft.starter_notes.trim()) input.starter_notes = draft.starter_notes;
  if (draft.id !== null) {
    input.connector_scopes = scopesToSend(draft.connector_scopes, draft.provider);
    input.connector_account_scopes = accountScopesToSend(draft.connector_account_scopes, draft.connector_scopes, draft.provider);
    input.connector_shares = sharesToSend(draft.connector_shares, draft.connector_account_scopes, draft.connector_scopes, draft.provider);
  }
  return input;
}

// The notes editor: what was loaded, what is typed, and a save refused because
// the agent changed the file meanwhile.
type NotesState = {
  agent: Agent;
  memory: AgentMemory | null;
  text: string;
  conflict: boolean;
  saved: string | null;
};

type ExportState = { agent: Agent; includeNotes: boolean; notice: string | null };
type ImportState = {
  document: Record<string, unknown>;
  name: string;
  hasNotes: boolean;
  hasSkills: boolean;
  includeNotes: boolean;
  includeSkills: boolean;
  migration?: AgentMigrationPreview;
  migrationFileProfile?: AgentMigrationFileProfilePreview;
};
type MigrationState = { source: AgentMigrationSource | null; text: string; copied: boolean };

const FIELD =
  "w-full rounded-md border border-line bg-transparent px-3 py-1.5 text-sm placeholder:text-muted";
const BUTTON =
  "cursor-pointer rounded-md border border-line px-3 py-1.5 text-sm font-medium hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50";
const SMALL =
  "cursor-pointer rounded-md border border-line px-2 py-1 text-xs font-medium hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50";
const PRIMARY =
  "cursor-pointer rounded-md px-4 py-1.5 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50 bg-accent text-accent-fg hover:opacity-90";
const GAUGE_COLOR = { ok: "bg-success", near: "bg-warning", over: "bg-danger" } as const;

function saveFile(fileName: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

// The Create by chatting entry inside the new-agent form: collapsed by default, so the form stays the first thing seen.
function SetupEntryDisclosure({ agents, engines, onStart, onCreateLead }: {
  agents: Agent[];
  engines: Engine[];
  onStart: (id: number) => void;
  onCreateLead: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="w-fit cursor-pointer list-none rounded-field py-1 text-sm font-medium text-accent underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">
        Create by chatting
      </summary>
      <div className="mt-3">
        <AgentSetupEntry agents={agents} engines={engines} onStart={onStart} onCreateLead={() => { onCreateLead(); setOpen(false); }} />
      </div>
    </details>
  );
}

// List, create, edit, duplicate, pin, archive, export and import named agents,
// and edit each agent's notes. A new model or approval mode applies to an agent's
// next message; new instructions and notes reach conversations started after them.
export function AgentsPanel({
  agents,
  onClose,
  onChanged,
  startCreating = false,
  initialDeleteAgent = null,
  onCreated,
  onSetupChat,
  initialEditAgent = null,
}: {
  agents: Agent[];
  onSetupChat?: (id: number) => void;
  initialEditAgent?: Agent | null;
  onClose: () => void;
  // Open straight on the new-agent form (the sidebar's New agent button).
  startCreating?: boolean;
  // Open with the delete confirmation for an agent selected from the sidebar.
  initialDeleteAgent?: Agent | null;
  // Called after any change, so the page reads the agent list again.
  onChanged: () => void;
  // Called with an agent made from a template, so the page can select it.
  onCreated?: (agent: Agent) => void;
}) {
  // The template browser, and the template (with the suggested skills still ticked) the form was filled from.
  const [gallery, setGallery] = useState(false);
  // "Hire several": the multi-select version of the gallery, which adds the ticked workers in one step.
  const [hireSeveral, setHireSeveral] = useState(false);
  const [fromTemplate, setFromTemplate] = useState<{ template: AgentTemplate; skills: string[]; useApp: boolean } | null>(null);
  // The two-step New agent flow, when this device switched it on (Settings, General). Otherwise the full form opens as before.
  // New agent is two steps: "describe" and "review"; "advanced" shows every other setting of the same draft.
  // null is the full form (Start blank instead) or no new agent at all.
  const [stage, setStage] = useState<"describe" | "review" | "advanced" | null>(() => startCreating && !initialEditAgent ? "describe" : null);
  const [wizardNote, setWizardNote] = useState("");
  const [draft, setDraft] = useState<Draft | null>(() => initialEditAgent ? toDraft(initialEditAgent) : startCreating && stage === null ? EMPTY : null);
  const [originalDraft, setOriginalDraft] = useState<Draft | null>(() => initialEditAgent ? toDraft(initialEditAgent) : startCreating && stage === null ? EMPTY : null);
  const [editorSection, setEditorSection] = useState<EditorSection>(() => initialEditAgent ? "overview" : "basics");
  const [settingsSearch, setSettingsSearch] = useState("");
  const [notes, setNotes] = useState<NotesState | null>(null);
  const [exporting, setExporting] = useState<ExportState | null>(null);
  const [importing, setImporting] = useState<ImportState | null>(null);
  const [migration, setMigration] = useState<MigrationState | null>(null);
  const [openBotDatabase, setOpenBotDatabase] = useState<OpenBotDatabasePreview | null>(null);
  const [migrationFilePreview, setMigrationFilePreview] = useState<AgentMigrationFilePreview | null>(null);
  const [computerOf, setComputerOf] = useState<Agent | null>(null);
  const [skillsOf, setSkillsOf] = useState<Agent | null>(null);
  const [historyOf, setHistoryOf] = useState<Agent | null>(null);
  const [pictureOf, setPictureOf] = useState<Agent | null>(null);
  const [pictureTick, setPictureTick] = useState(0);
  const [deleteConfirm, setDeleteConfirm] = useState<Agent | null>(initialDeleteAgent);
  const [discardConfirm, setDiscardConfirm] = useState(false);
  const [closeAfterDiscard, setCloseAfterDiscard] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [showSetupChat, setShowSetupChat] = useState(false);
  const [agentFilter, setAgentFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [engines, setEngines] = useState<Engine[]>([]);
  const [claudeAccounts, setClaudeAccounts] = useState<ClaudeAccount[]>([]);
  // The accounts connected on the Apps page: every app with one can be allowed for an agent. Empty when none, or when this
  // device may not see them (only the owner can).
  const [appAccounts, setAppAccounts] = useState<ComposioAccount[] | null>(null);
  const { session } = useSession();
  const t = useT();
  const admin = session?.scopes.includes("admin") === true;
  const [team, setTeam] = useState<TeamState | null>(null);
  const [roleChoice, setRoleChoice] = useState<{ id: number | null; value: boolean } | null>(null);
  const [memberChoices, setMemberChoices] = useState<Record<number, boolean>>({});
  const isLead = draft !== null && (roleChoice?.id === draft.id ? roleChoice.value : draft.id !== null && team?.team?.lead_agent_id === draft.id);
  const roleSupported = engines.some(engine => engine.id === draft?.provider && engine.capabilities.mcp);
  useEffect(() => {
    let live = true;
    api.getComposioStatus().then((value) => value.configured ? api.listComposioAccounts() : []).then((value) => { if (live) setAppAccounts(value); }).catch(() => { if (live) setAppAccounts([]); });
    return () => { live = false; };
  }, []);
  useEffect(() => { let live = true; collaboration.team().then(value => { if (live) setTeam(value); }).catch(() => {}); return () => { live = false; }; }, []);
  const fileInput = useRef<HTMLInputElement>(null);
  const migrationFileInput = useRef<HTMLInputElement>(null);
  const openBotDatabaseInput = useRef<HTMLInputElement>(null);
  const keepEditingRef = useRef<HTMLButtonElement>(null);
  const keepAgentRef = useRef<HTMLButtonElement>(null);
  const deleteConfirmationRef = useRef<HTMLDivElement>(null);
  const toast = useToast();
  const canReadLocalBackend = isLocalApiEndpoint();
  const canReadOpenBotDatabase = isLocalApiEndpoint();

  useEffect(() => {
    let cancelled = false;
    api.getEngines().then((items) => {
      if (cancelled) return;
      setEngines(items);
      setDraft((current) => (current ? onConnectedEngine(current, items) : current));
      setOriginalDraft((current) => (current ? onConnectedEngine(current, items) : current));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!admin) return;
    let cancelled = false;
    api.listClaudeAccounts().then((items) => { if (!cancelled) setClaudeAccounts(items); }).catch(() => {});
    return () => { cancelled = true; };
  }, [admin]);

  useEffect(() => {
    if (discardConfirm) keepEditingRef.current?.focus();
  }, [discardConfirm]);

  useEffect(() => {
    if (!deleteConfirm) return;
    deleteConfirmationRef.current?.scrollIntoView({ block: "nearest" });
    const focusFrame = window.requestAnimationFrame(() => keepAgentRef.current?.focus());
    return () => window.cancelAnimationFrame(focusFrame);
  }, [deleteConfirm]);

  const errorText = (err: unknown) =>
    err instanceof ApiError ? err.message || "That did not work." : err instanceof Error ? err.message : "Could not reach the backend.";

  const run = async (action: () => Promise<unknown>, done?: () => void) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      done?.();
      onChanged();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const save = () => {
    if (!draft || draft.name.trim() === "") return;
    const input = toInput(draft, admin);
    if (draft.id === null && fromTemplate) return createFromTemplate(input, fromTemplate);
    const twoStep = draft.id === null && stage !== null;
    let created: Agent | null = null;
    run(
      async () => {
        const agent = draft.id === null ? await api.createAgent({ ...input, make_lead: isLead }) : await api.updateAgent(draft.id, { ...input, ...(roleChoice?.id === draft.id ? { make_lead: isLead } : {}) });
        // Creation is already saved; subsequent coordination errors must not create another agent on retry.
        if (draft.id === null) created = agent;
        const savedDraft = toDraft(agent);
        setDraft(savedDraft);
        setOriginalDraft(savedDraft);
        setRoleChoice({ id: agent.id, value: isLead });
        setTeam(await collaboration.team());
        if (isLead) for (const [id, included] of Object.entries(memberChoices)) {
          if (Number(id) === agent.id) continue;
          if (included) await collaboration.addMember(Number(id));
          else if (team?.agents.some(member => member.id === Number(id))) await collaboration.removeMember(Number(id));
        }
        setTeam(await collaboration.team());
      },
      () => {
        toast("Agent saved.");
        setDraft(null);
        setOriginalDraft(null);
        setRoleChoice(null);
        setMemberChoices({});
        setDiscardConfirm(false);
        // Made through the two-step flow: select the new agent and close, as a template does.
        if (twoStep && created) {
          setStage(null);
          onCreated?.(created);
          onClose();
        }
      }
    );
  };

  // Gives a new agent read-only use of the template's one app, for the accounts already connected. Like skills, a
  // failure here never undoes the agent; it returns a notice instead.
  const grantTemplateApp = async (agent: Agent, source: { template: AgentTemplate; useApp: boolean }): Promise<string | null> => {
    const slug = source.template.primary_app;
    if (!slug || !source.useApp || !admin || !supportsConnectedApps(agent.provider)) return null;
    try {
      await api.updateAgent(agent.id, templateAppGrant(slug, appAccounts));
      return null;
    } catch (err) {
      return `The agent was saved, but ${templateAppLabel(slug)} could not be allowed: ${errorText(err)}`;
    }
  };

  // Creates the agent, then adds the ticked skills and the template's app; neither failing undoes the agent.
  const createFromTemplate = async (input: AgentInput, source: { template: AgentTemplate; skills: string[]; useApp: boolean }) => {
    setBusy(true);
    setError(null);
    try {
      const agent = await api.createAgent({ ...input, make_lead: isLead });
      setStage(null);
      const savedDraft = toDraft(agent);
      setDraft(savedDraft);
      setOriginalDraft(savedDraft);
      setFromTemplate(null);
      setRoleChoice({ id: agent.id, value: isLead });
      if (isLead) for (const [id, included] of Object.entries(memberChoices)) {
        if (included) await collaboration.addMember(Number(id));
        else if (team?.agents.some(member => member.id === Number(id))) await collaboration.removeMember(Number(id));
      }
      setTeam(await collaboration.team());
      const chosen = source.template.skills.filter((skill) => source.skills.includes(skill.name));
      const skillNotice = skillInstallNotice(await installTemplateSkills(agent.id, source.template.id, chosen, api.installTemplateSkill));
      const appNotice = await grantTemplateApp(agent, source);
      const notice = [skillNotice, appNotice].filter(Boolean).join(" ") || null;
      setDraft(null);
      setFromTemplate(null);
      toast("Agent saved.");
      onChanged();
      onCreated?.(agent);
      if (notice) setError(notice);
      else onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  // One-click hire of a single worker: routines paused, Ask first, nothing else granted.
  const [hireNote, setHireNote] = useState<string | null>(null);
  const hireOne = async (template: AgentTemplate) => {
    setHireNote(null);
    try {
      setHireNote(hireSummary(await api.hireTemplates([template.id])));
      onChanged();
    } catch (err) {
      setHireNote(errorText(err));
    }
  };

  const addTemplate = (template: AgentTemplate) => {
    const taken = agents.filter((agent) => agent.archived_at === null).map((agent) => agent.name);
    setGallery(false);
    setFromTemplate({ template, skills: template.skills.map((skill) => skill.name), useApp: true });
    const templateDraft = {
      ...EMPTY,
      name: uniqueAgentName(template.name, taken),
      title: template.role,
      description: template.description,
      instructions: template.instructions,
      coding_tools: template.coding_tools ?? false,
      starter_notes: template.starter_notes ?? "",
    };
    setDraft(onConnectedEngine(templateDraft, engines));
    setOriginalDraft(onConnectedEngine(EMPTY, engines));
    setEditorSection("basics");
  };

  const openNotes = async (agent: Agent) => {
    setError(null);
    setNotes({ agent, memory: null, text: "", conflict: false, saved: null });
    try {
      const memory = await api.getAgentMemory(agent.id);
      setNotes({ agent, memory, text: memory.text, conflict: false, saved: null });
    } catch (err) {
      setError(errorText(err));
    }
  };

  // `overwrite` saves without the hash check, after a conflict was shown.
  const saveNotes = async (overwrite = false) => {
    if (!notes?.memory) return;
    setBusy(true);
    setError(null);
    try {
      const memory = await api.saveAgentMemory(notes.agent.id, notes.text, overwrite ? null : notes.memory.hash);
      const saved = memory.redacted > 0 ? `Saved. ${memory.redacted} thing(s) that looked like secrets were replaced.` : "Saved.";
      setNotes({ ...notes, memory, text: memory.text, conflict: false, saved });
    } catch (err) {
      if (err instanceof ApiError && err.code === "memory_changed") setNotes({ ...notes, conflict: true, saved: null });
      else setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const loadTheirs = async () => {
    if (!notes) return;
    try {
      const memory = await api.getAgentMemory(notes.agent.id);
      setNotes({ ...notes, memory, text: memory.text, conflict: false, saved: null });
    } catch (err) {
      setError(errorText(err));
    }
  };

  const toggleRecallOn = (agent: Agent, on: boolean) =>
    run(
      () => api.updateAgent(agent.id, { recall_enabled: on }),
      () => setNotes((open) => (open ? { ...open, agent: { ...open.agent, recall_enabled: on } } : open))
    );

  const toggleNotesOn = (agent: Agent, on: boolean) =>
    run(
      () => api.updateAgent(agent.id, { memory_enabled: on }),
      () => setNotes((open) => (open ? { ...open, agent: { ...open.agent, memory_enabled: on } } : open))
    );

  const doExport = async () => {
    if (!exporting) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.exportAgent(exporting.agent.id, exporting.includeNotes);
      saveFile(result.file_name, agentFileText(result.document));
      const left = result.skipped?.length ? ` Left out because the file would be too large: ${result.skipped.join(", ")}.` : "";
      setExporting({
        ...exporting,
        notice: (redactionNotice(result.redacted) ?? "Saved. The file has no model, folder, approval mode or conversations.") + left,
      });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const pickImport = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    try {
      const parsed = parseAgentFile(await file.text());
      const parsedAgent = parsed.agent as Record<string, unknown> | undefined;
      const name = typeof parsedAgent?.name === "string" ? parsedAgent.name : file.name;
      const hasNotes = agentFileHasNotes(parsed);
      const hasSkills = Array.isArray(parsedAgent?.skills) && parsedAgent.skills.length > 0;
      setImporting({ document: parsed, name, hasNotes, hasSkills, includeNotes: false, includeSkills: false });
    } catch (err) {
      setError(errorText(err));
    } finally {
      if (fileInput.current) fileInput.current.value = "";
    }
  };

  const previewMigration = async () => {
    if (!migration?.source || migration.source === "openbot") return;
    setError(null);
    if ((migration.source === "grok" || migration.source === "hermes") && canReadLocalBackend) {
      setBusy(true);
      try {
        const file = new File([migration.text], "agent-migration.json", { type: "application/json" });
        const preview = await api.previewAgentMigration(file);
        setMigrationFilePreview(preview);
      } catch (err) {
        setError(errorText(err));
      } finally {
        setBusy(false);
      }
      return;
    }
    try {
      const preview = parseExternalAgentSetup(migration.text, migration.source);
      const notes = preview.document.notes;
      const skills = preview.document.skills;
      const hasNotes = Boolean(notes && typeof notes === "object" && Object.keys(notes).length > 0);
      const hasSkills = Array.isArray(skills) && skills.length > 0;
      setImporting({
        document: preview.document,
        name: preview.name,
        hasNotes,
        hasSkills,
        includeNotes: false,
        includeSkills: false,
        migration: preview,
      });
      setMigration(null);
    } catch (err) {
      setError(errorText(err));
    }
  };

  const copyMigrationPrompt = async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard access is unavailable.");
      const prompt = migration?.source === "hermes"
        ? canReadLocalBackend ? HERMES_AGENT_EXPORT_PROMPT : HERMES_AGENT_BASIC_EXPORT_PROMPT
        : migration?.source === "grok"
          ? canReadLocalBackend ? GROK_AGENT_EXPORT_PROMPT : GROK_AGENT_BASIC_EXPORT_PROMPT
          : null;
      if (!prompt) throw new Error("Choose an export source first.");
      await navigator.clipboard.writeText(prompt);
      setMigration((current) => current ? { ...current, copied: true } : current);
      setError(null);
    } catch {
      setError("Could not copy the prompt. Select and copy it from the box below.");
    }
  };

  const previewOpenBotDatabase = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      setOpenBotDatabase(await api.previewOpenBotDatabase(file));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
      if (openBotDatabaseInput.current) openBotDatabaseInput.current.value = "";
    }
  };

  const reviewOpenBotDatabaseProfile = (profile: OpenBotDatabaseProfilePreview) => {
    setImporting({
      document: profile.document,
      name: profile.name,
      hasNotes: false,
      hasSkills: false,
      includeNotes: false,
      includeSkills: false,
      migration: {
        document: profile.document,
        sourceLabel: "OpenBot database",
        name: profile.name,
        title: profile.title,
        description: "",
        instructions: profile.instructions,
        mappingNotice: "The source agent's description is imported as Suparagent instructions.",
      },
    });
    setOpenBotDatabase(null);
    setMigration(null);
  };

  const previewAgentMigrationFile = async (file: File | undefined) => {
    if (!file) return;
    if (!canReadLocalBackend) {
      setError("Manifest file import is available only in the local app.");
      if (migrationFileInput.current) migrationFileInput.current.value = "";
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const preview = await api.previewAgentMigration(file);
      setMigrationFilePreview(preview);
      setMigration((current) => current ? { ...current, source: preview.source } : current);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
      if (migrationFileInput.current) migrationFileInput.current.value = "";
    }
  };

  const reviewMigrationFileProfile = (profile: AgentMigrationFileProfilePreview) => {
    const agent = profile.document.agent && typeof profile.document.agent === "object"
      ? profile.document.agent as Record<string, unknown>
      : {};
    const stringField = (key: string) => typeof agent[key] === "string" ? agent[key] as string : "";
    const notes = profile.document.notes;
    const skills = profile.document.skills;
    const hasNotes = Boolean(notes && typeof notes === "object" && Object.keys(notes).length > 0);
    const hasSkills = Array.isArray(skills) && skills.length > 0;
    setImporting({
      document: profile.document,
      name: profile.name,
      hasNotes,
      hasSkills,
      includeNotes: false,
      includeSkills: false,
      migrationFileProfile: profile,
      migration: {
        document: profile.document,
        sourceLabel: `${migrationFilePreview?.source === "hermes" ? "Hermes Agent" : "Grok Bot"} manifest`,
        name: profile.name,
        title: profile.title ?? "",
        description: stringField("description"),
        instructions: stringField("instructions"),
      },
    });
    setMigrationFilePreview(null);
    setMigration(null);
  };

  const visible = agents.filter((agent) => showArchived || agent.archived_at === null);
  const engineLabels = new Map(engines.map((engine) => [engine.id, engine.label]));
  const searchEnabled = shouldShowAgentSearch(visible.length);
  const filteredAgents = filterAgents(visible, searchEnabled ? agentFilter : "", engineLabels);
  const unavailableEngines = unavailableEnginesInUse(visible, engines);
  const initialLead = draft !== null && draft.id !== null && team?.team?.lead_agent_id === draft.id;
  const leadDirty = draft !== null && roleChoice?.id === draft.id && roleChoice.value !== initialLead;
  const membersDirty = draft !== null && isLead && Object.entries(memberChoices).some(([id, included]) => included !== (team?.agents.some((member) => member.id === Number(id)) ?? false));
  const templateSkillsDirty = fromTemplate !== null && (
    fromTemplate.skills.length !== fromTemplate.template.skills.length ||
    fromTemplate.template.skills.some((skill) => !fromTemplate.skills.includes(skill.name))
  );
  const editorDirty = draft !== null && (
    (originalDraft !== null && draftSignature(draft) !== draftSignature(originalDraft)) || leadDirty || membersDirty || templateSkillsDirty
  );
  const availableApprovalModes = approvalModesForProvider(draft?.provider);
  const modeInfo = availableApprovalModes.find((m) => m.value === draft?.approval_mode);
  const canEditConnectedApps = draft !== null && draft.id !== null && supportsConnectedApps(draft.provider);
  const heading = stage === "advanced"
    ? "New agent · Advanced settings"
    : stage
    ? "New agent"
    : draft
    ? draft.id === null
      ? fromTemplate ? `New agent · ${fromTemplate.template.name}` : "New agent"
      : "Edit agent"
    : gallery
      ? "Templates"
      : notes
      ? `Notes · ${notes.agent.name}`
      : exporting
        ? `Export · ${exporting.agent.name}`
        : migration
          ? "Migrate agent setup"
          : importing
          ? "Import agent"
          : computerOf
            ? `Computer · ${computerOf.name}`
            : skillsOf
              ? `Skills · ${skillsOf.name}`
              : historyOf
                ? `History · ${historyOf.name}`
                : pictureOf
                  ? `Picture · ${pictureOf.name}`
                  : t("sidebar.agents");
  // The two-step flow: open the full form with what was typed so far, or create the agent from step 2.
  // "Start blank instead": the full form, for people who prefer it.
  const openBlankForm = () => {
    setStage(null);
    setError(null);
    openDraft({ ...EMPTY });
  };
  // Step 1 done: the draft the review step and the advanced settings both edit.
  const continueFromDescribe = (result: DescribeResult) => {
    setError(null);
    if (result.kind === "template") {
      addTemplate(result.template);
      setWizardNote(`From the ${result.template.name} template · edit freely`);
    } else {
      openDraft({ ...EMPTY, ...result.fields });
      setWizardNote(result.source === "model" ? "Written from your description · edit freely" : "Your description, as a starting point · edit freely");
    }
    setStage("review");
  };
  const backToDescribe = () => {
    setDraft(null);
    setOriginalDraft(null);
    setFromTemplate(null);
    setRoleChoice(null);
    setMemberChoices({});
    setError(null);
    setStage("describe");
  };

  const openDraft = (opened: Draft) => {
    const nextDraft = onConnectedEngine(opened, engines);
    setDraft(nextDraft);
    setOriginalDraft(nextDraft);
    setEditorSection(nextDraft.id !== null ? "overview" : "basics");
    setSettingsSearch("");
    setRoleChoice(null);
    setMemberChoices({});
    setDiscardConfirm(false);
    setCloseAfterDiscard(false);
    setError(null);
  };
  const back = () => {
    setGallery(fromTemplate !== null && draft !== null);
    setFromTemplate(null);
    setDraft(null);
    setOriginalDraft(null);
    setEditorSection("basics");
    setSettingsSearch("");
    setRoleChoice(null);
    setMemberChoices({});
    setNotes(null);
    setExporting(null);
    setImporting(null);
    setMigration(null);
    setMigrationFilePreview(null);
    setOpenBotDatabase(null);
    setComputerOf(null);
    setSkillsOf(null);
    setHistoryOf(null);
    setPictureOf(null);
    setDeleteConfirm(null);
    setDiscardConfirm(false);
    setCloseAfterDiscard(false);
    setShowSetupChat(false);
    setError(null);
  };

  const requestClose = (closeDialog: boolean) => {
    if (draft && editorDirty && stage !== "review") {
      setCloseAfterDiscard(closeDialog);
      setDiscardConfirm(true);
      return;
    }
    if (closeDialog) onClose();
    else back();
  };

  const discardAndClose = () => {
    const closeDialog = closeAfterDiscard;
    setDiscardConfirm(false);
    setCloseAfterDiscard(false);
    if (closeDialog) onClose();
    else back();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => { if (!open) requestClose(true); }}
      title={heading}
      size={draft || gallery || stage ? "lg" : "wide"}
      footer={draft && stage !== "review" ? (
        <AgentEditorFooter
          dirty={editorDirty}
          saving={busy}
          error={error}
          canSave={draft.name.trim() !== "" && (editorDirty || stage === "advanced") && !discardConfirm}
          saveLabel={stage === "advanced" ? "Create agent" : "Save"}
          cancelLabel={stage === "advanced" ? "Back" : t("common.cancel")}
          onCancel={() => (stage === "advanced" ? setStage("review") : requestClose(false))}
          form="agent-editor-form"
        />
      ) : undefined}
    >
          {error && !draft && !stage && (
            <p role="alert" className="mb-3 text-sm text-danger">
              {error}
            </p>
          )}

          {stage === "describe" ? (
            <DescribeStep
              provider={onConnectedEngine(EMPTY, engines).provider}
              takenNames={agents.filter((agent) => agent.archived_at === null).map((agent) => agent.name)}
              onCancel={() => setStage(null)}
              onBlank={openBlankForm}
              onContinue={continueFromDescribe}
            />
          ) : stage === "review" && draft ? (
            <ReviewStep
              draft={draft}
              note={wizardNote}
              engines={engines}
              admin={admin}
              appAccounts={appAccounts}
              templateApp={fromTemplate?.template.primary_app ?? null}
              useApp={fromTemplate?.useApp ?? true}
              busy={busy}
              error={error}
              onChange={(change) => setDraft({ ...draft, ...change })}
              onEngine={(provider, model, effort) => setDraft({ ...draft, provider, model, effort, approval_mode: approvalModesForProvider(provider).some((mode) => mode.value === draft.approval_mode) ? draft.approval_mode : "ask" })}
              onUseApp={(useApp) => fromTemplate && setFromTemplate({ ...fromTemplate, useApp })}
              onBack={backToDescribe}
              onAdvanced={() => { setEditorSection("basics"); setStage("advanced"); }}
              onCreate={save}
            />
          ) : draft ? (
            <form
              id="agent-editor-form"
              className="flex min-h-[min(28rem,calc(85dvh-8rem))] flex-col"
              onSubmit={(event) => {
                event.preventDefault();
                save();
              }}
            >
              {discardConfirm && (
                <div role="group" aria-labelledby="discard-agent-title" className="mb-3 flex flex-wrap items-center gap-2 rounded-field border border-warning/50 bg-warning/10 p-3 text-sm">
                  <p id="discard-agent-title" className="min-w-0 flex-1 font-medium">Discard unsaved changes?</p>
                  <Button ref={keepEditingRef} type="button" variant="secondary" onClick={() => { setDiscardConfirm(false); setCloseAfterDiscard(false); }}>Keep editing</Button>
                  <Button type="button" variant="danger" onClick={discardAndClose}>Discard changes</Button>
                </div>
              )}
              <div className="mb-2">
                <input
                  type="search"
                  value={settingsSearch}
                  onChange={(e) => {
                    const q = e.target.value;
                    setSettingsSearch(q);
                    const visible = SETTINGS_SECTIONS.filter(
                      (sec) => (!sec.requiresSaved || draft.id !== null) && (sec.id !== "apps" || canEditConnectedApps) && sectionMatchesQuery(sec, q),
                    );
                    if (visible.length > 0 && !visible.some((sec) => sec.id === editorSection)) {
                      setEditorSection(visible[0].id);
                    }
                  }}
                  placeholder="Filter settings (workspace, tool scope, outbound, cache)…"
                  aria-label="Filter agent settings"
                  className={`${FIELD} text-xs`}
                />
              </div>
              <Tabs
                value={editorSection}
                onValueChange={(value) => setEditorSection(value as EditorSection)}
                className="flex min-h-0 flex-1 flex-col"
              >
                <TabList label="Agent settings sections">
                  {SETTINGS_SECTIONS.filter(
                    (sec) =>
                      (!sec.requiresSaved || draft.id !== null) &&
                      (sec.id !== "apps" || canEditConnectedApps) &&
                      sectionMatchesQuery(sec, settingsSearch),
                  ).map((sec) => (
                    <Tab key={sec.id} value={sec.id}>
                      {sec.label}
                    </Tab>
                  ))}
                </TabList>
                <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden pb-4 pt-4">
                  {draft.id !== null && (
                    <TabPanel value="overview" className="space-y-3">
                      <AgentOverviewSection agentId={draft.id} onNavigate={setEditorSection} />
                    </TabPanel>
                  )}
                  <TabPanel value="basics" className="space-y-3">
                    {draft.id === null && stage !== "advanced" && onSetupChat && admin && (
                      <SetupEntryDisclosure agents={agents} engines={engines} onStart={onSetupChat} onCreateLead={() => setRoleChoice({ id: null, value: true })} />
                    )}
                    {draft.id === null && isLead && (
                      <div role="status" className="space-y-1 rounded-field border border-accent/40 bg-accent/5 p-3 text-sm">
                        <p className="font-medium text-ink">This agent will be created as your team lead.</p>
                        <p className="text-xs text-muted">Fill in the details below, then Save. Afterwards, Create by chatting opens a chat with it.</p>
                        {!roleSupported && <p className="text-xs text-warning">{t("agentTeam.teamEngineChoice")}</p>}
                        <button type="button" className="w-fit text-xs underline underline-offset-4" onClick={() => setRoleChoice({ id: null, value: false })}>Not a team lead after all</button>
                      </div>
                    )}
                    {stage !== "advanced" && <label className="block text-xs text-muted">
                      Name
                      <input
                        autoFocus
                        value={draft.name}
                        maxLength={80}
                        onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                        placeholder="Code reviewer"
                        className={`${FIELD} mt-1`}
                      />
                    </label>}
                    <label className="block text-xs text-muted">
                      Title
                      <input
                        value={draft.title}
                        maxLength={200}
                        onChange={(e) => setDraft({ ...draft, title: e.target.value })}
                        placeholder="Reviews pull requests before merge"
                        className={`${FIELD} mt-1`}
                      />
                    </label>
                    <label className="block text-xs text-muted">
                      Description
                      <textarea
                        value={draft.description}
                        rows={2}
                        maxLength={4000}
                        onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                        placeholder="For you: what this agent is for. Not sent to Claude."
                        className={`${FIELD} mt-1 resize-y`}
                      />
                    </label>
                    {stage !== "advanced" && <label className="block text-xs text-muted">
                      Instructions
                      <textarea
                        value={draft.instructions}
                        rows={5}
                        onChange={(e) => setDraft({ ...draft, instructions: e.target.value })}
                        placeholder="How this agent should behave. Added to every conversation it starts."
                        className={`${FIELD} mt-1 resize-y`}
                      />
                    </label>}
                    <div className="block text-xs text-muted">
                      Workspace folder
                      <div className="mt-1 flex items-center gap-2">
                        <input
                          value={draft.workspace_path}
                          onChange={(e) => setDraft({ ...draft, workspace_path: e.target.value })}
                          placeholder="Leave empty for the agent's own folder"
                          className={`${FIELD} min-w-0 flex-1 font-mono`}
                        />
                        {typeof window !== "undefined" && window.suparagent?.choosePath && (
                          <Button
                            type="button"
                            variant="secondary"
                            disabled={busy}
                            onClick={async () => {
                              const picked = await window.suparagent?.choosePath("folder");
                              if (picked) setDraft({ ...draft, workspace_path: picked });
                            }}
                          >
                            Browse…
                          </Button>
                        )}
                        {draft.workspace_path && (
                          <Button
                            type="button"
                            variant="ghost"
                            disabled={busy}
                            onClick={() => setDraft({ ...draft, workspace_path: "" })}
                          >
                            Clear
                          </Button>
                        )}
                      </div>
                    </div>
                    <ReplyStyleField
                      value={draft.reply_style}
                      disabled={busy}
                      onChange={(reply_style) => setDraft({ ...draft, reply_style })}
                    />
                    {draft.id === null && fromTemplate?.template.primary_app && admin && supportsConnectedApps(draft.provider) && (
                      <TemplateAppChoice
                        app={fromTemplate.template.primary_app}
                        accounts={appAccounts}
                        use={fromTemplate.useApp}
                        disabled={busy}
                        onChange={(useApp) => setFromTemplate({ ...fromTemplate, useApp })}
                      />
                    )}
                    {draft.id === null && fromTemplate && fromTemplate.template.skills.length > 0 && (
                      <TemplateSkillChoices
                        skills={fromTemplate.template.skills}
                        chosen={fromTemplate.skills}
                        disabled={busy}
                        onChange={(skills) => setFromTemplate({ ...fromTemplate, skills })}
                      />
                    )}
                  </TabPanel>

                  <TabPanel value="model" className="space-y-4">
                    <section className="space-y-2">
                      <h3 className="text-sm font-medium text-ink">Model</h3>
                      <EngineModelFields engines={engines} provider={draft.provider} model={draft.model} effort={draft.effort} disabled={busy} hasComputer={agents.some((agent) => agent.id === draft.id && agent.computer != null)} onChange={(provider, model, effort) => setDraft({ ...draft, provider, model, effort: effort ?? null, approval_mode: approvalModesForProvider(provider).some((mode) => mode.value === draft.approval_mode) ? draft.approval_mode : "ask" })} />
                      <p className="text-xs text-muted">Engine changes apply to new conversations. Existing conversations keep their engine.</p>
                    </section>

                    {admin && <fieldset className="space-y-2 rounded-field border border-line p-3">
                      <legend className="px-1 text-sm font-medium">{t("agentTeam.teamPermissionsTitle")}</legend>
                      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={isLead} disabled={busy || !team || (!roleSupported && !isLead)} onChange={event => setRoleChoice({ id: draft.id, value: event.target.checked })} />{t("agentTeam.leadRole")}</label>
                      <p className="text-xs text-muted">{t("agentTeam.leadRoleDescription")}</p>
                      {!team && <p className="text-xs text-warning">{t("agentTeam.teamPermissionsRetry")}</p>}
                      {!roleSupported && <p className="text-xs text-warning">{t("agentTeam.teamEngineChoice")}</p>}
                      {team?.enabled === false && <p className="text-xs text-warning">{t("agentTeam.teamsDisabled")}</p>}
                      {isLead && <div className="space-y-2"><p className="text-xs font-medium">{t("agentTeam.leadCoordinates")}</p>{agents.filter(agent => !agent.archived_at && agent.id !== draft.id).map(agent => <label key={agent.id} className="flex items-center gap-2 text-xs"><input type="checkbox" disabled={busy} checked={memberChoices[agent.id] ?? team?.agents.some(member => member.id === agent.id) ?? false} onChange={event => setMemberChoices({ ...memberChoices, [agent.id]: event.target.checked })} />{agent.name}</label>)}<p className="text-xs text-muted">{t("agentTeam.memberSelectionSaved")}</p></div>}
                    </fieldset>}

                    {admin && draft.provider === "claude" && claudeAccounts.length > 0 && (
                      <label className="block text-xs text-muted">
                        Claude account
                        <Select
                          aria-label="Claude account"
                          value={draft.claude_account && claudeAccounts.some((a) => a.id === draft.claude_account) ? draft.claude_account : ""}
                          disabled={busy}
                          onChange={(e) => setDraft({ ...draft, claude_account: e.target.value || null })}
                          className={`${FIELD} mt-1`}
                        >
                          <option value="">Default account</option>
                          {claudeAccounts.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
                        </Select>
                        <span className="mt-1 block">New conversations use this account. Accounts are added and signed in through the API for now.</span>
                      </label>
                    )}
                    <label className="block text-xs text-muted">
                      Fallback engine when limited
                      <Select
                        aria-label="Fallback engine"
                        value={draft.fallback_provider && draft.fallback_provider !== draft.provider ? draft.fallback_provider : ""}
                        disabled={busy}
                        onChange={(e) => setDraft({ ...draft, fallback_provider: e.target.value || null, fallback_model: null })}
                        className={`${FIELD} mt-1`}
                      >
                        <option value="">None</option>
                        {engines.filter((engine) => engine.id !== draft.provider).map((engine) => (
                          <option key={engine.id} value={engine.id}>{engine.label}</option>
                        ))}
                      </Select>
                    </label>
                    {draft.fallback_provider && draft.fallback_provider !== draft.provider && (
                      <label className="block text-xs text-muted">
                        Fallback model
                        <input
                          aria-label="Fallback model"
                          value={draft.fallback_model ?? ""}
                          onChange={(e) => setDraft({ ...draft, fallback_model: e.target.value || null })}
                          placeholder="Engine default"
                          maxLength={200}
                          className={`${FIELD} mt-1`}
                        />
                      </label>
                    )}
                    <p className="text-xs text-muted">{t("agentTeam.fallbackEngineDescription")}</p>
                    <fieldset className="space-y-2 text-xs text-muted">
                      <legend>Approvals</legend>
                      <div className="mt-1 flex flex-wrap gap-2">
                        {availableApprovalModes.map((mode) => (
                          <label
                            key={mode.value}
                            className={`cursor-pointer rounded-md border px-3 py-2 text-sm touch:min-h-11 ${
                              draft.approval_mode === mode.value
                                ? "border-accent bg-inset text-ink"
                                : "border-line"
                            }`}
                          >
                            <input
                              type="radio"
                              name="approval-mode"
                                className="peer sr-only"
                              checked={draft.approval_mode === mode.value}
                              onChange={() => setDraft({ ...draft, approval_mode: mode.value })}
                            />
                              <span className="inline-flex min-h-8 items-center rounded-md peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent touch:min-h-11">{mode.label}</span>
                          </label>
                        ))}
                      </div>
                      {modeInfo && <p>{modeInfo.description}</p>}
                    </fieldset>
                    {admin && (
                      <CheckWorkSetting
                        value={draft.check_work}
                        agents={agents}
                        currentAgentId={draft.id}
                        disabled={busy}
                        onChange={(check_work) => setDraft({ ...draft, check_work })}
                      />
                    )}
                  </TabPanel>

                  <TabPanel value="permissions" className="space-y-4">
                    {admin ? (
                      <>
                        <ToolScopeSection
                          toolScope={draft.tool_scope}
                          toolsOff={draft.tools_off}
                          disabled={busy}
                          onToolScopeChange={(tool_scope) => setDraft({ ...draft, tool_scope })}
                          onToolsOffChange={(tools_off) => setDraft({ ...draft, tools_off })}
                        />
                        <OutboundPolicyControl
                          value={draft.outbound_policy}
                          disabled={busy}
                          onChange={(outbound_policy) => setDraft({ ...draft, outbound_policy })}
                        />
                        {isLocalApiEndpoint() && (
                          <div className="space-y-2 rounded-field border border-line p-3">
                            <h3 className="text-sm font-medium text-ink">Saved command allowlist</h3>
                            <p className="text-xs text-muted">
                              Manage bash rules allowed without prompting for this workspace.
                            </p>
                            <ApprovalRules workspace={draft.workspace_path.trim() || null} />
                          </div>
                        )}
                      </>
                    ) : (
                      <p className="text-xs text-muted">
                        Tool scopes and outbound policies can only be changed by the workspace owner.
                      </p>
                    )}
                  </TabPanel>

                  {canEditConnectedApps && (
                    <TabPanel value="apps" className="space-y-3">
                      <ConnectedAppsSection
                        agentId={draft.id}
                        appAccounts={appAccounts}
                        connectorScopes={draft.connector_scopes}
                        connectorAccountScopes={draft.connector_account_scopes}
                        connectorShares={draft.connector_shares}
                        busy={busy}
                        onScopesChange={(connector_scopes) => setDraft({ ...draft, connector_scopes })}
                        onAccountScopesChange={(connector_account_scopes) => setDraft({ ...draft, connector_account_scopes })}
                        onSharesChange={(connector_shares) => setDraft({ ...draft, connector_shares })}
                      />
                      <ShadowResultsPanel
                        agentId={draft.id}
                        connectorScopes={draft.connector_scopes}
                        onSharesChanged={(connector_shares) => {
                          // An accepted suggestion is already saved: keep the editor's copies in step so saving it does not undo the change.
                          setDraft((current) => current ? { ...current, connector_shares } : current);
                          setOriginalDraft((current) => current ? { ...current, connector_shares } : current);
                        }}
                      />
                      <TicketsPanel agentId={draft.id} connectorScopes={draft.connector_scopes} isSupportWorker={agents.find((a) => a.id === draft.id)?.is_support_worker === true} />
                      <WorkerLabelsPanel agentId={draft.id} connectorScopes={draft.connector_scopes} />
                      <HistoryLearningPanel agentId={draft.id} connectorScopes={draft.connector_scopes} />
                      <LessonsPanel agentId={draft.id} connectorScopes={draft.connector_scopes} />
                    </TabPanel>
                  )}

                  <TabPanel value="memory" className="space-y-3">
                    {draft.id === null && (
                      <label className="block text-xs text-muted">
                        Starter notes
                        <textarea
                          value={draft.starter_notes}
                          rows={5}
                          onChange={(e) => setDraft({ ...draft, starter_notes: e.target.value })}
                          placeholder={"- The project uses pnpm\n- Releases go out on Fridays"}
                          className={`${FIELD} mt-1 resize-y font-mono`}
                        />
                        <span className="mt-1 block">{t("agentTeam.firstNotesHelp")}</span>
                      </label>
                    )}
                    <label className="flex cursor-pointer items-center gap-2 rounded-md border border-line p-3 text-sm text-ink touch:min-h-11">
                      <input
                        type="checkbox"
                        checked={draft.memory_enabled}
                        disabled={busy}
                        onChange={() => setDraft({ ...draft, memory_enabled: !draft.memory_enabled })}
                      />
                      Use notes: load this agent&apos;s MEMORY.md into each conversation
                    </label>
                    {admin && (
                      <label className="flex cursor-pointer items-center gap-2 rounded-md border border-line p-3 text-sm text-ink touch:min-h-11">
                        <input
                          type="checkbox"
                          checked={draft.coding_tools}
                          disabled={busy}
                          onChange={() => setDraft({ ...draft, coding_tools: !draft.coding_tools })}
                        />
                        Coding tools: web search, subagents, skills and a to-do list
                      </label>
                    )}
                  </TabPanel>

                  <TabPanel value="advanced" className="space-y-4">
                    <label className="flex items-start gap-2 rounded-field border border-line p-3 text-xs">
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={draft.auto_continue}
                        disabled={busy}
                        onChange={() => setDraft({ ...draft, auto_continue: !draft.auto_continue })}
                      />
                      <span>
                        <span className="block text-sm font-medium text-ink">Continue by itself when a reply stops</span>
                        <span className="block text-muted">
                          If the engine goes quiet, runs out of time or hits its length limit, this agent tries again up to 3
                          times without you, only after it made some progress. Nobody is watching those tries, so anything
                          that needs permission waits for an Allow and is denied if nobody answers. Off by default.
                        </span>
                      </span>
                    </label>
                    <fieldset className="space-y-2 rounded-field border border-line p-3 text-xs">
                      <legend className="px-1 text-sm font-medium text-ink">Cache keep-warm</legend>
                      <p className="text-muted">
                        Override whether background keep-alive pings run for idle chats belonging to this agent.
                      </p>
                      <div className="flex flex-wrap gap-2">
                        {(
                          [
                            { id: null, label: "Use global setting" },
                            { id: true, label: "Always keep warm" },
                            { id: false, label: "Never keep warm" },
                          ] as const
                        ).map((opt) => (
                          <label
                            key={String(opt.id)}
                            className={`cursor-pointer rounded-md border px-3 py-1.5 text-xs ${
                              draft.cache_keep_warm === opt.id ? "border-accent bg-inset text-ink" : "border-line text-muted"
                            }`}
                          >
                            <input
                              type="radio"
                              name="cache-keep-warm"
                              className="sr-only"
                              checked={draft.cache_keep_warm === opt.id}
                              disabled={busy}
                              onChange={() => setDraft({ ...draft, cache_keep_warm: opt.id })}
                            />
                            {opt.label}
                          </label>
                        ))}
                      </div>
                    </fieldset>
                  </TabPanel>
                </div>
              </Tabs>
            </form>
          ) : gallery ? (
            <div className="space-y-3">
              {hireSeveral ? (
                <ChooseTeam skipLabel="Skip · back to templates" onSkip={() => setHireSeveral(false)} onHired={onChanged} onUndone={onChanged} />
              ) : (
                <>
                  <button type="button" onClick={() => setHireSeveral(true)} className={BUTTON}>
                    Hire several
                  </button>
                  {hireNote && <p role="status" className="text-xs text-muted">{hireNote}</p>}
                  <TemplatesGallery onAdd={addTemplate} onHire={(template) => void hireOne(template)} />
                </>
              )}
              <button type="button" onClick={() => { setHireSeveral(false); back(); }} className={BUTTON}>
                Back to agents
              </button>
            </div>
          ) : computerOf ? (
            <div className="space-y-3">
              <ComputerView
                agent={computerOf}
                onChanged={onChanged}
                engineSupportsComputers={engines.find((engine) => engine.id === computerOf.provider)?.capabilities.computers}
                engineLabel={engines.find((engine) => engine.id === computerOf.provider)?.label ?? computerOf.provider}
              />
              <button onClick={back} className={BUTTON}>
                Back
              </button>
            </div>
          ) : historyOf ? (
            <div className="space-y-3">
              <AgentHistory key={historyOf.id} agent={historyOf} onRestored={onChanged} />
              <button onClick={back} className={BUTTON}>
                Back
              </button>
            </div>
          ) : pictureOf ? (
            <div className="space-y-3">
              <AgentImageGenerator key={pictureOf.id} agent={pictureOf} onChanged={() => setPictureTick((n) => n + 1)} />
              <button onClick={back} className={BUTTON}>
                Back
              </button>
            </div>
          ) : skillsOf ? (
            <div className="space-y-3">
              <SkillsPanel key={skillsOf.id} agent={skillsOf} />
              <button onClick={back} className={BUTTON}>
                Back
              </button>
            </div>
          ) : notes ? (
            <NotesEditor
              notes={notes}
              busy={busy}
              onText={(text) => setNotes({ ...notes, text, saved: null })}
              onSave={() => saveNotes(false)}
              onOverwrite={() => saveNotes(true)}
              onLoadTheirs={loadTheirs}
              onToggle={(on) => toggleNotesOn(notes.agent, on)}
              onToggleRecall={(on) => toggleRecallOn(notes.agent, on)}
              onAgentChange={(patch) =>
                setNotes((open) => (open ? { ...open, agent: { ...open.agent, ...patch } } : open))
              }
              onReload={loadTheirs}
              onBack={back}
            />
          ) : exporting ? (
            <div className="space-y-3 text-sm">
              <p className="text-muted">
                Saves this agent as one file you can keep or give to someone. It holds the name, title, description and
                instructions. Never its model, folder, approval mode or conversations; an imported copy always starts on
                &quot;Ask first&quot;.
              </p>
              <label className="flex cursor-pointer items-center gap-2 text-xs text-muted">
                <input
                  type="checkbox"
                  checked={exporting.includeNotes}
                  onChange={() => setExporting({ ...exporting, includeNotes: !exporting.includeNotes, notice: null })}
                />
                Include its notes (MEMORY.md) as starter notes. Leave off if they hold private details.
              </label>
              {exporting.notice && <p className="text-xs text-muted">{exporting.notice}</p>}
              <div className="flex gap-2">
                <button onClick={doExport} disabled={busy} className={PRIMARY}>
                  {busy ? "Saving…" : "Save file"}
                </button>
                <button onClick={back} disabled={busy} className={BUTTON}>
                  Done
                </button>
              </div>
            </div>
          ) : migration ? (
            <div className="space-y-3 text-sm">
              {migration.source === null ? (
                <>
                  <p>Choose a source for the instructions and profile details you want to bring in.</p>
                  <div className="flex flex-wrap gap-2">
                    <button type="button" onClick={() => setMigration({ ...migration, source: "grok" })} className={BUTTON}>Grok Bot export</button>
                    <button type="button" onClick={() => setMigration({ ...migration, source: "hermes" })} className={BUTTON}>Hermes Agent export</button>
                    <button
                      type="button"
                      onClick={() => { setOpenBotDatabase(null); setMigration({ ...migration, source: "openbot" }); }}
                      disabled={!canReadOpenBotDatabase}
                      className={BUTTON}
                      title={canReadOpenBotDatabase ? undefined : "Available only when connected to a local backend."}
                    >
                      OpenBot database{canReadOpenBotDatabase ? "" : " · local app only"}
                    </button>
                    <button type="button" onClick={() => setMigration({ ...migration, source: "other" })} className={BUTTON}>Another agent JSON</button>
                  </div>
                  <button type="button" onClick={back} className={BUTTON}>Cancel</button>
                </>
              ) : migration.source === "openbot" ? (
                <>
                  <input
                    ref={openBotDatabaseInput}
                    type="file"
                    accept=".db,.sqlite,.sqlite3,application/vnd.sqlite3"
                    className="hidden"
                    aria-label="Choose OpenBot database"
                    onChange={(event) => previewOpenBotDatabase(event.target.files?.[0])}
                  />
                  <p>
                    Choose the OpenBot <code>openbot.db</code> file. Close OpenBot first so its latest changes are saved.
                    The read-only file can be up to 128 MB and must use a supported schema version.
                  </p>
                  <p className="text-xs text-muted">
                    The file is sent only to the local Suparagent backend for preview and discarded afterward. Only
                    agent names, titles and role text are returned; memories, skills, routines, connections, messages,
                    credentials, tools and other settings are not imported. This option is unavailable on hosted accounts.
                  </p>
                  {!openBotDatabase ? (
                    <button
                      type="button"
                      onClick={() => openBotDatabaseInput.current?.click()}
                      disabled={busy}
                      className={PRIMARY}
                    >
                      {busy ? "Reading…" : "Choose openbot.db"}
                    </button>
                  ) : (
                    <>
                      <p className="text-xs text-muted">Found {openBotDatabase.profiles.length} agent{openBotDatabase.profiles.length === 1 ? "" : "s"} in schema version {openBotDatabase.schema_version}. Choose one to review; import the others one at a time.</p>
                      <div className="max-h-64 space-y-2 overflow-auto rounded-md border border-line p-2">
                        {openBotDatabase.profiles.map((profile) => (
                          <button
                            key={profile.key}
                            type="button"
                            onClick={() => reviewOpenBotDatabaseProfile(profile)}
                            className="block w-full rounded-md px-3 py-2 text-left hover:bg-hover"
                          >
                            <span className="block font-medium">{profile.name}</span>
                            {profile.title && <span className="block text-xs text-muted">{profile.title}</span>}
                          </button>
                        ))}
                      </div>
                      <button
                        type="button"
                        onClick={() => { setOpenBotDatabase(null); openBotDatabaseInput.current?.click(); }}
                        disabled={busy}
                        className={BUTTON}
                      >
                        Choose another file
                      </button>
                    </>
                  )}
                  <button type="button" onClick={back} disabled={busy} className={BUTTON}>Cancel</button>
                </>
              ) : (
                <>
                  <p>
                    {migration.source === "grok"
                      ? canReadLocalBackend ? "Copy the bundle prompt into Grok Bot, then paste its versioned manifest for roster preview." : "Copy the basic single-profile prompt into Grok Bot, then paste its JSON reply below."
                      : migration.source === "hermes"
                        ? canReadLocalBackend ? "Copy the bundle prompt into Hermes Agent, then paste its versioned manifest for roster preview." : "Copy the basic single-profile prompt into Hermes Agent, then paste its JSON reply below."
                        : "Paste one native agent JSON export. We will read its name, title, description and instructions."}
                  </p>
                  {migration.source === "grok" || migration.source === "hermes" ? (
                    <details className="rounded-md border border-line p-3">
                      <summary className="cursor-pointer font-medium">Export prompt</summary>
                      <div className="mt-2 space-y-2">
                        <textarea readOnly aria-label={`${migration.source} export prompt`} value={migration.source === "hermes" ? canReadLocalBackend ? HERMES_AGENT_EXPORT_PROMPT : HERMES_AGENT_BASIC_EXPORT_PROMPT : canReadLocalBackend ? GROK_AGENT_EXPORT_PROMPT : GROK_AGENT_BASIC_EXPORT_PROMPT} rows={9} className={`${FIELD} font-mono text-xs`} />
                        <button type="button" onClick={copyMigrationPrompt} className={BUTTON}>{migration.copied ? "Copied" : "Copy prompt"}</button>
                      </div>
                    </details>
                  ) : migration.source === "other" ? (
                    <div className="rounded-md border border-line p-3 text-xs text-muted">Expected fields: name, title, description and instructions. Other settings are ignored.</div>
                  ) : null}
                  {migration.source === "grok" || migration.source === "hermes" ? (
                    <>
                      <input ref={migrationFileInput} type="file" accept=".json,.zip,application/json,application/zip" className="hidden" aria-label="Choose migration manifest file" onChange={(event) => previewAgentMigrationFile(event.target.files?.[0])} />
                      <div className="rounded-md border border-line p-3">
                        <p className="text-xs text-muted">On the local app, pasted JSON and JSON/ZIP files are previewed as a full roster. Hosted accounts use the basic single-profile paste fallback. File content is sent only to this device&apos;s Suparagent backend.</p>
                        <button type="button" onClick={() => migrationFileInput.current?.click()} disabled={!canReadLocalBackend || busy} title={!canReadLocalBackend ? "Available only in the local app." : undefined} className={`${BUTTON} mt-2`}>
                          Choose manifest file{canReadLocalBackend ? "" : " · local app only"}
                        </button>
                        {!canReadLocalBackend && <p className="mt-1 text-xs text-muted">File import is unavailable for hosted accounts. Paste the source response below instead.</p>}
                      </div>
                      {migrationFilePreview && (
                        <div className="space-y-2 rounded-md border border-line p-3">
                          <p className="font-medium">{migrationFilePreview.profiles.length} profile{migrationFilePreview.profiles.length === 1 ? "" : "s"} found · {migrationFilePreview.source}</p>
                          {migrationFilePreview.skipped.length > 0 && <p className="text-xs text-muted">Skipped from manifest: {migrationFilePreview.skipped.join(", ")}</p>}
                          <div className="max-h-56 space-y-1 overflow-auto">
                            {migrationFilePreview.profiles.map((profile) => (
                              <div key={profile.key} className="rounded-md px-3 py-2 hover:bg-hover">
                                <p className="font-medium">{profile.name}{profile.title ? ` · ${profile.title}` : ""}</p>
                                <p className="mt-1 text-xs text-muted">Included: {["name", "title", "description", "instructions", ...(profile.document.notes ? ["notes"] : []), ...(Array.isArray(profile.document.skills) && profile.document.skills.length ? ["text-only skills"] : [])].filter((field) => field === "name" ? Boolean(profile.name) : field === "title" ? Boolean(profile.title) : field === "notes" || field === "text-only skills" ? true : Boolean((profile.document.agent as Record<string, unknown> | undefined)?.[field])).join(", ") || "None"}</p>
                                <p className="mt-1 text-xs text-muted">Skipped: {profile.skipped.length ? profile.skipped.join(", ") : "None"}</p>
                                <p className="mt-1 text-xs text-muted">Redacted: {profile.redacted.length ? profile.redacted.join(", ") : "None"}</p>
                                <button type="button" onClick={() => reviewMigrationFileProfile(profile)} className={`${BUTTON} mt-2`}>Review profile</button>
                              </div>
                            ))}
                          </div>
                          <button type="button" onClick={() => { setMigrationFilePreview(null); migrationFileInput.current?.click(); }} disabled={busy || !canReadLocalBackend} className={BUTTON}>Choose another file</button>
                        </div>
                      )}
                    </>
                  ) : null}
                  <label className="block space-y-1">
                    <span className="text-xs font-medium">{migration.source === "grok" || migration.source === "hermes" ? canReadLocalBackend ? "Paste versioned manifest" : "Paste basic agent JSON" : "Paste JSON export"}</span>
                    <textarea
                      aria-label="Paste agent setup JSON"
                      value={migration.text}
                      onChange={(event) => setMigration({ ...migration, text: event.target.value, copied: false })}
                      rows={9}
                      className={`${FIELD} font-mono text-xs`}
                      placeholder={migration.source === "grok" || migration.source === "hermes" ? canReadLocalBackend ? '{"format":"suparagent.agent-migration","version":1,"source":"grok","agents":[...]}' : '{"name":"Research assistant","instructions":"..."}' : '{"name":"Research assistant","instructions":"..."}'}
                    />
                  </label>
                  <p className="text-xs text-muted">
                    On hosted accounts, paste creates one basic profile from name, title, description and instructions.
                    Local manifest preview can include notes and text-only skills. Credentials, connections, routines,
                    executable skills, files and conversation history are excluded.
                  </p>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={previewMigration}
                      disabled={!migration.text.trim() || busy}
                      className={PRIMARY}
                    >
                      {busy ? "Previewing…" : canReadLocalBackend && (migration.source === "grok" || migration.source === "hermes") ? "Preview manifest roster" : "Review import"}
                    </button>
                    <button type="button" onClick={back} disabled={busy} className={BUTTON}>Cancel</button>
                  </div>
                </>
              )}
            </div>
          ) : importing ? (
            <div className="space-y-3 text-sm">
              {importing.migration ? (
                <>
                  <div className="rounded-md border border-line p-3">
                    <p className="font-medium">Source: {importing.migration.sourceLabel}</p>
                    {importing.migration.mappingNotice && (
                      <p className="mt-1 text-xs text-muted">{importing.migration.mappingNotice}</p>
                    )}
                    <p className="mt-1 text-xs text-muted">
                      The following fields will be copied to a new agent. It starts on &quot;Ask first&quot; with the
                      default model and its own folder.
                    </p>
                    <dl className="mt-3 space-y-2">
                      <div>
                        <dt className="text-xs font-medium text-muted">Name</dt>
                        <dd className="break-words">{importing.migration.name}</dd>
                      </div>
                      <div>
                        <dt className="text-xs font-medium text-muted">Title</dt>
                        <dd className="break-words">{importing.migration.title || "Not provided"}</dd>
                      </div>
                      <div>
                        <dt className="text-xs font-medium text-muted">Description</dt>
                        <dd className="max-h-20 overflow-auto whitespace-pre-wrap break-words">
                          {importing.migration.description || "Not provided"}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-xs font-medium text-muted">Instructions</dt>
                        <dd>
                          <details className="mt-1">
                            <summary className="cursor-pointer">Review full instructions</summary>
                            <div className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded border border-line p-2 text-xs">
                              {importing.migration.instructions}
                            </div>
                          </details>
                        </dd>
                      </div>
                    </dl>
                  </div>
                  <p className="text-xs text-muted">
                    {importing.migration
                      ? "Only the reviewed profile fields and optional notes or text-only skills can be copied. Schedules, tools, files, avatars, conversations and full workspace state are not imported."
                      : "Skills, routines, connected apps, credentials, memories, tools, files and chat history are not transferred. Configure those separately after reviewing the agent."}
                  </p>
                  {importing.migrationFileProfile && (
                    <div className="rounded-md border border-line p-3 text-xs">
                      <p className="font-medium">Preview details</p>
                      <p className="mt-1">Skipped: {importing.migrationFileProfile.skipped.length ? importing.migrationFileProfile.skipped.join(", ") : "None reported"}</p>
                      <p className="mt-1">Redacted: {importing.migrationFileProfile.redacted.length ? importing.migrationFileProfile.redacted.join(", ") : "None reported"}</p>
                    </div>
                  )}
                </>
              ) : (
                <p>
                  Add <span className="font-medium">{importing.name}</span> as a new agent. It starts on &quot;Ask first&quot;
                  with the default model and its own folder; a name already in use gets a number.
                </p>
              )}
              {importing.hasNotes && (
                <label className="flex cursor-pointer items-center gap-2 text-xs text-muted">
                  <input
                    type="checkbox"
                    checked={importing.includeNotes}
                    onChange={() => setImporting({ ...importing, includeNotes: !importing.includeNotes })}
                  />
                  Include notes as starter notes
                </label>
              )}
              {importing.hasSkills && (
                <label className="flex cursor-pointer items-center gap-2 text-xs text-muted">
                  <input type="checkbox" checked={importing.includeSkills} onChange={() => setImporting({ ...importing, includeSkills: !importing.includeSkills })} />
                  Include text-only skills; imported skills start disabled
                </label>
              )}
              <div className="flex gap-2">
                <button
                  onClick={() => run(() => api.importAgent(importing.document, importing.includeNotes, importing.includeSkills), back)}
                  disabled={busy}
                  className={PRIMARY}
                >
                  {busy ? "Adding…" : "Add agent"}
                </button>
                <button onClick={back} disabled={busy} className={BUTTON}>
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="mb-3 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Button variant="primary" onClick={() => (setStage("describe"))}>
                      {t("sidebar.newAgent")}
                    </Button>
                    {onSetupChat && admin && (
                      <Button
                        variant={showSetupChat ? "secondary" : "ghost"}
                        aria-expanded={showSetupChat}
                        onClick={() => setShowSetupChat((open) => !open)}
                      >
                        Create by chatting
                      </Button>
                    )}
                    <Button onClick={() => setGallery(true)}>Templates…</Button>
                    <Button onClick={() => { setError(null); setOpenBotDatabase(null); setMigration({ source: null, text: "", copied: false }); }}>
                      Migrate…
                    </Button>
                    <Button onClick={() => fileInput.current?.click()}>Import…</Button>
                  </div>
                  <label className="flex min-h-9 cursor-pointer items-center gap-2 px-1 text-xs text-muted touch:min-h-11">
                    <input type="checkbox" checked={showArchived} onChange={() => setShowArchived((on) => !on)} />
                    {t("sidebar.showArchived")}
                  </label>
                </div>
                {searchEnabled && (
                  <label className="block w-full">
                    <span className="sr-only">Search agents</span>
                    <input
                      type="search"
                      aria-label="Search agents"
                      value={agentFilter}
                      onChange={(event) => setAgentFilter(event.target.value)}
                      placeholder="Search agents"
                      className={`${FIELD} h-9 py-1.5`}
                    />
                  </label>
                )}
                {showSetupChat && onSetupChat && admin && (
                  <AgentSetupEntry
                    agents={agents}
                    engines={engines}
                    onStart={onSetupChat}
                    onCreateLead={() => {
                      openDraft({ ...EMPTY });
                      setRoleChoice({ id: null, value: true });
                    }}
                    onUseForm={() => {
                      setShowSetupChat(false);
                      openDraft({ ...EMPTY });
                    }}
                  />
                )}
              </div>
              {visible.length === 0 ? (
                <p className="text-sm text-muted">
                  No agents yet. An agent keeps its own instructions, model, workspace, approval mode and notes.
                </p>
              ) : filteredAgents.length === 0 ? (
                <p className="text-sm text-muted">No agents match that search.</p>
              ) : (
                <>
                {unavailableEngines.length > 0 && (
                  <div role="status" aria-label="AI connection status" className="mb-2 flex min-w-0 items-center gap-2 rounded-field border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-xs text-warning">
                    <p className="min-w-0 flex-1 truncate" title={unavailableEngines.map((engine) => `${engine.label}: ${engine.signed_in === false ? "not signed in" : engine.reason ?? "unavailable"}`).join(" · ")}>
                      Connect an AI: {unavailableEngines.map((engine) => `${engine.label} ${engine.signed_in === false ? "is not signed in" : engine.reason ?? "is unavailable"}`).join(" · ")}
                    </p>
                    <Link href="/settings/engines/" className="shrink-0 font-medium underline underline-offset-2">Engine settings</Link>
                  </div>
                )}
                <ul className="space-y-1">
                  {filteredAgents.map((agent) => {
                    const archived = agent.archived_at !== null;
                    const engine = engines.find((candidate) => candidate.id === agent.provider);
                    const description = agent.description?.trim() || (agent.title?.trim() ? "" : agent.instructions?.trim() || "No description yet.");
                    return (
                      <li key={agent.id} className="rounded-card border border-line bg-raised px-2.5 py-1.5">
                        <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
                          <div className="flex min-w-0 flex-1 items-start gap-3">
                            <AgentImage agentId={agent.id} name={agent.name} size="md" tick={pictureTick} />
                            <div className="min-w-0 flex-1 space-y-0">
                              <div className="flex min-w-0 flex-wrap items-center gap-1.5 leading-4">
                                <p className="min-w-0 truncate text-sm font-semibold text-ink">{agent.name}</p>
                                {agent.title?.trim() && <span className="min-w-0 max-w-[12rem] truncate rounded-full border border-line px-1.5 py-0.5 text-[11px] font-medium text-muted" title={agent.title}>{agent.title}</span>}
                                {agent.pinned && <Badge tone="accent">Pinned</Badge>}
                                {archived && <Badge>Archived</Badge>}
                                {engine?.available === false && <span role="img" className="inline-block size-2 shrink-0 rounded-full bg-warning" title={engine.reason ?? `${engine.label} is not available`} aria-label={`${engine.label} is not available`} />}
                              </div>
                              {description && <p className="truncate text-xs leading-4 text-muted" title={description}>{description}</p>}
                              <div className="flex min-w-0 flex-wrap gap-1" role="group" aria-label="Agent configuration">
                                <Badge className="max-w-full truncate !px-1.5 !py-0 text-[10px]">{engine?.label ?? agent.provider}</Badge>
                                <Badge className="max-w-full truncate !px-1.5 !py-0 text-[10px]">{modelLabel(agent.model)}</Badge>
                                <Badge className="max-w-full truncate !px-1.5 !py-0 text-[10px]">{approvalModeLabel(agent.approval_mode)}</Badge>
                              </div>
                            </div>
                          </div>
                          <div className="flex shrink-0 flex-wrap items-center gap-1" role="group" aria-label={`Actions for ${agent.name}`}>
                            <Button size="sm" variant="secondary" onClick={() => openDraft(toDraft(agent))} disabled={busy}>Edit</Button>
                            <Button size="sm" variant="ghost" onClick={() => openNotes(agent)} disabled={busy}>Notes</Button>
                            <Button size="sm" variant="ghost" onClick={() => setSkillsOf(agent)} disabled={busy}>Skills</Button>
                            <Button size="sm" variant="ghost" onClick={() => setHistoryOf(agent)} disabled={busy}>History</Button>
                            <Button size="sm" variant="ghost" onClick={() => setPictureOf(agent)} disabled={busy}>Picture</Button>
                            {!archived && <Button size="sm" variant="ghost" onClick={() => setComputerOf(agent)} disabled={busy}>Computer</Button>}
                            <Menu
                              align="start"
                              trigger={<IconButton label={`More actions for ${agent.name}`} disabled={busy}><Ellipsis size={18} aria-hidden="true" /></IconButton>}
                            >
                              {!archived && <MenuItem onSelect={() => run(() => api.duplicateAgent(agent.id))}>Duplicate</MenuItem>}
                              {!archived && <MenuItem onSelect={() => run(() => api.updateAgent(agent.id, { pinned: !agent.pinned }))}>{agent.pinned ? "Unpin" : "Pin"}</MenuItem>}
                              <MenuItem onSelect={() => setExporting({ agent, includeNotes: false, notice: null })}>Export</MenuItem>
                              <MenuItem onSelect={() => run(() => api.updateAgent(agent.id, { archived: !archived }))}>{archived ? "Restore" : "Archive"}</MenuItem>
                              <MenuSeparator />
                              <MenuItem onSelect={() => setDeleteConfirm(agent)} danger>Delete</MenuItem>
                            </Menu>
                          </div>
                        </div>
                        {deleteConfirm?.id === agent.id && (
                          <div ref={deleteConfirmationRef} role="alert" className="mt-3 rounded-md border border-danger/50 p-3 pb-4 text-xs">
                            <p className="font-medium">Delete {agent.name} permanently?</p>
                            <p className="mt-1 text-muted">
                              This removes the agent, its notes and skills, and its computer. Its conversations stay in history
                              but become unlinked and continue without this agent&apos;s instructions. Its workspace folder stays;
                              routines assigned to it will be safely turned off. This cannot be undone.
                            </p>
                            <div className="mt-2 flex flex-wrap gap-2">
                              <button ref={keepAgentRef} onClick={() => setDeleteConfirm(null)} disabled={busy} className={SMALL}>
                                Keep agent
                              </button>
                              <button
                                onClick={() => run(() => api.deleteAgent(agent.id), () => setDeleteConfirm(null))}
                                disabled={busy}
                                className={`${SMALL} border-danger/50 text-danger`}
                              >
                                {busy ? "Deleting…" : "Delete permanently"}
                              </button>
                            </div>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
                </>
              )}
              <input
                ref={fileInput}
                type="file"
                accept=".json,application/json"
                className="hidden"
                aria-label="Agent file to import"
                onChange={(e) => pickImport(e.target.files?.[0])}
              />
            </>
          )}
    </Dialog>
  );
}

function NotesEditor({
  notes,
  busy,
  onText,
  onSave,
  onOverwrite,
  onLoadTheirs,
  onToggle,
  onToggleRecall,
  onAgentChange,
  onReload,
  onBack,
}: {
  notes: NotesState;
  busy: boolean;
  onText: (text: string) => void;
  onSave: () => void;
  onOverwrite: () => void;
  onLoadTheirs: () => void;
  onToggle: (on: boolean) => void;
  onToggleRecall: (on: boolean) => void;
  onAgentChange: (patch: Partial<Agent>) => void;
  onReload: () => void;
  onBack: () => void;
}) {
  const t = useT();
  const { memory } = notes;
  if (!memory) return <p className="text-sm text-muted">Loading notes…</p>;
  const gauge = memoryGauge(memory);
  const dirty = notes.text !== memory.text;
  const enabled = notes.agent.memory_enabled ?? true;
  const recall = notes.agent.recall_enabled ?? true;
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted">
        Notes this agent keeps between conversations, in <span className="font-mono break-all">{memory.path}</span>. Only
        the first {memory.max_lines} lines load into each conversation. Anything that looks like a password or key is
        replaced when saved.
      </p>
      <div>
        <div className="h-1.5 w-full overflow-hidden rounded bg-hover" aria-hidden="true">
          <div className={`h-full ${GAUGE_COLOR[gauge.level]}`} style={{ width: `${gauge.percent}%` }} />
        </div>
        <p className={`mt-1 text-xs ${gauge.level === "over" ? "text-danger" : "text-muted"}`}>{gauge.text}</p>
      </div>
      <textarea
        value={notes.text}
        rows={12}
        onChange={(e) => onText(e.target.value)}
        aria-label="Notes"
        placeholder={"- Facts this agent should remember\n- One per line"}
        className={`${FIELD} resize-y font-mono`}
      />
      {notes.conflict && (
        <div role="alert" className="rounded-md border border-warning/60 p-3 text-xs">
          <p>{t("agentTeam.agentNotesConflict")}</p>
          <div className="mt-2 flex gap-2">
            <button onClick={onLoadTheirs} disabled={busy} className={SMALL}>
              Load its version
            </button>
            <button onClick={onOverwrite} disabled={busy} className={SMALL}>
              Overwrite with mine
            </button>
          </div>
        </div>
      )}
      {notes.saved && <p className="text-xs text-muted">{notes.saved}</p>}
      <label className="flex cursor-pointer items-center gap-2 text-xs text-muted">
        <input type="checkbox" checked={enabled} disabled={busy} onChange={() => onToggle(!enabled)} />
        Use notes in this agent&apos;s conversations
      </label>
      <label className="flex cursor-pointer items-center gap-2 text-xs text-muted">
        <input type="checkbox" checked={recall} disabled={busy || !enabled} onChange={() => onToggleRecall(!recall)} />
        Recall before each message: add matching topic notes and passages from earlier conversations to the message
        (shown as a &ldquo;Recalled&rdquo; chip)
      </label>
      <div className="flex gap-2">
        <button onClick={onSave} disabled={busy || !dirty} className={PRIMARY}>
          {busy ? "Saving…" : "Save notes"}
        </button>
        <button onClick={onBack} disabled={busy} className={BUTTON}>
          {dirty ? "Discard" : "Done"}
        </button>
      </div>
      <MemoryPanel agent={notes.agent} onAgentChange={onAgentChange} onNotesChanged={() => !dirty && onReload()} />
      <SkillsPanel key={notes.agent.id} agent={notes.agent} />
    </div>
  );
}

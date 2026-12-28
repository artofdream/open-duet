"use client";

import Link from "next/link";
import { RefreshCw, X } from "lucide-react";
import { useVersionUpdate } from "@/lib/use-version-update";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { api, ApiError, isLaunchTokenMissing, type Agent, type AgentFolder, type Engine, type LocalStatus, type NotificationPreferences, type Thread } from "@/lib/api";
import { notifyApprovalNeeded, notifyTurnCompletion } from "@/lib/desktop-notifications";
import { PointOverlay, type PointResult } from "./PointOverlay";
import { captureDesktopFrame, captureFrame, desktopPointBridge, PointCancelled, PointDesktopError, pointAvailable, type CapturedFrame } from "@/lib/point-capture";
import { currentPointSupport, withPicture, type PointedDraft, type ScreenPickDraft } from "@/lib/point";
import { readPointEnabled, subscribePointPrefs } from "@/lib/point-preferences";
import { activeAgents, approvalModeLabel, modelLabel } from "@/lib/agents";
import { pendingApprovals, type NeedsYouItem } from "@/lib/transcript";
import { attachmentProblem, conversationUsage, formatCost, formatTokens, MAX_ATTACHMENTS } from "@/lib/everyday";
import { FilesPanel } from "./FilesPanel";
import { UsageView } from "./UsagePanel";
import { SkillsPanel } from "./SkillsPanel";
import { runPrompt } from "@/lib/recorded-runs";
import { Inspector } from "@/components/shell/Inspector";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { computerChip } from "@/lib/computers";
import { AgentsPanel } from "./AgentsPanel";
import { NotificationBell } from "./NotificationBell";
import { LanguageSelect } from "@/components/settings/LanguageSelect";
import { RoutinesPanel } from "./RoutinesPanel";
import { attentionCountForRoutines } from "@/lib/automations";
import { WorkflowsPanel } from "@/components/workflows/WorkflowsPanel";
import { PlannerPanel } from "./PlannerPanel";
import { EngineModelFields } from "./EngineModelFields";
import { ComputerView } from "./ComputerPanel";
import { ApprovalsPanel } from "@/components/approvals/ApprovalsPanel";
import type { Remembered } from "./items";
import { Composer } from "./Composer";
import { MeetingCard } from "./MeetingCard";
import { Conversation } from "./Conversation";
import { ForkPanel } from "./ForkPanel";
import { WaitingRoutineQuestions } from "./WaitingRoutineQuestions";
import { NeedsYouCard } from "./NeedsYouCard";
import { ChatHeader } from "./ChatHeader";
import { CommandPalette } from "@/components/shell/CommandPalette";
import { publishAutomationsAttention, RESET_CHAT_VIEWS_EVENT } from "@/components/shell/NavRail";
import { Sidebar } from "@/components/shell/Sidebar";
import { ICON_RAIL_WIDTH, SidebarResizeHandle } from "@/components/shell/SidebarResizeHandle";
import { NAV_RAIL_WIDTH, clampSidebarWidth, readSidebarWidth } from "@/lib/sidebar-resize";
import {
  isSidebarToggleShortcut,
  readInterfaceMode,
  readRememberedRightPanel,
  readSidebarDensity,
  saveRememberedRightPanel,
  saveSidebarDensity,
  subscribeSidebarPrefs,
  type InterfaceMode,
  type RememberedRightPanel,
  type SidebarDensity,
} from "@/lib/sidebar-preferences";
import { Drawer } from "@/components/ui/Drawer";
import { SIDEBAR_AND_PANEL_FIT, SIDEBAR_INLINE, useMediaQuery } from "@/lib/use-media-query";
import { useT } from "@/lib/use-i18n";
import { reportPresence } from "@/lib/presence";
import { readCachedPreference, resolveEngineModel, writeCachedPreference } from "@/lib/engine-selection";
import { EMPTY_QUEUED_FOLLOW_UPS, loadQueuedFollowUps, MAX_FOLLOW_UP_TEXT_CHARS, MAX_QUEUED_FOLLOW_UPS, newQueuedFollowUp, saveQueuedFollowUps, subscribeQueuedFollowUps, type QueuedFollowUp } from "@/lib/queued-follow-ups";
import { chatRouteHref, parsePanel, type Panel } from "@/lib/panel";
import { parseSkillCommand, skillErrorText, toggleSkill, learnableTurn, type SkillSummary, type SkillLearnSource } from "@/lib/skills";
import { RoomList } from "./RoomList";
import { RoomView } from "./RoomView";
import { collaboration, type TeamState } from "@/lib/collaboration";
import { WorkspaceSwitcher } from "@/components/shell/WorkspaceSwitcher";
import { useSession } from "@/components/AuthGate";
import { can } from "@/lib/permissions";
import { buildAnnotatedMessage, type CitationAttachment, type ReplyTarget } from "@/lib/citations";
import {
  addFailedSend,
  loadFailedSends,
  newFailedSend,
  removeFailedSend,
  subscribeFailedSends,
  updateFailedSendError,
  type FailedSend,
} from "@/lib/failed-sends";
import { ComposerFailedSends } from "./ComposerFailedSends";
import { measureContextWindow } from "@/lib/context-window";
import { ContextWarning } from "./ContextWarning";
import { isFindShortcut } from "@/lib/chat-find";
import { isMacPlatform } from "@/lib/citations-dom";
import { onboarding } from "@/lib/onboarding";
import { loadDraft } from "@/lib/drafts";
import { TeamPanel } from "./TeamPanel";
import { parseRoom, roomHref } from "@/lib/rooms";
import { chatAppLink, chatWebLink, type ChatTarget } from "@/lib/chat-link";
import { copyToClipboard } from "@/lib/clipboard";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { useToast } from "@/components/ui/Toast";
import { canUndo, latestTaskSnapshot, undoImpact } from "@/lib/workspace-undo";
import { BASE_PATH } from "@/lib/paths";
import { useThreadStream } from "./useThreadStream";
import type { NeedsYouSnapshot } from "@/lib/needs-you";
import { WorkspacePanel } from "./WorkspacePanel";
import { InboxPanel } from "@/components/inbox/InboxPanel";
import { AgentDrawerPanel } from "./AgentDrawerPanel";
import { AgentSettingsSidePanel } from "./AgentSettingsSidePanel";
import { AGENT_INSPECTOR_SECTIONS, type AgentInspectorSectionId } from "@/lib/agent-inspector-sections";
import { useWorkspaceTab } from "@/lib/use-workspace-tab";

const LIST_REFRESH_MS = 15_000;
const COMPUTER_STATUS_REFRESH_MS = 15_000;
const emptyQueuedFollowUpsSnapshot = () => EMPTY_QUEUED_FOLLOW_UPS;

type Gate =
  | { phase: "loading" }
  | { phase: "unreachable" }
  // The backend wants the desktop app's launch token: this page is not in the app's window.
  | { phase: "locked" }
  | { phase: "ready"; status: LocalStatus };

function parseThreadId(raw: string | null): number | null {
  return raw !== null && /^\d+$/.test(raw) ? Number(raw) : null;
}

// What went wrong with a rename, archive or delete, in words a person can act on.
function manageErrorText(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === "turn_running") return "Stop the running answer first.";
    return err.message || "That did not work.";
  }
  return "Could not reach the backend.";
}

// Says what went wrong in words a person can act on.
// A typed `/name` adds that skill to the ones already picked, within the limit.
function toggleSkillOn(chosen: string[], name: string): string[] {
  return chosen.includes(name) ? chosen : toggleSkill(chosen, name);
}

function sendErrorText(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === "skill_unavailable") return skillErrorText(err);
    if (err.code === "turn_running") return "An answer to the last message is still running.";
    if (err.code === "session_broken")
      return "The engine can no longer find this conversation. Start a new session to continue.";
    return err.message || "Could not send the message.";
  }
  return "Could not reach the backend.";
}

function Notice({
  title,
  children,
  action,
}: {
  title: string;
  children: React.ReactNode;
  action?: { label: string; onClick: () => void };
}) {
  return (
    <div className="flex flex-1 items-center justify-center p-6">
      <section className="max-w-md rounded-card border border-line bg-raised p-5">
        <h2 className="text-base font-semibold">{title}</h2>
        <div className="mt-1 text-sm text-muted">{children}</div>
        {action && (
          <button
            onClick={action.onClick}
            className="mt-3 cursor-pointer rounded-field border border-line px-3 py-1.5 text-sm font-medium hover:bg-hover"
          >
            {action.label}
          </button>
        )}
      </section>
    </div>
  );
}

// The chat: a list of conversations and one conversation, on the durable threads
// API. The page keeps nothing that matters: every conversation lives in the
// backend, and the open one is replayed from its stored events.
export function ChatApp() {
  const t = useT();
  const router = useRouter();
  const params = useSearchParams();
  const threadId = parseThreadId(params.get("thread"));
  const roomId = parseRoom(params.get("room"));
  const [teamOpen, setTeamOpen] = useState(false);
  const [roomTitle, setRoomTitle] = useState<{ id: number | "new"; name: string } | null>(null);
  const updateRoomTitle = useCallback((name: string) => {
    if (roomId === null) return;
    setRoomTitle(current => current?.id === roomId && current.name === name ? current : { id: roomId, name });
  }, [roomId]);
  const [teamState, setTeamState] = useState<TeamState | null>(null);
  const [inspectedAgentId, setInspectedAgentId] = useState<number | null>(null);
  const { session } = useSession();
  // Notifications, "needs you", setup progress and audio settings belong to the workspace's admins: a member's
  // session is refused them, so the page does not ask. An unknown session (null) behaves as before.
  const fullAccess = session === null || session.scopes.includes("admin");
  // Creating and managing agents is its own permission for a member (a reply-only member is not offered it).
  const mayManageAgents = can(session?.permissions, "agents");

  const [gate, setGate] = useState<Gate>({ phase: "loading" });
  // Bumped by "Check again": Claude may have been installed or signed in since.
  const [statusTick, setStatusTick] = useState(0);
  const [threads, setThreads] = useState<Thread[] | null>(null);
  const [openedThread, setOpenedThread] = useState<Thread | null>(null);
  // Bumped to ask for a fresh thread list (after a send, a reset, a poll).
  const [listTick, setListTick] = useState(0);
  // Below the sidebar breakpoint the conversation list is a drawer.
  const [drawerOpen, setDrawerOpen] = useState(false);
  const sidebarRef = useRef<HTMLElement>(null);
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => readSidebarWidth());
  const sidebarDensity = useSyncExternalStore<SidebarDensity>(
    subscribeSidebarPrefs,
    () => readSidebarDensity(),
    () => "comfortable",
  );
  const interfaceMode = useSyncExternalStore<InterfaceMode>(
    subscribeSidebarPrefs,
    () => readInterfaceMode(),
    () => "simple",
  );
  const [customSections, setCustomSections] = useState<string[]>([]);
  const [newFolderId, setNewFolderId] = useState<string | null>(null);
  const [viewportWidth, setViewportWidth] = useState<number | undefined>(
    typeof window !== "undefined" ? window.innerWidth : undefined,
  );
  const sidebarInline = useMediaQuery(SIDEBAR_INLINE);
  const widePanelFit = useMediaQuery(SIDEBAR_AND_PANEL_FIT);
  const forkInline = useMediaQuery("(min-width: 960px)");
  // In collapsed Icon Rail mode (72px wide), side-by-side right panels comfortably fit from 960px up.
  const inspectorInline = sidebarDensity === "icons" ? forkInline : widePanelFit;
  const rememberedPanel = useSyncExternalStore<RememberedRightPanel | null>(
    subscribeSidebarPrefs,
    readRememberedRightPanel,
    () => null,
  );
  // The right-hand inspector page: URL (?panel=...) wins; otherwise keep the last open desktop panel alive across thread switches/new chats.
  const urlPanel = parsePanel(params.get("panel"));
  const panel: Panel | null = urlPanel ?? (sidebarInline ? rememberedPanel : null);
  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!isSidebarToggleShortcut(event)) return;
      event.preventDefault();
      saveSidebarDensity(readSidebarDensity() === "icons" ? "comfortable" : "icons");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const setPanel = (next: Panel | null) => {
    saveRememberedRightPanel(
      next === "inbox" || next === "agent" || next === "computer" || next === "usage" ? next : null,
    );
    router.replace(chatRouteHref(params.toString(), next));
  };
  const persistentPanel: Panel | null = inspectorInline ? panel : null;
  const openThreadInPlace = (nextThreadId: number) => {
    setDrawerOpen(false);
    setModelDraft(null);
    router.push(chatRouteHref(`thread=${nextThreadId}`, persistentPanel));
  };
  const [draft, setDraft] = useState(() => params.get("draft") ?? "");
  const [pendingFirstTask, setPendingFirstTask] = useState<string | null>(null);
  const [firstTaskSuggestion, setFirstTaskSuggestion] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const subscribeToThreadQueue = useCallback(
    (subscriber: () => void) => threadId === null ? () => {} : subscribeQueuedFollowUps(threadId, subscriber),
    [threadId],
  );
  const getThreadQueue = useCallback(
    () => threadId === null ? EMPTY_QUEUED_FOLLOW_UPS : loadQueuedFollowUps(threadId),
    [threadId],
  );
  const threadQueuedFollowUps = useSyncExternalStore(
    subscribeToThreadQueue,
    getThreadQueue,
    emptyQueuedFollowUpsSnapshot,
  );
  const currentThreadIdRef = useRef(threadId);
  useEffect(() => { currentThreadIdRef.current = threadId; }, [threadId]);
  const queuedDrainRef = useRef(false);
  const [queuedTurn, setQueuedTurn] = useState<{ threadId: number; turnId: number } | null>(null);
  const [queuedSending, setQueuedSending] = useState(false);
  const [failedQueued, setFailedQueued] = useState<{ threadId: number; id: string } | null>(null);
  const [focusComposer, setFocusComposer] = useState(false);
  const [meetingOpenThreadId, setMeetingOpenThreadId] = useState<number | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [answering, setAnswering] = useState<string | null>(null);
  const [approvalErrors, setApprovalErrors] = useState<Record<string, string>>({});
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const [linkCopied, setLinkCopied] = useState(false);
  const toast = useToast();
  const [undoOpen, setUndoOpen] = useState(false);
  const [undoBusy, setUndoBusy] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [manageError, setManageError] = useState<string | null>(null);
  // The turn Stop was pressed for; cleared by the turn ending, which is what
  // the button waits for.
  const [stoppingTurn, setStoppingTurn] = useState<number | null>(null);
  // Named agents. null: the backend has none to offer (an older one answers 404),
  // and the page behaves as before.
  const [agents, setAgents] = useState<Agent[] | null>(null);
  const firstAgentRedirecting = useRef(false);
  const [agentTick, setAgentTick] = useState(0);
  const [agentsShown, setAgentsShown] = useState(false);
  const agentsOpen = agentsShown || params.get("view") === "agents";
  const setAgentsOpen = useCallback((open: boolean) => {
    setAgentsShown(open);
    if (!open && params.get("view") === "agents") {
      const query = new URLSearchParams(params.toString());
      query.delete("view");
      router.replace(query.toString() ? `/chat?${query.toString()}` : "/chat");
    }
  }, [params, router]);
  const [deleteAgentTarget, setDeleteAgentTarget] = useState<Agent | null>(null);
  // The Agents panel opened from New agent starts on the form.
  const [agentsCreate, setAgentsCreate] = useState(false);
  const [routinesShown, showRoutines] = useState(false);
  const [automationsAttention, setAutomationsAttention] = useState(0);
  const [plannerShown, showPlanner] = useState(false);
  const [workflowsShown, showWorkflows] = useState(false);
  const routinesOpen = routinesShown || params.get("view") === "routines" || params.get("view") === "automations";
  const plannerOpen = plannerShown || params.get("view") === "planner";
  const workflowsOpen = workflowsShown || params.get("view") === "workflows";
  const clearBriefTarget = () => {
    const query = new URLSearchParams(params.toString());
    query.delete("view"); query.delete("routine"); query.delete("task");
    router.replace(`/chat?${query.toString()}`);
  };
  const setRoutinesOpen = (open: boolean) => { showRoutines(open); if (!open && (params.get("view") === "routines" || params.get("view") === "automations")) clearBriefTarget(); };
  const setPlannerOpen = (open: boolean) => { showPlanner(open); if (!open && params.get("view") === "planner") clearBriefTarget(); };
  const setWorkflowsOpen = (open: boolean) => { showWorkflows(open); if (!open && params.get("view") === "workflows") clearBriefTarget(); };
  const [approvalsOpen, setApprovalsOpen] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const [todayOpen, setTodayOpen] = useState(false);
  const [todayLoading, setTodayLoading] = useState(false);
  const [todayError, setTodayError] = useState<string | null>(null);
  const [todaySnapshot, setTodaySnapshot] = useState<NeedsYouSnapshot | null>(null);
  // Files chosen for the next message, and why one was refused.
  const [attached, setAttached] = useState<File[]>([]);
  // Point and ask (device setting, off by default): the frozen frame being marked, and the gesture for the picture
  // that sits among `attached`. The gesture only counts while that picture is still attached.
  const pointEnabled = useSyncExternalStore(subscribePointPrefs, () => readPointEnabled(), () => false);
  const [pointFrame, setPointFrame] = useState<CapturedFrame | null>(null);
  const [pointBusy, setPointBusy] = useState(false);
  const [pointed, setPointed] = useState<{ file: File; pick: ScreenPickDraft } | null>(null);
  const activePointed = pointed !== null && attached.includes(pointed.file) ? pointed : null;
  const [replyState, setReplyState] = useState<{ threadId: number | null; value: ReplyTarget | null }>({ threadId: null, value: null });
  const replyTo = replyState.threadId === threadId ? replyState.value : null;
  const setReplyTo = useCallback((value: ReplyTarget | null) => setReplyState({ threadId, value }), [threadId]);

  const [citationState, setCitationState] = useState<{ threadId: number | null; items: CitationAttachment[] }>({ threadId: null, items: [] });
  const citations = citationState.threadId === threadId ? citationState.items : [];
  const setCitations = useCallback(
    (updater: CitationAttachment[] | ((prev: CitationAttachment[]) => CitationAttachment[])) => {
      setCitationState((prev) => {
        const base = prev.threadId === threadId ? prev.items : [];
        return { threadId, items: typeof updater === "function" ? updater(base) : updater };
      });
    },
    [threadId],
  );

  const [forkState, setForkState] = useState<{ threadId: number | null; forkId: number | null }>({ threadId: null, forkId: null });
  const forkThreadId = !panel && forkState.threadId === threadId ? forkState.forkId : null;
  const setForkThreadId = useCallback((forkId: number | null) => setForkState({ threadId, forkId }), [threadId]);
  const rightSidebarVisible = (panel !== null && inspectorInline) || (forkThreadId !== null && forkInline);
  const clampedSidebarWidth = clampSidebarWidth(sidebarWidth, viewportWidth, rightSidebarVisible, sidebarInline ? NAV_RAIL_WIDTH : 0);

  const [findState, setFindState] = useState<{ threadId: number | null; open: boolean }>({ threadId: null, open: false });
  const findOpen = findState.threadId === threadId ? findState.open : false;
  const setFindOpen = useCallback((open: boolean) => setFindState({ threadId, open }), [threadId]);

  const [focusFindNonce, setFocusFindNonce] = useState(0);
  const [pinsState, setPinsState] = useState<{ threadId: number | null; open: boolean }>({ threadId: null, open: false });
  const pinsOpen = pinsState.threadId === threadId ? pinsState.open : false;
  const setPinsOpen = useCallback((open: boolean) => setPinsState({ threadId, open }), [threadId]);

  const [failedSends, setFailedSends] = useState<FailedSend[]>([]);
  const [retryingFailedId, setRetryingFailedId] = useState<string | null>(null);
  const [dismissedContextKey, setDismissedContextKey] = useState<string | null>(null);
  const failedFilesRef = useRef<Map<string, File[]>>(new Map());
  const audioAbort = useRef<AbortController | null>(null);
  const [audioUrl, setAudioUrl] = useState("");
  const [audioConsent, setAudioConsent] = useState(false);

  useEffect(() => {
    const sync = () => setFailedSends(loadFailedSends(threadId));
    const timer = window.setTimeout(sync, 0);
    const unsubscribe = subscribeFailedSends(threadId, sync);
    return () => {
      window.clearTimeout(timer);
      unsubscribe();
    };
  }, [threadId]);
  const [audioCapability, setAudioCapability] = useState<{ provider_label: string; available: boolean; retention: string } | null>(null);
  useEffect(() => { if (fullAccess) api.audioCapabilities().then(setAudioCapability).catch(() => setAudioCapability(null)); }, [fullAccess]);
  const [attachNotice, setAttachNotice] = useState<string | null>(null);
  // Skills picked for the next message only, and the text a Save as skill opened the editor with.
  // Both are tied to the agent they were made for, so another agent starts clean.
  const [picked, setPicked] = useState<{ agentId: number | null; names: string[] }>({ agentId: null, names: [] });
  const [skillSeed, setSkillSeed] = useState<{ source: SkillLearnSource; nonce: number } | null>(null);
  const [loadedSkills, setLoadedSkills] = useState<{ agentId: number; list: SkillSummary[] } | null>(null);
  // What "Always allow this command" did, by approval id, and rules undone here.
  const [remembered, setRemembered] = useState<Record<string, Remembered>>({});
  const [undoneRules, setUndoneRules] = useState<number[]>([]);
  // The agent a new chat will start with (null: a plain chat).
  const [newAgentId, setNewAgentId] = useState<number | null>(() => parseThreadId(params.get("agent")));
  const newAgentIdRef = useRef(newAgentId);
  useLayoutEffect(() => { newAgentIdRef.current = newAgentId; }, [newAgentId]);
  const [engines, setEngines] = useState<Engine[] | null>(null);
  const enginesRef = useRef<Engine[] | null>(null);
  useLayoutEffect(() => { enginesRef.current = engines; }, [engines]);
  const cachedPref = readCachedPreference();
  const useUrlAgent = params.get("agent") !== null;
  const [newProvider, setNewProvider] = useState(() => params.get("engine") || cachedPref?.provider || "claude");
  const [newProviderOverride, setNewProviderOverride] = useState<string | null>(() =>
    params.get("engine") || (!useUrlAgent ? cachedPref?.provider ?? null : null),
  );
  // True while the new-chat engine, model and effort are only the saved last-used preference. A starting
  // agent's own engine wins over it; only a pick made in this chat (or the URL) overrides the agent.
  const pickedInThisChatRef = useRef(false);
  const [newIsSavedPref, setNewIsSavedPref] = useState(() => !useUrlAgent && params.get("engine") === null && cachedPref !== null);
  const [newModel, setNewModel] = useState<string | null>(() =>
    params.get("model") || (!useUrlAgent && params.get("engine") === null ? cachedPref?.model ?? null : null),
  );
  const [newEffort, setNewEffort] = useState<string | null>(() =>
    params.get("effort") || (!useUrlAgent && params.get("engine") === null ? cachedPref?.effort ?? null : null),
  );
  const newProviderRef = useRef(newProvider);
  const newModelRef = useRef(newModel);
  const newEffortRef = useRef(newEffort);
  useLayoutEffect(() => {
    newProviderRef.current = newProvider;
    newModelRef.current = newModel;
    newEffortRef.current = newEffort;
  }, [newProvider, newModel, newEffort]);

  const [modelDraft, setModelDraft] = useState<{ threadId: number | null; agentId: number | null; provider: string; model: string | null; effort: string | null } | null>(null);
  // A dropdown selection can reach the submit click before the parent render commits.
  const modelDraftRef = useRef<typeof modelDraft>(null);
  const [modelBusy, setModelBusy] = useState(false);
  const [modelError, setModelError] = useState<string | null>(null);

  // Engine discovery also grants access to history and setup when Claude is
  // absent. Starting a turn is checked against the selected engine below.
  const ready = gate.phase === "ready" && (gate.status.available || (gate.status.enabled && engines !== null));
  const stream = useThreadStream(ready ? threadId : null);
  const { transcript } = stream;

  useEffect(() => {
    if (!ready || roomId !== null) return;
    const isMac = isMacPlatform();
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isFindShortcut(event, isMac)) return;
      if (document.querySelector('[role="dialog"]')) return;
      event.preventDefault();
      setFindOpen(true);
      setFocusFindNonce((n) => n + 1);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [ready, roomId]);

  useEffect(() => {
    if (!fullAccess || params.get("onboarding") !== "1" || threadId !== null) return;
    let live = true;
    onboarding.get().then(value => {
      if (live) setDraft(previous => previous || value.draft.first_request);
    }).catch(() => {});
    return () => { live = false; };
  }, [params, threadId, fullAccess]);

  useEffect(() => {
    const firstTask = pendingFirstTask;
    if (threadId !== null || firstTask === null) return;
    // Hands the one-shot suggestion to the composer once, then clears it.
    /* eslint-disable react-hooks/set-state-in-effect */
    setPendingFirstTask(null);
    setFirstTaskSuggestion(null);
    setDraft(firstTask);
    setFocusComposer(true);
  }, [params, threadId, pendingFirstTask]);

  useEffect(() => {
    if (threadId === null || transcript.runningTurnId !== null || !transcript.items.some(item => item.kind === "turn_end")) return;
    // The server verifies a successful turn in this owner's thread before recording the milestone.
    void onboarding.firstReply(threadId).catch(() => {});
  }, [threadId, transcript.runningTurnId, transcript.items]);

  useEffect(() => {
    let live = true;
    api.getEnginePreference().then((saved) => {
      if (!live || !saved?.provider) return;
      writeCachedPreference({ provider: saved.provider, model: saved.model, effort: saved.effort });
      if (!params.get("engine") && !params.get("agent") && threadId === null) {
        if (!pickedInThisChatRef.current) setNewIsSavedPref(true);
        setNewProvider(saved.provider);
        setNewProviderOverride(saved.provider);
        if (!params.get("model")) setNewModel(saved.model);
        if (!params.get("effort")) setNewEffort(saved.effort ?? null);
      }
    }).catch(() => {});
    return () => { live = false; };
  }, [threadId, transcript.runningTurnId, transcript.items]);

  useEffect(() => {
    if (!fullAccess) return;
    let cancelled = false;
    api
      .listRoutines()
      .then((list) => {
        if (!cancelled) {
          const count = attentionCountForRoutines(list);
          setAutomationsAttention(count);
          publishAutomationsAttention(count);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [fullAccess, routinesOpen]);

  useEffect(() => {
    const resetViews = () => {
      showWorkflows(false);
      showPlanner(false);
      showRoutines(false);
    };
    window.addEventListener(RESET_CHAT_VIEWS_EVENT, resetViews);
    return () => window.removeEventListener(RESET_CHAT_VIEWS_EVENT, resetViews);
  }, []);

  useEffect(() => {
    let cancelled = false;
    let engineAttempts = 0;
    const fetchEngines = () => {
      api.getEngines().then((items) => {
        if (cancelled) return;
        setEngines(items);
        if (!params.get("engine") && !params.get("agent") && threadId === null) {
          const currentProvider = newProviderRef.current;
          const resolved = resolveEngineModel(
            { provider: currentProvider, model: newModelRef.current, effort: newEffortRef.current },
            items,
          );
          if (resolved.provider !== currentProvider) {
            setNewProvider(resolved.provider);
            setNewProviderOverride(resolved.provider);
          }
          if (resolved.model !== newModelRef.current && !params.get("model")) {
            setNewModel(resolved.model);
          }
          if (resolved.effort !== newEffortRef.current && !params.get("effort")) {
            setNewEffort(resolved.effort ?? null);
          }
        }
      }).catch(() => {
        if (cancelled) return;
        if (engineAttempts < 3) {
          engineAttempts += 1;
          setTimeout(() => {
            if (!cancelled) fetchEngines();
          }, 1500);
          return;
        }
        if (enginesRef.current === null) setEngines(null);
      });
    };
    fetchEngines();
    let attempts = 0;
    const fetchStatus = () => {
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("status_timeout")), 25000)
      );
      Promise.race([api.getLocalStatus(), timeoutPromise])
        .then((status) => {
          if (cancelled) return;
          setGate({ phase: "ready", status });
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          if (isLaunchTokenMissing(err)) return setGate({ phase: "locked" });
          if (err instanceof ApiError) {
            return setGate({ phase: "ready", status: { enabled: false, available: false, reason: null, cli_version: null } });
          }
          if (attempts < 2) {
            attempts++;
            setTimeout(() => {
              if (!cancelled) fetchStatus();
            }, 1500);
            return;
          }
          setGate({ phase: "unreachable" });
        });
    };
    fetchStatus();
    return () => {
      cancelled = true;
    };
  }, [statusTick]);

  // Tell the server the person is here (it stores their time zone and writes
  // today's Needs you card). It names the card's chat only on a return or the
  // first visit of the day, and never moves a chat that is already open.
  useEffect(() => {
    if (!ready || !fullAccess) return;
    let cancelled = false;
    const ping = () => {
      if (document.visibilityState === "hidden") return;
      reportPresence()
        .then((result) => {
          if (!cancelled && result.open && !window.location.search.match(/[?&](thread|room|view|panel)=/)) router.push(`/chat?thread=${result.open.thread_id}`);
        })
        .catch(() => {
          // Not the owner, or an older backend: nothing to show.
        });
    };
    ping();
    document.addEventListener("visibilitychange", ping);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", ping);
    };
  }, [ready, router, fullAccess]);

  const checkAgain = () => {
    setGate({ phase: "loading" });
    setStatusTick((n) => n + 1);
  };

  // The list is read whenever the tick changes, and again when a turn starts or
  // ends (that changes the order, the title and the session state).
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    api
      .listThreads(showArchived)
      .then((list) => !cancelled && setThreads(list))
      .catch(() => {
        // keep what is shown; the next refresh tries again
      });
    return () => {
      cancelled = true;
    };
  }, [ready, listTick, showArchived, transcript.runningTurnId]);

  // A bookmarked archived conversation may be absent from the sidebar. Its
  // engine and model still come from the conversation, never new-chat defaults.
  useEffect(() => {
    if (!ready || threadId === null) return;
    let cancelled = false;
    api.getThread(threadId).then((value) => {
      if (cancelled) return;
      setOpenedThread(value);
      void api.markThreadSeen(threadId).catch(() => {});
    }).catch((error: unknown) => {
      // A deleted conversation can remain in local state until the next list
      // poll. Clear its cached agent/computer metadata on a definite 404.
      if (!cancelled && error instanceof ApiError && error.status === 404) {
        setOpenedThread((current) => current?.id === threadId ? null : current);
        setThreads((current) => current?.filter((item) => item.id !== threadId) ?? current);
      }
    });
    return () => { cancelled = true; };
  }, [ready, threadId, listTick, transcript.runningTurnId]);

  useEffect(() => {
    const closeModel = () => setModelDraft(null);
    window.addEventListener("popstate", closeModel);
    return () => window.removeEventListener("popstate", closeModel);
  }, []);

  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    api
      .listAgents(true)
      .then((list) => !cancelled && setAgents(list))
      .catch((err: unknown) => {
        // 404: an older backend without agents. Anything else: keep what is shown.
        if (!cancelled && err instanceof ApiError && err.status === 404) setAgents(null);
      });
    api
      .getSidebarSections()
      .then((res) => !cancelled && setCustomSections(res.sections))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [ready, agentTick, transcript.runningTurnId]);

  useEffect(() => {
    if (!fullAccess || !ready || agents === null || agents.length > 0 || firstAgentRedirecting.current) return;
    let cancelled = false;
    onboarding.get().then((progress) => {
      if (!cancelled && progress.status === "pending" && !progress.existing_agents) {
        firstAgentRedirecting.current = true;
        router.replace("/onboarding/");
      }
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [agents, ready, router, fullAccess]);

  useEffect(() => {
    if (!ready) return;
    let live = true;
    collaboration.team().then(value => { if (live) setTeamState(value); }).catch(() => {});
    return () => { live = false; };
  }, [ready, agentTick, transcript.runningTurnId]);

  useEffect(() => {
    const openAgent = (event: Event) => {
      const detail = (event as CustomEvent<{ id: number; edit: boolean; firstTask?: unknown }>).detail;
      if (!detail || typeof detail.id !== "number" || typeof detail.edit !== "boolean") return;
      if (detail.edit) {
        setPendingFirstTask(null);
        setFirstTaskSuggestion(null);
        const target = agents?.find(agent => agent.id === detail.id);
        if (target) {
          setInspectedAgentId(target.id);
          router.replace(chatRouteHref(params.toString(), "agent"));
        }
      } else {
        const firstTask = typeof detail.firstTask === "string" && detail.firstTask.length <= 1000 ? detail.firstTask : null;
        const savedNewDraft = loadDraft("new");
        setPendingFirstTask(firstTask && !savedNewDraft.trim() && !(threadId === null && draft.trim()) ? firstTask : null);
        setFirstTaskSuggestion(firstTask && (savedNewDraft.trim() || (threadId === null && draft.trim())) ? firstTask : null);
        setNewAgentId(detail.id); setNewModel(null); setNewEffort(null); router.push(chatRouteHref(`agent=${detail.id}`, persistentPanel)); setFocusComposer(true);
      }
    };
    window.addEventListener("suparagent:open-agent", openAgent);
    return () => window.removeEventListener("suparagent:open-agent", openAgent);
  }, [agents, draft, router, setAgentsOpen, threadId, persistentPanel]);

  useEffect(() => {
    if (!ready) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") setListTick((n) => n + 1);
    }, LIST_REFRESH_MS);
    return () => clearInterval(timer);
  }, [ready]);

  const thread = (openedThread?.id === threadId ? openedThread : null) ?? threads?.find((t) => t.id === threadId) ?? null;
  const threadAgent = thread?.agent_id != null ? (agents?.find((a) => a.id === thread.agent_id) ?? null) : null;
  // The computer this conversation's tools run in; older backends send none.
  const threadComputer = thread?.computer ?? threadAgent?.computer ?? null;
  const [liveComputer, setLiveComputer] = useState<{ id: number; state: string } | null>(null);
  const liveComputerState = liveComputer && liveComputer.id === threadComputer?.id ? liveComputer.state : null;

  useEffect(() => {
    if (!ready || !threadAgent || !threadComputer) return;
    let cancelled = false;
    const refreshComputer = async () => {
      try {
        const computer = await api.getAgentComputer(threadAgent.id);
        if (!cancelled) setLiveComputer({ id: computer.id, state: computer.live_state ?? computer.state });
      } catch {
        if (!cancelled) setLiveComputer(null);
      }
    };
    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") void refreshComputer();
    };
    void refreshComputer();
    document.addEventListener("visibilitychange", refreshWhenVisible);
    const timer = setInterval(() => {
      refreshWhenVisible();
    }, COMPUTER_STATUS_REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [ready, threadAgent?.id, threadComputer?.id]);

  const [notificationPrefs, setNotificationPrefs] = useState<NotificationPreferences | null>(null);
  const liveTurnStarted = useRef(false);
  const lastRunningTurnId = useRef<number | null>(null);
  const alertedApprovalIds = useRef<Set<string>>(new Set());

  useEffect(() => {
    let alive = true;
    api.getNotificationPreferences().then((loaded) => {
      if (alive) setNotificationPrefs(loaded);
    }).catch(() => {});
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    // A different conversation starts with no turn in flight; never carry
    // the previous thread's turn state into it.
    liveTurnStarted.current = false;
    lastRunningTurnId.current = null;
  }, [threadId]);

  useEffect(() => {
    if (stream.connection === "live" && transcript.runningTurnId !== null && lastRunningTurnId.current === null) {
      liveTurnStarted.current = true;
    }
  }, [stream.connection, transcript.runningTurnId]);

  useEffect(() => {
    if (transcript.runningTurnId !== null) {
      lastRunningTurnId.current = transcript.runningTurnId;
    }
  }, [transcript.runningTurnId]);

  useEffect(() => {
    const finishedTurnId = lastRunningTurnId.current;
    if (transcript.runningTurnId === null && finishedTurnId !== null && liveTurnStarted.current) {
      liveTurnStarted.current = false;
      lastRunningTurnId.current = null;

      if (notificationPrefs && notificationPrefs.desktop_enabled) {
        const turnEndItem = transcript.items.find(
          (item) => item.kind === "turn_end" && item.turnId === finishedTurnId
        );
        const status = (turnEndItem as { status?: string })?.status ?? "completed";
        const error = (turnEndItem as { error?: string })?.error ?? null;

        const assistantItem = [...transcript.items]
          .reverse()
          .find((item) => item.kind === "assistant" && item.turnId === finishedTurnId);
        const textContent = (assistantItem as { text?: string })?.text ?? null;

        const agentName = threadAgent?.name || "Suparagent";

        notifyTurnCompletion({
          agentName,
          text: textContent,
          status,
          error,
          threadId,
          prefs: notificationPrefs,
          onOpenThread: (tid) => router.push(chatRouteHref(`thread=${tid}`, persistentPanel)),
        });
      }
    }
  }, [transcript.runningTurnId, transcript.items, notificationPrefs, threadAgent, threadId, router, persistentPanel]);

  useEffect(() => {
    if (!liveTurnStarted.current || !notificationPrefs || !notificationPrefs.desktop_enabled) return;

    for (const item of transcript.items) {
      if (item.kind === "approval" && item.status === "pending") {
        if (!alertedApprovalIds.current.has(item.approvalId)) {
          alertedApprovalIds.current.add(item.approvalId);
          const agentName = threadAgent?.name || "Suparagent";
          notifyApprovalNeeded({
            agentName,
            summary: item.summary,
            tool: item.tool,
            threadId,
            approvalId: item.approvalId,
            prefs: notificationPrefs,
            onOpenThread: (tid) => router.push(chatRouteHref(`thread=${tid}`, persistentPanel)),
          });
        }
      }
    }
  }, [transcript.items, notificationPrefs, threadAgent, threadId, router, persistentPanel]);

  const { updateAvailable, latestVersion, dismissed: updateDismissed, dismiss: dismissUpdateNotice } = useVersionUpdate();

  const choosable = activeAgents(agents);
  // The chosen agent may have been archived since: then the chat starts plain.
  const startingAgentId = newAgentId === -1
    ? null
    : choosable.some((a) => a.id === newAgentId)
    ? newAgentId
    : (newAgentId === null && params.get("agent") === null && choosable.length > 0 ? choosable[0].id : null);
  const startingAgent = choosable.find((agent) => agent.id === startingAgentId);
  const savedPrefMasked = threadId === null && startingAgent !== undefined && newIsSavedPref;
  const chosenProviderOverride = savedPrefMasked ? null : newProviderOverride;
  const chosenModel = savedPrefMasked ? null : newModel;
  const chosenEffort = savedPrefMasked ? null : newEffort;
  const selectedProvider = thread?.provider ?? (startingAgent ? chosenProviderOverride ?? startingAgent.provider : chosenProviderOverride ?? newProvider);
  const selectedEngine = engines?.find((engine) => engine.id === selectedProvider);
  const selectedAgent = threadId === null
    ? (startingAgent?.provider === selectedProvider ? startingAgent : null)
    : (threadAgent?.provider === thread?.provider ? threadAgent : null);
  const selectedModel = (threadId === null ? chosenModel : thread?.model) ?? selectedAgent?.model ?? null;
  const selectedEffort = threadId === null
    ? chosenEffort ?? (selectedAgent && (chosenModel === null || chosenModel === selectedAgent.model) ? selectedAgent.effort ?? null : null)
    : thread?.effort ?? null;
  const skillAgent = threadId === null ? startingAgent : threadAgent;
  const skillAgentId = skillAgent?.id ?? null;
  const activeAgent = threadAgent ?? startingAgent ?? (agents && agents.length > 0 ? agents[0] : null);
  const activeComputer = threadComputer ?? activeAgent?.computer ?? null;
  const [workspaceTab, setWorkspaceTab] = useWorkspaceTab(activeAgent?.id, activeComputer ? "screen" : "browser");
  const [requestedDataCard, setRequestedDataCard] = useState<{ agentId: number; id: string; requestId: number } | null>(null);
  const dataRefreshNonce = transcript.items.reduce(
    (max, item) => (item.kind === "data_result" ? Math.max(max, item.revision) : max),
    0,
  );
  const [skillsTick, setSkillsTick] = useState(0);
  useEffect(() => {
    if (!ready || skillAgentId === null) return;
    let live = true;
    api.listSkills(skillAgentId).then(
      (list) => live && setLoadedSkills({ agentId: skillAgentId, list }),
      () => live && setLoadedSkills({ agentId: skillAgentId, list: [] }),
    );
    return () => { live = false; };
  }, [ready, skillAgentId, skillsTick]);
  const agentSkills = loadedSkills !== null && loadedSkills.agentId === skillAgentId ? loadedSkills.list : [];
  const chosenSkills = picked.agentId === skillAgentId ? picked.names.filter((n) => agentSkills.some((s) => s.name === n && s.enabled)) : [];
  const setChosenSkills = (update: (names: string[]) => string[]) =>
    setPicked({ agentId: skillAgentId, names: update(chosenSkills) });
  const skillTurnId = learnableTurn(transcript.items);
  const canSaveSkill = threadAgent !== null && threadId !== null && skillTurnId !== null && transcript.runningTurnId === null;
  const waiting = pendingApprovals(transcript).length > 0;
  const canMessageDuringRun = stream.threadId === threadId && transcript.runningTurnId !== null && threadId !== null && thread?.kind === "chat" && !waiting;
  const workingMode = canMessageDuringRun
    ? selectedEngine?.capabilities.steering ? "steer" as const : "queue" as const
    : null;
  const failedQueuedId = failedQueued?.threadId === threadId ? failedQueued.id : null;
  const queuedTurnPending = queuedTurn?.threadId === threadId &&
    !transcript.items.some((item) => item.kind === "turn_end" && item.turnId === queuedTurn.turnId);

  const writeQueuedFollowUps = (id: number, items: QueuedFollowUp[]) => {
    saveQueuedFollowUps(id, items);
  };

  const enqueueFollowUp = (id: number, text: string): boolean => {
    const current = loadQueuedFollowUps(id);
    if (current.length >= MAX_QUEUED_FOLLOW_UPS) return false;
    writeQueuedFollowUps(id, [...current, newQueuedFollowUp(text)]);
    return true;
  };

  useEffect(() => {
    const first = threadQueuedFollowUps[0];
    if (
      threadId === null || stream.threadId !== threadId || !first || stream.connection !== "live" || transcript.runningTurnId !== null ||
      waiting || sending || queuedSending || queuedTurnPending || failedQueuedId === first.id || queuedDrainRef.current
    ) return;
    queuedDrainRef.current = true;
    setQueuedSending(true);
    liveTurnStarted.current = true;
    void api.sendTurn(threadId, first.text).then((turn) => {
      const current = loadQueuedFollowUps(threadId);
      if (current[0]?.id === first.id) writeQueuedFollowUps(threadId, current.slice(1));
      if (currentThreadIdRef.current === threadId) setQueuedTurn({ threadId, turnId: turn.id });
      if (currentThreadIdRef.current === threadId) {
        setSendError(null);
        setFailedQueued(null);
      }
    }).catch((err) => {
      if (currentThreadIdRef.current === threadId) {
        setSendError(sendErrorText(err));
        setFailedQueued({ threadId, id: first.id });
      }
    }).finally(() => {
      queuedDrainRef.current = false;
      setQueuedSending(false);
    });
  }, [threadId, threadQueuedFollowUps, stream.connection, transcript.runningTurnId, waiting, sending, queuedSending, queuedTurnPending, failedQueuedId]);

  const totals = conversationUsage(
    transcript.items.flatMap((item) => (item.kind === "turn_end" ? [{ usage: item.usage }] : []))
  );
  const conversationTotal =
    totals.turns === 0
      ? "Tokens and cost by month"
      : `This conversation: ${formatTokens(totals.tokens)} tokens, ${formatCost(totals.cost)}` +
        (totals.reported < totals.turns ? ` (${totals.turns - totals.reported} turn(s) reported nothing)` : "");
  const contextStatus = measureContextWindow(transcript.items, selectedModel, selectedEngine);
  const contextWarningKey =
    contextStatus.severity === "none" ? null : `${threadId ?? "new"}:${contextStatus.severity}`;

  let blockedReason: string | null = null;
  if (stream.connection === "failed") blockedReason = "This conversation cannot be opened.";
  else if (threadId !== null && thread === null) blockedReason = "Loading conversation…";
  else if (thread?.session_state === "broken")
    blockedReason = "Start a new session to continue this conversation.";
  else if (waiting) blockedReason = "The engine is waiting for your answer above.";
  else if (transcript.runningTurnId !== null && !canMessageDuringRun) blockedReason = "An answer is running…";
  else if (selectedEngine && !selectedEngine.available && !canMessageDuringRun) blockedReason = selectedEngine.reason ?? "This engine is unavailable. Check its settings.";

  // A signed-out engine gets a button to its sign-in; there may be no terminal to use.
  const signInAction = selectedEngine && !selectedEngine.available && selectedEngine.signed_in === false
    ? { label: `Sign in to ${selectedEngine.label}`, onClick: () => router.push("/settings/engines/") }
    : undefined;

  const imagesAttached = attached.some((file) => file.type.startsWith("image/"));
  const imagesRefused = imagesAttached && selectedEngine !== undefined && !selectedEngine.capabilities.images;
  if (blockedReason === null && imagesRefused)
    blockedReason = `${selectedEngine?.label ?? "This engine"} can't read images. Remove the image to send.`;

  const hasAudio = !!audioUrl.trim() || attached.some((file) => /\.(wav|mp3|m4a|ogg|flac|webm)$/i.test(file.name));
  if (blockedReason === null && hasAudio && (!audioCapability?.available || !audioConsent)) blockedReason = !audioCapability?.available ? t("chat.audioUnavailable") : t("chat.audioConsentRequired", { provider: audioCapability?.provider_label ?? "OpenAI" });

  if (blockedReason === null && audioUrl.trim() && attached.length >= MAX_ATTACHMENTS) blockedReason = `Attach at most ${MAX_ATTACHMENTS} files or audio links to one message.`;
  if (blockedReason === null && canMessageDuringRun && (attached.length > 0 || audioUrl.trim()))
    blockedReason = "Remove attachments and audio links to send a text follow-up while this answer is running.";

  const sendingReactionReplyDisabled = threadId === null || !ready || stream.connection === "failed" || thread === null ||
    thread.session_state === "broken" || waiting || transcript.runningTurnId !== null ||
    (selectedEngine !== undefined && !selectedEngine.available);

  const addFiles = (files: File[]) => {
    const problems: string[] = [];
    const accepted = files.filter((file) => {
      const problem = attachmentProblem(file);
      if (problem) problems.push(problem);
      return problem === null;
    });
    const room = Math.max(0, MAX_ATTACHMENTS - attached.length);
    if (accepted.length > room) problems.push(`Attach at most ${MAX_ATTACHMENTS} files to one message.`);
    setAttached((previous) => [...previous, ...accepted.slice(0, room)]);
    setAttachNotice(problems.length ? problems.join(" ") : null);
  };

  const startPoint = async () => {
    if (pointBusy || pointFrame) return;
    // In the desktop app the picture is taken outside the page; in a browser the person picks what to share.
    const desktop = desktopPointBridge();
    const support = desktop ? ({ ok: true } as const) : currentPointSupport();
    if (!support.ok) {
      setAttachNotice(t(support.reason === "insecure" ? "point.insecure" : "point.unsupported"));
      return;
    }
    setPointBusy(true);
    setAttachNotice(null);
    try {
      setPointFrame(desktop ? await captureDesktopFrame(desktop) : await captureFrame());
    } catch (err) {
      if (err instanceof PointDesktopError) setAttachNotice(t(err.reason === "permission" ? "point.screenPermission" : err.reason === "unsupported" ? "point.unsupported" : "point.captureFailed"));
      else if (!(err instanceof PointCancelled)) setAttachNotice(t("point.captureFailed"));
    } finally {
      setPointBusy(false);
    }
  };

  // The desktop app's shortcut starts the same flow. It is registered only while the setting is on.
  const startPointRef = useRef(startPoint);
  useEffect(() => {
    startPointRef.current = startPoint;
  });
  useEffect(() => {
    const desktop = desktopPointBridge();
    if (!desktop || !pointEnabled) return;
    void desktop.setShortcut(true).catch(() => {});
    const stop = desktop.onRequested(() => void startPointRef.current());
    return () => {
      stop();
      void desktop.setShortcut(false).catch(() => {});
    };
  }, [pointEnabled]);

  const finishPoint = (result: PointResult) => {
    setPointFrame(null);
    if (attached.length >= MAX_ATTACHMENTS) {
      setAttachNotice(`Attach at most ${MAX_ATTACHMENTS} files to one message.`);
      return;
    }
    // One pointed picture per message: a newer one replaces the earlier one.
    setAttached((previous) => [...previous.filter((file) => file !== pointed?.file), result.file]);
    setPointed(result);
    // What they said is their instruction: it goes into the message box, after anything already typed, to read and edit.
    if (result.spoken) setDraft((current) => (current.trim() ? `${current.trim()} ${result.spoken}` : result.spoken ?? ""));
    setAttachNotice(null);
  };

  // Run one of the agent's recorded runs in this conversation. The steps go with this one message on the server; what
  // shows here is only the short line. An error text comes back instead of a banner, so the panel can show it in place.
  const runRecorded = async (name: string, values: Record<string, string>): Promise<string | null> => {
    if (threadId === null) return "Open a conversation to run it.";
    const before = liveTurnStarted.current;
    try {
      liveTurnStarted.current = true;
      await api.sendTurn(threadId, runPrompt(name), [], [], undefined, { name, inputs: values });
      setListTick((n) => n + 1);
      return null;
    } catch (err) {
      liveTurnStarted.current = before;
      return sendErrorText(err);
    }
  };

  const send = async () => {
    if (transcript.runningTurnId !== null) {
      if (!canMessageDuringRun || threadId === null) return;
      const rawText = draft.trim();
      const text = buildAnnotatedMessage(rawText, { replyTo, citations });
      if (!text) return;
      if (text.length > MAX_FOLLOW_UP_TEXT_CHARS) {
        setSendError(t("composer.messageTooLong"));
        return;
      }
      if (attached.length > 0 || audioUrl.trim()) {
        setSendError("Remove attachments and audio links before sending a message during a running answer.");
        return;
      }
      setSendError(null);
      setSending(true);
      try {
        let queued = workingMode === "queue";
        if (!queued) {
          try {
            await api.steerThread(threadId, text);
          } catch (err) {
            if (err instanceof ApiError && ["steer_unsupported", "turn_not_steerable", "steer_rejected", "no_running_turn"].includes(err.code ?? "")) {
              queued = true;
            } else {
              throw err;
            }
          }
        }
        if (queued && !enqueueFollowUp(threadId, text)) {
          setSendError(t("composer.queueFull"));
          return;
        }
        setDraft("");
        setChosenSkills(() => []);
        setReplyTo(null);
        setCitations([]);
        setAttachNotice(null);
      } catch (err) {
        const errorText = sendErrorText(err);
        setFailedSends(
          addFailedSend(
            threadId,
            newFailedSend({
              threadId,
              rawText: text,
              displayText: rawText,
              error: errorText,
              skills: chosenSkills,
              replyTo,
              citations,
            }),
          ),
        );
        setDraft("");
        setChosenSkills(() => []);
        setReplyTo(null);
        setCitations([]);
        setSendError(null);
      } finally {
        setSending(false);
        setListTick((n) => n + 1);
      }
      return;
    }

    // `/name rest` for a skill that is on selects it; anything else is sent as typed.
    const command = parseSkillCommand(draft, agentSkills.filter((s) => s.enabled).map((s) => s.name));
    const usedSkills = command ? toggleSkillOn(chosenSkills, command.name) : chosenSkills;
    const rawMessage = command ? command.rest : draft.trim();
    const message = buildAnnotatedMessage(rawMessage, { replyTo, citations });
    if (!message) return;
    setSendError(null);
    setSending(true);
    const processing = new AbortController();
    audioAbort.current = processing;
    let id = threadId;
    const ids: string[] = [];
    let uploadedCount = 0;
    const sentPick: PointedDraft | null = activePointed ? { pick: activePointed.pick, pictureIndex: attached.indexOf(activePointed.file) } : null;
    try {
      if (id === null) {
        id = (
          await api.createThread(startingAgentId, {
            provider: selectedProvider,
            model: chosenModel,
            effort: chosenEffort,
            ...(newFolderId ? { folder_id: newFolderId } : {}),
          })
        ).id;
        setNewFolderId(null);
        if (startingAgentId === null) {
          writeCachedPreference({ provider: selectedProvider, model: newModel, effort: newEffort });
          void api.setEnginePreference({ provider: selectedProvider, model: newModel, effort: newEffort }).catch(() => {});
        }
        // Open it now: the stream replays from the start, so nothing is missed.
        router.replace(chatRouteHref(`thread=${id}`, persistentPanel));
      }
      for (const file of attached) {
        ids.push((await api.uploadAttachment(id, file, audioConsent ? "openai" : undefined, processing.signal)).id);
        uploadedCount += 1;
      }
      if (audioUrl.trim()) ids.push((await api.importAudioUrl(id, audioUrl.trim(), audioConsent ? "openai" : "", processing.signal)).id);
      processing.signal.throwIfAborted();
      liveTurnStarted.current = true;
      await api.sendTurn(id, message, ids, usedSkills, sentPick ? withPicture(sentPick.pick, ids, sentPick.pictureIndex) ?? undefined : undefined);
      setPointed(null);
      setDraft("");
      setChosenSkills(() => []);
      setAttached([]);
      setReplyTo(null);
      setCitations([]);
      setAudioUrl("");
      setAudioConsent(false);
      setAttachNotice(null);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        setSendError(sendErrorText(err));
      } else {
        const errorText = sendErrorText(err);
        const failedItem = newFailedSend({
          threadId: id,
          rawText: message,
          displayText: draft.trim() || rawMessage,
          error: errorText,
          skills: usedSkills,
          attachmentIds: ids,
          replyTo,
          citations,
          pointed: sentPick,
        });
        const remainingFiles = attached.slice(uploadedCount);
        if (remainingFiles.length > 0) {
          failedFilesRef.current.set(failedItem.id, remainingFiles);
        }
        const nextList = addFailedSend(id, failedItem);
        if (id === threadId) setFailedSends(nextList);
        setDraft("");
        setChosenSkills(() => []);
        setAttached([]);
        setReplyTo(null);
        setCitations([]);
        setAudioUrl("");
        setAudioConsent(false);
        setAttachNotice(null);
        setSendError(null);
        setPointed(null);
      }
      if (err instanceof ApiError && err.code === "skill_unavailable") setSkillsTick((n) => n + 1);
    } finally {
      audioAbort.current = null;
      setSending(false);
      setListTick((n) => n + 1);
    }
  };

  const retryFailedSend = async (item: FailedSend) => {
    if (sending || retryingFailedId !== null) return;
    setSendError(null);
    setRetryingFailedId(item.id);
    const processing = new AbortController();
    audioAbort.current = processing;
    let id = item.threadId ?? threadId;
    const ids = [...item.attachmentIds];
    const pendingFiles = failedFilesRef.current.get(item.id) ?? [];
    let uploadedCount = 0;
    try {
      if (id === null) {
        id = (
          await api.createThread(startingAgentId, {
            provider: selectedProvider,
            model: chosenModel,
            effort: chosenEffort,
            ...(newFolderId ? { folder_id: newFolderId } : {}),
          })
        ).id;
        setNewFolderId(null);
        if (startingAgentId === null) {
          writeCachedPreference({ provider: selectedProvider, model: newModel, effort: newEffort });
          void api.setEnginePreference({ provider: selectedProvider, model: newModel, effort: newEffort }).catch(() => {});
        }
        router.replace(chatRouteHref(`thread=${id}`, persistentPanel));
      }
      for (const file of pendingFiles) {
        ids.push((await api.uploadAttachment(id, file, undefined, processing.signal)).id);
        uploadedCount += 1;
      }
      processing.signal.throwIfAborted();
      liveTurnStarted.current = true;
      await api.sendTurn(id, item.rawText, ids, item.skills, item.pointed ? withPicture(item.pointed.pick, ids, item.pointed.pictureIndex) ?? undefined : undefined);
      failedFilesRef.current.delete(item.id);
      setFailedSends(removeFailedSend(threadId, item.id));
      if (id !== threadId) removeFailedSend(id, item.id);
    } catch (err) {
      if (uploadedCount > 0) {
        failedFilesRef.current.set(item.id, pendingFiles.slice(uploadedCount));
      }
      setFailedSends(updateFailedSendError(threadId, item.id, sendErrorText(err)));
      if (err instanceof ApiError && err.code === "skill_unavailable") setSkillsTick((n) => n + 1);
    } finally {
      audioAbort.current = null;
      setRetryingFailedId(null);
      setListTick((n) => n + 1);
    }
  };

  const editFailedSend = (item: FailedSend) => {
    const remainingFiles = failedFilesRef.current.get(item.id);
    if (remainingFiles?.length) {
      setAttached((prev) => [...prev, ...remainingFiles].slice(0, MAX_ATTACHMENTS));
      failedFilesRef.current.delete(item.id);
    }
    setDraft(item.displayText);
    if (item.skills.length) setChosenSkills(() => item.skills);
    setReplyTo(item.replyTo);
    setCitations(item.citations);
    setFailedSends(removeFailedSend(threadId, item.id));
    setSendError(null);
    setFocusComposer(true);
  };

  const dismissFailedSend = (id: string) => {
    failedFilesRef.current.delete(id);
    setFailedSends(removeFailedSend(threadId, id));
  };

  // Edit a past message and resend it in a new conversation; the original stays.
  const branchFromMessage = async (turnId: number, text: string): Promise<boolean> => {
    if (threadId === null) return false;
    try {
      const branch = await api.branchThread(threadId, turnId, text);
      setListTick((n) => n + 1);
      setPanel(null);
      setForkThreadId(branch.id);
      return true;
    } catch (err) {
      toast(`${t("branch.failed")}${err instanceof Error && err.message ? `: ${err.message}` : ""}`, "danger");
      return false;
    }
  };

  // Fork from any completed turn into a side-by-side branch panel without leaving the main thread.
  const forkSideBySide = async (turnId: number, opts: { inclusive: boolean }) => {
    if (threadId === null) return;
    try {
      const branch = await api.branchThread(threadId, turnId, null, { inclusive: opts.inclusive });
      setListTick((n) => n + 1);
      setPanel(null);
      setForkThreadId(branch.id);
    } catch (err) {
      toast(`${t("branch.failed")}${err instanceof Error && err.message ? `: ${err.message}` : ""}`, "danger");
    }
  };

  const sendReactionReply = async (message: string): Promise<boolean> => {
    if (sendingReactionReplyDisabled || sending) return false;
    setSendError(null);
    setSending(true);
    try {
      liveTurnStarted.current = true;
      await api.sendTurn(threadId!, message);
      return true;
    } catch (err) {
      setSendError(sendErrorText(err));
      return false;
    } finally {
      setSending(false);
      setListTick((n) => n + 1);
    }
  };

  const saveModel = async () => {
    if (!modelDraft) return;
    const target = modelDraftRef.current ?? modelDraft;
    setModelBusy(true); setModelError(null);
    const model = target.model?.trim() || null;
    const effort = target.effort?.trim() || null;
    try {
      if (target.threadId !== null) {
        const updated = await api.updateThread(target.threadId, { model, effort });
        setThreads((previous) => previous?.map((item) => item.id === target.threadId ? updated : item) ?? null);
        setOpenedThread((previous) => previous?.id === target.threadId ? updated : previous);
      } else {
        pickedInThisChatRef.current = true;
        setNewIsSavedPref(false);
        setNewModel(model);
        setNewEffort(effort);
        if (target.agentId !== null) {
          setNewProviderOverride(target.provider === startingAgent?.provider ? null : target.provider);
        } else {
          setNewProvider(target.provider);
          setNewProviderOverride(null);
        }
        writeCachedPreference({ provider: target.provider, model, effort });
        void api.setEnginePreference({ provider: target.provider, model, effort }).catch(() => {});
      }
      modelDraftRef.current = null;
      setModelDraft((previous) => previous === target ? null : previous);
    } catch (err) { setModelError(err instanceof ApiError ? err.message : "Could not change the model."); }
    finally { setModelBusy(false); }
  };

  const handleDirectModelChange = async (
    provider: string,
    model: string | null,
    effort?: string | null,
    scope: "thread" | "default" = "default",
  ) => {
    const nextModel = model?.trim() || null;
    const nextEffort = effort?.trim() || null;
    if (threadId !== null) {
      try {
        const updated = await api.updateThread(threadId, { provider, model: nextModel, effort: nextEffort });
        if (scope === "default") {
          writeCachedPreference({ provider, model: nextModel, effort: nextEffort });
          void api.setEnginePreference({ provider, model: nextModel, effort: nextEffort }).catch(() => {});
        }
        setThreads((previous) => previous?.map((item) => item.id === threadId ? updated : item) ?? null);
        setOpenedThread((previous) => previous?.id === threadId ? updated : previous);
      } catch (err) {
        toast(err instanceof ApiError ? err.message : "Could not change the model.", "danger");
      }
    } else {
      pickedInThisChatRef.current = true;
      setNewIsSavedPref(false);
      setNewModel(nextModel);
      setNewEffort(nextEffort);
      if (startingAgentId !== null) {
        setNewProviderOverride(provider === startingAgent?.provider ? null : provider);
      } else {
        setNewProvider(provider);
        setNewProviderOverride(null);
      }
      if (scope === "default") {
        writeCachedPreference({ provider, model: nextModel, effort: nextEffort });
        void api.setEnginePreference({ provider, model: nextModel, effort: nextEffort }).catch(() => {});
      }
    }
  };

  const stop = async () => {
    if (threadId === null || transcript.runningTurnId === null) return;
    setSendError(null);
    setStoppingTurn(transcript.runningTurnId);
    try {
      await api.stopThread(threadId);
    } catch (err) {
      // Already over: the stream says so, nothing to show.
      if (!(err instanceof ApiError && err.code === "no_running_turn")) {
        setSendError(err instanceof ApiError ? err.message : "Could not stop the answer.");
      }
      setStoppingTurn(null);
    }
  };

  // One place for rename, archive and delete: say what went wrong, and always
  // read the list again afterwards.
  const manage = async (change: () => Promise<void>) => {
    setManageError(null);
    try {
      await change();
    } catch (err) {
      setManageError(manageErrorText(err));
    } finally {
      setListTick((n) => n + 1);
    }
  };

  const listActions = {
    onRename: (id: number, title: string) => manage(() => api.updateThread(id, { title }).then(() => {})),
    onArchive: (id: number, archived: boolean) =>
      manage(() => api.updateThread(id, { archived }).then(() => {})),
    onPin: (id: number, pinned: boolean) =>
      manage(() => api.updateThread(id, { pinned }).then(() => {})),
    onMoveToFolder: (id: number, folderId: string | null) =>
      manage(() => api.updateThread(id, { folder_id: folderId }).then(() => {})),
    onSetMain: (agentId: number, mainId: number | null) =>
      manage(async () => {
        await api.updateAgent(agentId, { main_thread_id: mainId });
        setAgentTick((v) => v + 1);
      }),
    onClose: (id: number, closed: boolean) =>
      manage(() => api.updateThread(id, { closed }).then(() => {})),
    onSnooze: (id: number, untilIso: string | null) =>
      manage(() => api.updateThread(id, { snoozed_until: untilIso }).then(() => {})),
    onCopyLink: (id: number) => {
      const isDesktop = typeof window !== "undefined" && "suparagent" in window;
      const target: ChatTarget = { kind: "thread", id };
      const link = isDesktop ? chatAppLink(target) : chatWebLink(window.location.origin, target, BASE_PATH);
      void copyToClipboard(link).then((ok) => {
        if (ok) toast(t("header.linkCopied"));
      });
    },
    onDelete: (id: number) =>
      manage(async () => {
        await api.deleteThread(id);
        if (id === threadId) router.replace("/chat");
      }),
  };

  const answer = async (approvalId: string, decision: "allow" | "deny", remember = false) => {
    if (threadId === null) return;
    setAnswering(approvalId);
    setApprovalErrors((prev) => Object.fromEntries(Object.entries(prev).filter(([id]) => id !== approvalId)));
    try {
      const result = await api.answerThreadApproval(threadId, approvalId, decision, remember);
      if (remember && decision === "allow") {
        setRemembered((prev) => ({
          ...prev,
          [approvalId]: { ruleId: result?.rule_id ?? null, error: result?.remember_error ?? null },
        }));
      }
    } catch (err) {
      // Not waiting any more (answered elsewhere, expired, the run ended): the
      // stream already says so, and the card updates by itself.
      if (!(err instanceof ApiError && err.code === "approval_not_waiting")) {
        const message = err instanceof ApiError ? err.message : "Could not send your answer.";
        setApprovalErrors((prev) => ({ ...prev, [approvalId]: message }));
      }
    } finally {
      setAnswering(null);
    }
  };

  // Take back an "always allow": the rule is removed and logged as undone.
  const undoRule = async (ruleId: number) => {
    try {
      await api.deleteApprovalRule(ruleId, threadId);
    } catch (err) {
      // 404: already removed (from the rules list, say). Anything else is shown.
      if (!(err instanceof ApiError && err.status === 404)) {
        setManageError(err instanceof ApiError ? err.message : "Could not remove the rule.");
        return;
      }
    }
    setUndoneRules((prev) => [...prev, ruleId]);
  };

  const resetSession = async () => {
    if (threadId === null) return;
    setResetError(null);
    setResetting(true);
    try {
      await api.resetThreadSession(threadId);
    } catch (err) {
      setResetError(err instanceof ApiError ? err.message : "Could not start a new session.");
    } finally {
      setResetting(false);
      setListTick((n) => n + 1);
    }
  };

  const openModelDialog = () => {
    setModelError(null);
    const activeModelId = (threadId === null ? chosenModel : thread?.model) ?? null;
    const activeEffort = (threadId === null ? selectedEffort : thread?.effort) ?? null;
    const draft = {
      threadId,
      agentId: startingAgentId,
      provider: selectedProvider,
      model: activeModelId,
      effort: activeEffort,
    };
    modelDraftRef.current = draft;
    setModelDraft(draft);
  };

  const refreshToday = async () => {
    setTodayOpen(true);
    setTodayLoading(true);
    setTodayError(null);
    setTodaySnapshot(null);
    try {
      setTodaySnapshot(await api.getNeedsYou());
    } catch {
      setTodayError(t("chat.refreshTodayError"));
    } finally {
      setTodayLoading(false);
    }
  };

  const todayItem: NeedsYouItem | null = todaySnapshot ? {
    kind: "needs_you",
    key: todaySnapshot.card_id,
    turnId: null,
    cardId: todaySnapshot.card_id,
    revision: 0,
    title: todaySnapshot.title,
    subtitle: todaySnapshot.subtitle,
    emptyText: todaySnapshot.empty_text,
    more: todaySnapshot.more,
    checkedAt: todaySnapshot.checked_at,
    providerCheckedAt: todaySnapshot.provider_checked_at ?? undefined,
    timeZone: todaySnapshot.time_zone,
    sources: todaySnapshot.sources,
    rows: todaySnapshot.items,
  } : null;

  const computerText = threadComputer ? computerChip(threadComputer, liveComputerState) : null;
  // The desktop app hands out its own link (the page's address is a private local one); the web app its page address.
  const linkTarget: ChatTarget | null = roomId !== null && roomId !== "new" ? { kind: "room", id: roomId } : roomId === null && threadId !== null ? { kind: "thread", id: threadId } : null;
  const copyLink = linkTarget ? async () => {
    const isDesktop = typeof window !== "undefined" && "suparagent" in window;
    const link = isDesktop ? chatAppLink(linkTarget) : chatWebLink(window.location.origin, linkTarget, BASE_PATH);
    if (await copyToClipboard(link)) {
      setLinkCopied(true);
      window.setTimeout(() => setLinkCopied(false), 2000);
    }
  } : undefined;
  // Rewinds the workspace to just before the latest task. The server refuses while a turn runs and
  // takes a snapshot first, so an undo can itself be undone.
  const undoOffered = roomId === null && ready && canUndo({ threadId, turnRunning: transcript.runningTurnId !== null, busy: undoBusy });
  const runUndo = async () => {
    if (threadId === null) return;
    setUndoBusy(true);
    try {
      const point = latestTaskSnapshot(await api.listWorkspaceSnapshots(threadId));
      if (!point) {
        toast(t("undo.none"), "info");
      } else {
        const result = await api.restoreWorkspaceSnapshot(threadId, point.id);
        toast(t("undo.done").replace("{n}", String(undoImpact(result))));
      }
      setUndoOpen(false);
    } catch (err) {
      toast(`${t("undo.failed")}${err instanceof Error && err.message ? `: ${err.message}` : ""}`, "danger");
    } finally {
      setUndoBusy(false);
    }
  };
  const buildHeader = (withSidebar: boolean) => (
    <ChatHeader
      title={roomId !== null
        ? (roomTitle?.id === roomId ? roomTitle.name : t(roomId === "new" ? "room.new" : "room.title"))
        : thread?.title || (threadId === null ? t("shell.newChat") : "Chat")}
      agent={threadAgent ? { id: threadAgent.id, name: threadAgent.name } : null}
      onOpenSidebar={withSidebar && !sidebarInline ? () => setDrawerOpen(true) : undefined}
      agentChoice={
        roomId === null && agents !== null && threadId === null
          ? { agents: choosable, value: startingAgentId, onChange: (id) => { setNewAgentId(id === null ? -1 : id); pickedInThisChatRef.current = true; setNewIsSavedPref(false); setNewProviderOverride(null); setNewModel(null); setNewEffort(null); setModelDraft(null); } }
          : undefined
      }
      computer={
        threadComputer && threadAgent && computerText
          ? {
              text: computerText,
              hint: `This conversation's commands and file edits run in ${threadAgent.name}'s computer (${threadComputer.image}), not on this machine.`,
              onClick: () => {
                setWorkspaceTab("screen");
                setPanel("computer");
              },
            }
          : undefined
      }
      workspace={
        roomId === null
          ? {
              open: panel === "computer",
              live: liveComputerState === "running",
              onClick: () => {
                if (panel === "computer") {
                  setPanel(null);
                } else {
                  setPanel("computer");
                }
              },
            }
          : undefined
      }
      agentInspector={
        roomId === null && threadAgent
          ? {
              open: panel === "agent",
              onClick: () => {
                if (panel === "agent") {
                  setPanel(null);
                } else {
                  setInspectedAgentId(threadAgent.id);
                  setPanel("agent");
                }
              },
            }
          : undefined
      }
      approvalMode={
        ready && gate.phase === "ready" && (gate.status.tools_enabled || threadComputer) && threadId !== null
          ? {
              label: approvalModeLabel(threadAgent?.approval_mode ?? "ask"),
              hint: "How much the engine may do before it asks. Set by the conversation's agent; a plain chat asks first.",
            }
          : undefined
      }
      onApprovals={ready && fullAccess ? () => setApprovalsOpen(true) : undefined}
      onFiles={ready && threadId !== null && thread !== null ? () => setFilesOpen(true) : undefined}
      onUsage={ready && fullAccess ? () => setPanel("usage") : undefined}
      onToday={ready && fullAccess ? () => void refreshToday() : undefined}
      onFind={ready && roomId === null ? () => { setFindOpen(true); setFocusFindNonce((n) => n + 1); } : undefined}
      onPins={ready && roomId === null && threadId !== null ? () => setPinsOpen(true) : undefined}
      onCopyLink={copyLink}
      onUndo={undoOffered ? () => setUndoOpen(true) : undefined}
      usageHint={conversationTotal}
      trailing={
        <>
          <LanguageSelect compact />
          {ready && fullAccess ? (
            <NotificationBell
              elevated={routinesOpen}
              onOpen={() => {
                setRoutinesOpen(false);
                if (panel === "usage") setPanel(null);
              }}
            />
          ) : null}
        </>
      }
      status={
        linkCopied ? { text: t("header.linkCopied") } : roomId !== null ? null : stream.connection === "reconnecting"
          ? { text: t(stream.offline ? "header.offline" : "header.reconnecting"), warn: true }
          : ready && selectedEngine
            ? { text: `${selectedEngine.available ? selectedEngine.version ?? t("header.ready") : t("header.unavailable")}${selectedEngine.capabilities.tools ? "" : ` · ${t("header.chatOnly")}`}` }
            : null
      }
    />
  );
  const header = buildHeader(false);

  // Start a conversation: with the given agent, or (no argument) with whatever is chosen now.
  const startChat = (agentId?: number, folderId?: string | null) => {
    if (agentId !== undefined) { setNewAgentId(agentId); setNewModel(null); setNewEffort(null); }
    setNewFolderId(folderId ?? null);
    setModelDraft(null);
    setFocusComposer(true);
    router.push(chatRouteHref("", persistentPanel));
  };

  const handleUpdateAgent = async (agentId: number, patch: Record<string, unknown>) => {
    try {
      await api.updateAgent(agentId, patch);
      setAgentTick((v) => v + 1);
      setListTick((v) => v + 1);
    } catch (err) {
      setManageError(err instanceof ApiError ? err.message : "Could not update the agent.");
    }
  };

  const handleDuplicateAgent = async (agent: Agent) => {
    try {
      const created = await api.duplicateAgent(agent.id);
      setAgentTick((v) => v + 1);
      toast(`Duplicated ${agent.name} as ${created.name}`);
    } catch (err) {
      setManageError(err instanceof ApiError ? err.message : "Could not duplicate agent.");
    }
  };

  const handleSaveFolders = async (agent: Agent, folders: AgentFolder[]) => {
    await api.updateAgent(agent.id, { folders });
    setAgentTick((v) => v + 1);
    setListTick((v) => v + 1);
  };

  const handleBulkDeleteThreads = async (threadIds: number[], scope: "all" | "closed") => {
    if (!threadIds.length) return;
    try {
      const res = await api.bulkDeleteThreads(threadIds, scope);
      if (threadId !== null && res.deleted_ids.includes(threadId)) {
        router.replace("/chat");
      }
      setListTick((v) => v + 1);
      setAgentTick((v) => v + 1);
      toast(
        `Deleted ${res.deleted_ids.length} conversation${res.deleted_ids.length === 1 ? "" : "s"}${
          res.busy_ids.length ? ` (${res.busy_ids.length} running skipped)` : ""
        }`,
      );
    } catch (err) {
      setManageError(err instanceof ApiError ? err.message : "Could not delete conversations.");
    }
  };

  const handleSaveSectionOrder = async (sections: string[]) => {
    try {
      const res = await api.saveSidebarSections(sections);
      setCustomSections(res.sections);
    } catch {
      // localStorage order still applies cleanly
    }
  };

  const handleRenameSection = async (oldName: string, newName: string) => {
    const res = await api.renameSidebarSection(oldName, newName);
    setCustomSections(res.sections);
    setAgentTick((v) => v + 1);
  };

  const handleRemoveSection = async (name: string) => {
    const res = await api.removeSidebarSection(name);
    setCustomSections(res.sections);
    setAgentTick((v) => v + 1);
  };

  const sidebar = (
    <Sidebar
      agents={agents}
      threads={threads}
      selectedThreadId={threadId}
      selectedAgentId={roomId !== null ? null : thread?.agent_id ?? (threadId === null ? startingAgentId : null)}
      live={{ threadId, agentId: thread?.agent_id ?? null, working: transcript.runningTurnId !== null, waiting }}
      showArchived={showArchived}
      onToggleArchived={() => setShowArchived((on) => !on)}
      actions={listActions}
      error={manageError}
      onNewChat={startChat}
      leadAgentId={teamState?.team?.lead_agent_id ?? null}
      onChangeLead={session?.scopes.includes("admin") ? async (agent, remove) => {
        try { setTeamState(await (remove ? collaboration.clearLead(agent.id) : collaboration.lead(agent.id))); setAgentTick(value => value + 1); }
        catch (err) { setManageError(err instanceof ApiError ? err.message : "Could not change the lead."); }
      } : undefined}
      onUpdateAgent={mayManageAgents ? handleUpdateAgent : undefined}
      onDuplicateAgent={mayManageAgents ? handleDuplicateAgent : undefined}
      onSaveFolders={mayManageAgents ? handleSaveFolders : undefined}
      onBulkDeleteThreads={handleBulkDeleteThreads}
      customSections={customSections}
      onSaveSectionOrder={handleSaveSectionOrder}
      onRenameSection={handleRenameSection}
      onRemoveSection={handleRemoveSection}
      onRefreshData={() => { setAgentTick((v) => v + 1); setListTick((v) => v + 1); }}
      onEditAgent={session?.scopes.includes("admin") ? agent => { setInspectedAgentId(agent.id); setPanel("agent"); } : undefined}
      onOpenAgentApps={session?.scopes.includes("admin") ? agent => {
        // Agent settings, opened on the section that holds the connected apps.
        setInspectedAgentId(agent.id);
        saveRememberedRightPanel("agent");
        const query = new URLSearchParams(params.toString());
        query.set("section", "access");
        router.replace(chatRouteHref(query.toString(), "agent"));
      } : undefined}
      onDeleteAgent={agents !== null && fullAccess ? (agent) => { setAgentsCreate(false); setDeleteAgentTarget(agent); setAgentsOpen(true); } : undefined}
      onNewAgent={agents !== null && mayManageAgents ? () => { setAgentsCreate(true); setAgentsOpen(true); } : undefined}
      workspaces={<WorkspaceSwitcher onNavigate={() => setDrawerOpen(false)} />}
      collaboration={ready ? <RoomList selected={roomId} onTeam={() => setTeamOpen(true)} onNavigate={() => setDrawerOpen(false)} /> : undefined}
      onOpenInbox={ready ? () => setPanel(panel === "inbox" ? null : "inbox") : undefined}
      activePanel={persistentPanel}
      onOpenThread={openThreadInPlace}
      onOpenRoutines={ready && fullAccess && agents !== null ? () => setRoutinesOpen(true) : undefined}
      automationsAttentionCount={automationsAttention}
      onOpenPlanner={ready && fullAccess && agents !== null ? () => setPlannerOpen(true) : undefined}
      onOpenWorkflows={ready && fullAccess && agents !== null ? () => setWorkflowsOpen(true) : undefined}
      showApps={fullAccess}
      showToolsFooter={!sidebarInline}
      onNavigate={() => { setDrawerOpen(false); setModelDraft(null); }}
    />
  );

  if (gate.phase === "loading") {
    return (
      <div className="flex h-full min-h-0 flex-col">
        {header}
        <p className="p-6 text-center text-sm text-muted">Loading…</p>
      </div>
    );
  }

  if (gate.phase === "locked") {
    return (
      <div className="flex h-full min-h-0 flex-col">
        {header}
        <Notice title="Open this from the Suparagent app">
          This address only works inside the Suparagent window, which keeps your conversations
          private to it. Use that window instead of a browser tab.
        </Notice>
      </div>
    );
  }

  if (gate.phase === "unreachable") {
    return (
      <div className="flex h-full min-h-0 flex-col">
        {header}
        <Notice title="Backend not reachable">
          Check that it is running, and that this page&apos;s address (
          {typeof window === "undefined" ? "" : window.location.origin}) is listed in
          FRONTEND_ORIGINS in backend/.env.
        </Notice>
      </div>
    );
  }

  if (!ready) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        {header}
        <Notice
          title={gate.status.enabled ? "Engines are not available" : "Local execution is turned off"}
          action={gate.status.enabled ? { label: "Check again", onClick: checkAgain } : undefined}
        >
          {gate.status.enabled
            ? (gate.status.reason ?? "unknown reason")
            : "Set LOCAL_EXECUTION_ENABLED=true in backend/.env on the machine running the backend, then restart it."}
          <p className="mt-3"><Link href="/settings/engines/" className="underline">Open engine settings</Link> to configure an engine and check its status.</p>
        </Notice>
      </div>
    );
  }

  return (
    <div className="relative flex h-full min-h-0 overflow-hidden">
      <a
        href="#conversation"
        className="sr-only z-50 rounded-field bg-raised px-3 py-2 text-sm font-medium text-ink shadow-lg focus:not-sr-only focus:absolute focus:left-3 focus:top-3"
      >
        {t("shell.skip")}
      </a>
      {ready && <CommandPalette agents={agents} threads={threads} onNewChat={startChat} />}
      {sidebarInline ? (
        <aside
          ref={sidebarRef}
          suppressHydrationWarning
          style={{ width: sidebarDensity === "icons" ? ICON_RAIL_WIDTH : clampedSidebarWidth }}
          className="relative flex h-full min-w-0 shrink-0 flex-col overflow-hidden border-r border-line bg-surface transition-[width] duration-150"
        >
          {sidebar}
          <SidebarResizeHandle
            sidebarRef={sidebarRef}
            width={clampedSidebarWidth}
            rightPanelOpen={rightSidebarVisible}
            navRailWidth={NAV_RAIL_WIDTH}
            iconRail={sidebarDensity === "icons"}
            onIconRailChange={(icons) => saveSidebarDensity(icons ? "icons" : "comfortable")}
            onWidthChange={setSidebarWidth}
          />
        </aside>
      ) : (
        <Drawer open={drawerOpen} onOpenChange={setDrawerOpen} label={t("shell.conversations")}>{sidebar}</Drawer>
      )}
      <div className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {buildHeader(true)}
      {updateAvailable && !updateDismissed && (
        <aside aria-label="Update available" className="flex justify-center px-4 py-2.5">
          <div className="inline-flex max-w-full flex-wrap items-center justify-center gap-2.5 rounded-full border border-accent/30 bg-accent/10 px-4 py-1.5 text-xs text-ink shadow-xs">
            <div className="flex items-center gap-1.5">
              <span className="font-semibold text-accent">Update available:</span>
              <span>Suparagent {latestVersion} is available.</span>
            </div>
            <span className="hidden text-muted/60 sm:inline" aria-hidden="true">•</span>
            <Link
              href="/settings/#setting-general-updates"
              className="font-medium text-accent hover:underline"
            >
              View in Settings
            </Link>
            <button
              type="button"
              onClick={dismissUpdateNotice}
              className="ml-0.5 rounded p-0.5 text-muted transition-colors hover:text-ink cursor-pointer"
              aria-label="Dismiss update notice"
            >
              <X size={14} />
            </button>
          </div>
        </aside>
      )}
      {modelDraft && modelDraft.threadId === threadId && (threadId !== null || modelDraft.agentId === startingAgentId) && engines && (
        <Dialog open onOpenChange={(open) => { if (!open) { modelDraftRef.current = null; setModelDraft(null); } }} title="Engine and model" size="sm">
          <form onSubmit={(event) => { event.preventDefault(); void saveModel(); }} className="space-y-4">
            <EngineModelFields
              engines={engines}
              provider={modelDraft.provider}
              model={modelDraft.model}
              effort={modelDraft.effort}
              onChange={(provider, model, effort) => {
                const current = modelDraftRef.current ?? modelDraft;
                if (!current) return;
                const next = { ...current, provider, model, effort: effort ?? null };
                modelDraftRef.current = next;
                setModelDraft(next);
              }}
              disabled={modelBusy}
              lockProvider={threadId !== null}
              hasComputer={startingAgent?.computer != null}
              defaultLabel={selectedAgent ? `Agent default (${modelLabel(selectedAgent.model)})` : undefined}
            />
            {threadId !== null && <p className="text-xs text-muted">The model changes on the next message. This conversation keeps its engine.</p>}
            {modelError && <p role="alert" className="text-sm text-danger">{modelError}</p>}
            <div className="flex flex-wrap items-center gap-2">
              <Button type="submit" variant="primary" disabled={modelBusy}>{modelBusy ? "Saving…" : "Use model"}</Button>
              <Button disabled={modelBusy} onClick={() => { modelDraftRef.current = null; setModelDraft(null); }}>Cancel</Button>
              <Button variant="ghost" disabled={modelBusy} onClick={() => { setModelBusy(true); api.getEngines(true).then(setEngines).catch(() => setModelError("Could not refresh engines.")).finally(() => setModelBusy(false)); }}>Refresh status</Button>
            </div>
          </form>
        </Dialog>
      )}
      <ConfirmDialog
        open={undoOpen}
        onOpenChange={(open) => { if (!undoBusy) setUndoOpen(open); }}
        title={t("undo.title")}
        description={t("undo.body")}
        confirmLabel={t("undo.confirm")}
        cancelLabel={t("common.cancel")}
        danger
        loading={undoBusy}
        onConfirm={() => void runUndo()}
      />
      {filesOpen && threadId !== null && (
        <FilesPanel threadId={threadId} workspace={thread?.workspace_path ?? null} onClose={() => setFilesOpen(false)} />
      )}
      {approvalsOpen && (
        <ApprovalsPanel
          threadId={threadId}
          workspace={thread?.workspace_path ?? null}
          onClose={() => setApprovalsOpen(false)}
        />
      )}
      {teamOpen && agents !== null && (
        <TeamPanel
          agents={agents}
          onClose={() => setTeamOpen(false)}
          onChanged={() => setAgentTick(value => value + 1)}
          onOpenMap={() => {
            setTeamOpen(false);
            router.push("/team-map/");
          }}
        />
      )}
      {routinesOpen && agents !== null && (
        <RoutinesPanel
          key={params.get("routine")}
          routineId={parseThreadId(params.get("routine"))}
          agents={agents}
          threads={threads ?? []}
          onClose={() => setRoutinesOpen(false)}
          onOpenThread={(targetThreadId) => {
            setRoutinesOpen(false);
            router.push(chatRouteHref(`thread=${targetThreadId}`, persistentPanel));
          }}
          onOpenRoom={(targetRoomId) => {
            setRoutinesOpen(false);
            router.push(chatRouteHref(`room=${targetRoomId}`, persistentPanel));
          }}
          onOpenChatWithAgent={(targetAgentId, draftPrompt) => {
            setRoutinesOpen(false);
            setNewAgentId(targetAgentId);
            setNewModel(null);
            setNewEffort(null);
            setDraft(draftPrompt);
            setFocusComposer(true);
            router.push(chatRouteHref(`agent=${targetAgentId}`, persistentPanel));
          }}
        />
      )}
      {plannerOpen && agents !== null && <PlannerPanel key={params.get("task")} taskId={parseThreadId(params.get("task"))} agents={agents} threads={threads ?? []} onClose={() => setPlannerOpen(false)} onOpenRoutines={() => { setPlannerOpen(false); setRoutinesOpen(true); }} />}
      {workflowsOpen && agents !== null && (
        <WorkflowsPanel agents={agents} engines={engines ?? []} />
      )}
      {agentsOpen && agents !== null && (
        <AgentsPanel
          agents={agents}
          startCreating={agentsCreate}
          onSetupChat={id => {
            setAgentTick(value => value + 1);
            setAgentsOpen(false); setDeleteAgentTarget(null);
            const target = threads?.find(item => item.agent_id === id && !item.archived_at && item.session_state !== "broken");
            setNewAgentId(id); setNewModel(null); setNewEffort(null); setDraft(t("agentTeam.setupStarter")); setFocusComposer(true);
            router.push(chatRouteHref(target ? `thread=${target.id}` : `agent=${id}`, persistentPanel));
          }}
          initialDeleteAgent={deleteAgentTarget}
          onClose={() => { setAgentsOpen(false); setDeleteAgentTarget(null); }}
          onChanged={() => { setAgentTick((n) => n + 1); setDeleteAgentTarget(null); }}
          onCreated={(agent) => { setNewAgentId(agent.id); setNewEffort(null); }}
        />
      )}
        <main id="conversation" tabIndex={-1} className="flex min-h-0 min-w-0 flex-1 flex-col outline-none">
          {/* Active rooms share the chat workspace; RoomView keeps only create/edit in a dialog. */}
          {roomId !== null && agents !== null && (
            <RoomView
              key={roomId}
              roomId={roomId}
              agents={agents}
              onClose={() => router.push("/chat")}
              onSelect={id => router.replace(roomHref(id))}
              onTitleChange={updateRoomTitle}
            />
          )}
          {(roomId === null || agents === null) && <>
          {thread?.branched_from_thread_id != null && (
            <p className="px-4 pt-2 text-xs text-muted">
              <a
                href={chatRouteHref(`thread=${thread.branched_from_thread_id}`, persistentPanel)}
                onClick={(event) => { event.preventDefault(); router.push(chatRouteHref(`thread=${thread.branched_from_thread_id}`, persistentPanel)); }}
                className="underline underline-offset-2 hover:text-ink"
              >
                {t("branch.from")}
              </a>
            </p>
          )}
          <WaitingRoutineQuestions agentId={threadAgent?.id ?? startingAgent?.id ?? null} openThreadId={threadId} />
          {stream.connection === "failed" ? (
            <Notice title="Cannot open this conversation">{stream.error}</Notice>
          ) : (
            <Conversation
              threadId={threadId}
              workspacePath={thread?.workspace_path ?? null}
              loading={threadId !== null && thread === null}
              agent={threadAgent ? { id: threadAgent.id, name: threadAgent.name } : startingAgent ? { id: startingAgent.id, name: startingAgent.name } : null}
              emptyAction={signInAction}
              emptyHint={
                selectedEngine && !selectedEngine.available
                  ? `${selectedEngine.label} is not ready: ${(selectedEngine.reason ?? "check it in Settings").replace(/\.+$/, "")}.`
                  : undefined
              }
              transcript={transcript}
              answering={answering}
              approvalErrors={approvalErrors}
              onAnswer={answer}
              onOpenSignIn={(place) => { setWorkspaceTab(place === "browser" ? "browser" : "screen"); setPanel("computer"); }}
              onReactionReply={sendReactionReply}
              sendingReactionReplyDisabled={sendingReactionReplyDisabled || sending}
              remembered={remembered}
              undoneRules={undoneRules}
              onUndo={undoRule}
              onBranch={roomId === null && ready && transcript.runningTurnId === null && !sending ? branchFromMessage : undefined}
              onFork={roomId === null && ready && !sending ? forkSideBySide : undefined}
              onOpenTrace={roomId === null ? () => { setWorkspaceTab("trace"); setPanel("computer"); } : undefined}
              onReply={(target) => {
                setReplyTo(target);
                setFocusComposer(true);
              }}
              onAddCitation={(citation) => setCitations((prev) => [...prev, citation])}
              onOpenDataResult={(targetAgentId, cardId) => {
                if (!threadAgent && agents?.some((a) => a.id === targetAgentId)) {
                  setNewAgentId(targetAgentId);
                }
                setWorkspaceTab("data");
                setPanel("computer");
                setRequestedDataCard({ agentId: targetAgentId, id: cardId, requestId: Date.now() });
              }}
              findOpen={findOpen}
              focusFindNonce={focusFindNonce}
              onCloseFind={() => setFindOpen(false)}
              pinsOpen={pinsOpen}
              onOpenPins={() => setPinsOpen(true)}
              onClosePins={() => setPinsOpen(false)}
            />
          )}

          {thread?.session_state === "broken" && (
            <div className="border-t border-warning/50 bg-warning/10 px-4 py-3 text-sm">
              <div className="mx-auto flex max-w-3xl flex-wrap items-center gap-3">
                <p className="min-w-0 flex-1 text-ink">
                  The engine can no longer find this conversation&apos;s session, so it cannot continue it. A new
                  session keeps the messages above but starts without them as context.
                </p>
                <Button variant="primary" onClick={resetSession} loading={resetting}>
                  {resetting ? t("common.starting") : t("chat.startNewSession")}
                </Button>
              </div>
              {resetError && <p className="mx-auto mt-2 max-w-3xl text-xs text-danger">{resetError}</p>}
            </div>
          )}

          <div className="mx-auto w-full max-w-3xl px-3 text-xs text-muted">
            <details>
              <summary className="cursor-pointer">{t("chat.audioLink")}</summary>
              <p>{t("chat.audioFormats")}</p>
              <input aria-label={t("chat.directAudioUrl")} type="url" value={audioUrl} onChange={(event) => { setAudioUrl(event.target.value); setAudioConsent(false); }} placeholder="https://example.com/episode.mp3" disabled={sending} className="my-2 w-full rounded-field border border-line bg-inset p-2" />
              <p>{audioCapability?.available ? audioCapability.retention : t("chat.audioUnavailable")}</p>
              <label className="my-2 flex gap-2"><input type="checkbox" checked={audioConsent} onChange={(event) => setAudioConsent(event.target.checked)} disabled={sending || !audioCapability?.available} />{t("chat.audioConsent", { provider: audioCapability?.provider_label ?? "OpenAI" })}</label>
              {sending && hasAudio && <button type="button" onClick={() => audioAbort.current?.abort()} className="my-2 underline">{t("chat.cancelAudio")}</button>}
              <p>{t("chat.transcriptCaveat")}</p>
            </details>
          </div>
          {threadId !== null && threadQueuedFollowUps.length > 0 && (
            <div className="mx-auto mb-1 w-full max-w-3xl px-3" aria-live="polite">
              <div className="rounded-field border border-line bg-raised px-3 py-2">
                <p className="text-xs font-medium text-muted">{t("composer.queuedForNext")}</p>
                <ul className="mt-1 space-y-1">
                  {threadQueuedFollowUps.map((item) => (
                    <li key={item.id} className="flex items-start justify-between gap-3 text-sm">
                      <span className="min-w-0 whitespace-pre-wrap break-words">{item.text}</span>
                      <span className="flex shrink-0 items-center gap-2">
                        {failedQueuedId === item.id && (
                          <button
                            type="button"
                            onClick={() => { setSendError(null); setFailedQueued(null); }}
                            className="cursor-pointer text-xs text-accent underline"
                          >
                            {t("composer.retryQueued")}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            if (failedQueuedId === item.id) {
                              setFailedQueued(null);
                              setSendError(null);
                            }
                            writeQueuedFollowUps(threadId, threadQueuedFollowUps.filter((queued) => queued.id !== item.id));
                          }}
                          aria-label={t("composer.removeQueued")}
                          className="cursor-pointer text-muted hover:text-ink"
                        >
                          ×
                        </button>
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}
          {firstTaskSuggestion && threadId === null && (
            <div className="mx-auto mb-1 w-full max-w-3xl px-3" aria-live="polite">
              <div className="rounded-field border border-line bg-raised px-3 py-2">
                <p className="text-xs font-medium text-muted">Suggested first task</p>
                <p className="mt-1 whitespace-pre-wrap break-words text-sm">{firstTaskSuggestion}</p>
                <div className="mt-2 flex gap-3 text-xs">
                  <button type="button" className="underline" onClick={() => { setDraft(firstTaskSuggestion); setFirstTaskSuggestion(null); setFocusComposer(true); }}>Use this task</button>
                  <button type="button" className="underline" onClick={() => setFirstTaskSuggestion(null)}>Dismiss</button>
                </div>
              </div>
            </div>
          )}
          {contextWarningKey && dismissedContextKey !== contextWarningKey && (
            <ContextWarning
              status={contextStatus}
              onNewChat={() => startChat()}
              onDismiss={() => setDismissedContextKey(contextWarningKey)}
            />
          )}
          {pointFrame ? <PointOverlay frame={pointFrame} onDone={finishPoint} onCancel={() => setPointFrame(null)} /> : null}
          <ComposerFailedSends
            items={failedSends}
            retryingId={retryingFailedId}
            disabled={sending || transcript.runningTurnId !== null}
            onRetry={(item) => void retryFailedSend(item)}
            onEdit={editFailedSend}
            onDismiss={dismissFailedSend}
          />
          <MeetingCard key={threadId} threadId={threadId} enabled={thread?.agent_id != null}
            open={threadId !== null && meetingOpenThreadId === threadId}
            onClose={() => setMeetingOpenThreadId(null)} />
          <Composer
            draftKey={threadId === null ? "new" : String(threadId)}
            focusRequested={focusComposer}
            onFocused={() => setFocusComposer(false)}
            value={draft}
            onChange={setDraft}
            onSend={send}
            sending={sending || queuedSending}
            blockedReason={blockedReason}
            blockedAction={signInAction}
            error={sendError}
            running={transcript.runningTurnId !== null}
            workingMode={workingMode}
            stopping={stoppingTurn !== null && stoppingTurn === transcript.runningTurnId}
            onStop={stop}
            files={attached}
            onAddFiles={addFiles}
            onPoint={pointEnabled && pointAvailable() ? () => void startPoint() : undefined}
            pointBusy={pointBusy || pointFrame !== null}
            onRemoveFile={(index) => {
              setAttached((previous) => previous.filter((_, i) => i !== index));
              setAttachNotice(null);
            }}
            attachNotice={attachNotice}
            skills={skillAgentId !== null ? agentSkills : undefined}
            chosenSkills={chosenSkills}
            onToggleSkill={skillAgentId !== null ? (name) => setChosenSkills((names) => toggleSkill(names, name)) : undefined}
            onSaveAsSkill={canSaveSkill ? () => { setSkillSeed({ source: { thread_id: threadId!, turn_id: skillTurnId! }, nonce: Date.now() }); setPanel("skills"); } : undefined}
            engines={engines}
            selectedProvider={selectedProvider}
            claudeAccount={skillAgent?.claude_account}
            selectedModel={selectedModel}
            selectedEffort={selectedEffort}
            isNewThread={threadId === null}
            onModelChange={handleDirectModelChange}
            onEnginesRefreshed={setEngines}
            replyTo={replyTo}
            onClearReply={() => setReplyTo(null)}
            citations={citations}
            onUpdateCitation={(id, next) =>
              setCitations((prev) => prev.map((item) => (item.id === id ? next : item)))
            }
            onRemoveCitation={(id) =>
              setCitations((prev) => prev.filter((item) => item.id !== id))
            }
            onOpenMeetings={threadId !== null && thread?.agent_id != null
              ? () => setMeetingOpenThreadId((current) => current === threadId ? null : threadId)
              : undefined}
          />
          </>}
        </main>
      </div>
      {forkThreadId !== null && (
        <ForkPanel
          threadId={forkThreadId}
          inline={forkInline}
          agents={agents}
          engines={engines}
          onClose={() => setForkThreadId(null)}
          onOpenFullThread={(id) => {
            setForkThreadId(null);
            router.push(chatRouteHref(`thread=${id}`, persistentPanel));
          }}
          onListChanged={() => setListTick((n) => n + 1)}
        />
      )}
      {panel === "inbox" && (
        <InboxPanel
          inline={inspectorInline}
          currentThreadId={threadId}
          onNavigateThread={(id) => openThreadInPlace(id)}
          onClose={() => setPanel(null)}
        />
      )}
      {panel === "usage" && (
        <Inspector title="Usage" inline={inspectorInline} onClose={() => setPanel(null)}>
          <UsageView />
        </Inspector>
      )}
      {panel === "skills" && threadAgent && (
        <Inspector title={`Skills · ${threadAgent.name}`} inline={inspectorInline} onClose={() => { setSkillSeed(null); setPanel(null); }}>
          <div className="p-4">
            <SkillsPanel key={`${threadAgent.id}-${skillSeed?.nonce ?? 0}`} agent={threadAgent} learnFrom={skillSeed?.source ?? null} onChanged={() => setSkillsTick((n) => n + 1)} />
          </div>
        </Inspector>
      )}
      {panel === "agent" && (activeAgent || inspectedAgentId !== null) && (
        (() => {
          const targetAgent =
            (inspectedAgentId !== null ? choosable.find((a) => a.id === inspectedAgentId) : null) ??
            activeAgent ??
            choosable[0] ??
            null;
          if (!targetAgent) return null;
          const screenEl = (
            <ComputerView
              agent={targetAgent}
              onChanged={() => setAgentTick((n) => n + 1)}
              engineSupportsComputers={engines?.find((engine) => engine.id === targetAgent.provider)?.capabilities.computers}
              engineLabel={engines?.find((engine) => engine.id === targetAgent.provider)?.label ?? targetAgent.provider}
              hideInlineBrowser
              onOpenRoutines={() => setWorkspaceTab("routines")}
              onOpenBrowser={() => setWorkspaceTab("browser")}
            />
          );
          const urlSecRaw = params.get("section");
          const urlSec = AGENT_INSPECTOR_SECTIONS.some((s) => s.id === urlSecRaw)
            ? ({ id: urlSecRaw as AgentInspectorSectionId, nonce: 1 } as const)
            : null;
          if (interfaceMode === "simple") {
            return (
              <AgentDrawerPanel
                key={targetAgent.id}
                agent={targetAgent}
                agents={choosable}
                engines={engines ?? []}
                threads={threads ?? []}
                selectedThreadId={threadId}
                inline={inspectorInline}
                requestedSection={urlSec}
                screenContent={screenEl}
                onNewChat={(id) => startChat(id)}
                onStartFresh={() => startChat(targetAgent.id)}
                onFind={ready && roomId === null ? () => { setFindOpen(true); setFocusFindNonce((n) => n + 1); } : undefined}
                onOpenUsage={ready && fullAccess ? () => setPanel("usage") : undefined}
                onOpenFiles={ready && threadId !== null && thread !== null ? () => setFilesOpen(true) : undefined}
                onCopyLink={copyLink}
                onAskAgent={(prompt) => {
                  setDraft(prompt);
                  setFocusComposer(true);
                }}
                onChanged={() => setAgentTick((n) => n + 1)}
                onClose={() => setPanel(null)}
              />
            );
          }
          return (
            <AgentSettingsSidePanel
              key={targetAgent.id}
              agent={targetAgent}
              agents={choosable}
              engines={engines ?? []}
              inline={inspectorInline}
              requestedSection={urlSec}
              onSelectAgent={(id) => setInspectedAgentId(id)}
              onOpenWorkspace={() => setPanel("computer")}
              onOpenFiles={ready && threadId !== null && thread !== null ? () => setFilesOpen(true) : undefined}
              onEnginesRefreshed={setEngines}
              onChanged={() => setAgentTick((n) => n + 1)}
              onClose={() => setPanel(null)}
            />
          );
        })()
      )}
      {panel === "computer" && (
        <WorkspacePanel
          agent={activeAgent}
          agents={choosable}
          onSelectAgent={(id) => {
            setNewAgentId(id);
            setNewProviderOverride(null);
            setNewModel(null);
            setNewEffort(null);
          }}
          inline={inspectorInline}
          activeTab={workspaceTab}
          onSelectTab={setWorkspaceTab}
          onOpenAgentSettings={activeAgent ? () => { setInspectedAgentId(activeAgent.id); setPanel("agent"); } : undefined}
          onClose={() => setPanel(null)}
          onAskAgent={(prompt) => {
            setDraft(prompt);
            setFocusComposer(true);
          }}
          computerLive={liveComputerState === "running"}
          threadId={threadId}
          threadAgentId={thread?.agent_id ?? null}
          canRunRecorded={threadId !== null && transcript.runningTurnId === null}
          onRunRecorded={runRecorded}
          traceRefreshKey={transcript.items.length}
          requestedDataCard={
            requestedDataCard && activeAgent?.id === requestedDataCard.agentId
              ? { id: requestedDataCard.id, requestId: requestedDataCard.requestId }
              : null
          }
          dataRefreshNonce={dataRefreshNonce}
          screenContent={
            activeAgent ? (
              <ComputerView
                agent={activeAgent}
                onChanged={() => setAgentTick((n) => n + 1)}
                engineSupportsComputers={engines?.find((engine) => engine.id === activeAgent.provider)?.capabilities.computers}
                engineLabel={engines?.find((engine) => engine.id === activeAgent.provider)?.label ?? activeAgent.provider}
                hideInlineBrowser
                onOpenRoutines={() => setWorkspaceTab("routines")}
                onOpenBrowser={() => setWorkspaceTab("browser")}
              />
            ) : (
              <div className="flex flex-col items-center justify-center gap-2 p-8 text-center text-sm text-muted">
                <p>Choose an agent from the header to configure its isolated computer.</p>
              </div>
            )
          }
        />
      )}
      <Dialog
        open={todayOpen}
        onOpenChange={setTodayOpen}
        title={t("header.today")}
        description={t("header.todayDescription")}
        size="wide"
        footer={(
          <>
            <Button onClick={() => setTodayOpen(false)}>{t("common.close")}</Button>
            <Button variant="primary" icon={<RefreshCw size={16} />} onClick={() => void refreshToday()} loading={todayLoading}>
              {todayLoading ? t("common.refreshing") : t("common.refresh")}
            </Button>
          </>
        )}
      >
        {todayLoading ? <p role="status" className="text-sm text-muted">{t("common.refreshingToday")}</p> : null}
        {todayError ? <p role="alert" className="text-sm text-danger">{todayError}</p> : null}
        {!todayLoading && !todayError && todayItem ? <NeedsYouCard item={todayItem} /> : null}
      </Dialog>
    </div>
  );
}

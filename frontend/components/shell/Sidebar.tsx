"use client";

import {
  Archive,
  ArrowDown,
  ArrowUp,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  Columns3,
  FolderPlus,
  GitBranch,
  Inbox,
  LayoutGrid,
  Loader2,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Pin,
  Plus,
  Search,
  Settings,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import { useInboxCounts } from "@/lib/inbox-store";
import Link from "next/link";
import { useState, useSyncExternalStore } from "react";
import type { Agent, AgentFolder, Thread } from "@/lib/api";
import { cn } from "@/lib/cn";
import { chatRouteHref, type Panel } from "@/lib/panel";
import { useT } from "@/lib/use-i18n";
import {
  agentTarget,
  orderSections,
  partitionAgents,
  recentVisible,
  rowStatus,
  sidebarAgents,
} from "@/lib/sidebar";
import {
  SIDEBAR_EXPANDED_AGENTS_KEY,
  readAgentMapPref,
  readCollapsedSections,
  readInterfaceMode,
  readPinnedTilesPref,
  readSectionOrder,
  readSidebarDensity,
  readSidebarViewMode,
  saveAgentMapPref,
  saveCollapsedSections,
  saveInterfaceMode,
  savePinnedTilesPref,
  saveSectionOrder,
  saveSidebarDensity,
  saveSidebarViewMode,
  subscribeSidebarPrefs,
  toggleCollapsedSectionList,
  type InterfaceMode,
  type SidebarDensity,
  type SidebarViewMode,
} from "@/lib/sidebar-preferences";
import { useVersionUpdate } from "@/lib/use-version-update";
import { ConversationSearch } from "@/components/chat/ConversationSearch";
import { openCommandPalette } from "@/components/shell/CommandPalette";
import { Avatar } from "@/components/ui/Avatar";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { IconButton } from "@/components/ui/IconButton";
import { Menu, MenuItem, MenuSeparator } from "@/components/ui/Menu";
import { SkeletonList } from "@/components/ui/Skeleton";
import { ThemeToggle } from "@/components/ui/ThemeToggle";
import { AGENT_DRAG_TYPE, AgentRow, type AgentActions } from "./AgentRow";
import { ArchivedAgentsDialog } from "./ArchivedAgentsDialog";
import { ThreadRow, type RowActions } from "./ThreadRow";
import { useUnread } from "./useUnread";
import { markThreadsSeen, markThreadsUnread } from "@/lib/unread";

export type SidebarLive = {
  threadId: number | null;
  agentId: number | null;
  working: boolean;
  waiting: boolean;
};

const PINNED_SECTION_ID = "builtin:pinned";
const AGENTS_SECTION_ID = "builtin:agents";
const DIRECT_SECTION_ID = "builtin:direct";
const TOOLS_SECTION_ID = "builtin:tools";
const DIRECT_LIMIT = 8;

const ROW =
  "flex w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] leading-5 text-ink/90 transition-colors duration-(--dur-fast) touch:py-2";

const EMPTY_STRING_ARRAY: string[] = [];
const EMPTY_BOOL_MAP: Record<string, boolean> = {};

function SectionHeader({
  title,
  count,
  collapsed,
  onToggle,
  dropActive = false,
  onDropAgent,
  children,
}: {
  title: string;
  count?: number;
  collapsed: boolean;
  onToggle: () => void;
  dropActive?: boolean;
  onDropAgent?: (agentId: number) => void;
  children?: React.ReactNode;
}) {
  const [over, setOver] = useState(false);

  return (
    <div
      className={cn(
        "group/sec flex items-center justify-between rounded-md px-2 pb-1 pt-2.5 transition-colors",
        (dropActive || over) && "bg-accent/15 ring-1 ring-accent/60",
      )}
      onDragOver={
        onDropAgent
          ? (event) => {
              if (!event.dataTransfer.types.includes(AGENT_DRAG_TYPE)) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
              setOver(true);
            }
          : undefined
      }
      onDragLeave={onDropAgent ? () => setOver(false) : undefined}
      onDrop={
        onDropAgent
          ? (event) => {
              setOver(false);
              const raw = event.dataTransfer.getData(AGENT_DRAG_TYPE);
              const aid = Number(raw);
              if (Number.isInteger(aid) && aid > 0) {
                event.preventDefault();
                event.stopPropagation();
                onDropAgent(aid);
              }
            }
          : undefined
      }
    >
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={!collapsed}
        className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1 py-0.5 text-[12px] font-medium text-muted hover:text-ink cursor-pointer select-none transition-colors"
      >
        {collapsed ? (
          <ChevronRight size={12} aria-hidden="true" className="shrink-0" />
        ) : (
          <ChevronDown size={12} aria-hidden="true" className="shrink-0" />
        )}
        <span className="truncate">{title}</span>
        {count !== undefined && count > 0 && (
          <span className="shrink-0 font-normal text-[11px] tabular-nums text-faint">{count}</span>
        )}
      </button>
      <div className="flex shrink-0 items-center gap-0.5">{children}</div>
    </div>
  );
}

function SectionNameDialog({
  open,
  onOpenChange,
  title,
  initialValue = "",
  confirmLabel,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  initialValue?: string;
  confirmLabel: string;
  onSubmit: (name: string) => Promise<void>;
}) {
  const [name, setName] = useState(initialValue);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handle = async (event: React.FormEvent) => {
    event.preventDefault();
    const clean = name.trim();
    if (!clean) {
      setError("Section name is required.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onSubmit(clean);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save section.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)} title={title} size="sm">
      <form onSubmit={(e) => void handle(e)} className="space-y-4">
        <input
          autoFocus
          value={name}
          maxLength={80}
          onChange={(e) => setName(e.target.value)}
          placeholder="e.g. Work, Engineering, Personal"
          className="w-full rounded-field border border-line bg-surface px-3 py-2 text-sm text-ink focus:border-accent focus:outline-none"
        />
        {error && <p role="alert" className="text-xs text-danger">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" disabled={busy} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={busy}>
            {confirmLabel}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

export function Sidebar({
  agents,
  threads,
  selectedThreadId,
  selectedAgentId,
  live,
  showArchived,
  onToggleArchived,
  actions,
  error,
  onNewChat,
  onDeleteAgent,
  onEditAgent,
  onOpenAgentApps,
  onChangeLead,
  onUpdateAgent,
  onDuplicateAgent,
  onSaveFolders,
  onBulkDeleteThreads,
  customSections = [],
  onSaveSectionOrder,
  onRenameSection,
  onRemoveSection,
  onRefreshData,
  leadAgentId = null,
  onNewAgent,
  onOpenInbox,
  activePanel = null,
  onOpenThread,
  onOpenRoutines,
  automationsAttentionCount = 0,
  onOpenPlanner,
  onOpenWorkflows,
  showApps = true,
  showToolsFooter = true,
  onNavigate,
  collaboration,
  workspaces,
}: {
  agents: Agent[] | null;
  threads: Thread[] | null;
  selectedThreadId: number | null;
  selectedAgentId: number | null;
  live: SidebarLive;
  showArchived: boolean;
  onToggleArchived: () => void;
  actions: RowActions;
  error: string | null;
  onNewChat: (agentId?: number, folderId?: string | null) => void;
  onDeleteAgent?: (agent: Agent) => void;
  onEditAgent?: (agent: Agent) => void;
  onOpenAgentApps?: (agent: Agent) => void;
  onChangeLead?: (agent: Agent, remove: boolean) => Promise<void>;
  onUpdateAgent?: (agentId: number, patch: Record<string, unknown>) => Promise<void>;
  onDuplicateAgent?: (agent: Agent) => Promise<void>;
  onSaveFolders?: (agent: Agent, folders: AgentFolder[]) => Promise<void>;
  onBulkDeleteThreads?: (threadIds: number[], scope: "all" | "closed") => Promise<void>;
  customSections?: string[];
  onSaveSectionOrder?: (sections: string[]) => Promise<void>;
  onRenameSection?: (oldName: string, newName: string) => Promise<void>;
  onRemoveSection?: (name: string) => Promise<void>;
  onRefreshData?: () => void;
  leadAgentId?: number | null;
  onNewAgent?: () => void;
  onOpenInbox?: () => void;
  activePanel?: Panel | null;
  onOpenThread?: (threadId: number) => void;
  onOpenRoutines?: () => void;
  automationsAttentionCount?: number;
  onOpenPlanner?: () => void;
  onOpenWorkflows?: () => void;
  showApps?: boolean;
  showToolsFooter?: boolean;
  onNavigate?: () => void;
  collaboration?: React.ReactNode;
  workspaces?: React.ReactNode;
}) {
  const t = useT();
  const { updateAvailable, latestVersion } = useVersionUpdate();
  const [showAllDirect, setShowAllDirect] = useState(false);
  const [archivedDialogOpen, setArchivedDialogOpen] = useState(false);
  const [sectionDialog, setSectionDialog] = useState<{
    kind: "new" | "rename";
    targetAgent?: Agent;
    oldName?: string;
  } | null>(null);
  const unread = useUnread(threads, selectedThreadId);
  const inboxCounts = useInboxCounts();

  const density = useSyncExternalStore<SidebarDensity>(
    subscribeSidebarPrefs,
    () => readSidebarDensity(),
    () => "comfortable",
  );
  const viewMode = useSyncExternalStore<SidebarViewMode>(
    subscribeSidebarPrefs,
    () => readSidebarViewMode(),
    () => "expanded",
  );
  const interfaceMode = useSyncExternalStore<InterfaceMode>(
    subscribeSidebarPrefs,
    () => readInterfaceMode(),
    () => "simple",
  );
  const collapsedSections = useSyncExternalStore<string[]>(
    subscribeSidebarPrefs,
    readCollapsedSections,
    () => EMPTY_STRING_ARRAY,
  );
  const storedSectionOrder = useSyncExternalStore<string[]>(
    subscribeSidebarPrefs,
    readSectionOrder,
    () => EMPTY_STRING_ARRAY,
  );
  const expandedAgents = useSyncExternalStore<Record<string, boolean>>(
    subscribeSidebarPrefs,
    () => readAgentMapPref(SIDEBAR_EXPANDED_AGENTS_KEY),
    () => EMPTY_BOOL_MAP,
  );
  const showPinnedTiles = useSyncExternalStore<boolean>(
    subscribeSidebarPrefs,
    readPinnedTilesPref,
    () => false,
  );

  const listed = sidebarAgents(agents);
  const names = new Map((agents ?? []).map((agent) => [agent.id, agent.name]));
  const threadsByAgent = new Map<number, Thread[]>();
  const directThreads: Thread[] = [];

  for (const thread of threads ?? []) {
    if (thread.agent_id != null) {
      let bucket = threadsByAgent.get(thread.agent_id);
      if (!bucket) {
        bucket = [];
        threadsByAgent.set(thread.agent_id, bucket);
      }
      bucket.push(thread);
    } else {
      directThreads.push(thread);
    }
  }

  const { pinnedAgents, unsectionedAgents, sectionedAgents, sections } = partitionAgents(listed, showPinnedTiles);
  const mergedSectionNames = Array.from(new Set([...customSections, ...sections]));
  const orderedSectionNames = orderSections(
    mergedSectionNames,
    customSections.length > 0 ? customSections : storedSectionOrder,
  );

  const toggleSection = (id: string) => {
    saveCollapsedSections(toggleCollapsedSectionList(collapsedSections, id));
  };
  const isCollapsed = (id: string) => collapsedSections.includes(id);

  const isAgentExpanded = (agentId: number) => {
    const key = String(agentId);
    if (key in expandedAgents) return Boolean(expandedAgents[key]);
    // Open by default when this agent owns the currently open conversation or it is pinned.
    const ownsOpen = selectedThreadId !== null && (threadsByAgent.get(agentId) ?? []).some((item) => item.id === selectedThreadId);
    const agentObj = listed.find((a) => a.id === agentId);
    return ownsOpen || Boolean(agentObj?.pinned) || listed.length <= 2;
  };

  const toggleAgentExpanded = (agentId: number) => {
    const key = String(agentId);
    const next = !isAgentExpanded(agentId);
    saveAgentMapPref(SIDEBAR_EXPANDED_AGENTS_KEY, { ...expandedAgents, [key]: next });
  };

  const newChat = (agentId?: number, folderId?: string | null) => {
    onNewChat(agentId, folderId);
    onNavigate?.();
  };

  const moveSectionBy = async (sectionName: string, dir: -1 | 1) => {
    const idx = orderedSectionNames.indexOf(sectionName);
    const target = idx + dir;
    if (idx < 0 || target < 0 || target >= orderedSectionNames.length) return;
    const next = [...orderedSectionNames];
    const [picked] = next.splice(idx, 1);
    next.splice(target, 0, picked!);
    saveSectionOrder(next);
    await onSaveSectionOrder?.(next);
  };

  const agentActions: AgentActions = {
    onPin: onUpdateAgent
      ? (agent, pinned) => void onUpdateAgent(agent.id, { pinned })
      : undefined,
    onMoveSection: onUpdateAgent
      ? (agent, section) => void onUpdateAgent(agent.id, { section })
      : undefined,
    onCreateSectionForAgent: onUpdateAgent
      ? (agent) => setSectionDialog({ kind: "new", targetAgent: agent })
      : undefined,
    onRename: onUpdateAgent
      ? (agent, name) => onUpdateAgent(agent.id, { name })
      : undefined,
    onDuplicate: onDuplicateAgent
      ? (agent) => void onDuplicateAgent(agent)
      : undefined,
    onArchive: onUpdateAgent
      ? (agent) => void onUpdateAgent(agent.id, { archived: true })
      : undefined,
    onEdit: onEditAgent,
    onOpenApps: onOpenAgentApps,
    onChangeLead: onChangeLead
      ? (agent, remove) => void onChangeLead(agent, remove)
      : undefined,
    onDelete: onDeleteAgent,
    onNewThread: (agent, folderId) => newChat(agent.id, folderId),
    onSaveFolders,
    onBulkDeleteThreads,
    onMarkAllRead: markThreadsSeen,
    onMarkUnread: markThreadsUnread,
  };

  const renderAgentRow = (agent: Agent) => {
    const agentThreads = threadsByAgent.get(agent.id) ?? [];
    const target = agentTarget(threads, agent.id, agent.main_thread_id);
    const anyWaiting =
      (live.agentId === agent.id && live.waiting) ||
      agentThreads.some((th) => Boolean(th.is_waiting));
    const anyWorking =
      (live.agentId === agent.id && live.working) ||
      agentThreads.some((th) => Boolean(th.is_working));
    const anyUnread = agentThreads.some((th) => unread.has(th.id) || Boolean(th.has_unread));
    return (
      <AgentRow
        key={agent.id}
        agent={agent}
        href={target.kind === "thread" ? chatRouteHref(`thread=${target.id}`, activePanel) : null}
        targetThreadId={target.kind === "thread" ? target.id : null}
        activePanel={activePanel}
        threads={agentThreads}
        selected={selectedAgentId === agent.id}
        selectedThreadId={selectedThreadId}
        liveThreadId={live.threadId}
        status={rowStatus({ working: anyWorking, waiting: anyWaiting, unread: anyUnread })}
        unreadIds={unread}
        workingThreadId={live.working ? live.threadId : null}
        waitingThreadId={live.waiting ? live.threadId : null}
        isLead={leadAgentId === agent.id}
        sections={orderedSectionNames}
        expanded={isAgentExpanded(agent.id)}
        onToggleExpand={() => toggleAgentExpanded(agent.id)}
        density={density}
        viewMode={viewMode}
        query=""
        showArchived={showArchived}
        threadActions={actions}
        agentActions={agentActions}
        onOpenChat={() => newChat(agent.id)}
        onOpenThread={onOpenThread}
        onNavigate={onNavigate}
      />
    );
  };

  // --- Icon Rail View (collapsed 72px desktop bar) ---
  if (density === "icons") {
    return (
      <nav aria-label={t("shell.conversations")} className="flex h-full min-h-0 flex-col items-center bg-surface py-2.5 text-ink">
        <div className="flex flex-col items-center gap-1.5">
          <IconButton
            label="Expand sidebar (Ctrl+B)"
            onClick={() => saveSidebarDensity("comfortable")}
            className="size-10 rounded-xl"
          >
            <PanelLeftOpen size={17} />
          </IconButton>
          <IconButton
            label={t("shell.newChat")}
            onClick={() => newChat()}
            className="size-10 rounded-full bg-raised/90 ring-1 ring-inset ring-ink/[0.08]"
          >
            <Plus size={17} />
          </IconButton>
          <IconButton
            label={t("search.label")}
            onClick={() => openCommandPalette()}
            className="size-10 rounded-xl"
          >
            <Search size={16} />
          </IconButton>
          {(() => {
            const fallbackAttention = (threads ?? []).filter(
              (th) => !th.archived_at && (unread.has(th.id) || Boolean(th.is_waiting) || Boolean(th.has_unread) || (th.id === live.threadId && live.waiting) || th.session_state === "broken"),
            ).length;
            const badge = Math.max(inboxCounts.for_you, fallbackAttention);
            if (!onOpenInbox) return null;
            return (
              <button
                type="button"
                onClick={() => {
                  onOpenInbox();
                  onNavigate?.();
                }}
                aria-label={badge > 0 ? `Inbox (${badge})` : "Inbox"}
                title={badge > 0 ? `Inbox (${badge})` : "Inbox"}
                className="relative flex size-10 cursor-pointer items-center justify-center rounded-xl text-muted hover:bg-hover/60 hover:text-ink"
              >
                <Inbox size={16} />
                {badge > 0 && (
                  <span className="absolute right-1.5 top-1.5 size-2 rounded-full bg-warning ring-2 ring-surface" />
                )}
              </button>
            );
          })()}
          {showToolsFooter && onOpenRoutines && (
            <button
              type="button"
              onClick={() => {
                onOpenRoutines();
                onNavigate?.();
              }}
              aria-label={automationsAttentionCount > 0 ? `Automations (${automationsAttentionCount})` : "Automations"}
              title={automationsAttentionCount > 0 ? `Automations (${automationsAttentionCount})` : "Automations"}
              className="relative flex size-10 cursor-pointer items-center justify-center rounded-xl text-muted hover:bg-hover/60 hover:text-ink"
            >
              <CalendarClock size={16} />
              {automationsAttentionCount > 0 && (
                <span className="absolute right-1.5 top-1.5 size-2 rounded-full bg-danger ring-2 ring-surface" />
              )}
            </button>
          )}
        </div>

        <div className="my-2 h-px w-8 bg-line/60" />

        <ul className="min-h-0 w-full flex-1 space-y-1.5 overflow-y-auto px-1">
          {listed.map((agent) => renderAgentRow(agent))}
        </ul>

        <div className="mt-auto flex flex-col items-center gap-1 border-t border-line/60 pt-2">
          <IconButton
            label={interfaceMode === "simple" ? "Switch to Advanced interface" : "Switch to Simple interface"}
            onClick={() => {
              const next = interfaceMode === "simple" ? "advanced" : "simple";
              saveInterfaceMode(next);
              if (next === "advanced") saveSidebarDensity("comfortable");
            }}
            className="size-10 rounded-xl"
          >
            <SlidersHorizontal size={16} />
          </IconButton>
          {showToolsFooter && showApps && (
            <Link
              href="/apps/"
              aria-label={t("sidebar.apps")}
              title={t("sidebar.apps")}
              className="flex size-10 items-center justify-center rounded-xl text-muted hover:bg-hover/60 hover:text-ink"
            >
              <LayoutGrid size={17} />
            </Link>
          )}
          {showToolsFooter && (
            <Link
              href="/settings/"
              aria-label={t("sidebar.settings")}
              title={t("sidebar.settings")}
              className="flex size-10 items-center justify-center rounded-xl text-muted hover:bg-hover/60 hover:text-ink"
            >
              <Settings size={17} />
            </Link>
          )}
        </div>
      </nav>
    );
  }

  const shownDirect = recentVisible(
    directThreads,
    DIRECT_LIMIT,
    (thread) =>
      thread.id === selectedThreadId ||
      thread.id === live.threadId ||
      unread.has(thread.id) ||
      thread.session_state === "broken",
    showAllDirect,
  );

  return (
    <nav aria-label={t("shell.conversations")} className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-surface text-ink">
      {workspaces}

      {/* Top Action Row: New chat pill + Layout/Rail controls */}
      <div className="flex shrink-0 items-center gap-1.5 px-3 pt-3 pb-2">
        <button
          type="button"
          onClick={() => newChat()}
          className="flex h-8 min-w-0 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-full bg-raised/90 px-3 text-[13px] font-medium text-ink ring-1 ring-inset ring-ink/[0.08] transition-colors duration-(--dur-fast) hover:bg-hover/70"
        >
          <Plus size={15} aria-hidden="true" className="shrink-0" />
          <span className="truncate">{t("shell.newChat")}</span>
        </button>

        <Menu
          trigger={
            <button
              type="button"
              aria-label="Sidebar view options"
              title="Sidebar view options"
              className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted transition-colors hover:bg-hover/70 hover:text-ink"
            >
              <SlidersHorizontal size={14} />
            </button>
          }
        >
          <MenuItem
            onSelect={() => {
              saveInterfaceMode("simple");
              saveSidebarDensity("icons");
            }}
            icon={interfaceMode === "simple" ? <Pin size={13} className="text-accent" /> : <span className="size-3.5" />}
          >
            Simple interface
          </MenuItem>
          <MenuItem
            onSelect={() => {
              saveInterfaceMode("advanced");
              saveSidebarDensity("comfortable");
            }}
            icon={interfaceMode === "advanced" ? <Pin size={13} className="text-accent" /> : <span className="size-3.5" />}
          >
            Advanced interface
          </MenuItem>
          <MenuSeparator />
          <MenuItem
            onSelect={() => saveSidebarViewMode("expanded")}
            icon={viewMode === "expanded" ? <Pin size={13} className="text-accent" /> : <span className="size-3.5" />}
          >
            Expanded tree view
          </MenuItem>
          <MenuItem
            onSelect={() => saveSidebarViewMode("compact")}
            icon={viewMode === "compact" ? <Pin size={13} className="text-accent" /> : <span className="size-3.5" />}
          >
            Compact view
          </MenuItem>
          <MenuSeparator />
          <MenuItem
            onSelect={() => savePinnedTilesPref(!showPinnedTiles)}
            icon={<Pin size={13} className={showPinnedTiles ? "text-accent" : undefined} />}
          >
            {showPinnedTiles ? "Hide pinned tiles" : "Show pinned tiles"}
          </MenuItem>
          <MenuItem onSelect={() => setSectionDialog({ kind: "new" })} icon={<FolderPlus size={13} />}>
            New section…
          </MenuItem>
          <MenuItem onSelect={() => setArchivedDialogOpen(true)} icon={<Archive size={13} />}>
            Archived agents…
          </MenuItem>
          <MenuSeparator />
          <MenuItem onSelect={() => saveSidebarDensity("icons")} icon={<PanelLeftClose size={13} />}>
            Collapse to rail (Ctrl+B)
          </MenuItem>
        </Menu>
      </div>

      {/* Optional Pinned Avatar Tiles strip */}
      {showPinnedTiles && pinnedAgents.length > 0 && (
        <div className="flex shrink-0 flex-wrap gap-1.5 border-b border-line/50 px-3 pb-2.5 pt-0.5">
          {pinnedAgents.map((agent) => {
            const target = agentTarget(threads, agent.id, agent.main_thread_id);
            const active = selectedAgentId === agent.id;
            const tileStatus =
              live.agentId === agent.id ? rowStatus({ working: live.working, waiting: live.waiting }) : null;
            const tileContent = (
              <>
                <span className="relative">
                  <Avatar agentId={agent.id} name={agent.name} size="md" />
                  {tileStatus && (
                    <span
                      className={cn(
                        "absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full ring-2 ring-surface",
                        tileStatus === "waiting" ? "bg-warning" : tileStatus === "working" ? "bg-success" : "bg-accent",
                      )}
                    />
                  )}
                </span>
                <span className="w-full truncate text-center text-[11px] font-medium text-ink/90">{agent.name}</span>
              </>
            );
            const tileCls = cn(
              "flex w-[64px] cursor-pointer flex-col items-center gap-1 rounded-xl px-1.5 py-1.5 transition-colors",
              active ? "bg-raised ring-1 ring-inset ring-ink/[0.08]" : "hover:bg-hover/60",
            );
            return target.kind === "thread" ? (
              <Link
                key={agent.id}
                href={chatRouteHref(`thread=${target.id}`, activePanel)}
                onClick={(event) => {
                  if (onOpenThread && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
                    event.preventDefault();
                    onOpenThread(target.id);
                  }
                  onNavigate?.();
                }}
                className={tileCls}
              >
                {tileContent}
              </Link>
            ) : (
              <button key={agent.id} type="button" onClick={() => newChat(agent.id)} className={tileCls}>
                {tileContent}
              </button>
            );
          })}
        </div>
      )}

      <ConversationSearch agentNames={names} activePanel={activePanel} onOpenThread={onOpenThread} onNavigate={onNavigate}>
        {/* Inbox quick trigger: unified For you + Activity + Active threads */}
        {(() => {
          const fallbackAttention = (threads ?? []).filter(
            (th) =>
              !th.archived_at &&
              (unread.has(th.id) ||
                Boolean(th.is_waiting) ||
                Boolean(th.has_unread) ||
                (th.id === live.threadId && live.waiting) ||
                th.session_state === "broken"),
          );
          const badge = Math.max(inboxCounts.for_you, fallbackAttention.length);
          const running = inboxCounts.active_running;
          if (!onOpenInbox) return null;
          return (
            <div className="mb-1">
              <button
                type="button"
                onClick={() => {
                  onOpenInbox();
                  onNavigate?.();
                }}
                className={cn(ROW, "hover:bg-hover/60 font-medium")}
              >
                <Inbox size={15} aria-hidden="true" className="shrink-0 text-muted" />
                <span className={cn("min-w-0 flex-1 truncate", inboxCounts.activity_unread > 0 && badge === 0 && "font-semibold")}>
                  Inbox
                </span>
                {running > 0 && (
                  <Loader2 size={12} aria-hidden="true" className="shrink-0 animate-spin text-success" />
                )}
                {badge > 0 ? (
                  <span className="shrink-0 rounded-full bg-warning px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-surface">
                    {badge > 9 ? "9+" : badge}
                  </span>
                ) : inboxCounts.activity_unread > 0 ? (
                  <span className="size-1.5 shrink-0 rounded-full bg-accent" aria-hidden="true" />
                ) : null}
              </button>
            </div>
          );
        })()}

        {/* 1. Pinned Agents Section (when not shown purely as top tiles) */}
        {!showPinnedTiles && pinnedAgents.length > 0 && (
          <section aria-label="Pinned agents" className="mt-1">
            <SectionHeader
              title="Pinned"
              count={pinnedAgents.length}
              collapsed={isCollapsed(PINNED_SECTION_ID)}
              onToggle={() => toggleSection(PINNED_SECTION_ID)}
              onDropAgent={(aid) => void onUpdateAgent?.(aid, { pinned: true, section: null })}
            />
            {!isCollapsed(PINNED_SECTION_ID) && (
              <ul className="space-y-0.5 pt-0.5">{pinnedAgents.map(renderAgentRow)}</ul>
            )}
          </section>
        )}

        {/* 3. Custom User Sections / Departments */}
        {orderedSectionNames.map((secName, idx) => {
          const secAgents = sectionedAgents.get(secName) ?? [];
          const secId = `section:${secName}`;
          const collapsed = isCollapsed(secId);
          return (
            <section key={secId} aria-label={secName} className="mt-1">
              <SectionHeader
                title={secName}
                count={secAgents.length}
                collapsed={collapsed}
                onToggle={() => toggleSection(secId)}
                onDropAgent={(aid) => void onUpdateAgent?.(aid, { section: secName, pinned: false })}
              >
                <Menu
                  trigger={
                    <button
                      type="button"
                      aria-label={`${secName} section options`}
                      className="inline-flex size-6 cursor-pointer items-center justify-center rounded text-muted opacity-0 hover:bg-hover hover:text-ink group-hover/sec:opacity-100 focus-within:opacity-100 touch:opacity-100"
                    >
                      <MoreHorizontal size={13} />
                    </button>
                  }
                >
                  <MenuItem
                    onSelect={() => setSectionDialog({ kind: "rename", oldName: secName })}
                    icon={<Pencil size={13} />}
                  >
                    Rename section
                  </MenuItem>
                  <MenuItem
                    disabled={idx === 0}
                    onSelect={() => void moveSectionBy(secName, -1)}
                    icon={<ArrowUp size={13} />}
                  >
                    Move up
                  </MenuItem>
                  <MenuItem
                    disabled={idx >= orderedSectionNames.length - 1}
                    onSelect={() => void moveSectionBy(secName, 1)}
                    icon={<ArrowDown size={13} />}
                  >
                    Move down
                  </MenuItem>
                  <MenuSeparator />
                  <MenuItem
                    danger
                    onSelect={() => void onRemoveSection?.(secName)}
                    icon={<Trash2 size={13} />}
                  >
                    Remove section
                  </MenuItem>
                </Menu>
              </SectionHeader>
              {!collapsed && (
                secAgents.length > 0 ? (
                  <ul className="space-y-0.5 pt-0.5">{secAgents.map(renderAgentRow)}</ul>
                ) : (
                  <p className="px-3 py-1 text-[11px] text-faint">Drag an agent here or use Move to section</p>
                )
              )}
            </section>
          );
        })}

        {/* 4. Main Agents Section */}
        {agents !== null && (
          <section aria-label={t("sidebar.agents")} className="mt-1">
            <SectionHeader
              title={t("sidebar.agents")}
              count={unsectionedAgents.length}
              collapsed={isCollapsed(AGENTS_SECTION_ID)}
              onToggle={() => toggleSection(AGENTS_SECTION_ID)}
              onDropAgent={(aid) => void onUpdateAgent?.(aid, { section: null, pinned: false })}
            >
              {onNewAgent && (
                <IconButton
                  label={t("sidebar.newAgent")}
                  onClick={() => {
                    onNewAgent();
                    onNavigate?.();
                  }}
                  className="size-6 touch:size-9"
                >
                  <Plus size={13} />
                </IconButton>
              )}
            </SectionHeader>

            {!isCollapsed(AGENTS_SECTION_ID) && (
              <div className="pt-0.5">
                {listed.length === 0 && (
                  <>
                    {onNewAgent && (
                      <button
                        type="button"
                        onClick={() => {
                          onNewAgent();
                          onNavigate?.();
                        }}
                        className="flex w-full cursor-pointer items-center gap-2 rounded-field px-2.5 py-1.5 text-left text-xs text-muted transition-colors hover:bg-hover/60 hover:text-ink"
                      >
                        <Plus size={13} className="shrink-0 text-muted" />
                        <span>{t("sidebar.createAgent")}</span>
                      </button>
                    )}
                  </>
                )}
                <ul className="space-y-0.5">{unsectionedAgents.map(renderAgentRow)}</ul>
              </div>
            )}
          </section>
        )}

        {/* 5. Direct / Plain Chats (threads without an agent) */}
        {(threads === null || directThreads.length > 0) && (
          <section aria-label="Direct chats" className="mt-1">
            <SectionHeader
              title="Direct chats"
              count={directThreads.length}
              collapsed={isCollapsed(DIRECT_SECTION_ID)}
              onToggle={() => toggleSection(DIRECT_SECTION_ID)}
            >
              <IconButton
                label={showArchived ? t("sidebar.hideArchived") : t("sidebar.showArchived")}
                pressed={showArchived}
                onClick={onToggleArchived}
                className="size-6 touch:size-9"
              >
                <Archive size={13} />
              </IconButton>
            </SectionHeader>
            {!isCollapsed(DIRECT_SECTION_ID) && (
              <ul className="space-y-0.5 pt-0.5">
                {threads === null && (
                  <li>
                    <SkeletonList rows={3} className="px-1 pt-1" />
                  </li>
                )}
                {shownDirect.map((thread) => {
                  const open = thread.id === live.threadId;
                  return (
                    <ThreadRow
                      key={thread.id}
                      thread={thread}
                      selected={thread.id === selectedThreadId}
                      status={open ? { working: live.working, waiting: live.waiting } : {}}
                      unread={unread.has(thread.id)}
                      actions={actions}
                      activePanel={activePanel}
                      onOpenThread={onOpenThread}
                      onNavigate={onNavigate}
                    />
                  );
                })}
                {directThreads.length > DIRECT_LIMIT && (
                  <button
                    type="button"
                    aria-expanded={showAllDirect}
                    onClick={() => setShowAllDirect((on) => !on)}
                    className="mt-1 w-full cursor-pointer rounded-field px-3 py-1 text-left text-xs font-medium text-muted hover:bg-hover/60 hover:text-ink"
                  >
                    {showAllDirect ? t("sidebar.showFewer") : t("sidebar.showAll")}
                  </button>
                )}
              </ul>
            )}
          </section>
        )}

        {/* 6. Rooms and Team Collaboration */}
        {collaboration}
      </ConversationSearch>

      {error && <p role="alert" className="px-4 pb-2 text-xs text-danger">{error}</p>}

      {/* Navigation Tools & Footer (retained for narrow drawer layouts where NavRail is hidden) */}
      {showToolsFooter && (
        <div className="mt-auto shrink-0 border-t border-line/60 px-2 pt-1.5 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
          {(onOpenPlanner || onOpenRoutines || onOpenWorkflows || showApps) && (
            <div>
              <button
                type="button"
                aria-expanded={!isCollapsed(TOOLS_SECTION_ID)}
                onClick={() => toggleSection(TOOLS_SECTION_ID)}
                className="flex w-full cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-left text-[11px] font-semibold tracking-wider text-muted hover:text-ink"
              >
                <span>Tools</span>
                {isCollapsed(TOOLS_SECTION_ID) ? (
                  <ChevronRight size={12} aria-hidden="true" />
                ) : (
                  <ChevronDown size={12} aria-hidden="true" />
                )}
              </button>
              {!isCollapsed(TOOLS_SECTION_ID) && (
                <div className="mt-0.5 space-y-0.5">
                  {onOpenPlanner && (
                    <button
                      type="button"
                      onClick={() => {
                        onOpenPlanner();
                        onNavigate?.();
                      }}
                      className={cn(ROW, "hover:bg-hover/60")}
                    >
                      <Columns3 size={15} aria-hidden="true" className="shrink-0 text-muted" />
                      <span className="min-w-0 flex-1 truncate">{t("sidebar.planner")}</span>
                    </button>
                  )}
                  {onOpenRoutines && (
                    <button
                      type="button"
                      onClick={() => {
                        onOpenRoutines();
                        onNavigate?.();
                      }}
                      className={cn(ROW, "hover:bg-hover/60")}
                    >
                      <CalendarClock size={15} aria-hidden="true" className="shrink-0 text-muted" />
                      <span className="min-w-0 flex-1 truncate">Automations</span>
                      {automationsAttentionCount > 0 && (
                        <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-danger/15 px-1 text-[10px] font-semibold text-danger tabular-nums">
                          {automationsAttentionCount > 99 ? "99+" : automationsAttentionCount}
                        </span>
                      )}
                    </button>
                  )}
                  {onOpenWorkflows && (
                    <button
                      type="button"
                      onClick={() => {
                        onOpenWorkflows();
                        onNavigate?.();
                      }}
                      className={cn(ROW, "hover:bg-hover/60")}
                    >
                      <GitBranch size={15} aria-hidden="true" className="shrink-0 text-muted" />
                      <span className="min-w-0 flex-1 truncate">Workflows</span>
                    </button>
                  )}
                  {showApps && (
                    <Link href="/apps/" className={cn(ROW, "hover:bg-hover/60")}>
                      <LayoutGrid size={15} aria-hidden="true" className="shrink-0 text-muted" />
                      <span className="min-w-0 flex-1 truncate">{t("sidebar.apps")}</span>
                    </Link>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Bottom bar with Settings and Theme Toggle */}
          <div className="mt-1.5 flex min-w-0 items-center justify-between gap-2 border-t border-line/50 pt-1.5">
            <Link
              href="/settings/"
              onClick={onNavigate}
              title={`${t("sidebar.settings")} (⌘+, / Ctrl+,)`}
              className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 py-1.5 text-[13px] font-medium text-muted transition-colors duration-(--dur-fast) hover:bg-hover/60 hover:text-ink"
            >
              <Settings size={15} aria-hidden="true" className="shrink-0 text-muted" />
              <span className="truncate">{t("sidebar.settings")}</span>
              {updateAvailable && (
                <span
                  className="ml-auto shrink-0 inline-flex items-center rounded-full bg-accent/15 px-1.5 py-0.5 text-[10px] font-semibold text-accent"
                  title={`Suparagent ${latestVersion ?? ""} is available`}
                >
                  Update
                </span>
              )}
            </Link>
            <ThemeToggle iconOnly className="shrink-0" />
          </div>
        </div>
      )}

      {archivedDialogOpen && (
        <ArchivedAgentsDialog
          open={archivedDialogOpen}
          onOpenChange={setArchivedDialogOpen}
          onChanged={() => onRefreshData?.()}
        />
      )}

      {sectionDialog && (
        <SectionNameDialog
          key={`${sectionDialog.kind}-${sectionDialog.oldName ?? sectionDialog.targetAgent?.id ?? "new"}`}
          open
          onOpenChange={(open) => {
            if (!open) setSectionDialog(null);
          }}
          title={sectionDialog.kind === "rename" ? "Rename section" : "New section"}
          initialValue={sectionDialog.oldName ?? ""}
          confirmLabel={sectionDialog.kind === "rename" ? "Rename" : "Create"}
          onSubmit={async (name) => {
            if (sectionDialog.kind === "rename" && sectionDialog.oldName) {
              await onRenameSection?.(sectionDialog.oldName, name);
            } else {
              const nextOrder = orderedSectionNames.includes(name)
                ? orderedSectionNames
                : [...orderedSectionNames, name];
              saveSectionOrder(nextOrder);
              await onSaveSectionOrder?.(nextOrder);
              if (sectionDialog.targetAgent && onUpdateAgent) {
                await onUpdateAgent(sectionDialog.targetAgent.id, { section: name, pinned: false });
              }
            }
          }}
        />
      )}
    </nav>
  );
}

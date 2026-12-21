"use client";

import {
  Archive,
  BellDot,
  Check,
  CheckCheck,
  ChevronRight,
  Copy,
  Crown,
  FolderMinus,
  FolderPlus,
  ListChecks,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plug,
  Plus,
  Settings,
  SquarePen,
  Star,
  Trash2,
} from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import type { Agent, AgentFolder, Thread } from "@/lib/api";
import { clickThreadSelection, closedThreadIds, selectAllThreadIds } from "@/lib/bulk-select";
import { cn } from "@/lib/cn";
import { agentAppsSummary } from "@/lib/template-app";
import { chatRouteHref, type Panel } from "@/lib/panel";
import { relativeTime } from "@/lib/relative-time";
import { useT } from "@/lib/use-i18n";
import { UNGROUPED_THREADS_LIMIT, partitionAgentThreads, type RowStatus } from "@/lib/sidebar";
import type { SidebarDensity, SidebarViewMode } from "@/lib/sidebar-preferences";
import { Avatar } from "@/components/ui/Avatar";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Menu, MenuItem, MenuSeparator, MenuSub } from "@/components/ui/Menu";
import { FolderDialog, FolderSection, THREAD_DRAG_TYPE } from "./AgentFolders";
import { BulkSelectActionBar, BulkSelectFilters } from "./BulkSelectBar";
import { StatusDot } from "./StatusDot";
import { ThreadRow, type RowActions } from "./ThreadRow";

export const AGENT_DRAG_TYPE = "application/x-suparagent-agent";

const ROW =
  "flex w-full cursor-pointer items-center gap-2 rounded-lg py-1.5 pl-2 pr-2 text-left text-[13px] leading-[18px] transition-colors duration-(--dur-fast) touch:py-2";

export type AgentActions = {
  onPin?: (agent: Agent, pinned: boolean) => void;
  onMoveSection?: (agent: Agent, section: string | null) => void;
  onCreateSectionForAgent?: (agent: Agent) => void;
  onRename?: (agent: Agent, name: string) => Promise<void>;
  onDuplicate?: (agent: Agent) => void;
  onArchive?: (agent: Agent) => void;
  onEdit?: (agent: Agent) => void;
  onOpenApps?: (agent: Agent) => void;
  onChangeLead?: (agent: Agent, remove: boolean) => void;
  onDelete?: (agent: Agent) => void;
  onNewThread?: (agent: Agent, folderId?: string | null) => void;
  onSaveFolders?: (agent: Agent, folders: AgentFolder[]) => Promise<void>;
  onBulkDeleteThreads?: (threadIds: number[], scope: "all" | "closed") => Promise<void>;
  onMarkAllRead?: (threads: Thread[]) => void;
  onMarkUnread?: (threads: Thread[]) => void;
};

function engineInitial(provider: string | null | undefined): string {
  const clean = (provider ?? "").trim().toLowerCase();
  if (!clean) return "A";
  if (clean === "codex" || clean === "openai") return "O";
  return clean.charAt(0).toUpperCase();
}

export function AgentRow({
  agent,
  href,
  targetThreadId = null,
  activePanel = null,
  threads,
  selected,
  selectedThreadId,
  liveThreadId,
  status,
  unreadIds,
  workingThreadId,
  waitingThreadId,
  isLead,
  sections,
  expanded,
  onToggleExpand,
  density,
  viewMode,
  query,
  showArchived,
  threadActions,
  agentActions,
  onOpenChat,
  onOpenThread,
  onNavigate,
}: {
  agent: Agent;
  href: string | null;
  targetThreadId?: number | null;
  activePanel?: Panel | null;
  threads: Thread[];
  selected: boolean;
  selectedThreadId: number | null;
  liveThreadId: number | null;
  status: RowStatus;
  unreadIds: ReadonlySet<number>;
  workingThreadId: number | null;
  waitingThreadId: number | null;
  isLead: boolean;
  sections: readonly string[];
  expanded: boolean;
  onToggleExpand: () => void;
  density: SidebarDensity;
  viewMode: SidebarViewMode;
  query: string;
  showArchived: boolean;
  threadActions: RowActions;
  agentActions: AgentActions;
  onOpenChat: () => void;
  onOpenThread?: (threadId: number) => void;
  onNavigate?: () => void;
}) {
  const t = useT();
  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [draftName, setDraftName] = useState("");
  const [folderDialog, setFolderDialog] = useState<{ open: boolean; editing: AgentFolder | null }>({ open: false, editing: null });
  const [collapsedFolders, setCollapsedFolders] = useState<Record<string, boolean>>({});
  const [helpersOpen, setHelpersOpen] = useState(false);
  const [showAllThreads, setShowAllThreads] = useState(false);
  const [ungroupedExpanded, setUngroupedExpanded] = useState(false);
  const [bulkMode, setBulkMode] = useState(false);
  const [bulkSelected, setBulkSelected] = useState<Set<number>>(new Set());
  const [bulkAnchor, setBulkAnchor] = useState<number | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [confirmClear, setConfirmClear] = useState<{ scope: "all" | "closed"; count: number } | null>(null);
  const [dropThreadOnRoot, setDropThreadOnRoot] = useState(false);

  const folders = agent.folders ?? [];
  const hasUnread = threads.some((item) => unreadIds.has(item.id));
  const appsSummary = agentAppsSummary(agent);
  const needle = query.trim();

  // Icon rail representation: compact centered avatar with status dot & tooltip.
  if (density === "icons") {
    const railCls = cn(
      "relative mx-auto flex size-11 cursor-pointer items-center justify-center rounded-xl transition-colors duration-(--dur-fast)",
      selected ? "bg-raised ring-1 ring-inset ring-ink/[0.1]" : "hover:bg-hover/70",
    );
    const tileBody = (
      <>
        <Avatar agentId={agent.id} name={agent.name} size="md" />
        {isLead && (
          <span
            aria-hidden="true"
            className="absolute left-0.5 top-0.5 flex size-4 items-center justify-center rounded-full bg-surface text-accent"
          >
            <Crown size={10} />
          </span>
        )}
        {status && (
          <span
            className={cn(
              "absolute bottom-1 right-1 size-2.5 rounded-full ring-2 ring-surface",
              status === "waiting"
                ? "bg-warning"
                : status === "working"
                  ? "bg-success"
                  : status === "reset"
                    ? "bg-danger"
                    : "bg-accent",
            )}
          />
        )}
      </>
    );
    return (
      <li title={`${agent.name}${agent.title ? ` · ${agent.title}` : ""}`} className="list-none">
        {href !== null ? (
          <Link
            href={href}
            onClick={(event) => {
              if (onOpenThread && targetThreadId !== null && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
                event.preventDefault();
                onOpenThread(targetThreadId);
              }
              onNavigate?.();
            }}
            aria-current={selected ? "page" : undefined}
            className={railCls}
          >
            {tileBody}
          </Link>
        ) : (
          <button type="button" onClick={onOpenChat} aria-current={selected ? "page" : undefined} className={railCls}>
            {tileBody}
          </button>
        )}
      </li>
    );
  }

  const partition = partitionAgentThreads(threads, folders, {
    selectedId: selectedThreadId,
    mainThreadId: agent.main_thread_id,
    unreadIds,
    liveWorkingId: workingThreadId,
    liveWaitingId: waitingThreadId,
    showAll: showAllThreads || showArchived || bulkMode,
    query,
  });

  const canShowTree = viewMode === "expanded" && (threads.length > 0 || folders.length > 0 || Boolean(needle));
  const isTreeOpen = (expanded || Boolean(needle) || bulkMode) && canShowTree;
  const compactFoldOpen = viewMode === "compact" && expanded && threads.length > 0;

  const selectableRows = threads.map((item) => ({
    ...item,
    running: item.id === workingThreadId,
  }));

  const saveRename = async () => {
    const clean = draftName.trim();
    setRenaming(false);
    if (clean && clean !== agent.name && agentActions.onRename) {
      await agentActions.onRename(agent, clean);
    }
  };

  const renderNestedThread = (thread: Thread) => {
    const isLive = thread.id === liveThreadId;
    return (
      <ThreadRow
        key={thread.id}
        thread={thread}
        selected={thread.id === selectedThreadId}
        agentName={agent.name}
        status={isLive ? { working: workingThreadId === thread.id, waiting: waitingThreadId === thread.id } : {}}
        unread={unreadIds.has(thread.id)}
        nested
        isMain={agent.main_thread_id === thread.id}
        folders={folders}
        selectMode={bulkMode}
        checked={bulkSelected.has(thread.id)}
        onToggleSelect={(tid, shiftKey) => {
          setBulkSelected((prev) => clickThreadSelection(prev, selectableRows, bulkAnchor, tid, shiftKey));
          setBulkAnchor(tid);
        }}
        actions={threadActions}
        activePanel={activePanel}
        onOpenThread={onOpenThread}
        onNavigate={onNavigate}
      />
    );
  };

  const moveFolder = async (folderId: string, dir: -1 | 1) => {
    const idx = folders.findIndex((f) => f.id === folderId);
    const nextIdx = idx + dir;
    if (idx < 0 || nextIdx < 0 || nextIdx >= folders.length || !agentActions.onSaveFolders) return;
    const copy = [...folders];
    const [picked] = copy.splice(idx, 1);
    copy.splice(nextIdx, 0, picked!);
    await agentActions.onSaveFolders(agent, copy);
  };

  const openClearConfirm = (scope: "all" | "closed") => {
    const rows = selectableRows;
    const count = scope === "closed" ? closedThreadIds(rows).length : selectAllThreadIds(rows).size;
    if (count > 0) setConfirmClear({ scope, count });
  };

  const runClear = async () => {
    if (!confirmClear || !agentActions.onBulkDeleteThreads) return;
    const ids = confirmClear.scope === "closed" ? closedThreadIds(selectableRows) : [...selectAllThreadIds(selectableRows)];
    setBulkBusy(true);
    try {
      await agentActions.onBulkDeleteThreads(ids, confirmClear.scope);
    } finally {
      setBulkBusy(false);
      setConfirmClear(null);
    }
  };

  const ungroupedDisclosure =
    partition.ungroupedThreads.length > UNGROUPED_THREADS_LIMIT && !ungroupedExpanded && !needle && !bulkMode;
  const visibleUngrouped = ungroupedDisclosure
    ? partition.ungroupedThreads.slice(0, UNGROUPED_THREADS_LIMIT)
    : partition.ungroupedThreads;

  const currentSection = agent.section?.trim() ?? "";
  const latestThread =
    threads.reduce<Thread | null>((best, item) => {
      if (item.archived_at) return best;
      if (!best || item.updated_at > best.updated_at) return item;
      return best;
    }, null) ?? threads[0] ?? null;
  const relWhen = latestThread ? relativeTime(latestThread.updated_at) : null;
  const latestWhen = relWhen
    ? "date" in relWhen
      ? relWhen.date
      : t(relWhen.key, "n" in relWhen ? { n: relWhen.n } : undefined)
    : "";
  const previewText = latestThread?.title || agent.title || null;

  const rowBody = (
    <>
      <span className="relative shrink-0">
        <Avatar agentId={agent.id} name={agent.name} size="md" />
        <span
          aria-hidden="true"
          title={`Engine: ${agent.provider}`}
          className="absolute -bottom-0.5 -left-0.5 flex size-3.5 items-center justify-center rounded-full bg-surface text-[9px] font-bold uppercase text-muted ring-1 ring-line"
        >
          {engineInitial(agent.provider)}
        </span>
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1 font-medium">
          <span className="min-w-[4ch] truncate" title={agent.name}>
            {agent.name}
          </span>
          {isLead && <Crown size={11} className="shrink-0 text-muted" aria-label="Lead" />}
          {agent.pinned && <Pin size={10} className="shrink-0 text-muted" aria-label="Pinned" />}
        </span>
        {previewText || latestWhen ? (
          <span className="flex min-w-0 items-center gap-1 text-[11px] text-muted">
            <span className="min-w-0 flex-1 truncate">{previewText}</span>
            {latestWhen && (
              <span className="shrink-0 text-[10px] group-hover:hidden group-focus-within:hidden">{latestWhen}</span>
            )}
          </span>
        ) : null}
      </span>
      <StatusDot status={status} unread={hasUnread} />
    </>
  );

  const rowCls = cn(
    ROW,
    "min-w-0 flex-1",
    viewMode === "expanded" && "pl-6",
    selected && selectedThreadId === null ? "bg-raised ring-1 ring-inset ring-ink/[0.06]" : "hover:bg-hover/60",
    "pr-16 group-hover:pr-[5.25rem] group-focus-within:pr-[5.25rem]",
    dropThreadOnRoot && "ring-1 ring-accent bg-accent/10",
  );

  return (
    <li className="list-none space-y-0.5">
      <div
        className="group relative flex min-w-0 items-center"
        draggable={!renaming}
        onDragStart={(event) => {
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData(AGENT_DRAG_TYPE, String(agent.id));
        }}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes(THREAD_DRAG_TYPE)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          setDropThreadOnRoot(true);
        }}
        onDragLeave={() => setDropThreadOnRoot(false)}
        onDrop={(event) => {
          setDropThreadOnRoot(false);
          const raw = event.dataTransfer.getData(THREAD_DRAG_TYPE);
          const tid = Number(raw);
          if (Number.isInteger(tid) && tid > 0 && threadActions.onMoveToFolder) {
            event.preventDefault();
            event.stopPropagation();
            threadActions.onMoveToFolder(tid, null);
          }
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          setMenuOpen(true);
        }}
      >
        {viewMode === "expanded" && (canShowTree ? (
          <button
            type="button"
            aria-label={isTreeOpen ? `Collapse ${agent.name} threads` : `Expand ${agent.name} threads`}
            aria-expanded={isTreeOpen}
            onClick={(event) => {
              event.stopPropagation();
              onToggleExpand();
            }}
            className="absolute left-0.5 top-1/2 z-10 flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded text-muted hover:bg-hover hover:text-ink"
          >
            <ChevronRight size={12} className={cn("transition-transform", isTreeOpen && "rotate-90")} />
          </button>
        ) : null)}

        {renaming ? (
          <div className="flex flex-1 items-center gap-1 px-1 py-0.5">
            <input
              autoFocus
              value={draftName}
              maxLength={80}
              aria-label={`Rename ${agent.name}`}
              onChange={(e) => setDraftName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) void saveRename();
                if (e.key === "Escape") setRenaming(false);
              }}
              onBlur={() => void saveRename()}
              className="w-full rounded-field border border-accent bg-raised px-2 py-1 text-[13px] text-ink focus:outline-none"
            />
          </div>
        ) : href !== null ? (
          <Link
            href={href}
            onClick={(event) => {
              if (onOpenThread && targetThreadId !== null && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
                event.preventDefault();
                onOpenThread(targetThreadId);
              }
              onNavigate?.();
            }}
            aria-current={selected ? "page" : undefined}
            className={rowCls}
          >
            {rowBody}
          </Link>
        ) : (
          <button type="button" onClick={onOpenChat} aria-current={selected ? "page" : undefined} className={rowCls}>
            {rowBody}
          </button>
        )}

        {!renaming && (
          <div className="absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-0.5">
            {viewMode === "compact" && threads.length > 0 && (
              <button
                type="button"
                aria-expanded={compactFoldOpen}
                aria-label={`Toggle threads for ${agent.name}`}
                onClick={(event) => {
                  event.stopPropagation();
                  onToggleExpand();
                }}
                className={cn(
                  "inline-flex size-6 cursor-pointer items-center justify-center rounded text-muted hover:bg-hover hover:text-ink",
                  !compactFoldOpen && "opacity-0 focus-within:opacity-100 group-hover:opacity-100 touch:opacity-100",
                )}
              >
                <ChevronRight size={13} className={cn("transition-transform", compactFoldOpen && "rotate-90")} />
              </button>
            )}
            {agentActions.onNewThread && (
              <button
                type="button"
                title={`New chat with ${agent.name}`}
                aria-label={`New chat with ${agent.name}`}
                onClick={(event) => {
                  event.stopPropagation();
                  agentActions.onNewThread!(agent, null);
                  onNavigate?.();
                }}
                className="inline-flex size-6 cursor-pointer items-center justify-center rounded text-muted opacity-0 hover:bg-hover hover:text-ink focus-within:opacity-100 group-hover:opacity-100 touch:opacity-100"
              >
                <Plus size={14} aria-hidden="true" />
              </button>
            )}
            {viewMode === "expanded" && agentActions.onSaveFolders && (
              <button
                type="button"
                title={`New folder for ${agent.name}`}
                aria-label={`New folder for ${agent.name}`}
                onClick={(event) => {
                  event.stopPropagation();
                  if (!expanded) onToggleExpand();
                  setFolderDialog({ open: true, editing: null });
                }}
                className="inline-flex size-6 cursor-pointer items-center justify-center rounded text-muted opacity-0 hover:bg-hover hover:text-ink focus-within:opacity-100 group-hover:opacity-100 touch:opacity-100"
              >
                <FolderPlus size={13} aria-hidden="true" />
              </button>
            )}
            <Menu
              open={menuOpen}
              onOpenChange={setMenuOpen}
              trigger={
                <button
                  type="button"
                  aria-label={t("sidebar.agentActions", { name: agent.name })}
                  className={cn(
                    "inline-flex size-6 cursor-pointer items-center justify-center rounded text-muted hover:bg-hover hover:text-ink touch:size-8",
                    !selected && !menuOpen && "opacity-0 focus-within:opacity-100 group-hover:opacity-100 touch:opacity-100",
                  )}
                >
                  <MoreHorizontal size={14} aria-hidden="true" />
                </button>
              }
            >
              {agentActions.onNewThread && (
                <MenuItem
                  onSelect={() => {
                    agentActions.onNewThread!(agent, null);
                    onNavigate?.();
                  }}
                  icon={<SquarePen size={14} />}
                >
                  New conversation
                </MenuItem>
              )}
              {agentActions.onSaveFolders && (
                <MenuItem
                  onSelect={() => {
                    if (!expanded) onToggleExpand();
                    setFolderDialog({ open: true, editing: null });
                  }}
                  icon={<FolderPlus size={14} />}
                >
                  New folder
                </MenuItem>
              )}
              {agentActions.onPin && (
                <MenuItem
                  onSelect={() => agentActions.onPin!(agent, !agent.pinned)}
                  icon={agent.pinned ? <PinOff size={14} /> : <Pin size={14} />}
                >
                  {agent.pinned ? "Unpin agent" : "Pin agent"}
                </MenuItem>
              )}
              {agentActions.onMoveSection && (
                <MenuSub label="Move to section" icon={<FolderPlus size={14} />}>
                  {sections.map((sectionName) => (
                    <MenuItem
                      key={sectionName}
                      disabled={sectionName === currentSection}
                      onSelect={() => agentActions.onMoveSection!(agent, sectionName)}
                      icon={sectionName === currentSection ? <Check size={13} className="text-accent" /> : undefined}
                    >
                      {sectionName}
                    </MenuItem>
                  ))}
                  {sections.length > 0 && <MenuSeparator />}
                  {agentActions.onCreateSectionForAgent && (
                    <MenuItem onSelect={() => agentActions.onCreateSectionForAgent!(agent)} icon={<FolderPlus size={13} />}>
                      New section…
                    </MenuItem>
                  )}
                  {currentSection && (
                    <MenuItem onSelect={() => agentActions.onMoveSection!(agent, null)} icon={<FolderMinus size={13} />}>
                      Remove from section
                    </MenuItem>
                  )}
                </MenuSub>
              )}
              {threads.length > 0 && (hasUnread ? agentActions.onMarkAllRead : agentActions.onMarkUnread) && (
                <MenuItem
                  onSelect={() => (hasUnread ? agentActions.onMarkAllRead!(threads) : agentActions.onMarkUnread!(threads))}
                  icon={hasUnread ? <CheckCheck size={14} /> : <BellDot size={14} />}
                >
                  {hasUnread ? "Mark all read" : "Mark as unread"}
                </MenuItem>
              )}
              <MenuSeparator />
              {agentActions.onEdit && (
                <MenuItem onSelect={() => agentActions.onEdit!(agent)} icon={<Settings size={14} />}>
                  {t("sidebar.agentSettings")}
                </MenuItem>
              )}
              {agentActions.onOpenApps && appsSummary && (
                <MenuItem onSelect={() => agentActions.onOpenApps!(agent)} icon={<Plug size={14} />}>
                  <span className="min-w-0 truncate">{appsSummary.label}</span>
                  <span className={`ml-auto shrink-0 pl-3 text-xs ${appsSummary.connected ? "text-muted" : "text-warning"}`}>
                    {appsSummary.connected ? "Connected" : "Needs connecting"}
                  </span>
                </MenuItem>
              )}
              {agentActions.onRename && (
                <MenuItem
                  onSelect={() => {
                    setDraftName(agent.name);
                    setRenaming(true);
                  }}
                  icon={<Pencil size={14} />}
                >
                  Rename
                </MenuItem>
              )}
              {agentActions.onDuplicate && (
                <MenuItem onSelect={() => agentActions.onDuplicate!(agent)} icon={<Copy size={14} />}>
                  Duplicate agent
                </MenuItem>
              )}
              {agentActions.onChangeLead && (
                <MenuItem onSelect={() => agentActions.onChangeLead!(agent, isLead)} icon={<Crown size={14} />}>
                  {isLead ? t("sidebar.removeLead") : t("sidebar.makeLead")}
                </MenuItem>
              )}
              {threads.length > 1 && viewMode === "expanded" && (
                <MenuItem
                  onSelect={() => {
                    if (!expanded) onToggleExpand();
                    setBulkMode(true);
                    setBulkSelected(new Set());
                  }}
                  icon={<ListChecks size={14} />}
                >
                  Select conversations
                </MenuItem>
              )}
              {agentActions.onBulkDeleteThreads && threads.length > 0 && (
                <>
                  <MenuSeparator />
                  {closedThreadIds(selectableRows).length > 0 && (
                    <MenuItem onSelect={() => openClearConfirm("closed")} danger icon={<Trash2 size={14} />}>
                      Delete closed chats
                    </MenuItem>
                  )}
                  <MenuItem onSelect={() => openClearConfirm("all")} danger icon={<Trash2 size={14} />}>
                    Delete all chats
                  </MenuItem>
                </>
              )}
              {(agentActions.onArchive || agentActions.onDelete) && <MenuSeparator />}
              {agentActions.onArchive && (
                <MenuItem onSelect={() => agentActions.onArchive!(agent)} icon={<Archive size={14} />}>
                  Archive agent
                </MenuItem>
              )}
              {agentActions.onDelete && (
                <MenuItem onSelect={() => agentActions.onDelete!(agent)} danger icon={<Trash2 size={14} />}>
                  {t("sidebar.deleteAgent")}
                </MenuItem>
              )}
            </Menu>
          </div>
        )}
      </div>

      {/* Compact mode: flat thread pills under the agent row when unfolded */}
      {compactFoldOpen && (
        <ul className="space-y-0.5 pl-6 pr-1">
          {partition.visibleOwnThreads.slice(0, showAllThreads ? undefined : 6).map((item) => {
            const active = item.id === selectedThreadId;
            return (
              <li key={item.id}>
                <Link
                  href={chatRouteHref(`thread=${item.id}`, activePanel)}
                  onClick={(event) => {
                    if (onOpenThread && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
                      event.preventDefault();
                      onOpenThread(item.id);
                    }
                    onNavigate?.();
                  }}
                  className={cn(
                    "flex h-7 items-center gap-1.5 rounded-md px-2 text-xs transition-colors",
                    active ? "bg-raised font-medium text-ink" : "text-muted hover:bg-hover/60 hover:text-ink",
                  )}
                >
                  <span className="min-w-0 flex-1 truncate">{item.title || t("sidebar.untitled")}</span>
                  {agent.main_thread_id === item.id && <Star size={10} className="shrink-0 fill-current text-accent" />}
                  {item.pinned && <Pin size={10} className="shrink-0 text-muted" />}
                  {unreadIds.has(item.id) && <span className="size-1.5 shrink-0 rounded-full bg-accent" />}
                </Link>
              </li>
            );
          })}
        </ul>
      )}

      {/* Expanded mode: full hierarchical threads & folders tree */}
      {isTreeOpen && (
        <div className="space-y-0.5 pb-1">
          {bulkMode && (
            <>
              <BulkSelectFilters
                rows={selectableRows}
                selected={bulkSelected}
                onChange={setBulkSelected}
                onDone={() => {
                  setBulkMode(false);
                  setBulkSelected(new Set());
                }}
              />
              <BulkSelectActionBar
                rows={selectableRows}
                selected={bulkSelected}
                busy={bulkBusy}
                onDeleteSelected={(ids) => {
                  if (!agentActions.onBulkDeleteThreads || ids.length === 0) return;
                  setBulkBusy(true);
                  void agentActions.onBulkDeleteThreads(ids, "all").finally(() => {
                    setBulkBusy(false);
                    setBulkMode(false);
                    setBulkSelected(new Set());
                  });
                }}
              />
            </>
          )}

          {partition.mainThread && <ul className="space-y-0.5">{renderNestedThread(partition.mainThread)}</ul>}

          {folders.map((folder, index) => {
            const items = partition.folderThreads.get(folder.id) ?? [];
            const allInFolder = threads.filter((tItem) => tItem.folder_id === folder.id && tItem.id !== agent.main_thread_id);
            if (needle && items.length === 0 && !folder.name.toLowerCase().includes(needle.toLowerCase())) {
              return null;
            }
            const folderOpen =
              Boolean(needle) ||
              bulkMode ||
              (selectedThreadId !== null && allInFolder.some((tItem) => tItem.id === selectedThreadId)) ||
              !collapsedFolders[folder.id];
            return (
              <FolderSection
                key={folder.id}
                folder={folder}
                totalCount={allInFolder.filter((tItem) => tItem.archived_at === null || showArchived).length}
                open={folderOpen}
                onToggle={() => setCollapsedFolders((prev) => ({ ...prev, [folder.id]: !prev[folder.id] }))}
                hasWaiting={allInFolder.some((tItem) => tItem.id === waitingThreadId)}
                hasWorking={allInFolder.some((tItem) => tItem.id === workingThreadId)}
                hasUnread={allInFolder.some((tItem) => unreadIds.has(tItem.id))}
                canMoveUp={index > 0}
                canMoveDown={index < folders.length - 1}
                onMove={(dir) => void moveFolder(folder.id, dir)}
                onEdit={() => setFolderDialog({ open: true, editing: folder })}
                onNewChat={() => {
                  agentActions.onNewThread?.(agent, folder.id);
                  onNavigate?.();
                }}
                onMarkRead={
                  agentActions.onMarkAllRead
                    ? () => agentActions.onMarkAllRead!(allInFolder)
                    : undefined
                }
                onDropThread={(tid) => threadActions.onMoveToFolder?.(tid, folder.id)}
              >
                {items.length === 0 ? (
                  <p className="px-4 py-1 text-[11px] text-faint">Empty folder</p>
                ) : (
                  <ul className="space-y-0.5">{items.map(renderNestedThread)}</ul>
                )}
              </FolderSection>
            );
          })}

          {visibleUngrouped.length > 0 && (
            <ul className="space-y-0.5">{visibleUngrouped.map(renderNestedThread)}</ul>
          )}

          {ungroupedDisclosure && (
            <button
              type="button"
              onClick={() => setUngroupedExpanded(true)}
              className="w-full cursor-pointer rounded-md py-1 pl-6 pr-2 text-left text-[11px] font-medium text-muted hover:text-ink"
            >
              Show {partition.ungroupedThreads.length - UNGROUPED_THREADS_LIMIT} more…
            </button>
          )}

          {partition.helperThreads.length > 0 && (
            <div className="pt-0.5">
              <button
                type="button"
                aria-expanded={helpersOpen}
                onClick={() => setHelpersOpen((o) => !o)}
                className="flex w-full cursor-pointer items-center gap-1.5 rounded-md py-1 pl-4 pr-2 text-left text-[11px] text-muted hover:text-ink"
              >
                <ChevronRight size={11} className={cn("transition-transform", helpersOpen && "rotate-90")} />
                <span>Automated & team runs</span>
                <span className="tabular-nums text-faint">{partition.helperThreads.length}</span>
              </button>
              {helpersOpen && <ul className="space-y-0.5">{partition.helperThreads.map(renderNestedThread)}</ul>}
            </div>
          )}

          {(partition.hasMore || showAllThreads) && !needle && !bulkMode && (
            <button
              type="button"
              onClick={() => setShowAllThreads((prev) => !prev)}
              className="w-full cursor-pointer rounded-md py-1 pl-6 pr-2 text-left text-[11px] font-medium text-muted hover:text-ink"
            >
              {showAllThreads ? t("sidebar.showFewer") : t("sidebar.showAll")}
            </button>
          )}
        </div>
      )}

      {folderDialog.open && agentActions.onSaveFolders && (
        <FolderDialog
          key={folderDialog.editing?.id ?? "new"}
          open={folderDialog.open}
          onOpenChange={(open) => setFolderDialog({ open, editing: open ? folderDialog.editing : null })}
          folder={folderDialog.editing}
          onSave={async ({ name, emoji }) => {
            if (folderDialog.editing) {
              const next = folders.map((item) =>
                item.id === folderDialog.editing!.id ? { ...item, name, emoji } : item,
              );
              await agentActions.onSaveFolders!(agent, next);
            } else {
              const id = `f-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
              await agentActions.onSaveFolders!(agent, [...folders, { id, name, emoji }]);
            }
          }}
          onDelete={
            folderDialog.editing
              ? async () => {
                  const next = folders.filter((item) => item.id !== folderDialog.editing!.id);
                  await agentActions.onSaveFolders!(agent, next);
                }
              : undefined
          }
        />
      )}

      <ConfirmDialog
        open={confirmClear !== null}
        onOpenChange={(open) => {
          if (!open && !bulkBusy) setConfirmClear(null);
        }}
        title={
          confirmClear?.scope === "closed"
            ? `Delete ${confirmClear.count} closed conversation${confirmClear.count === 1 ? "" : "s"}?`
            : `Delete ${confirmClear?.count ?? 0} conversation${confirmClear?.count === 1 ? "" : "s"}?`
        }
        description="This permanently removes their messages and history from the database. Currently running conversations are skipped."
        confirmLabel="Delete"
        cancelLabel={t("common.cancel")}
        danger
        loading={bulkBusy}
        onConfirm={() => void runClear()}
      />
    </li>
  );
}

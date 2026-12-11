"use client";

import {
  Archive,
  ArchiveRestore,
  BellOff,
  Check,
  CircleCheck,
  CircleDashed,
  Clock,
  FolderInput,
  Link2,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Star,
  Trash2,
} from "lucide-react";
import Link from "next/link";
import { useRef, useState } from "react";
import type { AgentFolder, Thread } from "@/lib/api";
import { cn } from "@/lib/cn";
import { chatRouteHref, type Panel } from "@/lib/panel";
import { useT } from "@/lib/use-i18n";
import { relativeTime } from "@/lib/relative-time";
import { isSnoozedThread, nextSixPmIso, rowStatus, tomorrowNineAmIso, type RowStatus } from "@/lib/sidebar";
import { Avatar } from "@/components/ui/Avatar";
import { Button } from "@/components/ui/Button";
import { Menu, MenuItem, MenuSeparator, MenuSub } from "@/components/ui/Menu";
import { StatusDot } from "./StatusDot";
import { THREAD_DRAG_TYPE } from "./AgentFolders";

function whenLabel(iso: string, translate: (key: string, params?: Record<string, string | number>) => string): string {
  const rel = relativeTime(iso);
  if (rel === null) return "";
  return "date" in rel ? rel.date : translate(rel.key, "n" in rel ? { n: rel.n } : undefined);
}

export type RowActions = {
  onRename: (id: number, title: string) => void;
  onArchive: (id: number, archived: boolean) => void;
  onDelete: (id: number) => void;
  onPin?: (id: number, pinned: boolean) => void;
  onMoveToFolder?: (id: number, folderId: string | null) => void;
  onSetMain?: (agentId: number, threadId: number | null) => void;
  onClose?: (id: number, closed: boolean) => void;
  onSnooze?: (id: number, untilIso: string | null) => void;
  onCopyLink?: (id: number) => void;
};

export function ThreadRow({
  thread,
  selected,
  agentName,
  status,
  unread = false,
  nested = false,
  isMain = false,
  folders = [],
  selectMode = false,
  checked = false,
  onToggleSelect,
  actions,
  activePanel = null,
  onOpenThread,
  onNavigate,
}: {
  thread: Thread;
  selected: boolean;
  agentName?: string;
  status: { working?: boolean; waiting?: boolean };
  unread?: boolean;
  nested?: boolean;
  isMain?: boolean;
  folders?: readonly AgentFolder[];
  selectMode?: boolean;
  checked?: boolean;
  onToggleSelect?: (threadId: number, shiftKey: boolean) => void;
  actions: RowActions;
  activePanel?: Panel | null;
  onOpenThread?: (threadId: number) => void;
  onNavigate?: () => void;
}) {
  const t = useT();
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const keepFocus = useRef(false);
  const archived = thread.archived_at !== null;
  const closed = Boolean(thread.closed_at);
  const snoozed = isSnoozedThread(thread);
  const running = Boolean(status.working || thread.is_working);
  const waiting = Boolean(status.waiting || thread.is_waiting);
  const shown: RowStatus = rowStatus({
    working: running,
    waiting,
    unread: unread || Boolean(thread.has_unread),
    brokenSession: thread.session_state === "broken",
  });

  const startRename = () => {
    setDraft(thread.title ?? "");
    keepFocus.current = true;
    setRenaming(true);
  };

  const saveRename = () => {
    const title = draft.trim();
    setRenaming(false);
    if (title && title !== thread.title) actions.onRename(thread.id, title);
  };

  if (confirming) {
    return (
      <li className="space-y-2 rounded-field border border-danger/50 bg-raised p-2.5 text-sm">
        <p className="text-xs font-medium">{t("sidebar.deleteTitle")}</p>
        <p className="text-[11px] text-muted">{t("sidebar.deleteBody")}</p>
        <div className="flex gap-2">
          <Button size="sm" variant="danger" onClick={() => { setConfirming(false); actions.onDelete(thread.id); }}>
            {t("common.delete")}
          </Button>
          <Button size="sm" onClick={() => setConfirming(false)}>{t("common.cancel")}</Button>
        </div>
      </li>
    );
  }

  if (renaming) {
    return (
      <li className="px-1">
        <input
          autoFocus
          value={draft}
          maxLength={200}
          aria-label={t("sidebar.renameLabel")}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) saveRename();
            if (e.key === "Escape") setRenaming(false);
          }}
          onBlur={() => setRenaming(false)}
          className="w-full rounded-field border border-accent bg-raised px-2 py-1 text-[13px] focus:outline-none"
        />
        <p className="px-1 pt-0.5 text-[11px] text-muted">{t("sidebar.renameHint")}</p>
      </li>
    );
  }

  const rowContent = (
    <>
      {selectMode && (
        <input
          type="checkbox"
          checked={checked}
          disabled={running}
          onChange={() => {}}
          onClick={(e) => {
            e.stopPropagation();
            onToggleSelect?.(thread.id, e.shiftKey);
          }}
          aria-label={`Select ${thread.title || t("sidebar.untitled")}`}
          className="size-3.5 shrink-0 cursor-pointer accent-accent disabled:opacity-40"
        />
      )}
      {!nested && <Avatar agentId={thread.agent_id ?? null} name={agentName} size="md" />}
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className={cn("min-w-0 flex-1 truncate", unread ? "font-semibold text-ink" : "font-medium")}>
            {thread.title || t("sidebar.untitled")}
          </span>
          {isMain && (
            <span title="Main thread" className="inline-flex shrink-0 items-center gap-0.5 text-[10px] font-medium text-accent">
              <Star size={11} className="fill-current" aria-hidden="true" />
            </span>
          )}
          {thread.pinned && <Pin size={10} className="shrink-0 text-muted" aria-label="Pinned thread" />}
          {snoozed && <Clock size={10} className="shrink-0 text-muted" aria-label="Snoozed" />}
          {closed && <CircleCheck size={11} className="shrink-0 text-success" aria-label="Closed" />}
          <StatusDot status={shown === "reset" ? null : shown} unread={unread} />
        </span>
        <span className="flex items-center gap-1 text-[11px] leading-4 text-muted">
          <span className="shrink-0">{whenLabel(thread.updated_at, t)}</span>
          {!nested && agentName ? <span className="min-w-0 truncate">· {agentName}</span> : null}
          {archived ? <span>· {t("sidebar.archivedTag")}</span> : null}
          {shown === "reset" ? <span className="text-warning">· {t("status.reset")}</span> : null}
        </span>
      </span>
    </>
  );

  return (
    <li
      className="group relative"
      draggable={!selectMode && nested && thread.agent_id != null}
      onDragStart={(event) => {
        if (selectMode || !nested) return;
        event.stopPropagation();
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData(THREAD_DRAG_TYPE, String(thread.id));
      }}
      onContextMenu={(event) => {
        if (selectMode) return;
        event.preventDefault();
        setMenuOpen(true);
      }}
    >
      {selectMode ? (
        <button
          type="button"
          onClick={(e) => onToggleSelect?.(thread.id, e.shiftKey)}
          className={cn(
            "flex w-full cursor-pointer items-center gap-2 rounded-lg text-left text-[13px] leading-[18px] transition-colors duration-(--dur-fast)",
            nested ? "py-1.5 pl-6 pr-2" : "py-1.5 pl-2 pr-2",
            checked ? "bg-accent/15 ring-1 ring-inset ring-accent/40" : "hover:bg-hover/60",
            archived && "opacity-60",
          )}
        >
          {rowContent}
        </button>
      ) : (
        <Link
          href={chatRouteHref(`thread=${thread.id}`, activePanel)}
          onClick={(event) => {
            if (onOpenThread && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
              event.preventDefault();
              onOpenThread(thread.id);
            }
            onNavigate?.();
          }}
          aria-current={selected ? "page" : undefined}
          className={cn(
            "flex items-center gap-2 rounded-lg text-[13px] leading-[18px] transition-colors duration-(--dur-fast) touch:py-2",
            nested ? "py-1.5 pl-6 pr-8" : "py-1.5 pl-2 pr-8",
            selected ? "bg-raised ring-1 ring-inset ring-ink/[0.06]" : "hover:bg-hover/60",
            archived && "opacity-60",
            closed && !selected && "opacity-75",
          )}
        >
          {rowContent}
        </Link>
      )}

      {!selectMode && (
        <div
          className={cn(
            "absolute right-1 top-1/2 -translate-y-1/2",
            !selected && !menuOpen && "opacity-0 focus-within:opacity-100 group-hover:opacity-100 touch:opacity-100",
          )}
        >
          <Menu
            open={menuOpen}
            onOpenChange={setMenuOpen}
            trigger={
              <button
                type="button"
                aria-label={t("sidebar.rowActions")}
                className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted hover:bg-hover hover:text-ink touch:size-9"
              >
                <MoreHorizontal size={14} aria-hidden="true" />
              </button>
            }
            onCloseAutoFocus={(event) => {
              if (keepFocus.current) {
                event.preventDefault();
                keepFocus.current = false;
              }
            }}
          >
            <MenuItem onSelect={startRename} icon={<Pencil size={14} />}>{t("sidebar.rename")}</MenuItem>
            {actions.onPin && (
              <MenuItem
                onSelect={() => actions.onPin!(thread.id, !thread.pinned)}
                icon={thread.pinned ? <PinOff size={14} /> : <Pin size={14} />}
              >
                {thread.pinned ? "Unpin thread" : "Pin thread"}
              </MenuItem>
            )}
            {actions.onSetMain && thread.agent_id != null && !archived && (
              <MenuItem
                disabled={isMain}
                onSelect={() => actions.onSetMain!(thread.agent_id!, isMain ? null : thread.id)}
                icon={<Star size={14} className={isMain ? "fill-current text-accent" : undefined} />}
              >
                {isMain ? "Main conversation" : "Set as main conversation"}
              </MenuItem>
            )}
            {actions.onMoveToFolder && thread.agent_id != null && folders.length > 0 && (
              <MenuSub label="Move to folder" icon={<FolderInput size={14} />}>
                {folders.map((folder) => (
                  <MenuItem
                    key={folder.id}
                    disabled={thread.folder_id === folder.id}
                    onSelect={() => actions.onMoveToFolder!(thread.id, folder.id)}
                    icon={thread.folder_id === folder.id ? <Check size={13} className="text-accent" /> : <span className="text-xs">{folder.emoji || "📁"}</span>}
                  >
                    {folder.name}
                  </MenuItem>
                ))}
                {thread.folder_id && (
                  <>
                    <MenuSeparator />
                    <MenuItem onSelect={() => actions.onMoveToFolder!(thread.id, null)}>Remove from folder</MenuItem>
                  </>
                )}
              </MenuSub>
            )}
            {actions.onClose && (
              <MenuItem
                onSelect={() => actions.onClose!(thread.id, !closed)}
                icon={closed ? <CircleDashed size={14} /> : <CircleCheck size={14} />}
              >
                {closed ? "Reopen conversation" : "Close conversation"}
              </MenuItem>
            )}
            {actions.onSnooze && !archived && (
              <MenuSub label="Snooze" icon={<Clock size={14} />}>
                <MenuItem onSelect={() => actions.onSnooze!(thread.id, nextSixPmIso())}>Tonight (6:00 PM)</MenuItem>
                <MenuItem onSelect={() => actions.onSnooze!(thread.id, tomorrowNineAmIso())}>Tomorrow (9:00 AM)</MenuItem>
                <MenuItem onSelect={() => actions.onSnooze!(thread.id, new Date(Date.now() + 7 * 86_400_000).toISOString())}>Next week</MenuItem>
                {snoozed && (
                  <>
                    <MenuSeparator />
                    <MenuItem onSelect={() => actions.onSnooze!(thread.id, null)} icon={<BellOff size={13} />}>Stop snoozing</MenuItem>
                  </>
                )}
              </MenuSub>
            )}
            {actions.onCopyLink && (
              <MenuItem onSelect={() => actions.onCopyLink!(thread.id)} icon={<Link2 size={14} />}>Copy link</MenuItem>
            )}
            <MenuItem
              onSelect={() => actions.onArchive(thread.id, !archived)}
              icon={archived ? <ArchiveRestore size={14} /> : <Archive size={14} />}
            >
              {archived ? t("sidebar.unarchive") : t("sidebar.archive")}
            </MenuItem>
            <MenuSeparator />
            <MenuItem onSelect={() => setConfirming(true)} danger icon={<Trash2 size={14} />}>{t("sidebar.deleteAsk")}</MenuItem>
          </Menu>
        </div>
      )}
    </li>
  );
}

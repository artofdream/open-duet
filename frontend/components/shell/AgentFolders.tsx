"use client";

import { ArrowDown, ArrowUp, CheckCheck, ChevronRight, Folder, Loader2, MoreHorizontal, Pencil, Plus, Trash2 } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { AgentFolder } from "@/lib/api";
import { cn } from "@/lib/cn";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { Menu, MenuItem, MenuSeparator } from "@/components/ui/Menu";

const FOLDER_EMOJI = ["📁", "💼", "🏠", "📬", "💡", "🚀", "🎨", "🧪", "📚", "🌱", "⭐", "🛠️"];

export const THREAD_DRAG_TYPE = "application/x-suparagent-thread";

export function FolderIcon({ emoji, size = 13 }: { emoji?: string | null; size?: number }) {
  if (emoji) {
    return (
      <span aria-hidden="true" className="inline-flex shrink-0 items-center justify-center leading-none" style={{ width: size, fontSize: size }}>
        {emoji}
      </span>
    );
  }
  return <Folder aria-hidden="true" size={size} className="shrink-0 text-muted" />;
}

export function FolderDialog({
  open,
  onOpenChange,
  folder,
  onSave,
  onDelete,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  folder?: AgentFolder | null;
  onSave: (value: { name: string; emoji: string | null }) => Promise<void>;
  onDelete?: () => Promise<void>;
}) {
  const [name, setName] = useState(folder?.name ?? "");
  const [emoji, setEmoji] = useState<string>(folder?.emoji ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const clean = name.trim();
    if (!clean) {
      setError("Folder name is required.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onSave({ name: clean, emoji: emoji.trim() || null });
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save folder.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
      title={folder ? "Folder settings" : "New folder"}
      size="sm"
    >
      <form onSubmit={(e) => void submit(e)} className="space-y-4">
        <div>
          <label className="mb-1.5 block text-xs font-medium text-muted">Folder name</label>
          <input
            autoFocus
            value={name}
            maxLength={60}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Launch, Bugs, Research"
            className="w-full rounded-field border border-line bg-surface px-3 py-2 text-sm text-ink focus:border-accent focus:outline-none"
          />
        </div>
        <div>
          <label className="mb-1.5 block text-xs font-medium text-muted">Icon (optional)</label>
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              onClick={() => setEmoji("")}
              className={cn(
                "flex size-8 cursor-pointer items-center justify-center rounded-field border text-xs transition-colors",
                emoji === "" ? "border-accent bg-accent/15 text-ink" : "border-line bg-surface text-muted hover:bg-hover",
              )}
              title="Default folder icon"
            >
              <Folder size={14} />
            </button>
            {FOLDER_EMOJI.map((item) => (
              <button
                key={item}
                type="button"
                onClick={() => setEmoji(item)}
                className={cn(
                  "flex size-8 cursor-pointer items-center justify-center rounded-field border text-base transition-colors",
                  emoji === item ? "border-accent bg-accent/15" : "border-line bg-surface hover:bg-hover",
                )}
              >
                {item}
              </button>
            ))}
          </div>
        </div>
        {error && <p role="alert" className="text-xs text-danger">{error}</p>}
        <div className="flex items-center justify-between gap-2 pt-1">
          {folder && onDelete ? (
            <Button
              type="button"
              variant="danger"
              size="sm"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                void onDelete()
                  .then(() => onOpenChange(false))
                  .catch((err) => setError(err instanceof Error ? err.message : "Could not remove folder."))
                  .finally(() => setBusy(false));
              }}
              icon={<Trash2 size={13} />}
            >
              Remove folder
            </Button>
          ) : (
            <span />
          )}
          <div className="flex items-center gap-2">
            <Button type="button" disabled={busy} onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={busy}>
              {folder ? "Save" : "Create folder"}
            </Button>
          </div>
        </div>
      </form>
    </Dialog>
  );
}

export function FolderSection({
  folder,
  totalCount,
  open,
  onToggle,
  hasWaiting = false,
  hasWorking = false,
  hasUnread = false,
  canMoveUp,
  canMoveDown,
  onMove,
  onEdit,
  onNewChat,
  onMarkRead,
  onDropThread,
  children,
}: {
  folder: AgentFolder;
  totalCount: number;
  open: boolean;
  onToggle: () => void;
  hasWaiting?: boolean;
  hasWorking?: boolean;
  hasUnread?: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onMove: (dir: -1 | 1) => void;
  onEdit: () => void;
  onNewChat: () => void;
  onMarkRead?: () => void;
  onDropThread: (threadId: number) => void;
  children: ReactNode;
}) {
  const [dropActive, setDropActive] = useState(false);

  return (
    <div
      className="space-y-0.5"
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes(THREAD_DRAG_TYPE)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        setDropActive(true);
      }}
      onDragLeave={() => setDropActive(false)}
      onDrop={(event) => {
        setDropActive(false);
        const raw = event.dataTransfer.getData(THREAD_DRAG_TYPE);
        const tid = Number(raw);
        if (Number.isInteger(tid) && tid > 0) {
          event.preventDefault();
          event.stopPropagation();
          onDropThread(tid);
        }
      }}
    >
      <div
        className={cn(
          "group/folder flex h-7 items-center gap-1 rounded-lg pl-4 pr-1 text-xs transition-colors hover:bg-hover/50",
          dropActive && "bg-accent/15 ring-1 ring-accent",
        )}
      >
        <button
          type="button"
          aria-expanded={open}
          onClick={onToggle}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 py-0.5 text-left text-muted hover:text-ink"
        >
          <ChevronRight size={11} className={cn("shrink-0 transition-transform", open && "rotate-90")} />
          <FolderIcon emoji={folder.emoji} size={13} />
          <span className="truncate font-medium text-ink/90">{folder.name}</span>
          {totalCount > 0 && <span className="shrink-0 text-[11px] tabular-nums text-faint">{totalCount}</span>}
          {!open &&
            (hasWaiting ? (
              <span className="size-1.5 shrink-0 rounded-full bg-warning" title="Waiting for reply" />
            ) : hasWorking ? (
              <Loader2 size={10} className="shrink-0 animate-spin text-success" />
            ) : hasUnread ? (
              <span className="size-1.5 shrink-0 rounded-full bg-accent" title="Unread" />
            ) : null)}
        </button>
        <div className="flex shrink-0 items-center gap-0.5 opacity-0 focus-within:opacity-100 group-hover/folder:opacity-100 touch:opacity-100">
          <button
            type="button"
            title={`New chat in ${folder.name}`}
            aria-label={`New chat in ${folder.name}`}
            onClick={onNewChat}
            className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-muted hover:bg-hover hover:text-ink"
          >
            <Plus size={12} />
          </button>
          <Menu
            trigger={
              <button
                type="button"
                aria-label={`${folder.name} actions`}
                className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-muted hover:bg-hover hover:text-ink"
              >
                <MoreHorizontal size={12} />
              </button>
            }
          >
            <MenuItem onSelect={onEdit} icon={<Pencil size={13} />}>Folder settings</MenuItem>
            {onMarkRead && (
              <MenuItem onSelect={onMarkRead} icon={<CheckCheck size={13} />}>Mark folder read</MenuItem>
            )}
            <MenuSeparator />
            <MenuItem disabled={!canMoveUp} onSelect={() => onMove(-1)} icon={<ArrowUp size={13} />}>Move up</MenuItem>
            <MenuItem disabled={!canMoveDown} onSelect={() => onMove(1)} icon={<ArrowDown size={13} />}>Move down</MenuItem>
          </Menu>
        </div>
      </div>
      {open && <div className="space-y-0.5 pl-3">{children}</div>}
    </div>
  );
}

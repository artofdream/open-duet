"use client";

import { Trash2 } from "lucide-react";
import {
  archivedThreadIds,
  closedThreadIds,
  olderThanThreadIds,
  pinnedCountInSelection,
  selectAllThreadIds,
  type SelectableThread,
} from "@/lib/bulk-select";
import { Button } from "@/components/ui/Button";

const CHIP =
  "cursor-pointer rounded-full border border-line/80 px-2 py-0.5 text-[11px] text-muted transition-colors hover:bg-hover/70 hover:text-ink disabled:cursor-default disabled:opacity-40";

export function BulkSelectFilters({
  rows,
  selected,
  onChange,
  onDone,
}: {
  rows: readonly SelectableThread[];
  selected: ReadonlySet<number>;
  onChange: (next: Set<number>) => void;
  onDone: () => void;
}) {
  const addIds = (ids: number[]) => onChange(new Set([...selected, ...ids]));
  return (
    <div className="flex flex-wrap items-center gap-1 px-2 pb-1.5 pt-1" role="group" aria-label="Select conversations">
      <button type="button" className={CHIP} onClick={() => onChange(selectAllThreadIds(rows))}>
        All
      </button>
      <button type="button" className={CHIP} onClick={() => addIds(olderThanThreadIds(rows, 30))}>
        30d+
      </button>
      <button type="button" className={CHIP} onClick={() => addIds(archivedThreadIds(rows))}>
        Archived
      </button>
      <button type="button" className={CHIP} onClick={() => addIds(closedThreadIds(rows))}>
        Closed
      </button>
      <button type="button" className={CHIP} disabled={selected.size === 0} onClick={() => onChange(new Set())}>
        Clear
      </button>
      <button
        type="button"
        onClick={onDone}
        className="ml-auto cursor-pointer rounded px-1.5 py-0.5 text-[11px] font-medium text-accent hover:underline"
      >
        Done
      </button>
    </div>
  );
}

export function BulkSelectActionBar({
  rows,
  selected,
  busy = false,
  onDeleteSelected,
}: {
  rows: readonly SelectableThread[];
  selected: ReadonlySet<number>;
  busy?: boolean;
  onDeleteSelected: (ids: number[]) => void;
}) {
  if (selected.size === 0) return null;
  const pinnedCount = pinnedCountInSelection(rows, selected);
  return (
    <div className="mx-1.5 my-1 flex items-center justify-between gap-2 rounded-lg border border-danger/30 bg-danger/10 px-2.5 py-1.5 text-xs">
      <span className="truncate font-medium text-ink">
        {selected.size} selected{pinnedCount > 0 ? ` (${pinnedCount} pinned)` : ""}
      </span>
      <Button
        size="sm"
        variant="danger"
        disabled={busy}
        loading={busy}
        onClick={() => onDeleteSelected([...selected])}
        icon={<Trash2 size={12} />}
      >
        Delete
      </Button>
    </div>
  );
}

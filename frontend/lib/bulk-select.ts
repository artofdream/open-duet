// Pure multi-select helpers for managing threads in bulk.

export type SelectableThread = {
  id: number;
  pinned?: boolean;
  closed_at?: string | null;
  archived_at?: string | null;
  updated_at: string;
  running?: boolean;
};

export function isSelectableThread(thread: Pick<SelectableThread, "running">): boolean {
  return !thread.running;
}

export function selectAllThreadIds(rows: readonly SelectableThread[]): Set<number> {
  return new Set(rows.filter(isSelectableThread).map((row) => row.id));
}

export function clickThreadSelection(
  current: ReadonlySet<number>,
  rows: readonly SelectableThread[],
  anchorId: number | null,
  clickedId: number,
  shiftKey: boolean,
): Set<number> {
  const target = rows.find((row) => row.id === clickedId);
  if (!target || !isSelectableThread(target)) return new Set(current);

  if (shiftKey && anchorId !== null) {
    const start = rows.findIndex((row) => row.id === anchorId);
    const end = rows.findIndex((row) => row.id === clickedId);
    if (start >= 0 && end >= 0) {
      const [lo, hi] = start <= end ? [start, end] : [end, start];
      const next = new Set(current);
      for (let i = lo; i <= hi; i += 1) {
        const row = rows[i];
        if (row && isSelectableThread(row)) next.add(row.id);
      }
      return next;
    }
  }

  const next = new Set(current);
  if (next.has(clickedId)) next.delete(clickedId);
  else next.add(clickedId);
  return next;
}

export function olderThanThreadIds(rows: readonly SelectableThread[], days: number, now = Date.now()): number[] {
  const cutoff = now - days * 86_400_000;
  return rows
    .filter((row) => isSelectableThread(row) && Date.parse(row.updated_at) < cutoff)
    .map((row) => row.id);
}

export function archivedThreadIds(rows: readonly SelectableThread[]): number[] {
  return rows.filter((row) => isSelectableThread(row) && row.archived_at !== null).map((row) => row.id);
}

export function closedThreadIds(rows: readonly SelectableThread[]): number[] {
  return rows
    .filter((row) => isSelectableThread(row) && Boolean(row.closed_at) && !row.pinned)
    .map((row) => row.id);
}

export function pinnedCountInSelection(rows: readonly SelectableThread[], selected: ReadonlySet<number>): number {
  return rows.filter((row) => selected.has(row.id) && Boolean(row.pinned)).length;
}

"use client";

import { useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, Loader2 } from "lucide-react";
import { DATA_LIMITS, type DataColumn, type DataPage } from "@/lib/data-types";
import { api } from "@/lib/api";
import { copyToClipboard } from "@/lib/clipboard";
import { cellText, defaultColumnWidth, formatCount, isNumericType, tsv, type Cell } from "./data-format";
import { DataFilter, type DataFilterValue } from "./DataFilter";

export interface DataGridHandle {
  visibleRows(): { columns: string[]; rows: Cell[][] };
}

export interface DataGridProps {
  agentId: number;
  target: { cardId: string } | { table: string };
  columns: DataColumn[];
  rowCount: number;
  name: string;
  revision?: string;
  handle?: RefObject<DataGridHandle | null>;
  footerControls?: ReactNode;
}

export function DataResultFooter({
  columns,
  filter,
  onFilter,
  notice,
  controls,
}: {
  columns: DataColumn[];
  filter: DataFilterValue;
  onFilter: (value: DataFilterValue) => void;
  notice?: string | null;
  controls?: ReactNode;
}) {
  return (
    <footer className="flex shrink-0 flex-wrap items-center gap-2 border-t border-line/50 bg-raised px-3 py-1.5 text-xs">
      <DataFilter columns={columns} value={filter} onChange={onFilter} />
      {notice && (
        <span className="max-w-xs truncate text-[11px] text-accent" role="status">
          {notice}
        </span>
      )}
      <div className="ml-auto flex items-center gap-1.5">{controls}</div>
    </footer>
  );
}

const GRID_PAGE_SIZE = 200;

export function DataGrid({
  agentId,
  target,
  columns,
  rowCount,
  revision,
  handle,
  footerControls,
}: DataGridProps) {
  const [sort, setSort] = useState<{ column: string; direction: "asc" | "desc" } | undefined>(undefined);
  const [filter, setFilter] = useState<DataFilterValue>({ text: "" });
  const [offset, setOffset] = useState(0);
  const targetKey = "cardId" in target ? `card:${target.cardId}` : `table:${target.table}`;
  const filterKey = `${targetKey}|${sort?.column ?? ""}|${sort?.direction ?? ""}|${filter.column ?? ""}|${filter.text}`;
  const [prevFilterKey, setPrevFilterKey] = useState(filterKey);
  if (prevFilterKey !== filterKey) {
    setPrevFilterKey(filterKey);
    setOffset(0);
  }

  const effectiveOffset = prevFilterKey !== filterKey ? 0 : offset;
  const requestKey = `${agentId}|${filterKey}|${revision ?? ""}|${effectiveOffset}`;
  const [resultState, setResultState] = useState<{ key: string; page: DataPage | null; error: string | null }>({
    key: "",
    page: null,
    error: null,
  });
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  const reqSeq = useRef(0);

  useEffect(() => {
    const seq = ++reqSeq.current;
    const ctrl = new AbortController();
    const trimmed = filter.text.trim();
    void api
      .pageAgentData(
        agentId,
        {
          ...target,
          offset: effectiveOffset,
          limit: Math.min(DATA_LIMITS.pageSize, GRID_PAGE_SIZE),
          ...(sort ? { sort } : {}),
          ...(trimmed ? { filter: trimmed, ...(filter.column ? { filterColumn: filter.column } : {}) } : {}),
        },
        ctrl.signal,
      )
      .then((res) => {
        if (seq !== reqSeq.current) return;
        setResultState({ key: requestKey, page: res, error: null });
      })
      .catch((cause) => {
        if (seq !== reqSeq.current || ctrl.signal.aborted) return;
        setResultState((prev) => ({
          key: requestKey,
          page: prev.page,
          error: cause instanceof Error ? cause.message : String(cause),
        }));
      });
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestKey]);

  const loading = resultState.key !== requestKey;
  const error = resultState.key === requestKey ? resultState.error : null;
  const page = resultState.page;
  const activeColumns = useMemo(() => page?.columns ?? columns, [page?.columns, columns]);
  const rows = useMemo(() => page?.rows ?? [], [page?.rows]);
  const totalCount = page?.rowCount ?? rowCount;

  useImperativeHandle(
    handle,
    () => ({
      visibleRows: () => ({
        columns: activeColumns.map((c) => c.name),
        rows,
      }),
    }),
    [activeColumns, rows],
  );

  const toggleSort = (colName: string) => {
    setSort((prev) => {
      if (!prev || prev.column !== colName) return { column: colName, direction: "asc" };
      if (prev.direction === "asc") return { column: colName, direction: "desc" };
      return undefined;
    });
  };

  const handleCopyTsv = async () => {
    const ok = await copyToClipboard(
      tsv(
        activeColumns.map((c) => c.name),
        rows,
      ),
    );
    if (ok) {
      setCopyNotice(`Copied ${rows.length} rows`);
      setTimeout(() => setCopyNotice(null), 2000);
    }
  };

  const canPrev = effectiveOffset > 0;
  const canNext = effectiveOffset + rows.length < totalCount;
  const fromRow = totalCount === 0 ? 0 : effectiveOffset + 1;
  const toRow = effectiveOffset + rows.length;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-panel">
      {error && (
        <div className="border-b border-danger/30 bg-danger/10 px-3 py-1.5 text-xs text-danger" role="alert">
          {error}
        </div>
      )}

      <div className="relative min-h-0 flex-1 overflow-auto">
        {loading && rows.length === 0 && (
          <div className="flex h-full items-center justify-center gap-2 p-6 text-xs text-muted">
            <Loader2 size={14} className="animate-spin" aria-hidden="true" />
            Loading rows…
          </div>
        )}

        {!loading && rows.length === 0 && !error && (
          <div className="flex h-full items-center justify-center p-6 text-xs text-muted">
            {filter.text.trim() ? "No matching rows." : "0 rows returned."}
          </div>
        )}

        {rows.length > 0 && (
          <table className="w-max min-w-full border-collapse text-left text-xs">
            <thead className="sticky top-0 z-10 bg-raised shadow-[0_1px_0_0_var(--color-line)]">
              <tr>
                <th className="w-10 select-none border-r border-line/40 px-2 py-1.5 text-right text-[10px] font-normal text-faint">
                  #
                </th>
                {activeColumns.map((col) => {
                  const sortedDir = sort?.column === col.name ? sort.direction : null;
                  return (
                    <th
                      key={col.name}
                      style={{ minWidth: defaultColumnWidth(col), maxWidth: 320 }}
                      className="border-r border-line/40 px-2.5 py-1.5 font-medium text-ink"
                    >
                      <button
                        type="button"
                        onClick={() => toggleSort(col.name)}
                        className="flex w-full cursor-pointer items-center justify-between gap-1.5 text-left hover:text-accent"
                      >
                        <span className="flex items-center gap-1 truncate" title={`${col.name} (${col.type})`}>
                          <span className="truncate">{col.name}</span>
                          <span className="text-[10px] font-normal text-faint">{col.type}</span>
                        </span>
                        {sortedDir === "asc" && <ArrowUp size={12} className="shrink-0 text-accent" />}
                        {sortedDir === "desc" && <ArrowDown size={12} className="shrink-0 text-accent" />}
                      </button>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rIdx) => (
                <tr key={effectiveOffset + rIdx} className="border-b border-line/30 hover:bg-inset/70">
                  <td className="select-none border-r border-line/40 px-2 py-1 text-right font-mono text-[10px] text-faint tabular-nums">
                    {effectiveOffset + rIdx + 1}
                  </td>
                  {activeColumns.map((col, cIdx) => {
                    const val = row[cIdx] ?? null;
                    const txt = cellText(val);
                    const numeric = isNumericType(col.type);
                    const isNull = val === null || val === undefined;
                    return (
                      <td
                        key={`${effectiveOffset + rIdx}-${col.name}`}
                        style={{ maxWidth: 320 }}
                        className="border-r border-line/30 px-2.5 py-1"
                      >
                        <span
                          className={`block truncate ${numeric ? "text-right font-mono tabular-nums" : ""} ${
                            isNull ? "italic text-faint" : "text-ink"
                          }`}
                          title={txt}
                          onDoubleClick={async () => {
                            const ok = await copyToClipboard(txt);
                            if (ok) {
                              setCopyNotice("Copied cell");
                              setTimeout(() => setCopyNotice(null), 2000);
                            }
                          }}
                        >
                          {txt}
                        </span>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <DataResultFooter
        columns={activeColumns}
        filter={filter}
        onFilter={setFilter}
        notice={copyNotice}
        controls={
          <>
            {totalCount > 0 && (
              <span className="flex items-center gap-1 text-[11px] text-muted tabular-nums">
                <button
                  type="button"
                  disabled={!canPrev || loading}
                  aria-label="Previous rows"
                  onClick={() => setOffset(Math.max(0, effectiveOffset - GRID_PAGE_SIZE))}
                  className="cursor-pointer rounded p-0.5 hover:bg-inset disabled:opacity-35"
                >
                  <ChevronLeft size={13} />
                </button>
                <span>
                  {formatCount(fromRow)}–{formatCount(toRow)} of {formatCount(totalCount)}
                </span>
                <button
                  type="button"
                  disabled={!canNext || loading}
                  aria-label="Next rows"
                  onClick={() => setOffset(effectiveOffset + GRID_PAGE_SIZE)}
                  className="cursor-pointer rounded p-0.5 hover:bg-inset disabled:opacity-35"
                >
                  <ChevronRight size={13} />
                </button>
              </span>
            )}
            {rows.length > 0 && (
              <button
                type="button"
                onClick={() => void handleCopyTsv()}
                className="cursor-pointer rounded-md px-1.5 py-0.5 text-[11px] text-muted hover:bg-inset hover:text-ink"
                title="Copy visible rows as TSV"
              >
                Copy TSV
              </button>
            )}
            {footerControls}
          </>
        }
      />
    </div>
  );
}

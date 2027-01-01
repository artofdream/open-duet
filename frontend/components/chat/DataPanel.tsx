"use client";

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import {
  ChevronDown,
  Database,
  History,
  Loader2,
  Maximize2,
  Minimize2,
  Pin,
  Play,
  Plus,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { api, ApiError } from "@/lib/api";
import type {
  DataCard as DataCardModel,
  DataColumnStats,
  DataHistogram,
  DataSheet,
  DataTable,
} from "@/lib/data-types";
import { DataCard } from "./data/DataCard";
import { SourcesStrip } from "./data/SourcesStrip";
import { SqlEditor } from "./data/SqlEditor";
import { cardsLatestFirst, formatCount, useResolvedDataTheme } from "./data/data-format";

const QUERY_MIN_HEIGHT = 112;
const RESULT_MIN_HEIGHT = 170;
const RESIZE_HANDLE_HEIGHT = 6;
const QUERY_RESIZE_STEP = 24;

function queryBounds(panelHeight: number) {
  const max = Math.max(
    0,
    Math.floor(panelHeight - Math.min(RESULT_MIN_HEIGHT, panelHeight / 2) - RESIZE_HANDLE_HEIGHT),
  );
  return { min: Math.min(QUERY_MIN_HEIGHT, max), max };
}

function clampHeight(height: number, bounds: { min: number; max: number }) {
  return Math.max(bounds.min, Math.min(bounds.max, height));
}

function errorReason(cause: unknown): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error) return cause.message;
  return String(cause);
}

export interface DataPanelProps {
  agentId: number;
  agentName: string;
  requestedCard?: { id: string; requestId: number } | null;
  refreshNonce?: number;
}

export function DataPanel(props: DataPanelProps) {
  return <AgentDataPanel key={props.agentId} {...props} />;
}

function AgentDataPanel({ agentId, agentName, requestedCard, refreshNonce = 0 }: DataPanelProps) {
  const theme = useResolvedDataTheme();
  const [sheet, setSheet] = useState<DataSheet | null>(null);
  const [tables, setTables] = useState<DataTable[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [importing, setImporting] = useState(false);
  const [selection, setSelection] = useState<{ cardId: string } | null>(() =>
    requestedCard ? { cardId: requestedCard.id } : null,
  );
  const [editingNew, setEditingNew] = useState(false);
  const [draftOverrides, setDraftOverrides] = useState<Record<string, string>>({});
  const [historyOpen, setHistoryOpen] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);

  const reqKey = requestedCard ? `${requestedCard.id}:${requestedCard.requestId}` : "";
  const [prevReqKey, setPrevReqKey] = useState(reqKey);
  if (reqKey && prevReqKey !== reqKey) {
    setPrevReqKey(reqKey);
    setEditingNew(false);
    setSelection({ cardId: requestedCard!.id });
  }

  // Table stats + histogram inspector drawer state
  const [inspectTable, setInspectTable] = useState<DataTable | null>(null);
  const [tableStats, setTableStats] = useState<DataColumnStats | null>(null);
  const [histCol, setHistCol] = useState<string | null>(null);
  const [histData, setHistData] = useState<DataHistogram | null>(null);

  const panelRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const historyRef = useRef<HTMLDivElement>(null);
  const queryId = useId();
  const [panelHeight, setPanelHeight] = useState(0);
  const [queryHeight, setQueryHeight] = useState<number | null>(null);
  const resizeFrom = useRef<{ pointerId: number; y: number; height: number } | null>(null);
  const activeRun = useRef<{ controller: AbortController; cardId?: string } | null>(null);
  const bounds = queryBounds(panelHeight);

  const fetchSheetAsync = (cancelled: () => boolean) => {
    void api
      .getAgentData(agentId)
      .then((data) => {
        if (cancelled()) return;
        setSheet(data.sheet);
        setTables(data.tables);
        setLoadError(null);
      })
      .catch((cause) => {
        if (cancelled()) return;
        setLoadError(errorReason(cause));
      })
      .finally(() => {
        if (!cancelled()) setLoading(false);
      });
  };

  useEffect(() => {
    let stale = false;
    fetchSheetAsync(() => stale);
    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId, refreshNonce, reqKey]);

  useEffect(() => {
    const onFsChange = () => {
      setFullscreen(Boolean(panelRef.current) && document.fullscreenElement === panelRef.current);
    };
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);

  useEffect(() => {
    const el = panelRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const h = entries[0]?.contentRect.height ?? 0;
      if (h > 0) setPanelHeight(h);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!historyOpen) return;
    const onDown = (e: MouseEvent) => {
      if (historyRef.current && !historyRef.current.contains(e.target as Node)) {
        setHistoryOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [historyOpen]);

  const cards = useMemo(() => cardsLatestFirst(sheet?.cards ?? []), [sheet?.cards]);
  const selectedCard = !editingNew && selection ? cards.find((c) => c.id === selection.cardId) ?? null : null;
  const activeCard: DataCardModel | null = editingNew ? null : selectedCard ?? cards[0] ?? null;

  const baseSql =
    activeCard?.sql ?? (tables[0] ? `SELECT * FROM ${tables[0].sqlName ?? tables[0].name} LIMIT 100` : "");
  const draftKey = editingNew
    ? `new:${agentId}`
    : activeCard
      ? `${activeCard.id}:${activeCard.updatedAt}`
      : `empty:${agentId}`;
  const draftSql = draftOverrides[draftKey] ?? baseSql;
  const setDraftSql = (sql: string) => {
    setDraftOverrides((prev) => ({ ...prev, [draftKey]: sql }));
  };
  const externalRev = draftKey;

  const toggleFullscreen = async () => {
    if (!panelRef.current) return;
    try {
      if (document.fullscreenElement === panelRef.current) {
        await document.exitFullscreen();
      } else {
        await panelRef.current.requestFullscreen();
      }
    } catch {
      setFullscreen((v) => !v);
    }
  };

  const executeSql = async (sqlToRun: string, targetCard?: DataCardModel | null) => {
    const trimmed = sqlToRun.trim();
    if (!trimmed) return;
    activeRun.current?.controller.abort();
    const ctrl = new AbortController();
    activeRun.current = { controller: ctrl, cardId: targetCard?.id };
    setRunning(true);
    setRunError(null);
    try {
      const res = await api.runAgentDataSql(
        agentId,
        {
          sql: trimmed,
          ...(targetCard ? { cardId: targetCard.id } : {}),
        },
        ctrl.signal,
      );
      setSheet(res.sheet);
      setEditingNew(false);
      setSelection({ cardId: res.card.id });
      const latest = await api.getAgentData(agentId);
      setTables(latest.tables);
    } catch (cause) {
      if (!ctrl.signal.aborted) {
        setRunError(errorReason(cause));
      }
    } finally {
      if (activeRun.current?.controller === ctrl) {
        activeRun.current = null;
        setRunning(false);
      }
    }
  };

  const handleCancel = async () => {
    const run = activeRun.current;
    run?.controller.abort();
    const cardId = run ? run.cardId : activeCard?.id;
    if (!cardId) return;
    try {
      const res = await api.cancelAgentDataRun(agentId, cardId);
      setSheet(res.sheet);
    } catch {
      // ignore cancel errors
    } finally {
      setRunning(false);
    }
  };

  const handleFileUpload = async (file: File) => {
    setImporting(true);
    setRunError(null);
    try {
      const data = await api.importAgentDataFile(agentId, file);
      setSheet(data.sheet);
      setTables(data.tables);
      const newest = data.tables[data.tables.length - 1];
      if (newest && cards.length === 0) {
        const defaultSql = `SELECT * FROM ${newest.sqlName ?? newest.name}`;
        await executeSql(defaultSql, null);
      }
    } catch (cause) {
      setRunError(errorReason(cause));
    } finally {
      setImporting(false);
    }
  };

  const handleTogglePin = async (card: DataCardModel) => {
    try {
      const res = await api.patchAgentDataCard(agentId, card.id, { pinned: !card.pinned });
      setSheet(res.sheet);
    } catch (cause) {
      setRunError(errorReason(cause));
    }
  };

  const handleRenameSubmit = async (card: DataCardModel, title: string) => {
    setRenaming(null);
    const trimmed = title.trim();
    if (!trimmed || trimmed === card.title) return;
    try {
      const res = await api.patchAgentDataCard(agentId, card.id, { title: trimmed });
      setSheet(res.sheet);
    } catch (cause) {
      setRunError(errorReason(cause));
    }
  };

  const handleDeleteCard = async (card: DataCardModel) => {
    try {
      const res = await api.deleteAgentDataCard(agentId, card.id);
      setSheet(res.sheet);
      if (selection?.cardId === card.id) {
        setSelection(null);
      }
    } catch (cause) {
      setRunError(errorReason(cause));
    }
  };

  const openTableStats = (table: DataTable) => {
    if (inspectTable === table) return;
    setInspectTable(table);
    setTableStats(null);
    setHistCol(null);
    setHistData(null);
    setRunError(null);
  };

  useEffect(() => {
    if (!inspectTable) return;
    const ctrl = new AbortController();
    void api.getAgentTableStats(agentId, inspectTable.name, ctrl.signal).then(
      (stats) => { if (!ctrl.signal.aborted) setTableStats(stats); },
      (cause) => {
        if (ctrl.signal.aborted) return;
        setRunError(errorReason(cause));
        setInspectTable(null);
      },
    );
    return () => ctrl.abort();
  }, [agentId, inspectTable]);

  useEffect(() => {
    if (!inspectTable || !histCol) return;
    const ctrl = new AbortController();
    void api.getAgentTableHistogram(agentId, inspectTable.name, histCol, 20, ctrl.signal).then(
      (result) => { if (!ctrl.signal.aborted) setHistData(result); },
      (cause) => {
        if (ctrl.signal.aborted) return;
        setRunError(errorReason(cause));
        setHistCol(null);
      },
    );
    return () => ctrl.abort();
  }, [agentId, inspectTable, histCol]);

  const onResizePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    resizeFrom.current = {
      pointerId: event.pointerId,
      y: event.clientY,
      height: queryHeight ?? clampHeight(148, bounds),
    };
  };

  const onResizePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!resizeFrom.current || resizeFrom.current.pointerId !== event.pointerId) return;
    const delta = resizeFrom.current.y - event.clientY;
    setQueryHeight(clampHeight(resizeFrom.current.height + delta, bounds));
  };

  const onResizePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (resizeFrom.current?.pointerId === event.pointerId) {
      resizeFrom.current = null;
    }
  };

  const onResizeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const curr = queryHeight ?? clampHeight(148, bounds);
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setQueryHeight(clampHeight(curr + QUERY_RESIZE_STEP, bounds));
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      setQueryHeight(clampHeight(curr - QUERY_RESIZE_STEP, bounds));
    }
  };

  const effectiveQueryHeight =
    queryHeight !== null
      ? clampHeight(queryHeight, bounds)
      : Math.min(148, Math.max(QUERY_MIN_HEIGHT, bounds.max));

  return (
    <div
      ref={panelRef}
      className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-panel text-ink"
      data-testid="data-panel"
    >
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line/60 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Database size={14} className="shrink-0 text-accent" aria-hidden="true" />
          <span className="truncate text-xs font-medium text-ink">Data · {agentName}</span>
          {cards.length > 0 && (
            <div ref={historyRef} className="relative">
              <button
                type="button"
                onClick={() => setHistoryOpen(!historyOpen)}
                aria-expanded={historyOpen}
                className="flex cursor-pointer items-center gap-1 rounded-md border border-line/70 bg-inset px-2 py-0.5 text-[11px] text-ink hover:bg-raised"
              >
                <History size={11} aria-hidden="true" />
                <span className="max-w-28 truncate">
                  {editingNew ? "New query" : (activeCard?.title ?? "Select card")}
                </span>
                <ChevronDown size={11} aria-hidden="true" />
              </button>
              {historyOpen && (
                <div className="absolute left-0 top-full z-40 mt-1 max-h-72 w-72 overflow-y-auto rounded-xl border border-line bg-raised p-1.5 shadow-xl">
                  <button
                    type="button"
                    onClick={() => {
                      setHistoryOpen(false);
                      setEditingNew(true);
                    }}
                    className="mb-1 flex w-full cursor-pointer items-center gap-1.5 rounded-lg border border-dashed border-line px-2 py-1.5 text-left text-xs text-accent hover:bg-inset"
                  >
                    <Plus size={13} /> New SQL query card
                  </button>
                  {cards.map((c) => {
                    const selected = !editingNew && activeCard?.id === c.id;
                    return (
                      <div
                        key={c.id}
                        className={`flex items-center gap-1 rounded-lg px-2 py-1 text-xs ${
                          selected ? "bg-accent/15 text-accent" : "text-ink hover:bg-inset"
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setEditingNew(false);
                            setSelection({ cardId: c.id });
                            setHistoryOpen(false);
                          }}
                          className="min-w-0 flex-1 cursor-pointer text-left"
                        >
                          <div className="flex items-center gap-1">
                            {c.pinned && <Pin size={10} className="shrink-0 text-accent" />}
                            <span className="truncate font-medium">{c.title}</span>
                          </div>
                          <div className="text-[10px] text-muted">
                            {c.kind} · {formatCount(c.rowCount)} rows · {c.by === "bot" ? agentName : "You"}
                          </div>
                        </button>
                        <button
                          type="button"
                          title={c.pinned ? "Unpin card" : "Pin card"}
                          onClick={() => void handleTogglePin(c)}
                          className={`cursor-pointer rounded p-1 hover:bg-panel ${c.pinned ? "text-accent" : "text-muted"}`}
                        >
                          <Pin size={11} />
                        </button>
                        <button
                          type="button"
                          title="Delete card"
                          onClick={() => void handleDeleteCard(c)}
                          className="cursor-pointer rounded p-1 text-muted hover:bg-panel hover:text-danger"
                        >
                          <Trash2 size={11} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <input
            ref={fileInputRef}
            type="file"
            accept=".csv,.tsv,.txt,.json,.ndjson,.jsonl,.parquet,.pq,.xlsx,.db,.sqlite,.sqlite3"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void handleFileUpload(file);
            }}
          />
          <button
            type="button"
            disabled={importing}
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-line bg-inset px-2 py-1 text-[11px] font-medium text-ink hover:bg-raised disabled:opacity-50"
          >
            {importing ? <Loader2 size={12} className="animate-spin" /> : <Upload size={12} />}
            Import
          </button>
          <button
            type="button"
            onClick={() => void toggleFullscreen()}
            aria-label={fullscreen ? "Exit full screen" : "Full screen"}
            title={fullscreen ? "Exit full screen" : "Full screen"}
            className="inline-flex cursor-pointer items-center justify-center rounded-md border border-line/60 p-1 text-muted hover:bg-inset hover:text-ink"
          >
            {fullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </button>
        </div>
      </header>

      {tables.length > 0 && (
        <div className="shrink-0 border-b border-line/50 bg-raised/40 px-3 py-1.5">
          <SourcesStrip
            tables={tables}
            onSelectTable={(tbl) => {
              const sql = `SELECT * FROM ${tbl.sqlName ?? tbl.name}`;
              setDraftSql(sql);
              void executeSql(sql, editingNew ? null : activeCard);
            }}
            onInspectTable={openTableStats}
          />
        </div>
      )}

      {inspectTable && (
        <div className="shrink-0 border-b border-line bg-raised p-3 text-xs">
          <div className="mb-2 flex items-center justify-between">
            <strong>Table stats: {inspectTable.name}</strong>
            <button
              type="button"
              onClick={() => setInspectTable(null)}
              className="cursor-pointer rounded p-0.5 text-muted hover:bg-inset hover:text-ink"
            >
              <X size={14} />
            </button>
          </div>
          {!tableStats ? (
            <div className="flex items-center gap-2 text-muted">
              <Loader2 size={13} className="animate-spin" /> Profiling columns…
            </div>
          ) : (
            <div className="max-h-48 overflow-auto">
              <table className="w-full border-collapse text-[11px]">
                <thead>
                  <tr className="border-b border-line/50 text-left text-muted">
                    <th className="py-1 pr-2">Column</th>
                    <th className="py-1 pr-2">Type</th>
                    <th className="py-1 pr-2">Null %</th>
                    <th className="py-1 pr-2">Distinct</th>
                    <th className="py-1 pr-2">Min / Max</th>
                    <th className="py-1" />
                  </tr>
                </thead>
                <tbody>
                  {tableStats.columns.map((c) => (
                    <tr key={c.name} className="border-b border-line/30">
                      <td className="py-1 pr-2 font-mono font-medium">{c.name}</td>
                      <td className="py-1 pr-2 text-muted">{c.type}</td>
                      <td className="py-1 pr-2 tabular-nums">{c.nullPct ?? 0}%</td>
                      <td className="py-1 pr-2 tabular-nums">{formatCount(c.approxUnique)}</td>
                      <td className="max-w-36 truncate py-1 pr-2 text-muted">
                        {c.min !== undefined && c.max !== undefined
                          ? `${c.min} … ${c.max}`
                          : (c.sample ?? []).join(", ")}
                      </td>
                      <td className="py-1 text-right">
                        <button
                          type="button"
                          onClick={() => {
                            if (histCol === c.name) return;
                            setHistData(null);
                            setRunError(null);
                            setHistCol(c.name);
                          }}
                          className="cursor-pointer text-accent hover:underline"
                        >
                          bins
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {histCol && histData && (
                <div className="mt-2 rounded-lg border border-line/60 bg-panel p-2">
                  <div className="mb-1 flex items-center justify-between text-[11px] font-medium">
                    <span>Distribution: {histCol}</span>
                    <button
                      type="button"
                      onClick={() => setHistCol(null)}
                      className="cursor-pointer text-muted hover:text-ink"
                    >
                      close
                    </button>
                  </div>
                  <div className="space-y-1">
                    {(() => {
                      const maxCnt = Math.max(1, ...histData.bins.map((b) => b.count));
                      return histData.bins.slice(0, 12).map((b, i) => (
                        <div key={i} className="flex items-center gap-2 text-[10px]">
                          <span className="w-28 truncate text-muted" title={b.label}>
                            {b.label}
                          </span>
                          <div className="h-2 flex-1 overflow-hidden rounded bg-inset">
                            <div
                              className="h-full bg-accent"
                              style={{ width: `${Math.round((b.count / maxCnt) * 100)}%` }}
                            />
                          </div>
                          <span className="w-10 text-right tabular-nums">{formatCount(b.count)}</span>
                        </div>
                      ));
                    })()}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {(loadError || runError) && (
        <div className="shrink-0 border-b border-danger/30 bg-danger/10 px-3 py-1.5 text-xs text-danger" role="alert">
          {loadError ?? runError}
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {loading && !sheet && (
          <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted">
            <Loader2 size={15} className="animate-spin" /> Loading Data workspace…
          </div>
        )}

        {!loading && activeCard && (
          <DataCard
            agentId={agentId}
            card={activeCard}
            theme={theme}
            running={running}
            onCancel={() => void handleCancel()}
            controls={
              renaming === activeCard.id ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const inp = e.currentTarget.querySelector("input");
                    void handleRenameSubmit(activeCard, inp?.value ?? "");
                  }}
                >
                  <input
                    autoFocus
                    defaultValue={activeCard.title}
                    onBlur={(e) => void handleRenameSubmit(activeCard, e.target.value)}
                    className="w-36 rounded border border-accent bg-inset px-1.5 py-0.5 text-xs text-ink outline-none"
                  />
                </form>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => setRenaming(activeCard.id)}
                    className="cursor-pointer rounded px-1.5 py-0.5 text-[11px] text-muted hover:bg-inset hover:text-ink"
                    title="Rename card"
                  >
                    Rename
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleTogglePin(activeCard)}
                    aria-label={activeCard.pinned ? "Unpin card" : "Pin card"}
                    title={activeCard.pinned ? "Unpin card" : "Pin card"}
                    className={`cursor-pointer rounded p-1 hover:bg-inset ${activeCard.pinned ? "text-accent" : "text-muted hover:text-ink"}`}
                  >
                    <Pin size={12} />
                  </button>
                </>
              )
            }
          />
        )}

        {!loading && !activeCard && (
          <div className="flex flex-1 flex-col items-center justify-center p-6 text-center text-muted">
            <Database size={26} className="mb-2 opacity-40" aria-hidden="true" />
            <p className="text-xs font-medium text-ink">
              {tables.length === 0 ? "No tables or query cards yet" : "Ready to query"}
            </p>
            <p className="mt-1 max-w-xs text-[11px]">
              {tables.length === 0
                ? `Import a CSV, Parquet, JSON, Excel, or SQLite file—or ask ${agentName} in chat to load and chart data.`
                : "Click a table pill above or write DuckDB SQL below."}
            </p>
          </div>
        )}
      </div>

      <div
        role="separator"
        aria-orientation="horizontal"
        aria-controls={queryId}
        tabIndex={0}
        onPointerDown={onResizePointerDown}
        onPointerMove={onResizePointerMove}
        onPointerUp={onResizePointerUp}
        onKeyDown={onResizeKeyDown}
        className="flex h-1.5 shrink-0 cursor-row-resize items-center justify-center border-t border-line/60 bg-raised/60 hover:bg-accent/20"
        title="Drag to resize SQL editor"
      >
        <div className="h-0.5 w-8 rounded-full bg-line" />
      </div>

      <div id={queryId} style={{ height: effectiveQueryHeight }} className="flex shrink-0 flex-col gap-1.5 bg-raised/50 p-2.5">
        <SqlEditor
          sql={draftSql}
          externalRevision={externalRev}
          theme={theme}
          onChange={setDraftSql}
          onRun={() => void executeSql(draftSql, editingNew ? null : activeCard)}
        />
        <div className="flex items-center justify-between text-[11px] text-faint">
          <span>DuckDB SQL · Ctrl/Cmd+Enter to run</span>
          <div className="flex items-center gap-1.5">
            {activeCard && !editingNew && (
              <button
                type="button"
                disabled={running || !draftSql.trim()}
                onClick={() => void executeSql(draftSql, null)}
                className="cursor-pointer rounded-md border border-line/70 px-2 py-1 text-[11px] text-muted hover:bg-inset hover:text-ink"
              >
                Run as new card
              </button>
            )}
            <button
              type="button"
              disabled={running || !draftSql.trim()}
              onClick={() => void executeSql(draftSql, editingNew ? null : activeCard)}
              className="inline-flex cursor-pointer items-center gap-1 rounded-md bg-accent px-2.5 py-1 text-xs font-medium text-white hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {running ? <Loader2 size={12} className="animate-spin" /> : <Play size={12} />}
              {editingNew || !activeCard ? "Run" : "Update card"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

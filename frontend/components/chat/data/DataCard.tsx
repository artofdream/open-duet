"use client";

import { useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject } from "react";
import { ChevronDown, Download, Loader2 } from "lucide-react";
import type { DataCard as DataCardModel, DataColumn, DataExportFormat } from "@/lib/data-types";
import { api } from "@/lib/api";
import { copyToClipboard } from "@/lib/clipboard";
import { DataGrid, type DataGridHandle } from "./DataGrid";
import { DataChart } from "./DataChart";
import { formatCount, markdownTable } from "./data-format";
import type { VegaTheme } from "./vega-config";

const ACTION_BTN =
  "flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs text-muted hover:bg-inset hover:text-ink disabled:cursor-not-allowed disabled:opacity-40";
const MENU_ITEM = "cursor-pointer rounded-md px-3 py-1.5 text-left text-xs text-ink hover:bg-inset disabled:opacity-40";

export function RunningStatus({ onCancel }: { onCancel: () => void }) {
  return (
    <span className="flex items-center gap-2 text-xs text-muted" role="status">
      <Loader2 size={13} className="animate-spin" aria-hidden="true" />
      Running…
      <button
        type="button"
        onClick={onCancel}
        className="cursor-pointer rounded-md border border-line px-2 py-0.5 text-ink hover:bg-inset"
      >
        Cancel
      </button>
    </span>
  );
}

export function useExportMenu(
  agentId: number,
  target: { cardId?: string; table?: string },
  grid: RefObject<DataGridHandle | null>,
  theme: VegaTheme,
) {
  const [notice, setNotice] = useState<{ kind: "status" | "alert"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const say = (kind: "status" | "alert", text: string) => {
    setNotice({ kind, text });
    setTimeout(() => setNotice((curr) => (curr?.text === text ? null : curr)), kind === "status" ? 4000 : 8000);
  };

  const exportAs = async (format: DataExportFormat) => {
    setBusy(true);
    try {
      const blob = await api.exportAgentDataBlob(agentId, { ...target, format }, theme);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `${target.cardId ?? target.table ?? "export"}.${format}`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      say("status", `Exported ${format.toUpperCase()}`);
    } catch (cause) {
      say("alert", cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const copyMarkdown = async () => {
    const page = grid.current?.visibleRows();
    if (!page || page.rows.length === 0) return;
    const ok = await copyToClipboard(markdownTable(page.columns, page.rows));
    say(ok ? "status" : "alert", ok ? "Copied Markdown table" : "Clipboard unavailable");
  };

  return { notice, busy, exportAs, copyMarkdown };
}

export function ExportMenu({
  formats,
  busy,
  onExport,
  onCopyMarkdown,
}: {
  formats: DataExportFormat[];
  busy: boolean;
  onExport: (format: DataExportFormat) => void;
  onCopyMarkdown?: () => void;
}) {
  const labels: Record<DataExportFormat, string> = {
    csv: "Export CSV",
    parquet: "Export Parquet",
    xlsx: "Export Excel (.xlsx)",
    png: "Export PNG",
    svg: "Export SVG",
  };
  const close = (event: ReactMouseEvent<HTMLElement>) => {
    event.currentTarget.closest("details")?.removeAttribute("open");
  };

  return (
    <details className="relative">
      <summary
        role="button"
        className={`${ACTION_BTN} list-none [&::-webkit-details-marker]:hidden`}
        aria-label="Export"
        title="Export"
      >
        {busy ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <Download size={13} aria-hidden="true" />}
        <span>Export</span>
        <ChevronDown size={11} aria-hidden="true" />
      </summary>
      <div className="absolute right-0 bottom-full z-30 mb-1 flex max-h-64 w-48 flex-col overflow-y-auto rounded-xl border border-line bg-raised p-1.5 shadow-xl">
        {formats.map((format) => (
          <button
            key={format}
            type="button"
            className={MENU_ITEM}
            disabled={busy}
            onClick={(event) => {
              close(event);
              onExport(format);
            }}
          >
            {labels[format]}
          </button>
        ))}
        {onCopyMarkdown && (
          <button
            type="button"
            className={MENU_ITEM}
            onClick={(event) => {
              close(event);
              onCopyMarkdown();
            }}
          >
            Copy Markdown
          </button>
        )}
      </div>
    </details>
  );
}

export function DataCard({
  agentId,
  card,
  theme,
  controls,
  running,
  onCancel,
}: {
  agentId: number;
  card: DataCardModel;
  theme: VegaTheme;
  controls?: ReactNode;
  running?: boolean;
  onCancel: () => void;
}) {
  const grid = useRef<DataGridHandle | null>(null);
  const [view, setView] = useState<"chart" | "table">("chart");
  const target = useMemo(() => ({ cardId: card.id }), [card.id]);
  const exporter = useExportMenu(agentId, target, grid, theme);
  const columns: DataColumn[] = card.columns ?? [];

  const reductionNote =
    card.reduction && card.reduction.method !== "none"
      ? `${formatCount(card.reduction.outputRows)} of ${formatCount(card.reduction.inputRows)} rows (${card.reduction.note ?? card.reduction.method})`
      : null;

  const isChart = card.kind === "chart" && Boolean(card.vegaLite);
  const showTable = card.kind === "table" || (isChart && view === "table");
  const formats: DataExportFormat[] = isChart && view === "chart" ? ["png", "svg", "csv", "parquet", "xlsx"] : ["csv", "parquet", "xlsx"];

  const bar = (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line/50 bg-panel px-3 py-1.5 text-xs">
      <strong className="min-w-0 truncate text-ink">{card.title}</strong>
      {card.status === "ready" && typeof card.rowCount === "number" && (
        <span className="text-[11px] text-muted" role="status">
          {formatCount(card.rowCount)} rows · {columns.length} cols{card.truncated ? " (capped)" : ""}
        </span>
      )}
      {reductionNote && (
        <span className="rounded-md bg-inset px-1.5 py-0.5 text-[11px] text-muted" title={reductionNote}>
          {reductionNote}
        </span>
      )}
      <div className="ml-auto flex items-center gap-1.5">
        {(card.status === "running" || running) && <RunningStatus onCancel={onCancel} />}
        {isChart && (
          <div className="inline-flex rounded-md border border-line/60 bg-inset p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setView("chart")}
              className={`cursor-pointer rounded px-2 py-0.5 ${view === "chart" ? "bg-raised font-medium text-ink shadow-xs" : "text-muted hover:text-ink"}`}
            >
              Chart
            </button>
            <button
              type="button"
              onClick={() => setView("table")}
              className={`cursor-pointer rounded px-2 py-0.5 ${view === "table" ? "bg-raised font-medium text-ink shadow-xs" : "text-muted hover:text-ink"}`}
            >
              Table
            </button>
          </div>
        )}
        {controls}
        {card.result && (
          <ExportMenu
            formats={formats}
            busy={exporter.busy}
            onExport={exporter.exportAs}
            onCopyMarkdown={showTable ? exporter.copyMarkdown : undefined}
          />
        )}
      </div>
    </div>
  );

  return (
    <section
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-panel"
      aria-label={card.title}
      data-testid={`data-card-${card.id}`}
    >
      {bar}
      {exporter.notice && (
        <div
          role={exporter.notice.kind === "alert" ? "alert" : "status"}
          className={`border-b border-line/40 px-3 py-1 text-xs ${
            exporter.notice.kind === "alert" ? "bg-danger/10 text-danger" : "bg-inset text-muted"
          }`}
        >
          {exporter.notice.text}
        </div>
      )}

      {card.status === "failed" && card.error && (
        <div className="m-3 rounded-lg border border-danger/30 bg-danger/10 p-3 text-xs text-danger" role="alert">
          <p className="font-medium">
            {card.error.message}
            {card.error.line ? ` (line ${card.error.line})` : ""}
          </p>
          {card.error.hint && <p className="mt-1 text-muted">{card.error.hint}</p>}
          {card.error.candidates && card.error.candidates.length > 0 && (
            <p className="mt-1 text-muted">Did you mean: {card.error.candidates.join(", ")}?</p>
          )}
        </div>
      )}

      {card.kind === "text" && card.text && (
        <div className="min-h-0 flex-1 overflow-auto p-3 text-xs whitespace-pre-wrap text-ink">{card.text}</div>
      )}

      {isChart && view === "chart" && card.vegaLite && (
        <div className="flex min-h-0 flex-1 flex-col p-2">
          <DataChart
            agentId={agentId}
            cardId={card.id}
            spec={card.vegaLite}
            rowCount={card.rowCount}
            theme={theme}
            revision={card.result ?? card.updatedAt}
          />
        </div>
      )}

      {showTable && card.result && (
        <DataGrid
          agentId={agentId}
          target={{ cardId: card.id }}
          columns={columns}
          rowCount={card.rowCount ?? 0}
          name={card.title}
          revision={card.result ?? card.updatedAt}
          handle={grid}
        />
      )}

      {showTable && !card.result && card.status === "ready" && (
        <div className="flex flex-1 flex-col items-center justify-center p-6 text-center text-xs text-muted">
          <p>Click Run query to execute this SQL statement.</p>
        </div>
      )}
    </section>
  );
}

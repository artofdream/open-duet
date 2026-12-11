"use client";

import { useId, useState } from "react";
import { ArrowUpRight, ChartNoAxesCombined, ChevronRight, Table2 } from "lucide-react";
import type { TranscriptItem } from "@/lib/transcript";
import { InlineDataChart } from "./data/InlineDataChart";

export function DataResultChip({
  item,
  onOpenInData,
}: {
  item: Extract<TranscriptItem, { kind: "data_result" }>;
  onOpenInData?: (agentId: number, cardId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const queryId = useId();
  const isChart = item.resultKind === "chart";
  const Icon = isChart ? ChartNoAxesCombined : Table2;

  return (
    <div
      data-data-result={item.cardId}
      className="w-full max-w-2xl overflow-hidden rounded-xl border border-line/70 bg-raised text-sm"
    >
      <div className="flex items-center gap-2.5 px-3 py-2">
        <Icon size={16} className="shrink-0 text-muted" aria-hidden="true" />
        {item.sql ? (
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={queryId}
            onClick={() => setExpanded(!expanded)}
            className="flex min-w-0 cursor-pointer items-center gap-1.5 rounded text-left font-medium text-ink hover:text-accent"
          >
            <span className="truncate" title={item.title}>
              {item.title}
            </span>
            <ChevronRight
              size={13}
              className={`shrink-0 text-muted transition-transform ${expanded ? "rotate-90" : ""}`}
              aria-hidden="true"
            />
          </button>
        ) : (
          <span className="min-w-0 truncate font-medium text-ink" title={item.title}>
            {item.title}
          </span>
        )}
        <button
          type="button"
          disabled={!onOpenInData}
          onClick={() => onOpenInData?.(item.agentId, item.cardId)}
          className={`ml-auto flex shrink-0 cursor-pointer items-center gap-1 text-xs hover:underline disabled:cursor-not-allowed disabled:opacity-40 ${
            isChart ? "text-muted hover:text-accent" : "text-accent"
          }`}
        >
          Open in Data
          <ArrowUpRight size={13} aria-hidden="true" />
        </button>
      </div>

      {item.sql && expanded && (
        <div id={queryId} className="border-t border-line/50 px-3 py-2">
          <div className="mb-1 text-[11px] font-medium text-muted">SQL</div>
          <pre
            dir="ltr"
            className="max-h-56 overflow-auto rounded-lg bg-inset p-2.5 font-mono text-xs whitespace-pre-wrap break-words text-ink"
          >
            <code>{item.sql}</code>
          </pre>
        </div>
      )}

      {isChart && (
        <InlineDataChart
          agentId={item.agentId}
          cardId={item.cardId}
          title={item.title}
          refreshKey={item.revision}
        />
      )}
    </div>
  );
}

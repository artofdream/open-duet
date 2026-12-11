"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import type { Result } from "vega-embed";
import { DATA_LIMITS } from "@/lib/data-types";
import { api } from "@/lib/api";
import { vegaConfig, type VegaTheme } from "./vega-config";
import { rowObjects, type Cell } from "./data-format";

export interface DataChartProps {
  agentId: number;
  cardId: string;
  spec: Record<string, unknown>;
  rowCount: number | undefined;
  theme: VegaTheme;
  revision?: string;
  inline?: boolean;
}

export function chartConfig(theme: VegaTheme, inline = false): Record<string, unknown> {
  const config = vegaConfig(theme);
  return inline
    ? {
        ...config,
        legend: {
          ...(config.legend as Record<string, unknown>),
          orient: "top",
          direction: "horizontal",
          titleOrient: "left",
        },
      }
    : config;
}

export async function fetchChartRows(
  agentId: number,
  cardId: string,
  rowCount: number | undefined,
  signal?: AbortSignal,
): Promise<Array<Record<string, Cell>>> {
  const rows: Array<Record<string, Cell>> = [];
  let offset = 0;
  let total = Math.min(rowCount ?? DATA_LIMITS.pageSize, DATA_LIMITS.chartMaxMarks);
  while (offset < total) {
    signal?.throwIfAborted();
    const page = await api.pageAgentData(
      agentId,
      { cardId, offset, limit: Math.min(DATA_LIMITS.pageSize, total - offset) },
      signal,
    );
    rows.push(...rowObjects(page.columns, page.rows));
    total = Math.min(page.rowCount, DATA_LIMITS.chartMaxMarks);
    if (page.rows.length === 0) break;
    offset += page.rows.length;
  }
  return rows;
}

export function bindChartRows(spec: Record<string, unknown>, rows: Array<Record<string, Cell>>): Record<string, unknown> {
  const datasets = { ...(spec.datasets as Record<string, unknown> | undefined), table: rows };
  const unit = "mark" in spec || "layer" in spec;
  return {
    ...spec,
    ...(spec.data ? {} : { data: { name: "table" } }),
    datasets,
    ...(unit ? { width: "container", autosize: { type: "fit", contains: "padding" } } : {}),
  };
}

export function DataChart({ agentId, cardId, spec, rowCount, theme, revision, inline = false }: DataChartProps) {
  const host = useRef<HTMLDivElement>(null);
  const displayed = useRef<{ result: Result; naturalHeight?: number } | null>(null);
  const [state, setState] = useState<{ loading: boolean; error: string | null }>({ loading: true, error: null });

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            const current = displayed.current;
            if (!current) return;
            if (current.naturalHeight && element.clientHeight > 0) {
              current.result.view.height(Math.min(current.naturalHeight, element.clientHeight));
            }
            void current.result.view.resize().runAsync().catch(() => undefined);
          });
    observer?.observe(element);
    return () => {
      observer?.disconnect();
      displayed.current?.result.finalize();
      displayed.current = null;
      element.replaceChildren();
    };
  }, []);

  const specText = JSON.stringify(spec);
  useEffect(() => {
    const element = host.current;
    if (!element) return;
    let alive = true;
    let candidate: HTMLDivElement | undefined;
    let candidateResult: Result | undefined;
    let committed = false;
    const abort = new AbortController();

    const discardCandidate = () => {
      candidateResult?.finalize();
      candidateResult = undefined;
      candidate?.remove();
    };

    setState({ loading: displayed.current === null, error: null });
    void (async () => {
      const [{ default: embed }, rows] = await Promise.all([
        import("vega-embed"),
        fetchChartRows(agentId, cardId, rowCount, abort.signal),
      ]);
      if (!alive) return;
      const bound = bindChartRows(JSON.parse(specText) as Record<string, unknown>, rows);
      const unit = "mark" in bound || "layer" in bound;
      const naturalHeight = unit && typeof bound.height === "number" ? bound.height : undefined;
      if (naturalHeight && element.clientHeight > 0) {
        bound.height = Math.min(naturalHeight, element.clientHeight);
      }
      candidate = document.createElement("div");
      candidate.style.cssText = "position:absolute;inset:0;visibility:hidden";
      element.appendChild(candidate);
      candidateResult = await embed(candidate, bound as Parameters<typeof embed>[1], {
        actions: false,
        renderer: "canvas",
        // Chart data is bound from the card's SQL rows; an agent-written spec must not make the browser fetch URLs.
        loader: {
          http: () => Promise.reject(new Error("External chart URLs are blocked")),
          file: () => Promise.reject(new Error("External chart URLs are blocked")),
        } as unknown as NonNullable<Parameters<typeof embed>[2]>["loader"],
        config: chartConfig(theme, inline) as Parameters<typeof embed>[2] extends infer O
          ? O extends { config?: infer C }
            ? C
            : never
          : never,
      });
      await candidateResult.view.resize().runAsync();
      if (!alive) {
        discardCandidate();
        return;
      }
      displayed.current?.result.finalize();
      displayed.current = { result: candidateResult, naturalHeight };
      candidate.style.cssText = "width:100%;height:100%";
      element.replaceChildren(candidate);
      committed = true;
      setState({ loading: false, error: null });
    })().catch((cause: unknown) => {
      if (!committed) discardCandidate();
      if (!alive || abort.signal.aborted) return;
      setState({ loading: false, error: cause instanceof Error ? cause.message : String(cause) });
    });

    return () => {
      alive = false;
      abort.abort();
      if (!committed) discardCandidate();
    };
  }, [agentId, cardId, specText, rowCount, theme, revision, inline]);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {state.loading && (
        <div
          className="absolute inset-0 z-10 flex items-center justify-center gap-2 text-xs text-muted"
          role="status"
        >
          <Loader2 size={14} className="animate-spin" aria-hidden="true" />
          Loading chart…
        </div>
      )}
      {state.error ? (
        <p className="p-3 text-xs text-danger" role="alert">
          Could not render chart: {state.error}
        </p>
      ) : (
        <div ref={host} className="relative min-h-0 flex-1 overflow-hidden" data-testid="vega-chart-host" />
      )}
    </div>
  );
}

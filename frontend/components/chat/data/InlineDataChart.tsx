"use client";

import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import type { DataCard } from "@/lib/data-types";
import { api } from "@/lib/api";
import { useResolvedDataTheme } from "./data-format";
import { DataChart } from "./DataChart";

export function InlineDataChart({
  agentId,
  cardId,
  title,
  refreshKey,
}: {
  agentId: number;
  cardId: string;
  title: string;
  refreshKey?: number | string;
}) {
  const theme = useResolvedDataTheme();
  const [card, setCard] = useState<DataCard | null | undefined>(undefined);

  useEffect(() => {
    let alive = true;
    void api
      .getAgentData(agentId)
      .then((res) => {
        if (!alive) return;
        const found = res.sheet.cards.find((c) => c.id === cardId) ?? null;
        setCard(found);
      })
      .catch(() => {
        if (alive) setCard(null);
      });
    return () => {
      alive = false;
    };
  }, [agentId, cardId, refreshKey]);

  if (
    card === null ||
    (card && (card.status === "failed" || (card.status === "ready" && (card.kind !== "chart" || !card.vegaLite))))
  ) {
    return null;
  }

  return (
    <div
      role="img"
      aria-label={title}
      data-testid="inline-data-chart"
      className="flex h-[280px] flex-col border-t border-line/40 px-2 pt-1 pb-2"
    >
      {card?.status === "ready" && card.vegaLite ? (
        <DataChart
          agentId={agentId}
          cardId={card.id}
          spec={card.vegaLite}
          rowCount={card.rowCount}
          theme={theme}
          revision={card.result ?? card.updatedAt}
          inline
        />
      ) : (
        <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted" role="status">
          <Loader2 size={14} className="animate-spin" aria-hidden="true" />
          Loading chart…
        </div>
      )}
    </div>
  );
}

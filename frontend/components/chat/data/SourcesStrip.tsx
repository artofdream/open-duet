"use client";

import type { DataTable } from "@/lib/data-types";
import { formatCount } from "./data-format";

export function SourcesStrip({
  tables,
  onSelectTable,
  onInspectTable,
}: {
  tables: DataTable[];
  onSelectTable?: (table: DataTable) => void;
  onInspectTable?: (table: DataTable) => void;
}) {
  if (tables.length === 0) return null;
  return (
    <ul
      className="m-0 flex max-h-14 list-none flex-wrap gap-1.5 overflow-y-auto p-0 text-[11px]"
      aria-label="Loaded tables"
      data-testid="sources-strip"
    >
      {tables.map((tbl) => (
        <li key={tbl.name} className="inline-flex items-center overflow-hidden rounded-md border border-line/60 bg-inset">
          <button
            type="button"
            title={`Run SELECT * FROM ${tbl.sqlName ?? tbl.name}`}
            onClick={() => onSelectTable?.(tbl)}
            className="flex cursor-pointer items-baseline gap-1.5 px-2 py-0.5 text-ink hover:bg-raised"
          >
            <span className="max-w-36 truncate font-mono font-medium">{tbl.sqlName ?? tbl.name}</span>
            <span className="shrink-0 text-muted">{formatCount(tbl.rowCount)} rows</span>
          </button>
          {onInspectTable && (
            <button
              type="button"
              title={`Inspect schema & stats for ${tbl.name}`}
              aria-label={`Inspect ${tbl.name}`}
              onClick={() => onInspectTable(tbl)}
              className="cursor-pointer border-l border-line/50 px-1.5 py-0.5 text-muted hover:bg-raised hover:text-ink"
            >
              stats
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}

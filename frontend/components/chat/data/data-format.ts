"use client";

import { useEffect, useState } from "react";
import type { DataCard, DataColumn } from "@/lib/data-types";
import type { VegaTheme } from "./vega-config";

export type Cell = string | number | boolean | null;

const NUMERIC_RE = /^(?:U?TINYINT|U?SMALLINT|U?INTEGER|U?INT\d*|U?BIGINT|U?HUGEINT|FLOAT|REAL|DOUBLE|DECIMAL|NUMERIC)\b/i;
const TEMPORAL_RE = /^(?:DATE|TIME|TIMESTAMP)/i;

export function isNumericType(type: string): boolean {
  return NUMERIC_RE.test(type.trim());
}

export function isTemporalType(type: string): boolean {
  return TEMPORAL_RE.test(type.trim());
}

export function cellText(value: Cell): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "boolean") return value ? "true" : "false";
  return String(value);
}

export function formatCount(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return "0";
  return n.toLocaleString("en-US");
}

export function defaultColumnWidth(column: DataColumn): number {
  const headerLen = Math.min(28, Math.max(8, column.name.length));
  if (isNumericType(column.type)) return Math.max(96, headerLen * 8 + 28);
  if (isTemporalType(column.type)) return Math.max(132, headerLen * 8 + 28);
  return Math.max(120, Math.min(260, headerLen * 8 + 40));
}

export function rowObjects(columns: DataColumn[], rows: Cell[][]): Array<Record<string, Cell>> {
  return rows.map((row) => {
    const obj: Record<string, Cell> = {};
    for (let i = 0; i < columns.length; i++) {
      let val: Cell = row[i] ?? null;
      if (typeof val === "string" && isNumericType(columns[i]!.type)) {
        const parsed = Number(val);
        if (Number.isFinite(parsed)) val = parsed;
      }
      obj[columns[i]!.name] = val;
    }
    return obj;
  });
}

export function cardsLatestFirst(cards: readonly DataCard[]): DataCard[] {
  return [...cards].reverse().sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

export function markdownTable(columns: string[], rows: Cell[][]): string {
  const escape = (s: string) => s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const head = `| ${columns.map(escape).join(" | ")} |`;
  const sep = `| ${columns.map(() => "---").join(" | ")} |`;
  const body = rows.map((row) => `| ${row.map((c) => escape(cellText(c))).join(" | ")} |`);
  return [head, sep, ...body].join("\n");
}

export function tsv(columns: string[], rows: Cell[][]): string {
  const clean = (s: string) => s.replace(/[\t\r\n]/g, " ");
  return [
    columns.map(clean).join("\t"),
    ...rows.map((row) => row.map((c) => clean(cellText(c))).join("\t")),
  ].join("\n");
}

export function useResolvedDataTheme(): VegaTheme {
  const [theme, setTheme] = useState<VegaTheme>(() => {
    if (typeof document === "undefined") return "light";
    return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
  });

  useEffect(() => {
    if (typeof document === "undefined") return;
    const sync = () => {
      setTheme(document.documentElement.dataset.theme === "dark" ? "dark" : "light");
    };
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => obs.disconnect();
  }, []);

  return theme;
}

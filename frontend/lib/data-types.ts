/** Shared types and limits for Suparagent's DuckDB Data workspace. */

export const DATA_LIMITS = {
  sqlRowsDefault: 50,
  sqlRowsMax: 500,
  sqlBytesMax: 32 * 1024,
  describeBytesMax: 16 * 1024,
  describeColumnsMax: 50,
  sampleValues: 3,
  sampleChars: 40,
  pageSize: 1024,
  chartMaxMarks: 10_000,
  showTableRowsMax: 1_000_000,
  sqlTimeoutMs: 60_000,
  sheetCardsMax: 200,
} as const;

export type DataErrorCode =
  | "invalid_input"
  | "source_not_found"
  | "source_unsupported"
  | "sql_error"
  | "write_refused"
  | "table_not_found"
  | "spec_invalid"
  | "card_not_found"
  | "output_too_large"
  | "timeout"
  | "cancelled"
  | "engine_unavailable";

export interface DataError {
  code: DataErrorCode;
  message: string;
  sql?: string;
  line?: number;
  hint?: string;
  retryable?: boolean;
  candidates?: string[];
}

export interface DataColumn {
  name: string;
  type: string;
  nullPct?: number;
  approxUnique?: number;
  min?: string | null;
  max?: string | null;
  sample?: string[];
}

export interface DataTable {
  name: string;
  sqlName?: string;
  rowCount: number;
  columns: DataColumn[];
}

export interface DataSource {
  name: string;
  sqlName?: string;
  kind:
    | "csv"
    | "parquet"
    | "json"
    | "xlsx"
    | "folder"
    | "url"
    | "postgres"
    | "mysql"
    | "sqlite"
    | "gsheet"
    | "connector"
    | "sql";
  source: string;
  options?: Record<string, string | number | boolean>;
  rowCount: number;
  columns: DataColumn[];
  loadedAt: string;
}

export interface DataChartSpec {
  type: "bar" | "line" | "area" | "scatter" | "histogram" | "pie" | "heatmap";
  x: string;
  y?: string;
  color?: string;
  agg?: "count" | "sum" | "avg" | "min" | "max" | "median";
  sort?: "x" | "-x" | "y" | "-y";
  limit?: number;
  stack?: boolean;
  timeUnit?: "hour" | "day" | "week" | "month" | "quarter" | "year";
  bins?: number;
  size?: string;
}

export interface DataReduction {
  method: "group" | "bins" | "topN" | "timeBucket" | "m4" | "sample" | "none";
  inputRows: number;
  outputRows: number;
  note?: string;
}

export type DataCardKind = "table" | "chart" | "text";

export interface DataCard {
  id: string;
  kind: DataCardKind;
  title: string;
  sql?: string;
  result?: string | null;
  columns?: DataColumn[];
  rowCount?: number;
  truncated?: boolean;
  chart?: DataChartSpec;
  vegaLite?: Record<string, unknown>;
  reduction?: DataReduction;
  text?: string;
  status: "running" | "ready" | "failed";
  error?: DataError;
  by: "bot" | "person";
  pinned?: boolean;
  createdAt: string;
  updatedAt: string;
  elapsedMs?: number;
}

export interface DataSheet {
  version: 1;
  agentId: number;
  cards: DataCard[];
  sources: DataSource[];
  updatedAt: string;
}

export interface DataSheetResponse {
  agent_id: number;
  sheet: DataSheet;
  tables: DataTable[];
}

export interface DataPageRequest {
  table?: string;
  cardId?: string;
  offset: number;
  limit: number;
  sort?: { column: string; direction: "asc" | "desc" };
  filter?: string;
  filterColumn?: string;
}

export interface DataPage {
  columns: DataColumn[];
  rows: Array<Array<string | number | boolean | null>>;
  rowCount: number;
  offset: number;
}

export interface DataRunRequest {
  sql: string;
  cardId?: string;
  title?: string;
  chart?: DataChartSpec;
  vegaLite?: Record<string, unknown>;
  live?: boolean;
}

export interface DataRunResponse {
  card: DataCard;
  sheet: DataSheet;
  result: {
    id: string;
    sheet: Array<{ id: string; title: string; kind: DataCardKind }>;
    rowCount: number;
    truncated?: boolean;
    reduction?: DataReduction;
    warnings: string[];
    elapsedMs: number;
  };
}

export interface DataColumnStats {
  table: string;
  rowCount: number;
  columns: DataColumn[];
}

export interface DataHistogram {
  table: string;
  column: string;
  bins: Array<{ label: string; count: number }>;
}

export type DataExportFormat = "csv" | "parquet" | "xlsx" | "png" | "svg";

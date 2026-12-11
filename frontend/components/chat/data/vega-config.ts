export type VegaTheme = "light" | "dark";

export const VEGA_FONT =
  '"Inter", -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif';

export const VEGA_CATEGORY_RANGE: readonly string[] = [
  "#3b82f6",
  "#ea580c",
  "#059669",
  "#c026d3",
  "#a16207",
  "#8b5cf6",
  "#0d9488",
  "#e11d48",
  "#4d7c0f",
  "#6b7280",
];

const INK = {
  dark: { text: "#fcfcfc", muted: "#a3a3a3", hairline: "#333333", surface: "#111111" },
  light: { text: "#1a1a18", muted: "#6b6559", hairline: "#c8bda8", surface: "#fbf8f2" },
} as const;

export function vegaConfig(theme: VegaTheme): Record<string, unknown> {
  const ink = INK[theme];
  const text = {
    font: VEGA_FONT,
    labelFont: VEGA_FONT,
    titleFont: VEGA_FONT,
    labelFontSize: 11,
    titleFontSize: 11,
    titleFontWeight: 500,
  };
  return {
    background: "transparent",
    font: VEGA_FONT,
    padding: 8,
    view: { stroke: null },
    title: {
      color: ink.text,
      subtitleColor: ink.muted,
      font: VEGA_FONT,
      fontSize: 13,
      fontWeight: 600,
      anchor: "start",
      offset: 12,
    },
    axis: {
      ...text,
      labelColor: ink.muted,
      titleColor: ink.muted,
      titlePadding: 8,
      labelPadding: 6,
      domainColor: ink.hairline,
      domainWidth: 1,
      tickColor: ink.hairline,
      tickSize: 4,
      gridColor: ink.hairline,
      gridWidth: 1,
      gridOpacity: 0.6,
    },
    axisX: { grid: false },
    axisY: { grid: true, domain: false, ticks: false },
    legend: {
      ...text,
      labelColor: ink.muted,
      titleColor: ink.muted,
      symbolSize: 60,
      symbolType: "circle",
      labelLimit: 140,
      padding: 0,
      rowPadding: 2,
      columnPadding: 8,
      offset: 12,
    },
    range: {
      category: [...VEGA_CATEGORY_RANGE],
      heatmap: { scheme: theme === "dark" ? "viridis" : "blues" },
      ramp: { scheme: theme === "dark" ? "viridis" : "blues" },
    },
    mark: { color: VEGA_CATEGORY_RANGE[0] },
    line: { strokeWidth: 2, strokeJoin: "round", strokeCap: "round" },
    area: { opacity: 0.75, line: false },
    point: { filled: true, size: 36, opacity: 0.8 },
    circle: { size: 36, opacity: 0.8 },
    arc: { stroke: ink.surface, strokeWidth: 1 },
    rect: { stroke: ink.surface, strokeWidth: 1 },
    text: { color: ink.text, font: VEGA_FONT },
    scale: { bandPaddingInner: 0.25 },
  };
}

"use client";

import {
  AlertTriangle,
  AlignCenter,
  AlignJustify,
  AlignLeft,
  AlignRight,
  Bold,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  CopyPlus,
  Eraser,
  FileText,
  GitBranch,
  Highlighter,
  Hand,
  History,
  Image as ImageIcon,
  Lock,
  Map,
  Minus,
  MousePointer2,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Scan,
  Search,
  ShieldAlert,
  Sparkles,
  StickyNote,
  Trash2,
  Type,
  Unlock,
  X,
  Layers,
  CalendarClock,
  MousePointerClick,
  Webhook,
  MessageSquare,
  Zap,
} from "lucide-react";
import React, {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  api,
  type Agent,
  type Engine,
  type Workflow,
  type WorkflowRun,
  type WorkflowStep,
} from "@/lib/api";
import {
  addStepEdge,
  buildWorkflowModelGroups,
  buildWorkflowRunInput,
  decodeWorkflowModelKey,
  defaultWorkflowModelSelection,
  deriveWorkflowExecutionUiState,
  flattenWorkflowModelOptions,
  getIncomingStepEdges,
  getStepEdges,
  hasStepConnection,
  isLegacyConditionStep,
  isWorkflowRunActive,
  pruneStepTargets,
  remapCopiedStepEdges,
  removeStepEdge,
  resolveWorkflowStepModel,
  workflowInputKeys,
  workflowPortCenterOffset,
  type ResolvedWorkflowStepModel,
} from "@/lib/workflow-canvas";
import { cn } from "@/lib/cn";
import { Select, type SelectGroup, type SelectOption } from "@/components/ui/Select";

export interface WorkflowCanvasProps {
  workflow: Workflow;
  workflows: Workflow[];
  agents: Agent[];
  engines: Engine[];
  runs: WorkflowRun[];
  onSelectWorkflow: (id: number) => void;
  onCreateWorkflow: () => void;
  onUpdateWorkflow: (updated: Partial<Workflow>) => Promise<void>;
  onSaveWorkflow: () => Promise<boolean>;
  onRunWorkflow: (input: Record<string, unknown>) => Promise<WorkflowRun>;
  isSaving: boolean;
  hasPendingChanges: boolean;
  saveError: string | null;
  onRetrySave: () => void;
  onRefreshRuns: () => Promise<void>;
}

type ToolMode = "select" | "pan" | "draw" | "note" | "shape" | "text" | "search";
export type ShapeKind = "rectangle" | "circle" | "diamond" | "triangle" | "inverted" | "oval" | "star";

export interface NodeSizeLimits {
  defaultWidth: number;
  defaultHeight?: number;
  minWidth: number;
  maxWidth: number;
  minHeight?: number;
  maxHeight?: number;
  resizable: boolean;
}

export const NODE_SIZE_CONFIG: Record<string, NodeSizeLimits> = {
  trigger: {
    defaultWidth: 280,
    defaultHeight: 260,
    minWidth: 250,
    maxWidth: 480,
    minHeight: 160,
    maxHeight: 760,
    resizable: true,
  },
  llm: {
    defaultWidth: 350,
    defaultHeight: 380,
    minWidth: 320,
    maxWidth: 720,
    minHeight: 260,
    maxHeight: 850,
    resizable: true,
  },
  agent: {
    defaultWidth: 350,
    defaultHeight: 380,
    minWidth: 320,
    maxWidth: 720,
    minHeight: 260,
    maxHeight: 850,
    resizable: true,
  },
  action: {
    defaultWidth: 350,
    defaultHeight: 380,
    minWidth: 300,
    maxWidth: 640,
    minHeight: 260,
    maxHeight: 650,
    resizable: true,
  },
  condition: {
    defaultWidth: 300,
    defaultHeight: 256,
    minWidth: 280,
    maxWidth: 540,
    minHeight: 256,
    maxHeight: 540,
    resizable: true,
  },
  approval: {
    defaultWidth: 300,
    defaultHeight: 300,
    minWidth: 280,
    maxWidth: 540,
    minHeight: 250,
    maxHeight: 500,
    resizable: true,
  },
  note: {
    defaultWidth: 240,
    defaultHeight: 240,
    minWidth: 160,
    maxWidth: 480,
    minHeight: 120,
    maxHeight: 480,
    resizable: true,
  },
  shape: {
    defaultWidth: 208,
    defaultHeight: 128,
    minWidth: 48,
    maxWidth: 960,
    minHeight: 48,
    maxHeight: 960,
    resizable: true,
  },
  section: {
    defaultWidth: 500,
    defaultHeight: 340,
    minWidth: 260,
    maxWidth: 1600,
    minHeight: 180,
    maxHeight: 1200,
    resizable: true,
  },
  text: {
    defaultWidth: 280,
    defaultHeight: 70,
    minWidth: 160,
    maxWidth: 800,
    minHeight: 40,
    maxHeight: 400,
    resizable: true,
  },
  end: {
    defaultWidth: 280,
    defaultHeight: 320,
    minWidth: 240,
    maxWidth: 360,
    minHeight: 220,
    maxHeight: 420,
    resizable: true,
  },
};

interface ResizingNodeState {
  stepId: string;
  handle: "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";
  startPointerX: number;
  startPointerY: number;
  startX: number;
  startY: number;
  startWidth: number;
  startHeight: number;
  minWidth: number;
  maxWidth: number;
  minHeight: number;
  maxHeight: number;
}

interface DraggingConnection {
  fromStepId: string;
  fromPort: "out" | "true" | "false" | "approve" | "reject";
  fromDirection?: "output" | "input";
  targetInputPort?: "text" | "image" | "file";
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
  pointerStartX: number;
  pointerStartY: number;
  moved: boolean;
  snappedTargetId: string | null;
  snappedInputPort?: "text" | "image" | "file";
  snappedOutputPort?: "out" | "true" | "false" | "approve" | "reject";
  validationResult?: ConnectionValidationResult;
}

export type WorkflowPortType = "text" | "image" | "file";

export interface ConnectionValidationResult {
  valid: boolean;
  error?: string;
  sourceType: WorkflowPortType;
  targetType: WorkflowPortType;
}

export function getOutputPortDataType(
  _step: WorkflowStep,
  _port: "out" | "true" | "false" | "approve" | "reject"
): WorkflowPortType {
  void _step;
  void _port;
  // Trigger, LLM, Agent, Action, Condition, and Approval output text data
  return "text";
}

export function getInputPortDataType(
  _step: WorkflowStep,
  port: "text" | "image" | "file"
): WorkflowPortType {
  return port;
}

export function getOutputPortLabel(
  port: "out" | "true" | "false" | "approve" | "reject"
): string {
  if (port === "true") return "True";
  if (port === "false") return "False";
  if (port === "approve") return "Approve";
  if (port === "reject") return "Reject";
  return "Text";
}

export function validateConnection(
  sourceId: string,
  sourcePort: "out" | "true" | "false" | "approve" | "reject",
  targetId: string,
  targetInputPort: "text" | "image" | "file",
  steps: WorkflowStep[]
): ConnectionValidationResult {
  const sourceStep = steps.find((s) => s.id === sourceId);
  const targetStep = steps.find((s) => s.id === targetId);

  const sourceType = sourceStep ? getOutputPortDataType(sourceStep, sourcePort) : "text";
  const targetType = targetStep ? getInputPortDataType(targetStep, targetInputPort) : targetInputPort;

  if (!sourceStep || !targetStep) {
    return {
      valid: false,
      error: "Both connected nodes must still exist",
      sourceType,
      targetType,
    };
  }

  // 1. Self connection limitation
  if (sourceId === targetId) {
    return {
      valid: false,
      error: "Cannot connect node to itself",
      sourceType,
      targetType,
    };
  }

  // 2. Already connected (multiple targets per output and multiple sources per input are allowed,
  // but an identical source+port -> target+input-port edge cannot be duplicated).
  if (hasStepConnection(steps, sourceId, sourcePort, targetId, targetInputPort)) {
    return {
      valid: false,
      error: "Already connected",
      sourceType,
      targetType,
    };
  }

  // 3. Data type compatibility limitation ("Gives text, not image", etc.)
  if (sourceType !== targetType) {
    return {
      valid: false,
      error: `Gives ${sourceType}, not ${targetType}`,
      sourceType,
      targetType,
    };
  }

  return {
    valid: true,
    sourceType,
    targetType,
  };
}

interface FreehandStroke {
  id: string;
  points: Array<{ x: number; y: number }>;
  color: string;
  mode?: "pen" | "marker";
}

function strokeIsNearPoint(stroke: FreehandStroke, x: number, y: number, radius: number): boolean {
  const allowance = radius + (stroke.mode === "marker" ? 7 : 1.5);
  const within = (point: { x: number; y: number }) => Math.hypot(point.x - x, point.y - y) <= allowance;
  if (stroke.points.some(within)) return true;
  for (let index = 1; index < stroke.points.length; index += 1) {
    const start = stroke.points[index - 1];
    const end = stroke.points[index];
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const lengthSquared = dx * dx + dy * dy;
    const t = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1, ((x - start.x) * dx + (y - start.y) * dy) / lengthSquared));
    if (Math.hypot(x - (start.x + t * dx), y - (start.y + t * dy)) <= allowance) return true;
  }
  return false;
}

interface SelectedWire {
  fromStepId: string;
  toStepId: string;
  port: "out" | "true" | "false" | "approve" | "reject";
  targetPort?: "text" | "image" | "file";
}

export const SHAPE_DEFAULT_SIZES: Record<ShapeKind, { width: number; height: number }> = {
  rectangle: { width: 208, height: 128 },
  circle: { width: 144, height: 144 },
  diamond: { width: 160, height: 160 },
  triangle: { width: 160, height: 144 },
  inverted: { width: 160, height: 144 },
  oval: { width: 208, height: 128 },
  star: { width: 160, height: 152 },
};

export type NoteTone = "yellow" | "orange" | "red" | "pink" | "blue" | "teal" | "green";
export type NoteInk = "ink" | NoteTone;
export type NoteFont = "sans" | "mono";
export type NoteSize = "lg" | "2xl" | "3xl" | "display";
export type NoteAlign = "start" | "center" | "end" | "justify";

export const NOTE_TONE_CONFIG: Record<NoteTone, { label: string; cssVar: string }> = {
  yellow: { label: "Yellow", cssVar: "var(--wf-file-yellow)" },
  orange: { label: "Orange", cssVar: "var(--wf-file-orange)" },
  red: { label: "Red", cssVar: "var(--wf-file-red)" },
  pink: { label: "Pink", cssVar: "var(--wf-file-pink)" },
  blue: { label: "Blue", cssVar: "var(--wf-file-blue)" },
  teal: { label: "Teal", cssVar: "var(--wf-file-teal)" },
  green: { label: "Green", cssVar: "var(--wf-file-green)" },
};

export const NOTE_TONES: readonly { value: NoteTone; label: string }[] = [
  { value: "yellow", label: "Yellow" },
  { value: "orange", label: "Orange" },
  { value: "red", label: "Red" },
  { value: "pink", label: "Pink" },
  { value: "blue", label: "Blue" },
  { value: "teal", label: "Teal" },
  { value: "green", label: "Green" },
];

export const NOTE_INK_OPTIONS: readonly { value: NoteInk; label: string }[] = [
  { value: "ink", label: "Default" },
  ...NOTE_TONES,
];

export const NOTE_FONT_OPTIONS: readonly { value: NoteFont; label: string }[] = [
  { value: "sans", label: "Sans" },
  { value: "mono", label: "Mono" },
];

export const NOTE_SIZE_OPTIONS: readonly { value: NoteSize; label: string; pixels: number }[] = [
  { value: "lg", label: "Small", pixels: 14 },
  { value: "2xl", label: "Medium", pixels: 18 },
  { value: "3xl", label: "Large", pixels: 24 },
  { value: "display", label: "Extra large", pixels: 32 },
];

export const NOTE_ALIGN_OPTIONS: readonly { value: NoteAlign; label: string }[] = [
  { value: "start", label: "Left" },
  { value: "center", label: "Center" },
  { value: "end", label: "Right" },
  { value: "justify", label: "Justify" },
];

export function normalizeNoteTone(tone?: string | null): NoteTone {
  if (tone && tone in NOTE_TONE_CONFIG) return tone as NoteTone;
  return "yellow";
}

export function noteToneVar(tone?: string | null): string {
  return NOTE_TONE_CONFIG[normalizeNoteTone(tone)].cssVar;
}

export function normalizeNoteInk(ink?: string | null): NoteInk {
  if (!ink || ink === "ink") return "ink";
  if (ink in NOTE_TONE_CONFIG) return ink as NoteTone;
  const legacyHex: Record<string, NoteInk> = {
    "#18181b": "ink",
    "#713f12": "ink",
    "#7c2d12": "ink",
    "#881337": "ink",
    "#831843": "ink",
    "#1e3a8a": "ink",
    "#134e4a": "ink",
    "#14532d": "ink",
    "#d97706": "yellow",
    "#ea580c": "orange",
    "#dc2626": "red",
    "#db2777": "pink",
    "#2563eb": "blue",
    "#0d9488": "teal",
    "#16a34a": "green",
  };
  return legacyHex[ink.toLowerCase()] ?? "ink";
}

export function resolveNoteInkColor(ink?: string | null): string {
  const normalized = normalizeNoteInk(ink);
  if (normalized === "ink") return "var(--wf-paper-text)";
  return `color-mix(in srgb, ${NOTE_TONE_CONFIG[normalized].cssVar} 62%, var(--wf-paper-text))`;
}

export function normalizeNoteFont(font?: string | null): NoteFont {
  return font === "mono" ? "mono" : "sans";
}

export function normalizeNoteSize(size?: string | number | null): NoteSize {
  if (size === "lg" || size === "2xl" || size === "3xl" || size === "display") return size;
  const numeric = typeof size === "number" ? size : Number(size);
  if (numeric === 14 || numeric === 15) return "lg";
  if (numeric === 24) return "3xl";
  if (numeric === 32) return "display";
  return "2xl";
}

export function normalizeNoteAlign(align?: string | null): NoteAlign {
  if (align === "left" || align === "start") return "start";
  if (align === "right" || align === "end") return "end";
  if (align === "center") return "center";
  if (align === "justify") return "justify";
  return "start";
}

export function resolveCanvasInk(color?: string): string {
  if (!color || color === "ink" || color.toLowerCase() === "#ffffff") {
    return "var(--ink)";
  }
  return color;
}

export const CANVAS_COLOR_PALETTE: { name: string; hex: string; label: string }[] = [
  { name: "ink", hex: "#ffffff", label: "Ink" },
  { name: "orange", hex: "#ff9412", label: "Orange" },
  { name: "peach", hex: "#f0a06a", label: "Peach" },
  { name: "red", hex: "#fd2f3b", label: "Red" },
  { name: "pink", hex: "#d98ac9", label: "Pink" },
  { name: "blue", hex: "#74b9ff", label: "Blue" },
  { name: "teal", hex: "#6bc7d9", label: "Teal" },
  { name: "green", hex: "#31cf76", label: "Green" },
];

const STAR_POINTS = Array.from({ length: 10 }, (_, index) => {
  const reach = index % 2 === 0 ? 1 : 0.4;
  const angle = -Math.PI / 2 + (index * Math.PI) / 5;
  return `${(50 + 50 * reach * Math.cos(angle)).toFixed(1)},${(55 + 55 * reach * Math.sin(angle)).toFixed(1)}`;
}).join(" ");

const SHAPE_POLYGONS: Partial<Record<ShapeKind, string>> = {
  diamond: "50,0 100,50 50,100 0,50",
  triangle: "50,0 100,100 0,100",
  inverted: "0,0 100,0 50,100",
  star: STAR_POINTS,
};

function ShapeSurfaceSvg({
  shape,
  color = "#ffffff",
  width,
  height,
  dashed,
}: {
  shape: ShapeKind;
  color?: string;
  width: number;
  height: number;
  dashed?: boolean;
}) {
  const poly = SHAPE_POLYGONS[shape];
  const strokeColor = resolveCanvasInk(color);

  if (poly) {
    return (
      <svg
        width={width}
        height={height}
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        className="absolute inset-0 w-full h-full pointer-events-none overflow-visible drop-shadow-md"
      >
        <polygon
          points={poly}
          fill="color-mix(in srgb, var(--ink) 6%, transparent)"
          stroke={strokeColor}
          strokeWidth="2.5"
          strokeLinejoin="round"
          strokeDasharray={dashed ? "6 6" : undefined}
          vectorEffect="non-scaling-stroke"
        />
      </svg>
    );
  }

  if (shape === "circle") {
    return (
      <div
        className={cn(
          "absolute inset-0 rounded-full border-2 transition-all drop-shadow-md",
          dashed && "border-dashed"
        )}
        style={{
          borderColor: strokeColor,
          backgroundColor: "color-mix(in srgb, var(--ink) 6%, transparent)",
        }}
      />
    );
  }

  if (shape === "oval") {
    return (
      <div
        className={cn(
          "absolute inset-0 rounded-full border-2 transition-all drop-shadow-md",
          dashed && "border-dashed"
        )}
        style={{
          borderColor: strokeColor,
          backgroundColor: "color-mix(in srgb, var(--ink) 6%, transparent)",
        }}
      />
    );
  }

  return (
    <div
      className={cn(
        "absolute inset-0 rounded-2xl border-2 transition-all drop-shadow-md",
        dashed && "border-dashed"
      )}
      style={{
        borderColor: strokeColor,
        backgroundColor: "color-mix(in srgb, var(--ink) 6%, transparent)",
      }}
    />
  );
}

function DrawArt({ color = "#ffffff", eraser = false }: { color?: string; eraser?: boolean }) {
  if (eraser) {
    return (
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        className="transition-transform group-hover:scale-110"
        aria-hidden="true"
      >
        <path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21" />
        <path d="M22 21H7" />
        <path d="m5 11 9 9" />
      </svg>
    );
  }
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      className="transition-transform group-hover:scale-110"
      aria-hidden="true"
    >
      <polygon points="12,2 15.5,8 8.5,8" fill="#f59e0b" />
      <polygon points="12,2 13.5,4.5 10.5,4.5" fill="var(--ink)" />
      <rect x="8.5" y="8" width="7" height="14" rx="0.5" fill={resolveCanvasInk(color)} stroke="var(--line)" strokeWidth="0.6" />
      <rect x="10.8" y="8" width="2.4" height="14" fill="rgba(0,0,0,0.15)" />
    </svg>
  );
}

function StickyArt({ tone = "yellow" }: { tone?: NoteTone | string }) {
  const gradId = useId().replace(/:/g, "");
  const artColor = noteToneVar(tone);
  const notePath = "M14 9h24a2 2 0 0 1 2 2v18l-9 9H14a2 2 0 0 1-2-2V15a2 2 0 0 1 2-2z";
  return (
    <svg
      className="workflow-dock-note-art"
      viewBox="0 6 52 56"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={`${gradId}-fill`} x1="0" y1="0" x2="1" y2="1">
          <stop stopColor={`color-mix(in srgb, ${artColor} 58%, #f0f0f0)`} offset="0" />
          <stop stopColor={artColor} offset="0.72" />
        </linearGradient>
        <linearGradient id={`${gradId}-edge`} x1="0" y1="0" x2="1" y2="1">
          <stop stopColor="rgba(255,255,255,0.45)" offset="0" />
          <stop stopColor="rgba(255,255,255,0)" offset="0.6" />
        </linearGradient>
      </defs>
      <g className="workflow-art-layer" data-layer="back">
        <rect
          x="12"
          y="11"
          width="28"
          height="28"
          rx="2"
          fill={`color-mix(in srgb, ${artColor} 45%, var(--bg-raised))`}
        />
      </g>
      <g className="workflow-art-layer" data-layer="middle">
        <rect
          x="12"
          y="10"
          width="28"
          height="28"
          rx="2"
          fill={`color-mix(in srgb, ${artColor} 70%, var(--bg-raised))`}
        />
      </g>
      <g className="workflow-art-layer" data-layer="front">
        <path d={notePath} fill={`url(#${gradId}-fill)`} />
        <path d={notePath} fill="none" stroke={`url(#${gradId}-edge)`} strokeWidth="1" />
        <path
          d="M40 29l-9 9c.6-3.6 1.5-5.6 2.9-6.6 1.4-1.1 3.3-1.8 6.1-2.4z"
          fill={`color-mix(in srgb, ${artColor} 72%, #141414)`}
          opacity="0.35"
        />
      </g>
    </svg>
  );
}

function ShapesArt({
  shape = "rectangle",
  color = "#ffffff",
}: {
  shape?: string;
  color?: string;
}) {
  void shape;
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 48 48"
      className="transition-transform group-hover:scale-110"
      aria-hidden="true"
    >
      <rect fill="#52525b" x="6" y="14" width="22" height="22" rx="4" />
      <circle fill="#71717a" cx="34" cy="28" r="10" />
      <rect
        fill={resolveCanvasInk(color)}
        x="16"
        y="8"
        width="22"
        height="22"
        rx="4"
        stroke="var(--line)"
        strokeWidth="1.5"
      />
    </svg>
  );
}

function ShapeGlyph({ shape, size = 18 }: { shape: ShapeKind; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
      {shape === "rectangle" && <rect x="3" y="3" width="18" height="18" rx="3" />}
      {shape === "circle" && <circle cx="12" cy="12" r="9" />}
      {shape === "diamond" && <polygon points="12,2 22,12 12,22 2,12" />}
      {shape === "triangle" && <polygon points="12,3 22,21 2,21" />}
      {shape === "inverted" && <polygon points="2,3 22,3 12,21" />}
      {shape === "oval" && <rect x="2" y="6" width="20" height="12" rx="6" />}
      {shape === "star" && <polygon points="12,2 15,9 22,9 17,14 19,21 12,17 5,21 7,14 2,9 9,9" />}
    </svg>
  );
}

export function WorkflowCanvas({
  workflow,
  workflows,
  agents,
  engines,
  runs,
  onSelectWorkflow,
  onCreateWorkflow,
  onUpdateWorkflow,
  onSaveWorkflow,
  onRunWorkflow,
  isSaving,
  hasPendingChanges,
  saveError,
  onRetrySave,
  onRefreshRuns,
}: WorkflowCanvasProps) {
  const canvasGridId = useId().replace(/:/g, "");
  // Canvas viewport navigation
  const [pan, setPan] = useState({ x: 140, y: 80 });
  const [zoom, setZoom] = useState(0.85);
  const canvasGridLevel = Math.max(0, Math.ceil(Math.log2(1 / zoom) - 1e-9));
  const canvasGridStep = 20 * (2 ** canvasGridLevel) * zoom;
  const canvasGridQuarter = canvasGridStep / 4;
  const canvasGridOpacityT = Math.max(0, Math.min(1, (canvasGridStep / 2 - (40 / 3)) / (20 - (40 / 3))));
  const canvasGridMinorOpacity = canvasGridLevel === 0 ? 0 : canvasGridOpacityT * canvasGridOpacityT * (3 - 2 * canvasGridOpacityT);
  const wrapCanvasGrid = (value: number) => ((value - canvasGridQuarter) % canvasGridStep + canvasGridStep) % canvasGridStep;
  const [tool, setTool] = useState<ToolMode>("select");
  const [isPanning, setIsPanning] = useState(false);
  const panStartRef = useRef({ x: 0, y: 0, panX: 140, panY: 80 });

  // High-performance local node positions map
  const [nodePositions, setNodePositions] = useState<Record<string, { x: number; y: number }>>({});
  const nodePositionsRef = useRef<Record<string, { x: number; y: number }>>({});

  // High-performance dynamic node sizes map
  const [nodeSizes, setNodeSizes] = useState<Record<string, { width: number; height?: number }>>({});
  const nodeSizesRef = useRef<Record<string, { width: number; height?: number }>>({});
  const [resizingNode, setResizingNode] = useState<ResizingNodeState | null>(null);
  const hasResizedNodeRef = useRef(false);

  // Trigger node popover menus
  const [activeTriggerMenuStepId, setActiveTriggerMenuStepId] = useState<string | null>(null);
  const [activeChipMenu, setActiveChipMenu] = useState<{ stepId: string; type: "kind" | "days" | "hours" } | null>(null);
  const [issuedWebhook, setIssuedWebhook] = useState<{ workflowId: number; stepId: string; url: string; secret: string } | null>(null);
  const [copiedWebhookField, setCopiedWebhookField] = useState<string | null>(null);

  useEffect(() => {
    setIssuedWebhook(null);
    setCopiedWebhookField(null);
  }, [workflow.id]);

  // Canvas steps directly from workflow model (no auto-resurrection on delete, with wire sanitization)
  const effectiveSteps = useMemo(() => {
    const rawSteps = workflow.steps || [];
    const nonTargetIds = new Set(
      rawSteps
        .filter((s) => s.type === "note" || s.type === "shape" || s.type === "section" || s.type === "text")
        .map((s) => s.id)
    );
    return pruneStepTargets(rawSteps, nonTargetIds);
  }, [workflow.steps]);

  const runInputKeys = useMemo(() => {
    return workflowInputKeys(workflow.steps || []);
  }, [workflow.steps]);
  const canRunWorkflow = effectiveSteps.some((step) =>
    step.type === "trigger" || step.type === "llm" || step.type === "agent" || step.type === "action" ||
    step.type === "condition" || step.type === "approval" || step.type === "end"
  );

  const openRunDialog = useCallback(() => {
    setRunInput((current) => Object.fromEntries(
      runInputKeys.map((key) => [key, current[key] || ""])
    ));
    setShowRunDialog(true);
  }, [runInputKeys]);

  // Exact port Y offset matching each trigger card height
  const getTriggerPortOffsetY = useCallback((step: WorkflowStep): number => {
    const t = step.trigger_type || "manual";
    if (t === "manual") return 54;
    if (t === "webhook") return 110;
    if (t === "message") return 72;
    if (t === "schedule") {
      if (step.schedule_kind === "cron") return 72;
      return 92;
    }
    return 75;
  }, []);

  // Exact port Y offset for target input ports (matching benchmark stacked ports)
  const getInputPortOffsetY = useCallback(
    (step: WorkflowStep, portType: "text" | "image" | "file" = "text"): number => {
      if (step.type === "llm" || step.type === "agent" || step.type === "action") {
        if (portType === "image") return 82;
        if (portType === "file") return 116;
        return 48; // text
      }
      return 48;
    },
    []
  );

  // Exact port Y offset for source output ports (matching benchmark right ports)
  const getOutputPortOffsetY = useCallback(
    (step: WorkflowStep, port: "out" | "true" | "false" | "approve" | "reject" = "out"): number => {
      if (step.type === "trigger") {
        return getTriggerPortOffsetY(step);
      }
      if (step.type === "condition") {
        if (!isLegacyConditionStep(step)) {
          return port === "false" ? 192 : 152;
        }
        return port === "false" ? 74 : 46;
      }
      if (step.type === "approval") {
        return port === "false" || port === "reject" ? 74 : 46;
      }
      return 48;
    },
    [getTriggerPortOffsetY]
  );

  // Helper to find an active wire plugged into a specific input port
  const getIncomingWire = useCallback(
    (targetStepId: string, targetPort: "text" | "image" | "file" = "text") => {
      const match = getIncomingStepEdges(effectiveSteps, targetStepId, targetPort)[0];
      return match ? { fromStep: match.fromStep, port: match.port } : null;
    },
    [effectiveSteps]
  );

  // Sync positions from effective steps (including trigger node)
  useEffect(() => {
    const next: Record<string, { x: number; y: number }> = {};
    effectiveSteps.forEach((step, idx) => {
      const existing = nodePositionsRef.current[step.id];
      if (existing) {
        next[step.id] = existing;
      } else {
        const defX = step.x !== undefined ? step.x : step.type === "trigger" ? 60 : 440 + (idx % 3) * 380;
        const defY = step.y !== undefined ? step.y : step.type === "trigger" ? 140 : 140 + Math.floor(idx / 3) * 360;
        next[step.id] = { x: defX, y: defY };
      }
    });
    setNodePositions(next);
    nodePositionsRef.current = next;
  }, [workflow.id, effectiveSteps]);

  // Sync sizes from effective steps or fallback to standard benchmark sizes
  useEffect(() => {
    const next: Record<string, { width: number; height?: number }> = {};
    effectiveSteps.forEach((step) => {
      const existing = nodeSizesRef.current[step.id];
      if (existing) {
        next[step.id] = existing;
      } else {
        const cfg = NODE_SIZE_CONFIG[step.type] || NODE_SIZE_CONFIG.llm;
        next[step.id] = {
          width: step.width ?? cfg.defaultWidth,
          ...(step.height || cfg.defaultHeight ? { height: step.height ?? cfg.defaultHeight } : {}),
        };
      }
    });
    setNodeSizes(next);
    nodeSizesRef.current = next;
  }, [workflow.id, effectiveSteps]);

  // Helper to obtain current size & config for a node
  const getNodeSize = useCallback(
    (step: WorkflowStep) => {
      const local = nodeSizes[step.id];
      const cfg = NODE_SIZE_CONFIG[step.type] || NODE_SIZE_CONFIG.llm;
      const width = local?.width ?? step.width ?? cfg.defaultWidth;
      const height = local?.height ?? step.height ?? cfg.defaultHeight;
      return { width, height, cfg };
    },
    [nodeSizes]
  );

  // Initiate bottom-right corner resize gesture
  const handleResizePointerDown = (
    e: React.PointerEvent,
    stepId: string,
    cfg: NodeSizeLimits,
    currentWidth: number,
    currentHeight: number | undefined,
    handle: ResizingNodeState["handle"]
  ) => {
    e.stopPropagation();
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);

    const cardEl = (e.currentTarget as HTMLElement).closest(".workflow-node") as HTMLElement | null;
    const startH = currentHeight ?? (cardEl ? cardEl.offsetHeight : cfg.defaultHeight ?? 300);
    const pos = nodePositionsRef.current[stepId] || nodePositions[stepId] || { x: 420, y: 140 };
    setSelectedNodeId(stepId);
    setSelectedNodeIds([stepId]);

    setResizingNode({
      stepId,
      handle,
      startPointerX: e.clientX,
      startPointerY: e.clientY,
      startX: pos.x,
      startY: pos.y,
      startWidth: currentWidth,
      startHeight: startH,
      minWidth: cfg.minWidth,
      maxWidth: cfg.maxWidth,
      minHeight: cfg.minHeight ?? 140,
      maxHeight: cfg.maxHeight ?? 900,
    });
    hasResizedNodeRef.current = false;
  };

  // Node selection & dragging
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [draggingNodeId, setDraggingNodeId] = useState<string | null>(null);
  const nodeDragCleanupRef = useRef<(() => void) | null>(null);
  const marqueeStartRef = useRef<{ x: number; y: number; base: string[] } | null>(null);
  const [marquee, setMarquee] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const [lockedNodes, setLockedNodes] = useState<Set<string>>(new Set());
  useEffect(() => {
    nodeDragCleanupRef.current?.();
    setSelectedNodeId(null);
    setSelectedNodeIds([]);
    setHoveredNodeId(null);
    setLockedNodes(new Set());
    setDraggingNodeId(null);
    setResizingNode(null);
  }, [workflow.id]);
  useEffect(() => () => nodeDragCleanupRef.current?.(), []);

  // Connection wire dragging & selection
  const [draggingWire, setDraggingWire] = useState<DraggingConnection | null>(null);
  const [wireDropMenu, setWireDropMenu] = useState<{
    left: number;
    top: number;
    worldX: number;
    worldY: number;
    fromStepId: string;
    fromPort: DraggingConnection["fromPort"];
  } | null>(null);
  const [wireDropSearch, setWireDropSearch] = useState("");
  useEffect(() => {
    setWireDropMenu(null);
    setWireDropSearch("");
  }, [workflow.id]);
  useEffect(() => {
    if (!wireDropMenu) return;
    const dismissOnOutsidePress = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest(".wire-drop-menu")) return;
      setWireDropMenu(null);
      setWireDropSearch("");
    };
    document.addEventListener("pointerdown", dismissOnOutsidePress);
    return () => document.removeEventListener("pointerdown", dismissOnOutsidePress);
  }, [wireDropMenu]);
  const [hoveredWire, setHoveredWire] = useState<SelectedWire | null>(null);
  const [selectedWire, setSelectedWire] = useState<SelectedWire | null>(null);
  const [wireActionAt, setWireActionAt] = useState<{ key: string; x: number; y: number } | null>(null);
  const handleDeleteSelectionRef = useRef<(stepIds: string[]) => void>(() => {});
  const handleDuplicateSelectionRef = useRef<(stepIds: string[]) => void>(() => {});
  const handleDisconnectWireRef = useRef<
    (
      fromId: string,
      port: "out" | "true" | "false" | "approve" | "reject",
      toId?: string,
      targetPort?: "text" | "image" | "file"
    ) => void
  >(() => {});
  const hoverTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  const handleWirePointerEnter = useCallback((wire: SelectedWire) => {
    if (hoverTimeoutRef.current) {
      clearTimeout(hoverTimeoutRef.current);
      hoverTimeoutRef.current = null;
    }
    setHoveredWire(wire);
  }, []);

  const handleWirePointerLeave = useCallback((e: React.PointerEvent) => {
    const related = e.relatedTarget as HTMLElement | null;
    if (related && related.closest && related.closest(".wire-interactive")) return;
    hoverTimeoutRef.current = setTimeout(() => {
      setHoveredWire(null);
    }, 150);
  }, []);

  // Freehand drawing state
  const [strokes, setStrokes] = useState<FreehandStroke[]>([]);
  const [currentStroke, setCurrentStroke] = useState<FreehandStroke | null>(null);

  // UI Panels & menus
  const [historyDrawerOpen, setHistoryDrawerOpen] = useState(false);
  const [selectedRunId, setSelectedRunId] = useState<number | null>(null);
  const [showAddMenu, setShowAddMenu] = useState(false);
  const [showWorkflowMenu, setShowWorkflowMenu] = useState(false);
  const [canvasContextMenu, setCanvasContextMenu] = useState<{
    left: number;
    top: number;
    worldX: number;
    worldY: number;
    nodeId?: string;
    edge?: {
      fromStepId: string;
      toStepId: string;
      port: DraggingConnection["fromPort"];
      targetPort: "text" | "image" | "file";
    };
  } | null>(null);
  const [copiedNodeIds, setCopiedNodeIds] = useState<string[]>([]);
  useEffect(() => setCopiedNodeIds([]), [workflow.id]);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleInput, setTitleInput] = useState(workflow.name);
  const [expandedSystemPromptStepIds, setExpandedSystemPromptStepIds] = useState<Set<string>>(new Set());
  const [nodeSearch, setNodeSearch] = useState("");
  const [executionNotice, setExecutionNotice] = useState<string | null>(null);

  // Dock & Canvas Tools States
  const [showMinimap, setShowMinimap] = useState(false);
  const [showSearchPalette, setShowSearchPalette] = useState(false);
  const [canvasSearchQuery, setCanvasSearchQuery] = useState("");
  const [pulsingNodeId, setPulsingNodeId] = useState<string | null>(null);
  const [drawMode, setDrawMode] = useState<"pen" | "marker" | "eraser">("pen");
  const [drawColor, setDrawColor] = useState<string>("#ffffff");
  const [activeShapeKind, setActiveShapeKind] = useState<ShapeKind>("rectangle");
  const [activeShapeColor, setActiveShapeColor] = useState<string>("#ffffff");
  const [showShapeColorMenu, setShowShapeColorMenu] = useState(false);
  const [activeNoteTone, setActiveNoteTone] = useState<NoteTone>("yellow");
  const [openNoteMenu, setOpenNoteMenu] = useState<{ id: string; type: "tone" | "ink" | "font" | "size" | "align" } | null>(null);
  const [openShapeMenu, setOpenShapeMenu] = useState<{ id: string; type: "kind" | "color" } | null>(null);
  const [ghostPos, setGhostPos] = useState<{ x: number; y: number } | null>(null);
  const [shapeDragPreview, setShapeDragPreview] = useState<{ x: number; y: number; width: number; height: number } | null>(null);
  const shapePlacementRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startClientX: number;
    startClientY: number;
    endX: number;
    endY: number;
    moved: boolean;
  } | null>(null);

  // Execution states
  const [runningStepId, setRunningStepId] = useState<string | null>(null);
  const [stepOutputs, setStepOutputs] = useState<Record<string, string>>({});
  const [stepErrors, setStepErrors] = useState<Record<string, string>>({});
  const [stepBranches, setStepBranches] = useState<Record<string, "yes" | "no">>({});
  const [copiedStepId, setCopiedStepId] = useState<string | null>(null);
  const [liveRun, setLiveRun] = useState<WorkflowRun | null>(null);
  const [isStartingRun, setIsStartingRun] = useState(false);
  const [showRunDialog, setShowRunDialog] = useState(false);
  const [runInput, setRunInput] = useState<Record<string, string>>({});
  const [isCancellingRun, setIsCancellingRun] = useState(false);
  const trackedActiveRunIdRef = useRef<number | null>(null);
  const executionState = useMemo(
    () => deriveWorkflowExecutionUiState({ isStartingRun, liveRun, runs }),
    [isStartingRun, liveRun, runs],
  );
  const {
    trackedRun,
    isExecuting: isExecutingWorkflow,
    canStop: canStopWorkflowRun,
    activeStepId: activeExecutionStepId,
  } = executionState;
  useEffect(() => {
    setSelectedRunId(null);
    setLiveRun(null);
    setIsStartingRun(false);
    setIsCancellingRun(false);
    setShowRunDialog(false);
    setStepBranches({});
    trackedActiveRunIdRef.current = null;
  }, [workflow.id]);

  // Approval notes
  const [approvalNotes, setApprovalNotes] = useState("");
  const [actionBusy, setActionBusy] = useState(false);

  const containerRef = useRef<HTMLDivElement>(null);

  // Keep floating node controls centered and move them below a node when the
  // centered position would cover another node or leave the canvas viewport.
  useEffect(() => {
    const viewport = containerRef.current;
    if (!viewport) return;
    let frame = 0;
    const updateToolbarSides = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const bounds = viewport.getBoundingClientRect();
        const nodes = [...viewport.querySelectorAll<HTMLElement>("[data-workflow-step-id]")];
        const blockers = [...viewport.querySelectorAll<HTMLElement>(".ui-dock, .canvas-context-menu")];
        const intersects = (a: DOMRect, b: DOMRect) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
        for (const node of nodes) {
          const toolbar = node.querySelector<HTMLElement>(":scope > .workflow-node-toolbar");
          if (!toolbar) continue;
          const nodeBox = node.getBoundingClientRect();
          const barBox = toolbar.getBoundingClientRect();
          const gap = 8;
          const centeredLeft = nodeBox.left + (nodeBox.width - barBox.width) / 2;
          const above = new DOMRect(centeredLeft, nodeBox.top - gap - barBox.height, barBox.width, barBox.height);
          const below = new DOMRect(centeredLeft, nodeBox.bottom + gap, barBox.width, barBox.height);
          const collides = (candidate: DOMRect) =>
            candidate.left < bounds.left || candidate.right > bounds.right || candidate.top < bounds.top || candidate.bottom > bounds.bottom ||
            nodes.some((other) => other !== node && intersects(candidate, other.getBoundingClientRect())) ||
            blockers.some((blocker) => intersects(candidate, blocker.getBoundingClientRect()));
          toolbar.dataset.side = collides(above) && !collides(below) ? "below" : "above";
        }
      });
    };
    updateToolbarSides();
    const observer = new ResizeObserver(updateToolbarSides);
    observer.observe(viewport);
    viewport.querySelectorAll<HTMLElement>("[data-workflow-step-id], .workflow-node-toolbar").forEach((element) => observer.observe(element));
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [effectiveSteps, hoveredNodeId, nodePositions, nodeSizes, pan, selectedNodeId, selectedNodeIds, zoom]);
  const minimapDragRef = useRef<{
    pointerId: number;
    left: number;
    top: number;
    width: number;
    height: number;
    minX: number;
    minY: number;
    scale: number;
    offsetX: number;
    offsetY: number;
    clientW: number;
    clientH: number;
    zoom: number;
  } | null>(null);

  // Reset zoom to 100%
  const handleResetZoom = useCallback(() => {
    const clientW = containerRef.current?.clientWidth || 1000;
    const clientH = containerRef.current?.clientHeight || 700;
    const centerWorldX = (clientW / 2 - pan.x) / zoom;
    const centerWorldY = (clientH / 2 - pan.y) / zoom;
    setPan({
      x: Math.round(clientW / 2 - centerWorldX),
      y: Math.round(clientH / 2 - centerWorldY),
    });
    setZoom(1);
  }, [pan, zoom]);

  // Fit all nodes onto the visible screen with padding
  const handleFitToScreen = useCallback(() => {
    if (effectiveSteps.length === 0) {
      setPan({ x: 0, y: 0 });
      setZoom(1);
      return;
    }

    const clientW = containerRef.current?.clientWidth || 1000;
    const clientH = containerRef.current?.clientHeight || 700;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    effectiveSteps.forEach((st) => {
      const pos = nodePositions[st.id] || { x: 420, y: 140 };
      const { width: w, height: h } = getNodeSize(st);
      if (pos.x < minX) minX = pos.x;
      if (pos.y < minY) minY = pos.y;
      if (pos.x + w > maxX) maxX = pos.x + w;
      if (pos.y + (h || 200) > maxY) maxY = pos.y + (h || 200);
    });

    const boxW = Math.max(100, maxX - minX);
    const boxH = Math.max(100, maxY - minY);
    const padding = 120;

    const scaleX = (clientW - padding * 2) / boxW;
    const scaleY = (clientH - padding * 2) / boxH;
    const targetZoom = Math.min(1.2, Math.max(0.35, Math.min(scaleX, scaleY)));

    const centerX = minX + boxW / 2;
    const centerY = minY + boxH / 2;

    const targetPanX = Math.round(clientW / 2 - centerX * targetZoom);
    const targetPanY = Math.round(clientH / 2 - centerY * targetZoom);

    setZoom(Math.round(targetZoom * 100) / 100);
    setPan({ x: targetPanX, y: targetPanY });
  }, [effectiveSteps, nodePositions, getNodeSize]);

  // Jump to specific node from search palette & trigger pulsing highlight
  const handleJumpToNode = useCallback(
    (stepId: string) => {
      const pos = nodePositions[stepId];
      const targetStep = effectiveSteps.find((s) => s.id === stepId);
      if (pos && targetStep && containerRef.current) {
        const clientW = containerRef.current.clientWidth;
        const clientH = containerRef.current.clientHeight;
        const { width: w, height: h } = getNodeSize(targetStep);
        const targetPanX = Math.round(clientW / 2 - (pos.x + w / 2) * zoom);
        const targetPanY = Math.round(clientH / 2 - (pos.y + (h || 200) / 2) * zoom);
        setPan({ x: targetPanX, y: targetPanY });
        setSelectedNodeId(stepId);
        setPulsingNodeId(stepId);
        setTimeout(() => setPulsingNodeId(null), 2200);
      }
      setShowSearchPalette(false);
    },
    [nodePositions, effectiveSteps, zoom, getNodeSize]
  );

  // Global Keyboard shortcuts matching benchmark design
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target instanceof HTMLElement ? e.target : null;
      const isEditingText = Boolean(target?.matches("input, textarea, select, [contenteditable='true'], [role='textbox']"));
      if (e.key === "Escape") {
        if (isEditingText) target?.blur();
        setCanvasContextMenu(null);
        setShowSearchPalette(false);
        setTool("select");
        setOpenNoteMenu(null);
        setOpenShapeMenu(null);
        setShowShapeColorMenu(false);
        setGhostPos(null);
        setShapeDragPreview(null);
        shapePlacementRef.current = null;
        return;
      }

      if (isEditingText) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setShowSearchPalette(true);
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      const key = e.key.toLowerCase();
      if (key === "v") {
        setTool("select");
        setGhostPos(null);
      } else if (key === "h") {
        setTool("pan");
        setGhostPos(null);
      } else if (key === "p") {
        setTool("draw");
        setDrawMode("pen");
        setGhostPos(null);
      } else if (key === "m") {
        setTool("draw");
        setDrawMode("marker");
        setGhostPos(null);
      } else if (key === "e") {
        setTool("draw");
        setDrawMode("eraser");
      } else if (key === "n") {
        setTool("note");
      } else if (key === "r") {
        setTool("shape");
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [tool]);



  // Sync title
  useEffect(() => {
    setTitleInput(workflow.name);
  }, [workflow.name]);

  // Close note & shape popover menus on outside pointerdown
  useEffect(() => {
    const handleGlobalPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (
        !target.closest(".popover-dropdown") &&
        !target.closest("[data-popover-trigger='true']")
      ) {
        setOpenNoteMenu(null);
        setOpenShapeMenu(null);
        setShowShapeColorMenu(false);
      }
      if (!target.closest(".workflow-add-menu, .workflow-add-trigger")) {
        setShowAddMenu(false);
      }
    };
    window.addEventListener("pointerdown", handleGlobalPointerDown);
    return () => window.removeEventListener("pointerdown", handleGlobalPointerDown);
  }, []);

  // Extract provider-grouped models from engines
  const modelGroups = useMemo(() => buildWorkflowModelGroups(engines), [engines]);
  const modelOptions = useMemo(() => flattenWorkflowModelOptions(modelGroups), [modelGroups]);

  const buildModelSelectOptions = useCallback(
    (stepType: WorkflowStep["type"], resolved: ResolvedWorkflowStepModel): (SelectOption | SelectGroup)[] => {
      const items: (SelectOption | SelectGroup)[] = [];
      if (stepType !== "llm" || resolved.kind === "agent-default") {
        items.push({ value: "", label: stepType === "condition" ? "Auto" : "Agent default" });
      }
      if (resolved.kind === "custom" && !modelGroups.some((g) => g.provider === resolved.provider)) {
        items.push({
          label: resolved.providerLabel,
          options: [{ value: resolved.key, label: `${resolved.label} (custom)` }],
        });
      }
      for (const group of modelGroups) {
        const groupOptions: SelectOption[] = group.options.map((opt) => ({
          value: opt.key,
          label: (
            <div className="flex items-center justify-between gap-3 w-full">
              <span className="truncate">{opt.label}</span>
            </div>
          ),
        }));
        if (resolved.kind === "custom" && resolved.provider === group.provider) {
          groupOptions.unshift({
            value: resolved.key,
            label: `${resolved.label} (custom)`,
          });
        }
        items.push({
          label: group.available ? group.label : `${group.label} · Needs setup`,
          options: groupOptions,
        });
      }
      return items;
    },
    [modelGroups]
  );

  // Live run polling & completion handling
  useEffect(() => {
    if (isStartingRun) {
      return;
    }

    if (isWorkflowRunActive(trackedRun) && trackedRun) {
      trackedActiveRunIdRef.current = trackedRun.id;

      let cancelled = false;
      const pollRun = async () => {
        try {
          const fresh = await api.getWorkflowRun(trackedRun.id);
          if (cancelled) return;
          setLiveRun(fresh);
          if (fresh.step_states) {
            const newOutputs: Record<string, string> = {};
            Object.entries(fresh.step_states).forEach(([sId, state]) => {
              if (state.output) newOutputs[sId] = state.output;
            });
            setStepOutputs(newOutputs);
          }
        } catch {
          // ignore
        }
      };

      if (liveRun?.id !== trackedRun.id) {
        void pollRun();
      }
      const timer = setInterval(() => {
        void pollRun();
      }, 600);

      return () => {
        cancelled = true;
        clearInterval(timer);
      };
    }

    if (trackedRun && trackedActiveRunIdRef.current === trackedRun.id) {
      trackedActiveRunIdRef.current = null;
      setExecutionNotice(
        trackedRun.status === "completed"
          ? "Workflow completed successfully."
          : trackedRun.error || `Workflow ended with status: ${trackedRun.status}`,
      );
      window.setTimeout(() => setExecutionNotice(null), 4000);
      void onRefreshRuns();
    }
  }, [isStartingRun, trackedRun, liveRun?.id, onRefreshRuns]);

  // Keyboard navigation & deletion
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (!target || !containerRef.current?.contains(target)) return;
      if (target.closest("input, textarea, select, button, [contenteditable='true'], [role='textbox'], .ui-dock, .popover-dropdown")) return;

      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === "a") {
        e.preventDefault();
        const ids = effectiveSteps.map((step) => step.id);
        setSelectedNodeIds(ids);
        setSelectedNodeId(ids.at(-1) || null);
        setSelectedWire(null);
        return;
      }
      if (mod && e.key.toLowerCase() === "d") {
        const selected = selectedNodeIds.length > 0 ? selectedNodeIds : selectedNodeId ? [selectedNodeId] : [];
        if (selected.length > 0) {
          e.preventDefault();
          handleDuplicateSelectionRef.current(selected);
        }
        return;
      }

      if (e.key === "Delete" || e.key === "Backspace") {
        const selected = selectedNodeIds.length > 0 ? selectedNodeIds : selectedNodeId ? [selectedNodeId] : [];
        if (selected.some((id) => !lockedNodes.has(id))) {
          e.preventDefault();
          handleDeleteSelectionRef.current(selected);
        } else if (selectedWire) {
          e.preventDefault();
          handleDisconnectWireRef.current(
            selectedWire.fromStepId,
            selectedWire.port,
            selectedWire.toStepId,
            selectedWire.targetPort
          );
        }
      } else if (e.key === "Escape") {
        setSelectedNodeId(null);
        setSelectedNodeIds([]);
        setSelectedWire(null);
        setShowAddMenu(false);
        setShowWorkflowMenu(false);
      } else if (e.key === " ") {
        setTool("pan");
      } else if (!mod && (e.key.startsWith("Arrow")) && selectedNodeIds.length > 0) {
        const delta = e.shiftKey ? 10 : 1;
        const movement = e.key === "ArrowLeft" ? { x: -delta, y: 0 }
          : e.key === "ArrowRight" ? { x: delta, y: 0 }
          : e.key === "ArrowUp" ? { x: 0, y: -delta }
          : { x: 0, y: delta };
        const movable = selectedNodeIds.filter((id) => !lockedNodes.has(id));
        if (movable.length === 0) return;
        e.preventDefault();
        const next = { ...nodePositionsRef.current };
        for (const id of movable) {
          const at = next[id] || nodePositions[id] || { x: 420, y: 140 };
          next[id] = { x: at.x + movement.x, y: at.y + movement.y };
        }
        nodePositionsRef.current = next;
        setNodePositions(next);
        void onUpdateWorkflow({
          steps: effectiveSteps.map((step) => next[step.id] ? { ...step, ...next[step.id] } : step),
        });
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.key === " ") {
        setTool("select");
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
    };
  }, [selectedNodeId, selectedNodeIds, selectedWire, lockedNodes, effectiveSteps, nodePositions, onUpdateWorkflow]);

  // Smooth cursor-anchored zoom
  const handleZoom = useCallback((delta: number, clientX?: number, clientY?: number) => {
    setZoom((prevZoom) => {
      const nextZoom = Math.min(2.0, Math.max(0.25, Math.round((prevZoom + delta) * 100) / 100));
      if (clientX !== undefined && clientY !== undefined && containerRef.current) {
        const rect = containerRef.current.getBoundingClientRect();
        const mouseX = clientX - rect.left;
        const mouseY = clientY - rect.top;
        setPan((prevPan) => ({
          x: mouseX - (mouseX - prevPan.x) * (nextZoom / prevZoom),
          y: mouseY - (mouseY - prevPan.y) * (nextZoom / prevZoom),
        }));
      }
      return nextZoom;
    });
  }, []);


  // Wheel zoom anchored to pointer
  const handleWheel = useCallback(
    (e: React.WheelEvent) => {
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (target?.closest(".ui-dock, .workflow-select-menu, .popover-dropdown, .canvas-minimap, [data-canvas-wheel='ignore']")) {
        return;
      }
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const delta = e.deltaY < 0 ? 0.08 : -0.08;
        handleZoom(delta, e.clientX, e.clientY);
      } else {
        setPan((p) => ({
          x: p.x - e.deltaX,
          y: p.y - e.deltaY,
        }));
      }
    },
    [handleZoom]
  );

  const startCanvasPan = (e: React.PointerEvent) => {
    setIsPanning(true);
    panStartRef.current = {
      x: e.clientX,
      y: e.clientY,
      panX: pan.x,
      panY: pan.y,
    };
    setGhostPos(null);
    setShapeDragPreview(null);
    shapePlacementRef.current = null;
    e.preventDefault();
    containerRef.current?.setPointerCapture(e.pointerId);
  };

  // Canvas pointer down (pan, draw, place, select)
  const handleCanvasPointerDown = (e: React.PointerEvent) => {
    const target = e.target instanceof HTMLElement ? e.target : null;
    if (!target) return;
    const isCanvasOverlay = target.closest(
      ".ui-dock, .ui-dock-main, .ui-dock-left, .canvas-minimap, .wire-interactive, .canvas-context-menu, .wire-drop-menu, .workflow-node-toolbar, .workflow-select-menu, .workflow-port, .workflow-resize-grip"
    );
    const isControl = target.closest("button, input, textarea, select, [contenteditable='true'], [role='textbox']");
    const isPlacingOrDrawing = tool === "draw" || tool === "note" || tool === "shape";
    if (isCanvasOverlay || (!isPlacingOrDrawing && isControl) || e.button === 2) return;
    if (wireDropMenu && !(e.target as HTMLElement).closest(".wire-drop-menu")) {
      setWireDropMenu(null);
      setWireDropSearch("");
    }
    if (tool === "pan" || e.button === 1) {
      startCanvasPan(e);
      return;
    }
    const isNodeSurface = Boolean(target.closest(".workflow-node"));
    if (isNodeSurface && (tool === "select" || tool === "text")) return;
    setCanvasContextMenu(null);

    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    if (!isControl) {
      containerRef.current?.focus({ preventScroll: true });
    }
    const ptX = (e.clientX - rect.left - pan.x) / zoom;
    const ptY = (e.clientY - rect.top - pan.y) / zoom;

    // Shift-drag on empty canvas adds every intersected node to the current selection.
    if (tool === "select" && e.shiftKey) {
      marqueeStartRef.current = {
        x: e.clientX - rect.left,
        y: e.clientY - rect.top,
        base: [...selectedNodeIds],
      };
      setSelectedWire(null);
      setMarquee({ left: e.clientX - rect.left, top: e.clientY - rect.top, width: 0, height: 0 });
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      return;
    }

    if (tool === "draw") {
      if (drawMode !== "eraser") {
        setCurrentStroke({
          id: `stroke_${Date.now()}`,
          points: [{ x: ptX, y: ptY }],
          color: drawColor || "#ffffff",
          mode: drawMode,
        });
        containerRef.current?.setPointerCapture(e.pointerId);
      } else {
        setStrokes((prev) => prev.filter((stroke) => !strokeIsNearPoint(stroke, ptX, ptY, 22)));
      }
      return;
    }

    if (tool === "shape") {
      shapePlacementRef.current = {
        pointerId: e.pointerId,
        startX: ptX,
        startY: ptY,
        startClientX: e.clientX,
        startClientY: e.clientY,
        endX: ptX,
        endY: ptY,
        moved: false,
      };
      setShapeDragPreview(null);
      containerRef.current?.setPointerCapture(e.pointerId);
      return;
    }

    if (tool === "note") {
      const newId = `step_${Date.now().toString(36)}`;
      const posX = Math.round(ptX - 120);
      const posY = Math.round(ptY - 120);
      const tone = normalizeNoteTone(activeNoteTone);

      const newStep: WorkflowStep = {
        id: newId,
        name: "Note",
        type: "note",
        tone,
        color: tone,
        ink: "ink",
        font: "sans",
        size: "2xl",
        align: "start",
        bold: false,
        text: "",
        x: posX,
        y: posY,
        width: 240,
        height: 240,
      };

      setNodePositions((prev) => ({ ...prev, [newId]: { x: posX, y: posY } }));
      setNodeSizes((prev) => ({ ...prev, [newId]: { width: 240, height: 240 } }));
      void onUpdateWorkflow({ steps: [...effectiveSteps, newStep] });
      setSelectedNodeId(newId);
      setSelectedNodeIds([newId]);
      setTool("select");
      setGhostPos(null);
      requestAnimationFrame(() => {
        containerRef.current
          ?.querySelector<HTMLTextAreaElement>(`[data-workflow-step-id="${newId}"] .workflow-note-input`)
          ?.focus();
      });
      return;
    }

    startCanvasPan(e);
    setSelectedNodeId(null);
    setSelectedNodeIds([]);
    setSelectedWire(null);
    setActiveTriggerMenuStepId(null);
    setActiveChipMenu(null);
  };

  // High-performance pointer move (60fps local update)
  const handleCanvasPointerMove = (e: React.PointerEvent) => {
    const rect = containerRef.current?.getBoundingClientRect();
    const ptX = rect ? (e.clientX - rect.left - pan.x) / zoom : 0;
    const ptY = rect ? (e.clientY - rect.top - pan.y) / zoom : 0;

    const shapePlacement = shapePlacementRef.current;
    if (shapePlacement && shapePlacement.pointerId === e.pointerId) {
      const moved = shapePlacement.moved || Math.hypot(
        e.clientX - shapePlacement.startClientX,
        e.clientY - shapePlacement.startClientY
      ) >= 4;
      shapePlacementRef.current = { ...shapePlacement, endX: ptX, endY: ptY, moved };
      setGhostPos({ x: ptX, y: ptY });
      if (moved) {
        setShapeDragPreview({
          x: Math.min(shapePlacement.startX, ptX),
          y: Math.min(shapePlacement.startY, ptY),
          width: Math.max(48, Math.abs(ptX - shapePlacement.startX)),
          height: Math.max(36, Math.abs(ptY - shapePlacement.startY)),
        });
      }
      return;
    }

    if (tool === "shape" || tool === "note") {
      setGhostPos({ x: ptX, y: ptY });
    }

    if (tool === "draw" && drawMode === "eraser") {
      setGhostPos({ x: ptX, y: ptY });
      if (e.buttons === 1) {
        setStrokes((prev) => prev.filter((stroke) => !strokeIsNearPoint(stroke, ptX, ptY, 22)));
      }
      return;
    }
    if (resizingNode) {
      const dx = (e.clientX - resizingNode.startPointerX) / zoom;
      const dy = (e.clientY - resizingNode.startPointerY) / zoom;
      const growsLeft = resizingNode.handle.includes("w");
      const growsRight = resizingNode.handle.includes("e");
      const growsTop = resizingNode.handle.includes("n");
      const growsBottom = resizingNode.handle.includes("s");
      const clampSize = (value: number, min: number, max: number) =>
        Math.round(Math.min(max, Math.max(min, value)));
      const newWidth = clampSize(
        resizingNode.startWidth + (growsLeft ? -dx : growsRight ? dx : 0),
        resizingNode.minWidth,
        resizingNode.maxWidth
      );
      const newHeight = clampSize(
        resizingNode.startHeight + (growsTop ? -dy : growsBottom ? dy : 0),
        resizingNode.minHeight,
        resizingNode.maxHeight
      );
      const nextX = growsLeft ? resizingNode.startX + resizingNode.startWidth - newWidth : resizingNode.startX;
      const nextY = growsTop ? resizingNode.startY + resizingNode.startHeight - newHeight : resizingNode.startY;

      hasResizedNodeRef.current = true;

      setNodeSizes((prev) => {
        const next = {
          ...prev,
          [resizingNode.stepId]: { width: newWidth, height: newHeight },
        };
        nodeSizesRef.current = next;
        return next;
      });
      setNodePositions((prev) => {
        const next = { ...prev, [resizingNode.stepId]: { x: nextX, y: nextY } };
        nodePositionsRef.current = next;
        return next;
      });
      return;
    }

    if (currentStroke) {
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const ptX = (e.clientX - rect.left - pan.x) / zoom;
      const ptY = (e.clientY - rect.top - pan.y) / zoom;
      setCurrentStroke((prev) =>
        prev ? { ...prev, points: [...prev.points, { x: ptX, y: ptY }] } : null
      );
    } else if (isPanning) {
      const dx = e.clientX - panStartRef.current.x;
      const dy = e.clientY - panStartRef.current.y;
      setPan({
        x: panStartRef.current.panX + dx,
        y: panStartRef.current.panY + dy,
      });
    } else if (marqueeStartRef.current) {
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const start = marqueeStartRef.current;
      const localX = e.clientX - rect.left;
      const localY = e.clientY - rect.top;
      const left = Math.min(start.x, localX);
      const top = Math.min(start.y, localY);
      const width = Math.abs(localX - start.x);
      const height = Math.abs(localY - start.y);
      const worldLeft = (left - pan.x) / zoom;
      const worldTop = (top - pan.y) / zoom;
      const worldRight = (left + width - pan.x) / zoom;
      const worldBottom = (top + height - pan.y) / zoom;
      const hitIds = effectiveSteps.filter((step) => {
        const pos = nodePositions[step.id] || { x: 420, y: 140 };
        const size = getNodeSize(step);
        const right = pos.x + size.width;
        const bottom = pos.y + (size.height || 180);
        return pos.x <= worldRight && right >= worldLeft && pos.y <= worldBottom && bottom >= worldTop;
      }).map((step) => step.id);
      const ids = [...new Set([...start.base, ...hitIds])];
      setSelectedNodeIds(ids);
      setSelectedNodeId(ids.at(-1) || null);
      setMarquee({ left, top, width, height });
    } else if (draggingWire) {
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const curX = (e.clientX - rect.left - pan.x) / zoom;
      const curY = (e.clientY - rect.top - pan.y) / zoom;
      const connectionMoved =
        draggingWire.moved || Math.hypot(e.clientX - draggingWire.pointerStartX, e.clientY - draggingWire.pointerStartY) >= 5;

      if (draggingWire.fromDirection === "input") {
        // Dragging FROM an input port, snapping TO an output port on candidate source nodes
        let snappedSource: string | null = null;
        let snappedOutput: "out" | "true" | "false" | "approve" | "reject" = "out";
        let snapX = curX;
        let snapY = curY;
        let minDistance = 38;

        effectiveSteps.forEach((st) => {
          if (st.id === draggingWire.fromStepId) return;
          if (st.type === "end" || st.type === "note" || st.type === "shape" || st.type === "section" || st.type === "text") return; // Non-output steps
          const pos = nodePositions[st.id] || { x: 420, y: 140 };
          const { width: nodeW } = getNodeSize(st);
          const portX = pos.x + nodeW + workflowPortCenterOffset(zoom);

          const candidateOutputs: Array<"out" | "true" | "false" | "approve" | "reject"> =
            st.type === "condition"
              ? ["true", "false"]
              : st.type === "approval"
              ? ["approve", "reject"]
              : ["out"];

          for (const p of candidateOutputs) {
            const portY = pos.y + getOutputPortOffsetY(st, p);
            const dist = Math.hypot(curX - portX, curY - portY);
            if (dist < minDistance) {
              minDistance = dist;
              snappedSource = st.id;
              snappedOutput = p;
              snapX = portX;
              snapY = portY;
            }
          }
        });

        const validation = snappedSource
          ? validateConnection(
              snappedSource,
              snappedOutput,
              draggingWire.fromStepId,
              draggingWire.targetInputPort || "text",
              effectiveSteps
            )
          : undefined;

        setDraggingWire((prev) =>
          prev
            ? {
                ...prev,
                currentX: snapX,
                currentY: snapY,
                moved: connectionMoved,
                snappedTargetId: snappedSource,
                snappedOutputPort: snappedSource ? snappedOutput : undefined,
                validationResult: validation,
              }
            : null
        );
      } else {
        // Dragging FROM an output port, snapping TO an input port on candidate target nodes
        let snappedTarget: string | null = null;
        let snappedPort: "text" | "image" | "file" = "text";
        let snapX = curX;
        let snapY = curY;
        let minDistance = 38;

        effectiveSteps.forEach((st) => {
          if (st.id === draggingWire.fromStepId) return;
          if (st.type === "trigger" || st.type === "note" || st.type === "shape" || st.type === "section" || st.type === "text") return; // Non-input steps
          const pos = nodePositions[st.id] || { x: 420, y: 140 };
          const portX = pos.x - workflowPortCenterOffset(zoom);

          const candidatePorts: Array<"text" | "image" | "file"> =
            st.type === "llm" || st.type === "agent" || st.type === "action"
              ? ["text", "image", "file"]
              : ["text"];

          for (const p of candidatePorts) {
            const portY = pos.y + getInputPortOffsetY(st, p);
            const dist = Math.hypot(curX - portX, curY - portY);
            if (dist < minDistance) {
              minDistance = dist;
              snappedTarget = st.id;
              snappedPort = p;
              snapX = portX;
              snapY = portY;
            }
          }
        });

        const validation = snappedTarget
          ? validateConnection(
              draggingWire.fromStepId,
              draggingWire.fromPort,
              snappedTarget,
              snappedPort,
              effectiveSteps
            )
          : undefined;

        setDraggingWire((prev) =>
          prev
            ? {
                ...prev,
                currentX: snapX,
                currentY: snapY,
                moved: connectionMoved,
                snappedTargetId: snappedTarget,
                snappedInputPort: snappedTarget ? snappedPort : undefined,
                validationResult: validation,
              }
            : null
        );
      }
    }
  };

  // Drag finish
  const handleCanvasPointerUp = (e?: React.PointerEvent) => {
    const shapePlacement = shapePlacementRef.current;
    if (shapePlacement && (!e || e.pointerId === shapePlacement.pointerId)) {
      shapePlacementRef.current = null;
      setShapeDragPreview(null);
      if (e?.type !== "pointercancel") {
        const rect = containerRef.current?.getBoundingClientRect();
        const endX = e && rect ? (e.clientX - rect.left - pan.x) / zoom : shapePlacement.endX;
        const endY = e && rect ? (e.clientY - rect.top - pan.y) / zoom : shapePlacement.endY;
        const moved = shapePlacement.moved || Math.hypot(
          (e?.clientX ?? shapePlacement.startClientX) - shapePlacement.startClientX,
          (e?.clientY ?? shapePlacement.startClientY) - shapePlacement.startClientY
        ) >= 4;
        const position = moved
          ? {
              x: Math.min(shapePlacement.startX, endX) + Math.max(48, Math.abs(endX - shapePlacement.startX)) / 2,
              y: Math.min(shapePlacement.startY, endY) + Math.max(36, Math.abs(endY - shapePlacement.startY)) / 2,
            }
          : { x: shapePlacement.startX, y: shapePlacement.startY };
        const size = moved
          ? { width: Math.max(48, Math.abs(endX - shapePlacement.startX)), height: Math.max(36, Math.abs(endY - shapePlacement.startY)) }
          : undefined;
        const addedId = handleAddNode("shape", "amber", position, undefined, undefined, size);
        if (addedId) setTool("select");
      }
      setGhostPos(null);
      return;
    }

    if (resizingNode) {
      if (hasResizedNodeRef.current) {
        const finalSize = nodeSizesRef.current[resizingNode.stepId];
        if (finalSize) {
          const finalPosition = nodePositionsRef.current[resizingNode.stepId];
          const updatedSteps = effectiveSteps.map((s) =>
            s.id === resizingNode.stepId
              ? { ...s, ...(finalPosition || {}), width: finalSize.width, height: finalSize.height }
              : s
          );
          void onUpdateWorkflow({ steps: updatedSteps });
        }
      }
      setResizingNode(null);
      hasResizedNodeRef.current = false;
    }

    if (currentStroke) {
      setStrokes((prev) => [...prev, currentStroke]);
      setCurrentStroke(null);
    }
    if (isPanning) setIsPanning(false);

    if (draggingWire) {
      const wasCancelled = e?.type === "pointercancel";
      if (!wasCancelled && draggingWire.snappedTargetId) {
        const sourceId =
          draggingWire.fromDirection === "input"
            ? draggingWire.snappedTargetId
            : draggingWire.fromStepId;
        const targetId =
          draggingWire.fromDirection === "input"
            ? draggingWire.fromStepId
            : draggingWire.snappedTargetId;
        const outPort =
          draggingWire.fromDirection === "input"
            ? draggingWire.snappedOutputPort || "out"
            : draggingWire.fromPort;
        const inPort =
          draggingWire.fromDirection === "input"
            ? draggingWire.targetInputPort || "text"
            : draggingWire.snappedInputPort || "text";

        const val = validateConnection(sourceId, outPort, targetId, inPort, effectiveSteps);
        if (val.valid) {
          handleConnect(sourceId, outPort, targetId, inPort);
        }
      } else if (
        !wasCancelled &&
        e &&
        draggingWire.fromDirection !== "input" &&
        draggingWire.moved
      ) {
        const canvas = containerRef.current;
        const releasedOn = document.elementFromPoint(e.clientX, e.clientY);
        const overCanvas = Boolean(canvas && releasedOn && canvas.contains(releasedOn));
        const blockedDrop = Boolean(
          releasedOn?.closest(
            ".workflow-node, .ui-dock, .wire-interactive, .canvas-context-menu, .canvas-minimap"
          )
        );
        const rect = canvas?.getBoundingClientRect();
        if (overCanvas && !blockedDrop && rect) {
          const localX = Math.max(8, Math.min(e.clientX - rect.left, rect.width - 8));
          const localY = Math.max(8, Math.min(e.clientY - rect.top, rect.height - 8));
          const menuWidth = 240;
          const menuHeight = 280;
          const menuLeft =
            localX + 8 + menuWidth <= rect.width - 8
              ? localX + 8
              : Math.max(8, localX - menuWidth - 8);
          const menuTop = Math.max(8, Math.min(localY + 8, Math.max(8, rect.height - menuHeight - 8)));
          setCanvasContextMenu(null);
          setShowAddMenu(false);
          setWireDropSearch("");
          setWireDropMenu({
            left: menuLeft,
            top: menuTop,
            worldX: (localX - pan.x) / zoom,
            worldY: (localY - pan.y) / zoom,
            fromStepId: draggingWire.fromStepId,
            fromPort: draggingWire.fromPort,
          });
        }
      }
      setDraggingWire(null);
    }

    if (marqueeStartRef.current) {
      marqueeStartRef.current = null;
      setMarquee(null);
    }

  };

  // Convert title hints on ports into in-canvas tooltips, without showing tooltip text on node toolbars.
  const handleNodePointerOverCapture = (e: React.PointerEvent<HTMLDivElement>) => {
    const hint = e.target instanceof Element ? e.target.closest<HTMLElement>("[title]") : null;
    if (!hint || !e.currentTarget.contains(hint)) return;
    if (!hint.matches(".workflow-port")) return;
    const text = hint.getAttribute("title")?.trim();
    if (!text) return;
    if (!hint.dataset.workflowTooltip) hint.dataset.workflowTooltip = text;
    if (!hint.hasAttribute("aria-label")) hint.setAttribute("aria-label", text);
    hint.removeAttribute("title");
  };

  const handleNodePointerDown = (e: React.PointerEvent, stepId: string) => {
    setWireDropMenu(null);
    e.stopPropagation();
    const target = e.target instanceof HTMLElement ? e.target : null;
    if (tool === "pan" || e.button === 1) {
      startCanvasPan(e);
      return;
    }
    if (tool === "draw" || tool === "shape" || tool === "note") {
      handleCanvasPointerDown(e);
      return;
    }
    const noteInput = target?.closest<HTMLTextAreaElement>(".workflow-note-input");
    if (
      !noteInput &&
      target?.closest("button, input, textarea, select, [contenteditable='true'], [role='textbox'], [role='combobox'], .popover-dropdown, .workflow-select-menu, .workflow-port, .workflow-resize-grip, .workflow-node-toolbar")
    ) {
      return;
    }
    if (noteInput && document.activeElement === noteInput) return;
    if (e.button !== 0) return;

    const modifier = e.shiftKey || e.ctrlKey || e.metaKey;
    const wasSelected = selectedNodeIds.includes(stepId);
    let nextSelection = selectedNodeIds;
    if (e.ctrlKey || e.metaKey) {
      nextSelection = wasSelected
        ? selectedNodeIds.filter((id) => id !== stepId)
        : [...selectedNodeIds, stepId];
    } else if (e.shiftKey) {
      nextSelection = wasSelected ? selectedNodeIds : [...selectedNodeIds, stepId];
    } else if (!wasSelected) {
      nextSelection = [stepId];
    }
    setSelectedNodeIds(nextSelection);
    setSelectedNodeId(nextSelection.includes(stepId) ? stepId : nextSelection.at(-1) || null);
    setSelectedWire(null);

    // Ctrl/Cmd-click toggles selection. A deselected node must not start a drag.
    if ((e.ctrlKey || e.metaKey) && wasSelected) return;

    // If locked, prevent canvas dragging but keep node selected so toolbar with Unlock is visible
    if (lockedNodes.has(stepId)) return;

    const editable = target?.closest<HTMLElement>("input, textarea, [contenteditable='true'], [role='textbox']");
    // Keep a drag gesture available on notes and text fields: clicking an already-selected note
    // focuses the textarea at the caret on release, while dragging >=4px moves the node.
    const fieldHasFocus = Boolean(
      editable && (document.activeElement === editable || editable.contains(document.activeElement))
    );
    if (noteInput && !fieldHasFocus) e.preventDefault();
    if (!fieldHasFocus) containerRef.current?.focus({ preventScroll: true });

    const movingIds = nextSelection.filter((id) => !lockedNodes.has(id));
    const origins = Object.fromEntries(
      movingIds.map((id) => {
        const at = nodePositionsRef.current[id] || nodePositions[id] || { x: 420, y: 140 };
        return [id, { ...at }];
      })
    );
    const pointerId = e.pointerId;
    const startX = e.clientX;
    const startY = e.clientY;
    let moved = false;
    const onMove = (event: PointerEvent) => {
      if (event.pointerId !== pointerId) return;
      if (!moved && Math.hypot(event.clientX - startX, event.clientY - startY) < 4) return;
      moved = true;
      // The field may already be focused, or the browser may focus it on pointerdown.
      // Release it only after the pointer crosses the drag threshold so plain clicks
      // and typing still work normally.
      if (editable && (document.activeElement === editable || editable.contains(document.activeElement))) {
        editable.blur();
        containerRef.current?.focus({ preventScroll: true });
      }
      event.preventDefault();
      const dx = Math.round((event.clientX - startX) / zoom);
      const dy = Math.round((event.clientY - startY) / zoom);
      const next = { ...nodePositionsRef.current };
      for (const [id, origin] of Object.entries(origins)) {
        next[id] = { x: origin.x + dx, y: origin.y + dy };
      }
      nodePositionsRef.current = next;
      setNodePositions(next);
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
      if (nodeDragCleanupRef.current === cleanup) nodeDragCleanupRef.current = null;
    };
    const onEnd = (event: PointerEvent) => {
      if (event.pointerId !== pointerId) return;
      cleanup();
      if (event.type === "pointercancel") {
        const next = { ...nodePositionsRef.current, ...origins };
        nodePositionsRef.current = next;
        setNodePositions(next);
      } else if (moved) {
        const positions = nodePositionsRef.current;
        void onUpdateWorkflow({
          steps: effectiveSteps.map((step) => {
            const at = positions[step.id];
            return at ? { ...step, x: at.x, y: at.y } : step;
          }),
        });
      } else if (!modifier && nextSelection.length > 1) {
        setSelectedNodeIds([stepId]);
        setSelectedNodeId(stepId);
      } else if (noteInput && wasSelected && !modifier && !noteInput.readOnly) {
        const pos = document.caretPositionFromPoint?.(event.clientX, event.clientY);
        const caret = pos?.offsetNode === noteInput ? pos.offset : noteInput.value.length;
        noteInput.focus({ preventScroll: true });
        noteInput.setSelectionRange(caret, caret);
      }
      setDraggingNodeId(null);
    };
    nodeDragCleanupRef.current?.();
    nodeDragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
    (e.currentTarget as HTMLElement).setPointerCapture?.(pointerId);
    setDraggingNodeId(stepId);
  };

  // Update a single step property
  const handleUpdateStep = useCallback(
    (stepId: string, partial: Partial<WorkflowStep>) => {
      const base = effectiveSteps;
      let triggerType: Workflow["trigger_type"] | undefined;
      const updated = base.map((s) => {
        if (s.id !== stepId) return s;
        const next = { ...s, ...partial };
        if (next.type === "trigger" && (next.trigger_type || "manual") === "schedule" && !next.schedule_timezone) {
          next.schedule_timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
        }
        if (next.type === "trigger" && partial.trigger_type) {
          triggerType = partial.trigger_type === "message" ? "manual" : partial.trigger_type;
        }
        return next;
      });
      void onUpdateWorkflow({ steps: updated, ...(triggerType ? { trigger_type: triggerType } : {}) });
    },
    [effectiveSteps, onUpdateWorkflow]
  );

  const issueWebhookSecret = useCallback(async (stepId: string) => {
    try {
      if (!(await onSaveWorkflow())) {
        throw new Error("Save the latest trigger settings before creating its signing secret.");
      }
      const issued = await api.rotateWorkflowWebhookSecret(workflow.id, stepId);
      setIssuedWebhook({ workflowId: workflow.id, stepId, ...issued });
    } catch (error) {
      setExecutionNotice(error instanceof Error ? error.message : String(error));
      window.setTimeout(() => setExecutionNotice(null), 5000);
    }
  }, [onSaveWorkflow, workflow.id]);

  const copyWebhookValue = useCallback(async (field: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedWebhookField(field);
      window.setTimeout(() => setCopiedWebhookField((current) => current === field ? null : current), 1800);
    } catch {
      setExecutionNotice("Clipboard access was blocked. Select and copy the value manually.");
      window.setTimeout(() => setExecutionNotice(null), 5000);
    }
  }, []);

  // Delete selected unlocked nodes and remove every edge that referenced them.
  const handleDeleteSteps = useCallback(
    (stepIds: string[]) => {
      const gone = new Set(stepIds.filter((id) => !lockedNodes.has(id)));
      if (gone.size === 0) return;
      const base = effectiveSteps;
      const updated = base.filter((s) => !gone.has(s.id));
      const cleaned = pruneStepTargets(updated, gone);
      const remainingSelection = selectedNodeIds.filter((id) => !gone.has(id));
      setSelectedNodeIds(remainingSelection);
      setSelectedNodeId((current) => current && !gone.has(current) ? current : remainingSelection.at(-1) || null);
      void onUpdateWorkflow({ steps: cleaned });
    },
    [effectiveSteps, lockedNodes, onUpdateWorkflow, selectedNodeIds]
  );
  handleDeleteSelectionRef.current = handleDeleteSteps;
  const handleDeleteStep = useCallback((stepId: string) => handleDeleteSteps([stepId]), [handleDeleteSteps]);

  // Duplicate a selection as a unit. Connections within the copied group follow their copied nodes;
  // connections to nodes outside the group are intentionally left on the originals.
  const handleDuplicateSteps = useCallback(
    (stepIds: string[], pasteAt?: { x: number; y: number }) => {
      const base = effectiveSteps;
      const sources = base.filter((step) => stepIds.includes(step.id) && !lockedNodes.has(step.id));
      if (sources.length === 0) return;
      if (sources.some((step) => step.type === "trigger")) {
        setExecutionNotice("A workflow can have only one trigger node.");
        window.setTimeout(() => setExecutionNotice(null), 3000);
        return;
      }

      const used = new Set(base.map((step) => step.id));
      const remap = new globalThis.Map<string, string>();
      for (const step of sources) {
        let id = "";
        do {
          id = `step_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
        } while (used.has(id));
        used.add(id);
        remap.set(step.id, id);
      }

      const nextPositions = { ...nodePositionsRef.current };
      const nextSizes = { ...nodeSizesRef.current };
      const sourcePositions = sources.map((step) => nextPositions[step.id] || nodePositions[step.id] || { x: step.x ?? 420, y: step.y ?? 140 });
      const minX = Math.min(...sourcePositions.map((position) => position.x));
      const minY = Math.min(...sourcePositions.map((position) => position.y));
      const offsetX = pasteAt ? pasteAt.x - minX : 40;
      const offsetY = pasteAt ? pasteAt.y - minY : 40;
      const copies = sources.map((step): WorkflowStep => {
        const id = remap.get(step.id)!;
        const pos = nextPositions[step.id] || nodePositions[step.id] || { x: step.x ?? 420, y: step.y ?? 140 };
        const size = nextSizes[step.id] || { width: step.width, height: step.height };
        const copy = remapCopiedStepEdges(
          {
            ...step,
            id,
            name: `${step.name} (Copy)`,
            x: pos.x + offsetX,
            y: pos.y + offsetY,
            width: size.width,
            height: size.height,
          },
          remap
        );
        nextPositions[id] = { x: copy.x!, y: copy.y! };
        nextSizes[id] = { width: size.width, height: size.height };
        return copy;
      });

      nodePositionsRef.current = nextPositions;
      nodeSizesRef.current = nextSizes;
      setNodePositions(nextPositions);
      setNodeSizes(nextSizes);
      void onUpdateWorkflow({ steps: [...base, ...copies] });
      const ids = copies.map((step) => step.id);
      setSelectedNodeId(ids.at(-1) || null);
      setSelectedNodeIds(ids);
    },
    [effectiveSteps, nodePositions, lockedNodes, onUpdateWorkflow]
  );
  const handleDuplicateStep = useCallback((stepId: string) => handleDuplicateSteps([stepId]), [handleDuplicateSteps]);
  handleDuplicateSelectionRef.current = handleDuplicateSteps;

  // Toggle lock
  const handleToggleLock = (stepId: string) => {
    setLockedNodes((prev) => {
      const next = new Set(prev);
      if (next.has(stepId)) next.delete(stepId);
      else next.add(stepId);
      return next;
    });
  };

  // Add node from palette
  const handleAddNode = useCallback(
    (
      type: WorkflowStep["type"],
      noteColor: string = "amber",
      position?: { x: number; y: number },
      connectFrom?: { stepId: string; port: DraggingConnection["fromPort"] },
      insertOn?: { fromStepId: string; toStepId: string; port: DraggingConnection["fromPort"]; targetPort: "text" | "image" | "file" },
      sizeOverride?: { width: number; height: number }
    ): string | null => {
      if (type === "trigger" && effectiveSteps.some((step) => step.type === "trigger")) {
        setExecutionNotice("A workflow can have only one trigger node.");
        setTimeout(() => setExecutionNotice(null), 3000);
        return null;
      }
      const newId = `step_${Date.now().toString(36)}`;
      const count = effectiveSteps.length + 1;
      const clientW = containerRef.current?.clientWidth || 800;
      const clientH = containerRef.current?.clientHeight || 600;
      const sizeConfig = NODE_SIZE_CONFIG[type] || NODE_SIZE_CONFIG.llm;
      const centerX = position
        ? Math.round(position.x - (sizeOverride?.width ?? sizeConfig.defaultWidth) / 2)
        : Math.round((-pan.x + clientW / 2) / zoom - 180);
      const centerY = position
        ? Math.round(position.y - (sizeOverride?.height ?? sizeConfig.defaultHeight ?? 240) / 2)
        : Math.round((-pan.y + clientH / 2) / zoom - 120);

      let newStep: WorkflowStep;
      if (type === "trigger") {
        newStep = {
          id: newId,
          name: `Trigger ${count}`,
          type: "trigger",
          trigger_type: "manual",
          schedule_kind: "daily",
          schedule_days: "every_day",
          schedule_time: "09:00",
          next_step_id: null,
          x: centerX,
          y: centerY,
        };
      } else if (type === "llm") {
        const defaultModel = defaultWorkflowModelSelection(modelGroups, agents[0]?.provider);
        newStep = {
          id: newId,
          name: `LLM Step ${count}`,
          type: "llm",
          prompt: "Draft a helpful analysis: {{input.message}}",
          ...(defaultModel ? { provider: defaultModel.provider, model: defaultModel.model } : {}),
          effort: "medium",
          x: centerX,
          y: centerY,
        };
      } else if (type === "agent" || type === "action") {
        newStep = {
          id: newId,
          name: `Agent Action ${count}`,
          type: "agent",
          agent_id: agents[0]?.id || 1,
          prompt: "Execute task with instructions: {{input.message}}",
          approval_mode: "ask",
          x: centerX,
          y: centerY,
        };
      } else if (type === "condition") {
        newStep = {
          id: newId,
          name: `Condition ${count}`,
          type: "condition",
          rule: "",
          if_true: "",
          if_false: "",
          x: centerX,
          y: centerY,
        };
      } else if (type === "approval") {
        newStep = {
          id: newId,
          name: `Human Approval ${count}`,
          type: "approval",
          prompt: "Please review and approve this action before proceeding.",
          timeout_minutes: 60,
          on_approve: "",
          on_reject: null,
          x: centerX,
          y: centerY,
        };
      } else if (type === "note") {
        const tone = normalizeNoteTone(noteColor || activeNoteTone);
        newStep = {
          id: newId,
          name: "Note",
          type: "note",
          tone,
          color: tone,
          ink: "ink",
          font: "sans",
          size: "2xl",
          align: "start",
          bold: false,
          text: "",
          x: centerX,
          y: centerY,
          width: 240,
          height: 240,
        };
      } else if (type === "shape") {
        const shapeDef = SHAPE_DEFAULT_SIZES[activeShapeKind] || { width: 208, height: 128 };
        newStep = {
          id: newId,
          name: "Shape",
          type: "shape",
          shape: activeShapeKind,
          color: activeShapeColor || "#ffffff",
          text: "",
          x: centerX,
          y: centerY,
          width: shapeDef.width,
          height: shapeDef.height,
        };
      } else if (type === "section") {
        newStep = {
          id: newId,
          name: `Section ${count}`,
          type: "section",
          color: "zinc",
          prompt: "Pipeline Group",
          x: centerX - 60,
          y: centerY - 60,
          width: 500,
          height: 340,
        };
      } else if (type === "text") {
        newStep = {
          id: newId,
          name: "Text Label",
          type: "text",
          text: "Text Annotation",
          font_size: "medium",
          color: "zinc",
          x: centerX,
          y: centerY,
          width: 280,
          height: 70,
        };
      } else {
        newStep = {
          id: newId,
          name: `End Step ${count}`,
          type: "end",
          status: "completed",
          message: "Workflow finished successfully.",
          x: centerX,
          y: centerY,
        };
      }

      const cfg = sizeConfig;
      newStep.width = sizeOverride?.width ?? cfg.defaultWidth;
      if (sizeOverride) {
        newStep.height = sizeOverride.height;
      } else if (cfg.defaultHeight) {
        newStep.height = cfg.defaultHeight;
      }

      let nextSteps = [...effectiveSteps, newStep];
      if (connectFrom || insertOn) {
        const sourceId = insertOn?.fromStepId || connectFrom!.stepId;
        const sourcePort = insertOn?.port || connectFrom!.port;
        const sourceSteps = insertOn
          ? removeStepEdge(nextSteps, sourceId, sourcePort, insertOn.toStepId, insertOn.targetPort)
          : nextSteps;
        const validation = validateConnection(sourceId, sourcePort, newId, "text", sourceSteps);
        if (!validation.valid) {
          setExecutionNotice(validation.error || "This node cannot connect to the selected output.");
          setTimeout(() => setExecutionNotice(null), 3000);
          return null;
        }
        nextSteps = addStepEdge(sourceSteps, sourceId, sourcePort, newId, "text");
        if (insertOn) {
          const downstreamValidation = validateConnection(newId, "out", insertOn.toStepId, insertOn.targetPort, nextSteps);
          if (!downstreamValidation.valid) {
            setExecutionNotice(downstreamValidation.error || "This node cannot be inserted on the selected connection.");
            setTimeout(() => setExecutionNotice(null), 3000);
            return null;
          }
          nextSteps = addStepEdge(nextSteps, newId, "out", insertOn.toStepId, insertOn.targetPort);
        }
      }

      setNodePositions((prev) => {
        const next = { ...prev, [newId]: { x: centerX, y: centerY } };
        nodePositionsRef.current = next;
        return next;
      });

      setNodeSizes((prev) => {
        const next = {
          ...prev,
          [newId]: {
            width: sizeOverride?.width ?? cfg.defaultWidth,
            height: sizeOverride?.height ?? cfg.defaultHeight,
          },
        };
        nodeSizesRef.current = next;
        return next;
      });

      void onUpdateWorkflow({ steps: nextSteps });
      setSelectedNodeId(newId);
      setSelectedNodeIds([newId]);
      setShowAddMenu(false);
      if (type === "note") {
        requestAnimationFrame(() => {
          containerRef.current
            ?.querySelector<HTMLTextAreaElement>(`[data-workflow-step-id="${newId}"] .workflow-note-input`)
            ?.focus();
        });
      }
      return newId;
    },
    [effectiveSteps, pan, zoom, agents, modelGroups, onUpdateWorkflow, activeNoteTone, activeShapeColor, activeShapeKind]
  );

  const addNodeFromWireMenu = (type: WorkflowStep["type"]) => {
    if (!wireDropMenu) return;
    const addedId = handleAddNode(
      type,
      "amber",
      { x: wireDropMenu.worldX, y: wireDropMenu.worldY },
      { stepId: wireDropMenu.fromStepId, port: wireDropMenu.fromPort }
    );
    if (addedId) {
      setWireDropMenu(null);
      setWireDropSearch("");
    }
  };

  const handleCanvasContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (
      target.closest(".ui-dock") ||
      target.closest(".canvas-minimap") ||
      target.closest(".canvas-context-menu") ||
      target.closest("input, textarea, select, [contenteditable='true'], [role='textbox']")
    ) {
      return;
    }
    e.preventDefault();
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const nodeId = target.closest<HTMLElement>("[data-workflow-step-id]")?.dataset.workflowStepId;
    const wireElement = target.closest<SVGGElement>("[data-workflow-wire]");
    const edge = wireElement?.dataset.workflowWireFrom && wireElement.dataset.workflowWireTo && wireElement.dataset.workflowWirePort
      ? {
          fromStepId: wireElement.dataset.workflowWireFrom,
          toStepId: wireElement.dataset.workflowWireTo,
          port: wireElement.dataset.workflowWirePort as DraggingConnection["fromPort"],
          targetPort: (wireElement.dataset.workflowWireTargetPort || "text") as "text" | "image" | "file",
        }
      : undefined;
    if (nodeId && !selectedNodeIds.includes(nodeId)) {
      setSelectedNodeId(nodeId);
      setSelectedNodeIds([nodeId]);
    }
    if (edge) setSelectedWire({ fromStepId: edge.fromStepId, toStepId: edge.toStepId, port: edge.port, targetPort: edge.targetPort });
    const menuWidth = 260;
    const menuHeight = 480;
    const clientW = containerRef.current?.clientWidth || rect.width;
    const clientH = containerRef.current?.clientHeight || rect.height;
    setCanvasContextMenu({
      left: Math.max(8, Math.min(e.clientX - rect.left, clientW - menuWidth - 8)),
      top: Math.max(8, Math.min(e.clientY - rect.top, clientH - menuHeight - 8)),
      worldX: (e.clientX - rect.left - pan.x) / zoom,
      worldY: (e.clientY - rect.top - pan.y) / zoom,
      ...(nodeId ? { nodeId } : {}),
      ...(edge ? { edge } : {}),
    });
  };

  const addNodeFromContextMenu = (type: WorkflowStep["type"], noteColor = "amber") => {
    if (!canvasContextMenu) return;
    handleAddNode(type, noteColor, { x: canvasContextMenu.worldX, y: canvasContextMenu.worldY });
    setCanvasContextMenu(null);
  };
  const contextMenuStep = canvasContextMenu?.nodeId
    ? effectiveSteps.find((step) => step.id === canvasContextMenu.nodeId)
    : undefined;
  const contextPasteIds = copiedNodeIds.filter((id) => effectiveSteps.some((step) => step.id === id && step.type !== "trigger"));
  const pasteCopiedNodes = (position?: { x: number; y: number }) => {
    const availableIds = copiedNodeIds.filter((id) => effectiveSteps.some((step) => step.id === id && step.type !== "trigger"));
    if (availableIds.length > 0) handleDuplicateSteps(availableIds, position);
    setCanvasContextMenu(null);
  };
  const restackContextNode = (stepId: string, direction: "front" | "back") => {
    const index = effectiveSteps.findIndex((step) => step.id === stepId);
    if (index < 0) return;
    const nextSteps = [...effectiveSteps];
    const [step] = nextSteps.splice(index, 1);
    if (direction === "front") nextSteps.push(step);
    else nextSteps.unshift(step);
    void onUpdateWorkflow({ steps: nextSteps });
    setCanvasContextMenu(null);
  };
  const addNodeOnContextEdge = (type: "llm" | "agent") => {
    if (!canvasContextMenu?.edge) return;
    const addedId = handleAddNode(
      type,
      "amber",
      { x: canvasContextMenu.worldX, y: canvasContextMenu.worldY },
      undefined,
      canvasContextMenu.edge
    );
    if (addedId) setCanvasContextMenu(null);
  };

  // Wire connect logic (allows fan-out from one output to multiple targets and fan-in from multiple sources to one input)
  const handleConnect = (
    fromStepId: string,
    fromPort: "out" | "true" | "false" | "approve" | "reject",
    targetStepId: string,
    targetInputPort: "text" | "image" | "file" = "text"
  ) => {
    if (fromStepId === targetStepId) return;

    const val = validateConnection(
      fromStepId,
      fromPort,
      targetStepId,
      targetInputPort,
      effectiveSteps
    );
    if (!val.valid) return;

    const updated = addStepEdge(effectiveSteps, fromStepId, fromPort, targetStepId, targetInputPort);
    void onUpdateWorkflow({ steps: updated });
  };

  // Disconnect wire
  const handleDisconnectWire = (
    fromId: string,
    port: "out" | "true" | "false" | "approve" | "reject",
    toId?: string,
    targetPort?: "text" | "image" | "file"
  ) => {
    const updated = removeStepEdge(effectiveSteps, fromId, port, toId, targetPort);
    void onUpdateWorkflow({ steps: updated });
    setSelectedWire(null);
    setHoveredWire(null);
  };
  handleDisconnectWireRef.current = handleDisconnectWire;

  // Start wire drag from Output port (Right edge)
  const handlePortPointerDown = (
    e: React.PointerEvent,
    stepId: string,
    port: "out" | "true" | "false" | "approve" | "reject",
    portX: number,
    portY: number
  ) => {
    setWireDropMenu(null);
    e.stopPropagation();
    if (e.button !== 0) return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);

    setDraggingWire({
      fromStepId: stepId,
      fromPort: port,
      fromDirection: "output",
      startX: portX,
      startY: portY,
      currentX: portX,
      currentY: portY,
      pointerStartX: e.clientX,
      pointerStartY: e.clientY,
      moved: false,
      snappedTargetId: null,
    });
  };

  // Start wire drag from Input port (Left edge) to connect from an output port (supporting fan-in)
  const handleInputPortPointerDown = (
    e: React.PointerEvent,
    stepId: string,
    port: "text" | "image" | "file",
    portX: number,
    portY: number
  ) => {
    setWireDropMenu(null);
    e.stopPropagation();
    if (e.button !== 0) return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);

    setDraggingWire({
      fromStepId: stepId,
      fromPort: "out",
      fromDirection: "input",
      targetInputPort: port,
      startX: portX,
      startY: portY,
      currentX: portX,
      currentY: portY,
      pointerStartX: e.clientX,
      pointerStartY: e.clientY,
      moved: false,
      snappedTargetId: null,
    });
  };

  // Control points calculation for cubic Bezier curve with forward & backward loop handling
  const getCurveControlPoints = (x1: number, y1: number, x2: number, y2: number) => {
    const dx = x2 - x1;
    const dy = y2 - y1;
    let cx1: number, cy1: number, cx2: number, cy2: number;
    if (dx >= 0) {
      const cx = Math.max(40, dx * 0.5);
      cx1 = x1 + cx;
      cy1 = y1;
      cx2 = x2 - cx;
      cy2 = y2;
    } else {
      // Smooth backward loop when target is behind source
      const cx = Math.max(50, Math.min(180, Math.abs(dx) * 0.6));
      const cy = Math.abs(dy) < 40 ? 40 : Math.min(100, Math.abs(dy) * 0.4);
      const signY = dy >= 0 ? 1 : -1;
      cx1 = x1 + cx;
      cy1 = y1 + cy * signY;
      cx2 = x2 - cx;
      cy2 = y2 - cy * signY;
    }
    return { cx1, cy1, cx2, cy2 };
  };

  const getCurvePath = (x1: number, y1: number, x2: number, y2: number) => {
    const { cx1, cy1, cx2, cy2 } = getCurveControlPoints(x1, y1, x2, y2);
    return `M ${x1} ${y1} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x2} ${y2}`;
  };

  const getCurveMidpoint = (x1: number, y1: number, x2: number, y2: number) => {
    const { cx1, cy1, cx2, cy2 } = getCurveControlPoints(x1, y1, x2, y2);
    const midX = 0.125 * x1 + 0.375 * cx1 + 0.375 * cx2 + 0.125 * x2;
    const midY = 0.125 * y1 + 0.375 * cy1 + 0.375 * cy2 + 0.125 * y2;
    return { midX, midY };
  };

  // Execute workflow live across canvas
  const handleTriggerFullRun = async (input: Record<string, string> = runInput) => {
    try {
      trackedActiveRunIdRef.current = null;
      setIsStartingRun(true);
      setLiveRun(null);
      setShowRunDialog(false);
      setStepOutputs({});
      setStepErrors({});
      setStepBranches({});
      setExecutionNotice(null);
      const run = await onRunWorkflow(buildWorkflowRunInput(input));
      trackedActiveRunIdRef.current = run.id;
      setLiveRun(run);
      setSelectedRunId(run.id);
      setIsStartingRun(false);
      await onRefreshRuns();
    } catch (err) {
      setIsStartingRun(false);
      setExecutionNotice(`Run failed: ${err instanceof Error ? err.message : String(err)}`);
      window.setTimeout(() => setExecutionNotice(null), 5000);
    }
  };

  const handleCancelWorkflowRun = async () => {
    if (!trackedRun || !canStopWorkflowRun || isCancellingRun) return;
    setIsCancellingRun(true);
    try {
      const cancelled = await api.cancelWorkflowRun(trackedRun.id);
      setLiveRun(cancelled);
      setSelectedRunId(cancelled.id);
      await onRefreshRuns();
    } catch (err) {
      setExecutionNotice(`Could not cancel workflow: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setIsCancellingRun(false);
    }
  };

  // Run isolated step
  const handleRunStep = async (stepId: string) => {
    try {
      setRunningStepId(stepId);
      setStepOutputs((prev) => {
        const next = { ...prev };
        delete next[stepId];
        return next;
      });
      setStepErrors((prev) => {
        const next = { ...prev };
        delete next[stepId];
        return next;
      });
      setStepBranches((prev) => {
        const next = { ...prev };
        delete next[stepId];
        return next;
      });
      if (hasPendingChanges && !(await onSaveWorkflow())) {
        throw new Error("The latest workflow edits could not be saved. Retry saving before you run this step.");
      }
      const res = await api.runWorkflowStep(workflow.id, stepId, {
        message: "Step test from canvas",
        _workflow_steps: Object.fromEntries(
          Object.entries(stepOutputs).map(([id, output]) => [id, { output }])
        ),
      });
      if (res.status === "failed" || res.status === "timeout") {
        throw new Error(res.output || "Step failed.");
      }
      const branchDecision = res.branch;
      if (branchDecision) {
        setStepBranches((prev) => ({
          ...prev,
          [stepId]: branchDecision,
        }));
      }
      setStepOutputs((prev) => ({
        ...prev,
        [stepId]: res.output || "Step completed.",
      }));
    } catch (err) {
      setStepOutputs((prev) => {
        const next = { ...prev };
        delete next[stepId];
        return next;
      });
      setStepErrors((prev) => ({
        ...prev,
        [stepId]: err instanceof Error ? err.message : String(err),
      }));
    } finally {
      setRunningStepId(null);
    }
  };

  // Resolve human approval
  const handleResolveApproval = async (decision: "approve" | "reject") => {
    if (!trackedRun) return;
    try {
      setActionBusy(true);
      await api.approveWorkflowRun(trackedRun.id, decision, approvalNotes.trim() || undefined);
      setApprovalNotes("");
      const fresh = await api.getWorkflowRun(trackedRun.id);
      setLiveRun(fresh);
      await onRefreshRuns();
    } catch (err) {
      alert(`Approval error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setActionBusy(false);
    }
  };

  const activeRun = useMemo(() => {
    if (selectedRunId) return runs.find((r) => r.id === selectedRunId) || trackedRun || runs[0] || null;
    return trackedRun || runs[0] || null;
  }, [runs, selectedRunId, trackedRun]);

  return (
    <div className="workflow-canvas-root fixed inset-y-0 left-12 right-0 z-40 flex flex-col bg-app text-ink select-none overflow-hidden font-sans">
      {/* Top Floating Completion Notice */}
      {executionNotice && (
        <div className="absolute top-16 left-1/2 -translate-x-1/2 flex items-center gap-2 bg-emerald-50/95 border border-emerald-500/70 text-emerald-800 dark:bg-emerald-950/95 dark:border-emerald-500/80 dark:text-emerald-300 px-4 py-2 rounded-xl text-xs font-semibold shadow-2xl z-50 animate-in fade-in slide-in-from-top duration-200">
          <CheckCircle2 size={15} />
          <span>{executionNotice}</span>
        </div>
      )}

      {/* Top Navigation Bar */}
      <header className="h-14 border-b border-line/80 bg-surface/95 backdrop-blur-md px-4 flex items-center justify-between shrink-0 z-50">
        <div className="flex items-center gap-3">
          {/* Workflow Title Switcher */}
          <div className="relative">
            {editingTitle ? (
              <input
                type="text"
                value={titleInput}
                autoFocus
                onChange={(e) => setTitleInput(e.target.value)}
                onBlur={() => {
                  setEditingTitle(false);
                  if (titleInput.trim() && titleInput !== workflow.name) {
                    void onUpdateWorkflow({ name: titleInput.trim() });
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    setEditingTitle(false);
                    if (titleInput.trim() && titleInput !== workflow.name) {
                      void onUpdateWorkflow({ name: titleInput.trim() });
                    }
                  } else if (e.key === "Escape") {
                    setTitleInput(workflow.name);
                    setEditingTitle(false);
                  }
                }}
                className="bg-raised border border-line rounded-md px-2 py-0.5 text-sm font-semibold text-ink focus:outline-none focus:ring-1 focus:ring-accent"
              />
            ) : (
              <button
                type="button"
                onClick={() => setShowWorkflowMenu(!showWorkflowMenu)}
                className="flex items-center gap-1.5 px-2.5 py-1 rounded-md text-sm font-semibold text-ink hover:bg-hover transition-colors"
              >
                <span>{workflow.name}</span>
                <ChevronDown size={14} className="text-muted" />
              </button>
            )}

            {/* Switcher Dropdown */}
            {showWorkflowMenu && (
              <div className="absolute top-full left-0 mt-1 w-64 rounded-xl border border-line bg-raised/98 shadow-2xl backdrop-blur-md p-1.5 z-50">
                <div className="px-2 py-1 text-[10px] font-bold text-faint uppercase tracking-wider">
                  Workflows
                </div>
                <div className="max-h-56 overflow-y-auto space-y-0.5">
                  {workflows.map((wf) => (
                    <button
                      key={wf.id}
                      type="button"
                      onClick={() => {
                        onSelectWorkflow(wf.id);
                        setShowWorkflowMenu(false);
                      }}
                      className={cn(
                        "w-full text-left px-2.5 py-1.5 rounded-lg text-xs flex items-center justify-between",
                        wf.id === workflow.id
                          ? "bg-hover text-ink font-medium"
                          : "text-ink/85 hover:bg-hover/70"
                      )}
                    >
                      <span className="truncate">{wf.name}</span>
                      {wf.id === workflow.id && <Check size={12} className="text-accent" />}
                    </button>
                  ))}
                </div>
                <div className="h-px bg-hover my-1" />
                <button
                  type="button"
                  onClick={() => {
                    setShowWorkflowMenu(false);
                    onCreateWorkflow();
                  }}
                  className="w-full text-left px-2.5 py-1.5 rounded-lg text-xs font-medium text-accent hover:bg-hover flex items-center gap-1.5"
                >
                  <Plus size={14} />
                  <span>New workflow</span>
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Top Right Controls */}
        <div className="flex items-center gap-2.5">
          {saveError ? (
            <button
              type="button"
              onClick={onRetrySave}
              className="flex items-center gap-1.5 text-[11px] font-medium text-rose-600 dark:text-rose-400 hover:underline"
              title={saveError}
            >
              <AlertTriangle size={13} /> Save failed · Retry
            </button>
          ) : (
            <span className="text-[11px] text-muted" aria-live="polite">
              {isSaving ? "Saving…" : hasPendingChanges ? "Unsaved changes" : "Saved"}
            </span>
          )}
          <button
            type="button"
            onClick={() => setHistoryDrawerOpen(!historyDrawerOpen)}
            className={cn(
              "flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors",
              historyDrawerOpen
                ? "bg-hover text-ink border-line"
                : "text-ink/85 border-line hover:bg-hover/70 hover:text-ink"
            )}
          >
            <History size={14} />
            <span>History</span>
            <span className="px-1.5 py-0.2 rounded-full bg-hover text-[10px] text-muted font-bold border border-line">
              {runs.length}
            </span>
          </button>

          {canStopWorkflowRun && (
            <button
              type="button"
              disabled={isCancellingRun}
              onClick={() => void handleCancelWorkflowRun()}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-rose-600 text-white hover:bg-rose-700 transition-colors disabled:opacity-50"
            >
              {isCancellingRun ? "Stopping…" : "Stop run"}
            </button>
          )}
          <button
            type="button"
            disabled={!canRunWorkflow || isExecutingWorkflow || isSaving || Boolean(saveError)}
            onClick={openRunDialog}
            className="flex items-center gap-2 px-4 py-1.5 rounded-lg text-xs font-semibold bg-ink text-app hover:opacity-90 shadow-md transition-all active:scale-95 disabled:opacity-50"
          >
            {isExecutingWorkflow ? (
              <span className="w-3.5 h-3.5 border-2 border-app border-t-transparent rounded-full animate-spin" />
            ) : (
              <Play size={13} className="fill-current" />
            )}
            <span>{isExecutingWorkflow ? "Running..." : isSaving ? "Saving…" : "Run workflow"}</span>
          </button>
        </div>
      </header>

      {showRunDialog && (
        <div className="absolute inset-0 z-[70] flex items-center justify-center bg-black/45 p-4">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="workflow-run-title"
            className="w-full max-w-lg rounded-2xl border border-line bg-raised p-5 shadow-2xl"
          >
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 id="workflow-run-title" className="text-base font-semibold text-ink">Run {workflow.name}</h2>
                <p className="mt-1 text-xs text-muted">Provide the values this workflow uses, then start one run.</p>
              </div>
              <button
                type="button"
                aria-label="Close run dialog"
                onClick={() => setShowRunDialog(false)}
                className="rounded-lg p-1.5 text-muted hover:bg-hover hover:text-ink"
              >
                <X size={16} />
              </button>
            </div>
            <div className="mt-4 flex flex-col gap-3">
              {runInputKeys.length ? runInputKeys.map((key) => (
                <label key={key} className="flex flex-col gap-1.5 text-xs font-medium text-ink">
                  <span>{key.replace(/[_-]+/g, " ")}</span>
                  <textarea
                    autoFocus={key === runInputKeys[0]}
                    value={runInput[key] || ""}
                    onChange={(event) => setRunInput((current) => ({ ...current, [key]: event.target.value }))}
                    className="min-h-20 resize-y rounded-xl border border-line bg-inset px-3 py-2 text-sm font-normal text-ink outline-none focus:border-accent"
                    placeholder={`Enter ${key.replace(/[_-]+/g, " ")}`}
                  />
                </label>
              )) : (
                <p className="rounded-xl border border-line bg-inset p-3 text-xs text-muted">
                  This workflow does not ask for any input. Start it when you are ready.
                </p>
              )}
              {saveError && <p role="alert" className="text-xs text-rose-600 dark:text-rose-400">Save the workflow before running it: {saveError}</p>}
              <div className="mt-1 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowRunDialog(false)}
                  className="rounded-lg border border-line px-3 py-2 text-xs font-medium text-ink hover:bg-hover"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={!canRunWorkflow || isExecutingWorkflow || isSaving || Boolean(saveError)}
                  onClick={() => void handleTriggerFullRun(runInput)}
                  className="flex items-center gap-2 rounded-lg bg-ink px-3 py-2 text-xs font-semibold text-app hover:opacity-90 disabled:opacity-50"
                >
                  <Play size={12} className="fill-current" /> Run workflow
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Main 2D Canvas Workspace */}
      <div
        ref={containerRef}
        role="application"
        aria-label="Workflow canvas. Click a node to select it, Shift-click to select more, and use arrow keys to move selected nodes."
        tabIndex={0}
        onWheel={handleWheel}
        onPointerDown={handleCanvasPointerDown}
        onPointerMove={handleCanvasPointerMove}
        onPointerUp={handleCanvasPointerUp}
        onPointerCancel={handleCanvasPointerUp}
        onContextMenuCapture={handleCanvasContextMenu}
        className={cn(
          "workflow-canvas-viewport relative flex-1 w-full h-full overflow-hidden select-none",
          resizingNode
            ? "cursor-nwse-resize"
            : tool === "pan" || isPanning
            ? "cursor-grab active:cursor-grabbing"
            : tool === "draw"
            ? "cursor-crosshair"
            : "cursor-default"
        )}
      >
        <svg className="workflow-canvas-grid absolute inset-0 z-0 h-full w-full pointer-events-none" aria-hidden="true">
          <defs>
            <pattern
              id={canvasGridId}
              x={wrapCanvasGrid(pan.x)}
              y={wrapCanvasGrid(pan.y)}
              width={canvasGridStep}
              height={canvasGridStep}
              patternUnits="userSpaceOnUse"
            >
              <circle cx={canvasGridQuarter} cy={canvasGridQuarter} r="1" />
              <g opacity={canvasGridMinorOpacity}>
                <circle cx={canvasGridQuarter * 3} cy={canvasGridQuarter} r="1" />
                <circle cx={canvasGridQuarter} cy={canvasGridQuarter * 3} r="1" />
                <circle cx={canvasGridQuarter * 3} cy={canvasGridQuarter * 3} r="1" />
              </g>
            </pattern>
          </defs>
          <rect width="100%" height="100%" fill={`url(#${canvasGridId})`} />
        </svg>
        {/* Transformable Canvas Root Layer */}
        <div
          style={{
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
            transformOrigin: "0 0",
            "--workflow-zoom": zoom,
            position: "absolute",
            top: 0,
            left: 0,
            width: "100%",
            height: "100%",
          } as React.CSSProperties}
        >
          {/* Freehand Strokes Layer */}
          <svg className="absolute inset-0 w-[10000px] h-[10000px] pointer-events-none -z-10">
            {strokes.map((st) => (
              <path
                key={st.id}
                d={st.points.reduce((acc, p, i) => `${acc} ${i === 0 ? "M" : "L"} ${p.x} ${p.y}`, "")}
                fill="none"
                stroke={st.color}
                strokeWidth={st.mode === "marker" ? 14 : 3}
                strokeOpacity={st.mode === "marker" ? 0.45 : 1}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ))}
            {currentStroke && (
              <path
                d={currentStroke.points.reduce((acc, p, i) => `${acc} ${i === 0 ? "M" : "L"} ${p.x} ${p.y}`, "")}
                fill="none"
                stroke={currentStroke.color}
                strokeWidth={currentStroke.mode === "marker" ? 14 : 3}
                strokeOpacity={currentStroke.mode === "marker" ? 0.45 : 1}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}
          </svg>

          {/* SVG Connection Wires Layer */}
          <svg className="absolute inset-0 w-[10000px] h-[10000px] overflow-visible pointer-events-none z-[1]">
            <style>{`
              @keyframes wireFlow {
                to { stroke-dashoffset: -24; }
              }
              .wire-animating {
                animation: wireFlow 1s linear infinite;
              }
            `}</style>

            {/* Node-to-Node Connections */}
            {effectiveSteps.map((step) => {
              const srcPos = nodePositions[step.id] || { x: 420, y: 140 };
              const { width: nodeW } = getNodeSize(step);
              const srcX = srcPos.x + nodeW + workflowPortCenterOffset(zoom);

              const renderWire = (
                targetId: string,
                port: "out" | "true" | "false" | "approve" | "reject",
                targetPort: "text" | "image" | "file" = "text",
                color: string = "color-mix(in srgb, var(--ink-muted) 55%, transparent)"
              ) => {
                const targetStep = effectiveSteps.find((s) => s.id === targetId);
                if (
                  !targetStep ||
                  targetStep.type === "note" ||
                  targetStep.type === "shape" ||
                  targetStep.type === "section" ||
                  targetStep.type === "text"
                ) {
                  return null;
                }
                const targetPos = nodePositions[targetId] || { x: 420, y: 140 };
                const srcY = srcPos.y + getOutputPortOffsetY(step, port);
                const tgtX = targetPos.x - workflowPortCenterOffset(zoom);
                const tgtY = targetPos.y + (targetStep ? getInputPortOffsetY(targetStep, targetPort) : 48);
                const sourceState = trackedRun?.step_states?.[step.id];
                const sourceTookPort = sourceState !== undefined && (
                  step.type === "condition"
                    ? sourceState.status === "completed" &&
                      (port === "true" ? sourceState.result === true : sourceState.result === false)
                    : step.type === "approval"
                    ? (port === "approve" && sourceState.status === "approved") ||
                      (port === "reject" && sourceState.status === "rejected")
                    : sourceState.status === "completed"
                );
                const isCurrentActive =
                  isExecutingWorkflow && activeExecutionStepId === targetId && sourceTookPort;
                const wireKey = `${step.id}-${port}-${targetId}-${targetPort}`;
                const isSelected =
                  selectedWire?.fromStepId === step.id &&
                  selectedWire?.toStepId === targetId &&
                  selectedWire?.port === port &&
                  (!selectedWire.targetPort || selectedWire.targetPort === targetPort);
                const isHovered =
                  hoveredWire?.fromStepId === step.id &&
                  hoveredWire?.toStepId === targetId &&
                  hoveredWire?.port === port &&
                  (!hoveredWire.targetPort || hoveredWire.targetPort === targetPort);
                const isSelectedOrHovered = isSelected || isHovered;

                const pathData = getCurvePath(srcX, srcY, tgtX, tgtY);
                const { midX, midY } = getCurveMidpoint(srcX, srcY, tgtX, tgtY);

                return (
                  <g
                    key={wireKey}
                    className="wire-interactive pointer-events-auto cursor-pointer group"
                    data-workflow-wire="true"
                    data-workflow-wire-from={step.id}
                    data-workflow-wire-to={targetId}
                    data-workflow-wire-port={port}
                    data-workflow-wire-target-port={targetPort}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      setSelectedWire({ fromStepId: step.id, toStepId: targetId, port, targetPort });
                    }}
                    onPointerEnter={() =>
                      handleWirePointerEnter({ fromStepId: step.id, toStepId: targetId, port, targetPort })
                    }
                    onPointerMove={(e) => {
                      const path = e.currentTarget.querySelector<SVGPathElement>(".wire-hit-path");
                      const matrix = path?.getScreenCTM();
                      if (!path || !matrix) return;
                      const at = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix.inverse());
                      const length = path.getTotalLength();
                      const endClearance = Math.min(28 / zoom, length * 0.25);
                      let nearest = { x: midX, y: midY };
                      let distance = Infinity;
                      for (let i = 0; i <= 40; i++) {
                        const point = path.getPointAtLength(endClearance + (length - endClearance * 2) * i / 40);
                        const nextDistance = Math.hypot(point.x - at.x, point.y - at.y);
                        if (nextDistance < distance) {
                          distance = nextDistance;
                          nearest = { x: point.x, y: point.y };
                        }
                      }
                      setWireActionAt((previous) => previous?.key === wireKey &&
                        Math.hypot(previous.x - nearest.x, previous.y - nearest.y) < 2
                        ? previous : { key: wireKey, ...nearest });
                    }}
                    onPointerLeave={handleWirePointerLeave}
                  >
                    {/* Transparent fat hit-test path for easy hovering/clicking */}
                    <path className="wire-hit-path" d={pathData} fill="none" stroke="transparent" strokeWidth={28 / zoom} />

                    {/* Visible Wire */}
                    <path
                      d={pathData}
                      fill="none"
                      stroke={
                        isSelectedOrHovered
                          ? "#ef4444"
                          : isCurrentActive
                          ? "#a855f7"
                          : color
                      }
                      strokeWidth={isSelectedOrHovered ? 2.5 : isCurrentActive ? 3 : 2}
                      strokeDasharray="4 4"
                      className={isCurrentActive ? "wire-animating" : ""}
                    />

                    {/* Midpoint Disconnect Button (Matching Benchmark Red Circular 'X') */}
                    {isSelectedOrHovered && (
                      <g
                        transform={`translate(${wireActionAt?.key === wireKey ? wireActionAt.x : midX}, ${wireActionAt?.key === wireKey ? wireActionAt.y : midY})`}
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation();
                          e.preventDefault();
                          handleDisconnectWire(step.id, port, targetId, targetPort);
                        }}
                        className="cursor-pointer group/btn"
                      >
                        {/* Generous invisible hit-circle for effortless clicking */}
                        <circle r={20} fill="transparent" />
                        <circle
                          r={12}
                          fill="#ef4444"
                          stroke="#991b1b"
                          strokeWidth={1.5}
                          className="group-hover/btn:scale-125 transition-transform duration-150 drop-shadow-md"
                        />
                        <line x1={-4} y1={-4} x2={4} y2={4} stroke="#ffffff" strokeWidth={2.5} strokeLinecap="round" />
                        <line x1={4} y1={-4} x2={-4} y2={4} stroke="#ffffff" strokeWidth={2.5} strokeLinecap="round" />
                      </g>
                    )}
                  </g>
                );
              };

              const WIRE_COLOR_BY_PORT: Record<"out" | "true" | "false" | "approve" | "reject", string> = {
                out: "color-mix(in srgb, var(--ink-muted) 55%, transparent)",
                true: "#10b981",
                false: "#f59e0b",
                approve: "#10b981",
                reject: "#ef4444",
              };
              const elements = getStepEdges(step).map((edge) =>
                renderWire(
                  edge.target_step_id,
                  edge.port,
                  edge.target_port,
                  WIRE_COLOR_BY_PORT[edge.port]
                )
              );

              return <g key={`wires-${step.id}`}>{elements}</g>;
            })}

            {/* Currently Dragged Elastic Wire */}
            {draggingWire && (() => {
              const x1 =
                draggingWire.fromDirection === "input"
                  ? draggingWire.currentX
                  : draggingWire.startX;
              const y1 =
                draggingWire.fromDirection === "input"
                  ? draggingWire.currentY
                  : draggingWire.startY;
              const x2 =
                draggingWire.fromDirection === "input"
                  ? draggingWire.startX
                  : draggingWire.currentX;
              const y2 =
                draggingWire.fromDirection === "input"
                  ? draggingWire.startY
                  : draggingWire.currentY;

              const pathData = getCurvePath(x1, y1, x2, y2);
              const isSnapped = !!draggingWire.snappedTargetId;
              const isInvalid =
                isSnapped &&
                draggingWire.validationResult &&
                !draggingWire.validationResult.valid;
              const isValid =
                isSnapped &&
                (!draggingWire.validationResult ||
                  draggingWire.validationResult.valid);

              const strokeColor = isInvalid
                ? "#ef4444"
                : isValid
                ? "#10b981"
                : "color-mix(in srgb, var(--ink-muted) 60%, transparent)";

              return (
                <path
                  d={pathData}
                  fill="none"
                  stroke={strokeColor}
                  strokeWidth={2.5}
                  strokeDasharray="5 4"
                  className={isValid ? "wire-animating" : ""}
                />
              );
            })()}

            {wireDropMenu && (() => {
              const source = effectiveSteps.find((step) => step.id === wireDropMenu.fromStepId);
              if (!source) return null;
              const sourcePosition = nodePositions[source.id] || { x: 420, y: 140 };
              const sourceSize = getNodeSize(source);
              const sourceX = sourcePosition.x + sourceSize.width + workflowPortCenterOffset(zoom);
              const sourceY = sourcePosition.y + getOutputPortOffsetY(source, wireDropMenu.fromPort);
              return (
                <path
                  d={getCurvePath(sourceX, sourceY, wireDropMenu.worldX, wireDropMenu.worldY)}
                  fill="none"
                  stroke="color-mix(in srgb, var(--ink-muted) 60%, transparent)"
                  strokeWidth={2.5}
                  strokeDasharray="5 4"
                  className="pointer-events-none"
                />
              );
            })()}

            {/* Freehand Pencil Drawing Layer */}
            {strokes.map((st) => (
              <path
                key={st.id}
                d={st.points.map((p, idx) => `${idx === 0 ? "M" : "L"} ${p.x} ${p.y}`).join(" ")}
                fill="none"
                stroke={st.color ? resolveCanvasInk(st.color) : "#a855f7"}
                strokeWidth={st.mode === "marker" ? 14 : 3}
                strokeOpacity={st.mode === "marker" ? 0.45 : 1}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ))}
            {currentStroke && currentStroke.points.length > 0 && (
              <path
                d={currentStroke.points.map((p, idx) => `${idx === 0 ? "M" : "L"} ${p.x} ${p.y}`).join(" ")}
                fill="none"
                stroke={currentStroke.color ? resolveCanvasInk(currentStroke.color) : "#a855f7"}
                strokeWidth={currentStroke.mode === "marker" ? 14 : 3}
                strokeOpacity={currentStroke.mode === "marker" ? 0.45 : 1}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}
          </svg>

          {/* Connection Limitation Badge on Dragged Wire ("Gives text, not image", etc.) */}
          {draggingWire &&
            draggingWire.snappedTargetId &&
            draggingWire.validationResult &&
            !draggingWire.validationResult.valid && (() => {
              const x1 =
                draggingWire.fromDirection === "input"
                  ? draggingWire.currentX
                  : draggingWire.startX;
              const y1 =
                draggingWire.fromDirection === "input"
                  ? draggingWire.currentY
                  : draggingWire.startY;
              const x2 =
                draggingWire.fromDirection === "input"
                  ? draggingWire.startX
                  : draggingWire.currentX;
              const y2 =
                draggingWire.fromDirection === "input"
                  ? draggingWire.startY
                  : draggingWire.currentY;
              const { midX, midY } = getCurveMidpoint(x1, y1, x2, y2);

              return (
                <div
                  style={{
                    left: `${midX}px`,
                    top: `${midY}px`,
                  }}
                  className="absolute pointer-events-none -translate-x-1/2 -translate-y-1/2 px-3 py-1 rounded-full bg-raised border border-red-500/90 shadow-xl shadow-black/80 text-red-600 dark:text-red-400 text-xs font-medium whitespace-nowrap z-50 select-none animate-in fade-in zoom-in-95 duration-100 flex items-center justify-center"
                >
                  {draggingWire.validationResult.error}
                </div>
              );
            })()}

          {/* Ghost Preview Layer (for shapes & notes placement & eraser cursor) */}
          {ghostPos && tool === "shape" && (() => {
            const shapeDef = SHAPE_DEFAULT_SIZES[activeShapeKind] || { width: 208, height: 128 };
            const preview = shapeDragPreview || {
              x: ghostPos.x - shapeDef.width / 2,
              y: ghostPos.y - shapeDef.height / 2,
              width: shapeDef.width,
              height: shapeDef.height,
            };
            return (
              <div
                style={{
                  transform: `translate(${preview.x}px, ${preview.y}px)`,
                  width: `${preview.width}px`,
                  height: `${preview.height}px`,
                  position: "absolute",
                  pointerEvents: "none",
                  opacity: 0.65,
                  zIndex: 35,
                }}
              >
                <ShapeSurfaceSvg
                  shape={activeShapeKind}
                  color={activeShapeColor}
                  width={preview.width}
                  height={preview.height}
                  dashed
                />
              </div>
            );
          })()}

          {ghostPos && tool === "note" && (
            <div
              data-kind="note"
              aria-hidden="true"
              style={{
                transform: `translate(${ghostPos.x - 120}px, ${ghostPos.y - 120}px)`,
                width: "240px",
                height: "240px",
                position: "absolute",
                zIndex: 35,
                "--wfn-note": noteToneVar(activeNoteTone),
              } as React.CSSProperties}
              className="workflow-note-ghost"
            />
          )}

          {tool === "draw" && drawMode === "eraser" && ghostPos && (
            <div
              style={{
                transform: `translate(${ghostPos.x}px, ${ghostPos.y}px)`,
                position: "absolute",
                pointerEvents: "none",
                zIndex: 35,
              }}
              className="-translate-x-1/2 -translate-y-1/2 w-8 h-8 rounded-full border-2 border-dashed border-red-400 bg-red-500/10"
            />
          )}

          {/* Workflow Canvas Nodes (including draggable Trigger nodes) */}
          {effectiveSteps.map((step) => {
            const pos = nodePositions[step.id] || { x: 420, y: 140 };
            const isSelected = selectedNodeIds.includes(step.id) || selectedNodeId === step.id;
            const isLocked = lockedNodes.has(step.id);
            const isRunningThis =
              runningStepId === step.id || (isExecutingWorkflow && activeExecutionStepId === step.id);
            const stepRunState = trackedRun?.step_states?.[step.id];
            const isCompleted = stepRunState?.status === "completed" || Boolean(stepOutputs[step.id] && !stepErrors[step.id]);
            const outputText = stepOutputs[step.id] || stepRunState?.output;
            const stepError = stepErrors[step.id] || stepRunState?.error;
            const isTargetSnapped = draggingWire?.snappedTargetId === step.id;
            const { width: nodeW, height: nodeH, cfg } = getNodeSize(step);
            const isResizingThis = resizingNode?.stepId === step.id;
            const isDraggingThis = draggingNodeId === step.id;
            const nodeKindLabel =
              step.type === "trigger" ? "Trigger" :
              step.type === "llm" ? "LLM" :
              step.type === "agent" || step.type === "action" ? "Agent" :
              step.type === "condition" ? "Condition" :
              step.type === "approval" ? "Approval" : "End";
            const defaultNamePrefix =
              step.type === "trigger" ? "Trigger" :
              step.type === "llm" ? "LLM Step" :
              step.type === "agent" || step.type === "action" ? "Agent Action" :
              step.type === "condition" ? "Condition" :
              step.type === "approval" ? "Human Approval" : "End";
            const isGeneratedName = !step.name || new RegExp(`^${defaultNamePrefix}(?: \\d+)?$`, "i").test(step.name.trim());
            const usesCardShell = !["note", "shape", "section", "text"].includes(step.type);
            const hasCardFrame = usesCardShell || step.type === "note";
            const shellLabelHeight = usesCardShell ? 22 : 0;
            const portCenterOffset = workflowPortCenterOffset(zoom);
            const selectedAgent = agents.find((agent) => agent.id === Number(step.agent_id)) ?? agents[0];
            const resolvedModel = resolveWorkflowStepModel(step, modelOptions, engines, selectedAgent);
            const renderModelSelect = (maxWidthClass: string, toneClass: string) => {
              const needsReselection = resolvedModel.kind === "legacy-needs-provider";
              const isConditionAuto = step.type === "condition" && resolvedModel.kind === "agent-default";
              const providerTitle = resolvedModel.kind !== "legacy-needs-provider"
                ? resolvedModel.providerLabel
                : resolvedModel.matchingProviders.length > 0
                ? `Select provider (${resolvedModel.matchingProviders.join(", ")})`
                : "Select provider";
              return (
                <Select
                  value={resolvedModel.key}
                  onChange={(e) => {
                    const picked = decodeWorkflowModelKey(e.target.value);
                    handleUpdateStep(step.id, { provider: picked.provider, model: picked.model });
                  }}
                  title={providerTitle ?? undefined}
                  containerClassName={cn("w-auto min-w-0", maxWidthClass)}
                  triggerClassName={cn("workflow-model-pill-trigger h-7 !py-0 !px-2 text-xs rounded-full border-0 bg-transparent hover:bg-hover min-w-0", toneClass)}
                  triggerLabel={
                    <span className="workflow-model-pill-label">
                      <span className={cn("truncate", needsReselection && "text-amber-600 dark:text-amber-400")}>
                        {resolvedModel.label}
                      </span>
                      {needsReselection ? (
                        <span className="workflow-model-provider">Select provider</span>
                      ) : null}
                    </span>
                  }
                  leadingIcon={
                    isConditionAuto ? undefined : (
                      <span className="workflow-model-provider-mark" aria-hidden="true">
                        {needsReselection
                          ? "?"
                          : resolvedModel.providerLabel?.slice(0, 1).toUpperCase() ?? "M"}
                      </span>
                    )
                  }
                  menuClassName="bg-raised border-line text-ink z-50 max-h-56"
                  options={buildModelSelectOptions(step.type, resolvedModel)}
                />
              );
            };
            const renderStepResult = () => {
              if (!stepError && !outputText) return null;
              return (
                <div
                  className={cn(
                    "workflow-result-panel shrink-0 rounded-xl border p-2.5 flex flex-col gap-1.5",
                    stepError ? "is-failed" : "is-completed"
                  )}
                  role={stepError ? "alert" : "status"}
                >
                  <div className="flex items-center justify-between text-[11px] font-medium">
                    <span className="flex items-center gap-1.5 font-semibold text-ink">
                      {stepError ? (
                        <AlertTriangle size={12} className="text-rose-600 dark:text-rose-400" />
                      ) : (
                        <CheckCircle2 size={12} className="text-emerald-600 dark:text-emerald-400" />
                      )}
                      <span>Result</span>
                    </span>
                    {outputText && (
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            await navigator.clipboard.writeText(outputText);
                            setCopiedStepId(step.id);
                            window.setTimeout(() => setCopiedStepId((current) => current === step.id ? null : current), 2000);
                          } catch {
                            setExecutionNotice("Clipboard access was blocked. Select and copy the result manually.");
                            window.setTimeout(() => setExecutionNotice(null), 4000);
                          }
                        }}
                        className="text-muted hover:text-ink flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded hover:bg-hover transition-colors"
                        title="Copy result to clipboard"
                      >
                        {copiedStepId === step.id ? (
                          <><Check size={11} className="text-emerald-600 dark:text-emerald-400" /><span className="text-emerald-600 dark:text-emerald-400">Copied</span></>
                        ) : (
                          <><Copy size={11} /><span>Copy</span></>
                        )}
                      </button>
                    )}
                  </div>
                  <div className={cn(
                    "text-xs rounded-lg p-2.5 whitespace-pre-wrap font-sans max-h-44 overflow-y-auto leading-relaxed border",
                    stepError ? "border-rose-500/25 bg-rose-500/5 text-rose-700 dark:text-rose-300" : "border-line bg-inset/80 text-ink/85"
                  )}>
                    {stepError || outputText}
                  </div>
                </div>
              );
            };

            return (
              <div
                key={step.id}
                data-workflow-step-id={step.id}
                data-kind={step.type}
                data-selected={isSelected ? "true" : undefined}
                data-locked={isLocked ? "true" : undefined}
                data-dragging={isDraggingThis ? "true" : undefined}
                data-resizing={isResizingThis ? "true" : undefined}
                data-snap-target={isTargetSnapped ? "true" : undefined}
                data-status={isRunningThis ? "running" : isCompleted ? "completed" : stepError ? "failed" : undefined}
                onPointerDownCapture={(e) => {
                  if (tool !== "select" || e.button === 1) return;
                  const target = e.target instanceof Element ? e.target : null;
                  if (target?.closest(".workflow-node-toolbar, .workflow-select-menu, .workflow-port, .workflow-resize-grip")) return;
                  setSelectedNodeId(step.id);
                  setSelectedWire(null);
                  if (!e.shiftKey && !e.ctrlKey && !e.metaKey && !selectedNodeIds.includes(step.id)) {
                    setSelectedNodeIds([step.id]);
                  }
                }}
                onPointerDown={(e) => handleNodePointerDown(e, step.id)}
                onPointerOverCapture={handleNodePointerOverCapture}
                onPointerEnter={() => setHoveredNodeId(step.id)}
                onPointerLeave={(e) => {
                  const next = e.relatedTarget;
                  if (!(next instanceof Node) || !e.currentTarget.contains(next)) setHoveredNodeId(null);
                }}
                className={cn(
                  "workflow-node group/node",
                  step.type === "note"
                    ? "select-none"
                    : step.type === "shape"
                    ? "rounded-none border-0 shadow-none p-0 bg-transparent backdrop-blur-none flex items-center justify-center select-none"
                    : step.type === "section"
                    ? (step.color === "amber"
                        ? "rounded-2xl border shadow-2xl backdrop-blur-md p-4 flex flex-col gap-3 bg-amber-500/10 border-amber-500/50 border-dashed text-amber-900 dark:text-amber-200 z-0"
                        : step.color === "emerald"
                        ? "rounded-2xl border shadow-2xl backdrop-blur-md p-4 flex flex-col gap-3 bg-emerald-500/10 border-emerald-500/50 border-dashed text-emerald-900 dark:text-emerald-200 z-0"
                        : step.color === "blue"
                        ? "rounded-2xl border shadow-2xl backdrop-blur-md p-4 flex flex-col gap-3 bg-blue-500/10 border-blue-500/50 border-dashed text-blue-900 dark:text-blue-200 z-0"
                        : step.color === "purple"
                        ? "rounded-2xl border shadow-2xl backdrop-blur-md p-4 flex flex-col gap-3 bg-purple-500/10 border-purple-500/50 border-dashed text-purple-900 dark:text-purple-200 z-0"
                        : "rounded-2xl border shadow-2xl backdrop-blur-md p-4 flex flex-col gap-3 bg-inset/50 border-line border-dashed text-ink z-0")
                    : step.type === "text"
                    ? "rounded-2xl border border-transparent hover:border-line p-2 shadow-none backdrop-blur-none z-10 flex flex-col gap-3"
                    : "workflow-node-shell z-10",
                  isSelected
                    ? step.type === "shape" || step.type === "section" || step.type === "text"
                      ? "border-ink ring-2 ring-ink/15"
                      : ""
                    : isRunningThis && !usesCardShell
                    ? "border-purple-500/70 ring-2 ring-purple-500/25"
                    : isTargetSnapped && !usesCardShell
                    ? "border-emerald-400 ring-2 ring-emerald-400/40"
                    : usesCardShell
                    ? ""
                    : step.type === "note" || step.type === "shape" || step.type === "section" || step.type === "text"
                    ? ""
                    : "border-line hover:border-muted/50",
                  pulsingNodeId === step.id && "ring-4 ring-purple-400 shadow-xl shadow-purple-500/50 scale-[1.03]"
                )}
                style={{
                  transform: `translate(${pos.x}px, ${pos.y - shellLabelHeight}px)`,
                  "--workflow-zoom": zoom,
                  position: "absolute",
                  touchAction: "none",
                  width: `${nodeW}px`,
                  height: !usesCardShell && nodeH ? `${nodeH + shellLabelHeight}px` : undefined,
                  minWidth: `${cfg.minWidth}px`,
                  maxWidth: `${cfg.maxWidth}px`,
                  minHeight: usesCardShell && nodeH
                    ? `${Math.max(nodeH, cfg.minHeight ?? 0) + shellLabelHeight}px`
                    : cfg.minHeight
                    ? `${cfg.minHeight + shellLabelHeight}px`
                    : undefined,
                  maxHeight: !usesCardShell && cfg.maxHeight ? `${cfg.maxHeight + shellLabelHeight}px` : undefined,
                  ...(step.type === "note"
                    ? {
                        "--wfn-note": noteToneVar(step.tone),
                        "--wfn-note-ink": resolveNoteInkColor(step.ink),
                      }
                    : {}),
                  zIndex:
                    isSelected
                      ? 40
                      : step.type === "section"
                      ? 0
                      : step.type === "shape"
                      ? 2
                      : step.type === "note"
                      ? 5
                      : 10,
                  transition:
                    isResizingThis || isDraggingThis
                      ? "none"
                      : "width 200ms cubic-bezier(0.23, 1, 0.32, 1), height 200ms cubic-bezier(0.23, 1, 0.32, 1), border-color 160ms cubic-bezier(0.23, 1, 0.32, 1), box-shadow 160ms cubic-bezier(0.23, 1, 0.32, 1)",
                } as React.CSSProperties}
              >
                {step.type === "note" && isLocked && (
                  <span className="workflow-note-label-bare" role="img" aria-label="Locked">
                    <Lock />
                  </span>
                )}
                {/* Keep the node name in its own shell row, separate from the card surface. */}
                {usesCardShell && (
                  <div className="workflow-node-label">
                    {step.type === "trigger" ? (
                      <>
                        <Zap className="text-amber-600 dark:text-amber-400 fill-amber-400" />
                      </>
                    ) : step.type === "llm" ? (
                      <>
                        <Sparkles className="text-purple-600 dark:text-purple-400" />
                      </>
                    ) : step.type === "agent" || step.type === "action" ? (
                      <>
                        <Bot className="text-blue-600 dark:text-blue-400" />
                      </>
                    ) : step.type === "condition" ? (
                      <>
                        <GitBranch className="text-amber-600 dark:text-amber-400" />
                      </>
                    ) : step.type === "approval" ? (
                      <>
                        <ShieldAlert className="text-rose-600 dark:text-rose-400" />
                      </>
                    ) : (
                      <>
                        <CheckCircle2 className="text-emerald-600 dark:text-emerald-400" />
                      </>
                    )}
                    <input
                      value={isGeneratedName ? "" : step.name || ""}
                      placeholder={nodeKindLabel}
                      aria-label={`Node name, ${nodeKindLabel}`}
                      readOnly={isLocked}
                      onChange={(event) => handleUpdateStep(step.id, { name: event.target.value })}
                      className="workflow-node-title"
                    />
                    {isLocked && <Lock aria-label="Locked" />}
                    {isRunningThis ? (
                      <span className="workflow-node-status is-running"><span />Running</span>
                    ) : stepError ? (
                      <span className="workflow-node-status is-failed"><AlertTriangle />Failed</span>
                    ) : isCompleted ? (
                      <span className="workflow-node-status is-completed"><CheckCircle2 />Completed</span>
                    ) : null}
                  </div>
                )}

                {/* Floating toolbar for note styling and actions */}
                {isSelected && step.type === "note" && (() => {
                  const currentTone = normalizeNoteTone(step.tone);
                  const currentInk = normalizeNoteInk(step.ink);
                  const currentFont = normalizeNoteFont(step.font);
                  const currentSize = normalizeNoteSize(step.size);
                  const currentAlign = normalizeNoteAlign(step.align);
                  const currentSizeMeta = NOTE_SIZE_OPTIONS.find((opt) => opt.value === currentSize)?.pixels ?? 18;
                  const AlignIcon =
                    currentAlign === "center"
                      ? AlignCenter
                      : currentAlign === "end"
                      ? AlignRight
                      : currentAlign === "justify"
                      ? AlignJustify
                      : AlignLeft;
                  return (
                    <div
                      className="workflow-node-toolbar workflow-note-toolbar absolute -top-12 left-1/2 -translate-x-1/2 flex items-center border rounded-full z-50 select-none"
                      onPointerDown={(e) => e.stopPropagation()}
                    >
                      {!isLocked && (
                        <>
                          {/* Note colour */}
                          <div className="relative">
                            <button
                              type="button"
                              data-popover-trigger="true"
                              onClick={() =>
                                setOpenNoteMenu(
                                  openNoteMenu?.id === step.id && openNoteMenu.type === "tone"
                                    ? null
                                    : { id: step.id, type: "tone" }
                                )
                              }
                              className="workflow-note-toolbar-select transition-colors"
                              aria-label={`Note colour: ${NOTE_TONE_CONFIG[currentTone].label}`}
                              aria-expanded={openNoteMenu?.id === step.id && openNoteMenu.type === "tone"}
                            >
                              <span
                                className="workflow-note-swatch"
                                style={{ "--wfn-swatch": NOTE_TONE_CONFIG[currentTone].cssVar } as React.CSSProperties}
                              />
                              <ChevronDown aria-hidden="true" />
                            </button>
                            {openNoteMenu?.id === step.id && openNoteMenu.type === "tone" && (
                              <div
                                className="workflow-note-popover popover-dropdown absolute top-full mt-2 left-0 animate-in fade-in slide-in-from-top-1 duration-150"
                                role="menu"
                                aria-label="Note colour"
                              >
                                {NOTE_TONES.map((option) => {
                                  const selected = currentTone === option.value;
                                  return (
                                    <button
                                      key={option.value}
                                      type="button"
                                      role="menuitemradio"
                                      aria-checked={selected}
                                      onClick={() => {
                                        handleUpdateStep(step.id, {
                                          tone: option.value,
                                          color: option.value,
                                        });
                                        setOpenNoteMenu(null);
                                      }}
                                      className={cn("workflow-note-picker-row", selected && "is-selected")}
                                    >
                                      <span className="workflow-note-picker-tile">
                                        <span
                                          className="workflow-note-swatch"
                                          style={{ "--wfn-swatch": NOTE_TONE_CONFIG[option.value].cssVar } as React.CSSProperties}
                                        />
                                      </span>
                                      <span className="workflow-note-picker-body">
                                        <span className="workflow-note-picker-name">{option.label}</span>
                                      </span>
                                      {selected && <Check className="workflow-note-picker-check" aria-hidden="true" />}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </div>

                          {/* Text colour */}
                          <div className="relative">
                            <button
                              type="button"
                              data-popover-trigger="true"
                              onClick={() =>
                                setOpenNoteMenu(
                                  openNoteMenu?.id === step.id && openNoteMenu.type === "ink"
                                    ? null
                                    : { id: step.id, type: "ink" }
                                )
                              }
                              className="workflow-note-toolbar-select transition-colors"
                              aria-label={`Text colour: ${NOTE_INK_OPTIONS.find((o) => o.value === currentInk)?.label ?? "Default"}`}
                              aria-expanded={openNoteMenu?.id === step.id && openNoteMenu.type === "ink"}
                            >
                              <span
                                className="workflow-note-swatch"
                                style={{ "--wfn-swatch": resolveNoteInkColor(currentInk) } as React.CSSProperties}
                              />
                              <ChevronDown aria-hidden="true" />
                            </button>
                            {openNoteMenu?.id === step.id && openNoteMenu.type === "ink" && (
                              <div
                                className="workflow-note-popover popover-dropdown absolute top-full mt-2 left-0 animate-in fade-in slide-in-from-top-1 duration-150"
                                role="menu"
                                aria-label="Text colour"
                              >
                                {NOTE_INK_OPTIONS.map((option) => {
                                  const selected = currentInk === option.value;
                                  return (
                                    <button
                                      key={option.value}
                                      type="button"
                                      role="menuitemradio"
                                      aria-checked={selected}
                                      onClick={() => {
                                        handleUpdateStep(step.id, { ink: option.value });
                                        setOpenNoteMenu(null);
                                      }}
                                      className={cn("workflow-note-picker-row", selected && "is-selected")}
                                    >
                                      <span className="workflow-note-picker-tile">
                                        <span
                                          className="workflow-note-swatch"
                                          style={{ "--wfn-swatch": resolveNoteInkColor(option.value) } as React.CSSProperties}
                                        />
                                      </span>
                                      <span className="workflow-note-picker-body">
                                        <span className="workflow-note-picker-name">{option.label}</span>
                                      </span>
                                      {selected && <Check className="workflow-note-picker-check" aria-hidden="true" />}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </div>

                          <span className="workflow-note-toolbar-sep" aria-hidden="true" />

                          {/* Font */}
                          <div className="relative">
                            <button
                              type="button"
                              data-popover-trigger="true"
                              onClick={() =>
                                setOpenNoteMenu(
                                  openNoteMenu?.id === step.id && openNoteMenu.type === "font"
                                    ? null
                                    : { id: step.id, type: "font" }
                                )
                              }
                              className="workflow-note-toolbar-select transition-colors"
                              aria-label={`Font: ${currentFont === "mono" ? "Mono" : "Sans"}`}
                              aria-expanded={openNoteMenu?.id === step.id && openNoteMenu.type === "font"}
                            >
                              <span className="workflow-note-font-sample" data-font={currentFont} aria-hidden="true">
                                Aa
                              </span>
                              <ChevronDown aria-hidden="true" />
                            </button>
                            {openNoteMenu?.id === step.id && openNoteMenu.type === "font" && (
                              <div
                                className="workflow-note-popover popover-dropdown absolute top-full mt-2 left-0 animate-in fade-in slide-in-from-top-1 duration-150"
                                role="menu"
                                aria-label="Font"
                              >
                                {NOTE_FONT_OPTIONS.map((option) => {
                                  const selected = currentFont === option.value;
                                  return (
                                    <button
                                      key={option.value}
                                      type="button"
                                      role="menuitemradio"
                                      aria-checked={selected}
                                      onClick={() => {
                                        handleUpdateStep(step.id, { font: option.value });
                                        setOpenNoteMenu(null);
                                      }}
                                      className={cn("workflow-note-picker-row", selected && "is-selected")}
                                    >
                                      <span className="workflow-note-picker-tile">
                                        <span className="workflow-note-font-sample" data-font={option.value} aria-hidden="true">
                                          Aa
                                        </span>
                                      </span>
                                      <span className="workflow-note-picker-body">
                                        <span className="workflow-note-picker-name">{option.label}</span>
                                      </span>
                                      {selected && <Check className="workflow-note-picker-check" aria-hidden="true" />}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </div>

                          {/* Text size */}
                          <div className="relative">
                            <button
                              type="button"
                              data-popover-trigger="true"
                              onClick={() =>
                                setOpenNoteMenu(
                                  openNoteMenu?.id === step.id && openNoteMenu.type === "size"
                                    ? null
                                    : { id: step.id, type: "size" }
                                )
                              }
                              className="workflow-note-toolbar-select transition-colors"
                              aria-label={`Text size: ${NOTE_SIZE_OPTIONS.find((o) => o.value === currentSize)?.label ?? "Medium"}`}
                              aria-expanded={openNoteMenu?.id === step.id && openNoteMenu.type === "size"}
                            >
                              <span>{currentSizeMeta}px</span>
                              <ChevronDown aria-hidden="true" />
                            </button>
                            {openNoteMenu?.id === step.id && openNoteMenu.type === "size" && (
                              <div
                                className="workflow-note-popover popover-dropdown absolute top-full mt-2 left-0 animate-in fade-in slide-in-from-top-1 duration-150"
                                role="menu"
                                aria-label="Text size"
                              >
                                {NOTE_SIZE_OPTIONS.map((option, index) => {
                                  const selected = currentSize === option.value;
                                  return (
                                    <button
                                      key={option.value}
                                      type="button"
                                      role="menuitemradio"
                                      aria-checked={selected}
                                      onClick={() => {
                                        handleUpdateStep(step.id, { size: option.value });
                                        setOpenNoteMenu(null);
                                      }}
                                      className={cn("workflow-note-picker-row", selected && "is-selected")}
                                    >
                                      <span className="workflow-note-picker-tile">
                                        <span className="workflow-note-font-sample" data-step={index + 1} aria-hidden="true">
                                          Aa
                                        </span>
                                      </span>
                                      <span className="workflow-note-picker-body">
                                        <span className="workflow-note-picker-name">{option.label}</span>
                                        <span className="workflow-note-picker-chip">{option.pixels}px</span>
                                      </span>
                                      {selected && <Check className="workflow-note-picker-check" aria-hidden="true" />}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </div>

                          {/* Alignment */}
                          <div className="relative">
                            <button
                              type="button"
                              data-popover-trigger="true"
                              onClick={() =>
                                setOpenNoteMenu(
                                  openNoteMenu?.id === step.id && openNoteMenu.type === "align"
                                    ? null
                                    : { id: step.id, type: "align" }
                                )
                              }
                              className="workflow-note-toolbar-select transition-colors"
                              aria-label={`Alignment: ${NOTE_ALIGN_OPTIONS.find((o) => o.value === currentAlign)?.label ?? "Left"}`}
                              aria-expanded={openNoteMenu?.id === step.id && openNoteMenu.type === "align"}
                            >
                              <AlignIcon aria-hidden="true" />
                              <ChevronDown aria-hidden="true" />
                            </button>
                            {openNoteMenu?.id === step.id && openNoteMenu.type === "align" && (
                              <div
                                className="workflow-note-popover popover-dropdown absolute top-full mt-2 left-0 animate-in fade-in slide-in-from-top-1 duration-150"
                                role="menu"
                                aria-label="Alignment"
                              >
                                {NOTE_ALIGN_OPTIONS.map((option) => {
                                  const selected = currentAlign === option.value;
                                  const OptionIcon =
                                    option.value === "center"
                                      ? AlignCenter
                                      : option.value === "end"
                                      ? AlignRight
                                      : option.value === "justify"
                                      ? AlignJustify
                                      : AlignLeft;
                                  return (
                                    <button
                                      key={option.value}
                                      type="button"
                                      role="menuitemradio"
                                      aria-checked={selected}
                                      onClick={() => {
                                        handleUpdateStep(step.id, { align: option.value });
                                        setOpenNoteMenu(null);
                                      }}
                                      className={cn("workflow-note-picker-row", selected && "is-selected")}
                                    >
                                      <span className="workflow-note-picker-tile">
                                        <OptionIcon aria-hidden="true" />
                                      </span>
                                      <span className="workflow-note-picker-body">
                                        <span className="workflow-note-picker-name">{option.label}</span>
                                      </span>
                                      {selected && <Check className="workflow-note-picker-check" aria-hidden="true" />}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </div>

                          {/* Bold */}
                          <button
                            type="button"
                            aria-label="Bold"
                            aria-pressed={Boolean(step.bold)}
                            onClick={() => handleUpdateStep(step.id, { bold: !step.bold })}
                            className="workflow-note-toolbar-btn flex items-center justify-center transition-colors"
                          >
                            <Bold aria-hidden="true" />
                          </button>

                          <span className="workflow-note-toolbar-sep" aria-hidden="true" />
                        </>
                      )}

                      {/* Duplicate */}
                      <button
                        type="button"
                        aria-label="Duplicate note"
                        onClick={() => handleDuplicateStep(step.id)}
                        className="workflow-note-toolbar-btn flex items-center justify-center transition-colors"
                      >
                        <CopyPlus aria-hidden="true" />
                      </button>

                      <span className="workflow-note-toolbar-sep" aria-hidden="true" />

                      {/* Lock / Unlock */}
                      <button
                        type="button"
                        aria-label={isLocked ? "Unlock note" : "Lock note"}
                        aria-pressed={isLocked}
                        onClick={() => handleToggleLock(step.id)}
                        className="workflow-note-toolbar-btn flex items-center justify-center transition-colors"
                      >
                        {isLocked ? <Lock aria-hidden="true" /> : <Unlock aria-hidden="true" />}
                      </button>

                      {/* Delete is unavailable while the shape is locked */}
                      {!isLocked && (
                        <button
                          type="button"
                          data-tone="danger"
                          aria-label="Delete note"
                          onClick={() => handleDeleteStep(step.id)}
                          className="workflow-note-toolbar-btn flex items-center justify-center transition-colors"
                        >
                          <Trash2 aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  );
                })()}

                {/* Floating Action Bar above selected Shape Node */}
                {isSelected && step.type === "shape" && (
                  <div
                    className="workflow-node-toolbar absolute -top-12 left-1/2 -translate-x-1/2 flex items-center gap-1 bg-raised/95 border border-line shadow-pop px-2 py-1 rounded-full z-50 text-xs select-none"
                    onPointerDown={(e) => e.stopPropagation()}
                  >
                    {/* Shape Kind Dropdown */}
                    <div className="relative">
                      <button
                        type="button"
                        onClick={() =>
                          setOpenShapeMenu(
                            openShapeMenu?.id === step.id && openShapeMenu.type === "kind"
                              ? null
                              : { id: step.id, type: "kind" }
                          )
                        }
                        className="workflow-shape-kind-trigger flex items-center justify-center gap-1 rounded-lg hover:bg-hover text-ink/85 transition-colors"
                        data-popover-trigger="true"
                        aria-label={`Shape: ${step.shape || "rectangle"}`}
                        aria-expanded={openShapeMenu?.id === step.id && openShapeMenu.type === "kind"}
                      >
                        <ShapeGlyph shape={(step.shape || "rectangle") as ShapeKind} />
                        <ChevronDown size={11} className="text-faint" />
                      </button>
                      {openShapeMenu?.id === step.id && openShapeMenu.type === "kind" && (
                        <div className="workflow-shape-kind-popover popover-dropdown absolute top-full mt-2 left-0 rounded-2xl bg-raised border border-line shadow-2xl z-50 flex flex-col animate-in fade-in slide-in-from-top-1 duration-150">
                          {(
                            [
                              "rectangle",
                              "circle",
                              "diamond",
                              "triangle",
                              "inverted",
                              "oval",
                              "star",
                            ] as ShapeKind[]
                          ).map((kind) => {
                            const selected = (step.shape || "rectangle") === kind;
                            const label = kind === "inverted" ? "Inverted triangle" : kind[0].toUpperCase() + kind.slice(1);
                            return (
                              <button
                                key={kind}
                                type="button"
                                onClick={() => {
                                  handleUpdateStep(step.id, { shape: kind });
                                  setOpenShapeMenu(null);
                                }}
                                className={cn("workflow-shape-kind-option", selected && "is-selected")}
                                title={label}
                                aria-label={label}
                                aria-pressed={selected}
                              >
                                <span className="workflow-shape-option-icon"><ShapeGlyph shape={kind} /></span>
                                <span className="workflow-shape-option-label">{label}</span>
                                {selected && <Check className="workflow-shape-option-check" size={16} />}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>

                    {/* Color Dropdown */}
                    <div className="relative">
                      <button
                        type="button"
                        onClick={() =>
                          setOpenShapeMenu(
                            openShapeMenu?.id === step.id && openShapeMenu.type === "color"
                              ? null
                              : { id: step.id, type: "color" }
                          )
                        }
                        className="workflow-shape-color-trigger flex items-center justify-center gap-1 rounded-lg hover:bg-hover text-ink/85 transition-colors"
                        aria-label="Pick shape outline color"
                        data-popover-trigger="true"
                        aria-expanded={openShapeMenu?.id === step.id && openShapeMenu.type === "color"}
                      >
                        <span
                          className="w-3.5 h-3.5 rounded-full border border-ink/20"
                          style={{ backgroundColor: resolveCanvasInk(step.color) }}
                        />
                        <ChevronDown size={11} className="text-faint" />
                      </button>
                      {openShapeMenu?.id === step.id && openShapeMenu.type === "color" && (
                        <div className="workflow-shape-color-popover popover-dropdown absolute top-full mt-2 left-0 p-1.5 rounded-xl bg-raised border border-line shadow-2xl z-50 flex items-center gap-1.5 animate-in fade-in duration-100">
                          {CANVAS_COLOR_PALETTE.map((c) => (
                            <button
                              key={c.name}
                              type="button"
                              onClick={() => {
                                handleUpdateStep(step.id, { color: c.hex });
                                setOpenShapeMenu(null);
                              }}
                              className={cn(
                                "w-5 h-5 rounded-full transition-transform hover:scale-115",
                                resolveCanvasInk(step.color) === resolveCanvasInk(c.hex)
                                  ? "ring-2 ring-ink ring-offset-2 ring-offset-raised scale-110"
                                  : ""
                              )}
                              style={{ backgroundColor: resolveCanvasInk(c.hex) }}
                              title={c.label}
                            />
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="w-[1px] h-3.5 bg-line mx-0.5" />

                    {/* Duplicate */}
                    <button
                      type="button"
                      disabled={isLocked}
                      onClick={() => handleDuplicateStep(step.id)}
                      className="p-1.5 text-muted hover:text-ink rounded-lg hover:bg-hover transition-colors disabled:opacity-30"
                      aria-label="Duplicate shape"
                    >
                      <CopyPlus size={14} />
                    </button>

                    {/* Lock */}
                    <button
                      type="button"
                      onClick={() => handleToggleLock(step.id)}
                      className={cn(
                        "p-1.5 rounded-lg transition-colors",
                        isLocked
                          ? "text-amber-600 dark:text-amber-400 bg-amber-500/10 hover:bg-amber-500/20"
                          : "text-muted hover:text-ink hover:bg-hover"
                      )}
                      aria-label={isLocked ? "Unlock shape" : "Lock shape"}
                    >
                      {isLocked ? <Lock size={13} /> : <Unlock size={13} />}
                    </button>

                    {/* Delete */}
                    <button
                      type="button"
                      disabled={isLocked}
                      onClick={() => handleDeleteStep(step.id)}
                      className="p-1.5 text-rose-600 dark:text-rose-400 hover:text-rose-700 dark:text-rose-300 rounded-lg hover:bg-hover transition-colors disabled:opacity-30 disabled:hover:bg-transparent"
                      aria-label={isLocked ? "Unlock shape to delete" : "Delete shape"}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                )}

                {/* Floating Action Bar above selected standard flow node */}
                {isSelected && step.type !== "note" && step.type !== "shape" && (
                  <div
                    className="workflow-node-toolbar absolute -top-11 left-1/2 -translate-x-1/2 flex items-center gap-1 bg-raised border border-line rounded-full px-2 py-1 shadow-pop z-30 select-none"
                    onPointerDown={(e) => e.stopPropagation()}
                  >
                    <button
                      type="button"
                      disabled={isLocked}
                      onClick={() => handleDuplicateStep(step.id)}
                      className="p-1.5 text-muted hover:text-ink rounded-lg hover:bg-hover transition-colors disabled:opacity-30 disabled:hover:bg-transparent"
                      aria-label="Duplicate node"
                    >
                      <CopyPlus size={14} />
                    </button>
                    <div className="w-[1px] h-3 bg-line mx-0.5" />
                    <button
                      type="button"
                      onClick={() => handleToggleLock(step.id)}
                      className={cn(
                        "p-1.5 rounded-lg transition-colors",
                        isLocked
                          ? "text-amber-600 dark:text-amber-400 bg-amber-500/10 hover:bg-amber-500/20"
                          : "text-muted hover:text-ink hover:bg-hover"
                      )}
                      aria-label={isLocked ? "Unlock node" : "Lock node"}
                    >
                      {isLocked ? <Lock size={13} /> : <Unlock size={13} />}
                    </button>
                    <button
                      type="button"
                      disabled={isLocked}
                      onClick={() => handleDeleteStep(step.id)}
                      className="p-1.5 text-rose-600 dark:text-rose-400 hover:text-rose-700 dark:text-rose-300 rounded-lg hover:bg-hover transition-colors disabled:opacity-30 disabled:hover:bg-transparent"
                      aria-label={isLocked ? "Unlock node to delete" : "Delete node"}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                )}

                <div className={hasCardFrame ? "workflow-node-card-frame" : "contents"}>
                <div className={hasCardFrame ? "workflow-node-card" : "contents"}>
                {/* Eight resize grips keep the opposite edge/corner anchored to the card. */}
                {(isSelected || hoveredNodeId === step.id) && !isLocked && cfg.resizable && (
                  <>
                    {([
                      ["nw", "nwse"], ["n", "ns"], ["ne", "nesw"], ["e", "ew"],
                      ["se", "nwse"], ["s", "ns"], ["sw", "nesw"], ["w", "ew"],
                    ] as const).map(([handle, cursor]) => (
                      <button
                        key={handle}
                        type="button"
                        aria-label={`Resize ${step.name} from ${handle}`}
                        data-resize-handle={handle}
                        onPointerDown={(e) => handleResizePointerDown(e, step.id, cfg, nodeW, nodeH, handle)}
                        className={cn(
                          "workflow-resize-grip",
                          cursor === "nwse" && "cursor-nwse-resize",
                          cursor === "nesw" && "cursor-nesw-resize",
                          cursor === "ns" && "cursor-ns-resize",
                          cursor === "ew" && "cursor-ew-resize"
                        )}
                      />
                    ))}
                  </>
                )}

                {/* Left Input Ports (Triggers, Notes, Shapes, Sections, and Text labels have no left input ports) */}
                {step.type !== "note" && step.type !== "shape" && step.type !== "trigger" && step.type !== "section" && step.type !== "text" && (
                  <>
                    {step.type === "llm" || step.type === "agent" || step.type === "action" ? (
                      <>
                        {/* 1. Text Input Port (T) */}
                        {(() => {
                          const incoming = getIncomingWire(step.id, "text");
                          const isSnapped =
                            (draggingWire?.fromDirection !== "input" &&
                              isTargetSnapped &&
                              (draggingWire?.snappedInputPort === "text" || !draggingWire?.snappedInputPort)) ||
                            (draggingWire?.fromDirection === "input" &&
                              draggingWire?.fromStepId === step.id &&
                              (draggingWire?.targetInputPort === "text" || !draggingWire?.targetInputPort));
                          const isInvalid =
                            isSnapped &&
                            draggingWire?.snappedTargetId &&
                            draggingWire?.validationResult &&
                            !draggingWire.validationResult.valid;
                          const isValid =
                            isSnapped &&
                            draggingWire?.snappedTargetId &&
                            (!draggingWire?.validationResult || draggingWire.validationResult.valid);
                          const isReverseDraggingThis =
                            draggingWire?.fromDirection === "input" &&
                            draggingWire?.fromStepId === step.id &&
                            (draggingWire?.targetInputPort === "text" || !draggingWire?.targetInputPort);

                          return (
                            <div
                              style={{ top: "48px" }}
                              onPointerDown={(e) =>
                                handleInputPortPointerDown(e, step.id, "text", pos.x - portCenterOffset, pos.y + 48)
                              }
                              onClick={(e) => {
                                e.stopPropagation();
                                if (incoming) {
                                  setSelectedWire({
                                    fromStepId: incoming.fromStep.id,
                                    toStepId: step.id,
                                    port: incoming.port,
                                  });
                                }
                              }}
                              data-connected={incoming ? "true" : undefined}
                              data-workflow-tooltip="Text"
                              className={cn(
                                "workflow-port workflow-input-port absolute -translate-y-1/2 w-[22px] h-[22px] rounded-full bg-raised border transition-all cursor-crosshair flex items-center justify-center z-20 text-[10px] font-mono font-bold select-none shadow-md",
                                isInvalid
                                  ? "border-red-400 bg-red-600 text-white scale-125 ring-4 ring-red-500/40 shadow-lg"
                                  : isValid
                                  ? "border-emerald-500 bg-emerald-50 text-emerald-700 dark:border-emerald-400 dark:bg-emerald-950 dark:text-emerald-300 scale-125 ring-4 ring-emerald-500/30 shadow-lg"
                                  : isReverseDraggingThis
                                  ? "border-ink bg-hover text-ink scale-115"
                                  : incoming
                                  ? "border-muted text-ink bg-hover hover:border-ink hover:scale-115"
                                  : "border-line text-muted hover:border-ink hover:text-ink hover:scale-115 hover:bg-hover"
                              )}
                              title={
                                incoming
                                  ? `Connected from ${incoming.fromStep.name} (${incoming.port}). Click to select, or drag to re-route`
                                  : "Text input (variables & prompt template). Drag to connect"
                              }
                            >
                              T
                              {isReverseDraggingThis && (
                                <div className="absolute right-[calc(100%+8px)] top-1/2 -translate-y-1/2 px-2 py-0.5 rounded-md bg-raised border border-line text-ink text-[11px] font-medium whitespace-nowrap shadow-md pointer-events-none select-none z-30">
                                  Text
                                </div>
                              )}
                            </div>
                          );
                        })()}

                        {/* 2. Image Input Port (ImageIcon) */}
                        {(() => {
                          const incoming = getIncomingWire(step.id, "image");
                          const isSnapped =
                            (draggingWire?.fromDirection !== "input" &&
                              isTargetSnapped &&
                              draggingWire?.snappedInputPort === "image") ||
                            (draggingWire?.fromDirection === "input" &&
                              draggingWire?.fromStepId === step.id &&
                              draggingWire?.targetInputPort === "image");
                          const isInvalid =
                            isSnapped &&
                            draggingWire?.snappedTargetId &&
                            draggingWire?.validationResult &&
                            !draggingWire.validationResult.valid;
                          const isValid =
                            isSnapped &&
                            draggingWire?.snappedTargetId &&
                            (!draggingWire?.validationResult || draggingWire.validationResult.valid);
                          const isReverseDraggingThis =
                            draggingWire?.fromDirection === "input" &&
                            draggingWire?.fromStepId === step.id &&
                            draggingWire?.targetInputPort === "image";

                          return (
                            <div
                              style={{ top: "82px" }}
                              onPointerDown={(e) =>
                                handleInputPortPointerDown(e, step.id, "image", pos.x - portCenterOffset, pos.y + 82)
                              }
                              onClick={(e) => {
                                e.stopPropagation();
                                if (incoming) {
                                  setSelectedWire({
                                    fromStepId: incoming.fromStep.id,
                                    toStepId: step.id,
                                    port: incoming.port,
                                  });
                                }
                              }}
                              data-connected={incoming ? "true" : undefined}
                              data-workflow-tooltip="Image"
                              className={cn(
                                "workflow-port workflow-input-port absolute -translate-y-1/2 w-[22px] h-[22px] rounded-full bg-raised border transition-all cursor-crosshair flex items-center justify-center z-20 select-none shadow-md",
                                isInvalid
                                  ? "border-red-400 bg-red-600 text-white scale-125 ring-4 ring-red-500/40 shadow-lg"
                                  : isValid
                                  ? "border-emerald-500 bg-emerald-50 text-emerald-700 dark:border-emerald-400 dark:bg-emerald-950 dark:text-emerald-300 scale-125 ring-4 ring-emerald-500/30 shadow-lg"
                                  : isReverseDraggingThis
                                  ? "border-ink bg-hover text-ink scale-115"
                                  : incoming
                                  ? "border-muted text-ink bg-hover hover:border-ink hover:scale-115"
                                  : "border-line text-muted hover:border-ink hover:text-ink hover:scale-115 hover:bg-hover"
                              )}
                              title={
                                incoming
                                  ? `Connected from ${incoming.fromStep.name} (${incoming.port}). Click to select, or drag to re-route`
                                  : "Image input (vision context). Drag to connect"
                              }
                            >
                              <ImageIcon size={11} strokeWidth={2} />
                              {isReverseDraggingThis && (
                                <div className="absolute right-[calc(100%+8px)] top-1/2 -translate-y-1/2 px-2 py-0.5 rounded-md bg-raised border border-line text-ink text-[11px] font-medium whitespace-nowrap shadow-md pointer-events-none select-none z-30">
                                  Image
                                </div>
                              )}
                            </div>
                          );
                        })()}

                        {/* 3. File Input Port (FileText) */}
                        {(() => {
                          const incoming = getIncomingWire(step.id, "file");
                          const isSnapped =
                            (draggingWire?.fromDirection !== "input" &&
                              isTargetSnapped &&
                              draggingWire?.snappedInputPort === "file") ||
                            (draggingWire?.fromDirection === "input" &&
                              draggingWire?.fromStepId === step.id &&
                              draggingWire?.targetInputPort === "file");
                          const isInvalid =
                            isSnapped &&
                            draggingWire?.snappedTargetId &&
                            draggingWire?.validationResult &&
                            !draggingWire.validationResult.valid;
                          const isValid =
                            isSnapped &&
                            draggingWire?.snappedTargetId &&
                            (!draggingWire?.validationResult || draggingWire.validationResult.valid);
                          const isReverseDraggingThis =
                            draggingWire?.fromDirection === "input" &&
                            draggingWire?.fromStepId === step.id &&
                            draggingWire?.targetInputPort === "file";

                          return (
                            <div
                              style={{ top: "116px" }}
                              onPointerDown={(e) =>
                                handleInputPortPointerDown(e, step.id, "file", pos.x - portCenterOffset, pos.y + 116)
                              }
                              onClick={(e) => {
                                e.stopPropagation();
                                if (incoming) {
                                  setSelectedWire({
                                    fromStepId: incoming.fromStep.id,
                                    toStepId: step.id,
                                    port: incoming.port,
                                  });
                                }
                              }}
                              data-connected={incoming ? "true" : undefined}
                              data-workflow-tooltip="File"
                              className={cn(
                                "workflow-port workflow-input-port absolute -translate-y-1/2 w-[22px] h-[22px] rounded-full bg-raised border transition-all cursor-crosshair flex items-center justify-center z-20 select-none shadow-md",
                                isInvalid
                                  ? "border-red-400 bg-red-600 text-white scale-125 ring-4 ring-red-500/40 shadow-lg"
                                  : isValid
                                  ? "border-emerald-500 bg-emerald-50 text-emerald-700 dark:border-emerald-400 dark:bg-emerald-950 dark:text-emerald-300 scale-125 ring-4 ring-emerald-500/30 shadow-lg"
                                  : isReverseDraggingThis
                                  ? "border-ink bg-hover text-ink scale-115"
                                  : incoming
                                  ? "border-muted text-ink bg-hover hover:border-ink hover:scale-115"
                                  : "border-line text-muted hover:border-ink hover:text-ink hover:scale-115 hover:bg-hover"
                              )}
                              title={
                                incoming
                                  ? `Connected from ${incoming.fromStep.name} (${incoming.port}). Click to select, or drag to re-route`
                                  : "File input (document & code context). Drag to connect"
                              }
                            >
                              <FileText size={11} strokeWidth={2} />
                              {isReverseDraggingThis && (
                                <div className="absolute right-[calc(100%+8px)] top-1/2 -translate-y-1/2 px-2 py-0.5 rounded-md bg-raised border border-line text-ink text-[11px] font-medium whitespace-nowrap shadow-md pointer-events-none select-none z-30">
                                  File
                                </div>
                              )}
                            </div>
                          );
                        })()}
                      </>
                    ) : (
                      /* Single Input Port for Condition, Approval, End */
                      (() => {
                        const incoming = getIncomingWire(step.id, "text");
                        const isSnapped =
                          (draggingWire?.fromDirection !== "input" && isTargetSnapped) ||
                          (draggingWire?.fromDirection === "input" &&
                            draggingWire?.fromStepId === step.id &&
                            (draggingWire?.targetInputPort === "text" || !draggingWire?.targetInputPort));
                        const isInvalid =
                          isSnapped &&
                          draggingWire?.snappedTargetId &&
                          draggingWire?.validationResult &&
                          !draggingWire.validationResult.valid;
                        const isValid =
                          isSnapped &&
                          draggingWire?.snappedTargetId &&
                          (!draggingWire?.validationResult || draggingWire.validationResult.valid);
                        const isReverseDraggingThis =
                          draggingWire?.fromDirection === "input" &&
                          draggingWire?.fromStepId === step.id &&
                          (draggingWire?.targetInputPort === "text" || !draggingWire?.targetInputPort);

                        return (
                          <div
                            style={{ top: "48px" }}
                            onPointerDown={(e) =>
                              handleInputPortPointerDown(e, step.id, "text", pos.x - portCenterOffset, pos.y + 48)
                            }
                            onClick={(e) => {
                              e.stopPropagation();
                              if (incoming) {
                                setSelectedWire({
                                  fromStepId: incoming.fromStep.id,
                                  toStepId: step.id,
                                  port: incoming.port,
                                });
                              }
                            }}
                              data-connected={incoming ? "true" : undefined}
                              data-workflow-tooltip="Text"
                              className={cn(
                                "workflow-port workflow-input-port absolute -translate-y-1/2 w-[22px] h-[22px] rounded-full bg-raised border transition-all cursor-crosshair flex items-center justify-center z-20 text-[10px] font-mono font-bold select-none shadow-md",
                              isInvalid
                                ? "border-red-400 bg-red-600 text-white scale-125 ring-4 ring-red-500/40 shadow-lg"
                                : isValid
                                ? "border-emerald-500 bg-emerald-50 text-emerald-700 dark:border-emerald-400 dark:bg-emerald-950 dark:text-emerald-300 scale-125 ring-4 ring-emerald-500/30 shadow-lg"
                                : isReverseDraggingThis
                                ? "border-ink bg-hover text-ink scale-115"
                                : incoming
                                ? "border-muted text-ink bg-hover hover:border-ink hover:scale-115"
                                : "border-line text-muted hover:border-ink hover:text-ink hover:scale-115 hover:bg-hover"
                            )}
                            title={
                              incoming
                                ? `Connected from ${incoming.fromStep.name} (${incoming.port}). Click to select, or drag to re-route`
                                : step.type === "end"
                                ? "Flow completion input. Drag to connect"
                                : "Input data. Drag to connect"
                            }
                          >
                            {step.type === "end" ? (
                              <CheckCircle2 size={11} className="text-emerald-600 dark:text-emerald-400" />
                            ) : (
                              "T"
                            )}
                            {isReverseDraggingThis && (
                              <div className="absolute right-[calc(100%+8px)] top-1/2 -translate-y-1/2 px-2 py-0.5 rounded-md bg-raised border border-line text-ink text-[11px] font-medium whitespace-nowrap shadow-md pointer-events-none select-none z-30">
                                Text
                              </div>
                            )}
                          </div>
                        );
                      })()
                    )}
                  </>
                )}

                {/* Trigger Node Form (Matches workflow WorkflowTriggerNode options) */}
                {step.type === "trigger" && (
                  <div className="flex flex-1 min-h-0 flex-col justify-between gap-3">
                    {/* Trigger type picker */}
                    <div className="flex items-center justify-between gap-2">
                      <div className="relative flex-1">
                        <button
                          type="button"
                          disabled={isLocked}
                          onClick={(e) => {
                            e.stopPropagation();
                            setActiveTriggerMenuStepId(activeTriggerMenuStepId === step.id ? null : step.id);
                          }}
                          className="w-full flex items-center justify-between px-3 py-1.5 rounded-xl bg-raised/90 border border-line text-xs font-semibold text-ink hover:bg-hover transition-colors shadow-sm disabled:opacity-50"
                        >
                          <div className="flex items-center gap-2">
                            {step.trigger_type === "manual" ? (
                              <div className="w-5 h-5 rounded-md bg-blue-500/20 text-blue-600 dark:text-blue-400 flex items-center justify-center">
                                <MousePointerClick size={13} />
                              </div>
                            ) : step.trigger_type === "webhook" ? (
                              <div className="w-5 h-5 rounded-md bg-emerald-500/20 text-emerald-600 dark:text-emerald-400 flex items-center justify-center">
                                <Webhook size={13} />
                              </div>
                            ) : step.trigger_type === "message" ? (
                              <div className="w-5 h-5 rounded-md bg-purple-500/20 text-purple-600 dark:text-purple-400 flex items-center justify-center">
                                <MessageSquare size={13} />
                              </div>
                            ) : (
                              <div className="w-5 h-5 rounded-md bg-amber-500/20 text-amber-600 dark:text-amber-400 flex items-center justify-center">
                                <CalendarClock size={13} />
                              </div>
                            )}
                            <span className="capitalize">{step.trigger_type || "Manual"}</span>
                          </div>
                          <ChevronDown size={13} className="text-muted" />
                        </button>

                        {/* Dropdown Menu for Trigger Type */}
                        {activeTriggerMenuStepId === step.id && !isLocked && (
                          <div className="popover-dropdown absolute top-full left-0 mt-1 w-full rounded-xl border border-line bg-raised/98 shadow-2xl p-1.5 z-50 flex flex-col gap-0.5 backdrop-blur-md">
                          {[
                            { id: "manual", label: "Manual", icon: MousePointerClick, color: "text-blue-600 dark:text-blue-400" },
                            { id: "schedule", label: "Schedule", icon: CalendarClock, color: "text-amber-600 dark:text-amber-400" },
                            { id: "webhook", label: "Webhook", icon: Webhook, color: "text-emerald-600 dark:text-emerald-400" },
                          ].map((tItem) => {
                              const TIcon = tItem.icon;
                              return (
                                <button
                                  key={tItem.id}
                                  type="button"
                                  onClick={() => {
                                    handleUpdateStep(step.id, { trigger_type: tItem.id as "manual" | "schedule" | "webhook" });
                                    setActiveTriggerMenuStepId(null);
                                  }}
                                  className={cn(
                                    "w-full text-left px-2.5 py-1.5 rounded-lg text-xs flex items-center justify-between transition-colors",
                                    (step.trigger_type || "manual") === tItem.id
                                      ? "bg-hover text-ink font-medium"
                                      : "text-ink/85 hover:bg-hover/70"
                                  )}
                                >
                                  <div className="flex items-center gap-2">
                                    <TIcon size={14} className={tItem.color} />
                                    <span>{tItem.label}</span>
                                  </div>
                                  {(step.trigger_type || "manual") === tItem.id && (
                                    <Check size={12} className="text-accent" />
                                  )}
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                      {resolvedModel.kind === "legacy-needs-provider" && (
                        <p className="text-[11px] text-amber-600 dark:text-amber-400">
                          &ldquo;{resolvedModel.model}&rdquo; has no saved provider
                          {resolvedModel.matchingProviders.length > 0
                            ? ` (currently listed under ${resolvedModel.matchingProviders.join(", ")})`
                            : ""}. Select a provider and model above.
                        </p>
                      )}

                    </div>

                    {/* Schedule Configuration (Matching workflow RoutineSchedulePicker Sentence Chips) */}
                    {(step.trigger_type || "manual") === "schedule" && (
                      <div className="flex flex-col gap-2.5 pt-0.5">
                        {(() => {
                          const scheduleState = (workflow.trigger_spec?.schedule_state as Record<string, {
                            next_run_at?: string | null;
                            error?: string | null;
                            last_skipped_at?: string | null;
                            last_skip_reason?: string | null;
                          }> | undefined)?.[step.id];
                          if (scheduleState?.error) {
                            return <p className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-2 text-[11px] leading-relaxed text-rose-700 dark:text-rose-300">Schedule error: {scheduleState.error}</p>;
                          }
                          return (
                            <p className="rounded-lg border border-emerald-500/25 bg-emerald-500/10 p-2 text-[11px] leading-relaxed text-emerald-800 dark:text-emerald-300">
                              {scheduleState?.next_run_at
                                ? `Runs automatically. Next run: ${new Date(scheduleState.next_run_at).toLocaleString()}.`
                                : "Runs automatically while the app is running. The scheduler is calculating the next run."}
                              {scheduleState?.last_skip_reason === "workflow_already_active" ? " The latest occurrence was skipped because this workflow already had an active run." : ""}
                              {scheduleState?.last_skip_reason === "missed_start_window" ? " A stale occurrence was skipped because the app was unavailable at its scheduled time." : ""}
                            </p>
                          );
                        })()}
                        <div className="flex items-center flex-wrap gap-1.5 text-xs text-muted">
                          {/* Frequency Chip */}
                          <div className="relative">
                            <button
                              type="button"
                              disabled={isLocked}
                              onClick={(e) => {
                                e.stopPropagation();
                                setActiveChipMenu(
                                  activeChipMenu?.stepId === step.id && activeChipMenu?.type === "kind"
                                    ? null
                                    : { stepId: step.id, type: "kind" }
                                );
                              }}
                              className="px-2.5 py-1 rounded-lg bg-inset hover:bg-hover text-ink font-medium text-xs flex items-center gap-1 border border-line/80 transition-colors disabled:opacity-50"
                            >
                              <span className="capitalize">{step.schedule_kind || "Daily"}</span>
                              <ChevronDown size={11} className="text-muted" />
                            </button>
                            {activeChipMenu?.stepId === step.id && activeChipMenu?.type === "kind" && !isLocked && (
                              <div className="popover-dropdown absolute top-full left-0 mt-1 w-28 rounded-xl border border-line bg-raised shadow-2xl p-1 z-50 flex flex-col gap-0.5">
                                {["daily", "hourly", "weekly", "monthly", "cron"].map((k) => (
                                  <button
                                    key={k}
                                    type="button"
                                    onClick={() => {
                                      const schedule_kind = k as "daily" | "hourly" | "weekly" | "monthly" | "cron";
                                      handleUpdateStep(step.id, {
                                        schedule_kind,
                                        ...(schedule_kind === "weekly" ? { schedule_days: "monday" } : {}),
                                        ...(schedule_kind === "monthly" ? { schedule_days: "1st" } : {}),
                                        ...(schedule_kind === "daily" ? { schedule_days: "every_day" } : {}),
                                      });
                                      setActiveChipMenu(null);
                                    }}
                                    className="w-full text-left px-2 py-1 rounded-lg text-xs capitalize hover:bg-hover text-ink"
                                  >
                                    {k}
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>

                          {/* Daily settings */}
                          {(step.schedule_kind || "daily") === "daily" && (
                            <>
                              <span className="text-faint font-normal">on</span>
                              <div className="relative">
                                <button
                                  type="button"
                                  disabled={isLocked}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setActiveChipMenu(
                                      activeChipMenu?.stepId === step.id && activeChipMenu?.type === "days"
                                        ? null
                                        : { stepId: step.id, type: "days" }
                                    );
                                  }}
                                  className="px-2.5 py-1 rounded-lg bg-inset hover:bg-hover text-ink font-medium text-xs flex items-center gap-1 border border-line/80 transition-colors disabled:opacity-50"
                                >
                                  <span>
                                    {step.schedule_days === "weekdays"
                                      ? "Weekdays"
                                      : step.schedule_days === "weekends"
                                      ? "Weekends"
                                      : "Every day"}
                                  </span>
                                  <ChevronDown size={11} className="text-muted" />
                                </button>
                                {activeChipMenu?.stepId === step.id && activeChipMenu?.type === "days" && !isLocked && (
                                  <div className="popover-dropdown absolute top-full left-0 mt-1 w-32 rounded-xl border border-line bg-raised shadow-2xl p-1 z-50 flex flex-col gap-0.5">
                                    {[
                                      { id: "every_day", label: "Every day" },
                                      { id: "weekdays", label: "Weekdays" },
                                      { id: "weekends", label: "Weekends" },
                                    ].map((d) => (
                                      <button
                                        key={d.id}
                                        type="button"
                                        onClick={() => {
                                          handleUpdateStep(step.id, { schedule_days: d.id });
                                          setActiveChipMenu(null);
                                        }}
                                        className="w-full text-left px-2 py-1 rounded-lg text-xs hover:bg-hover text-ink"
                                      >
                                        {d.label}
                                      </button>
                                    ))}
                                  </div>
                                )}
                              </div>
                              <span className="text-faint font-normal">at</span>
                              <input
                                type="time"
                                disabled={isLocked}
                                value={step.schedule_time || "09:00"}
                                onChange={(e) => handleUpdateStep(step.id, { schedule_time: e.target.value })}
                                className="rounded-lg border border-line/80 bg-inset px-2 py-1 text-xs text-ink disabled:opacity-50"
                              />
                            </>
                          )}

                          {/* Hourly settings */}
                          {step.schedule_kind === "hourly" && (
                            <>
                              <span className="text-faint font-normal">every</span>
                              <div className="relative">
                                <button
                                  type="button"
                                  disabled={isLocked}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setActiveChipMenu(
                                      activeChipMenu?.stepId === step.id && activeChipMenu?.type === "hours"
                                        ? null
                                        : { stepId: step.id, type: "hours" }
                                    );
                                  }}
                                  className="px-2.5 py-1 rounded-lg bg-inset hover:bg-hover text-ink font-medium text-xs flex items-center gap-1 border border-line/80 transition-colors disabled:opacity-50"
                                >
                                  <span>{step.schedule_hours || 1} hour{(step.schedule_hours || 1) > 1 ? "s" : ""}</span>
                                  <ChevronDown size={11} className="text-muted" />
                                </button>
                                {activeChipMenu?.stepId === step.id && activeChipMenu?.type === "hours" && !isLocked && (
                                  <div className="absolute top-full left-0 mt-1 w-28 rounded-xl border border-line bg-raised shadow-2xl p-1 z-50 flex flex-col gap-0.5">
                                    {[1, 2, 4, 6, 12].map((hr) => (
                                      <button
                                        key={hr}
                                        type="button"
                                        onClick={() => {
                                          handleUpdateStep(step.id, { schedule_hours: hr });
                                          setActiveChipMenu(null);
                                        }}
                                        className="w-full text-left px-2 py-1 rounded-lg text-xs hover:bg-hover text-ink"
                                      >
                                        {hr} hour{hr > 1 ? "s" : ""}
                                      </button>
                                    ))}
                                  </div>
                                )}
                              </div>
                            </>
                          )}

                          {/* Weekly settings */}
                          {step.schedule_kind === "weekly" && (
                            <>
                              <span className="text-faint font-normal">on</span>
                              <div className="relative">
                                <button
                                  type="button"
                                  disabled={isLocked}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setActiveChipMenu(
                                      activeChipMenu?.stepId === step.id && activeChipMenu?.type === "days"
                                        ? null
                                        : { stepId: step.id, type: "days" }
                                    );
                                  }}
                                  className="px-2.5 py-1 rounded-lg bg-inset hover:bg-hover text-ink font-medium text-xs flex items-center gap-1 border border-line/80 transition-colors disabled:opacity-50"
                                >
                                  <span className="capitalize">{step.schedule_days || "Monday"}</span>
                                  <ChevronDown size={11} className="text-muted" />
                                </button>
                                {activeChipMenu?.stepId === step.id && activeChipMenu?.type === "days" && !isLocked && (
                                  <div className="popover-dropdown absolute top-full left-0 mt-1 w-32 rounded-xl border border-line bg-raised shadow-2xl p-1 z-50 flex flex-col gap-0.5">
                                    {["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"].map((wDay) => (
                                      <button
                                        key={wDay}
                                        type="button"
                                        onClick={() => {
                                          handleUpdateStep(step.id, { schedule_days: wDay.toLowerCase() });
                                          setActiveChipMenu(null);
                                        }}
                                        className="w-full text-left px-2 py-1 rounded-lg text-xs hover:bg-hover text-ink"
                                      >
                                        {wDay}
                                      </button>
                                    ))}
                                  </div>
                                )}
                              </div>
                              <span className="text-faint font-normal">at</span>
                              <input
                                type="time"
                                disabled={isLocked}
                                value={step.schedule_time || "09:00"}
                                onChange={(e) => handleUpdateStep(step.id, { schedule_time: e.target.value })}
                                className="rounded-lg border border-line/80 bg-inset px-2 py-1 text-xs text-ink disabled:opacity-50"
                              />
                            </>
                          )}

                          {/* Monthly settings */}
                          {step.schedule_kind === "monthly" && (
                            <>
                              <span className="text-faint font-normal">on day</span>
                              <div className="relative">
                                <button
                                  type="button"
                                  disabled={isLocked}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setActiveChipMenu(
                                      activeChipMenu?.stepId === step.id && activeChipMenu?.type === "days"
                                        ? null
                                        : { stepId: step.id, type: "days" }
                                    );
                                  }}
                                  className="px-2.5 py-1 rounded-lg bg-inset hover:bg-hover text-ink font-medium text-xs flex items-center gap-1 border border-line/80 transition-colors disabled:opacity-50"
                                >
                                  <span>{step.schedule_days === "15th" ? "15th" : step.schedule_days === "last" ? "Last day" : "1st"}</span>
                                  <ChevronDown size={11} className="text-muted" />
                                </button>
                                {activeChipMenu?.stepId === step.id && activeChipMenu?.type === "days" && !isLocked && (
                                  <div className="absolute top-full left-0 mt-1 w-28 rounded-xl border border-line bg-raised shadow-2xl p-1 z-50 flex flex-col gap-0.5">
                                    {[
                                      { id: "1st", label: "1st" },
                                      { id: "15th", label: "15th" },
                                      { id: "last", label: "Last day" },
                                    ].map((mDay) => (
                                      <button
                                        key={mDay.id}
                                        type="button"
                                        onClick={() => {
                                          handleUpdateStep(step.id, { schedule_days: mDay.id });
                                          setActiveChipMenu(null);
                                        }}
                                        className="w-full text-left px-2 py-1 rounded-lg text-xs hover:bg-hover text-ink"
                                      >
                                        {mDay.label}
                                      </button>
                                    ))}
                                  </div>
                                )}
                              </div>
                              <span className="text-faint font-normal">at</span>
                              <input
                                type="time"
                                disabled={isLocked}
                                value={step.schedule_time || "09:00"}
                                onChange={(e) => handleUpdateStep(step.id, { schedule_time: e.target.value })}
                                className="rounded-lg border border-line/80 bg-inset px-2 py-1 text-xs text-ink disabled:opacity-50"
                              />
                            </>
                          )}

                          {/* Cron settings */}
                          {step.schedule_kind === "cron" && (
                            <input
                              type="text"
                              disabled={isLocked}
                              value={step.schedule_cron || "0 9 * * 1-5"}
                              placeholder="0 9 * * 1-5"
                              onChange={(e) => handleUpdateStep(step.id, { schedule_cron: e.target.value })}
                              className="bg-inset border border-line rounded-lg px-2 py-1 text-xs text-ink font-mono w-32 focus:outline-none disabled:opacity-50"
                            />
                          )}
                          <label className="flex items-center gap-1.5 text-[10px] text-muted">
                            Time zone
                            <input
                              type="text"
                              disabled={isLocked}
                              value={step.schedule_timezone || "UTC"}
                              onChange={(e) => handleUpdateStep(step.id, { schedule_timezone: e.target.value })}
                              aria-label="Schedule time zone"
                              title="Use an IANA time zone, for example Asia/Kolkata or America/New_York"
                              className="w-32 bg-inset border border-line rounded-lg px-2 py-1 text-[10px] text-ink focus:outline-none disabled:opacity-50"
                            />
                          </label>
                        </div>

                      </div>
                    )}

                    {/* Manual Info */}
                    {step.trigger_type === "manual" && (
                      <div className="text-[11px] text-muted bg-inset/60 rounded-xl p-2 border border-line/80 leading-relaxed">
                        Starts once when you click Run workflow. You can provide input values before the run.
                      </div>
                    )}

                    {step.trigger_type === "webhook" && (
                      <div className="flex flex-col gap-2 rounded-xl border border-line bg-inset/50 p-3 text-[11px] leading-relaxed">
                        <p className="text-muted">POST a JSON object to this URL with the signing secret in the Authorization bearer header. The secret is stored as a hash and is only shown after you create or rotate it.</p>
                        <button
                          type="button"
                          disabled={isLocked || isSaving || Boolean(saveError)}
                          onClick={() => void issueWebhookSecret(step.id)}
                          className="self-start rounded-lg border border-line bg-raised px-2.5 py-1.5 text-xs font-medium text-ink hover:bg-hover disabled:opacity-50"
                        >
                          {issuedWebhook?.workflowId === workflow.id && issuedWebhook.stepId === step.id ? "Rotate signing secret" : "Create signing secret"}
                        </button>
                        {issuedWebhook?.workflowId === workflow.id && issuedWebhook.stepId === step.id && (
                          <div className="flex flex-col gap-1.5">
                            <div className="flex min-w-0 items-center gap-2">
                              <code className="min-w-0 flex-1 break-all rounded-md bg-inset px-2 py-1.5 text-[10px] text-ink">{issuedWebhook.url}</code>
                              <button type="button" title="Copy webhook URL" onClick={() => void copyWebhookValue("url", issuedWebhook.url)} className="rounded-md border border-line bg-raised p-1.5 text-muted hover:text-ink"><Copy size={13} /></button>
                            </div>
                            <div className="flex min-w-0 items-center gap-2">
                              <code className="min-w-0 flex-1 break-all rounded-md bg-inset px-2 py-1.5 text-[10px] text-ink">{issuedWebhook.secret}</code>
                              <button type="button" title="Copy signing secret" onClick={() => void copyWebhookValue("secret", issuedWebhook.secret)} className="rounded-md border border-line bg-raised p-1.5 text-muted hover:text-ink"><Copy size={13} /></button>
                            </div>
                            {copiedWebhookField && <span className="text-emerald-600 dark:text-emerald-300">{copiedWebhookField === "url" ? "URL" : "Secret"} copied.</span>}
                            <p className="text-amber-700 dark:text-amber-300">Save this secret now. Rotating it immediately invalidates the previous secret.</p>
                          </div>
                        )}
                      </div>
                    )}

                    {step.trigger_type === "message" && (
                      <p className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-[11px] leading-relaxed text-amber-800 dark:text-amber-300">
                        Chat message triggers are not connected to incoming messages yet. Switch to Manual to start a run from the canvas.
                      </p>
                    )}

                    {renderStepResult()}

                    {/* Primary Trigger Button: Run now / Run workflow / Send test webhook */}
                    <button
                      type="button"
                      disabled={isLocked || isExecutingWorkflow || isSaving || Boolean(saveError)}
                      onClick={openRunDialog}
                      className="workflow-run-button w-full py-1.5 px-3 rounded-xl bg-ink text-app font-semibold text-xs flex items-center justify-center gap-1.5 hover:opacity-90 transition-colors shadow-sm disabled:opacity-50 active:scale-98"
                    >
                      {isExecutingWorkflow ? (
                        <span className="w-3 h-3 border-2 border-app border-t-transparent rounded-full animate-spin" />
                      ) : (
                        <Play size={12} className="fill-current" />
                      )}
                      <span>
                        {isExecutingWorkflow
                          ? "Running..."
                          : isSaving
                          ? "Saving…"
                          : "Run workflow"}
                      </span>
                    </button>
                  </div>
                )}

                {/* LLM & Agent Form */}
                {(step.type === "llm" || step.type === "agent" || step.type === "action") && (
                  <div className="flex-1 min-h-0 flex flex-col justify-between gap-3">
                    <div className="workflow-task-field flex-1 min-h-0 flex flex-col gap-3 rounded-xl p-3">
                      <textarea
                        value={step.prompt || ""}
                        placeholder={step.type === "llm" ? "Type your prompt here" : "Tell the agent what to do"}
                        onChange={(e) => handleUpdateStep(step.id, { prompt: e.target.value })}
                        className="w-full flex-1 min-h-[70px] bg-transparent border-none text-sm text-ink placeholder:text-faint focus:outline-none resize-none font-sans leading-relaxed"
                      />

                      {/* Bottom Controls Row */}
                      <div className="flex items-center justify-between gap-2 text-xs shrink-0 min-w-0">
                        {step.type === "llm" ? (
                          renderModelSelect("min-w-0 flex-1 max-w-[215px]", "text-ink")
                        ) : (
                          <div className="flex items-center justify-between gap-1.5 min-w-0 flex-1">
                            {/* Agent Select */}
                            <Select
                              value={String(step.agent_id || agents[0]?.id || 1)}
                              onChange={(e) => handleUpdateStep(step.id, { agent_id: Number(e.target.value) })}
                              containerClassName="w-auto min-w-0 max-w-[148px]"
                              triggerClassName="workflow-agent-pill-trigger h-7 !py-0 !px-2 text-xs rounded-full border-0 bg-transparent hover:bg-hover text-ink min-w-0"
                              triggerLabel={<span className="workflow-agent-pill-label">{selectedAgent?.name ?? "Select agent"}</span>}
                              menuClassName="bg-raised border-line text-ink z-50 max-h-56"
                              leadingIcon={<span className="w-2 h-2 rounded-full bg-emerald-400 shrink-0" />}
                              options={agents.map((ag) => ({
                                value: String(ag.id),
                                label: (
                                  <div className="flex items-center gap-2 truncate">
                                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 shrink-0" />
                                    <span className="truncate">{ag.name}</span>
                                  </div>
                                ),
                              }))}
                            />

                            {/* Agent Model Select */}
                            {renderModelSelect("min-w-0 flex-1", "text-ink/85")}
                          </div>
                        )}

                        {step.type === "llm" && (
                          <Select
                            value={step.effort || "medium"}
                            onChange={(e) => handleUpdateStep(step.id, { effort: e.target.value })}
                            containerClassName="w-auto shrink-0"
                            triggerClassName="workflow-effort-pill-trigger h-7 !py-0 !px-2 text-xs rounded-full border-0 bg-transparent hover:bg-hover text-ink capitalize whitespace-nowrap"
                            menuClassName="bg-raised border-line text-ink z-50"
                            leadingIcon={
                              <div className="flex items-end gap-0.5 h-3">
                                <span className={cn("w-0.5 rounded-full bg-ink", step.effort === "high" || step.effort === "medium" || !step.effort ? "h-2" : "h-1.5")} />
                                <span className={cn("w-0.5 rounded-full", step.effort === "high" || step.effort === "medium" || !step.effort ? "h-2.5 bg-ink" : "h-1 bg-line")} />
                                <span className={cn("w-0.5 rounded-full", step.effort === "high" ? "h-3 bg-ink" : "h-1 bg-line")} />
                              </div>
                            }
                            options={[
                              { value: "low", label: "Low" },
                              { value: "medium", label: "Medium" },
                              { value: "high", label: "High" },
                            ]}
                          />
                        )}
                      </div>
                      {resolvedModel.kind === "legacy-needs-provider" && (
                        <p className="text-[11px] text-amber-600 dark:text-amber-400">
                          &ldquo;{resolvedModel.model}&rdquo; has no saved provider
                          {resolvedModel.matchingProviders.length > 0
                            ? ` (currently listed under ${resolvedModel.matchingProviders.join(", ")})`
                            : ""}. Select a provider and model above.
                        </p>
                      )}

                    </div>

                    {/* Optional System Prompt Expander */}
                      {step.type === "llm" && (
                        <div className="workflow-system-prompt flex flex-col gap-1.5 shrink-0 rounded-xl px-3 py-2">
                          <button
                            type="button"
                            onClick={() => {
                              setExpandedSystemPromptStepIds((prev) => {
                                const next = new Set(prev);
                                if (next.has(step.id)) next.delete(step.id);
                                else next.add(step.id);
                                return next;
                              });
                            }}
                            className="text-left text-xs text-muted hover:text-ink transition-colors flex items-center gap-1"
                          >
                            <ChevronRight
                              size={11}
                              className={cn(
                                "transition-transform",
                                expandedSystemPromptStepIds.has(step.id) ? "rotate-90" : ""
                              )}
                            />
                            <span>System prompt (optional)</span>
                          </button>
                          {expandedSystemPromptStepIds.has(step.id) && (
                            <textarea
                              rows={2}
                              value={step.system_prompt || ""}
                              placeholder="Enter custom persona or system instructions..."
                              onChange={(e) => handleUpdateStep(step.id, { system_prompt: e.target.value })}
                              className="w-full bg-inset/80 border border-line rounded-lg p-2 text-xs text-ink/85 placeholder:text-faint focus:outline-none resize-none font-sans"
                            />
                          )}
                        </div>
                      )}

                    {renderStepResult()}

                    {/* Inline Full-width "Run" Button */}
                    <button
                      type="button"
                      disabled={isRunningThis || isLocked}
                      onClick={() => handleRunStep(step.id)}
                      className="w-full py-2 rounded-xl bg-ink hover:opacity-90 text-app text-xs font-semibold flex items-center justify-center gap-1.5 transition-all active:scale-98 disabled:opacity-50 shrink-0"
                    >
                      {isRunningThis ? (
                        <span className="w-3 h-3 border-2 border-app border-t-transparent rounded-full animate-spin" />
                      ) : stepError ? (
                        <RotateCcw size={11} />
                      ) : (
                        <Play size={11} className="fill-current" />
                      )}
                      <span>{stepError ? "Retry" : "Run"}</span>
                    </button>
                  </div>
                )}

                {/* Condition Form (openbot Yes/No rule judgment + legacy expression support) */}
                {step.type === "condition" && (() => {
                  const isLegacyCondition = isLegacyConditionStep(step);
                  const takenBranch: "yes" | "no" | undefined = isRunningThis
                    ? undefined
                    : stepBranches[step.id] ??
                      stepRunState?.branch ??
                      (stepRunState?.result === true ? "yes" : stepRunState?.result === false ? "no" : undefined);

                  if (!isLegacyCondition) {
                    return (
                      <div className="flex min-h-0 flex-1 flex-col gap-2 text-xs">
                        <div className="workflow-task-field flex h-[120px] !min-h-[120px] shrink-0 flex-col justify-between gap-2 rounded-xl p-3">
                          <textarea
                            aria-label="Condition rule"
                            readOnly={isLocked}
                            value={step.rule || ""}
                            placeholder="Describe when the run takes Yes"
                            onChange={(e) => handleUpdateStep(step.id, { rule: e.target.value })}
                            className="w-full flex-1 min-h-0 bg-transparent border-none text-sm text-ink placeholder:text-faint focus:outline-none resize-none overflow-y-auto font-sans leading-relaxed"
                          />
                          <div className="flex items-center justify-between gap-2 text-xs shrink-0 min-w-0">
                            {renderModelSelect("min-w-0 flex-1", "text-ink")}
                            {Boolean(step.model) && (
                              <Select
                                value={step.effort || "medium"}
                                onChange={(e) => handleUpdateStep(step.id, { effort: e.target.value })}
                                containerClassName="w-auto shrink-0"
                                triggerClassName="workflow-effort-pill-trigger h-7 !py-0 !px-2 text-xs rounded-full border-0 bg-transparent hover:bg-hover text-ink capitalize whitespace-nowrap"
                                menuClassName="bg-raised border-line text-ink z-50"
                                leadingIcon={
                                  <div className="flex items-end gap-0.5 h-3">
                                    <span className={cn("w-0.5 rounded-full bg-ink", step.effort === "high" || step.effort === "medium" || !step.effort ? "h-2" : "h-1.5")} />
                                    <span className={cn("w-0.5 rounded-full", step.effort === "high" || step.effort === "medium" || !step.effort ? "h-2.5 bg-ink" : "h-1 bg-line")} />
                                    <span className={cn("w-0.5 rounded-full", step.effort === "high" ? "h-3 bg-ink" : "h-1 bg-line")} />
                                  </div>
                                }
                                options={[
                                  { value: "low", label: "Low" },
                                  { value: "medium", label: "Medium" },
                                  { value: "high", label: "High" },
                                ]}
                              />
                            )}
                          </div>
                        </div>
                        {resolvedModel.kind === "legacy-needs-provider" && (
                          <p className="text-[11px] text-amber-600 dark:text-amber-400">
                            &ldquo;{resolvedModel.model}&rdquo; has no saved provider
                            {resolvedModel.matchingProviders.length > 0
                              ? ` (currently listed under ${resolvedModel.matchingProviders.join(", ")})`
                              : ""}. Select a provider and model above.
                          </p>
                        )}
                        <div
                          className={cn(
                            "h-8 shrink-0 rounded-lg bg-raised px-3 flex items-center justify-between text-xs font-medium text-ink transition-opacity",
                            takenBranch === "no" && "opacity-50"
                          )}
                        >
                          <span>Yes</span>
                          {takenBranch === "yes" && (
                            <CheckCircle2 size={13} className="text-emerald-500 shrink-0" aria-label="Taken" />
                          )}
                        </div>
                        <div
                          className={cn(
                            "h-8 shrink-0 rounded-lg bg-raised px-3 flex items-center justify-between text-xs font-medium text-ink transition-opacity",
                            takenBranch === "yes" && "opacity-50"
                          )}
                        >
                          <span>No</span>
                          {takenBranch === "no" && (
                            <CheckCircle2 size={13} className="text-emerald-500 shrink-0" aria-label="Taken" />
                          )}
                        </div>
                        {stepError ? renderStepResult() : null}
                        <button
                          type="button"
                          disabled={isRunningThis || isLocked}
                          onClick={() => handleRunStep(step.id)}
                          className="workflow-run-button w-full py-2 rounded-xl bg-ink text-app text-xs font-semibold flex items-center justify-center gap-1.5 transition-all active:scale-[0.99] disabled:opacity-50 shrink-0"
                        >
                          {isRunningThis ? <span className="w-3 h-3 border-2 border-app border-t-transparent rounded-full animate-spin" /> : stepError ? <RotateCcw size={12} /> : <Play size={12} className="fill-current" />}
                          <span>{stepError ? "Retry" : "Run"}</span>
                        </button>
                      </div>
                    );
                  }

                  return (
                    <div className="flex min-h-0 flex-1 flex-col gap-2.5 text-xs">
                      <div className="workflow-task-field flex min-h-0 flex-1 flex-col gap-2 rounded-xl p-3">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[10px] font-medium uppercase tracking-wide text-muted">
                            Compare this value
                          </span>
                          <button
                            type="button"
                            disabled={isLocked}
                            onClick={() => handleUpdateStep(step.id, { target: "", value: "", rule: "" })}
                            className="text-[10px] font-medium text-accent hover:underline disabled:opacity-50"
                          >
                            Switch to Yes/No rule
                          </button>
                        </div>
                        <input
                          type="text"
                          value={step.target || ""}
                          placeholder="input.message or steps.id.output"
                          onChange={(e) => handleUpdateStep(step.id, { target: e.target.value })}
                          className="w-full rounded-lg border border-line bg-inset px-2.5 py-2 text-xs normal-case tracking-normal text-ink font-mono placeholder:font-sans placeholder:text-faint"
                        />
                        <div className="flex items-center gap-2">
                          <Select
                            value={step.operator || "contains"}
                            onChange={(e) =>
                              handleUpdateStep(step.id, {
                                operator: e.target.value as WorkflowStep["operator"],
                              })
                            }
                            containerClassName="w-auto min-w-[125px]"
                            triggerClassName="h-8 !py-1 !px-2.5 text-xs rounded-lg bg-inset border-line hover:bg-hover text-ink"
                            menuClassName="bg-raised border-line text-ink z-50"
                            options={[
                              { value: "contains", label: "contains" },
                              { value: "equals", label: "equals" },
                              { value: "not_equals", label: "not equals" },
                              { value: "matches_regex", label: "matches regex" },
                              { value: "is_empty", label: "is empty" },
                              { value: "is_not_empty", label: "is not empty" },
                            ]}
                          />

                          <input
                            type="text"
                            value={step.value || ""}
                            placeholder="Value to check"
                            onChange={(e) => handleUpdateStep(step.id, { value: e.target.value })}
                            className="min-w-0 flex-1 bg-inset border border-line rounded-lg px-2.5 py-2 text-xs text-ink placeholder:text-faint"
                          />
                        </div>
                      </div>
                      {renderStepResult()}
                      <button
                        type="button"
                        disabled={isRunningThis || isLocked}
                        onClick={() => handleRunStep(step.id)}
                        className="workflow-run-button w-full py-2 rounded-xl bg-ink text-app text-xs font-semibold flex items-center justify-center gap-1.5 transition-all active:scale-[0.99] disabled:opacity-50 shrink-0"
                      >
                        {isRunningThis ? <span className="w-3 h-3 border-2 border-app border-t-transparent rounded-full animate-spin" /> : stepError ? <RotateCcw size={12} /> : <Play size={12} className="fill-current" />}
                        <span>{stepError ? "Retry" : "Run"}</span>
                      </button>
                    </div>
                  );
                })()}

                {/* Human Approval Form */}
                {step.type === "approval" && (
                  <div className="flex min-h-0 flex-1 flex-col gap-2.5 text-xs">
                    <div className="workflow-task-field flex min-h-[96px] flex-1 flex-col rounded-xl p-3">
                      <textarea
                        rows={3}
                        value={step.prompt || ""}
                        placeholder="Instructions for human reviewer..."
                        onChange={(e) => handleUpdateStep(step.id, { prompt: e.target.value })}
                        className="min-h-20 w-full flex-1 resize-none border-0 bg-transparent p-0 text-sm leading-relaxed text-ink placeholder:text-faint focus:outline-none font-sans"
                      />
                    </div>

                    {trackedRun?.status === "waiting_approval" && (
                      <div className="rounded-xl bg-amber-950/20 border border-amber-600/40 p-2.5 flex flex-col gap-2">
                        <span className="text-[11px] font-semibold text-amber-300">
                          Waiting for your approval:
                        </span>
                        <div className="flex gap-2">
                          <button
                            type="button"
                            disabled={actionBusy}
                            onClick={() => handleResolveApproval("approve")}
                            className="flex-1 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold text-xs"
                          >
                            Approve
                          </button>
                          <button
                            type="button"
                            disabled={actionBusy}
                            onClick={() => handleResolveApproval("reject")}
                            className="flex-1 py-1 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-semibold text-xs"
                          >
                            Reject
                          </button>
                        </div>
                      </div>
                    )}
                    {renderStepResult()}
                  </div>
                )}

                {/* Editable sticky note body */}
                {step.type === "note" && (
                  <textarea
                    aria-label="Note"
                    readOnly={isLocked}
                    value={
                      step.text !== undefined && step.text !== null
                        ? step.text
                        : step.prompt && step.prompt !== "Workflow notes and documentation..."
                        ? step.prompt
                        : ""
                    }
                    onChange={(e) =>
                      handleUpdateStep(step.id, { text: e.target.value, prompt: e.target.value })
                    }
                    onFocus={() => {
                      setSelectedNodeId(step.id);
                      if (!selectedNodeIds.includes(step.id)) {
                        setSelectedNodeIds([step.id]);
                      }
                      setSelectedWire(null);
                    }}
                    placeholder="Write a note"
                    data-font={normalizeNoteFont(step.font)}
                    data-text-size={normalizeNoteSize(step.size)}
                    data-bold={step.bold ? "true" : undefined}
                    style={{
                      textAlign: normalizeNoteAlign(step.align),
                    }}
                    className="workflow-note-input select-text"
                  />
                )}

                {/* Shape Node Body */}
                {step.type === "shape" && (
                  <div className="relative w-full h-full flex items-center justify-center p-3 select-none">
                    <ShapeSurfaceSvg
                      shape={step.shape || "rectangle"}
                      color={step.color || "#ffffff"}
                      width={nodeW}
                      height={nodeH || 128}
                    />
                    <textarea
                      value={step.text || ""}
                      onChange={(e) => handleUpdateStep(step.id, { text: e.target.value })}
                      placeholder="Add text..."
                      className="relative z-10 w-full h-full bg-transparent border-none outline-none resize-none flex items-center justify-center text-center font-medium text-ink placeholder:text-faint leading-normal p-2 select-text"
                    />
                  </div>
                )}

                {/* End Step Form */}
                {step.type === "end" && (
                  <div className="flex min-h-0 flex-1 flex-col gap-2 text-xs">
                    <div className="workflow-task-field flex flex-1 flex-col gap-2 rounded-xl p-3">
                    <div className="flex items-center justify-between">
                      <span className="text-muted text-[11px]">Completion status</span>
                      <Select
                        value={step.status || "completed"}
                        onChange={(e) =>
                          handleUpdateStep(step.id, {
                            status: e.target.value as "completed" | "failed",
                          })
                        }
                        containerClassName="w-auto min-w-[125px]"
                        triggerClassName="h-7 !py-1 !px-2.5 text-xs rounded-lg bg-inset border-line hover:bg-hover text-ink capitalize"
                        menuClassName="bg-raised border-line text-ink z-50"
                        leadingIcon={
                          <span
                            className={cn(
                              "w-2 h-2 rounded-full",
                              step.status === "failed" ? "bg-rose-400" : "bg-emerald-400"
                            )}
                          />
                        }
                        options={[
                          {
                            value: "completed",
                            label: (
                              <div className="flex items-center gap-2">
                                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                                <span>Completed</span>
                              </div>
                            ),
                          },
                          {
                            value: "failed",
                            label: (
                              <div className="flex items-center gap-2">
                                <span className="w-1.5 h-1.5 rounded-full bg-rose-400" />
                                <span>Failed</span>
                              </div>
                            ),
                          },
                        ]}
                      />
                    </div>
                    <input
                      type="text"
                      value={step.message || ""}
                      placeholder="Workflow completion message..."
                      onChange={(e) => handleUpdateStep(step.id, { message: e.target.value })}
                      className="bg-inset border border-line rounded-lg px-2.5 py-2 text-xs text-ink placeholder:text-faint focus:outline-none"
                    />
                    </div>
                    {renderStepResult()}
                    <button
                      type="button"
                      disabled={isRunningThis || isLocked}
                      onClick={() => handleRunStep(step.id)}
                      className="workflow-run-button w-full py-2 rounded-xl bg-ink text-app text-xs font-semibold flex items-center justify-center gap-1.5 transition-all active:scale-[0.99] disabled:opacity-50 shrink-0"
                    >
                      {isRunningThis ? <span className="w-3 h-3 border-2 border-app border-t-transparent rounded-full animate-spin" /> : stepError ? <RotateCcw size={12} /> : <Play size={12} className="fill-current" />}
                      <span>{stepError ? "Retry" : "Run"}</span>
                    </button>
                  </div>
                )}

                {/* Section Group Frame Form */}
                {step.type === "section" && (
                  <div className="flex-1 min-h-0 flex flex-col justify-between">
                    <div className="flex items-center justify-between pb-2 border-b border-line/60 shrink-0">
                      <div className="flex items-center gap-2">
                        <Layers size={13} className="text-muted" />
                        <input
                          type="text"
                          value={step.name || ""}
                          placeholder="Section Title..."
                          onChange={(e) => handleUpdateStep(step.id, { name: e.target.value })}
                          className="bg-transparent border-none text-xs font-semibold text-ink placeholder:text-faint focus:outline-none"
                        />
                      </div>
                      <div className="flex items-center gap-1.5">
                        {(["zinc", "amber", "emerald", "blue", "purple"] as const).map((c) => (
                          <button
                            key={c}
                            type="button"
                            onClick={() => handleUpdateStep(step.id, { color: c })}
                            className={cn(
                              "w-3 h-3 rounded-full transition-transform hover:scale-125",
                              c === "zinc" && "bg-muted",
                              c === "amber" && "bg-amber-400",
                              c === "emerald" && "bg-emerald-400",
                              c === "blue" && "bg-blue-400",
                              c === "purple" && "bg-purple-400",
                              (step.color || "zinc") === c ? "ring-2 ring-ink scale-110" : "opacity-40"
                            )}
                            title={`Color ${c}`}
                          />
                        ))}
                      </div>
                    </div>
                    <textarea
                      value={step.prompt || ""}
                      placeholder="Optional section description or pipeline note..."
                      onChange={(e) => handleUpdateStep(step.id, { prompt: e.target.value })}
                      className="mt-2 flex-1 w-full bg-transparent border-none text-[11px] text-muted leading-relaxed focus:outline-none resize-none font-sans"
                    />
                  </div>
                )}

                {/* Text Label Form */}
                {step.type === "text" && (
                  <div className="flex flex-col gap-1 w-full h-full">
                    {isSelected && (
                      <div className="flex items-center justify-between pb-1 border-b border-line/60 text-[10px] text-muted">
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => handleUpdateStep(step.id, { font_size: "small" })}
                            className={cn(
                              "px-1.5 py-0.5 rounded font-mono",
                              (step.font_size || "medium") === "small" ? "bg-hover text-ink" : "hover:text-ink"
                            )}
                          >
                            S
                          </button>
                          <button
                            type="button"
                            onClick={() => handleUpdateStep(step.id, { font_size: "medium" })}
                            className={cn(
                              "px-1.5 py-0.5 rounded font-mono",
                              (step.font_size || "medium") === "medium" ? "bg-hover text-ink" : "hover:text-ink"
                            )}
                          >
                            M
                          </button>
                          <button
                            type="button"
                            onClick={() => handleUpdateStep(step.id, { font_size: "large" })}
                            className={cn(
                              "px-1.5 py-0.5 rounded font-mono",
                              step.font_size === "large" ? "bg-hover text-ink" : "hover:text-ink"
                            )}
                          >
                            L
                          </button>
                          <button
                            type="button"
                            onClick={() => handleUpdateStep(step.id, { font_size: "h1" })}
                            className={cn(
                              "px-1.5 py-0.5 rounded font-bold font-mono",
                              step.font_size === "h1" ? "bg-hover text-ink" : "hover:text-ink"
                            )}
                          >
                            H1
                          </button>
                        </div>
                        <div className="flex items-center gap-1">
                          {(["zinc", "amber", "emerald", "blue", "rose"] as const).map((c) => (
                            <button
                              key={c}
                              type="button"
                              onClick={() => handleUpdateStep(step.id, { color: c })}
                              className={cn(
                                "w-2.5 h-2.5 rounded-full transition-transform hover:scale-125",
                                c === "zinc" && "bg-ink",
                                c === "amber" && "bg-amber-400",
                                c === "emerald" && "bg-emerald-400",
                                c === "blue" && "bg-blue-400",
                                c === "rose" && "bg-rose-400",
                                (step.color || "zinc") === c ? "ring-1 ring-ink scale-125" : "opacity-40"
                              )}
                              title={`Color ${c}`}
                            />
                          ))}
                        </div>
                      </div>
                    )}
                    <textarea
                      value={step.text ?? step.prompt ?? ""}
                      placeholder="Type text annotation..."
                      onChange={(e) => handleUpdateStep(step.id, { text: e.target.value, prompt: e.target.value })}
                      className={cn(
                        "w-full bg-transparent border-none focus:outline-none resize-none font-sans leading-normal",
                        step.font_size === "small" && "text-xs",
                        (!step.font_size || step.font_size === "medium") && "text-sm",
                        step.font_size === "large" && "text-lg font-semibold",
                        step.font_size === "h1" && "text-2xl font-bold tracking-tight",
                        step.color === "amber"
                          ? "text-amber-700 dark:text-amber-300"
                          : step.color === "emerald"
                          ? "text-emerald-700 dark:text-emerald-300"
                          : step.color === "blue"
                          ? "text-blue-700 dark:text-blue-300"
                          : step.color === "rose"
                          ? "text-rose-700 dark:text-rose-700 dark:text-rose-300"
                          : "text-ink"
                      )}
                    />
                  </div>
                )}

                {/* Right Output Ports */}
                {step.type === "condition" ? (() => {
                  const isLegacyCondition = isLegacyConditionStep(step);
                  const yesPortY = isLegacyCondition ? 46 : 152;
                  const noPortY = isLegacyCondition ? 74 : 192;
                  return (
                  <>
                    {(() => {
                      const isTrueActive =
                        (draggingWire?.fromDirection !== "input" &&
                          draggingWire?.fromStepId === step.id &&
                          draggingWire?.fromPort === "true") ||
                        (draggingWire?.fromDirection === "input" &&
                          draggingWire?.snappedTargetId === step.id &&
                          draggingWire?.snappedOutputPort === "true");
                      const isTrueInvalid =
                        isTrueActive &&
                        draggingWire?.snappedTargetId &&
                        draggingWire?.validationResult &&
                        !draggingWire.validationResult.valid;
                      const isTrueValid =
                        isTrueActive &&
                        draggingWire?.snappedTargetId &&
                        (!draggingWire?.validationResult || draggingWire.validationResult.valid);

                      return (
                        <div
                          onPointerDown={(e) =>
                            handlePortPointerDown(e, step.id, "true", pos.x + nodeW + portCenterOffset, pos.y + yesPortY)
                          }
                          style={{ top: `${yesPortY}px` }}
                          data-connected={getStepEdges(step).some((edge) => edge.port === "true") ? "true" : undefined}
                          data-workflow-tooltip={isLegacyCondition ? "True" : "Yes"}
                          className={cn(
                            isLegacyCondition
                              ? "workflow-port workflow-output-port absolute -translate-y-1/2 w-[22px] h-[22px] rounded-full bg-emerald-50 border border-emerald-500 text-emerald-700 hover:bg-emerald-100 dark:bg-emerald-950 dark:border-emerald-500/90 dark:text-emerald-300 dark:hover:bg-emerald-900 hover:scale-115 dark:hover:border-emerald-300 cursor-crosshair flex items-center justify-center z-20 shadow-md transition-all select-none"
                              : "workflow-port workflow-output-port absolute -translate-y-1/2 w-[22px] h-[22px] rounded-full bg-raised border border-line text-muted hover:border-ink hover:text-ink hover:scale-115 hover:bg-hover cursor-crosshair flex items-center justify-center z-20 text-[10px] font-mono font-bold shadow-md transition-all select-none",
                            isTrueInvalid
                              ? "border-red-400 bg-red-600 text-white scale-125 ring-4 ring-red-500/40 shadow-lg"
                              : isTrueValid
                              ? "scale-125 ring-4 ring-emerald-500/40 shadow-lg border-emerald-300"
                              : isTrueActive
                              ? "border-ink bg-emerald-600 text-white scale-115"
                              : !isLegacyCondition && getStepEdges(step).some((edge) => edge.port === "true")
                              ? "border-muted text-ink bg-hover"
                              : ""
                          )}
                          title={isLegacyCondition ? "True branch port" : "Yes branch (drag to connect)"}
                        >
                          {isLegacyCondition ? <Check size={11} strokeWidth={2.5} /> : "T"}
                          {isTrueActive && (
                            <div
                              className={cn(
                                "absolute left-[calc(100%+8px)] top-1/2 -translate-y-1/2 px-2 py-0.5 rounded-md bg-raised border text-[11px] font-medium whitespace-nowrap shadow-md pointer-events-none select-none z-30 transition-all",
                                isTrueInvalid ? "border-red-500/80 text-red-600 dark:text-red-300" : "border-line text-ink"
                              )}
                            >
                              {isLegacyCondition ? "True" : "Yes"}
                            </div>
                          )}
                        </div>
                      );
                    })()}
                    {(() => {
                      const isFalseActive =
                        (draggingWire?.fromDirection !== "input" &&
                          draggingWire?.fromStepId === step.id &&
                          draggingWire?.fromPort === "false") ||
                        (draggingWire?.fromDirection === "input" &&
                          draggingWire?.snappedTargetId === step.id &&
                          draggingWire?.snappedOutputPort === "false");
                      const isFalseInvalid =
                        isFalseActive &&
                        draggingWire?.snappedTargetId &&
                        draggingWire?.validationResult &&
                        !draggingWire.validationResult.valid;
                      const isFalseValid =
                        isFalseActive &&
                        draggingWire?.snappedTargetId &&
                        (!draggingWire?.validationResult || draggingWire.validationResult.valid);

                      return (
                        <div
                          onPointerDown={(e) =>
                            handlePortPointerDown(e, step.id, "false", pos.x + nodeW + portCenterOffset, pos.y + noPortY)
                          }
                          style={{ top: `${noPortY}px` }}
                          data-connected={getStepEdges(step).some((edge) => edge.port === "false") ? "true" : undefined}
                          data-workflow-tooltip={isLegacyCondition ? "False" : "No"}
                          className={cn(
                            isLegacyCondition
                              ? "workflow-port workflow-output-port absolute -translate-y-1/2 w-[22px] h-[22px] rounded-full bg-amber-50 border border-amber-500 text-amber-700 hover:bg-amber-100 dark:bg-amber-950 dark:border-amber-500/90 dark:text-amber-300 dark:hover:bg-amber-900 hover:scale-115 dark:hover:border-amber-300 cursor-crosshair flex items-center justify-center z-20 shadow-md transition-all select-none"
                              : "workflow-port workflow-output-port absolute -translate-y-1/2 w-[22px] h-[22px] rounded-full bg-raised border border-line text-muted hover:border-ink hover:text-ink hover:scale-115 hover:bg-hover cursor-crosshair flex items-center justify-center z-20 text-[10px] font-mono font-bold shadow-md transition-all select-none",
                            isFalseInvalid
                              ? "border-red-400 bg-red-600 text-white scale-125 ring-4 ring-red-500/40 shadow-lg"
                              : isFalseValid
                              ? "scale-125 ring-4 ring-amber-500/40 shadow-lg border-amber-300"
                              : isFalseActive
                              ? "border-ink bg-amber-600 text-white scale-115"
                              : !isLegacyCondition && getStepEdges(step).some((edge) => edge.port === "false")
                              ? "border-muted text-ink bg-hover"
                              : ""
                          )}
                          title={isLegacyCondition ? "False branch port" : "No branch (drag to connect)"}
                        >
                          {isLegacyCondition ? <X size={11} strokeWidth={2.5} /> : "T"}
                          {isFalseActive && (
                            <div
                              className={cn(
                                "absolute left-[calc(100%+8px)] top-1/2 -translate-y-1/2 px-2 py-0.5 rounded-md bg-raised border text-[11px] font-medium whitespace-nowrap shadow-md pointer-events-none select-none z-30 transition-all",
                                isFalseInvalid ? "border-red-500/80 text-red-600 dark:text-red-300" : "border-line text-ink"
                              )}
                            >
                              {isLegacyCondition ? "False" : "No"}
                            </div>
                          )}
                        </div>
                      );
                    })()}
                  </>
                  );
                })() : step.type === "approval" ? (
                  <>
                    {(() => {
                      const isApproveActive =
                        (draggingWire?.fromDirection !== "input" &&
                          draggingWire?.fromStepId === step.id &&
                          draggingWire?.fromPort === "approve") ||
                        (draggingWire?.fromDirection === "input" &&
                          draggingWire?.snappedTargetId === step.id &&
                          draggingWire?.snappedOutputPort === "approve");
                      const isApproveInvalid =
                        isApproveActive &&
                        draggingWire?.snappedTargetId &&
                        draggingWire?.validationResult &&
                        !draggingWire.validationResult.valid;
                      const isApproveValid =
                        isApproveActive &&
                        draggingWire?.snappedTargetId &&
                        (!draggingWire?.validationResult || draggingWire.validationResult.valid);

                      return (
                        <div
                          onPointerDown={(e) =>
                            handlePortPointerDown(e, step.id, "approve", pos.x + nodeW + portCenterOffset, pos.y + 46)
                          }
                          style={{ top: "46px" }}
                          data-connected={getStepEdges(step).some((edge) => edge.port === "approve") ? "true" : undefined}
                          data-workflow-tooltip="Approve"
                          className={cn(
                            "workflow-port workflow-output-port absolute -translate-y-1/2 w-[22px] h-[22px] rounded-full bg-emerald-50 border border-emerald-500 text-emerald-700 hover:bg-emerald-100 dark:bg-emerald-950 dark:border-emerald-500/90 dark:text-emerald-300 dark:hover:bg-emerald-900 hover:scale-115 dark:hover:border-emerald-300 cursor-crosshair flex items-center justify-center z-20 shadow-md transition-all select-none",
                            isApproveInvalid
                              ? "border-red-400 bg-red-600 text-white scale-125 ring-4 ring-red-500/40 shadow-lg"
                              : isApproveValid
                              ? "scale-125 ring-4 ring-emerald-500/40 shadow-lg border-emerald-300"
                              : isApproveActive
                              ? "border-ink bg-emerald-600 text-white scale-115"
                              : ""
                          )}
                          title="Approve branch port"
                        >
                          <Check size={11} strokeWidth={2.5} />
                          {isApproveActive && (
                            <div
                              className={cn(
                                "absolute left-[calc(100%+8px)] top-1/2 -translate-y-1/2 px-2 py-0.5 rounded-md bg-raised border text-[11px] font-medium whitespace-nowrap shadow-md pointer-events-none select-none z-30 transition-all",
                                isApproveInvalid ? "border-red-500/80 text-red-600 dark:text-red-300" : "border-line text-ink"
                              )}
                            >
                              Approve
                            </div>
                          )}
                        </div>
                      );
                    })()}
                    {(() => {
                      const isRejectActive =
                        (draggingWire?.fromDirection !== "input" &&
                          draggingWire?.fromStepId === step.id &&
                          draggingWire?.fromPort === "reject") ||
                        (draggingWire?.fromDirection === "input" &&
                          draggingWire?.snappedTargetId === step.id &&
                          draggingWire?.snappedOutputPort === "reject");
                      const isRejectInvalid =
                        isRejectActive &&
                        draggingWire?.snappedTargetId &&
                        draggingWire?.validationResult &&
                        !draggingWire.validationResult.valid;
                      const isRejectValid =
                        isRejectActive &&
                        draggingWire?.snappedTargetId &&
                        (!draggingWire?.validationResult || draggingWire.validationResult.valid);

                      return (
                        <div
                          onPointerDown={(e) =>
                            handlePortPointerDown(e, step.id, "reject", pos.x + nodeW + portCenterOffset, pos.y + 74)
                          }
                          style={{ top: "74px" }}
                          data-connected={getStepEdges(step).some((edge) => edge.port === "reject") ? "true" : undefined}
                          data-workflow-tooltip="Reject"
                          className={cn(
                            "workflow-port workflow-output-port absolute -translate-y-1/2 w-[22px] h-[22px] rounded-full bg-rose-50 border border-rose-500 text-rose-700 hover:bg-rose-100 dark:bg-rose-950 dark:border-rose-500/90 dark:text-rose-300 dark:hover:bg-rose-900 hover:scale-115 dark:hover:border-rose-300 cursor-crosshair flex items-center justify-center z-20 shadow-md transition-all select-none",
                            isRejectInvalid
                              ? "border-red-400 bg-red-600 text-white scale-125 ring-4 ring-red-500/40 shadow-lg"
                              : isRejectValid
                              ? "scale-125 ring-4 ring-rose-500/40 shadow-lg border-rose-300"
                              : isRejectActive
                              ? "border-ink bg-rose-600 text-white scale-115"
                              : ""
                          )}
                          title="Reject branch port"
                        >
                          <X size={11} strokeWidth={2.5} />
                          {isRejectActive && (
                            <div
                              className={cn(
                                "absolute left-[calc(100%+8px)] top-1/2 -translate-y-1/2 px-2 py-0.5 rounded-md bg-raised border text-[11px] font-medium whitespace-nowrap shadow-md pointer-events-none select-none z-30 transition-all",
                                isRejectInvalid ? "border-red-500/80 text-red-600 dark:text-red-300" : "border-line text-ink"
                              )}
                            >
                              Reject
                            </div>
                          )}
                        </div>
                      );
                    })()}
                  </>
                ) : step.type !== "end" && step.type !== "note" && step.type !== "shape" && step.type !== "section" && step.type !== "text" ? (
                  (() => {
                    const isOutActive =
                      (draggingWire?.fromDirection !== "input" &&
                        draggingWire?.fromStepId === step.id &&
                        draggingWire?.fromPort === "out") ||
                      (draggingWire?.fromDirection === "input" &&
                        draggingWire?.snappedTargetId === step.id &&
                        draggingWire?.snappedOutputPort === "out");
                    const isOutInvalid =
                      isOutActive &&
                      draggingWire?.snappedTargetId &&
                      draggingWire?.validationResult &&
                      !draggingWire.validationResult.valid;
                    const isOutValid =
                      isOutActive &&
                      draggingWire?.snappedTargetId &&
                      (!draggingWire?.validationResult || draggingWire.validationResult.valid);

                    return (
                      <div
                        onPointerDown={(e) =>
                          handlePortPointerDown(
                            e,
                            step.id,
                            "out",
                            pos.x + nodeW + portCenterOffset,
                            pos.y + (step.type === "trigger" ? getTriggerPortOffsetY(step) : 48)
                          )
                        }
                        style={{
                          top: `${step.type === "trigger" ? getTriggerPortOffsetY(step) : 48}px`,
                        }}
                        data-connected={getStepEdges(step).some((edge) => edge.port === "out") ? "true" : undefined}
                        data-workflow-tooltip="Text"
                        className={cn(
                          "workflow-port workflow-output-port absolute -translate-y-1/2 w-[22px] h-[22px] rounded-full bg-raised border transition-all cursor-crosshair flex items-center justify-center z-20 text-[10px] font-mono font-bold select-none shadow-md",
                          isOutInvalid
                            ? "border-red-400 bg-red-600 text-white scale-125 ring-4 ring-red-500/40 shadow-lg"
                            : isOutValid
                            ? "border-emerald-500 bg-emerald-50 text-emerald-700 dark:border-emerald-400 dark:bg-emerald-950 dark:text-emerald-300 scale-125 ring-4 ring-emerald-500/30 shadow-lg"
                            : isOutActive
                            ? "border-ink bg-hover text-ink scale-115"
                            : "border-line text-muted hover:border-ink hover:text-ink hover:scale-115 hover:bg-hover"
                        )}
                        title={step.type === "trigger" ? "Trigger output (drag to connect)" : "Output text (drag to connect)"}
                      >
                        T
                        {isOutActive && (
                          <div
                            className={cn(
                              "absolute left-[calc(100%+8px)] top-1/2 -translate-y-1/2 px-2 py-0.5 rounded-md bg-raised border text-[11px] font-medium whitespace-nowrap shadow-md pointer-events-none select-none z-30 transition-all",
                              isOutInvalid ? "border-red-500/80 text-red-600 dark:text-red-300" : "border-line text-ink"
                            )}
                          >
                            Text
                          </div>
                        )}
                      </div>
                    );
                  })()
                ) : null}
                </div>
                </div>
              </div>
            );
          })}
        </div>

        {marquee && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute z-50 border border-accent/80 bg-accent/10"
            style={{ left: marquee.left, top: marquee.top, width: marquee.width, height: marquee.height }}
          />
        )}

        {wireDropMenu && (
          <div
            className="wire-drop-menu ui-dock absolute z-[60] w-64 max-w-[calc(100%-1rem)] overflow-y-auto rounded-xl border border-line bg-raised/98 p-2 shadow-2xl backdrop-blur-xl"
            style={{ left: wireDropMenu.left, top: wireDropMenu.top, maxHeight: "calc(100% - 1rem)" }}
            role="dialog"
            aria-label="Create a connected workflow node"
            onPointerDown={(event) => event.stopPropagation()}
            onContextMenu={(event) => event.preventDefault()}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                setWireDropMenu(null);
                setWireDropSearch("");
              }
            }}
          >
            <label className="flex items-center gap-2 border-b border-line px-2 py-2 text-muted">
              <Search size={14} className="shrink-0 text-faint" />
              <input
                type="text"
                autoFocus
                aria-label="Search nodes"
                placeholder="Search nodes"
                value={wireDropSearch}
                onChange={(event) => setWireDropSearch(event.target.value)}
                className="w-full border-0 bg-transparent text-xs text-ink outline-none placeholder:text-faint"
              />
            </label>
            {(["Steps", "Flow"] as const).map((group) => {
              const options = (
                group === "Steps"
                  ? [
                      { type: "llm" as const, label: "LLM", icon: Sparkles, color: "text-purple-500" },
                      { type: "agent" as const, label: "Agent", icon: Bot, color: "text-emerald-500" },
                    ]
                  : [
                      { type: "condition" as const, label: "Condition", icon: GitBranch, color: "text-amber-500" },
                      { type: "approval" as const, label: "Approval", icon: ShieldAlert, color: "text-rose-500" },
                      { type: "end" as const, label: "Output", icon: CheckCircle2, color: "text-blue-500" },
                    ]
              ).filter((item) => item.label.toLowerCase().includes(wireDropSearch.trim().toLowerCase()));
              if (options.length === 0) return null;
              return (
                <div key={group} className="pt-1.5">
                  <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-faint">{group}</div>
                  {options.map((item) => {
                    const ItemIcon = item.icon;
                    return (
                      <button
                        key={item.type}
                        type="button"
                        role="button"
                        onClick={() => addNodeFromWireMenu(item.type)}
                        className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-ink transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        <ItemIcon size={15} className={item.color} />
                        <span>{item.label}</span>
                      </button>
                    );
                  })}
                </div>
              );
            })}
            {!(["LLM", "Agent", "Condition", "Approval", "Output"].some((label) =>
              label.toLowerCase().includes(wireDropSearch.trim().toLowerCase())
            )) && <p className="px-2 py-3 text-xs text-muted">No matching nodes.</p>}
          </div>
        )}

        {canvasContextMenu && (
          <div
            className="canvas-context-menu ui-dock absolute z-[60] w-60 max-w-[calc(100%-1rem)] overflow-y-auto rounded-xl border border-line bg-raised/98 p-1.5 shadow-2xl backdrop-blur-xl"
            style={{ left: canvasContextMenu.left, top: canvasContextMenu.top, maxHeight: "calc(100% - 1rem)" }}
            role="menu"
            aria-label={contextMenuStep ? `Actions for ${contextMenuStep.name}` : canvasContextMenu.edge ? "Connection options" : "Canvas options"}
            onPointerDown={(e) => e.stopPropagation()}
            onContextMenu={(e) => e.preventDefault()}
          >
            {contextMenuStep && (
              <>
                <div className="px-2 py-1.5 text-[10px] font-bold uppercase tracking-wider text-faint">
                  {contextMenuStep.name}
                </div>
                <button
                  type="button"
                  role="menuitem"
                  disabled={isExecutingWorkflow || runningStepId === contextMenuStep.id || lockedNodes.has(contextMenuStep.id)}
                  onClick={() => {
                    setCanvasContextMenu(null);
                    if (contextMenuStep.type === "trigger") openRunDialog();
                    else void handleRunStep(contextMenuStep.id);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-ink transition-colors hover:bg-hover disabled:opacity-40"
                >
                  <Play size={14} className="text-muted" /> {contextMenuStep.type === "trigger" ? "Run workflow" : "Run step"}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const ids = selectedNodeIds.includes(contextMenuStep.id) ? selectedNodeIds : [contextMenuStep.id];
                    setCopiedNodeIds(ids);
                    setCanvasContextMenu(null);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-ink transition-colors hover:bg-hover"
                >
                  <Copy size={14} className="text-muted" /> {selectedNodeIds.length > 1 && selectedNodeIds.includes(contextMenuStep.id) ? "Copy selection" : "Copy node"}
                </button>
                {contextPasteIds.length > 0 && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => pasteCopiedNodes()}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-ink transition-colors hover:bg-hover"
                  >
                    <CopyPlus size={14} className="text-muted" /> Paste
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  disabled={lockedNodes.has(contextMenuStep.id)}
                  onClick={() => {
                    const ids = selectedNodeIds.includes(contextMenuStep.id) ? selectedNodeIds : [contextMenuStep.id];
                    handleDuplicateSteps(ids);
                    setCanvasContextMenu(null);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-ink transition-colors hover:bg-hover disabled:opacity-40"
                >
                  <CopyPlus size={14} className="text-muted" /> {selectedNodeIds.length > 1 ? "Duplicate selection" : "Duplicate node"}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => restackContextNode(contextMenuStep.id, "front")}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-ink transition-colors hover:bg-hover"
                >
                  <ChevronRight size={14} className="text-muted" /> Bring to front
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => restackContextNode(contextMenuStep.id, "back")}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-ink transition-colors hover:bg-hover"
                >
                  <ChevronRight size={14} className="rotate-180 text-muted" /> Send to back
                </button>
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={lockedNodes.has(contextMenuStep.id)}
                  onClick={() => { handleToggleLock(contextMenuStep.id); setCanvasContextMenu(null); }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-ink transition-colors hover:bg-hover"
                >
                  {lockedNodes.has(contextMenuStep.id) ? <Unlock size={14} className="text-muted" /> : <Lock size={14} className="text-muted" />}
                  {lockedNodes.has(contextMenuStep.id) ? "Unlock node" : "Lock node"}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={!NODE_SIZE_CONFIG[contextMenuStep.type]?.resizable}
                  onClick={() => {
                    const config = NODE_SIZE_CONFIG[contextMenuStep.type] || NODE_SIZE_CONFIG.llm;
                    const size = { width: config.defaultWidth, height: config.defaultHeight };
                    const nextSizes = { ...nodeSizesRef.current, [contextMenuStep.id]: size };
                    nodeSizesRef.current = nextSizes;
                    setNodeSizes(nextSizes);
                    void onUpdateWorkflow({
                      steps: effectiveSteps.map((step) => step.id === contextMenuStep.id
                        ? { ...step, width: size.width, height: size.height }
                        : step),
                    });
                    setCanvasContextMenu(null);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-ink transition-colors hover:bg-hover disabled:opacity-40"
                >
                  <Scan size={14} className="text-muted" /> Reset node size
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={lockedNodes.has(contextMenuStep.id)}
                  onClick={() => {
                    const ids = selectedNodeIds.includes(contextMenuStep.id) ? selectedNodeIds : [contextMenuStep.id];
                    handleDeleteSteps(ids);
                    setCanvasContextMenu(null);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-rose-600 transition-colors hover:bg-hover disabled:opacity-40"
                >
                  <Trash2 size={14} /> {selectedNodeIds.length > 1 && selectedNodeIds.includes(contextMenuStep.id) ? "Delete selection" : "Delete node"}
                </button>
              </>
            )}
            {canvasContextMenu.edge && (
              <>
                <div className="px-2 py-1.5 text-[10px] font-bold uppercase tracking-wider text-faint">Connection</div>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => addNodeOnContextEdge("llm")}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-ink transition-colors hover:bg-hover"
                >
                  <Sparkles size={14} className="text-purple-500" /> Insert LLM step here
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => addNodeOnContextEdge("agent")}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-ink transition-colors hover:bg-hover"
                >
                  <Bot size={14} className="text-blue-500" /> Insert agent step here
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const edge = canvasContextMenu.edge;
                    if (!edge) return;
                    handleDisconnectWire(edge.fromStepId, edge.port, edge.toStepId, edge.targetPort);
                    setCanvasContextMenu(null);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-rose-600 transition-colors hover:bg-hover"
                >
                  <Trash2 size={14} /> Delete connection
                </button>
              </>
            )}
            {!contextMenuStep && !canvasContextMenu.edge && (
              <>
                <div className="px-2 py-1.5 text-[10px] font-bold uppercase tracking-wider text-faint">Add node</div>
                {[
                  ...(!effectiveSteps.some((step) => step.type === "trigger")
                    ? [{ type: "trigger" as const, label: "Trigger", icon: Zap, color: "text-amber-500" }]
                    : []),
                  { type: "llm" as const, label: "LLM step", icon: Sparkles, color: "text-purple-500" },
                  { type: "agent" as const, label: "Agent step", icon: Bot, color: "text-blue-500" },
                  { type: "condition" as const, label: "Condition", icon: GitBranch, color: "text-amber-500" },
                  { type: "approval" as const, label: "Approval", icon: ShieldAlert, color: "text-rose-500" },
                  { type: "note" as const, label: "Sticky note", icon: StickyNote, color: "text-amber-500" },
                  { type: "text" as const, label: "Text label", icon: Type, color: "text-muted" },
                  { type: "section" as const, label: "Section frame", icon: Layers, color: "text-muted" },
                  { type: "shape" as const, label: "Shape", icon: Scan, color: "text-muted" },
                  { type: "end" as const, label: "End", icon: CheckCircle2, color: "text-emerald-500" },
                ].map((item) => {
                  const ItemIcon = item.icon;
                  return (
                    <button
                      key={item.type}
                      type="button"
                      role="menuitem"
                      onClick={() => addNodeFromContextMenu(item.type)}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-ink transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      <ItemIcon size={14} className={item.color} />
                      <span>{item.label}</span>
                    </button>
                  );
                })}
                {contextPasteIds.length > 0 && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => pasteCopiedNodes({ x: canvasContextMenu.worldX, y: canvasContextMenu.worldY })}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-ink transition-colors hover:bg-hover"
                  >
                    <CopyPlus size={14} className="text-muted" /> Paste here
                  </button>
                )}
                <div className="my-1 h-px bg-hover" />
                <div className="px-2 py-1.5 text-[10px] font-bold uppercase tracking-wider text-faint">Canvas</div>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setSelectedWire(null);
                    setSelectedNodeIds(effectiveSteps.map((step) => step.id));
                    setSelectedNodeId(effectiveSteps.at(-1)?.id || null);
                    setCanvasContextMenu(null);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-ink transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <MousePointer2 size={14} className="text-muted" /> Select all nodes
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { setCanvasContextMenu(null); handleFitToScreen(); }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-ink transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <Scan size={14} className="text-muted" /> Fit all nodes
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { setCanvasContextMenu(null); handleResetZoom(); }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-ink transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <MousePointer2 size={14} className="text-muted" /> Reset zoom
                </button>
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={showMinimap}
                  onClick={() => { setCanvasContextMenu(null); setShowMinimap((current) => !current); }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-ink transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <Map size={14} className="text-muted" /> {showMinimap ? "Hide minimap" : "Show minimap"}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { setCanvasContextMenu(null); setShowSearchPalette(true); }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-ink transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <Search size={14} className="text-muted" /> Find node
                </button>
                {lockedNodes.size > 0 && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => { setLockedNodes(new Set()); setCanvasContextMenu(null); }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-ink transition-colors hover:bg-hover"
                  >
                    <Unlock size={14} className="text-muted" /> Unlock all nodes
                  </button>
                )}
              </>
            )}
          </div>
        )}

        {/* Interactive Canvas Minimap Panel */}
        {showMinimap && (
          <div
            className="canvas-minimap absolute bottom-20 left-6 w-64 bg-raised/95 border border-line rounded-2xl shadow-2xl backdrop-blur-xl p-3 z-40 flex flex-col gap-2 select-none animate-in fade-in zoom-in-95 duration-150"
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between text-xs font-semibold text-ink/85">
              <span className="flex items-center gap-1.5">
                <Map size={13} className="text-muted" />
                <span>Canvas Minimap</span>
              </span>
              <button
                type="button"
                onClick={() => setShowMinimap(false)}
                className="p-1 rounded-md text-faint hover:text-ink hover:bg-hover transition-colors"
                title="Close minimap"
              >
                <X size={13} />
              </button>
            </div>

            {/* Minimap Viewport */}
            {(() => {
              const miniW = 232;
              const miniH = 120;
              const clientW = containerRef.current?.clientWidth || 1000;
              const clientH = containerRef.current?.clientHeight || 700;
              const vpX = -pan.x / zoom;
              const vpY = -pan.y / zoom;
              const vpW = clientW / zoom;
              const vpH = clientH / zoom;
              let minX = vpX;
              let minY = vpY;
              let maxX = vpX + vpW;
              let maxY = vpY + vpH;
              effectiveSteps.forEach((s) => {
                const pos = nodePositions[s.id] || { x: 420, y: 140 };
                const sz = getNodeSize(s);
                minX = Math.min(minX, pos.x);
                minY = Math.min(minY, pos.y);
                maxX = Math.max(maxX, pos.x + sz.width);
                maxY = Math.max(maxY, pos.y + (sz.height || 200));
              });
              const worldPadding = 96;
              minX -= worldPadding;
              minY -= worldPadding;
              maxX += worldPadding;
              maxY += worldPadding;
              const worldW = Math.max(1, maxX - minX);
              const worldH = Math.max(1, maxY - minY);
              const innerW = miniW - 16;
              const innerH = miniH - 16;
              const scale = Math.min(innerW / worldW, innerH / worldH);
              const offsetX = (miniW - worldW * scale) / 2;
              const offsetY = (miniH - worldH * scale) / 2;
              const mapX = (worldX: number) => offsetX + (worldX - minX) * scale;
              const mapY = (worldY: number) => offsetY + (worldY - minY) * scale;

              const focusMinimapPoint = (
                clientX: number,
                clientY: number,
                drag: NonNullable<typeof minimapDragRef.current>,
              ) => {
                const miniX = ((clientX - drag.left) / drag.width) * miniW;
                const miniY = ((clientY - drag.top) / drag.height) * miniH;
                const targetWorldX = drag.minX + (miniX - drag.offsetX) / drag.scale;
                const targetWorldY = drag.minY + (miniY - drag.offsetY) / drag.scale;
                setPan({
                  x: Math.round(drag.clientW / 2 - targetWorldX * drag.zoom),
                  y: Math.round(drag.clientH / 2 - targetWorldY * drag.zoom),
                });
              };

              const handleMinimapPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
                e.preventDefault();
                e.currentTarget.setPointerCapture(e.pointerId);
                const rect = e.currentTarget.getBoundingClientRect();
                const dragState = {
                  pointerId: e.pointerId,
                  left: rect.left,
                  top: rect.top,
                  width: rect.width,
                  height: rect.height,
                  minX,
                  minY,
                  scale,
                  offsetX,
                  offsetY,
                  clientW,
                  clientH,
                  zoom,
                };
                minimapDragRef.current = dragState;
                focusMinimapPoint(e.clientX, e.clientY, dragState);
              };

              const handleMinimapPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
                const dragState = minimapDragRef.current;
                if (!dragState || dragState.pointerId !== e.pointerId || !(e.buttons & 1)) return;
                focusMinimapPoint(e.clientX, e.clientY, dragState);
              };

              return (
                <div className="relative rounded-xl overflow-hidden bg-inset/90 border border-line/80">
                  <svg
                    width={miniW}
                    height={miniH}
                    viewBox={`0 0 ${miniW} ${miniH}`}
                    className="w-full h-full block cursor-grab active:cursor-grabbing touch-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    role="application"
                    aria-label="Canvas minimap. Click or drag to move the canvas. Use arrow keys to pan."
                    tabIndex={0}
                    onPointerDown={handleMinimapPointerDown}
                    onPointerMove={handleMinimapPointerMove}
                    onPointerUp={(e) => {
                      if (minimapDragRef.current?.pointerId === e.pointerId) minimapDragRef.current = null;
                    }}
                    onPointerCancel={(e) => {
                      if (minimapDragRef.current?.pointerId === e.pointerId) minimapDragRef.current = null;
                    }}
                    onKeyDown={(e) => {
                      const movement = 80;
                      const panBy: { x: number; y: number } | undefined = ({
                        ArrowLeft: { x: movement, y: 0 },
                        ArrowRight: { x: -movement, y: 0 },
                        ArrowUp: { x: 0, y: movement },
                        ArrowDown: { x: 0, y: -movement },
                      } as Record<string, { x: number; y: number }>)[e.key];
                      if (!panBy) return;
                      e.preventDefault();
                      setPan((current) => ({ x: current.x + panBy.x, y: current.y + panBy.y }));
                    }}
                  >
                    {/* Connections keep the overview readable when the nodes are far apart. */}
                    {effectiveSteps.flatMap((step) => {
                      const targets = getStepEdges(step).map((edge) => edge.target_step_id);
                      const from = nodePositions[step.id] || { x: 420, y: 140 };
                      const fromSize = getNodeSize(step);
                      return targets.flatMap((targetId, index) => {
                        if (!targetId) return [];
                        const target = effectiveSteps.find((candidate) => candidate.id === targetId);
                        if (!target) return [];
                        const to = nodePositions[target.id] || { x: 420, y: 140 };
                        const x1 = mapX(from.x + fromSize.width);
                        const y1 = mapY(from.y + (fromSize.height || 180) / 2);
                        const x2 = mapX(to.x);
                        const toSize = getNodeSize(target);
                        const y2 = mapY(to.y + (toSize.height || 180) / 2);
                        return [
                          <line
                            key={`${step.id}-${target.id}-${index}`}
                            x1={x1}
                            y1={y1}
                            x2={x2}
                            y2={y2}
                            stroke="var(--ink-muted)"
                            strokeOpacity="0.6"
                            strokeWidth="1"
                            strokeDasharray="2 2"
                          />,
                        ];
                      });
                    })}

                    {/* Miniature nodes */}
                    {effectiveSteps.map((s) => {
                      const pos = nodePositions[s.id] || { x: 420, y: 140 };
                      const sz = getNodeSize(s);
                      const nx = mapX(pos.x);
                      const ny = mapY(pos.y);
                      const nw = Math.max(4, sz.width * scale);
                      const nh = Math.max(3, (sz.height || 180) * scale);
                      const fill =
                        s.type === "trigger"
                          ? "#f59e0b"
                          : s.type === "llm"
                          ? "#a855f7"
                          : s.type === "agent" || s.type === "action"
                          ? "#3b82f6"
                          : s.type === "condition"
                          ? "#eab308"
                          : s.type === "approval"
                          ? "#f43f5e"
                          : s.type === "note"
                          ? s.color === "neutral"
                            ? "#e4e4e7"
                            : "#f97316"
                          : s.type === "section"
                          ? "#3f3f46"
                          : "#10b981";

                      return (
                        <rect
                          key={s.id}
                          x={nx}
                          y={ny}
                          width={nw}
                          height={nh}
                          rx={1.5}
                          fill={fill}
                          opacity={s.type === "section" ? 0.35 : 0.85}
                          stroke={s.id === selectedNodeId ? "var(--ink)" : "none"}
                          strokeWidth={s.id === selectedNodeId ? 1.5 : 0}
                        />
                      );
                    })}

                    {/* Viewport indicator */}
                    <rect
                      x={mapX(vpX)}
                      y={mapY(vpY)}
                      width={Math.max(8, vpW * scale)}
                      height={Math.max(6, vpH * scale)}
                      rx={2}
                      fill="color-mix(in srgb, var(--accent) 12%, transparent)"
                      stroke="var(--accent)"
                      strokeWidth={1.4}
                      className="pointer-events-none"
                    />
                  </svg>
                </div>
              );
            })()}
          </div>
        )}

        {/* Search & Navigation Command Palette */}
        {showSearchPalette && (
          <div
            className="ui-dock absolute top-6 left-1/2 -translate-x-1/2 w-[460px] max-w-[92vw] bg-raised/98 border border-line rounded-2xl shadow-2xl backdrop-blur-2xl p-3 z-50 flex flex-col gap-2.5 animate-in fade-in zoom-in-95 duration-150 select-none"
            role="dialog"
            aria-label="Search workflow nodes"
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2 px-2.5 py-1.5 bg-raised border border-line rounded-xl">
              <Search size={14} className="text-muted shrink-0" />
              <input
                autoFocus
                type="text"
                placeholder="Find any node in canvas by name, prompt or type..."
                value={canvasSearchQuery}
                onChange={(e) => setCanvasSearchQuery(e.target.value)}
                className="bg-transparent border-none text-xs text-ink placeholder:text-faint focus:outline-none w-full"
              />
              {canvasSearchQuery && (
                <button
                  type="button"
                  onClick={() => setCanvasSearchQuery("")}
                  className="text-faint hover:text-ink p-0.5"
                >
                  <X size={12} />
                </button>
              )}
              <kbd className="px-1.5 py-0.5 rounded bg-hover text-[10px] text-muted font-mono">
                ESC
              </kbd>
            </div>

            <div className="max-h-60 overflow-y-auto flex flex-col gap-1 pr-0.5">
              {(() => {
                const query = canvasSearchQuery.trim().toLowerCase();
                const matched = effectiveSteps.filter((st) => {
                  if (!query) return true;
                  return (
                    st.name.toLowerCase().includes(query) ||
                    st.type.toLowerCase().includes(query) ||
                    (st.prompt && st.prompt.toLowerCase().includes(query)) ||
                    (st.model && st.model.toLowerCase().includes(query)) ||
                    (st.text && st.text.toLowerCase().includes(query))
                  );
                });

                if (matched.length === 0) {
                  return (
                    <div className="py-6 text-center text-xs text-faint">
                      No nodes matching &quot;{canvasSearchQuery}&quot;
                    </div>
                  );
                }

                return matched.map((st) => (
                  <button
                    key={st.id}
                    type="button"
                    onClick={() => handleJumpToNode(st.id)}
                    className="w-full px-2.5 py-2 rounded-xl text-left hover:bg-hover transition-colors flex items-center justify-between group"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span className="p-1 rounded-lg bg-hover text-ink/85 group-hover:text-ink shrink-0">
                        {st.type === "trigger" && <Zap size={13} className="text-amber-600 dark:text-amber-400" />}
                        {st.type === "llm" && <Sparkles size={13} className="text-purple-600 dark:text-purple-400" />}
                        {(st.type === "agent" || st.type === "action") && (
                          <Bot size={13} className="text-blue-600 dark:text-blue-400" />
                        )}
                        {st.type === "condition" && <GitBranch size={13} className="text-amber-600 dark:text-amber-400" />}
                        {st.type === "approval" && <ShieldAlert size={13} className="text-rose-600 dark:text-rose-400" />}
                        {st.type === "note" && <StickyNote size={13} className="text-yellow-600 dark:text-yellow-400" />}
                        {st.type === "section" && <Layers size={13} className="text-muted" />}
                        {st.type === "text" && <Type size={13} className="text-muted" />}
                        {st.type === "end" && <CheckCircle2 size={13} className="text-emerald-600 dark:text-emerald-400" />}
                      </span>
                      <div className="min-w-0 flex flex-col">
                        <span className="text-xs font-semibold text-ink truncate group-hover:text-ink">
                          {st.name || st.id}
                        </span>
                        <span className="text-[10px] text-faint truncate">
                          {st.prompt || st.text || st.type}
                        </span>
                      </div>
                    </div>
                    <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-raised border border-line text-muted shrink-0">
                      {st.type}
                    </span>
                  </button>
                ));
              })()}
            </div>
          </div>
        )}



        {/* Left Floating Dock: Zoom Controls, Fit Screen, Minimap */}
        <div className="ui-dock ui-dock-left absolute bottom-6 left-6 flex items-center gap-1.5 bg-raised/95 border border-line/80 shadow-2xl backdrop-blur-xl px-2.5 py-1.5 rounded-2xl z-40 text-xs" role="toolbar" aria-label="Canvas navigation">
          <button
            type="button"
            onClick={() => handleZoom(-0.1)}
            className="p-1.5 rounded-lg text-muted hover:text-ink hover:bg-hover transition-colors"
            title="Zoom out"
            aria-label="Zoom out"
          >
            <Minus size={14} />
          </button>
          <button
            type="button"
            onClick={handleResetZoom}
            className="w-11 text-center font-mono font-medium text-ink/85 hover:text-ink transition-colors"
            title="Reset zoom to 100%"
            aria-label={`Reset zoom to 100%. Current zoom is ${Math.round(zoom * 100)} percent.`}
          >
            {Math.round(zoom * 100)}%
          </button>
          <button
            type="button"
            onClick={() => handleZoom(0.1)}
            className="p-1.5 rounded-lg text-muted hover:text-ink hover:bg-hover transition-colors"
            title="Zoom in"
            aria-label="Zoom in"
          >
            <Plus size={14} />
          </button>

          <div className="w-[1px] h-3.5 bg-hover mx-0.5" />

          <button
            type="button"
            onClick={handleFitToScreen}
            className="p-1.5 rounded-lg text-muted hover:text-ink hover:bg-hover transition-colors"
            title="Fit all nodes"
            aria-label="Fit all nodes in view"
          >
            <Scan size={14} />
          </button>
          <button
            type="button"
            onClick={() => setShowMinimap(!showMinimap)}
            className={cn(
              "p-1.5 rounded-lg transition-colors",
              showMinimap ? "bg-hover text-ink" : "text-muted hover:text-ink hover:bg-hover"
            )}
            title={showMinimap ? "Hide minimap" : "Show minimap"}
            aria-label={showMinimap ? "Hide minimap" : "Show minimap"}
            aria-pressed={showMinimap}
          >
            <Map size={14} />
          </button>
        </div>

        {/* Draw Tool Sub-Bar (Matching benchmark pencil toolbar) */}
        {tool === "draw" && (
          <div className="ui-dock absolute bottom-20 left-1/2 -translate-x-1/2 flex items-center gap-1.5 bg-raised/95 border border-line shadow-2xl backdrop-blur-xl px-2.5 py-1.5 rounded-2xl z-40 text-xs animate-in fade-in slide-in-from-bottom-2 duration-150 select-none" role="toolbar" aria-label="Drawing tools">
            <button
              type="button"
              onClick={() => setDrawMode("pen")}
              aria-pressed={drawMode === "pen"}
              className={cn(
                "w-10 h-10 rounded-xl transition-all flex items-center justify-center",
                drawMode === "pen"
                  ? "bg-hover text-ink ring-1 ring-line"
                  : "text-muted hover:text-ink hover:bg-hover/60"
              )}
              title="Pen (P)"
            >
              <Pencil size={18} />
            </button>
            <button
              type="button"
              onClick={() => setDrawMode("marker")}
              aria-pressed={drawMode === "marker"}
              className={cn(
                "w-10 h-10 rounded-xl transition-all flex items-center justify-center",
                drawMode === "marker"
                  ? "bg-hover text-ink ring-1 ring-line"
                  : "text-muted hover:text-ink hover:bg-hover/60"
              )}
              title="Marker (M)"
            >
              <Highlighter size={18} />
            </button>
            <button
              type="button"
              onClick={() => setDrawMode("eraser")}
              aria-pressed={drawMode === "eraser"}
              className={cn(
                "w-10 h-10 rounded-xl transition-all flex items-center justify-center",
                drawMode === "eraser"
                  ? "bg-hover text-ink ring-1 ring-line"
                  : "text-muted hover:text-ink hover:bg-hover/60"
              )}
              title="Eraser (E)"
            >
              <Eraser size={18} />
            </button>

            <span className="w-px h-4 bg-hover mx-1" />

            <div className="flex items-center gap-1.5">
              {CANVAS_COLOR_PALETTE.map((c) => (
                <button
                  key={c.name}
                  type="button"
                  onClick={() => setDrawColor(c.hex)}
                  aria-label={`Ink color: ${c.label}`}
                  aria-pressed={resolveCanvasInk(drawColor) === resolveCanvasInk(c.hex)}
                  className={cn(
                    "w-5 h-5 rounded-full transition-transform hover:scale-115 relative cursor-pointer",
                    resolveCanvasInk(drawColor) === resolveCanvasInk(c.hex)
                      ? "ring-2 ring-ink ring-offset-2 ring-offset-raised scale-110"
                      : ""
                  )}
                  style={{ backgroundColor: resolveCanvasInk(c.hex) }}
                  title={c.label}
                />
              ))}
            </div>
          </div>
        )}

        {/* Shape Tool Sub-Bar (Matching benchmark shape toolbar) */}
        {tool === "shape" && (
          <div className="ui-dock absolute bottom-20 left-1/2 -translate-x-1/2 flex items-center gap-1.5 bg-raised/95 border border-line shadow-2xl backdrop-blur-xl px-2.5 py-1.5 rounded-2xl z-40 text-xs animate-in fade-in slide-in-from-bottom-2 duration-150 select-none" role="toolbar" aria-label="Shape options">
            {/* Color picker dropdown */}
            <div className="relative">
              <button
                type="button"
                onClick={() => setShowShapeColorMenu(!showShapeColorMenu)}
                className="flex items-center gap-1 px-2 py-1.5 rounded-xl hover:bg-hover text-ink/85 transition-colors"
                title="Pick Shape Color"
                aria-label="Pick shape color"
                aria-expanded={showShapeColorMenu}
                data-popover-trigger="true"
              >
                <span
                  className="w-4 h-4 rounded-full border border-ink/20"
                  style={{ backgroundColor: resolveCanvasInk(activeShapeColor) }}
                />
                <ChevronDown size={11} className="text-faint" />
              </button>
              {showShapeColorMenu && (
                <div className="popover-dropdown absolute bottom-full mb-2.5 left-0 p-1.5 rounded-xl bg-raised border border-line shadow-2xl z-50 flex items-center gap-1.5 animate-in fade-in duration-100">
                  {CANVAS_COLOR_PALETTE.map((c) => (
                    <button
                      key={c.name}
                      type="button"
                      onClick={() => {
                        setActiveShapeColor(c.hex);
                        setShowShapeColorMenu(false);
                      }}
                      aria-label={`Shape color: ${c.label}`}
                      aria-pressed={resolveCanvasInk(activeShapeColor) === resolveCanvasInk(c.hex)}
                      className={cn(
                        "w-5 h-5 rounded-full transition-transform hover:scale-115 cursor-pointer",
                        resolveCanvasInk(activeShapeColor) === resolveCanvasInk(c.hex)
                          ? "ring-2 ring-ink ring-offset-2 ring-offset-raised scale-110"
                          : ""
                      )}
                      style={{ backgroundColor: resolveCanvasInk(c.hex) }}
                      title={c.label}
                    />
                  ))}
                </div>
              )}
            </div>

            <span className="w-px h-4 bg-hover mx-1" />

            {/* Shape Buttons */}
            {(
              [
                "rectangle",
                "circle",
                "diamond",
                "triangle",
                "inverted",
                "oval",
                "star",
              ] as ShapeKind[]
            ).map((kind) => (
              <button
                key={kind}
                type="button"
                onClick={() => setActiveShapeKind(kind)}
                className={cn(
                  "w-10 h-10 rounded-xl transition-all flex items-center justify-center cursor-pointer",
                  activeShapeKind === kind
                    ? "bg-hover text-ink ring-1 ring-line"
                    : "text-muted hover:text-ink hover:bg-hover/70"
                )}
                title={`Shape ${kind}`}
                aria-label={`${kind} shape`}
                aria-pressed={activeShapeKind === kind}
              >
                {kind === "rectangle" && (
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="3" y="3" width="18" height="18" rx="3" /></svg>
                )}
                {kind === "circle" && (
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="9" /></svg>
                )}
                {kind === "diamond" && (
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polygon points="12,2 22,12 12,22 2,12" /></svg>
                )}
                {kind === "triangle" && (
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polygon points="12,3 22,21 2,21" /></svg>
                )}
                {kind === "inverted" && (
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polygon points="2,3 22,3 12,21" /></svg>
                )}
                {kind === "oval" && (
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="2" y="6" width="20" height="12" rx="6" /></svg>
                )}
                {kind === "star" && (
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polygon points="12,2 15,9 22,9 17,14 19,21 12,17 5,21 7,14 2,9 9,9" /></svg>
                )}
              </button>
            ))}
          </div>
        )}

        {/* Sticky note tone picker */}
        {tool === "note" && (
          <div className="ui-dock workflow-note-subbar absolute bottom-20 left-1/2 -translate-x-1/2 flex items-center gap-1 bg-raised/95 border border-line shadow-2xl backdrop-blur-xl px-2 py-1.5 rounded-full z-40 animate-in fade-in slide-in-from-bottom-2 duration-150 select-none" role="toolbar" aria-label="Sticky note">
            {NOTE_TONES.map((option) => (
              <button
                key={option.value}
                type="button"
                onClick={() => setActiveNoteTone(option.value)}
                aria-label={`Note colour: ${option.label}`}
                aria-pressed={activeNoteTone === option.value}
                className="workflow-ink-swatch w-7 h-7 rounded-full flex items-center justify-center transition-transform hover:scale-110 cursor-pointer"
                title={option.label}
              >
                <span
                  className="workflow-ink-dot"
                  style={{ "--wfn-ink": NOTE_TONE_CONFIG[option.value].cssVar } as React.CSSProperties}
                />
              </button>
            ))}
          </div>
        )}

        {/* Main Floating Dock: Tools, Shapes, Search, Add Node */}
        <div className="ui-dock ui-dock-main absolute bottom-6 left-1/2 -translate-x-1/2 flex items-center gap-1.5 bg-raised/95 border border-line/80 shadow-2xl backdrop-blur-xl px-3 py-2 rounded-2xl z-40" role="toolbar" aria-label="Workflow canvas tools">
          <div className="flex items-center gap-1 pr-1.5 border-r border-line">
            <button
              type="button"
              onClick={() => setTool("select")}
              className={cn(
                "w-10 h-10 rounded-xl transition-all flex items-center justify-center",
                tool === "select" ? "bg-hover text-ink" : "text-muted hover:text-ink hover:bg-hover/70"
              )}
              title="Select (V)"
              aria-label="Select and move nodes"
              aria-pressed={tool === "select"}
            >
              <MousePointer2 size={19} />
            </button>
            <button
              type="button"
              onClick={() => setTool("pan")}
              className={cn(
                "w-10 h-10 rounded-xl transition-all flex items-center justify-center",
                tool === "pan" ? "bg-hover text-ink" : "text-muted hover:text-ink hover:bg-hover/70"
              )}
              title="Hand / Pan canvas (H)"
              aria-label="Pan canvas"
              aria-pressed={tool === "pan"}
            >
              <Hand size={19} />
            </button>
          </div>

          <div className="flex items-center gap-1 pr-1.5 border-r border-line">
            {/* Draw / Pencil Tool Button with Hover Tooltip */}
            <div className="relative group/drawtip">
              <button
                type="button"
                onClick={() => {
                  setTool("draw");
                  setShowAddMenu(false);
                }}
                className={cn(
                  "w-10 h-10 rounded-xl transition-all relative flex items-center justify-center",
                  tool === "draw"
                    ? "bg-hover text-ink ring-1 ring-line"
                    : "text-muted hover:text-ink hover:bg-hover/70"
                )}
                title="Draw (P)"
                aria-label="Draw with pen or marker"
                aria-pressed={tool === "draw"}
              >
                <DrawArt color={drawColor} eraser={drawMode === "eraser"} />
              </button>
              {/* Tooltip matching benchmark "Draw P" */}
              <div className="absolute -top-9 left-1/2 -translate-x-1/2 px-2 py-0.5 rounded-lg bg-raised border border-line text-[11px] text-ink font-medium shadow-xl pointer-events-none whitespace-nowrap opacity-0 group-hover/drawtip:opacity-100 transition-opacity flex items-center gap-1.5 z-50">
                <span>Draw</span>
                <span className="text-[10px] text-muted font-mono">P</span>
              </div>
            </div>

            {/* Sticky Note Tool Button */}
            <button
              type="button"
              onClick={() => {
                setTool("note");
                setShowAddMenu(false);
              }}
              className={cn(
                "workflow-dock-note w-12 h-10 rounded-xl transition-all relative flex items-center justify-center",
                tool === "note"
                  ? "text-ink"
                  : "text-muted hover:text-ink"
              )}
              title="Sticky Note (N)"
              aria-label="Place sticky note"
              aria-pressed={tool === "note"}
            >
              <StickyArt tone={activeNoteTone} />
            </button>

            {/* Shapes Tool Button */}
            <button
              type="button"
              onClick={() => {
                setTool("shape");
                setShowAddMenu(false);
              }}
              className={cn(
                "w-10 h-10 rounded-xl transition-all relative flex items-center justify-center",
                tool === "shape"
                  ? "bg-hover text-ink ring-1 ring-line"
                  : "text-muted hover:text-ink hover:bg-hover/70"
              )}
              title="Shapes (R)"
              aria-label="Draw a shape"
              aria-pressed={tool === "shape"}
            >
              <ShapesArt shape={activeShapeKind} color={activeShapeColor} />
            </button>

            {/* Text Label Tool Button */}
            <button
              type="button"
              onClick={() => handleAddNode("text")}
              className="w-10 h-10 rounded-xl text-ink/85 hover:text-ink hover:bg-hover/70 transition-colors font-serif font-bold text-base leading-none flex items-center justify-center select-none"
              title="Add text label"
              aria-label="Add text label"
            >
              T
            </button>
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setShowSearchPalette(!showSearchPalette)}
              className={cn(
                "w-10 h-10 rounded-xl transition-all flex items-center justify-center",
                showSearchPalette ? "bg-hover text-ink" : "text-muted hover:text-ink hover:bg-hover/70"
              )}
              title="Search canvas nodes (Ctrl+F)"
              aria-label="Search canvas nodes"
              aria-pressed={showSearchPalette}
            >
              <Search size={19} />
            </button>

            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setShowAddMenu(!showAddMenu);
                  setNodeSearch("");
                }}
                className="workflow-add-trigger flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-ink text-app font-semibold text-xs hover:opacity-90 shadow-md transition-all active:scale-95"
                title="Add a workflow node"
                aria-label="Add a workflow node"
                aria-expanded={showAddMenu}
              >
                <Plus size={15} />
                <span>Add node</span>
              </button>

              {showAddMenu && (
                <div className="workflow-add-menu ui-dock absolute bottom-full mb-3 right-0 w-64 rounded-2xl border border-line bg-raised shadow-2xl backdrop-blur-xl p-2 z-50 flex flex-col gap-1">
                  <div className="px-2 py-1 border-b border-line flex items-center gap-1.5 mb-1">
                    <Search size={13} className="text-faint" />
                    <input
                      type="text"
                      autoFocus
                      placeholder="Search node types..."
                      value={nodeSearch}
                      onChange={(e) => setNodeSearch(e.target.value)}
                      className="bg-transparent border-none text-xs text-ink placeholder:text-faint focus:outline-none w-full"
                    />
                  </div>

                  {!effectiveSteps.some((step) => step.type === "trigger") && (!nodeSearch || "trigger node".includes(nodeSearch.toLowerCase())) && (
                    <button
                      type="button"
                      onClick={() => { handleAddNode("trigger"); setShowAddMenu(false); }}
                      className="w-full px-2.5 py-1.5 rounded-xl text-xs font-medium text-ink hover:bg-hover flex items-center gap-2.5 text-left"
                    >
                      <Zap size={15} className="text-amber-600 dark:text-amber-400 fill-amber-400" />
                      <span>Trigger Node</span>
                    </button>
                  )}
                  {(!nodeSearch || "llm step".includes(nodeSearch.toLowerCase())) && (
                    <button
                      type="button"
                      onClick={() => { handleAddNode("llm"); setShowAddMenu(false); }}
                      className="w-full px-2.5 py-1.5 rounded-xl text-xs font-medium text-ink hover:bg-hover flex items-center gap-2.5 text-left"
                    >
                      <Sparkles size={15} className="text-purple-600 dark:text-purple-400" />
                      <span>LLM Step</span>
                    </button>
                  )}
                  {(!nodeSearch || "agent step".includes(nodeSearch.toLowerCase())) && (
                    <button
                      type="button"
                      onClick={() => { handleAddNode("agent"); setShowAddMenu(false); }}
                      className="w-full px-2.5 py-1.5 rounded-xl text-xs font-medium text-ink hover:bg-hover flex items-center gap-2.5 text-left"
                    >
                      <Bot size={15} className="text-blue-600 dark:text-blue-400" />
                      <span>Agent Step</span>
                    </button>
                  )}
                  {(!nodeSearch || "condition branch".includes(nodeSearch.toLowerCase())) && (
                    <button
                      type="button"
                      onClick={() => { handleAddNode("condition"); setShowAddMenu(false); }}
                      className="w-full px-2.5 py-1.5 rounded-xl text-xs font-medium text-ink hover:bg-hover flex items-center gap-2.5 text-left"
                    >
                      <GitBranch size={15} className="text-amber-600 dark:text-amber-400" />
                      <span>Condition Branch</span>
                    </button>
                  )}
                  {(!nodeSearch || "human approval".includes(nodeSearch.toLowerCase())) && (
                    <button
                      type="button"
                      onClick={() => { handleAddNode("approval"); setShowAddMenu(false); }}
                      className="w-full px-2.5 py-1.5 rounded-xl text-xs font-medium text-ink hover:bg-hover flex items-center gap-2.5 text-left"
                    >
                      <ShieldAlert size={15} className="text-rose-600 dark:text-rose-400" />
                      <span>Human Approval</span>
                    </button>
                  )}
                  {(!nodeSearch || "sticky note".includes(nodeSearch.toLowerCase())) && (
                    <button
                      type="button"
                      onClick={() => { handleAddNode("note", activeNoteTone); setShowAddMenu(false); }}
                      className="w-full px-2.5 py-1.5 rounded-xl text-xs font-medium text-ink hover:bg-hover flex items-center gap-2.5 text-left"
                    >
                      <StickyNote size={15} className="text-amber-500" />
                      <span>Sticky note</span>
                    </button>
                  )}
                  {(!nodeSearch || "section frame shape group".includes(nodeSearch.toLowerCase())) && (
                    <button
                      type="button"
                      onClick={() => { handleAddNode("section"); setShowAddMenu(false); }}
                      className="w-full px-2.5 py-1.5 rounded-xl text-xs font-medium text-ink hover:bg-hover flex items-center gap-2.5 text-left"
                    >
                      <Layers size={15} className="text-muted" />
                      <span>Section Frame</span>
                    </button>
                  )}
                  {(!nodeSearch || "text label annotation".includes(nodeSearch.toLowerCase())) && (
                    <button
                      type="button"
                      onClick={() => { handleAddNode("text"); setShowAddMenu(false); }}
                      className="w-full px-2.5 py-1.5 rounded-xl text-xs font-medium text-ink hover:bg-hover flex items-center gap-2.5 text-left"
                    >
                      <Type size={15} className="text-muted" />
                      <span>Text Label</span>
                    </button>
                  )}
                  {(!nodeSearch || "end completion".includes(nodeSearch.toLowerCase())) && (
                    <button
                      type="button"
                      onClick={() => { handleAddNode("end"); setShowAddMenu(false); }}
                      className="w-full px-2.5 py-1.5 rounded-xl text-xs font-medium text-ink hover:bg-hover flex items-center gap-2.5 text-left"
                    >
                      <CheckCircle2 size={15} className="text-emerald-600 dark:text-emerald-400" />
                      <span>End</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Slide-over Run History Drawer */}
      {historyDrawerOpen && (
        <aside className="absolute top-14 right-0 bottom-0 w-[420px] max-w-full bg-surface/98 border-l border-line shadow-2xl z-50 flex flex-col backdrop-blur-xl animate-in slide-in-from-right duration-200">
          <div className="h-13 border-b border-line px-4 flex items-center justify-between shrink-0">
            <div className="flex items-center gap-2 font-semibold text-sm text-ink">
              <History size={16} className="text-muted" />
              <span>Workflow Runs ({runs.length})</span>
            </div>
            <button
              type="button"
              onClick={() => setHistoryDrawerOpen(false)}
              className="p-1.5 text-muted hover:text-ink rounded-lg hover:bg-hover"
            >
              <X size={16} />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-4 flex flex-col gap-3">
            {runs.length === 0 ? (
              <div className="py-12 text-center text-xs text-faint">
                <p>No runs recorded for this workflow yet.</p>
                {canRunWorkflow && (
                  <button
                    type="button"
                    onClick={openRunDialog}
                    className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-ink px-3 py-2 text-xs font-semibold text-app hover:opacity-90"
                  >
                    <Play size={12} className="fill-current" /> Run workflow
                  </button>
                )}
              </div>
            ) : (
              runs.map((r) => {
                const isSelected = activeRun?.id === r.id;
                return (
                  <div
                    key={r.id}
                    onClick={() => setSelectedRunId(r.id)}
                    className={cn(
                      "rounded-xl border p-3.5 cursor-pointer transition-all flex flex-col gap-2",
                      isSelected
                        ? "border-accent bg-raised/90 shadow-md ring-1 ring-accent/30"
                        : "border-line/80 bg-surface/60 hover:bg-hover/60 hover:border-muted/50"
                    )}
                  >
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        {r.status === "completed" && <CheckCircle2 size={14} className="text-emerald-600 dark:text-emerald-400" />}
                        {r.status === "running" && (
                          <span className="w-3.5 h-3.5 border-2 border-blue-400 border-t-transparent rounded-full animate-spin" />
                        )}
                        {r.status === "waiting_approval" && (
                          <ShieldAlert size={14} className="text-amber-600 dark:text-amber-400 animate-pulse" />
                        )}
                        {(r.status === "failed" || r.status === "cancelled") && (
                          <AlertTriangle size={14} className="text-rose-600 dark:text-rose-400" />
                        )}

                        <span className="text-xs font-semibold text-ink">Run #{r.id}</span>
                      </div>

                      <span
                        className={cn(
                          "px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider",
                          r.status === "completed"
                            ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-600 dark:text-emerald-400 border border-emerald-500/30"
                            : r.status === "running"
                            ? "bg-blue-500/15 text-blue-700 dark:text-blue-600 dark:text-blue-400 border border-blue-500/30"
                            : r.status === "waiting_approval"
                            ? "bg-amber-500/15 text-amber-700 dark:text-amber-600 dark:text-amber-400 border border-amber-500/30"
                            : "bg-rose-500/15 text-rose-700 dark:text-rose-600 dark:text-rose-400 border border-rose-500/30"
                        )}
                      >
                        {r.status}
                      </span>
                    </div>

                    <div className="text-[11px] text-faint flex items-center justify-between">
                      <span>Trigger: {r.trigger}</span>
                      <span>{new Date(r.started_at || "").toLocaleTimeString()}</span>
                    </div>
                    {isSelected && r.error && (
                      <p role="alert" className="mt-2 rounded-lg border border-rose-500/35 bg-rose-500/10 p-2.5 text-xs leading-relaxed text-rose-700 dark:text-rose-300">
                        {r.error}
                      </p>
                    )}

                    {/* Step Execution Timeline */}
                    {isSelected && (
                      <div className="mt-2 pt-3 border-t border-line flex flex-col gap-2.5">
                        <span className="text-[11px] font-semibold text-muted uppercase tracking-wider">
                          Step Execution Output
                        </span>

                        {Object.values(r.step_states || {}).length === 0 ? (
                          <span className="text-xs text-faint italic">No step outputs recorded.</span>
                        ) : (
                          Object.values(r.step_states || {}).map((st) => (
                            <div
                              key={st.id}
                              className="rounded-lg bg-inset border border-line p-2.5 flex flex-col gap-1.5"
                            >
                              <div className="flex items-center justify-between text-xs font-medium">
                                <span className="text-ink">{st.name}</span>
                                <span className="text-[10px] text-faint uppercase">{st.status}</span>
                              </div>

                              {st.output ? (
                                <div className="text-xs text-ink/85 bg-inset/80 rounded-md p-2 whitespace-pre-wrap font-sans border border-line/60 leading-relaxed max-h-48 overflow-y-auto">
                                  {st.output}
                                </div>
                              ) : st.error ? (
                                <div role="alert" className="text-xs text-rose-700 dark:text-rose-300 bg-rose-500/10 rounded-md p-2 whitespace-pre-wrap border border-rose-500/25 leading-relaxed">
                                  {st.error}
                                </div>
                              ) : st.result !== undefined ? (
                                <div className="text-xs text-muted">
                                  Result: <span className="font-semibold text-ink">{String(st.result)}</span>
                                </div>
                              ) : null}
                            </div>
                          ))
                        )}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </aside>
      )}
    </div>
  );
}

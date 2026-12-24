"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Badge } from "@/components/ui/Badge";
import { api } from "@/lib/api";
import {
  REPLAY_LABEL,
  approvalText,
  pickTurn,
  previewText,
  replayReasonText,
  statusText,
  stepTitle,
  traceSummary,
  type RunTrace,
  type TraceReplay,
  type TraceStatus,
  type TraceStep,
} from "@/lib/run-trace";
import { readRecordedRunsEnabled, subscribeRecordedRunsPrefs } from "@/lib/recorded-runs-preferences";
import { canOfferSave } from "@/lib/workflow-draft";
import { Button } from "@/components/ui/Button";
import { EmptyPanel, ErrorState, LoadingState } from "./PanelState";
import { RecordedRunsPanel } from "./RecordedRunsPanel";
import { WorkflowReview } from "./WorkflowReview";
import { cn } from "@/lib/cn";

const REPLAY_TONE: Record<TraceReplay, "success" | "accent" | "neutral" | "warning"> = {
  exact: "success",
  ai: "accent",
  skip: "neutral",
  unrecorded: "neutral",
  review: "warning",
};

const STATUS_TONE: Record<TraceStatus, "success" | "danger" | "warning" | "neutral"> = {
  ok: "success",
  failed: "danger",
  may_have_run: "warning",
  running: "neutral",
};

const REFETCH_DELAY_MS = 400;

function Preview({ label, value, chars, truncated }: { label: string; value: unknown; chars: number; truncated: boolean }) {
  const text = previewText(value);
  if (!text) return null;
  return (
    <div className="mt-2">
      <p className="text-xs font-medium text-muted">{label}</p>
      <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-inset p-2 text-xs">{text}</pre>
      {(truncated || chars > text.length) && (
        <p className="mt-1 text-xs text-muted">Shortened here: {chars.toLocaleString()} characters in all.</p>
      )}
    </div>
  );
}

function Step({ step, index }: { step: TraceStep; index: number }) {
  const reason = replayReasonText(step.replay_reason);
  const approval = approvalText(step.approval);
  return (
    <li className="rounded-card border border-line">
      <details className="group">
        <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 text-sm">
          <span className="w-6 shrink-0 text-xs text-muted tabular-nums">{index + 1}</span>
          <span className="min-w-0 flex-[1_1_100%] break-words font-medium sm:flex-[1_1_0%]">{stepTitle(step)}</span>
          <span className="flex flex-wrap items-center gap-1 pl-8 sm:pl-0">
            <Badge tone={STATUS_TONE[step.status]}>{statusText(step.status)}</Badge>
            <Badge tone={REPLAY_TONE[step.replay]}>{REPLAY_LABEL[step.replay]}</Badge>
          </span>
        </summary>
        <div className="border-t border-line px-3 py-2 text-sm">
          {reason && <p className="text-muted">{reason}</p>}
          {approval && <p className="mt-1 text-muted">{approval}.</p>}
          {step.dialect === "powershell" && (
            <p className="mt-1 text-muted">Written for PowerShell, so it only runs on Windows.</p>
          )}
          <Preview label="What it was asked to do" value={step.input} chars={step.input_chars} truncated={false} />
          <Preview label="What came back" value={step.output} chars={step.output_chars} truncated={step.output_truncated} />
        </div>
      </details>
    </li>
  );
}

// What the agent did in one turn: each tool call with its result, its approval and how a later repeat would treat it.
// Read-only. The list refreshes while the conversation changes (refreshKey), so a running turn fills in as it goes.
function TurnSteps({ threadId, agentId, refreshKey }: { threadId: number | null; agentId: number | null; refreshKey: number }) {
  const [trace, setTrace] = useState<RunTrace | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [wantedTurn, setWantedTurn] = useState<number | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const latest = useRef(0);

  const load = useCallback(async () => {
    if (threadId === null) return;
    const mine = ++latest.current;
    try {
      const next = await api.getThreadTrace(threadId, wantedTurn);
      if (mine !== latest.current) return;
      setTrace(next);
      setError(null);
    } catch (err) {
      if (mine !== latest.current) return;
      setError(err instanceof Error ? err.message : "Could not load the steps.");
    }
  }, [threadId, wantedTurn]);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), REFETCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [load, refreshKey]);

  if (threadId === null) {
    return <EmptyPanel title="No conversation yet" description="Steps appear here as the agent works." />;
  }
  if (error && !trace) return <ErrorState message={error} onRetry={() => void load()} />;
  if (!trace) return <LoadingState />;

  const shown = pickTurn(trace.turns, trace.turn_id);
  const shownTurn = trace.turns.find((turn) => turn.id === shown);
  const offer = shown !== null && canOfferSave(shownTurn?.status, trace.counts, agentId);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted" aria-live="polite">{traceSummary(trace.counts)}</p>
        {trace.turns.length > 1 && (
          <label className="flex items-center gap-2 text-xs text-muted">
            Turn
            <select
              className="rounded-md border border-line bg-surface px-2 py-1 text-sm text-ink"
              value={shown ?? ""}
              onChange={(event) => setWantedTurn(Number(event.target.value))}
            >
              {trace.turns.map((turn, i) => (
                <option key={turn.id} value={turn.id}>{`Turn ${i + 1}`}</option>
              ))}
            </select>
          </label>
        )}
      </div>
      {error && <ErrorState message={error} onRetry={() => void load()} />}
      {offer && agentId !== null && shown !== null &&
        (reviewing ? (
          <WorkflowReview agentId={agentId} threadId={trace.thread_id} turnId={shown} onClose={() => setReviewing(false)} />
        ) : (
          <div className="flex flex-col items-start gap-1.5">
            <Button size="sm" onClick={() => setReviewing(true)}>Save as recorded run</Button>
            <p className="text-xs text-muted">
              Turns the steps below into a recorded run you can repeat later. You choose which steps to keep and name it first.
              It is saved switched off. Nothing is saved until you press Save, and you can Undo.
            </p>
          </div>
        ))}
      {trace.steps.length === 0 ? (
        <EmptyPanel title="No tool steps yet" description="When the agent runs a command, writes a file or uses an app, each step shows up here." />
      ) : (
        <ol className="flex flex-col gap-2">
          {trace.steps.map((step, i) => (
            <Step key={step.seq} step={step} index={i} />
          ))}
        </ol>
      )}
      {trace.truncated && <p className="text-xs text-muted">Only the first {trace.steps.length} steps are shown.</p>}
    </div>
  );
}

const VIEWS = [
  { id: "turn", label: "This turn" },
  { id: "saved", label: "Recorded runs" },
] as const;
type View = (typeof VIEWS)[number]["id"];

function TraceBody({
  threadId,
  agentId,
  refreshKey,
  canRun,
  onRun,
}: {
  threadId: number | null;
  agentId: number | null;
  refreshKey: number;
  canRun: boolean;
  onRun: (name: string, values: Record<string, string>) => Promise<string | null>;
}) {
  const [view, setView] = useState<View>("turn");
  const enabled = useSyncExternalStore(subscribeRecordedRunsPrefs, () => readRecordedRunsEnabled(), () => false);
  // Recorded runs belong to an agent and are experimental (a device setting); otherwise there is only the turn's steps.
  if (agentId === null || !enabled) return <TurnSteps threadId={threadId} agentId={null} refreshKey={refreshKey} />;
  return (
    <div className="flex flex-col gap-3">
      <div role="group" aria-label="Steps view" className="inline-flex self-start rounded-full bg-inset p-1">
        {VIEWS.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-pressed={view === item.id}
            onClick={() => setView(item.id)}
            className={cn(
              "cursor-pointer rounded-full px-3 py-1 text-xs font-medium transition-colors",
              view === item.id ? "bg-raised text-ink shadow-xs" : "text-muted hover:text-ink",
            )}
          >
            {item.label}
          </button>
        ))}
      </div>
      {view === "turn" ? (
        <TurnSteps threadId={threadId} agentId={agentId} refreshKey={refreshKey} />
      ) : (
        <RecordedRunsPanel agentId={agentId} canRun={canRun && threadId !== null} onRun={onRun} refreshKey={refreshKey} />
      )}
    </div>
  );
}

// Keyed by the conversation, so switching conversations starts from a clean state instead of showing the old steps.
export function TracePanel({
  threadId,
  agentId = null,
  refreshKey,
  canRun = false,
  onRun = async () => "Open a conversation to run it.",
}: {
  threadId: number | null;
  agentId?: number | null;
  refreshKey: number;
  canRun?: boolean;
  onRun?: (name: string, values: Record<string, string>) => Promise<string | null>;
}) {
  return <TraceBody key={threadId ?? "none"} threadId={threadId} agentId={agentId} refreshKey={refreshKey} canRun={canRun} onRun={onRun} />;
}

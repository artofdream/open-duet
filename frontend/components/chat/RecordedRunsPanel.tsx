"use client";

import { useCallback, useEffect, useState } from "react";
import { Badge } from "@/components/ui/Badge";
import { Banner } from "@/components/ui/Banner";
import { Button } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Input } from "@/components/ui/Input";
import { Switch } from "@/components/ui/Checkbox";
import { api } from "@/lib/api";
import {
  KIND_LABEL,
  initialValues,
  provenanceText,
  resultSummary,
  runBlocker,
  runErrorText,
  valuesProblem,
  verdictText,
  verdictTone,
  type RecordedRun,
  type RecordedRunSummary,
  type RunHistoryItem,
} from "@/lib/recorded-runs";
import { REPLAY_LABEL, stepTitle } from "@/lib/run-trace";
import { EmptyPanel, ErrorState, LoadingState } from "./PanelState";

type Detail = { run: RecordedRun; history: RunHistoryItem[] };

function When({ iso }: { iso: string | null }) {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : <span className="text-xs text-muted">{date.toLocaleString()}</span>;
}

// One saved recording: switch, what it does, the values to run it with, and how earlier runs went.
function RunDetail({
  summary,
  detail,
  canRun,
  onToggle,
  onRun,
  onDelete,
  busy,
}: {
  summary: RecordedRunSummary;
  detail: Detail | null;
  canRun: boolean;
  onToggle: (enabled: boolean) => void;
  onRun: (values: Record<string, string>) => Promise<string | null>;
  onDelete: () => void;
  busy: boolean;
}) {
  const [values, setValues] = useState<Record<string, string> | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [started, setStarted] = useState(false);
  if (!detail) return <LoadingState rows={2} />;
  const { run, history } = detail;
  const current = values ?? initialValues(run.inputs);
  const blocker = runBlocker(summary, canRun, valuesProblem(run.inputs, current));
  const provenance = provenanceText(run);

  const start = async () => {
    setRunError(null);
    const error = await onRun(current);
    if (error) setRunError(error);
    else setStarted(true);
  };

  return (
    <div className="flex flex-col gap-3 border-t border-line px-3 py-3 text-sm">
      <Switch
        checked={summary.enabled}
        disabled={busy}
        onChange={(event) => onToggle(event.target.checked)}
        label={summary.enabled ? "Switched on" : "Switched off"}
        description={summary.enabled ? "You can run it from this conversation." : "It cannot run until you switch it on."}
      />
      {run.outcome && <p className="text-muted"><span className="font-medium text-ink">Result last time: </span>{run.outcome}</p>}
      {provenance && <p className="text-xs text-muted">{provenance} Steps recorded for another engine or shell are left to the agent.</p>}
      {run.warnings.map((warning) => (
        <Banner key={warning} tone="warning">{warning}</Banner>
      ))}

      <div>
        <p className="text-xs font-medium text-muted">Steps</p>
        <ol className="mt-1 flex flex-col gap-1">
          {run.steps.map((step, i) => (
            <li key={step.index} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
              <span className="w-5 shrink-0 text-muted tabular-nums">{i + 1}</span>
              <span className="min-w-0 flex-1 break-words">{stepTitle(step)}</span>
              <Badge tone={step.replay === "exact" ? "success" : step.replay === "review" ? "warning" : "accent"}>{REPLAY_LABEL[step.replay]}</Badge>
            </li>
          ))}
        </ol>
      </div>

      {run.inputs.length > 0 && (
        <div className="flex flex-col gap-2">
          <p className="text-xs font-medium text-muted">Values for this run</p>
          {run.inputs.map((input) => (
            <label key={input.name} className="flex flex-col gap-1 text-xs text-muted">
              <span><span className="font-mono text-ink">{input.name}</span> · {KIND_LABEL[input.kind] ?? input.kind}</span>
              <Input
                value={current[input.name] ?? ""}
                maxLength={2000}
                onChange={(event) => setValues({ ...current, [input.name]: event.target.value })}
              />
            </label>
          ))}
        </div>
      )}

      <div className="flex flex-col items-start gap-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="primary" disabled={blocker !== ""} onClick={() => void start()}>Run</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={onDelete}>Delete</Button>
          {blocker && <span className="text-xs text-muted">{blocker}</span>}
        </div>
        <p className="text-xs text-muted">
          The agent follows these steps in this conversation. Every action still asks for your approval as usual, and a value
          is only ever data. Afterwards the run is checked against the recording.
        </p>
        {started && <p role="status" className="text-xs text-success">Started. Watch the conversation; the result shows under Last runs.</p>}
        {runError && <p role="alert" className="text-xs text-danger">{runError}</p>}
      </div>

      <div>
        <p className="text-xs font-medium text-muted">Last runs</p>
        {history.length === 0 ? (
          <p className="mt-1 text-xs text-muted">Not run yet.</p>
        ) : (
          <ul className="mt-1 flex flex-col gap-2">
            {history.map((item) => (
              <li key={`${item.thread_id}-${item.turn_id}`} className="rounded-field border border-line px-3 py-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={verdictTone(item.verdict)}>{verdictText(item.verdict)}</Badge>
                  <When iso={item.started_at} />
                </div>
                {resultSummary(item.steps, item.extra) && <p className="mt-1 text-xs text-muted">{resultSummary(item.steps, item.extra)}</p>}
                {Object.keys(item.values).length > 0 && (
                  <p className="mt-1 break-all text-xs text-muted">
                    {Object.entries(item.values).map(([k, v]) => `${k} = ${v}`).join(", ")}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

// Everything the agent has recorded: switch each one on, run it with values, and see how earlier runs went.
// `onRun` starts the run in the open conversation and answers with an error text, or null when it started.
export function RecordedRunsPanel({
  agentId,
  canRun,
  onRun,
  refreshKey,
}: {
  agentId: number;
  canRun: boolean;
  onRun: (name: string, values: Record<string, string>) => Promise<string | null>;
  refreshKey: number;
}) {
  const [list, setList] = useState<RecordedRunSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openName, setOpenName] = useState<string | null>(null);
  const [detail, setDetail] = useState<{ name: string; value: Detail } | null>(null);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    api.listRecordedRuns(agentId).then(
      (next) => {
        if (!live) return;
        setList(next);
        setError(null);
      },
      (err) => live && setError(runErrorText(err)),
    );
    return () => {
      live = false;
    };
  }, [agentId, attempt]);

  // The open one: its steps and its last runs. A finished run changes the history, so it reloads with the conversation.
  useEffect(() => {
    if (openName === null) return;
    let live = true;
    const name = openName;
    Promise.all([api.getRecordedRun(agentId, name), api.listRecordedRunHistory(agentId, name)]).then(
      ([run, history]) => live && setDetail({ name, value: { run, history } }),
      (err) => live && setError(runErrorText(err)),
    );
    return () => {
      live = false;
    };
  }, [agentId, openName, refreshKey, attempt]);

  const toggle = useCallback(
    async (name: string, enabled: boolean) => {
      setBusy(true);
      setError(null);
      try {
        const next = await api.setRecordedRunEnabled(agentId, name, enabled);
        setList((cur) => cur?.map((item) => (item.name === name ? next : item)) ?? cur);
      } catch (err) {
        setError(runErrorText(err));
      } finally {
        setBusy(false);
      }
    },
    [agentId],
  );

  const remove = async (name: string) => {
    setBusy(true);
    setError(null);
    try {
      await api.deleteRecordedRun(agentId, name);
      setList((cur) => cur?.filter((item) => item.name !== name) ?? cur);
      setOpenName((cur) => (cur === name ? null : cur));
      setDeleting(null);
    } catch (err) {
      setError(runErrorText(err));
    } finally {
      setBusy(false);
    }
  };

  if (error && list === null) return <ErrorState message={error} onRetry={() => setAttempt((n) => n + 1)} />;
  if (list === null) return <LoadingState />;
  if (list.length === 0) {
    return (
      <EmptyPanel
        title="No recorded runs yet"
        description='After an answer that used tools, open "This turn" and press "Save as recorded run". You can then repeat it later.'
      />
    );
  }
  return (
    <div className="flex flex-col gap-2">
      {error && <ErrorState message={error} />}
      <ul className="flex flex-col gap-2">
        {list.map((item) => {
          const open = openName === item.name;
          return (
            <li key={item.name} className="rounded-card border border-line">
              <button
                type="button"
                aria-expanded={open}
                onClick={() => setOpenName(open ? null : item.name)}
                className="flex w-full cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 text-left text-sm"
              >
                <span className="min-w-0 flex-[1_1_100%] break-words font-medium sm:flex-[1_1_0%]">{item.name}</span>
                <span className="flex flex-wrap items-center gap-1">
                  <Badge tone={item.enabled ? "success" : "neutral"}>{item.enabled ? "On" : "Off"}</Badge>
                  <Badge tone={item.quality === "exact" ? "success" : "accent"}>{item.quality_label}</Badge>
                </span>
                {item.description && <span className="w-full text-xs text-muted">{item.description}</span>}
              </button>
              {open && (
                <RunDetail
                  summary={item}
                  detail={detail?.name === item.name ? detail.value : null}
                  canRun={canRun}
                  busy={busy}
                  onToggle={(enabled) => void toggle(item.name, enabled)}
                  onRun={(values) => onRun(item.name, values)}
                  onDelete={() => setDeleting(item.name)}
                />
              )}
            </li>
          );
        })}
      </ul>
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(next) => !next && setDeleting(null)}
        title={`Delete ${deleting ?? "this recorded run"}?`}
        description="The recording and its settings are removed. Conversations that used it keep their history."
        confirmLabel="Delete"
        danger
        loading={busy}
        onConfirm={() => deleting !== null && void remove(deleting)}
      />
    </div>
  );
}

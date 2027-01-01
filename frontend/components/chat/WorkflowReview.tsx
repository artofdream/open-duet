"use client";

import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/Badge";
import { Banner } from "@/components/ui/Banner";
import { Button } from "@/components/ui/Button";
import { Checkbox } from "@/components/ui/Checkbox";
import { Input, Textarea } from "@/components/ui/Input";
import { api } from "@/lib/api";
import { REPLAY_LABEL, previewText, replayReasonText, stepTitle } from "@/lib/run-trace";
import {
  DESCRIPTION_MAX,
  defaultIncluded,
  inputChoices,
  inputsInUse,
  keptSummary,
  leftOutText,
  saveCheck,
  suggestDescription,
  suggestName,
  usedInText,
  workflowErrorText,
  type SavedWorkflow,
  type WorkflowDraft,
} from "@/lib/workflow-draft";
import { ErrorState, LoadingState } from "./PanelState";

type Receipt = { name: string; revision: string; inputs: number };

// Review before saving: tick the steps to keep, name it, press Save. Nothing is saved or run until then, and a saved
// workflow is switched off. Saving rebuilds the draft on the server, so this only chooses among steps it offered.
function ReviewBody({ agentId, threadId, turnId, onClose }: { agentId: number; threadId: number; turnId: number; onClose: () => void }) {
  const [draft, setDraft] = useState<WorkflowDraft | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [included, setIncluded] = useState<number[]>([]);
  const [ticked, setTicked] = useState<string[]>([]);
  const [inputNames, setInputNames] = useState<Record<string, string>>({});
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    api.getWorkflowDraft(threadId, turnId).then(
      (next) => {
        if (!live) return;
        setDraft(next);
        setIncluded(defaultIncluded(next.steps));
        setTicked([]);
        setInputNames(Object.fromEntries(next.inputs.map((input) => [input.id, input.label])));
        setName(suggestName(next.request));
        setDescription(suggestDescription(next.request));
        setLoadError(null);
      },
      (err) => live && setLoadError(workflowErrorText(err)),
    );
    return () => {
      live = false;
    };
  }, [threadId, turnId, attempt]);

  const save = async () => {
    if (!draft) return;
    setBusy(true);
    setError(null);
    try {
      const saved: SavedWorkflow = await api.saveWorkflow(agentId, name, {
        thread_id: threadId,
        turn_id: turnId,
        description: description.trim(),
        included,
        inputs: inputChoices(draft.inputs, inputNames, ticked, included),
        reviewed: true,
      });
      setReceipt({ name: saved.name, revision: saved.revision, inputs: saved.inputs.length });
    } catch (err) {
      setError(workflowErrorText(err));
    } finally {
      setBusy(false);
    }
  };

  const undo = async () => {
    if (!receipt) return;
    setBusy(true);
    setError(null);
    try {
      await api.undoWorkflow(agentId, receipt.name, receipt.revision);
      setReceipt(null);
    } catch (err) {
      setError(workflowErrorText(err));
    } finally {
      setBusy(false);
    }
  };

  if (receipt) {
    return (
      <div className="flex flex-col gap-2 rounded-card border border-line p-3">
        <Banner tone="success" title={`Recorded run saved: ${receipt.name}`}>
          {receipt.inputs > 0 ? `It has ${receipt.inputs} input${receipt.inputs === 1 ? "" : "s"}. ` : ""}
          It is switched off, so it cannot run until you switch it on. Undo removes it if you have not changed it.
        </Banner>
        {error && <p role="alert" className="text-xs text-danger">{error}</p>}
        <div className="flex gap-2">
          <Button size="sm" disabled={busy} onClick={() => void undo()}>Undo save</Button>
          <Button size="sm" variant="ghost" onClick={onClose}>Done</Button>
        </div>
      </div>
    );
  }
  if (loadError && !draft) return <ErrorState message={loadError} onRetry={() => setAttempt((n) => n + 1)} />;
  if (!draft) return <LoadingState rows={2} />;

  const choices = inputChoices(draft.inputs, inputNames, ticked, included);
  const check = saveCheck(name, description, included, choices);
  const offeredInputs = inputsInUse(draft.inputs, included);
  const leftOut = leftOutText(draft.left_out);
  const toggle = (index: number) =>
    setIncluded((current) => (current.includes(index) ? current.filter((i) => i !== index) : [...current, index].sort((a, b) => a - b)));

  return (
    <div className="flex flex-col gap-3 rounded-card border border-line p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium">Save as recorded run</p>
        <Badge tone={included.length > 0 && keptSummary(draft.steps, included).startsWith("Repeats") ? "success" : "accent"}>
          {keptSummary(draft.steps, included)}
        </Badge>
      </div>
      {draft.outcome && <p className="text-sm text-muted"><span className="font-medium text-ink">Outcome: </span>{draft.outcome}</p>}
      <div className="flex flex-col gap-2">
        <p className="text-sm font-medium">Inputs</p>
        {offeredInputs.length === 0 ? (
          <p className="text-xs text-muted">
            None found. A value you typed in your request is offered here only when a step used it exactly as you typed it.
            Without inputs, every repeat uses the values from this run.
          </p>
        ) : (
          <>
            <p className="text-xs text-muted">
              These values from your request were used as typed. Tick one to make it a blank that is filled in each time
              the recorded run is repeated; today&apos;s value is kept as the example. Unticked values stay fixed.
            </p>
            <ul className="flex flex-col gap-2">
              {offeredInputs.map((input) => {
                const on = ticked.includes(input.id);
                return (
                  <li key={input.id} className="rounded-field border border-line px-3 py-2">
                    <Checkbox
                      checked={on}
                      onChange={() => setTicked((cur) => (on ? cur.filter((id) => id !== input.id) : [...cur, input.id]))}
                      label={<span className="font-mono text-xs break-all">{input.example}</span>}
                      description={`${input.kind === "url" ? "A link" : input.kind === "file" ? "A file name" : "A quoted text"}, used in ${usedInText(input.steps, included)}`}
                    />
                    {on && (
                      <label className="mt-2 flex items-center gap-2 pl-6 text-xs text-muted">
                        Blank name
                        <Input
                          className="max-w-48 font-mono"
                          value={inputNames[input.id] ?? input.label}
                          maxLength={32}
                          onChange={(e) => setInputNames((cur) => ({ ...cur, [input.id]: e.target.value }))}
                        />
                      </label>
                    )}
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </div>
      {leftOut && <p className="text-xs text-muted">{leftOut}</p>}
      {draft.warnings.map((warning) => (
        <Banner key={warning} tone="warning">{warning}</Banner>
      ))}
      {draft.dialects.includes("powershell") && (
        <p className="text-xs text-muted">Some steps are written for PowerShell and recorded on {draft.host_os}.</p>
      )}
      <ul className="flex flex-col gap-2">
        {draft.steps.map((step) => {
          const reason = replayReasonText(step.replay_reason);
          const input = previewText(step.input);
          return (
            <li key={step.index} className="rounded-field border border-line px-3 py-2">
              <Checkbox
                checked={included.includes(step.index)}
                onChange={() => toggle(step.index)}
                label={
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="font-medium break-words">{stepTitle(step)}</span>
                    <Badge tone={step.replay === "exact" ? "success" : step.replay === "review" ? "warning" : "accent"}>
                      {REPLAY_LABEL[step.replay]}
                    </Badge>
                  </span>
                }
                description={reason || undefined}
              />
              {input && (
                <details className="mt-1 pl-6">
                  <summary className="cursor-pointer text-xs text-muted">What will be repeated</summary>
                  <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md bg-inset p-2 text-xs">{input}</pre>
                </details>
              )}
            </li>
          );
        })}
      </ul>
      <label className="flex flex-col gap-1 text-xs text-muted">
        Name
        <Input value={name} maxLength={48} onChange={(e) => setName(e.target.value)} aria-invalid={name !== "" && !saveCheck(name, "x", [0]).ok} />
      </label>
      <label className="flex flex-col gap-1 text-xs text-muted">
        Description
        <Textarea rows={2} value={description} maxLength={DESCRIPTION_MAX} onChange={(e) => setDescription(e.target.value)} />
      </label>
      <p className="text-xs text-muted">
        Saved switched off. Every step asks for approval again when it is repeated; saving grants no permission.
      </p>
      {error && <p role="alert" className="text-xs text-danger">{error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="primary" loading={busy} disabled={!check.ok || busy} onClick={() => void save()}>Save recorded run</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
        {!check.ok && <span className="text-xs text-muted">{check.reason}</span>}
      </div>
    </div>
  );
}

// Keyed by conversation and turn, so choosing another turn starts a fresh review.
export function WorkflowReview(props: { agentId: number; threadId: number; turnId: number; onClose: () => void }) {
  return <ReviewBody key={`${props.threadId}:${props.turnId}`} {...props} />;
}

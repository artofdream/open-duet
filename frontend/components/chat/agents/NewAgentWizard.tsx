"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/Button";
import { TemplateAppChoice } from "@/components/chat/TemplatesGallery";
import { EngineModelFields } from "@/components/chat/EngineModelFields";
import { api, type AgentDraft, type ApprovalMode, type Engine } from "@/lib/api";
import { supportsConnectedApps, type ComposioAccount } from "@/lib/connected-apps";
import { accessChoicesFor, accessValue, fallbackFields, fieldsFromDraft, wizardTemplates, type WizardFields } from "@/lib/new-agent-flow";
import { uniqueAgentName, type AgentTemplate } from "@/lib/templates";

const FIELD = "w-full rounded-field border border-line bg-raised px-3 py-2 text-sm text-ink placeholder:text-muted";

export type DescribeResult =
  | { kind: "template"; template: AgentTemplate }
  | { kind: "draft"; fields: WizardFields; source: AgentDraft["source"] };

// Step 1 of the two-step New agent flow: describe the job, or pick a template. Nothing is created here.
export function DescribeStep({
  provider,
  takenNames,
  onCancel,
  onBlank,
  onContinue,
}: {
  provider: string;
  takenNames: string[];
  onCancel: () => void;
  onBlank: () => void;
  onContinue: (result: DescribeResult) => void;
}) {
  const [description, setDescription] = useState("");
  const [templates, setTemplates] = useState<AgentTemplate[]>([]);
  const [chosen, setChosen] = useState<AgentTemplate | null>(null);
  const [drafting, setDrafting] = useState(false);

  useEffect(() => {
    let live = true;
    api.listTemplates().then((catalog) => { if (live) setTemplates(wizardTemplates(catalog.templates)); }, () => {});
    return () => { live = false; };
  }, []);

  const typed = description.trim() !== "";

  const next = async () => {
    if (chosen) return onContinue({ kind: "template", template: chosen });
    setDrafting(true);
    let result: DescribeResult;
    try {
      const draft = await api.draftAgent(description.trim(), provider);
      result = { kind: "draft", fields: fieldsFromDraft({ ...draft, name: uniqueAgentName(draft.name, takenNames) }, description), source: draft.source };
    } catch {
      result = { kind: "draft", fields: fallbackFields(description), source: "fallback" };
    }
    setDrafting(false);
    onContinue(result);
  };

  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-base font-semibold text-ink">What should your agent do?</h3>
        <p className="mt-1 text-sm text-muted">Describe it in a sentence or two. We will set up the rest; you can change anything later.</p>
      </div>
      <label className="block text-xs text-muted">
        Describe your agent
        <textarea
          autoFocus
          rows={3}
          value={description}
          disabled={drafting}
          maxLength={1000}
          onChange={(event) => { setDescription(event.target.value); if (chosen) setChosen(null); }}
          placeholder="Review my pull requests before merge. Flag bugs, missing tests and unclear naming."
          className={`${FIELD} mt-1`}
        />
      </label>
      {templates.length > 0 && (
        <fieldset className="space-y-2">
          <legend className="text-xs font-medium text-muted">Or start from a template</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            {templates.map((template) => (
              <button
                key={template.id}
                type="button"
                aria-pressed={chosen?.id === template.id}
                disabled={drafting}
                onClick={() => { const off = chosen?.id === template.id; setChosen(off ? null : template); setDescription(off ? "" : template.description); }}
                className={`rounded-field border p-3 text-left text-sm transition-colors hover:bg-hover disabled:opacity-60 ${chosen?.id === template.id ? "border-accent bg-accent/5" : "border-line"}`}
              >
                <span className="block font-medium text-ink">{template.name}</span>
                <span className="mt-0.5 block text-xs font-medium text-muted">{template.role}</span>
                <span className="mt-1 line-clamp-3 text-xs leading-relaxed text-muted">{template.description}</span>
              </button>
            ))}
          </div>
        </fieldset>
      )}
      {drafting && <p role="status" className="text-xs text-muted">Writing a first draft…</p>}
      {/* Stays in view while the dialog scrolls; the negative offsets cancel the dialog body's padding. */}
      <div className="sticky -bottom-4 -mx-5 -mb-4 flex items-center justify-between gap-3 border-t border-line bg-raised px-5 py-3">
        <button type="button" className="text-sm text-accent underline underline-offset-4 disabled:opacity-50" disabled={drafting} onClick={onBlank}>
          Start blank instead
        </button>
        <div className="flex items-center gap-2">
          <Button onClick={onCancel} disabled={drafting}>Cancel</Button>
          <Button variant="primary" disabled={(!typed && !chosen) || drafting} loading={drafting} onClick={() => void next()}>Continue →</Button>
        </div>
      </div>
    </div>
  );
}

// Step 2: name, instructions, how much it may do without asking, model. It reads and writes the same draft as the
// full settings, so "Advanced settings" shows every other setting for this one agent and nothing is entered twice.
export function ReviewStep({
  draft,
  note,
  engines,
  admin,
  appAccounts,
  templateApp,
  useApp,
  busy,
  error,
  onChange,
  onEngine,
  onUseApp,
  onBack,
  onAdvanced,
  onCreate,
}: {
  draft: { name: string; instructions: string; approval_mode: ApprovalMode; provider: string; model: string | null; effort: string | null };
  note: string;
  engines: Engine[];
  admin: boolean;
  appAccounts: ComposioAccount[] | null;
  templateApp: string | null;
  useApp: boolean;
  busy: boolean;
  error: string | null;
  onChange: (change: { name?: string; instructions?: string; approval_mode?: ApprovalMode }) => void;
  onEngine: (provider: string, model: string | null, effort: string | null) => void;
  onUseApp: (use: boolean) => void;
  onBack: () => void;
  onAdvanced: () => void;
  onCreate: () => void;
}) {
  const choices = accessChoicesFor(draft.provider, admin);
  const mode = accessValue(draft.approval_mode, choices);
  const showApp = templateApp && admin && supportsConnectedApps(draft.provider);
  return (
    <div className="space-y-4">
      <label className="block text-xs text-muted">
        Name
        <input autoFocus value={draft.name} maxLength={80} disabled={busy} onChange={(event) => onChange({ name: event.target.value })} className={`${FIELD} mt-1`} />
      </label>
      <label className="block text-xs text-muted">
        <span className="flex items-baseline justify-between gap-2"><span>Instructions</span><span>{note}</span></span>
        <textarea value={draft.instructions} rows={7} disabled={busy} onChange={(event) => onChange({ instructions: event.target.value })} className={`${FIELD} mt-1`} />
      </label>
      <fieldset className="space-y-2">
        <legend className="text-xs font-medium text-muted">How much can it do without asking you?</legend>
        <div role="radiogroup" className="grid gap-2 sm:grid-cols-3">
          {choices.map((choice) => (
            <label key={choice.value} className={`flex cursor-pointer flex-col gap-1 rounded-field border p-3 text-sm ${mode === choice.value ? "border-accent bg-accent/5" : "border-line hover:bg-hover"}`}>
              <span className="flex items-center gap-2 font-medium text-ink">
                <input type="radio" name="new-agent-access" checked={mode === choice.value} disabled={busy} onChange={() => onChange({ approval_mode: choice.value })} />
                {choice.label}
              </span>
              <span className="text-xs text-muted">{choice.description}</span>
              {choice.recommended && <span className="w-fit rounded bg-accent/10 px-1.5 py-0.5 text-[11px] font-medium text-accent">Recommended</span>}
            </label>
          ))}
        </div>
      </fieldset>
      <EngineModelFields engines={engines} provider={draft.provider} model={draft.model} effort={draft.effort} disabled={busy} onChange={(provider, model, effort) => onEngine(provider, model, effort ?? null)} />
      {showApp && templateApp && <TemplateAppChoice app={templateApp} accounts={appAccounts} use={useApp} disabled={busy} onChange={onUseApp} />}
      <button type="button" disabled={busy} onClick={onAdvanced} className="w-full rounded-field border border-dashed border-line px-3 py-2 text-left text-sm text-muted hover:bg-hover disabled:opacity-50">
        <span className="font-medium text-ink">Advanced settings</span> (optional) · every other setting: tools, notes, workspace, models, team lead, self-check ›
      </button>
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      <div className="flex items-center justify-between gap-3 pt-1">
        <Button disabled={busy} onClick={onBack}>Back</Button>
        <div className="flex items-center gap-3">
          <span className="text-xs text-muted">You can change any of this later</span>
          <Button variant="primary" loading={busy} disabled={draft.name.trim() === ""} onClick={onCreate}>Create agent</Button>
        </div>
      </div>
    </div>
  );
}

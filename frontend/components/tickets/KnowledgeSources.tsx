"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { api, ApiError } from "@/lib/api";
import {
  parseNames, parseTicketSettings, REFERENCE_HELP, REFERENCE_MAX, referenceSourcesText, referenceSourceText, savedAnswersText, type TicketSettings,
} from "@/lib/support-tickets";

const BUTTON = "cursor-pointer rounded-field border border-line px-2.5 py-1 text-xs font-medium hover:bg-hover disabled:cursor-not-allowed disabled:opacity-60";
const FIELD = "rounded-field border border-line bg-surface px-2 py-1";

// What the agent may look answers up in: the saved answers it can read and the GitHub repositories the owner chose (added here or in the chat).
export function KnowledgeSources({ agentId, settings, savedAnswers, onSettings }: {
  agentId: number; settings: TicketSettings; savedAnswers: string[] | null; onSettings: (s: TicketSettings) => void;
}) {
  const [repo, setRepo] = useState("");
  const [folder, setFolder] = useState("");
  const [repos, setRepos] = useState<string[]>([]);
  const [asked, setAsked] = useState(false);   // the repository list is read from GitHub only once the owner goes to type
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const full = settings.reference_sources.length >= REFERENCE_MAX;

  useEffect(() => {
    if (!asked) return;
    let alive = true;
    api.getTicketReferenceRepositories(agentId).then((raw) => {
      if (!alive) return;
      setRepos(parseNames(raw.repositories));
      setNote(raw.error);
    }, () => {});
    return () => { alive = false; };
  }, [agentId, asked]);

  const change = async (call: () => Promise<unknown>, done?: () => void) => {
    setBusy(true); setNote(null);
    try {
      const s = parseTicketSettings(await call());
      if (s) onSettings(s);
      done?.();
    } catch (err) {
      setNote(err instanceof ApiError || err instanceof Error ? err.message : "That could not be saved.");
    } finally { setBusy(false); }
  };
  const add = () => {
    if (!repo.trim()) return;
    void change(() => api.addTicketReferenceSource(agentId, repo.trim(), folder.trim() || null), () => { setRepo(""); setFolder(""); });
  };

  return (
    <section aria-label="Knowledge sources" className="space-y-1">
      <p className="font-medium">Knowledge sources</p>
      {savedAnswers !== null && (
        <p className="text-muted">{savedAnswersText(savedAnswers.length)} <Link href="/knowledge-base" className="font-medium text-accent hover:underline">Manage saved answers</Link></p>
      )}
      <p className="text-muted">{REFERENCE_HELP}</p>
      <p className="text-muted" aria-live="polite">{referenceSourcesText(settings.reference_sources)}</p>
      {settings.reference_sources.length > 0 && (
        <ul className="space-y-1" aria-label="Reference sources">
          {settings.reference_sources.map((s) => (
            <li key={`${s.repo}|${s.path ?? ""}`} className="flex items-center justify-between gap-2"><span className="truncate">{referenceSourceText(s)}</span>
              <button type="button" className={BUTTON} disabled={busy} onClick={() => void change(() => api.removeTicketReferenceSource(agentId, s.repo, s.path))}>Remove</button></li>
          ))}
        </ul>
      )}
      {!full && (
        <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); add(); }}>
          <input aria-label="GitHub repository" className={`${FIELD} min-w-0 flex-1`} list={`reference-repos-${agentId}`} maxLength={200} placeholder="owner/repository"
            value={repo} onFocus={() => setAsked(true)} onChange={(e) => setRepo(e.target.value)} />
          <datalist id={`reference-repos-${agentId}`}>{repos.map((name) => <option key={name} value={name} />)}</datalist>
          <input aria-label="Folder (optional)" className={`${FIELD} w-36`} maxLength={200} placeholder="Folder, e.g. docs" value={folder} onChange={(e) => setFolder(e.target.value)} />
          <button type="submit" className={BUTTON} disabled={busy || !repo.trim()}>Add</button>
        </form>
      )}
      {note && <p role="status" className="text-muted">{note}</p>}
    </section>
  );
}

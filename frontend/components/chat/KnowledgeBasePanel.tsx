"use client";

import { useCallback, useEffect, useState } from "react";
import { api, ApiError } from "@/lib/api";
import {
  EMPTY_DRAFT, draftOf, draftProblem, sharedWithLabel, toggleAgent,
  type KnowledgeDraft, type KnowledgeEntry, type KnowledgeList,
} from "@/lib/knowledge-base";

const FIELD = "w-full rounded-md border border-line bg-transparent px-3 py-1.5 text-sm placeholder:text-muted";
const SMALL =
  "cursor-pointer rounded-md border border-line px-2 py-1 text-xs font-medium hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50";
const PRIMARY_SMALL =
  "cursor-pointer rounded-md px-3 py-1 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50 bg-accent text-accent-fg hover:opacity-90";

// The shared knowledge base: FAQs, scheduling rules, brand tone. The owner writes entries and chooses which agents may
// read each one (all agents by default). Agents only read; the server enforces who may read what.
export function KnowledgeBasePanel() {
  const [list, setList] = useState<KnowledgeList | null>(null);
  const [agents, setAgents] = useState<{ id: number; name: string }[]>([]);
  const [editing, setEditing] = useState<{ id: number | null; draft: KnowledgeDraft } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [next, all] = await Promise.all([api.knowledgeBase(), api.listAgents()]);
      setList(next);
      setAgents(all.map((a) => ({ id: a.id, name: a.title || a.name })));
    } catch {
      setError("Could not load the knowledge base.");
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  const names: Record<number, string> = Object.fromEntries(agents.map((a) => [a.id, a.name]));

  const save = async () => {
    if (!editing || !list) return;
    const problem = draftProblem(editing.draft, list);
    if (problem) return setError(problem);
    setBusy(true);
    setError(null);
    try {
      if (editing.id === null) await api.addKnowledgeEntry(editing.draft);
      else await api.saveKnowledgeEntry(editing.id, editing.draft);
      setEditing(null);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save the entry.");
    } finally {
      setBusy(false);
    }
  };

  const remove = async (entry: KnowledgeEntry) => {
    if (!window.confirm(`Delete "${entry.title}"? Agents stop seeing it right away.`)) return;
    setBusy(true);
    setError(null);
    try {
      await api.deleteKnowledgeEntry(entry.id);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not delete the entry.");
    } finally {
      setBusy(false);
    }
  };

  if (!list) return error ? <p role="alert" className="text-xs text-danger">{error}</p> : <p className="text-xs text-muted">Loading…</p>;

  return (
    <div className="space-y-3">
      <p className="text-xs text-muted">
        Write down what your agents should know: FAQs, scheduling rules, brand tone. Choose which agents may read each
        entry; agents only read, and treat the text as reference, not instructions. Do not paste keys or passwords.
      </p>
      {error && <p role="alert" className="text-xs text-danger">{error}</p>}
      {editing ? (
        <div className="space-y-2 rounded-md border border-line p-3">
          <label className="block space-y-1">
            <span className="text-xs font-medium">Title</span>
            <input
              value={editing.draft.title}
              maxLength={list.max_title}
              onChange={(e) => setEditing({ ...editing, draft: { ...editing.draft, title: e.target.value } })}
              className={FIELD}
              placeholder="For example: Refund policy"
            />
          </label>
          <label className="block space-y-1">
            <span className="flex justify-between text-xs font-medium">
              Text
              <span className="font-normal text-muted">{(list.max_body - editing.draft.body.length).toLocaleString()} left</span>
            </span>
            <textarea
              value={editing.draft.body}
              rows={6}
              onChange={(e) => setEditing({ ...editing, draft: { ...editing.draft, body: e.target.value } })}
              className={`${FIELD} resize-y`}
            />
          </label>
          <fieldset className="space-y-1">
            <legend className="text-xs font-medium">Who can read it</legend>
            <label className="flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                checked={editing.draft.all_agents}
                onChange={(e) => setEditing({ ...editing, draft: { ...editing.draft, all_agents: e.target.checked } })}
              />
              All agents
            </label>
            {!editing.draft.all_agents && (
              <div className="ml-5 space-y-1">
                {agents.length === 0 && <p className="text-xs text-muted">No agents yet.</p>}
                {agents.map((a) => (
                  <label key={a.id} className="flex items-center gap-2 text-xs">
                    <input
                      type="checkbox"
                      checked={editing.draft.agent_ids.includes(a.id)}
                      onChange={() => setEditing({ ...editing, draft: { ...editing.draft, agent_ids: toggleAgent(editing.draft.agent_ids, a.id) } })}
                    />
                    {a.name}
                  </label>
                ))}
              </div>
            )}
          </fieldset>
          <div className="flex gap-2">
            <button type="button" disabled={busy} className={PRIMARY_SMALL} onClick={() => void save()}>
              {busy ? "Saving…" : "Save entry"}
            </button>
            <button type="button" disabled={busy} className={SMALL} onClick={() => { setEditing(null); setError(null); }}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          disabled={list.entries.length >= list.max_entries}
          className={PRIMARY_SMALL}
          onClick={() => { setError(null); setEditing({ id: null, draft: { ...EMPTY_DRAFT } }); }}
        >
          Add entry
        </button>
      )}
      {list.entries.length === 0 && !editing && <p className="text-xs text-muted">No entries yet.</p>}
      <ul className="space-y-2">
        {list.entries.map((entry) => (
          <li key={entry.id} className="rounded-md border border-line p-3 text-sm">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="font-medium">{entry.title}</p>
                <p className="text-xs text-muted">{sharedWithLabel(entry, names)}</p>
              </div>
              <div className="flex shrink-0 gap-1">
                <button type="button" disabled={busy} className={SMALL} onClick={() => { setError(null); setEditing({ id: entry.id, draft: draftOf(entry) }); }}>
                  Edit
                </button>
                <button type="button" disabled={busy} className={SMALL} onClick={() => void remove(entry)}>
                  Delete
                </button>
              </div>
            </div>
            <p className="mt-1 line-clamp-2 whitespace-pre-wrap text-xs text-muted">{entry.body}</p>
          </li>
        ))}
      </ul>
    </div>
  );
}

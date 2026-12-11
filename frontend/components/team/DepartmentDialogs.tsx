"use client";

import { useEffect, useState } from "react";
import { ApiError, type Engine } from "@/lib/api";
import {
  collaboration,
  type DepartmentCoordination,
  type DepartmentDefaults,
  type DepartmentMetaSnapshot,
} from "@/lib/collaboration";
import type { TeamMapAgentLike } from "@/lib/team-map";
import { EngineModelFields } from "@/components/chat/EngineModelFields";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { Switch } from "@/components/ui/Switch";

export function DepartmentBriefDialog({
  section,
  initialBrief,
  onSaved,
  onClose,
}: {
  section: string;
  initialBrief: string;
  onSaved: (meta: DepartmentMetaSnapshot) => void;
  onClose: () => void;
}) {
  const [text, setText] = useState(initialBrief);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const bytes = new TextEncoder().encode(text).length;

  const label = section || "General";

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const updated = await collaboration.saveDepartmentBrief(section, text);
      onSaved(updated);
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save shared instructions.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`${label} shared instructions`}
      description="Shared instructions shown to every agent in this department at the start of each turn."
      size="md"
      footer={
        <>
          <Button onClick={onClose} disabled={saving}>Cancel</Button>
          <Button variant="primary" loading={saving} disabled={bytes > 24000} onClick={() => void save()}>
            Save shared instructions
          </Button>
        </>
      }
    >
      <div className="space-y-2">
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={7}
          placeholder="Shared instructions, conventions, and context for every agent here..."
          className="w-full rounded-field border border-line bg-surface p-3 text-sm text-ink outline-none focus:border-accent"
        />
        <div className="flex items-center justify-between text-xs text-muted">
          <span>{error ? <span className="text-danger">{error}</span> : "Plain context shared across this department"}</span>
          <span className={bytes > 24000 ? "text-danger" : undefined}>{bytes.toLocaleString()} / 24,000 bytes</span>
        </div>
      </div>
    </Dialog>
  );
}

export function DepartmentDefaultsDialog({
  section,
  engines,
  initialDefaults,
  onSaved,
  onClose,
}: {
  section: string;
  engines: Engine[];
  initialDefaults: DepartmentDefaults | undefined;
  onSaved: (meta: DepartmentMetaSnapshot) => void;
  onClose: () => void;
}) {
  const [provider, setProvider] = useState(initialDefaults?.provider ?? "");
  const [model, setModel] = useState<string | null>(initialDefaults?.model ?? null);
  const [effort, setEffort] = useState<string | null>(initialDefaults?.effort ?? null);
  const [approvalMode, setApprovalMode] = useState(initialDefaults?.approval_mode ?? "");
  const [soul, setSoul] = useState(initialDefaults?.soul ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const payload: DepartmentDefaults = {};
      if (provider.trim()) {
        payload.provider = provider.trim();
        if (model?.trim()) payload.model = model.trim();
        if (effort?.trim()) payload.effort = effort.trim();
      }
      if (approvalMode.trim()) payload.approval_mode = approvalMode.trim();
      if (soul.trim()) payload.soul = soul.trim();
      const updated = await collaboration.saveDepartmentDefaults(
        section,
        Object.keys(payload).length > 0 ? payload : null,
      );
      onSaved(updated);
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save defaults.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`${section} defaults`}
      description="Engine, model, approval policy, and starter instructions applied when creating new agents in this department."
      size="md"
      footer={
        <>
          <Button onClick={onClose} disabled={saving}>Cancel</Button>
          <Button variant="primary" loading={saving} onClick={() => void save()}>
            Save defaults
          </Button>
        </>
      }
    >
      <div className="space-y-4 text-sm">
        <label className="block space-y-1">
          <span className="text-xs font-medium text-muted">Engine scope</span>
          <select
            value={provider ? "custom" : ""}
            onChange={(e) => {
              if (!e.target.value) {
                setProvider("");
                setModel(null);
                setEffort(null);
              } else {
                const firstAvail = engines.find((eng) => eng.available) ?? engines[0];
                setProvider(firstAvail?.id ?? "claude");
                setModel(null);
                setEffort(null);
              }
            }}
            className="w-full rounded-field border border-line bg-surface px-3 py-2 text-xs text-ink outline-none focus:border-accent"
          >
            <option value="">Use workspace default engine</option>
            <option value="custom">Specify department engine &amp; model</option>
          </select>
        </label>

        {provider && engines.length > 0 && (
          <div className="rounded-xl border border-line/80 bg-inset/25 p-3">
            <EngineModelFields
              engines={engines}
              provider={provider}
              model={model}
              effort={effort}
              disabled={saving}
              onChange={(nextProvider, nextModel, nextEffort) => {
                setProvider(nextProvider);
                setModel(nextModel);
                setEffort(nextEffort ?? null);
              }}
            />
          </div>
        )}

        <label className="block space-y-1">
          <span className="text-xs font-medium text-muted">Approval policy</span>
          <select
            value={approvalMode}
            onChange={(e) => setApprovalMode(e.target.value)}
            className="w-full rounded-field border border-line bg-surface px-3 py-2 text-xs text-ink outline-none focus:border-accent"
          >
            <option value="">Workspace default</option>
            <option value="ask">Ask first</option>
            <option value="accept_edits">Accept file edits</option>
            <option value="plan">Plan only</option>
          </select>
        </label>

        <label className="block space-y-1">
          <span className="text-xs font-medium text-muted">Starter instructions (Soul)</span>
          <textarea
            rows={4}
            value={soul}
            onChange={(e) => setSoul(e.target.value)}
            placeholder="Optional instructions prefilled for new specialists in this department..."
            className="w-full rounded-field border border-line bg-surface p-3 font-mono text-xs text-ink outline-none focus:border-accent"
          />
        </label>

        {error && <p className="text-xs text-danger">{error}</p>}
      </div>
    </Dialog>
  );
}

export function DepartmentMemoryDialog({
  section,
  onClose,
}: {
  section: string;
  onClose: () => void;
}) {
  const [text, setText] = useState("");
  const [memoryKey, setMemoryKey] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void collaboration
      .departmentMemory(section)
      .then((res) => {
        if (!active) return;
        setText(res.text);
        setMemoryKey(res.memory_key);
        setUpdatedAt(res.updated_at);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof ApiError ? err.message : "Could not load department memory.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [section]);

  const bytes = new TextEncoder().encode(text).length;

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const saved = await collaboration.saveDepartmentMemory(section, text);
      setText(saved.text);
      setMemoryKey(saved.memory_key);
      setUpdatedAt(saved.updated_at);
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save department memory.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !saving && onClose()}
      title={`${section || "General"} department memory`}
      description="Shared facts, decisions, and team notes remembered by every agent in this department."
      size="md"
      footer={
        <>
          <Button onClick={onClose} disabled={saving}>Cancel</Button>
          <Button variant="primary" loading={saving} disabled={loading || bytes > 24000} onClick={() => void save()}>
            Save memory
          </Button>
        </>
      }
    >
      <div className="space-y-2">
        {loading ? (
          <div className="flex h-44 items-center justify-center text-xs text-muted">Loading department notes...</div>
        ) : (
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={8}
            placeholder="- Shared terminology, repositories, key contacts, or recurring decisions..."
            className="w-full rounded-field border border-line bg-surface p-3 font-mono text-xs text-ink outline-none focus:border-accent"
          />
        )}
        <div className="flex items-center justify-between gap-2 text-[11px] text-muted">
          <span className="truncate">
            {error ? (
              <span className="text-danger">{error}</span>
            ) : updatedAt ? (
              `Saved · ${memoryKey ?? ""}`
            ) : (
              "Secrets are automatically redacted before saving."
            )}
          </span>
          <span className={bytes > 24000 ? "shrink-0 text-danger" : "shrink-0"}>
            {bytes.toLocaleString()} / 24,000 bytes
          </span>
        </div>
      </div>
    </Dialog>
  );
}

export function CoordinationDialog({
  sections,
  initial,
  onSaved,
  onClose,
}: {
  sections: string[];
  initial: DepartmentCoordination;
  onSaved: (meta: DepartmentMetaSnapshot) => void;
  onClose: () => void;
}) {
  const [enabled, setEnabled] = useState(initial.enabled);
  const [mode, setMode] = useState<"all" | "chiefs">(initial.mode);
  const [links, setLinks] = useState<Array<[string, string]>>(initial.links);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pairs = (() => {
    const out: Array<[string, string]> = [];
    for (let i = 0; i < sections.length; i++) {
      for (let j = i + 1; j < sections.length; j++) {
        const a = sections[i]!;
        const b = sections[j]!;
        out.push(a < b ? [a, b] : [b, a]);
      }
    }
    return out;
  })();

  const hasPair = (pair: [string, string]) =>
    links.some((l) => (l[0] === pair[0] && l[1] === pair[1]) || (l[0] === pair[1] && l[1] === pair[0]));

  const togglePair = (pair: [string, string]) => {
    setLinks((prev) =>
      hasPair(pair)
        ? prev.filter((l) => !((l[0] === pair[0] && l[1] === pair[1]) || (l[0] === pair[1] && l[1] === pair[0])))
        : [...prev, pair],
    );
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const updated = await collaboration.saveCoordination({ enabled, mode, links });
      onSaved(updated);
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save coordination policy.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Cross-department coordination"
      description="Control how agents across named departments discover and collaborate with one another."
      size="md"
      footer={
        <>
          <Button onClick={onClose} disabled={saving}>Cancel</Button>
          <Button variant="primary" loading={saving} onClick={() => void save()}>
            Save policy
          </Button>
        </>
      }
    >
      <div className="space-y-4 text-sm">
        <div className="flex items-center justify-between rounded-xl border border-line bg-surface p-3">
          <div>
            <p className="font-medium text-ink">Enable cross-department links</p>
            <p className="text-xs text-muted">Expose linked department peers inside turn system prompts.</p>
          </div>
          <Switch checked={enabled} onChange={() => setEnabled((v) => !v)} aria-label="Enable coordination" />
        </div>

        <div className="space-y-1.5">
          <p className="text-xs font-medium text-muted">Who can coordinate across departments</p>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setMode("all")}
              className={`rounded-xl border px-3 py-2 text-left text-xs ${
                mode === "all" ? "border-accent bg-accent/10 text-ink" : "border-line bg-surface text-muted"
              }`}
            >
              <span className="block font-semibold">All agents</span>
              Any specialist in linked departments
            </button>
            <button
              type="button"
              onClick={() => setMode("chiefs")}
              className={`rounded-xl border px-3 py-2 text-left text-xs ${
                mode === "chiefs" ? "border-accent bg-accent/10 text-ink" : "border-line bg-surface text-muted"
              }`}
            >
              <span className="block font-semibold">Leads only</span>
              Coordinate exclusively through Leads
            </button>
          </div>
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <p className="text-xs font-medium text-muted">Department pairs</p>
            <span className="text-[11px] text-muted">
              {links.length === 0 ? "All pairs allowed when empty" : `${links.length} link(s)`}
            </span>
          </div>
          {pairs.length === 0 ? (
            <p className="rounded-lg border border-dashed border-line p-3 text-xs text-muted">
              Create at least two named departments to link specific pairs.
            </p>
          ) : (
            <div className="max-h-48 space-y-1.5 overflow-y-auto pr-1">
              {pairs.map((pair) => (
                <label
                  key={`${pair[0]}:${pair[1]}`}
                  className="flex cursor-pointer items-center justify-between rounded-lg border border-line bg-surface px-3 py-2 text-xs hover:bg-hover/40"
                >
                  <span>
                    <strong className="font-medium text-ink">{pair[0]}</strong> ↔{" "}
                    <strong className="font-medium text-ink">{pair[1]}</strong>
                  </span>
                  <input
                    type="checkbox"
                    checked={hasPair(pair)}
                    onChange={() => togglePair(pair)}
                    className="size-4 accent-accent"
                  />
                </label>
              ))}
            </div>
          )}
        </div>

        {error && <p className="text-xs text-danger">{error}</p>}
      </div>
    </Dialog>
  );
}

export function AssignDepartmentDialog({
  initialSection,
  agents,
  onSaved,
  onClose,
}: {
  initialSection: string | null;
  agents: readonly TeamMapAgentLike[];
  onSaved: () => Promise<void> | void;
  onClose: () => void;
}) {
  const isNew = initialSection === null;
  const [sectionName, setSectionName] = useState(initialSection ?? "");
  const [selectedIds, setSelectedIds] = useState<number[]>(() =>
    initialSection === null
      ? []
      : agents
          .filter((a) => !a.archived_at && (a.section?.trim() || "") === initialSection)
          .map((a) => a.id),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggle = (id: number) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const save = async () => {
    const clean = sectionName.trim();
    if (isNew && !clean) {
      setError("Enter a department name.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const targetSection = clean || null;
      await collaboration.assignDepartment(targetSection, selectedIds);
      if (initialSection && initialSection !== "") {
        const removedIds = agents
          .filter(
            (a) =>
              !a.archived_at &&
              (a.section?.trim() || "") === initialSection &&
              !selectedIds.includes(a.id),
          )
          .map((a) => a.id);
        if (removedIds.length > 0) {
          await collaboration.assignDepartment(null, removedIds);
        }
      }
      await onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not update department.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={isNew ? "Create department" : `Assign agents · ${initialSection || "General"}`}
      size="sm"
      footer={
        <>
          <Button onClick={onClose} disabled={saving}>Cancel</Button>
          <Button variant="primary" loading={saving} onClick={() => void save()}>
            {isNew ? "Create department" : "Save"}
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        {isNew && (
          <label className="block space-y-1">
            <span className="text-xs font-medium text-muted">Department name</span>
            <input
              type="text"
              value={sectionName}
              onChange={(e) => setSectionName(e.target.value)}
              placeholder="e.g. Engineering, Research, Operations"
              className="w-full rounded-field border border-line bg-surface px-3 py-2 text-ink outline-none focus:border-accent"
            />
          </label>
        )}

        <div className="space-y-1.5">
          <p className="text-xs font-medium text-muted">Members</p>
          <div className="max-h-56 space-y-1 overflow-y-auto pr-1">
            {agents
              .filter((a) => !a.archived_at)
              .map((agent) => (
                <label
                  key={agent.id}
                  className="flex cursor-pointer items-center justify-between rounded-lg border border-line bg-surface px-3 py-2 text-xs hover:bg-hover/40"
                >
                  <span className="truncate font-medium text-ink">
                    {agent.name}
                    {agent.section ? (
                      <span className="ml-1.5 font-normal text-muted">({agent.section})</span>
                    ) : null}
                  </span>
                  <input
                    type="checkbox"
                    checked={selectedIds.includes(agent.id)}
                    onChange={() => toggle(agent.id)}
                    className="size-4 accent-accent"
                  />
                </label>
              ))}
          </div>
        </div>
        {error && <p className="text-xs text-danger">{error}</p>}
      </div>
    </Dialog>
  );
}

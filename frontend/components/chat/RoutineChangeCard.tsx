"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Zap } from "lucide-react";
import { useSession } from "@/components/AuthGate";
import { NewAutomationDialog } from "@/components/automations/NewAutomationDialog";
import { ApiError, api, type Agent, type Routine, type Thread } from "@/lib/api";
import {
  automationHumanStatus,
  automationSentence,
  isRunInProgress,
  statusLine,
} from "@/lib/automations";
import { cn } from "@/lib/cn";
import { copyToClipboard } from "@/lib/clipboard";
import { collaboration } from "@/lib/collaboration";
import type { TranscriptItem } from "@/lib/transcript";
import {
  getStoredWebhookCredential,
  saveStoredWebhookCredential,
  webhookAddressWithSecret,
} from "@/lib/webhook-credentials";
import { useToast } from "@/components/ui/Toast";

const LABEL: Record<string, string> = {
  create: "Set up",
  update: "Updated",
  pause: "Paused",
  resume: "Resumed",
  delete: "Deleted",
};

const ACTION_BTN =
  "cursor-pointer rounded-md px-1.5 py-0.5 font-medium hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-50";

export function RoutineChangeCard({
  item,
}: {
  item: Extract<TranscriptItem, { kind: "routine_change" }>;
}) {
  const { session } = useSession();
  const toast = useToast();
  const admin = session?.scopes.includes("admin");

  const [routine, setRoutine] = useState<Routine | null>(null);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [editing, setEditing] = useState(false);
  const [copiedAddr, setCopiedAddr] = useState(false);

  const [receipt, setReceipt] = useState<{
    state: string;
    undo_available: boolean;
    undo_reason: string | null;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (item.action === "delete" || !item.routineId) return;
    let alive = true;
    Promise.all([
      api.getRoutine(item.routineId).catch(() => null),
      api.listAgents().catch(() => [] as Agent[]),
    ]).then(([r, list]) => {
      if (!alive) return;
      if (r) setRoutine(r);
      setAgents(list);
    });
    return () => {
      alive = false;
    };
  }, [item.routineId, item.action, item.paused]);

  // While a run is going, keep the card current, so it shows the run and offers Run now again when it ends.
  const run = routine?.latest_run;
  const running = isRunInProgress(run);
  useEffect(() => {
    if (!running || !item.routineId) return;
    let alive = true;
    const timer = setInterval(() => {
      if (document.hidden) return;
      api.getRoutine(item.routineId).then((r) => { if (alive) setRoutine(r); }, () => {});
    }, 5000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [running, item.routineId]);

  useEffect(() => {
    if (!editing || threads.length > 0) return;
    let alive = true;
    api
      .listThreads(false)
      .then((list) => {
        if (alive) setThreads(list);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [editing, threads.length]);

  useEffect(() => {
    if (!admin) return;
    let live = true;
    const refresh = () =>
      collaboration.setupReceipt(item.requestId).then(
        (result) => {
          if (live) setReceipt(result);
        },
        () => {
          if (live) {
            setReceipt({
              state: "unavailable",
              undo_available: false,
              undo_reason: "Could not check Undo availability.",
            });
          }
        }
      );
    void refresh();
    const timer = setInterval(() => {
      if (!document.hidden) void refresh();
    }, 5000);
    window.addEventListener("focus", refresh);
    return () => {
      live = false;
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [admin, item.requestId]);

  const undo = async () => {
    setBusy(true);
    setError(null);
    try {
      await collaboration.undoSetup(item.requestId);
      setReceipt({ state: "undone", undo_available: false, undo_reason: null });
      toast("Automation change undone");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not undo this automation change.");
      setReceipt(null);
    } finally {
      setBusy(false);
    }
  };

  const togglePause = async () => {
    if (!routine || busy) return;
    setBusy(true);
    setError(null);
    try {
      const next = routine.paused
        ? await api.resumeRoutine(routine.id)
        : await api.pauseRoutine(routine.id);
      setRoutine(next);
      toast(next.paused ? `Paused “${next.name}”` : `Resumed “${next.name}”`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not update routine.");
    } finally {
      setBusy(false);
    }
  };

  const runNow = async () => {
    if (!routine || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.runRoutineNow(routine.id);
      const updated = await api.getRoutine(routine.id).catch(() => routine);
      setRoutine(updated);
      toast(`Started “${routine.name}”`);
    } catch (err) {
      // Someone or something started it first: show that run instead of an error.
      const latest = await api.getRoutine(routine.id).catch(() => null);
      if (latest && isRunInProgress(latest.latest_run)) setRoutine(latest);
      else setError(err instanceof ApiError ? err.message : "Could not trigger routine.");
    } finally {
      setBusy(false);
    }
  };

  const copyWebhookAddress = async () => {
    if (!routine || busy) return;
    setBusy(true);
    setError(null);
    try {
      let cred = getStoredWebhookCredential(routine.id);
      if (!cred?.secret) {
        const res = await api.enableRoutineWebhook(routine.id);
        cred = saveStoredWebhookCredential({
          routineId: routine.id,
          path: res.path,
          secret: res.secret,
        });
        setRoutine(res.routine);
      }
      const ok = await copyToClipboard(webhookAddressWithSecret(cred.url, cred.secret));
      if (ok) {
        setCopiedAddr(true);
        setTimeout(() => setCopiedAddr(false), 1800);
        toast("Webhook address copied");
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not copy webhook address.");
    } finally {
      setBusy(false);
    }
  };

  if (receipt?.state === "undone" || item.action === "delete") {
    return (
      <div className="flex w-full max-w-[640px] items-center gap-2 text-[13px] text-muted">
        <Zap size={13} aria-hidden="true" />
        <span>
          {receipt?.state === "undone"
            ? "Undone — automation change reverted."
            : `Deleted automation: ${item.name || `Routine ${item.routineId}`}`}
        </span>
      </div>
    );
  }

  const agentName = routine
    ? agents.find((a) => a.id === routine.agent_id)?.name ?? "Agent"
    : "Agent";
  const sentence = routine ? automationSentence(routine, agentName) : null;
  const human = routine ? automationHumanStatus(routine) : null;
  const subLine = routine
    ? human?.state === "needs-you" && human.reason
      ? `Needs you — ${human.reason}`
      : statusLine(routine)
    : item.paused
      ? "Saved paused. Resume when ready."
      : item.note || "Active automation";

  return (
    <section
      aria-label={sentence ?? item.name ?? "Automation"}
      className="w-full max-w-[640px] rounded-xl border border-line bg-raised px-3.5 py-2.5 text-[13px]"
    >
      <div className="flex items-start gap-2">
        <Zap
          size={14}
          aria-hidden="true"
          className={cn(
            "mt-0.5 shrink-0",
            human?.state === "needs-you"
              ? "text-warning"
              : routine?.paused ?? item.paused
                ? "text-muted"
                : "text-accent"
          )}
        />
        <Link
          href={`/chat?view=routines&routine=${item.routineId}`}
          className="min-w-0 flex-1 text-left font-medium leading-snug text-ink hover:text-accent"
        >
          {sentence ?? `${LABEL[item.action] ?? "Changed"}: ${item.name || `Routine ${item.routineId}`}`}
        </Link>
      </div>

      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-[22px] text-xs">
        <span
          className={cn(
            "min-w-0 flex-1 basis-48 truncate",
            human?.state === "needs-you" ? "text-warning" : "text-muted"
          )}
          title={subLine}
        >
          {subLine}
        </span>

        <span className="flex shrink-0 items-center gap-0.5 text-muted">
          {routine && human?.state !== "done" && (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => void togglePause()}
                className={ACTION_BTN}
              >
                {routine.paused ? "Resume" : "Pause"}
              </button>
              <span aria-hidden="true">·</span>
            </>
          )}
          {routine && (
            <>
              {running && run?.thread_id ? (
                <Link href={`/chat?thread=${run.thread_id}`} className={cn(ACTION_BTN, "text-accent")}>
                  View run
                </Link>
              ) : (
                <button
                  type="button"
                  disabled={busy || running}
                  onClick={() => void runNow()}
                  className={ACTION_BTN}
                >
                  Run now
                </button>
              )}
              <span aria-hidden="true">·</span>
              <button
                type="button"
                disabled={busy}
                onClick={() => setEditing(true)}
                className={ACTION_BTN}
              >
                Edit
              </button>
            </>
          )}
          {routine?.webhook_enabled && (
            <>
              <span aria-hidden="true">·</span>
              <button
                type="button"
                disabled={busy}
                onClick={() => void copyWebhookAddress()}
                className={ACTION_BTN}
              >
                {copiedAddr ? "Copied" : "Copy address"}
              </button>
            </>
          )}
          {admin && receipt?.undo_available && (
            <>
              <span aria-hidden="true">·</span>
              <button
                type="button"
                onClick={() => void undo()}
                disabled={busy}
                className={cn(ACTION_BTN, "text-accent")}
              >
                {busy ? "Undoing…" : "Undo"}
              </button>
            </>
          )}
        </span>
      </div>

      {error && (
        <p role="alert" className="mt-1 pl-[22px] text-xs text-danger">
          {error}
        </p>
      )}

      {editing && routine && (
        <NewAutomationDialog
          open={editing}
          onOpenChange={setEditing}
          agents={agents}
          threads={threads}
          accounts={null}
          editing={routine}
          onSaved={(saved) => setRoutine(saved)}
        />
      )}
    </section>
  );
}

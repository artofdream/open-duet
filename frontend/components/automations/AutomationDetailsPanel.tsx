"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  MoreHorizontal,
  Pause,
  Pencil,
  PhoneCall,
  Play,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldCheck,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { FixButton, StatusMark } from "@/components/automations/AutomationStatusControls";
import { Avatar } from "@/components/ui/Avatar";
import { Button } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Menu, MenuItem } from "@/components/ui/Menu";
import { useToast } from "@/components/ui/Toast";
import {
  ApiError,
  api,
  type Agent,
  type CalendarCall,
  type Routine,
  type RoutineAppAction,
  type RoutineRun,
  type WebhookAttempt,
} from "@/lib/api";
import { lastEventText, stateLabel, todayLines } from "@/lib/app-event";
import {
  automationHumanStatus,
  automationSubtitle,
  capital,
  isProblemRunState,
  isUnseenRun,
  lastWhen,
  runLine,
  webhookCalls,
} from "@/lib/automations";
import { cn } from "@/lib/cn";
import { copyToClipboard } from "@/lib/clipboard";
import {
  formatWhen,
  hmacCurlExample,
  isActiveRun,
  runStateLabel,
  triggerLabel,
  webhookUrl,
} from "@/lib/routines";
import {
  clearStoredWebhookCredential,
  getStoredWebhookCredential,
  saveStoredWebhookCredential,
  webhookAddressWithSecret,
} from "@/lib/webhook-credentials";

export function AutomationDetailsPanel({
  routine,
  call,
  agents,
  onClose,
  onEditRoutine,
  onEditCall,
  onRefresh,
  onDuplicateRoutine,
  onExportRoutine,
  onDeletedRoutine,
  onOpenThread,
  onOpenRoom,
  onOpenSettings,
  onReconnectApps,
}: {
  routine: Routine | null;
  call: CalendarCall | null;
  agents: readonly Agent[];
  onClose: () => void;
  onEditRoutine: (routine: Routine) => void;
  onEditCall: (call: CalendarCall) => void;
  onRefresh: () => Promise<void> | void;
  onDuplicateRoutine?: (routine: Routine) => void;
  onExportRoutine?: (routine: Routine) => void;
  onDeletedRoutine: (routineId: number) => void;
  onOpenThread?: (threadId: number) => void;
  onOpenRoom?: (roomId: number) => void;
  onOpenSettings?: (section?: string) => void;
  onReconnectApps?: () => void;
}) {
  if (!routine && !call) return null;
  const key = routine ? `routine:${routine.id}` : `call:${call?.id ?? "none"}`;
  return (
    <AutomationDetailsInner
      key={key}
      routine={routine}
      call={call}
      agents={agents}
      onClose={onClose}
      onEditRoutine={onEditRoutine}
      onEditCall={onEditCall}
      onRefresh={onRefresh}
      onDuplicateRoutine={onDuplicateRoutine}
      onExportRoutine={onExportRoutine}
      onDeletedRoutine={onDeletedRoutine}
      onOpenThread={onOpenThread}
      onOpenRoom={onOpenRoom}
      onOpenSettings={onOpenSettings}
      onReconnectApps={onReconnectApps}
    />
  );
}

function AutomationDetailsInner({
  routine,
  call,
  agents,
  onClose,
  onEditRoutine,
  onEditCall,
  onRefresh,
  onDuplicateRoutine,
  onExportRoutine,
  onDeletedRoutine,
  onOpenThread,
  onOpenRoom,
  onOpenSettings,
  onReconnectApps,
}: {
  routine: Routine | null;
  call: CalendarCall | null;
  agents: readonly Agent[];
  onClose: () => void;
  onEditRoutine: (routine: Routine) => void;
  onEditCall: (call: CalendarCall) => void;
  onRefresh: () => Promise<void> | void;
  onDuplicateRoutine?: (routine: Routine) => void;
  onExportRoutine?: (routine: Routine) => void;
  onDeletedRoutine: (routineId: number) => void;
  onOpenThread?: (threadId: number) => void;
  onOpenRoom?: (roomId: number) => void;
  onOpenSettings?: (section?: string) => void;
  onReconnectApps?: () => void;
}) {
  const router = useRouter();
  const toast = useToast();

  const [runs, setRuns] = useState<RoutineRun[]>([]);
  const [attempts, setAttempts] = useState<WebhookAttempt[]>([]);
  const [actionsByRun, setActionsByRun] = useState<Record<number, RoutineAppAction[]>>({});
  const [storedCred, setStoredCred] = useState(() =>
    routine ? getStoredWebhookCredential(routine.id) : null
  );
  const [showSecret, setShowSecret] = useState(false);
  const [copiedAddr, setCopiedAddr] = useState(false);
  const [testPayload, setTestPayload] = useState('{\n  "event": "test",\n  "source": "workspace"\n}');
  const [expandedRunId, setExpandedRunId] = useState<number | null>(null);
  const [rerunEditRunId, setRerunEditRunId] = useState<number | null>(null);
  const [rerunPromptDraft, setRerunPromptDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const routineId = routine?.id ?? null;
  const webhookEnabled = Boolean(routine?.webhook_enabled);

  useEffect(() => {
    if (!routineId) return;
    let cancelled = false;
    api
      .listRoutineRuns(routineId, 25)
      .then((list) => {
        if (cancelled) return;
        setRuns(list);
        if (list.some((r) => isUnseenRun(r))) {
          void api.markAllRoutineRunsSeen(routineId).catch(() => {});
        }
      })
      .catch(() => {
        if (!cancelled) setRuns([]);
      });
    if (webhookEnabled) {
      api
        .listWebhookAttempts(routineId, 30)
        .then((list) => {
          if (!cancelled) setAttempts(list);
        })
        .catch(() => {
          if (!cancelled) setAttempts([]);
        });
    }
    return () => {
      cancelled = true;
    };
  }, [routineId, webhookEnabled, routine?.updated_at]);

  if (!routine && !call) return null;

  // Scheduled call details drawer
  if (call && !routine) {
    const participants = agents.filter((a) => call.agent_ids.includes(a.id));
    return (
      <aside
        aria-label={call.name}
        className="flex h-full w-[min(390px,100vw)] shrink-0 flex-col border-l border-line bg-raised"
      >
        <div className="flex items-start justify-between gap-2 border-b border-line px-4 py-3.5">
          <div className="flex min-w-0 items-start gap-2.5">
            <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full bg-accent/15 text-accent">
              <PhoneCall size={15} aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <h2 className="break-words text-[15px] font-semibold leading-snug text-ink">{call.name}</h2>
              <div className="mt-0.5 text-xs text-muted">
                {call.next_run_at ? formatWhen(call.next_run_at, call.timezone) : call.schedule_kind} · {call.duration_minutes}m
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close panel"
            className="shrink-0 cursor-pointer rounded-md p-1.5 text-muted hover:bg-hover hover:text-ink"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-4">
          <section>
            <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-muted">
              Invited agents
            </h3>
            <div className="flex flex-wrap gap-1.5">
              {participants.map((a) => (
                <div
                  key={a.id}
                  className="flex items-center gap-1.5 rounded-full border border-line bg-inset/60 py-0.5 pl-1 pr-2.5 text-xs text-ink"
                >
                  <Avatar agentId={a.id} name={a.name} size="sm" />
                  <span>{a.name}</span>
                </div>
              ))}
            </div>
          </section>

          {call.description && (
            <section>
              <h3 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted">
                Agenda
              </h3>
              <p className="whitespace-pre-wrap text-[13px] leading-relaxed text-ink">
                {call.description}
              </p>
            </section>
          )}
        </div>

        <div className="grid grid-cols-2 gap-2 border-t border-line p-3">
          <Button
            variant="primary"
            size="sm"
            loading={busy}
            icon={<ExternalLink size={13} aria-hidden="true" />}
            onClick={async () => {
              setBusy(true);
              try {
                const updated = await api.openCalendarCallRoom(call.id);
                if (updated.room_id) {
                  onOpenRoom?.(updated.room_id);
                  if (!onOpenRoom) router.push(`/chat?room=${updated.room_id}`);
                }
                await onRefresh();
              } catch (err) {
                setError(err instanceof ApiError ? err.message : "Could not open call room.");
              } finally {
                setBusy(false);
              }
            }}
            className="col-span-2"
          >
            Join call room
          </Button>
          <Button
            size="sm"
            disabled={busy}
            icon={call.paused ? <Play size={13} aria-hidden="true" /> : <Pause size={13} aria-hidden="true" />}
            onClick={async () => {
              setBusy(true);
              try {
                await api.updateCalendarCall(call.id, { paused: !call.paused });
                toast(call.paused ? `Resumed call “${call.name}”` : `Paused call “${call.name}”`);
                await onRefresh();
              } catch (err) {
                setError(err instanceof ApiError ? err.message : "Could not update call.");
              } finally {
                setBusy(false);
              }
            }}
          >
            {call.paused ? "Resume" : "Pause"}
          </Button>
          <Button size="sm" icon={<Pencil size={13} aria-hidden="true" />} onClick={() => onEditCall(call)}>
            Edit
          </Button>
          <Button
            size="sm"
            variant="danger"
            disabled={busy}
            icon={<Trash2 size={13} aria-hidden="true" />}
            onClick={async () => {
              setBusy(true);
              try {
                await api.deleteCalendarCall(call.id);
                toast(`Deleted call “${call.name}”`);
                onClose();
                await onRefresh();
              } catch (err) {
                setError(err instanceof ApiError ? err.message : "Could not delete call.");
              } finally {
                setBusy(false);
              }
            }}
            className="col-span-2"
          >
            Delete
          </Button>
        </div>
      </aside>
    );
  }

  if (!routine) return null;

  const owner = agents.find((a) => a.id === routine.agent_id);
  const agentName = owner?.name ?? "Agent";
  const status = automationHumanStatus(routine);
  const subtitle = automationSubtitle(routine, agentName);
  const fullWebhookPath = storedCred?.path ?? routine.webhook_path ?? null;
  const fullWebhookBaseUrl = fullWebhookPath ? webhookUrl(fullWebhookPath) : null;
  const fullWebhookCopyUrl = fullWebhookBaseUrl
    ? webhookAddressWithSecret(fullWebhookBaseUrl, storedCred?.secret)
    : null;
  const calls = webhookCalls(attempts);
  const lastAccepted = calls.find((c) => c.ok && c.preview);

  // Show top 5 runs plus any unseen problem runs beyond the first 5
  const recentFive = runs.slice(0, 5);
  const unseenExtra = runs.slice(5).filter((r) => isUnseenRun(r) && isProblemRunState(r.state));
  const shownRuns = [...recentFive, ...unseenExtra];
  const waitingRun = runs.find((r) => r.state === "needs_input" || r.state === "running" || r.state === "queued");

  const copyAddress = async (forceRotate = false) => {
    setBusy(true);
    setError(null);
    try {
      let cred = !forceRotate ? storedCred : null;
      if (!cred?.secret || forceRotate) {
        const res = await api.enableRoutineWebhook(routine.id);
        cred = saveStoredWebhookCredential({
          routineId: routine.id,
          path: res.path,
          secret: res.secret,
        });
        setStoredCred(cred);
        await onRefresh();
      }
      const target = webhookAddressWithSecret(cred.url, cred.secret);
      const ok = await copyToClipboard(target);
      if (ok) {
        setCopiedAddr(true);
        setTimeout(() => setCopiedAddr(false), 1800);
        toast(forceRotate ? "New webhook address copied" : "Webhook address copied");
      } else {
        setError("Clipboard copy failed. Open “More” to copy manually.");
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not get webhook address.");
    } finally {
      setBusy(false);
    }
  };

  const toggleExpandedRun = async (run: RoutineRun) => {
    const next = expandedRunId === run.id ? null : run.id;
    setExpandedRunId(next);
    if (next && !actionsByRun[run.id]) {
      const acts = await api.listRoutineRunAppActions(routine.id, run.id).catch(() => []);
      setActionsByRun((prev) => ({ ...prev, [run.id]: acts }));
    }
    if (next && isUnseenRun(run)) {
      void api.markRoutineRunSeen(run.id).catch(() => {});
    }
  };

  const handleRunNow = async (overridePrompt?: string) => {
    setBusy(true);
    setError(null);
    try {
      await api.runRoutineNow(
        routine.id,
        overridePrompt ? { override_prompt: overridePrompt } : undefined
      );
      toast(`Started “${routine.name}”`);
      setRerunEditRunId(null);
      const latest = await api.listRoutineRuns(routine.id, 25);
      setRuns(latest);
      await onRefresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not run automation.");
    } finally {
      setBusy(false);
    }
  };

  const handleTogglePause = async () => {
    setBusy(true);
    setError(null);
    try {
      if (routine.paused) {
        await api.resumeRoutine(routine.id);
        toast(`Resumed “${routine.name}”`);
      } else {
        await api.pauseRoutine(routine.id);
        toast(`Paused “${routine.name}”`);
      }
      await onRefresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not update routine.");
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    setBusy(true);
    try {
      await api.deleteRoutine(routine.id);
      clearStoredWebhookCredential(routine.id);
      toast(`Deleted “${routine.name}”`);
      onDeletedRoutine(routine.id);
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not delete automation.");
    } finally {
      setBusy(false);
    }
  };

  const statusWord =
    status.state === "working"
      ? "Working"
      : status.state === "paused"
        ? "Paused"
        : status.state === "done"
          ? "Done"
          : "Needs you";

  return (
    <aside
      aria-label={routine.name || subtitle}
      className="flex h-full w-[min(390px,100vw)] shrink-0 flex-col border-l border-line bg-raised"
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-2 border-b border-line px-4 py-3.5">
        <div className="min-w-0 flex-1">
          <h2 className="break-words text-[15px] font-semibold leading-snug text-ink">
            {routine.name.trim() || subtitle}
          </h2>
          {routine.name.trim() && (
            <p className="mt-0.5 text-xs leading-relaxed text-muted">{subtitle}</p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {(onDuplicateRoutine || onExportRoutine) && (
            <Menu
              align="end"
              trigger={
                <button
                  type="button"
                  aria-label="More automation actions"
                  className="cursor-pointer rounded-md p-1.5 text-muted hover:bg-hover hover:text-ink"
                >
                  <MoreHorizontal size={16} aria-hidden="true" />
                </button>
              }
            >
              {onDuplicateRoutine && (
                <MenuItem
                  icon={<Copy size={14} aria-hidden="true" />}
                  onSelect={() => onDuplicateRoutine(routine)}
                >
                  Duplicate
                </MenuItem>
              )}
              {onExportRoutine && (
                <MenuItem
                  icon={<Download size={14} aria-hidden="true" />}
                  onSelect={() => onExportRoutine(routine)}
                >
                  Export JSON
                </MenuItem>
              )}
            </Menu>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close panel"
            className="cursor-pointer rounded-md p-1.5 text-muted hover:bg-hover hover:text-ink"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Body */}
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-4">
        {/* Status strip + Contextual FixButton */}
        <section>
          <div className="flex flex-wrap items-center gap-2 text-[13px]">
            <StatusMark status={status} />
            <span className="font-semibold text-ink">{statusWord}</span>
            {status.reason && (
              <span className="text-muted">· {status.reason}</span>
            )}
          </div>
          {(status.state === "needs-you" || waitingRun) && (
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              <FixButton
                routine={routine}
                status={status}
                busy={busy}
                onAnswer={(tid) => {
                  onOpenThread?.(tid);
                  if (!onOpenThread) router.push(`/chat?thread=${tid}`);
                }}
                onOpenSettings={onOpenSettings}
                onReconnectApps={onReconnectApps}
                onEdit={() => onEditRoutine(routine)}
                onRunNow={() => void handleRunNow()}
              />
              {waitingRun && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  icon={<Square size={12} aria-hidden="true" />}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      await api.cancelRoutineRun(routine.id, waitingRun.id);
                      toast("Run cancelled");
                      const latest = await api.listRoutineRuns(routine.id, 25);
                      setRuns(latest);
                      await onRefresh();
                    } catch (err) {
                      setError(err instanceof ApiError ? err.message : "Could not cancel run.");
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  Cancel run
                </Button>
              )}
            </div>
          )}
        </section>

        {/* Webhook Card: Prominent "Copy webhook address" + Collapsible "More" */}
        {routine.webhook_enabled && (
          <section className="rounded-xl border border-line bg-inset/40 p-3.5">
            <Button
              variant="primary"
              size="sm"
              loading={busy}
              icon={copiedAddr ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
              onClick={() => void copyAddress(false)}
              className="w-full"
            >
              {copiedAddr ? "Copied webhook address" : "Copy webhook address"}
            </Button>
            {fullWebhookCopyUrl && (
              <p className="mt-2 truncate font-mono text-[11px] text-muted" title={fullWebhookCopyUrl}>
                {fullWebhookCopyUrl}
              </p>
            )}

            <details className="mt-3 border-t border-line pt-2.5">
              <summary className="cursor-pointer select-none text-xs font-medium text-muted hover:text-ink">
                More
              </summary>
              <div className="mt-3 space-y-3 text-xs">
                {lastAccepted && (
                  <div className="rounded-lg border border-line bg-raised p-2.5">
                    <div className="font-medium text-ink">
                      Last received · {lastWhen(lastAccepted.at)}
                    </div>
                    <pre className="mt-1 max-h-24 overflow-x-auto whitespace-pre-wrap break-all font-mono text-[11px] text-muted">
                      {lastAccepted.preview}
                    </pre>
                  </div>
                )}

                {/* Incoming webhook calls */}
                <div>
                  <div className="mb-1.5 font-medium text-ink">Recent incoming calls</div>
                  {calls.length === 0 ? (
                    <p className="text-muted">No webhook calls yet.</p>
                  ) : (
                    <ul className="space-y-1">
                      {calls.slice(0, 8).map((c) => (
                        <li
                          key={c.id}
                          className="rounded-md border border-line/60 bg-raised/70 px-2 py-1.5"
                        >
                          <div className="flex items-center gap-1.5">
                            <span
                              className={cn(
                                "font-semibold",
                                c.ok ? "text-success" : "text-danger"
                              )}
                            >
                              {c.ok ? "✓" : "✗"}
                            </span>
                            <span className="text-muted">{capital(lastWhen(c.at))}</span>
                            <span className="min-w-0 flex-1 truncate font-medium text-ink">
                              {c.reason}
                            </span>
                          </div>
                          {c.preview && (
                            <details className="mt-1">
                              <summary className="cursor-pointer text-[11px] text-muted hover:text-ink">
                                Payload preview
                              </summary>
                              <pre className="mt-1 max-h-24 overflow-x-auto whitespace-pre-wrap break-all rounded bg-inset p-1.5 font-mono text-[10px] text-ink">
                                {c.preview}
                              </pre>
                            </details>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                {/* Bearer Secret reveal & replace */}
                <div className="space-y-1.5 border-t border-line pt-2.5">
                  <div className="font-medium text-ink">Secret token</div>
                  {storedCred?.secret ? (
                    <div className="space-y-1.5">
                      <div className="flex items-center gap-1.5 rounded-lg border border-line bg-raised px-2 py-1 font-mono text-[11px] text-ink">
                        <span className="min-w-0 flex-1 truncate">
                          {showSecret ? storedCred.secret : "••••••••••••••••••••"}
                        </span>
                        <button
                          type="button"
                          onClick={() => setShowSecret((v) => !v)}
                          aria-label={showSecret ? "Hide secret" : "Show secret"}
                          className="cursor-pointer rounded p-1 text-muted hover:text-ink"
                        >
                          {showSecret ? <EyeOff size={13} /> : <Eye size={13} />}
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            void copyToClipboard(storedCred.secret!).then((ok) =>
                              ok && toast("Secret copied")
                            )
                          }
                          aria-label="Copy secret"
                          className="cursor-pointer rounded p-1 text-muted hover:text-ink"
                        >
                          <Copy size={13} />
                        </button>
                      </div>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        icon={<RefreshCw size={12} aria-hidden="true" />}
                        onClick={() => void copyAddress(true)}
                      >
                        Replace secret
                      </Button>
                    </div>
                  ) : (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted">Rotate to reveal a new secret.</span>
                      <Button
                        size="sm"
                        disabled={busy}
                        icon={<RefreshCw size={12} aria-hidden="true" />}
                        onClick={() => void copyAddress(true)}
                      >
                        Replace
                      </Button>
                    </div>
                  )}
                </div>

                {/* HMAC Signing */}
                <div className="space-y-1.5 border-t border-line pt-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1 font-medium text-ink">
                      <ShieldCheck size={13} aria-hidden="true" />
                      HMAC verification
                    </span>
                    <div className="flex items-center gap-1">
                      <Button
                        size="sm"
                        disabled={busy}
                        onClick={async () => {
                          setBusy(true);
                          try {
                            const res = await api.enableRoutineWebhookHmac(routine.id);
                            saveStoredWebhookCredential({
                              routineId: routine.id,
                              path: storedCred?.path ?? routine.webhook_path ?? `/hooks/${routine.id}`,
                              hmacSecret: res.hmac_secret,
                            });
                            setStoredCred(getStoredWebhookCredential(routine.id));
                            toast("HMAC secret updated");
                            await onRefresh();
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        {routine.webhook_hmac_enabled ? "Rotate" : "Enable"}
                      </Button>
                      {routine.webhook_hmac_enabled && (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={async () => {
                            setBusy(true);
                            try {
                              await api.disableRoutineWebhookHmac(routine.id);
                              toast("HMAC disabled");
                              await onRefresh();
                            } finally {
                              setBusy(false);
                            }
                          }}
                        >
                          Off
                        </Button>
                      )}
                    </div>
                  </div>
                  {storedCred?.hmacSecret && fullWebhookBaseUrl && (
                    <button
                      type="button"
                      onClick={() =>
                        void copyToClipboard(
                          hmacCurlExample(fullWebhookBaseUrl, storedCred.hmacSecret!)
                        ).then((ok) => ok && toast("Copied HMAC curl snippet"))
                      }
                      className="cursor-pointer text-[11px] font-medium text-accent hover:underline"
                    >
                      Copy signed curl example
                    </button>
                  )}
                </div>

                {/* Quick Test Fire */}
                <div className="space-y-1.5 border-t border-line pt-2.5">
                  <div className="font-medium text-ink">Send test event</div>
                  <textarea
                    rows={2}
                    value={testPayload}
                    onChange={(e) => setTestPayload(e.target.value)}
                    aria-label="Test webhook JSON payload"
                    className="w-full rounded-lg border border-line bg-raised p-2 font-mono text-[11px] text-ink outline-none focus:border-accent"
                  />
                  <Button
                    size="sm"
                    disabled={busy}
                    icon={<Send size={12} aria-hidden="true" />}
                    onClick={async () => {
                      setBusy(true);
                      try {
                        const res = await api.testRoutineWebhook(routine.id, {
                          event_name: "test",
                          payload: testPayload,
                        });
                        toast(
                          res.accepted
                            ? `Test accepted${res.run_id ? ` (Run #${res.run_id})` : ""}`
                            : "Test rejected",
                          res.accepted ? "success" : "danger"
                        );
                        const [nextRuns, nextAttempts] = await Promise.all([
                          api.listRoutineRuns(routine.id, 25),
                          api.listWebhookAttempts(routine.id, 30),
                        ]);
                        setRuns(nextRuns);
                        setAttempts(nextAttempts);
                        await onRefresh();
                      } catch (err) {
                        setError(err instanceof ApiError ? err.message : "Test fire failed.");
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    Send test
                  </Button>
                </div>
              </div>
            </details>
          </section>
        )}

        {/* Instructions */}
        <section>
          <h3 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted">
            Instructions
          </h3>
          <p className="whitespace-pre-wrap text-[13px] leading-relaxed text-ink">
            {routine.prompt}
          </p>
        </section>

        {/* Connected App Trigger Summary */}
        {routine.app_event && (
          <section className="rounded-xl border border-line bg-inset/40 p-3 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-ink">App events</span>
              <span className="text-muted">
                {routine.app_event_status
                  ? stateLabel(routine.app_event_status.state)
                  : "Waiting for events"}
              </span>
            </div>
            {routine.app_event_status && (
              <div className="mt-1.5 space-y-1 text-muted">
                <div>{lastEventText(routine.app_event_status.last_event_at)}</div>
                {todayLines(routine.app_event_status.today).map((line) => (
                  <div key={line}>· {line}</div>
                ))}
                {routine.app_event_status.last_error && (
                  <div className="rounded-md bg-danger/10 p-2 text-danger">
                    {routine.app_event_status.last_error}
                  </div>
                )}
              </div>
            )}
          </section>
        )}

        {/* Recent Runs (5 + unseen problems) */}
        <section>
          <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-muted">
            Recent runs
          </h3>
          {shownRuns.length === 0 ? (
            <p className="text-[13px] text-muted">No runs yet.</p>
          ) : (
            <ul className="space-y-1">
              {shownRuns.map((run) => {
                const line = runLine(run);
                const expanded = expandedRunId === run.id;
                const actions = actionsByRun[run.id] ?? [];
                return (
                  <li key={run.id} className="rounded-lg border border-transparent hover:border-line/70">
                    <button
                      type="button"
                      onClick={() => void toggleExpandedRun(run)}
                      className="flex w-full cursor-pointer items-baseline gap-2 rounded-lg px-2 py-1.5 text-left text-[13px] hover:bg-hover/60"
                    >
                      <span className="shrink-0 text-muted">{line.when}</span>
                      <span
                        className={cn(
                          "shrink-0 font-semibold",
                          line.mark === "✓"
                            ? "text-success"
                            : line.mark === "✗"
                              ? "text-danger"
                              : line.mark === "!"
                                ? "text-warning"
                                : "text-accent"
                        )}
                      >
                        {line.mark}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-ink" title={line.text}>
                        {line.text}
                      </span>
                      {expanded ? (
                        <ChevronUp size={13} className="shrink-0 self-center text-muted" />
                      ) : (
                        <ChevronDown size={13} className="shrink-0 self-center text-muted" />
                      )}
                    </button>

                    {expanded && (
                      <div className="space-y-2 border-t border-line/60 px-2.5 py-2.5 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-muted">
                          <span>
                            {runStateLabel(run.state)} · {triggerLabel(run.trigger)}
                          </span>
                          <span>{formatWhen(run.created_at, routine.timezone)}</span>
                        </div>
                        {run.result && (
                          <p className="whitespace-pre-wrap leading-relaxed text-ink">{run.result}</p>
                        )}
                        {run.error && (
                          <p className="whitespace-pre-wrap rounded-md bg-danger/10 p-2 text-danger">
                            {run.error}
                          </p>
                        )}
                        {actions.length > 0 && (
                          <div className="space-y-1">
                            <div className="font-medium text-muted">App actions</div>
                            {actions.map((act) => (
                              <div
                                key={act.id}
                                className="flex items-center justify-between rounded bg-inset px-2 py-1"
                              >
                                <span className="truncate font-mono text-[11px] text-ink">
                                  {act.tool}
                                </span>
                                <span className="text-[11px] text-muted">{act.status}</span>
                              </div>
                            ))}
                          </div>
                        )}
                        <div className="flex flex-wrap items-center gap-1.5 pt-1">
                          {run.thread_id && (
                            <Button
                              size="sm"
                              variant="secondary"
                              icon={<ExternalLink size={11} aria-hidden="true" />}
                              onClick={() => {
                                onOpenThread?.(run.thread_id!);
                                if (!onOpenThread) router.push(`/chat?thread=${run.thread_id}`);
                              }}
                            >
                              Open chat
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy}
                            icon={<RotateCcw size={11} aria-hidden="true" />}
                            onClick={() => {
                              setRerunEditRunId(rerunEditRunId === run.id ? null : run.id);
                              setRerunPromptDraft(routine.prompt);
                            }}
                          >
                            Rerun with edits
                          </Button>
                          {isActiveRun(run) && (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={busy}
                              icon={<Square size={11} aria-hidden="true" />}
                              onClick={async () => {
                                setBusy(true);
                                try {
                                  await api.cancelRoutineRun(routine.id, run.id);
                                  const latest = await api.listRoutineRuns(routine.id, 25);
                                  setRuns(latest);
                                  await onRefresh();
                                } finally {
                                  setBusy(false);
                                }
                              }}
                            >
                              Cancel
                            </Button>
                          )}
                        </div>
                        {rerunEditRunId === run.id && (
                          <div className="space-y-2 pt-1">
                            <textarea
                              rows={3}
                              value={rerunPromptDraft}
                              onChange={(e) => setRerunPromptDraft(e.target.value)}
                              className="w-full rounded-lg border border-line bg-inset p-2 text-xs text-ink outline-none focus:border-accent"
                            />
                            <div className="flex justify-end gap-1.5">
                              <Button size="sm" onClick={() => setRerunEditRunId(null)}>
                                Cancel
                              </Button>
                              <Button
                                size="sm"
                                variant="primary"
                                loading={busy}
                                onClick={() => void handleRunNow(rerunPromptDraft)}
                              >
                                Run with edits
                              </Button>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {error && (
          <p role="alert" className="rounded-lg bg-danger/10 px-3 py-2 text-xs text-danger">
            {error}
          </p>
        )}
      </div>

      {/* 2x2 Action Footer */}
      <div className="grid grid-cols-2 gap-2 border-t border-line p-3">
        <Button
          size="sm"
          variant="primary"
          disabled={busy}
          icon={<Play size={13} aria-hidden="true" />}
          onClick={() => void handleRunNow()}
        >
          Run now
        </Button>
        <Button
          size="sm"
          disabled={busy}
          icon={routine.paused ? <Play size={13} aria-hidden="true" /> : <Pause size={13} aria-hidden="true" />}
          onClick={() => void handleTogglePause()}
        >
          {routine.paused ? "Resume" : "Pause"}
        </Button>
        <Button
          size="sm"
          disabled={busy}
          icon={<Pencil size={13} aria-hidden="true" />}
          onClick={() => onEditRoutine(routine)}
        >
          Edit
        </Button>
        <Button
          size="sm"
          variant="danger"
          disabled={busy}
          icon={<Trash2 size={13} aria-hidden="true" />}
          onClick={() => setConfirmDelete(true)}
        >
          Delete
        </Button>
      </div>

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`Delete “${routine.name}”?`}
        description="Deletes future schedules and its webhook address. Past chat transcripts stay intact."
        confirmLabel="Delete"
        danger
        onConfirm={() => void handleDelete()}
      />
    </aside>
  );
}

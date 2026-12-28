"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeft, CalendarClock, Sparkles, Webhook, Zap } from "lucide-react";
import { AppEventEditor, buildMultiAppPayload, multiAppDraftOf, type MultiAppEventDraft } from "@/components/automations/AppEventEditor";
import { CronScheduleFields } from "@/components/automations/CronScheduleFields";
import { WebhookTriggerEditor, parseWebhookFilterJson, type WebhookDraft } from "@/components/automations/WebhookTriggerEditor";
import { Avatar } from "@/components/ui/Avatar";
import { Banner } from "@/components/ui/Banner";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { Select } from "@/components/ui/Select";
import { useToast } from "@/components/ui/Toast";
import { activeAgents, approvalModesForProvider } from "@/lib/agents";
import {
  ApiError,
  api,
  type Agent,
  type ApprovalMode,
  type ConnectedAppGrant,
  type Engine,
  type LimitResetEngine,
  type Routine,
  type RoutineInput,
  type ScheduleKind,
  type SchedulePreview,
  type Thread,
} from "@/lib/api";
import { saveStoredWebhookCredential } from "@/lib/webhook-credentials";
import { collaboration, type Room } from "@/lib/collaboration";
import {
  appEventDraftOf,
  appEventInput,
  appEventProblem,
  type AppEventDraft,
} from "@/lib/app-event";
import type { ComposioAccount } from "@/lib/connected-apps";
import { COMMON_TIMEZONES } from "@/lib/cron-presets";
import { ROUTINE_APP_TOOL_GROUPS } from "@/lib/routine-grants";
import {
  DAY_LABELS,
  browserTimezone,
  emptySchedule,
  formatSchedulePreviewWhen,
  formatWhen,
  localInputValue,
  scheduleDraftOf,
  schedulePreviewKey,
  scheduleSpec,
  type ScheduleDraft,
} from "@/lib/routines";

export type AutomationPreset = {
  agentId?: number | null;
  triggerCategory?: "schedule" | "webhook" | "app_event" | "limit_reset";
  scheduleKind?: ScheduleKind;
  atIso?: string | null;
  scheduleTime?: string | null;
  scheduleDays?: number[];
  durationMinutes?: number;
  initialStep?: "chat" | "choose" | "manual";
  initialChatGoal?: string;
  initialName?: string;
  initialPrompt?: string;
  resultsThreadId?: number | null;
  computer?: "local" | "vm" | "cloud" | "browser" | null;
};

type TriggerCategory = "schedule" | "webhook" | "app_event" | "limit_reset";

function initialCategory(editing: Routine | null, preset?: AutomationPreset | null): TriggerCategory {
  if (editing) {
    if (editing.app_event) return "app_event";
    if (editing.webhook_enabled) return "webhook";
    if (editing.schedule_kind === "limit_reset") return "limit_reset";
    return "schedule";
  }
  return preset?.triggerCategory ?? "schedule";
}

function initialSchedule(editing: Routine | null, preset?: AutomationPreset | null): ScheduleDraft {
  if (editing) return scheduleDraftOf(editing);
  const tz = browserTimezone();
  const base = emptySchedule(tz);
  if (preset?.scheduleKind) base.kind = preset.scheduleKind;
  if (preset?.atIso && (!preset.scheduleKind || preset.scheduleKind === "once")) {
    base.kind = "once";
    base.at = localInputValue(preset.atIso, tz);
  }
  if (preset?.scheduleTime) {
    base.time = preset.scheduleTime;
  }
  if (preset?.scheduleDays?.length) base.days = preset.scheduleDays;
  return base;
}

export function NewAutomationDialog({
  open,
  onOpenChange,
  agents,
  threads,
  accounts,
  editing,
  preset,
  onSaved,
  onOpenCallModal,
  onOpenChatWithAgent,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  agents: readonly Agent[];
  threads: readonly Thread[];
  accounts: ComposioAccount[] | null;
  editing: Routine | null;
  preset?: AutomationPreset | null;
  onSaved: (routine: Routine, created: boolean) => void;
  onOpenCallModal?: () => void;
  onOpenChatWithAgent?: (agentId: number, draftPrompt: string) => void;
}) {
  const formKey = `${open ? "open" : "closed"}:${editing?.id ?? "new"}:${preset?.initialStep ?? ""}:${preset?.triggerCategory ?? ""}:${preset?.agentId ?? ""}:${preset?.atIso ?? ""}:${preset?.initialChatGoal ?? ""}:${preset?.computer ?? ""}`;
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={editing ? `Edit “${editing.name}”` : "New automation"}
      size={editing || preset?.initialStep === "manual" || preset?.atIso || preset?.triggerCategory ? "wide" : "md"}
    >
      {open && (
        <NewAutomationForm
          key={formKey}
          agents={agents}
          threads={threads}
          accounts={accounts}
          editing={editing}
          preset={preset}
          onClose={() => onOpenChange(false)}
          onSaved={onSaved}
          onOpenCallModal={onOpenCallModal}
          onOpenChatWithAgent={onOpenChatWithAgent}
        />
      )}
    </Dialog>
  );
}

function NewAutomationForm({
  agents,
  threads,
  accounts,
  editing,
  preset,
  onClose,
  onSaved,
  onOpenCallModal,
  onOpenChatWithAgent,
}: {
  agents: readonly Agent[];
  threads: readonly Thread[];
  accounts: ComposioAccount[] | null;
  editing: Routine | null;
  preset?: AutomationPreset | null;
  onClose: () => void;
  onSaved: (routine: Routine, created: boolean) => void;
  onOpenCallModal?: () => void;
  onOpenChatWithAgent?: (agentId: number, draftPrompt: string) => void;
}) {
  const router = useRouter();
  const toast = useToast();
  const selectable = activeAgents(agents);
  const firstAgentId = editing?.agent_id ?? preset?.agentId ?? selectable[0]?.id ?? null;

  const initialStep: "chat" | "choose" | "manual" =
    editing || preset?.initialStep === "manual" || preset?.atIso || preset?.triggerCategory
      ? (preset?.initialStep ?? "manual")
      : (preset?.initialStep ?? "chat");

  const [entryMode, setEntryMode] = useState<"chat" | "choose" | "manual">(initialStep);
  const [setupChoice, setSetupChoice] = useState<"schedule" | "app_event" | "webhook">(
    preset?.triggerCategory === "app_event"
      ? "app_event"
      : preset?.triggerCategory === "webhook"
        ? "webhook"
        : "schedule"
  );
  const [chatGoal, setChatGoal] = useState(preset?.initialChatGoal ?? "");
  const [triggerCategory, setTriggerCategory] = useState<TriggerCategory>(() => initialCategory(editing, preset));
  const [advanced, setAdvanced] = useState<boolean>(Boolean(editing));

  const [name, setName] = useState(editing?.name ?? preset?.initialName ?? "");
  const [agentId, setAgentId] = useState<number | null>(firstAgentId);
  const [prompt, setPrompt] = useState(editing?.prompt ?? preset?.initialPrompt ?? "");
  const [schedule, setSchedule] = useState<ScheduleDraft>(() => initialSchedule(editing, preset));
  const [durationMinutes, setDurationMinutes] = useState(
    String(editing?.duration_minutes ?? preset?.durationMinutes ?? 30)
  );

  // Interval window extras
  const [windowEnabled, setWindowEnabled] = useState(
    Boolean(schedule.intervalWindowStart && schedule.intervalWindowEnd)
  );

  // Webhook trigger draft
  const [webhookDraft, setWebhookDraft] = useState<WebhookDraft>(() => ({
    eventTypesText: editing?.webhook_event_types?.join(", ") ?? "",
    payloadFilterText: editing?.webhook_payload_filter
      ? JSON.stringify(editing.webhook_payload_filter, null, 2)
      : "",
    deliveryMode: editing?.delivery_mode === "post" ? "post" : "run",
    resultsThreadId: editing?.results_thread_id ?? null,
    groupId: editing?.group_id ?? null,
    maxPending: String(editing?.webhook_max_pending ?? 3),
  }));

  // App event draft (Gmail + generic Composio)
  const [gmailDraft, setGmailDraft] = useState<AppEventDraft>(() => ({
    ...appEventDraftOf(editing?.app_event as never),
    enabled: editing?.app_event?.app === "gmail" || initialCategory(editing, preset) === "app_event",
  }));
  const [multiAppDraft, setMultiAppDraft] = useState<MultiAppEventDraft>(() =>
    multiAppDraftOf(editing?.app_event as Record<string, unknown> | null | undefined)
  );

  // Limit-reset draft & live runtime options
  const [limitResetEngine, setLimitResetEngine] = useState<string>(() =>
    typeof editing?.schedule_spec?.engine === "string"
      ? editing.schedule_spec.engine
      : selectable.find((a) => a.id === firstAgentId)?.provider || "claude"
  );
  const [limitResetRepeat, setLimitResetRepeat] = useState<"once" | "every">(
    editing?.schedule_spec?.repeat === "every" ? "every" : "once"
  );
  const [engines, setEngines] = useState<Engine[]>([]);
  const [limitResets, setLimitResets] = useState<LimitResetEngine[]>([]);
  const [rooms, setRooms] = useState<Room[]>([]);

  // Advanced execution options
  const [computer, setComputer] = useState<string>(editing?.computer ?? preset?.computer ?? "");
  const [modelOverride, setModelOverride] = useState<string>(editing?.model_override ?? "");
  const [effortOverride, setEffortOverride] = useState<string>(editing?.effort_override ?? "");
  const [overlapPolicy, setOverlapPolicy] = useState<"skip" | "queue">(
    editing?.overlap_policy === "queue" ? "queue" : "skip"
  );
  const [runOnStartup, setRunOnStartup] = useState(Boolean(editing?.run_on_startup));
  const [deliveryMode, setDeliveryMode] = useState<"run" | "post">(
    editing?.delivery_mode === "post" ? "post" : "run"
  );
  const [sameConversation, setSameConversation] = useState(Boolean(editing?.same_conversation));
  const [resultsThreadId, setResultsThreadId] = useState<number | null>(
    editing?.results_thread_id ?? preset?.resultsThreadId ?? null
  );
  const [groupId, setGroupId] = useState<number | null>(editing?.group_id ?? null);
  const [quietReporting, setQuietReporting] = useState(Boolean(editing?.quiet_reporting));
  const [quietWindowOn, setQuietWindowOn] = useState(Boolean(editing?.quiet_window));
  const [quietStart, setQuietStart] = useState(
    editing?.quiet_window?.from ?? editing?.quiet_window?.start ?? "22:00"
  );
  const [quietEnd, setQuietEnd] = useState(
    editing?.quiet_window?.to ?? editing?.quiet_window?.end ?? "07:00"
  );
  const [maxRuns, setMaxRuns] = useState(editing?.max_runs ? String(editing.max_runs) : "");
  const [expiresAt, setExpiresAt] = useState(
    editing?.expires_at ? localInputValue(editing.expires_at, editing.timezone) : ""
  );
  const [runLimit, setRunLimit] = useState(String(editing?.run_limit_minutes ?? 30));
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>(editing?.approval_mode ?? "ask");
  const [approvalWait, setApprovalWait] = useState(String(editing?.approval_timeout_minutes ?? 30));
  const [neverWait, setNeverWait] = useState(editing ? Boolean(editing.never_wait) : true);
  const [catchUp, setCatchUp] = useState(String(editing?.catch_up_minutes ?? 60));
  const [retryLimit, setRetryLimit] = useState(String(editing?.retry_limit ?? 0));
  const [retryDelay, setRetryDelay] = useState(String(editing?.retry_delay_minutes ?? 5));
  const [grants, setGrants] = useState<ConnectedAppGrant[]>(editing?.connected_app_grants ?? []);
  const [uninterruptedAccess, setUninterruptedAccess] = useState(Boolean(editing?.uninterrupted_access));

  const [preview, setPreview] = useState<SchedulePreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api.getEngines()
      .then((res) => { if (!cancelled) setEngines(res); })
      .catch(() => {});
    api.getRoutineLimitResets()
      .then((res) => { if (!cancelled) setLimitResets(res); })
      .catch(() => {});
    collaboration.rooms()
      .then((res) => { if (!cancelled) setRooms(res); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const selectedAgent = selectable.find((a) => a.id === agentId);
  const selectedEngine = engines.find((e) => e.id === selectedAgent?.provider);
  const selectedModelMeta = selectedEngine?.models.find((m) => m.id === (modelOverride || selectedAgent?.model));
  const effortChoices = selectedModelMeta?.supported_reasoning_efforts?.length
    ? selectedModelMeta.supported_reasoning_efforts
    : ["low", "medium", "high"];
  const agentThreads = threads.filter((t) => !agentId || t.agent_id === agentId);
  const effectiveScheduleKind: ScheduleKind =
    triggerCategory === "limit_reset"
      ? "limit_reset"
      : triggerCategory === "webhook" && !editing
        ? "manual"
        : triggerCategory === "app_event" && !editing
          ? "manual"
          : schedule.kind;

  const effectiveScheduleDraft: ScheduleDraft = { ...schedule, kind: effectiveScheduleKind };
  const resolvedSpec: Record<string, unknown> =
    effectiveScheduleKind === "limit_reset"
      ? { engine: limitResetEngine || selectedAgent?.provider || "claude", repeat: limitResetRepeat }
      : scheduleSpec(effectiveScheduleDraft);
  const previewKey = schedulePreviewKey(effectiveScheduleDraft);

  useEffect(() => {
    if (effectiveScheduleKind === "manual" || effectiveScheduleKind === "limit_reset") {
      return;
    }
    let cancelled = false;
    const handle = setTimeout(() => {
      api
        .previewSchedule(effectiveScheduleKind, scheduleSpec(effectiveScheduleDraft), effectiveScheduleDraft.timezone || "UTC")
        .then((res) => {
          if (!cancelled) {
            setPreview(res);
            setPreviewError(null);
          }
        })
        .catch((err: unknown) => {
          if (!cancelled) {
            setPreview(null);
            setPreviewError(err instanceof ApiError ? err.message : "Could not preview schedule.");
          }
        });
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(handle);
    };
  }, [previewKey, effectiveScheduleKind]); // eslint-disable-line react-hooks/exhaustive-deps

  const tzOptions = COMMON_TIMEZONES.includes(schedule.timezone as (typeof COMMON_TIMEZONES)[number])
    ? COMMON_TIMEZONES
    : [schedule.timezone, ...COMMON_TIMEZONES];

  const availableApprovals = approvalModesForProvider(selectedAgent?.provider);

  const toggleGrant = (tool: string, accountIdValue: string) => {
    setGrants((prev) => {
      const exists = prev.some((g) => g.tool === tool && g.account_id === accountIdValue);
      return exists ? prev.filter((g) => !(g.tool === tool && g.account_id === accountIdValue)) : [...prev, { tool, account_id: accountIdValue }];
    });
  };

  const handleAskInChat = () => {
    if (!agentId) {
      setError("Pick an agent first.");
      return;
    }
    if (!chatGoal.trim()) {
      setError("Describe what you want automated.");
      return;
    }
    const brief = `Set up a recurring automation for me:\n\n${chatGoal.trim()}`;
    onClose();
    if (onOpenChatWithAgent) {
      onOpenChatWithAgent(agentId, brief);
    } else {
      router.push(`/chat?agent=${agentId}&draft=${encodeURIComponent(brief)}`);
    }
  };

  const handleSave = async () => {
    setError(null);
    if (!agentId) return setError("Choose an agent.");
    if (!name.trim()) return setError("Enter a name for this automation.");

    const filterParsed = parseWebhookFilterJson(webhookDraft.payloadFilterText);
    if (triggerCategory === "webhook" && filterParsed.error) {
      return setError(filterParsed.error);
    }

    let appEventPayload: RoutineInput["app_event"] = undefined;
    if (triggerCategory === "app_event") {
      if (multiAppDraft.app === "gmail") {
        const problem = appEventProblem({ ...gmailDraft, enabled: true });
        if (problem) return setError(problem);
        appEventPayload = appEventInput({ ...gmailDraft, enabled: true });
      } else {
        const built = buildMultiAppPayload(multiAppDraft);
        if (built.error) return setError(built.error);
        appEventPayload = built.config;
      }
    } else if (editing?.app_event) {
      appEventPayload = null;
    }

    const eventTypes = webhookDraft.eventTypesText
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    const effectiveDelivery = triggerCategory === "webhook" ? webhookDraft.deliveryMode : deliveryMode;
    const effectiveThreadId =
      triggerCategory === "webhook" ? (webhookDraft.resultsThreadId ?? resultsThreadId) : resultsThreadId;
    const effectiveGroupId =
      triggerCategory === "webhook" ? (webhookDraft.groupId ?? groupId) : groupId;
    const clampedRetry = Math.max(0, Math.min(3, Number(retryLimit) || 0));
    const clampedPending = Math.max(1, Math.min(50, Number(webhookDraft.maxPending) || 3));
    const computerValue =
      computer === "local" || computer === "vm" || computer === "cloud" || computer === "browser"
        ? computer
        : null;

    if (!prompt.trim() && effectiveDelivery !== "post") {
      return setError("Write the instruction prompt for the agent.");
    }

    const payload: RoutineInput = {
      agent_id: agentId,
      name: name.trim(),
      prompt: prompt.trim() || name.trim(),
      schedule_kind: effectiveScheduleKind,
      schedule_spec: resolvedSpec,
      timezone: schedule.timezone.trim() || "UTC",
      duration_minutes: Math.max(5, Math.min(240, Number(durationMinutes) || 30)),
      computer: computerValue,
      model_override: modelOverride.trim() || null,
      effort_override: effortOverride.trim() || null,
      same_conversation: sameConversation,
      results_thread_id: effectiveGroupId ? null : effectiveThreadId,
      group_id: effectiveGroupId,
      delivery_mode: effectiveDelivery,
      overlap_policy: overlapPolicy,
      run_on_startup: runOnStartup,
      max_runs: maxRuns.trim() ? Number(maxRuns) : null,
      expires_at: expiresAt.trim() ? expiresAt.trim() : null,
      quiet_window: quietWindowOn ? { from: quietStart, to: quietEnd } : null,
      run_limit_minutes: Math.max(1, Number(runLimit) || 30),
      approval_mode: approvalModesForProvider(selectedAgent?.provider).some((m) => m.value === approvalMode)
        ? approvalMode
        : "ask",
      approval_timeout_minutes: Math.max(1, Number(approvalWait) || 30),
      never_wait: neverWait,
      catch_up_minutes: Math.max(0, Number(catchUp) || 0),
      quiet_reporting: quietReporting,
      retry_limit: clampedRetry,
      retry_delay_minutes: Math.max(1, Number(retryDelay) || 5),
      connected_app_grants: grants,
      uninterrupted_access: uninterruptedAccess,
      webhook_event_types: eventTypes,
      webhook_payload_filter: filterParsed.value,
      webhook_max_pending: clampedPending,
      ...(appEventPayload !== undefined ? { app_event: appEventPayload } : {}),
    };

    setSaving(true);
    try {
      let saved: Routine;
      if (editing) {
        saved = await api.updateRoutine(editing.id, payload);
        if (triggerCategory === "webhook" && !saved.webhook_enabled) {
          const wh = await api.enableRoutineWebhook(saved.id);
          saveStoredWebhookCredential({ routineId: saved.id, path: wh.path, secret: wh.secret });
          saved = wh.routine;
        } else if (triggerCategory !== "webhook" && editing.webhook_enabled && saved.webhook_enabled) {
          saved = await api.disableRoutineWebhook(saved.id);
        }
      } else {
        saved = await api.createRoutine(payload);
        if (triggerCategory === "webhook" && !saved.webhook_enabled) {
          const wh = await api.enableRoutineWebhook(saved.id);
          saveStoredWebhookCredential({ routineId: saved.id, path: wh.path, secret: wh.secret });
          saved = wh.routine;
          toast("Webhook automation created — click “Copy webhook address” to use it");
        } else {
          toast("Automation created");
        }
      }
      onSaved(saved, !editing);
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save automation.");
    } finally {
      setSaving(false);
    }
  };

  const applyManualSetupChoice = (choice: "schedule" | "app_event" | "webhook") => {
    setError(null);
    setTriggerCategory(choice);
    if (chatGoal.trim() && !prompt.trim()) {
      setPrompt(chatGoal.trim());
    }
    if (choice === "schedule" && schedule.kind === "manual") {
      setSchedule((prev) => ({ ...prev, kind: "weekdays" }));
    }
    setEntryMode("manual");
  };

  return (
    <div className="space-y-4">
      {error && <Banner tone="danger">{error}</Banner>}

      {!editing && entryMode === "chat" ? (
        <div className="space-y-4">
          <textarea
            rows={4}
            autoFocus
            value={chatGoal}
            onChange={(e) => setChatGoal(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && chatGoal.trim() && agentId) {
                e.preventDefault();
                handleAskInChat();
              }
            }}
            placeholder="Every weekday at 9 AM, check my inbox and summarize anything urgent."
            className="w-full resize-y rounded-xl border border-line bg-inset/50 px-3.5 py-3 text-sm leading-relaxed text-ink outline-none placeholder:text-muted focus:border-accent"
          />

          <div className="flex flex-wrap items-center gap-3">
            <label className="text-xs font-medium text-muted" htmlFor="new-automation-chat-agent">
              With
            </label>
            <Select
              id="new-automation-chat-agent"
              value={agentId ? String(agentId) : ""}
              onChange={(e) => setAgentId(Number(e.target.value))}
              aria-label="Agent for automation"
              className="min-w-44 flex-1"
            >
              {selectable.map((agent) => (
                <option key={agent.id} value={String(agent.id)}>
                  {agent.name}
                </option>
              ))}
            </Select>
          </div>

          <div className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
            <button
              type="button"
              onClick={() => {
                setError(null);
                setEntryMode("choose");
              }}
              className="mr-auto cursor-pointer text-xs font-medium text-muted underline-offset-4 hover:text-ink hover:underline"
            >
              Set up yourself
            </button>
            <Button onClick={onClose}>Cancel</Button>
            <Button
              variant="primary"
              disabled={!chatGoal.trim() || !agentId}
              onClick={handleAskInChat}
            >
              Send
            </Button>
          </div>
        </div>
      ) : !editing && entryMode === "choose" ? (
        <div className="space-y-4">
          <p className="text-xs text-muted">Choose how this automation starts.</p>
          <div className="space-y-2" role="radiogroup" aria-label="Trigger kind">
            {(
              [
                {
                  kind: "schedule" as const,
                  title: "On a schedule",
                  description: "Run daily, weekly, on an interval, once, or when usage resets.",
                  icon: CalendarClock,
                },
                {
                  kind: "app_event" as const,
                  title: "When an app event happens",
                  description: "Start automatically when an event arrives from a connected app.",
                  icon: Zap,
                },
                {
                  kind: "webhook" as const,
                  title: "When a webhook arrives",
                  description: "Trigger when another app or script sends a request to your URL.",
                  icon: Webhook,
                },
              ]
            ).map(({ kind, title, description, icon: Icon }) => {
              const selected = setupChoice === kind;
              return (
                <button
                  key={kind}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => setSetupChoice(kind)}
                  className={`flex w-full cursor-pointer items-start gap-3 rounded-xl border px-3.5 py-3 text-left transition ${
                    selected
                      ? "border-accent bg-accent/10"
                      : "border-line bg-inset/40 hover:bg-hover"
                  }`}
                >
                  <Icon
                    size={17}
                    aria-hidden="true"
                    className={`mt-0.5 shrink-0 ${selected ? "text-accent" : "text-muted"}`}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium text-ink">{title}</div>
                    <div className="mt-0.5 text-xs text-muted">{description}</div>
                  </div>
                </button>
              );
            })}
          </div>
          {onOpenCallModal && (
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenCallModal();
              }}
              className="cursor-pointer text-xs text-muted underline-offset-4 hover:text-ink hover:underline"
            >
              Or schedule a multi-agent call…
            </button>
          )}
          <div className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
            <Button
              variant="ghost"
              size="sm"
              icon={<ArrowLeft size={14} aria-hidden="true" />}
              onClick={() => setEntryMode("chat")}
              className="mr-auto"
            >
              Back
            </Button>
            <Button onClick={onClose}>Cancel</Button>
            <Button
              variant="primary"
              onClick={() => applyManualSetupChoice(setupChoice)}
            >
              Continue
            </Button>
          </div>
        </div>
      ) : (
        <>
          {!editing && (
            <div className="flex items-center justify-between gap-2 border-b border-line pb-2.5 text-xs">
              <button
                type="button"
                onClick={() => setEntryMode("choose")}
                className="inline-flex cursor-pointer items-center gap-1 font-medium text-muted hover:text-ink"
              >
                <ArrowLeft size={13} aria-hidden="true" />
                Change trigger type
              </button>
              <button
                type="button"
                onClick={() => setEntryMode("chat")}
                className="inline-flex cursor-pointer items-center gap-1 text-muted hover:text-ink"
              >
                <Sparkles size={12} aria-hidden="true" />
                Describe in chat
              </button>
            </div>
          )}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block space-y-1 text-xs">
              <span className="font-medium text-ink">Automation name</span>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Morning inbox triage"
                className="w-full rounded-field border border-line bg-raised px-2.5 py-1.5 text-sm text-ink"
              />
            </label>

            <label className="block space-y-1 text-xs">
              <span className="font-medium text-ink">Agent</span>
              <Select
                value={agentId ? String(agentId) : ""}
                onChange={(e) => setAgentId(Number(e.target.value))}
                aria-label="Assigned agent"
              >
                {selectable.map((agent) => (
                  <option key={agent.id} value={String(agent.id)}>
                    {agent.name}
                  </option>
                ))}
              </Select>
            </label>
          </div>

          <div className="space-y-1.5">
            <div className="text-xs font-medium text-ink">Recurrence &amp; trigger</div>
            <div className="flex flex-wrap gap-1.5">
              {(
                [
                  { id: "once", label: "Once", isActive: triggerCategory === "schedule" && schedule.kind === "once" },
                  {
                    id: "daily",
                    label: "Daily",
                    isActive:
                      triggerCategory === "schedule" &&
                      schedule.kind === "weekdays" &&
                      schedule.days.length === 7,
                  },
                  {
                    id: "weekdays",
                    label: "Weekdays",
                    isActive:
                      triggerCategory === "schedule" &&
                      schedule.kind === "weekdays" &&
                      schedule.days.length !== 7,
                  },
                  { id: "interval", label: "Interval", isActive: triggerCategory === "schedule" && schedule.kind === "interval" },
                  { id: "cron", label: "Cron", isActive: triggerCategory === "schedule" && schedule.kind === "cron" },
                  { id: "limit_reset", label: "Limit reset", isActive: triggerCategory === "limit_reset" },
                  { id: "webhook", label: "Webhook", isActive: triggerCategory === "webhook" },
                  { id: "app_event", label: "App trigger", isActive: triggerCategory === "app_event" },
                  { id: "manual", label: "Manual", isActive: triggerCategory === "schedule" && schedule.kind === "manual" },
                ] as const
              ).map((pill) => (
                <button
                  key={pill.id}
                  type="button"
                  onClick={() => {
                    if (pill.id === "limit_reset" || pill.id === "webhook" || pill.id === "app_event") {
                      setTriggerCategory(pill.id);
                      return;
                    }
                    setTriggerCategory("schedule");
                    if (pill.id === "daily") {
                      setSchedule((prev) => ({ ...prev, kind: "weekdays", days: [0, 1, 2, 3, 4, 5, 6] }));
                    } else if (pill.id === "weekdays") {
                      setSchedule((prev) => ({
                        ...prev,
                        kind: "weekdays",
                        days: prev.days.length === 7 || prev.days.length === 0 ? [1, 2, 3, 4, 5] : prev.days,
                      }));
                    } else {
                      setSchedule((prev) => ({ ...prev, kind: pill.id }));
                    }
                  }}
                  className={`cursor-pointer rounded-field border px-2.5 py-1 text-xs font-medium ${
                    pill.isActive
                      ? "border-accent bg-accent/15 text-accent"
                      : "border-line bg-raised text-muted hover:text-ink"
                  }`}
                >
                  {pill.label}
                </button>
              ))}
            </div>
          </div>

          {triggerCategory === "schedule" && (
            <div className="space-y-3 rounded-field border border-line bg-inset/40 p-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block space-y-1 text-xs">
                  <span className="font-medium text-ink">Schedule cadence</span>
                  <Select
                    value={schedule.kind}
                    onChange={(e) =>
                      setSchedule((prev) => ({ ...prev, kind: e.target.value as ScheduleKind }))
                    }
                    aria-label="Schedule cadence"
                  >
                    <option value="weekdays">Days of week at a time</option>
                    <option value="interval">Repeating interval</option>
                    <option value="cron">Monthly / Yearly / Cron</option>
                    <option value="once">One-time date &amp; time</option>
                    <option value="manual">Manual only</option>
                  </Select>
                </label>

                <label className="block space-y-1 text-xs">
                  <span className="font-medium text-ink">Timezone</span>
                  <Select
                    value={schedule.timezone}
                    onChange={(e) => setSchedule((prev) => ({ ...prev, timezone: e.target.value }))}
                    aria-label="Timezone"
                  >
                    {tzOptions.map((tz) => (
                      <option key={tz} value={tz}>
                        {tz}
                      </option>
                    ))}
                  </Select>
                </label>
              </div>

              {schedule.kind === "weekdays" && (
                <div className="space-y-2">
                  <div className="flex flex-wrap gap-1.5">
                    {DAY_LABELS.map((label, idx) => {
                      const active = schedule.days.includes(idx);
                      return (
                        <button
                          key={label}
                          type="button"
                          onClick={() =>
                            setSchedule((prev) => ({
                              ...prev,
                              days: active ? prev.days.filter((d) => d !== idx) : [...prev.days, idx].sort(),
                            }))
                          }
                          className={`cursor-pointer rounded-field border px-2.5 py-1 text-xs font-medium ${
                            active ? "border-accent bg-accent/15 text-accent" : "border-line bg-raised text-muted"
                          }`}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                  <label className="block space-y-1 text-xs">
                    <span className="text-muted">Time</span>
                    <input
                      type="time"
                      value={schedule.time}
                      onChange={(e) => setSchedule((prev) => ({ ...prev, time: e.target.value }))}
                      className="w-40 rounded-field border border-line bg-raised px-2.5 py-1.5 text-sm text-ink"
                    />
                  </label>
                </div>
              )}

              {schedule.kind === "interval" && (
                <div className="space-y-2">
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <label className="block space-y-1 text-xs">
                      <span className="text-muted">Every (minutes, min 5)</span>
                      <input
                        type="number"
                        min={5}
                        max={10080}
                        value={schedule.everyMinutes}
                        onChange={(e) => setSchedule((prev) => ({ ...prev, everyMinutes: e.target.value }))}
                        className="w-full rounded-field border border-line bg-raised px-2.5 py-1.5 text-sm text-ink"
                      />
                    </label>
                    <label className="block space-y-1 text-xs">
                      <span className="text-muted">Stops after date (optional)</span>
                      <input
                        type="datetime-local"
                        value={schedule.intervalEndsAt ?? ""}
                        onChange={(e) => setSchedule((prev) => ({ ...prev, intervalEndsAt: e.target.value }))}
                        className="w-full rounded-field border border-line bg-raised px-2.5 py-1.5 text-sm text-ink"
                      />
                    </label>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {DAY_LABELS.map((label, idx) => {
                      const activeList = schedule.intervalWeekdays ?? [];
                      const active = activeList.length === 0 || activeList.includes(idx);
                      return (
                        <button
                          key={label}
                          type="button"
                          onClick={() => {
                            const base = activeList.length === 0 ? [0, 1, 2, 3, 4, 5, 6] : activeList;
                            const next = base.includes(idx) ? base.filter((d) => d !== idx) : [...base, idx].sort();
                            setSchedule((prev) => ({ ...prev, intervalWeekdays: next.length === 7 ? [] : next }));
                          }}
                          className={`cursor-pointer rounded border px-2 py-0.5 text-[11px] ${
                            active ? "border-accent bg-accent/15 text-accent" : "border-line bg-raised text-muted"
                          }`}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                  <label className="flex cursor-pointer items-center gap-2 text-xs text-muted">
                    <input
                      type="checkbox"
                      checked={windowEnabled}
                      onChange={(e) => {
                        const on = e.target.checked;
                        setWindowEnabled(on);
                        setSchedule((prev) => ({
                          ...prev,
                          intervalWindowStart: on ? prev.intervalWindowStart || "09:00" : undefined,
                          intervalWindowEnd: on ? prev.intervalWindowEnd || "18:00" : undefined,
                        }));
                      }}
                    />
                    <span>Restrict interval to daily active hours</span>
                  </label>
                  {windowEnabled && (
                    <div className="flex items-center gap-2 text-xs">
                      <input
                        type="time"
                        value={schedule.intervalWindowStart ?? "09:00"}
                        onChange={(e) => setSchedule((prev) => ({ ...prev, intervalWindowStart: e.target.value }))}
                        className="rounded-field border border-line bg-raised px-2 py-1 text-sm text-ink"
                      />
                      <span className="text-muted">to</span>
                      <input
                        type="time"
                        value={schedule.intervalWindowEnd ?? "18:00"}
                        onChange={(e) => setSchedule((prev) => ({ ...prev, intervalWindowEnd: e.target.value }))}
                        className="rounded-field border border-line bg-raised px-2 py-1 text-sm text-ink"
                      />
                    </div>
                  )}
                </div>
              )}

              {schedule.kind === "cron" && (
                <CronScheduleFields
                  expression={schedule.expression}
                  timezone={schedule.timezone}
                  onChangeExpression={(expr) => setSchedule((prev) => ({ ...prev, expression: expr }))}
                />
              )}

              {schedule.kind === "once" && (
                <label className="block space-y-1 text-xs">
                  <span className="text-muted">Run once at ({schedule.timezone})</span>
                  <input
                    type="datetime-local"
                    value={schedule.at}
                    onChange={(e) => setSchedule((prev) => ({ ...prev, at: e.target.value }))}
                    className="w-full rounded-field border border-line bg-raised px-2.5 py-1.5 text-sm text-ink"
                  />
                </label>
              )}

              {effectiveScheduleKind !== "manual" && (
                <div className="rounded-field border border-line/70 bg-raised px-3 py-2 text-xs">
                  {previewError ? (
                    <span className="text-danger">{previewError}</span>
                  ) : preview ? (
                    <div className="space-y-1">
                      <div className="font-medium text-ink">{preview.summary}</div>
                      {preview.next_dates.length > 0 && (
                        <div className="text-muted">
                          Next: {preview.next_dates.slice(0, 3).map((iso) => formatSchedulePreviewWhen(iso, schedule.timezone)).join(" · ")}
                        </div>
                      )}
                    </div>
                  ) : (
                    <span className="text-muted">Computing next runs…</span>
                  )}
                </div>
              )}
            </div>
          )}

          {triggerCategory === "limit_reset" && (
            <div className="space-y-3 rounded-field border border-line bg-inset/40 p-3">
              <div className="text-xs text-muted">
                Runs automatically when an AI engine&apos;s rate-limit window resets, without picking a fixed clock time.
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block space-y-1 text-xs">
                  <span className="font-medium text-ink">Engine to watch</span>
                  <Select
                    value={limitResetEngine}
                    onChange={(e) => setLimitResetEngine(e.target.value)}
                    aria-label="Limit reset engine"
                  >
                    {[
                      ...new Set([
                        selectedAgent?.provider || "claude",
                        limitResetEngine,
                        ...limitResets.map((l) => l.engine),
                        ...engines.map((e) => e.id),
                      ].filter(Boolean)),
                    ].map((engId) => {
                      const limitInfo = limitResets.find((l) => l.engine === engId);
                      const engMeta = engines.find((e) => e.id === engId);
                      const label = engMeta?.label || limitInfo?.name || engId;
                      const suffix =
                        limitInfo && limitInfo.primary_left_percent !== null
                          ? ` (${limitInfo.primary_left_percent}% left)`
                          : "";
                      return (
                        <option key={engId} value={engId}>
                          {label}
                          {suffix}
                        </option>
                      );
                    })}
                  </Select>
                </label>

                <label className="block space-y-1 text-xs">
                  <span className="font-medium text-ink">Repeat behavior</span>
                  <Select
                    value={limitResetRepeat}
                    onChange={(e) => setLimitResetRepeat(e.target.value === "every" ? "every" : "once")}
                    aria-label="Limit reset repeat behavior"
                  >
                    <option value="once">Run once on next reset (then pause)</option>
                    <option value="every">Keep armed across every reset</option>
                  </Select>
                </label>
              </div>
              {(() => {
                const info = limitResets.find((l) => l.engine === limitResetEngine);
                if (!info) return null;
                return (
                  <div className="rounded-field border border-line/70 bg-raised px-2.5 py-1.5 text-xs text-muted">
                    Current quota: <span className="font-medium text-ink">{info.primary_left_percent ?? "—"}% left</span>
                    {info.resets_at ? ` · Resets ${formatWhen(info.resets_at, schedule.timezone)}` : ""}
                  </div>
                );
              })()}
            </div>
          )}

          {triggerCategory === "webhook" && (
            <WebhookTriggerEditor
              value={webhookDraft}
              onChange={(next) => {
                setWebhookDraft(next);
                setDeliveryMode(next.deliveryMode);
                if (next.resultsThreadId !== webhookDraft.resultsThreadId) setResultsThreadId(next.resultsThreadId);
                if (next.groupId !== webhookDraft.groupId) setGroupId(next.groupId);
              }}
              threads={agentThreads}
              rooms={rooms}
            />
          )}

          {triggerCategory === "app_event" && (
            <AppEventEditor
              agent={selectedAgent}
              accounts={accounts}
              gmailDraft={gmailDraft}
              onChangeGmailDraft={setGmailDraft}
              grants={grants}
              uninterruptedAccess={uninterruptedAccess}
              timezone={schedule.timezone || "UTC"}
              appStatus={editing?.app_event_status ?? null}
              multiDraft={multiAppDraft}
              onChangeMultiDraft={setMultiAppDraft}
            />
          )}

          <label className="block space-y-1 text-xs">
            <span className="font-medium text-ink">Instruction prompt</span>
            <textarea
              rows={4}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="Check unread emails labeled Urgent, draft replies for approval, and summarize anything blocking the team."
              className="w-full rounded-field border border-line bg-raised px-3 py-2 text-sm text-ink"
            />
          </label>

          <div className="flex items-center justify-between border-t border-line pt-2">
            <button
              type="button"
              onClick={() => setAdvanced((a) => !a)}
              className="cursor-pointer text-xs font-medium text-accent hover:underline"
            >
              {advanced ? "Hide advanced options" : "Show advanced options (limits, continuity, app grants)"}
            </button>
            <label className="flex items-center gap-2 text-xs text-muted">
              <span>Calendar duration (min)</span>
              <input
                type="number"
                min={5}
                max={240}
                value={durationMinutes}
                onChange={(e) => setDurationMinutes(e.target.value)}
                className="w-16 rounded-field border border-line bg-raised px-2 py-1 text-xs text-ink"
              />
            </label>
          </div>

          {advanced && (
            <div className="space-y-4 rounded-field border border-line bg-inset/30 p-3 text-xs">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <label className="block space-y-1">
                  <span className="text-muted">Overlap policy</span>
                  <Select
                    value={overlapPolicy}
                    onChange={(e) => setOverlapPolicy(e.target.value === "queue" ? "queue" : "skip")}
                    aria-label="Overlap policy"
                  >
                    <option value="skip">Skip if still running</option>
                    <option value="queue">Queue next run</option>
                  </Select>
                </label>

                <label className="block space-y-1">
                  <span className="text-muted">Approval mode</span>
                  <Select
                    value={approvalMode}
                    onChange={(e) => setApprovalMode(e.target.value as ApprovalMode)}
                    aria-label="Approval mode"
                  >
                    {availableApprovals.map((m) => (
                      <option key={m.value} value={m.value}>
                        {m.label}
                      </option>
                    ))}
                  </Select>
                </label>

                <label className="block space-y-1">
                  <span className="text-muted">Execution environment</span>
                  <Select
                    value={computer}
                    onChange={(e) => setComputer(e.target.value)}
                    aria-label="Execution environment"
                  >
                    <option value="">Auto (agent default)</option>
                    <option value="local">Local computer</option>
                    <option value="vm">Isolated VM</option>
                    <option value="cloud">Cloud sandbox</option>
                    <option value="browser">Built-in browser</option>
                  </Select>
                </label>
              </div>

              <label className="flex cursor-pointer items-start gap-2 text-ink">
                <input type="checkbox" className="mt-0.5" checked={neverWait} onChange={(e) => setNeverWait(e.target.checked)} />
                <span>
                  Never wait for me
                  <span className="block text-muted">
                    Runs finish without you. Anything that needs approval is skipped and reported, not run. Codex can run commands
                    inside its sandbox; other engines hold them.
                  </span>
                </span>
              </label>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block space-y-1">
                  <span className="text-muted">Model override</span>
                  <Select
                    value={modelOverride}
                    onChange={(e) => setModelOverride(e.target.value)}
                    aria-label="Model override"
                  >
                    <option value="">Agent default ({selectedAgent?.model || selectedEngine?.default_model || "auto"})</option>
                    {(selectedEngine?.models ?? []).map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label} ({m.id})
                      </option>
                    ))}
                    {modelOverride &&
                      !(selectedEngine?.models ?? []).some((m) => m.id === modelOverride) && (
                        <option value={modelOverride}>{modelOverride}</option>
                      )}
                  </Select>
                </label>

                <label className="block space-y-1">
                  <span className="text-muted">Reasoning effort override</span>
                  <Select
                    value={effortOverride}
                    onChange={(e) => setEffortOverride(e.target.value)}
                    aria-label="Reasoning effort override"
                  >
                    <option value="">Default</option>
                    {effortChoices.map((eff) => (
                      <option key={eff} value={eff}>
                        {eff}
                      </option>
                    ))}
                  </Select>
                </label>
              </div>

              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <label className="block space-y-1">
                  <span className="text-muted">Run limit (min)</span>
                  <input
                    type="number"
                    min={1}
                    max={240}
                    value={runLimit}
                    onChange={(e) => setRunLimit(e.target.value)}
                    className="w-full rounded-field border border-line bg-raised px-2 py-1 text-sm text-ink"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-muted">Approval wait (min)</span>
                  <input
                    type="number"
                    min={1}
                    max={1440}
                    value={approvalWait}
                    onChange={(e) => setApprovalWait(e.target.value)}
                    className="w-full rounded-field border border-line bg-raised px-2 py-1 text-sm text-ink"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-muted">Catch-up (min)</span>
                  <input
                    type="number"
                    min={0}
                    max={1440}
                    value={catchUp}
                    onChange={(e) => setCatchUp(e.target.value)}
                    className="w-full rounded-field border border-line bg-raised px-2 py-1 text-sm text-ink"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-muted">Max total runs</span>
                  <input
                    type="number"
                    min={1}
                    value={maxRuns}
                    onChange={(e) => setMaxRuns(e.target.value)}
                    placeholder="∞"
                    className="w-full rounded-field border border-line bg-raised px-2 py-1 text-sm text-ink"
                  />
                </label>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <label className="block space-y-1">
                  <span className="text-muted">Retries on failure (0–3)</span>
                  <input
                    type="number"
                    min={0}
                    max={3}
                    value={retryLimit}
                    onChange={(e) => setRetryLimit(e.target.value)}
                    className="w-full rounded-field border border-line bg-raised px-2 py-1 text-sm text-ink"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-muted">Retry delay (min)</span>
                  <input
                    type="number"
                    min={1}
                    max={120}
                    value={retryDelay}
                    onChange={(e) => setRetryDelay(e.target.value)}
                    className="w-full rounded-field border border-line bg-raised px-2 py-1 text-sm text-ink"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-muted">Expires at (optional)</span>
                  <input
                    type="datetime-local"
                    value={expiresAt}
                    onChange={(e) => setExpiresAt(e.target.value)}
                    className="w-full rounded-field border border-line bg-raised px-2 py-1 text-xs text-ink"
                  />
                </label>
              </div>

              <div className="flex flex-wrap gap-4">
                <label className="flex cursor-pointer items-center gap-2 text-ink">
                  <input
                    type="checkbox"
                    checked={sameConversation}
                    onChange={(e) => setSameConversation(e.target.checked)}
                  />
                  <span>Continue in the same conversation</span>
                </label>
                <label className="flex cursor-pointer items-center gap-2 text-ink">
                  <input
                    type="checkbox"
                    checked={runOnStartup}
                    onChange={(e) => setRunOnStartup(e.target.checked)}
                  />
                  <span>Also run on app startup</span>
                </label>
                <label className="flex cursor-pointer items-center gap-2 text-ink">
                  <input
                    type="checkbox"
                    checked={quietReporting}
                    onChange={(e) => setQuietReporting(e.target.checked)}
                  />
                  <span>Quiet reporting (only notify on findings)</span>
                </label>
                <label className="flex cursor-pointer items-center gap-2 text-ink">
                  <input
                    type="checkbox"
                    checked={quietWindowOn}
                    onChange={(e) => setQuietWindowOn(e.target.checked)}
                  />
                  <span>Quiet hours window</span>
                </label>
              </div>

              {quietWindowOn && (
                <div className="flex items-center gap-2">
                  <input
                    type="time"
                    value={quietStart}
                    onChange={(e) => setQuietStart(e.target.value)}
                    className="rounded-field border border-line bg-raised px-2 py-1 text-sm text-ink"
                  />
                  <span className="text-muted">to</span>
                  <input
                    type="time"
                    value={quietEnd}
                    onChange={(e) => setQuietEnd(e.target.value)}
                    className="rounded-field border border-line bg-raised px-2 py-1 text-sm text-ink"
                  />
                </div>
              )}

              <div className="grid grid-cols-1 gap-3 border-t border-line pt-2 sm:grid-cols-3">
                <label className="block space-y-1">
                  <span className="text-muted">Execution behavior</span>
                  <Select
                    value={deliveryMode}
                    onChange={(e) => {
                      const mode = e.target.value === "post" ? "post" : "run";
                      setDeliveryMode(mode);
                      setWebhookDraft((prev) => ({ ...prev, deliveryMode: mode }));
                    }}
                    aria-label="Execution behavior"
                  >
                    <option value="run">Run agent with prompt</option>
                    <option value="post">Post message directly (no turn)</option>
                  </Select>
                </label>

                <label className="block space-y-1">
                  <span className="text-muted">Destination conversation</span>
                  <Select
                    value={resultsThreadId ? String(resultsThreadId) : ""}
                    onChange={(e) => {
                      const val = e.target.value ? Number(e.target.value) : null;
                      setResultsThreadId(val);
                      if (val) setGroupId(null);
                    }}
                    aria-label="Automation conversation thread"
                  >
                    <option value="">
                      {sameConversation ? "Reuse latest run thread" : "Create fresh thread per run"}
                    </option>
                    {agentThreads.map((t) => (
                      <option key={t.id} value={String(t.id)}>
                        {t.title} (#{t.id})
                      </option>
                    ))}
                  </Select>
                </label>

                <label className="block space-y-1">
                  <span className="text-muted">Or destination room</span>
                  <Select
                    value={groupId ? String(groupId) : ""}
                    onChange={(e) => {
                      const val = e.target.value ? Number(e.target.value) : null;
                      setGroupId(val);
                      if (val) setResultsThreadId(null);
                    }}
                    aria-label="Automation destination room"
                  >
                    <option value="">None (use conversation)</option>
                    {rooms.map((room) => (
                      <option key={room.id} value={String(room.id)}>
                        {room.name} (#{room.id})
                      </option>
                    ))}
                  </Select>
                </label>
              </div>

              <div className="space-y-2 border-t border-line pt-2">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-ink">Connected app grants</span>
                  <label className="flex cursor-pointer items-center gap-1.5 text-ink">
                    <input
                      type="checkbox"
                      checked={uninterruptedAccess}
                      onChange={(e) => setUninterruptedAccess(e.target.checked)}
                    />
                    <span>Full unattended access</span>
                  </label>
                </div>

                {(accounts ?? []).filter((a) => a.status === "ACTIVE").length === 0 ? (
                  <p className="text-muted">No connected external app accounts found.</p>
                ) : (
                  <div className="max-h-40 space-y-2 overflow-y-auto rounded-field border border-line bg-raised p-2">
                    {ROUTINE_APP_TOOL_GROUPS.map((group) => {
                      const matchingAccts = (accounts ?? []).filter(
                        (a) => a.status === "ACTIVE" && a.toolkit.toLowerCase() === group.app.toLowerCase()
                      );
                      if (matchingAccts.length === 0) return null;
                      return (
                        <div key={group.app} className="space-y-1">
                          <div className="font-medium text-ink">{group.label}</div>
                          {matchingAccts.map((acct) => (
                            <div key={acct.id} className="flex flex-wrap gap-1.5 pl-1">
                              {[...group.tools, ...group.writes].map(([tool, label]) => {
                                const active = grants.some((g) => g.tool === tool && g.account_id === acct.id);
                                return (
                                  <button
                                    key={`${tool}:${acct.id}`}
                                    type="button"
                                    onClick={() => toggleGrant(tool, acct.id)}
                                    className={`cursor-pointer rounded border px-2 py-0.5 text-[11px] ${
                                      active ? "border-accent bg-accent/15 text-accent" : "border-line text-muted hover:text-ink"
                                    }`}
                                    title={`${acct.alias || acct.id}: ${label}`}
                                  >
                                    {label}
                                  </button>
                                );
                              })}
                            </div>
                          ))}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}

          {selectedAgent && (
            <div className="flex items-center gap-2 text-xs text-muted">
              <Avatar agentId={selectedAgent.id} name={selectedAgent.name} size="sm" />
              <span>Runs as {selectedAgent.name}</span>
            </div>
          )}

          <div className="flex justify-end gap-2 border-t border-line pt-3">
            <Button onClick={onClose} disabled={saving}>
              Cancel
            </Button>
            <Button variant="primary" loading={saving} onClick={handleSave}>
              {editing ? "Save changes" : "Create automation"}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

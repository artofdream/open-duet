"use client";

import * as RadixDialog from "@radix-ui/react-dialog";
import {
  Activity,
  ArrowLeft,
  ChevronRight,
  Folder,
  Monitor,
  RotateCcw,
  Search,
  Settings,
  Share,
  Sparkles,
  SquarePen,
  X,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import { api, type Agent, type Engine, type Thread } from "@/lib/api";
import { modelLabel } from "@/lib/agents";
import { cn } from "@/lib/cn";
import { relativeTime } from "@/lib/relative-time";
import { listSavedApps, type SavedApp } from "@/lib/saved-apps";
import { useT } from "@/lib/use-i18n";
import { Avatar } from "@/components/ui/Avatar";
import { Select } from "@/components/ui/Select";
import { useToast } from "@/components/ui/Toast";
import { AgentSettingsAccordion } from "./AgentSettingsSidePanel";
import type { AgentInspectorSectionId } from "@/lib/agent-inspector-sections";
import { BrowserPanel } from "./BrowserPanel";
import { DataPanel } from "./DataPanel";
import { RightPanelShell } from "./RightPanelShell";
import { AgentTicketsTab } from "@/components/tickets/AgentTicketsTab";
import { showTicketsTab } from "@/lib/support-tickets";
import { WorkspaceRoutines } from "./WorkspaceRoutines";

export type DrawerTab = "details" | "library" | "computer" | "tickets";

const ROUND_BTN =
  "inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted transition-colors hover:bg-hover hover:text-ink touch:size-10";

const EFFORT_OPTIONS = [
  { id: "", label: "Default" },
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "max", label: "Max" },
] as const;

export function AgentDrawerPanel({
  agent,
  agents,
  engines,
  threads,
  selectedThreadId,
  inline,
  initialTab = "details",
  requestedSection = null,
  screenContent,
  onNewChat,
  onStartFresh,
  onFind,
  onOpenUsage,
  onOpenFiles,
  onCopyLink,
  onAskAgent,
  onChanged,
  onClose,
}: {
  agent: Agent;
  agents: Agent[];
  engines: Engine[];
  threads: Thread[];
  selectedThreadId: number | null;
  inline: boolean;
  initialTab?: DrawerTab;
  requestedSection?: { id: AgentInspectorSectionId; nonce: number } | null;
  screenContent: ReactNode;
  onNewChat: (agentId: number) => void;
  onStartFresh?: () => void;
  onFind?: () => void;
  onOpenUsage?: () => void;
  onOpenFiles?: () => void;
  onCopyLink?: () => void;
  onAskAgent?: (prompt: string) => void;
  onChanged: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const toast = useToast();
  const reqKey = requestedSection ? `${requestedSection.id}:${requestedSection.nonce}` : "";
  const [view, setView] = useState<"tabs" | "settings">(reqKey ? "settings" : "tabs");
  const [prevReqKey, setPrevReqKey] = useState(reqKey);
  if (reqKey && reqKey !== prevReqKey) {
    setPrevReqKey(reqKey);
    if (view !== "settings") setView("settings");
  }
  const [chosenTab, setTab] = useState<DrawerTab>(initialTab);
  // Tickets belong to a support worker with Gmail on; if the agent stops qualifying, fall back to Details.
  const ticketsOn = showTicketsTab(agent);
  const tab: DrawerTab = chosenTab === "tickets" && !ticketsOn ? "details" : chosenTab;
  const [computerSub, setComputerSub] = useState<"screen" | "browser" | "routines">("screen");
  const [convSearchOpen, setConvSearchOpen] = useState(false);
  const [convQuery, setConvQuery] = useState("");
  const [savingModel, setSavingModel] = useState(false);
  const [savedApps, setSavedApps] = useState<SavedApp[] | null>(null);

  useEffect(() => {
    let live = true;
    listSavedApps()
      .then((rows) => { if (live) setSavedApps(rows.filter((a) => a.agent_id === agent.id)); })
      .catch(() => { if (live) setSavedApps([]); });
    return () => {
      live = false;
    };
  }, [agent.id]);

  const currentEngine = engines.find((e) => e.id === agent.provider);
  const agentThreads = threads
    .filter((th) => th.agent_id === agent.id && !th.archived_at)
    .sort((a, b) => (b.updated_at > a.updated_at ? 1 : -1));
  const needle = convQuery.trim().toLowerCase();
  const visibleThreads = needle
    ? agentThreads.filter((th) => (th.title || "Untitled chat").toLowerCase().includes(needle))
    : agentThreads.slice(0, 6);

  const patchAgentModel = async (patch: { provider?: string; model?: string | null; effort?: string | null }) => {
    setSavingModel(true);
    try {
      await api.updateAgent(agent.id, {
        name: agent.name,
        provider: patch.provider ?? agent.provider,
        model: patch.model !== undefined ? patch.model : agent.model,
        effort: patch.effort !== undefined ? patch.effort : (agent.effort ?? null),
      });
      onChanged();
    } catch {
      toast("Could not update model settings.", "danger");
    } finally {
      setSavingModel(false);
    }
  };

  const whenShort = (iso: string) => {
    const rel = relativeTime(iso);
    if (!rel) return "";
    return "date" in rel ? rel.date : t(rel.key, "n" in rel ? { n: rel.n } : undefined);
  };

  const header = (
    <header className="flex h-12 shrink-0 items-center justify-between gap-2 px-3 pt-[env(safe-area-inset-top)]">
      {view === "settings" ? (
        <button
          type="button"
          onClick={() => setView("tabs")}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-full px-2 py-1 text-xs font-medium text-muted hover:bg-hover hover:text-ink"
        >
          <ArrowLeft size={14} aria-hidden="true" />
          <span>{agent.name}</span>
        </button>
      ) : (
        <span />
      )}

      <div className="flex items-center gap-1">
        {view === "tabs" && onCopyLink && (
          <button
            type="button"
            onClick={onCopyLink}
            title={t("header.copyLink")}
            aria-label={t("header.copyLink")}
            className={ROUND_BTN}
          >
            <Share size={15} aria-hidden="true" />
          </button>
        )}
        {view === "tabs" && (
          <button
            type="button"
            onClick={() => setView("settings")}
            title={`${agent.name} settings`}
            aria-label={`${agent.name} settings`}
            className={ROUND_BTN}
          >
            <Settings size={15} aria-hidden="true" />
          </button>
        )}
        {inline ? (
          <button
            type="button"
            aria-label={t("common.close")}
            title={t("common.close")}
            onClick={onClose}
            className={ROUND_BTN}
          >
            <X size={16} aria-hidden="true" />
          </button>
        ) : (
          <RadixDialog.Close
            aria-label={t("common.close")}
            title={t("common.close")}
            className={ROUND_BTN}
          >
            <X size={16} aria-hidden="true" />
          </RadixDialog.Close>
        )}
      </div>
    </header>
  );

  return (
    <RightPanelShell
      inline={inline}
      ariaLabel={agent.name}
      resizeLabel="Resize agent panel"
      onClose={onClose}
      header={header}
    >
      {view === "settings" ? (
        <AgentSettingsAccordion
          key={agent.id}
          agent={agent}
          agents={agents}
          engines={engines}
          requestedSection={requestedSection}
          onOpenFiles={onOpenFiles}
          onOpenTickets={ticketsOn ? () => { setTab("tickets"); setView("tabs"); } : undefined}
          onChanged={onChanged}
          topSlot={
            <div className="px-4 pb-1 pt-2">
              {inline ? (
                <h2 className="text-base font-semibold text-ink">{agent.name} settings</h2>
              ) : (
                <RadixDialog.Title className="text-base font-semibold text-ink">
                  {agent.name} settings
                </RadixDialog.Title>
              )}
            </div>
          }
        />
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-6">
          {/* Hero: Centered Avatar + Agent Name */}
          <div className="flex flex-col items-center gap-2 pb-3 pt-2 text-center">
            <Avatar agentId={agent.id} name={agent.name} size="lg" />
            {inline ? (
              <h2 className="max-w-full truncate text-[16px] font-semibold text-ink">{agent.name}</h2>
            ) : (
              <RadixDialog.Title className="max-w-full truncate text-[16px] font-semibold text-ink">
                {agent.name}
              </RadixDialog.Title>
            )}
            {agent.title && <p className="max-w-full truncate text-xs text-muted">{agent.title}</p>}
          </div>

          {/* Segmented Tabs: Details | Library | Computer | Tickets (support workers only) */}
          <div
            role="tablist"
            aria-label="Agent drawer views"
            className="sticky top-0 z-10 -mx-4 mb-4 flex justify-center bg-surface/95 px-4 py-2 backdrop-blur-xs"
          >
            <div className="inline-flex gap-0.5 rounded-full bg-inset p-1">
              {(
                [
                  { id: "details", label: "Details" },
                  { id: "library", label: "Library" },
                  { id: "computer", label: "Computer" },
                  ...(ticketsOn ? [{ id: "tickets", label: "Tickets" }] : []),
                ] as { id: DrawerTab; label: string }[]
              ).map((item) => {
                const selected = tab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => setTab(item.id)}
                    className={cn(
                      "cursor-pointer rounded-full px-3.5 py-1 text-[13px] transition-colors",
                      selected ? "bg-raised font-medium text-ink shadow-xs" : "text-muted hover:text-ink",
                    )}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
          </div>

          {tab === "details" && (
            <div className="space-y-5">
              {/* Model & Reasoning quick controls */}
              <section className="space-y-1">
                <div className="flex items-center justify-between gap-3 rounded-lg px-2 py-1.5 hover:bg-hover/40">
                  <span className="flex items-center gap-2.5 text-[13px] text-ink">
                    <Sparkles size={15} className="text-muted" aria-hidden="true" />
                    <span>Model</span>
                  </span>
                  <Select
                    aria-label="Agent model"
                    disabled={savingModel || engines.length === 0}
                    value={`${agent.provider}::${agent.model ?? ""}`}
                    onChange={(e) => {
                      const [provider, rawModel] = e.target.value.split("::");
                      if (!provider) return;
                      void patchAgentModel({ provider, model: rawModel || null });
                    }}
                    className="h-7 max-w-[13rem] truncate border-0 bg-transparent text-right text-xs font-medium text-muted hover:text-ink focus:ring-0"
                  >
                    {engines.length === 0 ? (
                      <option value={`${agent.provider}::${agent.model ?? ""}`}>
                        {agent.provider} · {modelLabel(agent.model)}
                      </option>
                    ) : (
                      engines.map((eng) => [
                        <option key={`${eng.id}::`} value={`${eng.id}::`}>
                          {eng.label} · Default
                        </option>,
                        ...eng.models.map((m) => (
                          <option key={`${eng.id}::${m.id}`} value={`${eng.id}::${m.id}`}>
                            {m.label || m.id}
                          </option>
                        )),
                      ])
                    )}
                  </Select>
                </div>

                <div className="flex items-center justify-between gap-3 rounded-lg px-2 py-1.5 hover:bg-hover/40">
                  <span className="flex items-center gap-2.5 text-[13px] text-ink">
                    <Sparkles size={15} className="text-muted" aria-hidden="true" />
                    <span>Reasoning</span>
                  </span>
                  <Select
                    aria-label="Reasoning effort"
                    disabled={savingModel || !currentEngine}
                    value={agent.effort ?? ""}
                    onChange={(e) => void patchAgentModel({ effort: e.target.value || null })}
                    className="h-7 w-28 border border-line/70 bg-inset/70 text-xs font-medium text-ink"
                  >
                    {EFFORT_OPTIONS.map((opt) => (
                      <option key={opt.id} value={opt.id}>
                        {opt.label}
                      </option>
                    ))}
                  </Select>
                </div>
              </section>

              {/* Conversations section */}
              <section className="space-y-1.5">
                <div className="flex items-center justify-between px-2">
                  <h3 className="text-xs font-medium text-muted">Conversations</h3>
                  <button
                    type="button"
                    onClick={() => {
                      setConvSearchOpen((v) => !v);
                      setConvQuery("");
                    }}
                    aria-label="Filter conversations"
                    title="Filter conversations"
                    className="flex size-6 cursor-pointer items-center justify-center rounded text-muted hover:bg-hover hover:text-ink"
                  >
                    <Search size={13} aria-hidden="true" />
                  </button>
                </div>

                {convSearchOpen && (
                  <div className="px-1 pb-1">
                    <input
                      type="search"
                      value={convQuery}
                      onChange={(e) => setConvQuery(e.target.value)}
                      placeholder="Filter agent chats…"
                      className="h-8 w-full rounded-full border border-line bg-inset/70 px-3 text-xs text-ink placeholder:text-muted focus:border-accent focus:outline-none"
                    />
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => onNewChat(agent.id)}
                  className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] font-medium text-ink transition-colors hover:bg-hover/60"
                >
                  <SquarePen size={15} className="shrink-0 text-muted" aria-hidden="true" />
                  <span>New conversation</span>
                </button>

                {visibleThreads.length > 0 && (
                  <ul className="space-y-1">
                    {visibleThreads.map((th) => {
                      const active = th.id === selectedThreadId;
                      return (
                        <li key={th.id}>
                          <Link
                            href={`/chat?thread=${th.id}`}
                            onClick={() => {
                              if (!inline) onClose();
                            }}
                            className={cn(
                              "block rounded-lg px-2.5 py-2 transition-colors",
                              active
                                ? "bg-accent/15 ring-1 ring-inset ring-accent"
                                : "hover:bg-hover/60",
                            )}
                          >
                            <div className="flex items-baseline justify-between gap-2">
                              <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">
                                {th.title || "Untitled chat"}
                              </span>
                              <span className="shrink-0 text-[11px] text-muted">
                                {whenShort(th.updated_at)}
                              </span>
                            </div>
                          </Link>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>

              {/* This conversation quick actions */}
              <section className="space-y-1 border-t border-line/60 pt-4">
                <h3 className="px-2 pb-1 text-xs font-medium text-muted">This conversation</h3>
                {onFind && (
                  <button
                    type="button"
                    onClick={onFind}
                    className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] font-medium text-ink hover:bg-hover/60"
                  >
                    <Search size={15} className="shrink-0 text-muted" aria-hidden="true" />
                    <span className="min-w-0 flex-1">Find in conversation</span>
                    <span className="text-[11px] text-muted">Ctrl+F</span>
                  </button>
                )}
                {onStartFresh && (
                  <button
                    type="button"
                    onClick={onStartFresh}
                    className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] font-medium text-ink hover:bg-hover/60"
                  >
                    <RotateCcw size={15} className="shrink-0 text-muted" aria-hidden="true" />
                    <span className="min-w-0 flex-1">Start fresh</span>
                  </button>
                )}
                {onOpenUsage && (
                  <button
                    type="button"
                    onClick={onOpenUsage}
                    className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] font-medium text-ink hover:bg-hover/60"
                  >
                    <Activity size={15} className="shrink-0 text-muted" aria-hidden="true" />
                    <span className="min-w-0 flex-1">Activity</span>
                    <ChevronRight size={14} className="shrink-0 text-muted" aria-hidden="true" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => (onOpenFiles ? onOpenFiles() : setTab("library"))}
                  className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] font-medium text-ink hover:bg-hover/60"
                >
                  <Folder size={15} className="shrink-0 text-muted" aria-hidden="true" />
                  <span className="min-w-0 flex-1">Library & files</span>
                  <ChevronRight size={14} className="shrink-0 text-muted" aria-hidden="true" />
                </button>
              </section>
            </div>
          )}

          {tab === "library" && (
            <div className="space-y-4">
              {onOpenFiles && (
                <button
                  type="button"
                  onClick={onOpenFiles}
                  className="flex w-full cursor-pointer items-center justify-between rounded-lg border border-line/80 px-3 py-2 text-xs font-medium text-ink hover:bg-hover/60"
                >
                  <span className="flex items-center gap-2">
                    <Folder size={14} className="text-muted" />
                    Thread files
                  </span>
                  <ChevronRight size={14} className="text-muted" />
                </button>
              )}

              {savedApps && savedApps.length > 0 && (
                <div className="space-y-1.5 rounded-lg border border-line/80 p-3 text-xs">
                  <p className="font-medium text-ink">Saved apps ({savedApps.length})</p>
                  <ul className="space-y-1">
                    {savedApps.map((app) => (
                      <li key={app.id} className="flex items-center justify-between gap-2">
                        <Link href={`/app?id=${encodeURIComponent(app.id)}`} className="truncate text-accent hover:underline">
                          {app.name}
                        </Link>
                        <span className="text-[11px] text-muted">r{app.rev}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <div className="overflow-hidden rounded-lg border border-line/80">
                <DataPanel agentId={agent.id} agentName={agent.name} />
              </div>
            </div>
          )}

          {tab === "tickets" && <AgentTicketsTab key={agent.id} agent={agent} />}

          {tab === "computer" && (
            <div className="space-y-4">
              <div className="inline-flex rounded-full bg-inset p-0.5 text-xs">
                {(
                  [
                    { id: "screen", label: "Screen" },
                    { id: "browser", label: "Browser" },
                    { id: "routines", label: "Routines" },
                  ] as const
                ).map((sub) => (
                  <button
                    key={sub.id}
                    type="button"
                    onClick={() => setComputerSub(sub.id)}
                    className={cn(
                      "inline-flex cursor-pointer items-center gap-1.5 rounded-full px-3 py-1 transition-colors",
                      computerSub === sub.id ? "bg-raised font-medium text-ink shadow-xs" : "text-muted hover:text-ink",
                    )}
                  >
                    {sub.id === "screen" && <Monitor size={12} aria-hidden="true" />}
                    {sub.label}
                  </button>
                ))}
              </div>

              {computerSub === "screen" && <div className="min-w-0">{screenContent}</div>}
              {computerSub === "browser" && (
                <div className="min-h-[24rem]">
                  <BrowserPanel key={agent.id} agentId={agent.id} agentName={agent.name} onAskAgent={onAskAgent} />
                </div>
              )}
              {computerSub === "routines" && <WorkspaceRoutines agent={agent} />}
            </div>
          )}
        </div>
      )}
    </RightPanelShell>
  );
}

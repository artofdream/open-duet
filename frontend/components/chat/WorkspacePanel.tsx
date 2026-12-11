"use client";

import * as RadixDialog from "@radix-ui/react-dialog";
import { CalendarClock, Database, Globe, Monitor, Settings, X } from "lucide-react";
import Link from "next/link";
import { useState, type ReactNode } from "react";
import type { Agent } from "@/lib/api";
import { cn } from "@/lib/cn";
import { useT } from "@/lib/use-i18n";
import {
  WORKSPACE_TABS,
  WORKSPACE_TAB_LABELS,
  moveWorkspaceTab,
  scrollTabsOnWheel,
  workspacePanelAriaProps,
  workspaceTabAriaProps,
  type WorkspaceTab,
} from "@/lib/workspace-panel-tabs";
import { BrowserPanel } from "./BrowserPanel";
import { DataPanel } from "./DataPanel";
import { RightPanelShell } from "./RightPanelShell";
import { WorkspaceRoutines } from "./WorkspaceRoutines";

const TAB_ICONS: Record<WorkspaceTab, typeof Monitor> = {
  screen: Monitor,
  routines: CalendarClock,
  browser: Globe,
  data: Database,
};

const CLOSE_BTN =
  "inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink touch:size-10";

export function WorkspacePanel({
  agent,
  agents = [],
  onSelectAgent,
  inline,
  activeTab,
  onSelectTab,
  onOpenAgentSettings,
  onClose,
  onAskAgent,
  computerLive,
  screenContent,
  requestedDataCard,
  dataRefreshNonce,
}: {
  agent: Agent | null;
  agents?: Agent[];
  onSelectAgent?: (agentId: number) => void;
  inline: boolean;
  activeTab: WorkspaceTab;
  onSelectTab: (tab: WorkspaceTab) => void;
  onOpenAgentSettings?: () => void;
  onClose: () => void;
  onAskAgent?: (prompt: string) => void;
  computerLive?: boolean;
  screenContent: ReactNode;
  requestedDataCard?: { id: string; requestId: number } | null;
  dataRefreshNonce?: number;
}) {
  const t = useT();
  const [browserLive, setBrowserLive] = useState(false);

  const header = (
    <header className="relative flex shrink-0 items-center justify-center px-3 py-2.5 pt-[max(0.625rem,env(safe-area-inset-top))]">
      {!inline ? (
        <RadixDialog.Title className="sr-only">
          {agent ? `Workspace · ${agent.name}` : "Workspace"}
        </RadixDialog.Title>
      ) : null}
      {onOpenAgentSettings && agent ? (
        <button
          type="button"
          onClick={onOpenAgentSettings}
          title={`${agent.name} settings`}
          aria-label={`${agent.name} settings`}
          className={cn(CLOSE_BTN, "absolute left-2 top-1/2 -translate-y-1/2")}
        >
          <Settings size={16} aria-hidden="true" />
        </button>
      ) : (
        <Link
          href="/settings/engines"
          title="Computer & engine settings"
          aria-label="Computer & engine settings"
          className={cn(CLOSE_BTN, "absolute left-2 top-1/2 -translate-y-1/2")}
        >
          <Settings size={16} aria-hidden="true" />
        </Link>
      )}
      <div className="mx-9 flex min-w-0 justify-center">
        <div
          role="tablist"
          aria-label="Workspace views"
          onWheel={scrollTabsOnWheel}
          onKeyDown={(event) => moveWorkspaceTab(event, activeTab, onSelectTab)}
          className="inline-flex max-w-full touch-pan-x items-center gap-0.5 overflow-x-auto whitespace-nowrap rounded-full bg-inset p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {WORKSPACE_TABS.map((tab) => {
            const Icon = TAB_ICONS[tab];
            const selected = activeTab === tab;
            const liveDot = (tab === "screen" && computerLive) || (tab === "browser" && browserLive);
            return (
              <button
                key={tab}
                type="button"
                {...workspaceTabAriaProps(tab, selected)}
                onClick={() => onSelectTab(tab)}
                className={cn(
                  "inline-flex cursor-pointer items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-colors",
                  selected
                    ? "bg-raised text-ink shadow-xs"
                    : "text-muted hover:text-ink",
                )}
              >
                <Icon size={13} aria-hidden="true" />
                <span>{WORKSPACE_TAB_LABELS[tab]}</span>
                {liveDot ? (
                  <span
                    className="size-1.5 rounded-full bg-success"
                    role="img"
                    aria-label="Live"
                  />
                ) : null}
              </button>
            );
          })}
        </div>
      </div>

      {inline ? (
        <button
          type="button"
          aria-label={t("common.close")}
          title={t("common.close")}
          onClick={onClose}
          className={cn(CLOSE_BTN, "absolute right-2 top-1/2 -translate-y-1/2")}
        >
          <X size={17} aria-hidden="true" />
        </button>
      ) : (
        <RadixDialog.Close
          aria-label={t("common.close")}
          title={t("common.close")}
          className={cn(CLOSE_BTN, "absolute right-2 top-1/2 -translate-y-1/2")}
        >
          <X size={17} aria-hidden="true" />
        </RadixDialog.Close>
      )}
    </header>
  );

  const noAgentNotice = (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-xs text-muted">
      <p className="text-sm font-medium text-ink">No agent selected</p>
      <p className="max-w-xs">
        {agents.length > 0
          ? "Select an agent to use its Screen, Routines, Browser, and Data workspace."
          : "Create an agent in Settings to use the workspace panel."}
      </p>
      {agents.length > 0 && onSelectAgent ? (
        <div className="flex flex-wrap justify-center gap-2 pt-1">
          {agents.map((candidate) => (
            <button
              key={candidate.id}
              type="button"
              onClick={() => onSelectAgent(candidate.id)}
              className="cursor-pointer rounded-full border border-accent/40 bg-accent/10 px-3 py-1.5 text-xs font-medium text-accent hover:bg-accent/20"
            >
              Use {candidate.name}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );

  const body = (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {activeTab === "screen" && (
        <div {...workspacePanelAriaProps("screen")} className="min-h-0 flex-1 overflow-y-auto p-4 outline-none">
          {screenContent}
        </div>
      )}
      {activeTab === "browser" && (
        <div {...workspacePanelAriaProps("browser")} className="flex min-h-0 flex-1 flex-col p-3 outline-none">
          {agent ? (
            <BrowserPanel
              key={agent.id}
              agentId={agent.id}
              agentName={agent.name}
              onLiveChange={setBrowserLive}
              onAskAgent={onAskAgent}
            />
          ) : (
            noAgentNotice
          )}
        </div>
      )}
      {activeTab === "routines" && (
        <div {...workspacePanelAriaProps("routines")} className="min-h-0 flex-1 overflow-y-auto p-4 outline-none">
          {agent ? <WorkspaceRoutines agent={agent} /> : noAgentNotice}
        </div>
      )}
      {activeTab === "data" && (
        <div {...workspacePanelAriaProps("data")} className="flex min-h-0 flex-1 flex-col outline-none">
          {agent ? (
            <DataPanel
              agentId={agent.id}
              agentName={agent.name}
              requestedCard={requestedDataCard}
              refreshNonce={dataRefreshNonce}
            />
          ) : (
            noAgentNotice
          )}
        </div>
      )}
    </div>
  );

  return (
    <RightPanelShell
      inline={inline}
      ariaLabel={agent ? `Workspace · ${agent.name}` : "Workspace"}
      resizeLabel="Resize workspace panel"
      onClose={onClose}
      header={header}
    >
      {body}
    </RightPanelShell>
  );
}

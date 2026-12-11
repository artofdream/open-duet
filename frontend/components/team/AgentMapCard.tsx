"use client";

import { Crown, MessageCircle, Monitor, MoreHorizontal, Settings } from "lucide-react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { EngineMark } from "@/components/chat/ModelPicker";
import { Avatar } from "@/components/ui/Avatar";
import { Menu, MenuItem, MenuSeparator } from "@/components/ui/Menu";
import { Tooltip } from "@/components/ui/Tooltip";
import type { AgentInspectorSectionId } from "@/lib/agent-inspector-sections";
import { modelLabel } from "@/lib/agents";
import { cn } from "@/lib/cn";
import { CARD_HEIGHT, CARD_WIDTH } from "@/lib/team-canvas";
import { teamMapStatus, type TeamMapAgentLike } from "@/lib/team-map";

const TONE_DOT = {
  success: "bg-success",
  warning: "bg-warning",
  idle: "bg-muted/55",
} as const;

function providerTitle(provider: string | undefined): string {
  if (!provider) return "Default";
  if (provider === "claude") return "Claude";
  if (provider === "codex") return "Codex";
  if (provider === "gemini") return "Gemini";
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}

export function AgentMapCard({
  agent,
  isLead,
  working = false,
  waiting = false,
  selected = false,
  selectedControl = null,
  browserActive = false,
  tagged = false,
  sentPulse = false,
  moving = false,
  connected = false,
  canManage = true,
  onStartDrag,
  onOpenChat,
  onOpenSettings,
  onToggleDepartmentLead,
}: {
  agent: TeamMapAgentLike;
  isLead: boolean;
  working?: boolean;
  waiting?: boolean;
  selected?: boolean;
  selectedControl?: "identity" | "access" | "model" | null;
  browserActive?: boolean;
  tagged?: boolean;
  sentPulse?: boolean;
  moving?: boolean;
  connected?: boolean;
  canManage?: boolean;
  onStartDrag?: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onOpenChat: (agentId: number) => void;
  onOpenSettings: (agentId: number, section?: AgentInspectorSectionId) => void;
  onToggleDepartmentLead?: (agentId: number, next: boolean) => void;
}) {
  const status = teamMapStatus({ working, waiting });
  const engineModel = modelLabel(agent.model ?? null) || providerTitle(agent.provider);

  return (
    <article
      data-agent-card={agent.id}
      onPointerDown={onStartDrag}
      style={{ width: CARD_WIDTH, height: CARD_HEIGHT }}
      className={cn(
        "group relative flex shrink-0 select-none flex-col overflow-hidden rounded-xl border bg-raised shadow-xs transition-all duration-150",
        canManage ? "cursor-grab active:cursor-grabbing" : "cursor-default",
        moving && "opacity-50 ring-2 ring-accent/40",
        tagged && "border-accent ring-3 ring-accent/25",
        sentPulse && "border-success ring-3 ring-success/30",
        selected && !tagged && !sentPulse && "border-accent ring-1 ring-accent/25",
        connected && !tagged && !selected && "border-accent/50",
        !tagged && !sentPulse && !connected && !selected && "border-line hover:border-muted/60 hover:shadow-sm",
      )}
    >
      {/* Top identity area: drag to move, click to inspect Identity */}
      <div className="flex h-[79px] items-center gap-2.5 px-3.5">
        <button
          type="button"
          onClick={() => onOpenSettings(agent.id, "identity")}
          aria-label={`Inspect ${agent.name}`}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left outline-none"
        >
          <Avatar name={agent.name} agentId={agent.id} size="md" />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1">
              <span className="truncate text-[13px] font-semibold text-ink">{agent.name}</span>
              {isLead && (
                <Tooltip content="Team / Department Lead" side="top">
                  <span className="inline-flex shrink-0 items-center text-warning">
                    <Crown size={12} aria-hidden="true" />
                  </span>
                </Tooltip>
              )}
            </div>
            <p className="mt-0.5 truncate text-[11px] text-muted">
              {agent.title || (isLead ? "Lead" : "AI Assistant")}
            </p>
          </div>
        </button>

        <Menu
          align="end"
          trigger={
            <button
              type="button"
              onPointerDown={(e) => e.stopPropagation()}
              aria-label={`Actions for ${agent.name}`}
              className="shrink-0 rounded-md p-1 text-muted opacity-65 transition-opacity hover:bg-hover hover:text-ink group-hover:opacity-100"
            >
              <MoreHorizontal size={14} />
            </button>
          }
        >
          <MenuItem icon={<MessageCircle size={14} />} onSelect={() => onOpenChat(agent.id)}>
            Open chat
          </MenuItem>
          <MenuItem icon={<Settings size={14} />} onSelect={() => onOpenSettings(agent.id, "identity")}>
            Agent inspector
          </MenuItem>
          <MenuItem icon={<Monitor size={14} />} onSelect={() => onOpenSettings(agent.id, "access")}>
            Computer &amp; access
          </MenuItem>
          <MenuItem icon={<EngineMark engineId={agent.provider ?? ""} size={14} />} onSelect={() => onOpenSettings(agent.id, "model")}>
            Engine &amp; model
          </MenuItem>
          {onToggleDepartmentLead && (
            <>
              <MenuSeparator />
              <MenuItem
                icon={<Crown size={14} />}
                onSelect={() => onToggleDepartmentLead(agent.id, !Boolean(agent.is_department_lead))}
              >
                {agent.is_department_lead ? "Remove department lead" : "Make department lead"}
              </MenuItem>
            </>
          )}
        </Menu>
      </div>

      {/* Bottom utility strip: Chat, Computer/Access, Live status, Engine & Model chip */}
      <div className="flex h-[42px] items-center gap-1 border-t border-line/60 bg-inset/35 px-2">
        <Tooltip content={`Open chat with ${agent.name}`} side="top">
          <button
            type="button"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => onOpenChat(agent.id)}
            aria-label={`Chat with ${agent.name}`}
            className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            <MessageCircle size={13} />
          </button>
        </Tooltip>

        <Tooltip content="Computer, Workspace & Access settings" side="top">
          <button
            type="button"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => onOpenSettings(agent.id, "access")}
            aria-label={`Computer & access for ${agent.name}`}
            className={cn(
              "relative flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors",
              selected && selectedControl === "access"
                ? "border border-accent bg-accent/12 text-ink ring-1 ring-accent/25"
                : "text-muted hover:bg-hover hover:text-ink",
            )}
          >
            <Monitor size={13} />
            {browserActive && (
              <span
                className="absolute right-1 top-1 size-1.5 rounded-full bg-success"
                aria-hidden="true"
              />
            )}
          </button>
        </Tooltip>

        {(working || waiting) && (
          <div className="flex min-w-0 items-center gap-1 text-[10px]">
            <span
              className={cn("size-1.5 shrink-0 rounded-full", TONE_DOT[status.tone], working && "animate-pulse")}
              aria-hidden="true"
            />
            <span className="truncate font-medium text-muted">{status.label}</span>
          </div>
        )}

        <Tooltip content={`Engine: ${providerTitle(agent.provider)} · ${engineModel}`} side="top">
          <button
            type="button"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => onOpenSettings(agent.id, "model")}
            className={cn(
              "ml-auto flex h-7 min-w-0 max-w-[134px] cursor-pointer items-center gap-1.5 rounded-md border px-2 text-[11px] font-medium transition-colors",
              selected && selectedControl === "model"
                ? "border-accent bg-accent/12 text-ink ring-1 ring-accent/25"
                : "border-transparent text-muted hover:bg-hover hover:text-ink",
            )}
          >
            <EngineMark engineId={agent.provider ?? ""} size={12} />
            <span className="truncate">{engineModel}</span>
          </button>
        </Tooltip>
      </div>
    </article>
  );
}

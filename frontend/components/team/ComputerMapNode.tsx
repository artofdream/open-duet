"use client";

import { Globe, Laptop, Monitor } from "lucide-react";
import type { TeamMapComputerSnapshot } from "@/lib/collaboration";
import { cn } from "@/lib/cn";
import { MONITOR_HEIGHT, MONITOR_WIDTH } from "@/lib/team-canvas-computers";
import { Avatar } from "@/components/ui/Avatar";
import type { TeamMapAgentLike } from "@/lib/team-map";

/** Visual computer monitor node shown beside sandboxed agents or shared for local host agents. */
export function ComputerMapNode({
  agents,
  computer,
  frameUrl,
  browserActive = false,
  working,
  shared = false,
  x,
  y,
  onOpen,
}: {
  agents: TeamMapAgentLike[];
  computer?: TeamMapComputerSnapshot;
  frameUrl?: string;
  browserActive?: boolean;
  working: boolean;
  shared?: boolean;
  x: number;
  y: number;
  onOpen: () => void;
}) {
  const isContainer = Boolean(computer);
  const running = working || computer?.state === "running";
  const label = isContainer
    ? `${computer!.provider} · ${computer!.kind}`
    : "This computer";
  const stateLabel = working
    ? "Working"
    : computer?.state
      ? computer.state.charAt(0).toUpperCase() + computer.state.slice(1)
      : "Local";
  const primary = agents[0];

  return (
    <div
      data-computer-node={primary?.id ?? "host"}
      style={{ left: x, top: y, width: MONITOR_WIDTH, height: MONITOR_HEIGHT }}
      className="absolute"
    >
      <button
        type="button"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={onOpen}
        aria-label={`Inspect ${label} for ${agents.map((a) => a.name).join(", ")}`}
        className={cn(
          "relative flex size-full cursor-pointer flex-col justify-between overflow-hidden rounded-xl border bg-[#11141d] p-2 text-left text-white shadow-md transition-transform hover:-translate-y-0.5",
          running ? "border-success/65 ring-2 ring-success/25" : "border-white/12 hover:border-white/25",
        )}
      >
        <div className="relative flex flex-1 flex-col items-center justify-center overflow-hidden rounded-lg bg-[#080a10] text-white/55">
          {frameUrl ? (
            /* eslint-disable-next-line @next/next/no-img-element */
            <img
              src={frameUrl}
              alt=""
              draggable={false}
              className="size-full object-cover"
            />
          ) : (
            <div className="flex flex-col items-center justify-center gap-1">
              {isContainer ? <Monitor size={20} /> : <Laptop size={20} />}
              <span className="text-[10px] text-white/65">
                {running ? "Active runtime" : isContainer ? "Sandbox ready" : shared && agents.length > 1 ? `Shared by ${agents.length} agents` : "Runs on host"}
              </span>
            </div>
          )}

          <div className="absolute inset-x-1.5 top-1.5 flex items-center justify-between gap-1">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-black/65 px-2 py-0.5 text-[10px] font-medium text-white/90 backdrop-blur-[2px]">
              <span
                className={cn(
                  "size-1.5 rounded-full",
                  running ? "bg-success animate-pulse" : "bg-sky-400",
                )}
              />
              {stateLabel}
            </span>
            {(computer?.browser_enabled || browserActive) && (
              <span className="inline-flex items-center gap-1 rounded-full bg-black/65 px-1.5 py-0.5 text-[10px] text-white/80 backdrop-blur-[2px]">
                <Globe size={11} className={browserActive ? "text-success" : "text-white/70"} aria-label="Browser enabled" />
                {browserActive ? "Web" : null}
              </span>
            )}
          </div>
        </div>

        <div className="mt-1.5 flex items-center gap-1.5 px-0.5">
          <div className="flex shrink-0 -space-x-1.5">
            {agents.slice(0, 3).map((agent) => (
              <span key={agent.id} className="rounded-full ring-2 ring-[#11141d]">
                <Avatar name={agent.name} agentId={agent.id} size="sm" />
              </span>
            ))}
          </div>
          <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-white/90">
            {label}
          </span>
        </div>
      </button>
    </div>
  );
}

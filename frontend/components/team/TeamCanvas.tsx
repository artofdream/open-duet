"use client";

import {
  ArrowRight,
  BookOpen,
  Brain,
  Maximize2,
  MoreHorizontal,
  Pencil,
  RotateCcw,
  SlidersHorizontal,
  Trash2,
  Users,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import type { AgentInspectorSectionId } from "@/lib/agent-inspector-sections";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import type { DepartmentCoordination, TeamMapComputerSnapshot } from "@/lib/collaboration";
import { Menu, MenuItem, MenuSeparator } from "@/components/ui/Menu";
import { Tooltip } from "@/components/ui/Tooltip";
import { cn } from "@/lib/cn";
import {
  CARD_GAP,
  HEADER_HEIGHT,
  TEAM_CANVAS_ORDER_KEY,
  TEAM_CANVAS_POSITIONS_KEY,
  TEAM_PADDING,
  fitTeamTiles,
  layoutTeamTiles,
  orderAgents,
  parseStoredOrder,
  parseStoredPositions,
  reorderAgents,
  zoomAt,
  type CanvasView,
  type Point,
} from "@/lib/team-canvas";
import { polylinePath, teamComputerGeometry } from "@/lib/team-canvas-computers";
import { departmentLinkLines } from "@/lib/team-canvas-dept-links";
import { agentCardBoxes, handoffLines } from "@/lib/team-canvas-handoffs";
import {
  isAgentLeadForMap,
  type TeamMapAgentLike,
  type TeamMapEdge,
  type TeamMapSection,
} from "@/lib/team-map";
import { AgentMapCard } from "./AgentMapCard";
import { ComputerMapNode } from "./ComputerMapNode";

type GestureState =
  | {
      kind: "pan";
      pointerId: number;
      start: Point;
      originView: CanvasView;
      moved: boolean;
    }
  | {
      kind: "tile";
      pointerId: number;
      key: string;
      start: Point;
      originTile: Point;
      scale: number;
      moved: boolean;
    }
  | {
      kind: "agent";
      pointerId: number;
      agent: TeamMapAgentLike;
      fromSection: string;
      start: Point;
      moved: boolean;
    };

export function TeamCanvas({
  sections,
  edges,
  coordination,
  globalLeadId,
  workingAgentIds,
  waitingAgentIds,
  computersByAgent,
  activeBrowserIds,
  screenFrames = {},
  showComputers,
  selectedAgentId = null,
  selectedControl = null,
  taggedAgentIds,
  sentAgentIds,
  canManage,
  bottomInset = 96,
  onMoveAgentToSection,
  onOpenChat,
  onOpenSettings,
  onInspectComputer,
  onToggleDepartmentLead,
  onAssignDepartment,
  onEditBrief,
  onEditMemory,
  onEditDefaults,
  onRenameDepartment,
  onDeleteDepartment,
}: {
  sections: TeamMapSection[];
  edges: TeamMapEdge[];
  coordination: DepartmentCoordination;
  globalLeadId: number | null;
  workingAgentIds: ReadonlySet<number>;
  waitingAgentIds: ReadonlySet<number>;
  computersByAgent: Map<number, TeamMapComputerSnapshot>;
  activeBrowserIds?: ReadonlySet<number>;
  screenFrames?: Readonly<Record<number, string>>;
  showComputers: boolean;
  selectedAgentId?: number | null;
  selectedControl?: "identity" | "access" | "model" | null;
  taggedAgentIds: readonly number[];
  sentAgentIds: readonly number[];
  canManage: boolean;
  bottomInset?: number;
  onMoveAgentToSection: (agent: TeamMapAgentLike, destinationSection: string) => void;
  onOpenChat: (agentId: number) => void;
  onOpenSettings: (agentId: number, section?: AgentInspectorSectionId) => void;
  onInspectComputer?: (agentId: number) => void;
  onToggleDepartmentLead?: (agentId: number, next: boolean) => void;
  onAssignDepartment: (section: string) => void;
  onEditBrief: (section: string) => void;
  onEditMemory?: (section: string) => void;
  onEditDefaults: (section: string) => void;
  onRenameDepartment: (section: string) => void;
  onDeleteDepartment: (section: string) => void;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const gestureRef = useRef<GestureState | null>(null);
  const suppressClickRef = useRef(false);

  const [positions, setPositions] = useState<Record<string, Point>>(() =>
    typeof window !== "undefined" ? parseStoredPositions(window.localStorage.getItem(TEAM_CANVAS_POSITIONS_KEY)) : {},
  );
  const [orders, setOrders] = useState<Record<string, number[]>>(() =>
    typeof window !== "undefined" ? parseStoredOrder(window.localStorage.getItem(TEAM_CANVAS_ORDER_KEY)) : {},
  );
  const [view, setView] = useState<CanvasView>({ x: 40, y: 40, scale: 1 });
  const [fittedOnce, setFittedOnce] = useState(false);
  const [draggedAgent, setDraggedAgent] = useState<{ agent: TeamMapAgentLike; fromSection: string } | null>(null);
  const [dropTargetKey, setDropTargetKey] = useState<string | null>(null);

  const tiles = useMemo(
    () => layoutTeamTiles(sections, positions, showComputers),
    [sections, positions, showComputers],
  );

  const sandboxedIds = useMemo(
    () => new Set(computersByAgent.keys()),
    [computersByAgent],
  );

  const computerGeometries = useMemo(
    () =>
      showComputers
        ? sections.map((sec) => teamComputerGeometry(sec, orders[sec.key] ?? [], sandboxedIds))
        : sections.map(() => null),
    [showComputers, sections, orders, sandboxedIds],
  );

  const cardBoxes = useMemo(
    () => agentCardBoxes(sections, tiles, orders, showComputers),
    [sections, tiles, orders, showComputers],
  );

  const activeHandoffs = useMemo(
    () => handoffLines(edges, cardBoxes),
    [edges, cardBoxes],
  );

  const deptLinks = useMemo(
    () => departmentLinkLines(sections, tiles, coordination),
    [sections, tiles, coordination],
  );

  const agentLookup = useMemo(
    () => new Map(sections.flatMap((s) => [...s.leads, ...s.members]).map((a) => [a.id, a])),
    [sections],
  );

  const savePositions = useCallback((next: Record<string, Point>) => {
    setPositions(next);
    try {
      window.localStorage.setItem(TEAM_CANVAS_POSITIONS_KEY, JSON.stringify(next));
    } catch {}
  }, []);

  const saveOrders = useCallback((next: Record<string, number[]>) => {
    setOrders(next);
    try {
      window.localStorage.setItem(TEAM_CANVAS_ORDER_KEY, JSON.stringify(next));
    } catch {}
  }, []);

  const handleFit = useCallback(() => {
    const el = viewportRef.current;
    if (!el || tiles.length === 0) return;
    const rect = el.getBoundingClientRect();
    setView(fitTeamTiles(tiles, { width: rect.width, height: rect.height }, bottomInset));
    setFittedOnce(true);
  }, [tiles, bottomInset]);

  useEffect(() => {
    if (fittedOnce || tiles.length === 0) return;
    const id = requestAnimationFrame(() => handleFit());
    return () => cancelAnimationFrame(id);
  }, [fittedOnce, tiles.length, handleFit]);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    let prev = el.getBoundingClientRect();
    const observer = new ResizeObserver(() => {
      const next = el.getBoundingClientRect();
      if (next.width === prev.width && next.height === prev.height) return;
      const dw = next.width - prev.width;
      const dh = next.height - prev.height;
      prev = next;
      setView((v) => ({ ...v, x: v.x + dw / 2, y: v.y + dh / 2 }));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const handleZoomFactor = (factor: number) => {
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!rect) return;
    setView((prev) => zoomAt(prev, prev.scale * factor, { x: rect.width / 2, y: rect.height / 2 }));
  };

  const resetLayout = () => {
    savePositions({});
    setFittedOnce(false);
  };

  const handleCanvasPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    // Portaled Radix menus/dialogs bubble React synthetic events to viewportRef even though
    // their DOM lives on document.body; ignore anything outside the canvas DOM or interactive controls.
    if (!target || !event.currentTarget.contains(target)) return;
    if (target.closest("[data-team-key], [data-canvas-controls]")) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    gestureRef.current = {
      kind: "pan",
      pointerId: event.pointerId,
      start: { x: event.clientX, y: event.clientY },
      originView: view,
      moved: false,
    };
  };

  const handleTilePointerDown = (key: string, tilePos: Point, event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (!target || !event.currentTarget.contains(target)) return;
    event.stopPropagation();
    viewportRef.current?.setPointerCapture(event.pointerId);
    gestureRef.current = {
      kind: "tile",
      pointerId: event.pointerId,
      key,
      start: { x: event.clientX, y: event.clientY },
      originTile: tilePos,
      scale: view.scale,
      moved: false,
    };
  };

  const handleAgentPointerDown = (
    agent: TeamMapAgentLike,
    sectionKey: string,
    event: ReactPointerEvent<HTMLDivElement>,
  ) => {
    if (!canManage || event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (!target || !viewportRef.current?.contains(target)) return;
    if (target.closest("a, [role='menuitem'], [role='menu']")) return;
    event.stopPropagation();
    viewportRef.current?.setPointerCapture(event.pointerId);
    setDraggedAgent({ agent, fromSection: sectionKey });
    gestureRef.current = {
      kind: "agent",
      pointerId: event.pointerId,
      agent,
      fromSection: sectionKey,
      start: { x: event.clientX, y: event.clientY },
      moved: false,
    };
  };

  const findSectionAt = (clientX: number, clientY: number): string | null => {
    const stack = document.elementsFromPoint(clientX, clientY);
    for (const el of stack) {
      const tile = (el as HTMLElement).closest<HTMLElement>("[data-team-key]");
      if (tile && viewportRef.current?.contains(tile)) {
        return tile.dataset.teamKey ?? null;
      }
    }
    return null;
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const g = gestureRef.current;
    if (!g || g.pointerId !== event.pointerId) return;
    const dx = event.clientX - g.start.x;
    const dy = event.clientY - g.start.y;
    if (!g.moved && Math.hypot(dx, dy) < 5) return;
    g.moved = true;

    if (g.kind === "pan") {
      setView({
        ...g.originView,
        x: g.originView.x + dx,
        y: g.originView.y + dy,
      });
    } else if (g.kind === "tile") {
      setPositions((prev) => ({
        ...prev,
        [g.key]: {
          x: Math.round(g.originTile.x + dx / g.scale),
          y: Math.round(g.originTile.y + dy / g.scale),
        },
      }));
    } else if (g.kind === "agent") {
      setDropTargetKey(findSectionAt(event.clientX, event.clientY));
    }
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>, cancelled = false) => {
    const g = gestureRef.current;
    if (!g || g.pointerId !== event.pointerId) return;
    gestureRef.current = null;
    if (viewportRef.current?.hasPointerCapture(event.pointerId)) {
      viewportRef.current.releasePointerCapture(event.pointerId);
    }
    setDraggedAgent(null);
    setDropTargetKey(null);
    if (cancelled || !g.moved) return;

    suppressClickRef.current = true;
    window.setTimeout(() => {
      suppressClickRef.current = false;
    }, 0);

    if (g.kind === "tile") {
      const next = {
        ...positions,
        [g.key]: {
          x: Math.round(g.originTile.x + (event.clientX - g.start.x) / g.scale),
          y: Math.round(g.originTile.y + (event.clientY - g.start.y) / g.scale),
        },
      };
      savePositions(next);
    } else if (g.kind === "agent") {
      const dest = findSectionAt(event.clientX, event.clientY);
      if (dest !== null && dest !== g.fromSection) {
        onMoveAgentToSection(g.agent, dest);
      } else if (dest === g.fromSection) {
        const sec = sections.find((s) => s.key === dest);
        if (sec) {
          const allInSec = [...sec.leads, ...sec.members];
          const direction = event.clientY - g.start.y > 0 ? 1 : -1;
          const ordered = orderAgents(allInSec, orders[dest] ?? []);
          const currentIndex = ordered.findIndex((a) => a.id === g.agent.id);
          if (currentIndex >= 0) {
            const nextIds = reorderAgents(allInSec, orders[dest] ?? [], g.agent.id, currentIndex + direction);
            saveOrders({ ...orders, [dest]: nextIds });
          }
        }
      }
    }
  };

  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.target as Node)) return;
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault();
      const rect = viewportRef.current?.getBoundingClientRect();
      if (!rect) return;
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
      setView((prev) =>
        zoomAt(prev, prev.scale * factor, { x: event.clientX - rect.left, y: event.clientY - rect.top }),
      );
      return;
    }
    setView((prev) => ({
      ...prev,
      x: prev.x - event.deltaX,
      y: prev.y - event.deltaY,
    }));
  };

  return (
    <div
      ref={viewportRef}
      role="region"
      aria-label="Team topology canvas"
      tabIndex={0}
      onPointerDown={handleCanvasPointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(e) => handlePointerUp(e)}
      onPointerCancel={(e) => handlePointerUp(e, true)}
      onWheel={handleWheel}
      onClickCapture={(e) => {
        if (!e.currentTarget.contains(e.target as Node)) return;
        if (suppressClickRef.current) {
          suppressClickRef.current = false;
          e.preventDefault();
          e.stopPropagation();
        }
      }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "+" || e.key === "=") {
          e.preventDefault();
          handleZoomFactor(1.15);
        } else if (e.key === "-") {
          e.preventDefault();
          handleZoomFactor(1 / 1.15);
        } else if (e.key === "0") {
          e.preventDefault();
          handleFit();
        }
      }}
      style={{
        backgroundImage:
          "radial-gradient(circle, color-mix(in srgb, var(--color-muted) 26%, transparent) 1px, transparent 1px)",
        backgroundSize: `${24 * view.scale}px ${24 * view.scale}px`,
        backgroundPosition: `${view.x}px ${view.y}px`,
      }}
      className="relative min-h-0 flex-1 touch-none overflow-hidden bg-app outline-none select-none"
    >
      <div
        data-canvas-world
        style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
        className="absolute left-0 top-0 origin-top-left"
      >
        {/* Cross-department links + Live handoff / collaboration curves */}
        <svg
          aria-hidden="true"
          className="pointer-events-none absolute left-0 top-0 overflow-visible"
          width={1}
          height={1}
        >
          {deptLinks.map((link) => (
            <g key={link.key}>
              <path
                d={link.path}
                fill="none"
                strokeWidth={2}
                strokeDasharray={link.mode === "chiefs" ? "6 4" : undefined}
                className="stroke-accent/45"
              />
              <g transform={`translate(${link.label.x}, ${link.label.y})`}>
                <rect
                  x={-44}
                  y={-10}
                  width={88}
                  height={20}
                  rx={10}
                  className="fill-raised stroke-accent/35"
                />
                <text
                  textAnchor="middle"
                  dominantBaseline="central"
                  className="fill-accent text-[10px] font-medium"
                >
                  {link.mode === "chiefs" ? "Leads linked" : "Coordinating"}
                </text>
              </g>
            </g>
          ))}

          {activeHandoffs.map((line) => (
            <g key={line.key}>
              <path
                d={line.path}
                fill="none"
                strokeWidth={line.state === "running" ? 2.5 : 1.75}
                strokeDasharray={line.state === "running" ? "8 5" : line.state === "queued" ? "5 4" : undefined}
                className={cn(
                  line.state === "running"
                    ? "animate-pulse stroke-success"
                    : line.state === "queued"
                      ? "stroke-warning"
                      : "stroke-muted/45",
                )}
              />
              {line.arrow && (
                <path
                  d={line.arrow}
                  className={line.state === "running" ? "fill-success" : "fill-warning"}
                />
              )}
            </g>
          ))}
        </svg>

        {/* Department / Section Tiles */}
        {sections.map((section, index) => {
          const tile = tiles[index];
          if (!tile) return null;
          const compGeom = computerGeometries[index] ?? null;
          const savedOrder = orders[section.key] ?? [];
          const leads = orderAgents(section.leads, savedOrder);
          const members = orderAgents(section.members, savedOrder);
          const totalAgents = leads.length + members.length;
          const hierarchy = leads.length > 0 && members.length > 0;
          const isDropping = Boolean(
            draggedAgent &&
              dropTargetKey === section.key &&
              draggedAgent.fromSection !== section.key,
          );

          const renderCard = (agent: TeamMapAgentLike) => (
            <AgentMapCard
              key={agent.id}
              agent={agent}
              isLead={isAgentLeadForMap(agent, globalLeadId)}
              working={workingAgentIds.has(agent.id)}
              waiting={waitingAgentIds.has(agent.id)}
              selected={selectedAgentId === agent.id}
              selectedControl={selectedAgentId === agent.id ? selectedControl : null}
              browserActive={activeBrowserIds?.has(agent.id) ?? false}
              tagged={taggedAgentIds.includes(agent.id)}
              sentPulse={sentAgentIds.includes(agent.id)}
              moving={draggedAgent?.agent.id === agent.id}
              canManage={canManage}
              onStartDrag={(e) => handleAgentPointerDown(agent, section.key, e)}
              onOpenChat={onOpenChat}
              onOpenSettings={onOpenSettings}
              onToggleDepartmentLead={onToggleDepartmentLead}
            />
          );

          return (
            <section
              key={section.key || "__general__"}
              data-team-key={section.key}
              aria-label={`${section.name} department`}
              style={{ left: tile.x, top: tile.y, width: tile.width, height: tile.height }}
              className={cn(
                "absolute rounded-2xl border bg-surface/95 shadow-sm transition-shadow",
                isDropping ? "border-accent ring-2 ring-accent/30" : "border-line/85",
              )}
            >
              {isDropping && draggedAgent && (
                <div className="pointer-events-none absolute -top-7 left-3 z-30 rounded-md bg-accent px-2 py-1 text-[10px] font-medium text-surface shadow-sm">
                  Move {draggedAgent.agent.name} to {section.name}
                </div>
              )}

              <header
                style={{ height: HEADER_HEIGHT }}
                className="flex items-center gap-2 rounded-t-2xl border-b border-line/60 bg-inset/45 px-4"
              >
                <button
                  type="button"
                  data-arrange-team={section.key}
                  onPointerDown={(e) => handleTilePointerDown(section.key, { x: tile.x, y: tile.y }, e)}
                  className="min-w-0 flex-1 cursor-grab truncate text-left text-[13px] font-semibold tracking-tight text-ink active:cursor-grabbing"
                >
                  {section.name}
                </button>
                <span className="shrink-0 rounded-full bg-inset px-2 py-0.5 text-[11px] font-medium tabular-nums text-muted">
                  {totalAgents}
                </span>

                {canManage && (
                  <Menu
                    align="end"
                    trigger={
                      <button
                        type="button"
                        onPointerDown={(e) => e.stopPropagation()}
                        aria-label={`Manage ${section.name}`}
                        className="rounded-md p-1 text-muted hover:bg-hover hover:text-ink"
                      >
                        <MoreHorizontal size={16} />
                      </button>
                    }
                  >
                    <MenuItem icon={<Users size={14} />} onSelect={() => onAssignDepartment(section.key)}>
                      {`Move agents to ${section.name}`}
                    </MenuItem>
                    {section.key && (
                      <MenuItem icon={<SlidersHorizontal size={14} />} onSelect={() => onEditDefaults(section.key)}>
                        Defaults
                      </MenuItem>
                    )}
                    <MenuItem icon={<BookOpen size={14} />} onSelect={() => onEditBrief(section.key)}>
                      Shared instructions
                    </MenuItem>
                    {onEditMemory && (
                      <MenuItem icon={<Brain size={14} />} onSelect={() => onEditMemory(section.key)}>
                        Department memory
                      </MenuItem>
                    )}
                    {section.key && (
                      <>
                        <MenuItem icon={<Pencil size={14} />} onSelect={() => onRenameDepartment(section.key)}>
                          Rename department
                        </MenuItem>
                        <MenuSeparator />
                        <MenuItem danger icon={<Trash2 size={14} />} onSelect={() => onDeleteDepartment(section.key)}>
                          Delete department
                        </MenuItem>
                      </>
                    )}
                  </Menu>
                )}
              </header>

              {compGeom ? (
                <>
                  <svg
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 overflow-visible"
                    width={tile.width}
                    height={tile.height}
                  >
                    {compGeom.tree.map((pts, i) => (
                      <path
                        key={`tree-${i}`}
                        d={polylinePath(pts)}
                        fill="none"
                        strokeWidth={1.5}
                        className="stroke-muted/35"
                      />
                    ))}
                    {compGeom.links.map((link) => {
                      const active = workingAgentIds.has(link.agentId);
                      return (
                        <path
                          key={`clink-${link.agentId}`}
                          d={polylinePath(link.points)}
                          fill="none"
                          strokeWidth={active ? 2.25 : 1.5}
                          strokeDasharray={active ? "6 4" : undefined}
                          className={active ? "animate-pulse stroke-success" : "stroke-muted/40"}
                        />
                      );
                    })}
                  </svg>
                  {compGeom.cards.map((card) => {
                    const agent = agentLookup.get(card.agentId);
                    return agent ? (
                      <div key={agent.id} className="absolute" style={{ left: card.x, top: card.y }}>
                        {renderCard(agent)}
                      </div>
                    ) : null;
                  })}
                  {compGeom.monitors.map((mon) => {
                    const monAgents = mon.agentIds.flatMap((id) => {
                      const a = agentLookup.get(id);
                      return a ? [a] : [];
                    });
                    if (monAgents.length === 0) return null;
                    const primary = monAgents[0]!;
                    return (
                      <ComputerMapNode
                        key={mon.id}
                        agents={monAgents}
                        computer={mon.shared ? undefined : computersByAgent.get(primary.id)}
                        frameUrl={mon.shared ? undefined : screenFrames[primary.id]}
                        browserActive={monAgents.some((a) => activeBrowserIds?.has(a.id))}
                        working={monAgents.some((a) => workingAgentIds.has(a.id))}
                        shared={mon.shared}
                        x={mon.x}
                        y={mon.y}
                        onOpen={() => (onInspectComputer ? onInspectComputer(primary.id) : onOpenSettings(primary.id, "access"))}
                      />
                    );
                  })}
                </>
              ) : (
                <div style={{ padding: TEAM_PADDING }} className="flex items-center">
                  {leads.length > 0 && (
                    <div style={{ gap: CARD_GAP }} className="flex flex-col">
                      {leads.map(renderCard)}
                    </div>
                  )}
                  {hierarchy && (
                    <div className="flex w-10 shrink-0 justify-center text-muted/45" aria-hidden="true">
                      <ArrowRight size={20} strokeWidth={1.5} />
                    </div>
                  )}
                  {members.length > 0 && (
                    <div style={{ gap: CARD_GAP }} className="flex flex-col">
                      {members.map(renderCard)}
                    </div>
                  )}
                  {totalAgents === 0 && (
                    <div className="flex h-[122px] w-[236px] items-center justify-center rounded-xl border border-dashed border-line px-4 text-center text-xs text-muted">
                      Drag an agent here or click Assign agents
                    </div>
                  )}
                </div>
              )}
            </section>
          );
        })}
      </div>

      {/* Bottom-right Zoom & Fit Controls */}
      <div
        data-canvas-controls
        className="absolute bottom-4 right-4 z-20 flex items-center gap-1 rounded-xl border border-line bg-raised/95 p-1 shadow-md backdrop-blur-xs"
      >
        <Tooltip content="Zoom out" shortcut="-" side="top">
          <button
            type="button"
            onClick={() => handleZoomFactor(1 / 1.15)}
            aria-label="Zoom out"
            className="cursor-pointer rounded-lg p-1.5 text-muted hover:bg-hover hover:text-ink"
          >
            <ZoomOut size={15} />
          </button>
        </Tooltip>
        <span className="min-w-10 text-center text-[11px] font-medium tabular-nums text-muted">
          {Math.round(view.scale * 100)}%
        </span>
        <Tooltip content="Zoom in" shortcut="+" side="top">
          <button
            type="button"
            onClick={() => handleZoomFactor(1.15)}
            aria-label="Zoom in"
            className="cursor-pointer rounded-lg p-1.5 text-muted hover:bg-hover hover:text-ink"
          >
            <ZoomIn size={15} />
          </button>
        </Tooltip>
        <Tooltip content="Fit all teams" shortcut="0" side="top">
          <button
            type="button"
            onClick={handleFit}
            aria-label="Fit all teams"
            className="cursor-pointer rounded-lg p-1.5 text-muted hover:bg-hover hover:text-ink"
          >
            <Maximize2 size={15} />
          </button>
        </Tooltip>
        <Tooltip content="Reset tile layout" side="top">
          <button
            type="button"
            onClick={resetLayout}
            aria-label="Reset tile layout"
            className="cursor-pointer rounded-lg p-1.5 text-muted hover:bg-hover hover:text-ink"
          >
            <RotateCcw size={14} />
          </button>
        </Tooltip>
      </div>
    </div>
  );
}

"use client";

import {
  Box,
  ChevronDown,
  ChevronRight,
  Monitor,
  Network,
  Plus,
  RefreshCw,
  Users,
  UsersRound,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, ApiError, type Agent, type Engine } from "@/lib/api";
import type { AgentInspectorSectionId } from "@/lib/agent-inspector-sections";
import {
  collaboration,
  type DepartmentMetaSnapshot,
  type TeamMapSnapshot,
  type TeamState,
} from "@/lib/collaboration";
import { cn } from "@/lib/cn";
import { useMapScreens } from "@/lib/map-screens";
import {
  TEAM_CANVAS_ORDER_KEY,
  TEAM_CANVAS_POSITIONS_KEY,
  parseStoredOrder,
  parseStoredPositions,
} from "@/lib/team-canvas";
import {
  buildTeamMapEdges,
  buildTeamMapSections,
  teamMapAgentCount,
  type TeamMapAgentLike,
  type TeamMapEdge,
} from "@/lib/team-map";
import { useMediaQuery } from "@/lib/use-media-query";
import type { WorkspaceTab } from "@/lib/workspace-panel-tabs";
import { AgentSettingsSidePanel } from "@/components/chat/AgentSettingsSidePanel";
import { AgentsPanel } from "@/components/chat/AgentsPanel";
import { ComputerView } from "@/components/chat/ComputerPanel";
import { TeamPanel } from "@/components/chat/TeamPanel";
import { WorkspacePanel } from "@/components/chat/WorkspacePanel";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Dialog } from "@/components/ui/Dialog";
import { Button } from "@/components/ui/Button";
import { Menu, MenuItem, MenuSeparator } from "@/components/ui/Menu";
import {
  AssignDepartmentDialog,
  CoordinationDialog,
  DepartmentBriefDialog,
  DepartmentDefaultsDialog,
  DepartmentMemoryDialog,
} from "./DepartmentDialogs";
import { DesktopsDrawer } from "./DesktopsDrawer";
import { MapComposer } from "./MapComposer";
import { TeamCanvas } from "./TeamCanvas";

const EMPTY_META: DepartmentMetaSnapshot = {
  sections: [],
  briefs: {},
  memory_keys: {},
  defaults: {},
  coordination: { enabled: false, mode: "all", links: [] },
};

const EMPTY_SNAPSHOT: TeamMapSnapshot = {
  collaborations: [],
  queued: [],
  running: [],
  computers: [],
  active_browsers: [],
};

const SHOW_SCREENS_STORAGE_KEY = "od-team-canvas:show-screens";

type RightDrawer =
  | { kind: "agent"; agentId: number; section: AgentInspectorSectionId; nonce: number }
  | { kind: "workspace"; agentId: number; tab: WorkspaceTab }
  | { kind: "desktops"; createNonce: number };

function renameCanvasStorageKeys(oldName: string, newName: string | null) {
  if (typeof window === "undefined") return;
  try {
    const pos = parseStoredPositions(window.localStorage.getItem(TEAM_CANVAS_POSITIONS_KEY));
    if (oldName in pos) {
      if (newName) pos[newName] = pos[oldName]!;
      delete pos[oldName];
      window.localStorage.setItem(TEAM_CANVAS_POSITIONS_KEY, JSON.stringify(pos));
    }
    const ord = parseStoredOrder(window.localStorage.getItem(TEAM_CANVAS_ORDER_KEY));
    if (oldName in ord) {
      if (newName) ord[newName] = ord[oldName]!;
      delete ord[oldName];
      window.localStorage.setItem(TEAM_CANVAS_ORDER_KEY, JSON.stringify(ord));
    }
  } catch {}
}

export function TeamMapPanel({
  agents,
  liveWorkingAgentId = null,
  liveWaitingAgentId = null,
  canManage = true,
  onClose,
  onChanged,
  onOpenTeamPanel,
  onOpenChatWithAgent,
  onOpenThread,
  onOpenRoom,
  onOpenAgentSettings,
}: {
  agents: readonly Agent[];
  liveWorkingAgentId?: number | null;
  liveWaitingAgentId?: number | null;
  canManage?: boolean;
  onClose?: () => void;
  onChanged: () => void;
  onOpenTeamPanel?: () => void;
  onOpenChatWithAgent: (agentId: number) => void;
  onOpenThread: (threadId: number) => void;
  onOpenRoom: (roomId: number) => void;
  onOpenAgentSettings?: (agentId: number, section?: AgentInspectorSectionId) => void;
}) {
  const inlineDrawer = useMediaQuery("(min-width: 960px)");
  const [snapshot, setSnapshot] = useState<TeamMapSnapshot>(EMPTY_SNAPSHOT);
  const [meta, setMeta] = useState<DepartmentMetaSnapshot>(EMPTY_META);
  const [teamState, setTeamState] = useState<TeamState | null>(null);
  const [engines, setEngines] = useState<Engine[]>([]);
  const [showComputers, setShowComputers] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    try {
      return window.localStorage.getItem(SHOW_SCREENS_STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  });
  const [rightDrawer, setRightDrawer] = useState<RightDrawer | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [taggedIds, setTaggedIds] = useState<number[]>([]);
  const [sentIds, setSentIds] = useState<number[]>([]);
  const [edgesOpen, setEdgesOpen] = useState(false);
  const [teamListOpen, setTeamListOpen] = useState(false);
  const [createAgentOpen, setCreateAgentOpen] = useState(false);

  const [briefSection, setBriefSection] = useState<string | null>(null);
  const [memorySection, setMemorySection] = useState<string | null>(null);
  const [defaultsSection, setDefaultsSection] = useState<string | null>(null);
  const [coordOpen, setCoordOpen] = useState(false);
  const [assignSection, setAssignSection] = useState<string | null | undefined>(undefined);
  const [renameTarget, setRenameTarget] = useState<{ oldName: string; nextName: string } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [pendingMove, setPendingMove] = useState<{ agent: TeamMapAgentLike; destination: string } | null>(null);
  const [busyAction, setBusyAction] = useState(false);

  const toggleShowScreens = () => {
    setShowComputers((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SHOW_SCREENS_STORAGE_KEY, next ? "1" : "0");
      } catch {}
      return next;
    });
  };

  const refreshStatic = useCallback(async () => {
    try {
      const [deptRes, teamRes, engineRes] = await Promise.all([
        collaboration.departments(),
        collaboration.team(),
        api.getEngines().catch(() => [] as Engine[]),
      ]);
      setMeta(deptRes);
      setTeamState(teamRes);
      if (engineRes.length > 0) setEngines(engineRes);
      setError(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setError("Team Map API endpoint was not found on the running backend server. Restart the app/backend to apply backend updates.");
      } else {
        setError(err instanceof ApiError ? err.message : "Could not load team metadata.");
      }
    }
  }, []);

  const refreshMap = useCallback(async () => {
    try {
      const mapRes = await collaboration.map();
      setSnapshot(mapRes);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setError("Team Map API endpoint was not found on the running backend server. Restart the app/backend to apply backend updates.");
      } else {
        setError(err instanceof ApiError ? err.message : "Could not load live team map.");
      }
    }
  }, []);

  useEffect(() => {
    let active = true;
    const init = setTimeout(() => {
      if (!active) return;
      void refreshStatic();
      void refreshMap();
    }, 0);
    const poll = setInterval(() => {
      if (document.visibilityState === "visible") {
        void refreshMap();
      }
    }, 3000);
    return () => {
      active = false;
      clearTimeout(init);
      clearInterval(poll);
    };
  }, [refreshStatic, refreshMap]);

  const activeAgents = useMemo(
    () => agents.filter((a) => !a.archived_at),
    [agents],
  );
  const globalLeadId = teamState?.team?.lead_agent_id ?? null;

  const sections = useMemo(
    () => buildTeamMapSections(activeAgents, meta.sections, globalLeadId),
    [activeAgents, meta.sections, globalLeadId],
  );

  const edges = useMemo(
    () => buildTeamMapEdges(activeAgents, snapshot),
    [activeAgents, snapshot],
  );

  const computersByAgent = useMemo(
    () => new Map(snapshot.computers.map((c) => [c.agent_id, c])),
    [snapshot.computers],
  );
  const activeBrowserIds = useMemo(
    () => new Set(snapshot.active_browsers ?? []),
    [snapshot.active_browsers],
  );
  const screenFrames = useMapScreens(showComputers, snapshot.computers);

  const inspectAgent = useCallback(
    (agentId: number, section: AgentInspectorSectionId = "identity") => {
      if (onOpenAgentSettings) {
        onOpenAgentSettings(agentId, section);
        return;
      }
      setRightDrawer({ kind: "agent", agentId, section, nonce: Date.now() });
    },
    [onOpenAgentSettings],
  );

  const openAgentWorkspace = useCallback((agentId: number, tab: WorkspaceTab = "screen") => {
    setRightDrawer({ kind: "workspace", agentId, tab });
  }, []);

  const workingIds = useMemo(() => {
    const ids = new Set<number>();
    if (liveWorkingAgentId !== null) ids.add(liveWorkingAgentId);
    for (const a of teamState?.agents ?? []) {
      if (a.state === "working") ids.add(a.id);
    }
    return ids;
  }, [liveWorkingAgentId, teamState]);

  const waitingIds = useMemo(() => {
    const ids = new Set<number>();
    if (liveWaitingAgentId !== null) ids.add(liveWaitingAgentId);
    for (const a of teamState?.agents ?? []) {
      if (a.state === "waiting_on_you") ids.add(a.id);
    }
    return ids;
  }, [liveWaitingAgentId, teamState]);

  const composerTeams = useMemo(
    () =>
      sections.map((s) => ({
        key: s.key,
        name: s.name,
        count: s.leads.length + s.members.length,
      })),
    [sections],
  );

  const agentNameMap = useMemo(
    () => new Map(activeAgents.map((a) => [a.id, a.name])),
    [activeAgents],
  );

  const handleToggleLead = async (agentId: number, next: boolean) => {
    try {
      await api.updateAgent(agentId, { is_department_lead: next });
      onChanged();
      await refreshStatic();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not update lead role.");
    }
  };

  const confirmMove = async () => {
    if (!pendingMove) return;
    setBusyAction(true);
    try {
      const updatedMeta = await collaboration.assignDepartment(
        pendingMove.destination || null,
        [pendingMove.agent.id],
      );
      setMeta(updatedMeta);
      setPendingMove(null);
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not move agent.");
    } finally {
      setBusyAction(false);
    }
  };

  const confirmRename = async () => {
    if (!renameTarget) return;
    const clean = renameTarget.nextName.trim();
    if (!clean || clean === renameTarget.oldName) {
      setRenameTarget(null);
      return;
    }
    setBusyAction(true);
    try {
      await api.renameSidebarSection(renameTarget.oldName, clean);
      renameCanvasStorageKeys(renameTarget.oldName, clean);
      setRenameTarget(null);
      onChanged();
      await refreshStatic();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not rename department.");
    } finally {
      setBusyAction(false);
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    setBusyAction(true);
    try {
      await api.removeSidebarSection(deleteTarget);
      renameCanvasStorageKeys(deleteTarget, null);
      setDeleteTarget(null);
      onChanged();
      await refreshStatic();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not delete department.");
    } finally {
      setBusyAction(false);
    }
  };

  const handleEdgeClick = (edge: TeamMapEdge) => {
    if (edge.threadId) {
      onOpenThread(edge.threadId);
    } else if (edge.roomId) {
      onOpenRoom(edge.roomId);
    } else {
      onOpenChatWithAgent(edge.targetAgentId);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-1 overflow-hidden bg-app text-ink">
      {/* Middle Team Map Column — shrinks smoothly in width when a right drawer is open */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {/* Rich Workspace Header */}
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-line bg-surface px-6 py-3.5">
        <div>
          <div className="flex items-center gap-2.5">
            <UsersRound size={18} className="text-accent" aria-hidden="true" />
            <h1 className="text-[16px] font-semibold">Team Map</h1>
            <span className="rounded-full bg-inset px-2 py-0.5 text-[11px] font-medium text-muted">
              {teamMapAgentCount(activeAgents.length)}
            </span>
          </div>
          <p className="mt-0.5 text-xs text-muted">
            Your agents, their departments, and how they work together.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setCoordOpen(true)}
            className={cn(
              "flex cursor-pointer items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors",
              meta.coordination.enabled
                ? "border-accent/40 bg-accent/10 text-accent"
                : "border-line bg-raised text-muted hover:text-ink",
            )}
          >
            <Network size={14} aria-hidden="true" />
            {meta.coordination.enabled ? "Coordination active" : "Coordination"}
          </button>

          <button
            type="button"
            onClick={toggleShowScreens}
            aria-pressed={showComputers}
            className={cn(
              "flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors",
              showComputers
                ? "border-accent/40 bg-accent/10 text-ink"
                : "border-line bg-raised text-muted hover:text-ink",
            )}
          >
            <span
              aria-hidden="true"
              className={cn(
                "relative h-4 w-7 shrink-0 rounded-full transition-colors",
                showComputers ? "bg-accent" : "bg-inset border border-line",
              )}
            >
              <span
                className={cn(
                  "absolute top-0.5 size-2.5 rounded-full bg-white shadow-xs transition-[left]",
                  showComputers ? "left-3.5" : "left-0.5",
                )}
              />
            </span>
            Show screens
          </button>

          <button
            type="button"
            onClick={() =>
              setRightDrawer((prev) =>
                prev?.kind === "desktops" ? null : { kind: "desktops", createNonce: 0 },
              )
            }
            aria-label="Desktops"
            aria-expanded={rightDrawer?.kind === "desktops"}
            className={cn(
              "flex cursor-pointer items-center justify-center rounded-lg border p-1.5 transition-colors",
              rightDrawer?.kind === "desktops"
                ? "border-accent/40 bg-accent/10 text-ink"
                : "border-line bg-raised text-muted hover:text-ink",
            )}
          >
            <Monitor size={15} aria-hidden="true" />
          </button>

          {canManage && (
            <Menu
              align="end"
              trigger={
                <Button size="sm" variant="primary" icon={<Plus size={14} />}>
                  Add
                </Button>
              }
            >
              <MenuItem icon={<Network size={14} />} onSelect={() => setAssignSection(null)}>
                New department
              </MenuItem>
              <MenuItem
                icon={<Box size={14} />}
                onSelect={() =>
                  setRightDrawer({ kind: "desktops", createNonce: Date.now() })
                }
              >
                New cloud desktop
              </MenuItem>
              <MenuItem icon={<Plus size={14} />} onSelect={() => setCreateAgentOpen(true)}>
                New agent
              </MenuItem>
              <MenuSeparator />
              <MenuItem
                icon={<Users size={14} />}
                onSelect={() => {
                  if (onOpenTeamPanel) onOpenTeamPanel();
                  else setTeamListOpen(true);
                }}
              >
                Manage team list
              </MenuItem>
            </Menu>
          )}

          {!canManage && (
            <Button
              size="sm"
              icon={<Users size={14} />}
              onClick={() => {
                if (onOpenTeamPanel) onOpenTeamPanel();
                else setTeamListOpen(true);
              }}
            >
              Team list
            </Button>
          )}

          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close Team Map"
              className="rounded-lg p-1.5 text-muted hover:bg-hover hover:text-ink"
            >
              <X size={16} />
            </button>
          )}
        </div>
      </header>

      {error && (
        <div role="alert" className="flex shrink-0 items-center justify-between gap-3 border-b border-danger/25 bg-danger/10 px-6 py-2 text-xs text-danger">
          <span className="min-w-0 flex-1">{error}</span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                setError(null);
                void refreshStatic();
                void refreshMap();
              }}
              className="inline-flex cursor-pointer items-center gap-1 rounded px-2 py-0.5 font-medium hover:bg-danger/10"
            >
              <RefreshCw size={12} />
              Retry
            </button>
            <button type="button" onClick={() => setError(null)} aria-label="Dismiss error" className="rounded p-0.5 hover:bg-danger/10">
              <X size={14} />
            </button>
          </div>
        </div>
      )}

        {/* Interactive Canvas + Floating Composer */}
        <div className="relative flex min-h-0 flex-1 flex-col">
          <TeamCanvas
            sections={sections}
            edges={edges}
            coordination={meta.coordination}
            globalLeadId={globalLeadId}
            workingAgentIds={workingIds}
            waitingAgentIds={waitingIds}
            computersByAgent={computersByAgent}
            activeBrowserIds={activeBrowserIds}
            screenFrames={screenFrames}
            showComputers={showComputers}
            selectedAgentId={rightDrawer && "agentId" in rightDrawer ? rightDrawer.agentId : null}
            selectedControl={
              rightDrawer?.kind === "agent"
                ? rightDrawer.section === "model"
                  ? "model"
                  : rightDrawer.section === "access"
                    ? "access"
                    : "identity"
                : rightDrawer?.kind === "workspace"
                  ? "access"
                  : null
            }
            taggedAgentIds={taggedIds}
            sentAgentIds={sentIds}
            canManage={canManage}
            onMoveAgentToSection={(agent, dest) => setPendingMove({ agent, destination: dest })}
            onOpenChat={onOpenChatWithAgent}
            onOpenSettings={inspectAgent}
            onInspectComputer={(agentId) => openAgentWorkspace(agentId, "screen")}
            onToggleDepartmentLead={canManage ? (id, next) => void handleToggleLead(id, next) : undefined}
            onAssignDepartment={(sec) => setAssignSection(sec)}
            onEditBrief={(sec) => setBriefSection(sec)}
            onEditMemory={(sec) => setMemorySection(sec)}
            onEditDefaults={(sec) => setDefaultsSection(sec)}
            onRenameDepartment={(sec) => setRenameTarget({ oldName: sec, nextName: sec })}
            onDeleteDepartment={(sec) => setDeleteTarget(sec)}
          />

          {activeAgents.length > 0 && (
            <MapComposer
              agents={activeAgents}
              teams={composerTeams}
              globalLeadId={globalLeadId}
              onTaggedChange={setTaggedIds}
              onDispatched={(ids) => {
                setSentIds(ids);
                window.setTimeout(() => setSentIds([]), 1500);
                void refreshMap();
              }}
              onOpenThread={onOpenThread}
            />
          )}
        </div>

        {/* Collapsible Live Links & Handoffs Drawer */}
        {edges.length > 0 && (
          <div className="shrink-0 border-t border-line bg-surface px-6 py-2">
            <button
              type="button"
              onClick={() => setEdgesOpen((v) => !v)}
              className="flex cursor-pointer items-center gap-1.5 text-xs font-medium text-muted hover:text-ink"
            >
              {edgesOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              Live handoffs & collaborations ({edges.length})
            </button>
            {edgesOpen && (
              <div className="mt-2 grid max-h-40 grid-cols-1 gap-1.5 overflow-y-auto sm:grid-cols-2 lg:grid-cols-3">
                {edges.slice(0, 12).map((edge) => {
                  const src = agentNameMap.get(edge.sourceAgentId) ?? `#${edge.sourceAgentId}`;
                  const dst = agentNameMap.get(edge.targetAgentId) ?? `#${edge.targetAgentId}`;
                  return (
                    <button
                      key={`${edge.sourceAgentId}:${edge.targetAgentId}`}
                      type="button"
                      onClick={() => handleEdgeClick(edge)}
                      className="flex cursor-pointer items-center justify-between gap-2 rounded-lg border border-line bg-surface px-3 py-1.5 text-left text-xs hover:bg-hover/60"
                    >
                      <span className="truncate font-medium text-ink">
                        {src} → {dst}
                      </span>
                      <span
                        className={cn(
                          "shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold capitalize",
                          edge.state === "running"
                            ? "bg-success/15 text-success"
                            : edge.state === "queued"
                              ? "bg-warning/15 text-warning"
                              : "bg-inset text-muted",
                        )}
                      >
                        {edge.state}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Full-height right drawer */}
      {rightDrawer?.kind === "agent" && (() => {
        const inspected = activeAgents.find((a) => a.id === rightDrawer.agentId);
        if (!inspected) return null;
        return (
          <AgentSettingsSidePanel
            key={inspected.id}
            agent={inspected}
            agents={[...activeAgents]}
            engines={engines}
            inline={inlineDrawer}
            requestedSection={{ id: rightDrawer.section, nonce: rightDrawer.nonce }}
            onSelectAgent={(id) =>
              setRightDrawer({ kind: "agent", agentId: id, section: rightDrawer.section, nonce: Date.now() })
            }
            onOpenWorkspace={() => openAgentWorkspace(inspected.id, "screen")}
            onEnginesRefreshed={setEngines}
            onChanged={() => {
              onChanged();
              void refreshStatic();
            }}
            onClose={() => setRightDrawer(null)}
          />
        );
      })()}

      {rightDrawer?.kind === "workspace" && (() => {
        const inspected = activeAgents.find((a) => a.id === rightDrawer.agentId) ?? null;
        const comp = inspected ? computersByAgent.get(inspected.id) : undefined;
        const eng = inspected ? engines.find((e) => e.id === inspected.provider) : undefined;
        return (
          <WorkspacePanel
            agent={inspected}
            agents={[...activeAgents]}
            inline={inlineDrawer}
            activeTab={rightDrawer.tab}
            onSelectAgent={(id) => setRightDrawer({ kind: "workspace", agentId: id, tab: rightDrawer.tab })}
            onSelectTab={(tab) => setRightDrawer({ kind: "workspace", agentId: rightDrawer.agentId, tab })}
            onOpenAgentSettings={
              inspected ? () => inspectAgent(inspected.id, "access") : undefined
            }
            onClose={() => setRightDrawer(null)}
            computerLive={comp?.state === "running"}
            screenContent={
              inspected ? (
                <ComputerView
                  agent={inspected}
                  onChanged={() => {
                    onChanged();
                    void refreshMap();
                  }}
                  engineSupportsComputers={eng?.capabilities.computers}
                  engineLabel={eng?.label ?? inspected.provider}
                  hideInlineBrowser
                  onOpenRoutines={() => setRightDrawer({ kind: "workspace", agentId: inspected.id, tab: "routines" })}
                  onOpenBrowser={() => setRightDrawer({ kind: "workspace", agentId: inspected.id, tab: "browser" })}
                />
              ) : (
                <p className="p-6 text-xs text-muted">Choose an agent to inspect its desktop.</p>
              )
            }
          />
        );
      })()}

      {rightDrawer?.kind === "desktops" && (
        <DesktopsDrawer
          agents={activeAgents}
          createRequestNonce={rightDrawer.createNonce}
          onOpenAgentScreen={(agentId) => openAgentWorkspace(agentId, "screen")}
          onChanged={() => {
            onChanged();
            void refreshMap();
          }}
          onClose={() => setRightDrawer(null)}
        />
      )}

      {/* Sub-Dialogs */}
      {briefSection !== null && (
        <DepartmentBriefDialog
          section={briefSection}
          initialBrief={meta.briefs[briefSection]?.text ?? ""}
          onSaved={setMeta}
          onClose={() => setBriefSection(null)}
        />
      )}

      {memorySection !== null && (
        <DepartmentMemoryDialog
          key={memorySection || "__general__"}
          section={memorySection}
          onClose={() => setMemorySection(null)}
        />
      )}

      {defaultsSection && (
        <DepartmentDefaultsDialog
          section={defaultsSection}
          engines={engines}
          initialDefaults={meta.defaults[defaultsSection]}
          onSaved={setMeta}
          onClose={() => setDefaultsSection(null)}
        />
      )}

      {coordOpen && (
        <CoordinationDialog
          sections={meta.sections}
          initial={meta.coordination}
          onSaved={setMeta}
          onClose={() => setCoordOpen(false)}
        />
      )}

      {assignSection !== undefined && (
        <AssignDepartmentDialog
          initialSection={assignSection}
          agents={activeAgents}
          onSaved={async () => {
            onChanged();
            await refreshStatic();
          }}
          onClose={() => setAssignSection(undefined)}
        />
      )}

      {createAgentOpen && (
        <AgentsPanel
          agents={[...activeAgents]}
          startCreating
          onClose={() => setCreateAgentOpen(false)}
          onChanged={() => {
            setCreateAgentOpen(false);
            onChanged();
            void refreshStatic();
          }}
        />
      )}

      {teamListOpen && (
        <TeamPanel
          agents={[...activeAgents]}
          onClose={() => setTeamListOpen(false)}
          onChanged={() => {
            onChanged();
            void refreshStatic();
          }}
        />
      )}

      {renameTarget && (
        <Dialog
          open
          onOpenChange={(open) => !open && setRenameTarget(null)}
          title="Rename department"
          size="sm"
          footer={
            <>
              <Button onClick={() => setRenameTarget(null)} disabled={busyAction}>Cancel</Button>
              <Button variant="primary" loading={busyAction} onClick={() => void confirmRename()}>Rename</Button>
            </>
          }
        >
          <input
            type="text"
            value={renameTarget.nextName}
            onChange={(e) => setRenameTarget({ ...renameTarget, nextName: e.target.value })}
            className="w-full rounded-field border border-line bg-surface px-3 py-2 text-sm text-ink outline-none focus:border-accent"
          />
        </Dialog>
      )}

      {deleteTarget && (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && setDeleteTarget(null)}
          title={`Delete "${deleteTarget}" department?`}
          description="Agents in this department will move to General. Their chats and files are kept."
          confirmLabel="Delete department"
          danger
          loading={busyAction}
          onConfirm={() => void confirmDelete()}
        />
      )}

      {pendingMove && (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && setPendingMove(null)}
          title={`Move ${pendingMove.agent.name}?`}
          description={`Move ${pendingMove.agent.name} to ${pendingMove.destination || "General"}?`}
          confirmLabel="Move agent"
          loading={busyAction}
          onConfirm={() => void confirmMove()}
        />
      )}
    </div>
  );
}

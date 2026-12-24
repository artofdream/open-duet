import type { KeyboardEvent, WheelEvent } from "react";
import { tabTargetForKey } from "./tab-navigation.ts";

export const WORKSPACE_TABS = ["screen", "routines", "browser", "data", "trace"] as const;
export type WorkspaceTab = (typeof WORKSPACE_TABS)[number];

export const WORKSPACE_TAB_LABELS: Record<WorkspaceTab, string> = {
  screen: "Screen",
  routines: "Routines",
  browser: "Browser",
  data: "Data",
  trace: "Steps",
};

const STORAGE_PREFIX = "od-workspace-tab:";
const listeners = new Set<() => void>();

function notifyWorkspaceTabs() {
  for (const listener of listeners) listener();
}

export function isWorkspaceTab(value: unknown): value is WorkspaceTab {
  return typeof value === "string" && (WORKSPACE_TABS as readonly string[]).includes(value);
}

export function readWorkspaceTab(agentId: number | null | undefined, fallback: WorkspaceTab): WorkspaceTab {
  if (!agentId || typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${agentId}`);
    return isWorkspaceTab(raw) ? raw : fallback;
  } catch {
    return fallback;
  }
}

export function writeWorkspaceTab(agentId: number | null | undefined, tab: WorkspaceTab): void {
  if (!agentId || typeof window === "undefined") return;
  try {
    window.localStorage.setItem(`${STORAGE_PREFIX}${agentId}`, tab);
  } catch {
    // storage disabled or unavailable
  }
  notifyWorkspaceTabs();
}

export function subscribeWorkspaceTabs(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function workspaceTabId(tab: WorkspaceTab): string {
  return `workspace-tab-${tab}`;
}

export function workspacePanelId(tab: WorkspaceTab): string {
  return `workspace-panel-${tab}`;
}

export function workspaceTabAriaProps(tab: WorkspaceTab, selected: boolean) {
  return {
    id: workspaceTabId(tab),
    role: "tab" as const,
    "aria-selected": selected,
    "aria-controls": workspacePanelId(tab),
    tabIndex: selected ? 0 : -1,
  };
}

export function workspacePanelAriaProps(tab: WorkspaceTab) {
  return {
    id: workspacePanelId(tab),
    role: "tabpanel" as const,
    "aria-labelledby": workspaceTabId(tab),
    tabIndex: 0,
  };
}

export function moveWorkspaceTab(
  event: KeyboardEvent<HTMLElement>,
  current: WorkspaceTab,
  onSelect: (tab: WorkspaceTab) => void,
): void {
  const next = tabTargetForKey(WORKSPACE_TABS, current, event.key);
  if (!next) return;
  event.preventDefault();
  onSelect(next);
  if (typeof document !== "undefined") {
    const button = document.getElementById(workspaceTabId(next));
    button?.focus();
  }
}

export function scrollTabsOnWheel(event: WheelEvent<HTMLElement>): void {
  if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
  event.currentTarget.scrollLeft += event.deltaY;
}

/** Whether a scrolling tab row has more tabs hidden on the left or the right (1 px of slack for rounding). */
export function scrollEdges(scrollLeft: number, clientWidth: number, scrollWidth: number): { left: boolean; right: boolean } {
  return { left: scrollLeft > 1, right: scrollLeft + clientWidth < scrollWidth - 1 };
}

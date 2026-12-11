"use client";

import { useCallback, useSyncExternalStore } from "react";
import {
  readWorkspaceTab,
  subscribeWorkspaceTabs,
  writeWorkspaceTab,
  type WorkspaceTab,
} from "./workspace-panel-tabs";

export function useWorkspaceTab(
  agentId: number | null | undefined,
  fallback: WorkspaceTab,
): [WorkspaceTab, (tab: WorkspaceTab) => void] {
  const tab = useSyncExternalStore(
    subscribeWorkspaceTabs,
    () => readWorkspaceTab(agentId, fallback),
    () => fallback,
  );
  const select = useCallback(
    (next: WorkspaceTab) => {
      writeWorkspaceTab(agentId, next);
    },
    [agentId],
  );
  return [tab, select];
}

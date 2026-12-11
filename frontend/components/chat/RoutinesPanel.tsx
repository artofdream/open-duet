"use client";

import { useEffect, useState } from "react";
import { AutomationsPage } from "@/components/automations/AutomationsPage";
import { Dialog } from "@/components/ui/Dialog";
import { api, type Agent, type Thread } from "@/lib/api";
import type { AutomationTab } from "@/lib/automations";
import type { ComposioAccount } from "@/lib/connected-apps";

export function RoutinesPanel({
  agents,
  threads = [],
  onClose,
  routineId = null,
  initialTab = "list",
  onOpenThread,
  onOpenRoom,
  onOpenChatWithAgent,
}: {
  agents: Agent[];
  threads?: Thread[];
  onClose: () => void;
  routineId?: number | null;
  initialTab?: AutomationTab;
  onOpenThread?: (threadId: number) => void;
  onOpenRoom?: (roomId: number) => void;
  onOpenChatWithAgent?: (agentId: number, draftPrompt: string) => void;
}) {
  const [accounts, setAccounts] = useState<ComposioAccount[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .listComposioAccounts()
      .then((list) => {
        if (!cancelled) setAccounts(list);
      })
      .catch(() => {
        if (!cancelled) setAccounts(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Automations"
      size="workspace"
      flush
    >
      <AutomationsPage
        embedded
        agents={agents}
        threads={threads}
        accounts={accounts}
        initialTab={initialTab}
        initialRoutineId={routineId}
        onOpenThread={(threadId) => {
          onClose();
          onOpenThread?.(threadId);
        }}
        onOpenRoom={(roomId) => {
          onClose();
          onOpenRoom?.(roomId);
        }}
        onOpenChatWithAgent={(agentId, draftPrompt) => {
          onClose();
          onOpenChatWithAgent?.(agentId, draftPrompt);
        }}
      />
    </Dialog>
  );
}

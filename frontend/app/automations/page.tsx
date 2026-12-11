"use client";

import { Suspense, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { AuthGate } from "@/components/AuthGate";
import { AutomationsPage } from "@/components/automations/AutomationsPage";
import { SkeletonList } from "@/components/ui/Skeleton";
import { api, type Agent, type Thread } from "@/lib/api";
import type { AutomationTab } from "@/lib/automations";
import type { ComposioAccount } from "@/lib/connected-apps";

export default function AutomationsRoutePage() {
  return (
    <Suspense fallback={<p className="p-6 text-center text-sm text-muted">Loading…</p>}>
      <AuthGate>
        <AutomationsRouteContent />
      </AuthGate>
    </Suspense>
  );
}

function AutomationsRouteContent() {
  const router = useRouter();
  const params = useSearchParams();
  const [agents, setAgents] = useState<Agent[] | null>(null);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [accounts, setAccounts] = useState<ComposioAccount[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      api.listAgents().catch(() => [] as Agent[]),
      api.listThreads(false).catch(() => [] as Thread[]),
      api.listComposioAccounts().catch(() => null),
    ]).then(([agentList, threadList, acctList]) => {
      if (!cancelled) {
        setAgents(agentList);
        setThreads(threadList);
        setAccounts(acctList);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (agents === null) {
    return (
      <div className="mx-auto max-w-4xl p-6">
        <SkeletonList rows={5} />
      </div>
    );
  }

  const rawTab = params.get("tab");
  const initialTab: AutomationTab =
    rawTab === "calendar" || rawTab === "activity" ? rawTab : "list";
  const rawRoutine = Number(params.get("routine"));
  const initialRoutineId = Number.isInteger(rawRoutine) && rawRoutine > 0 ? rawRoutine : null;

  return (
    <div className="h-[100dvh] w-full overflow-hidden">
      <AutomationsPage
        agents={agents}
        threads={threads}
        accounts={accounts}
        initialTab={initialTab}
        initialRoutineId={initialRoutineId}
        onOpenThread={(threadId) => {
          router.push(`/chat?thread=${threadId}`);
        }}
        onOpenRoom={(roomId) => {
          router.push(`/chat?room=${roomId}`);
        }}
        onOpenChatWithAgent={(agentId, draftPrompt) => {
          router.push(`/chat?agent=${agentId}&draft=${encodeURIComponent(draftPrompt)}`);
        }}
      />
    </div>
  );
}

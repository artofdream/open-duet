"use client";

import { useRouter } from "next/navigation";
import { Suspense, useCallback, useEffect, useState } from "react";
import { api, type Agent } from "@/lib/api";
import { can } from "@/lib/permissions";
import { AuthGate, useSession } from "@/components/AuthGate";
import { LoadingState } from "@/components/chat/PanelState";
import { TeamMapPanel } from "@/components/team/TeamMapPanel";

export default function TeamMapRoutePage() {
  return (
    <AuthGate>
      <Suspense fallback={<div className="p-6"><LoadingState rows={4} /></div>}>
        <TeamMapWorkspace />
      </Suspense>
    </AuthGate>
  );
}

function TeamMapWorkspace() {
  const router = useRouter();
  const { session } = useSession();
  const [agents, setAgents] = useState<Agent[] | null>(null);
  const [tick, setTick] = useState(0);
  const mayManage = can(session?.permissions, "agents");

  const reload = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    let alive = true;
    void api
      .listAgents(false)
      .then((list) => {
        if (alive) setAgents(list);
      })
      .catch(() => {
        if (alive) setAgents([]);
      });
    return () => {
      alive = false;
    };
  }, [tick]);

  if (agents === null) {
    return (
      <div className="p-6">
        <LoadingState rows={4} />
      </div>
    );
  }

  return (
    <TeamMapPanel
      agents={agents}
      canManage={mayManage}
      onChanged={reload}
      onOpenChatWithAgent={(agentId) => router.push(`/chat/?agent=${agentId}`)}
      onOpenThread={(threadId) => router.push(`/chat/?thread=${threadId}`)}
      onOpenRoom={(roomId) => router.push(`/chat/?room=${roomId}`)}
    />
  );
}

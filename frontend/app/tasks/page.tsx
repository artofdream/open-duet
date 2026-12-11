"use client";

import Link from "next/link";
import { Suspense, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft, CalendarClock, Inbox } from "lucide-react";
import { api, type Agent, type Thread } from "@/lib/api";
import { useInboxCounts } from "@/lib/inbox-store";
import { AuthGate } from "@/components/AuthGate";
import { PlannerPanel } from "@/components/chat/PlannerPanel";
import { LoadingState } from "@/components/chat/PanelState";

function parseTaskId(raw: string | null): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export default function TasksPage() {
  return (
    <AuthGate>
      <Suspense fallback={<div className="p-6"><LoadingState rows={4} /></div>}>
        <TasksWorkspace />
      </Suspense>
    </AuthGate>
  );
}

function TasksWorkspace() {
  const router = useRouter();
  const params = useSearchParams();
  const counts = useInboxCounts();
  const [agents, setAgents] = useState<Agent[] | null>(null);
  const [threads, setThreads] = useState<Thread[] | null>(null);

  useEffect(() => {
    let alive = true;
    void api.listAgents(false).then((list) => { if (alive) setAgents(list); }).catch(() => { if (alive) setAgents([]); });
    void api.listThreads(false).then((list) => { if (alive) setThreads(list); }).catch(() => { if (alive) setThreads([]); });
    return () => { alive = false; };
  }, []);

  return (
    <div className="flex h-dvh flex-col bg-app text-ink">
      <header className="flex h-12 shrink-0 items-center gap-3 border-b border-line bg-surface px-4">
        <Link
          href="/chat"
          className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium text-muted hover:bg-hover hover:text-ink"
        >
          <ArrowLeft size={14} aria-hidden="true" />
          <span>Chat</span>
        </Link>
        <h1 className="text-sm font-semibold">Agent Tasks &amp; Board</h1>
        <div className="ml-auto flex items-center gap-2">
          <Link
            href="/chat?panel=inbox"
            className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-raised px-2.5 py-1 text-xs font-medium text-ink hover:bg-hover"
          >
            <Inbox size={13} aria-hidden="true" />
            <span>Inbox</span>
            {counts.for_you > 0 && (
              <span className="rounded-full bg-warning/20 px-1.5 py-0.25 text-[10px] font-semibold tabular-nums text-warning">
                {counts.for_you}
              </span>
            )}
          </Link>
          <Link
            href="/automations"
            className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-raised px-2.5 py-1 text-xs font-medium text-ink hover:bg-hover"
          >
            <CalendarClock size={13} aria-hidden="true" />
            <span>Automations</span>
          </Link>
        </div>
      </header>
      <main className="flex min-h-0 flex-1 flex-col">
        {agents === null || threads === null ? (
          <div className="p-6"><LoadingState rows={5} /></div>
        ) : (
          <PlannerPanel
            embedded
            taskId={parseTaskId(params.get("task"))}
            agents={agents}
            threads={threads}
            onClose={() => router.push("/chat")}
            onOpenRoutines={() => router.push("/automations")}
          />
        )}
      </main>
    </div>
  );
}

"use client";

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Dialog } from "@/components/ui/Dialog";
import { settingsTabForAnchor } from "@/lib/settings-registry";
import { tabTargetForKey } from "@/lib/tab-navigation";
import { useT } from "@/lib/use-i18n";
import { useInboxSnapshot } from "@/lib/inbox-store";
import { InboxRowItem } from "@/components/inbox/InboxRow";
import { InboxAnswer } from "@/components/inbox/InboxAnswer";
import { ApprovalRules } from "./ApprovalRules";
import { DecisionLog } from "./DecisionLog";
import { HealthScan } from "./HealthScan";

const TABS = ["pending", "rules", "decisions", "health"] as const;

type Tab = (typeof TABS)[number];

function PendingApprovalsList() {
  const { view } = useInboxSnapshot();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const pendingRows = (view?.rows ?? []).filter((r) => r.tab === "needs-you");
  const active = selectedId ? pendingRows.find((r) => r.id === selectedId) ?? null : null;

  if (pendingRows.length === 0) {
    return (
      <p className="py-6 text-center text-sm text-muted">
        All caught up — no approvals or questions are waiting right now.
      </p>
    );
  }

  return (
    <div className="space-y-3">
      {pendingRows.map((row) => (
        <div key={row.id} className="rounded-xl border border-line bg-surface">
          <InboxRowItem
            row={row}
            selected={active?.id === row.id}
            onOpen={(r) => setSelectedId(active?.id === r.id ? null : r.id)}
            onQuickAction={(r) => setSelectedId(r.id)}
          />
          {active?.id === row.id && (
            <div className="border-t border-line/60 p-3">
              <InboxAnswer row={row} onSettled={() => setSelectedId(null)} />
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

export function ApprovalsTabs({
  threadId = null,
  workspace = null,
}: {
  threadId?: number | null;
  workspace?: string | null;
}) {
  const t = useT();
  const { view } = useInboxSnapshot();
  const pendingCount = (view?.rows ?? []).filter((r) => r.tab === "needs-you").length;
  const [tab, setTab] = useState<Tab>("pending");
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    const syncTabToAnchor = () => {
      if (!window.location.hash.slice(1)) return;
      const nextTab = settingsTabForAnchor(window.location.hash.slice(1));
      setTab(TABS.some((candidate) => candidate === nextTab) ? nextTab as Tab : "pending");
    };
    syncTabToAnchor();
    window.addEventListener("hashchange", syncTabToAnchor);
    return () => window.removeEventListener("hashchange", syncTabToAnchor);
  }, []);

  const onTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const current = (event.target as HTMLElement).dataset.tabId as Tab | undefined;
    if (!current) return;
    const next = tabTargetForKey(TABS, current, event.key);
    if (!next) return;
    event.preventDefault();
    setTab(next);
    tabRefs.current[TABS.findIndex((candidate) => candidate === next)]?.focus();
  };

  return (
    <div>
      <div role="tablist" aria-label={t("header.approvals")} onKeyDown={onTabKeyDown} className="mb-4 flex gap-1 border-b border-line">
        {TABS.map((id, index) => (
          <button
            key={id}
            ref={(element) => { tabRefs.current[index] = element; }}
            id={`approvals-tab-${id}`}
            data-tab-id={id}
            role="tab"
            aria-selected={tab === id}
            aria-controls="approvals-tabpanel"
            tabIndex={tab === id ? 0 : -1}
            onClick={() => setTab(id)}
            className={`-mb-px cursor-pointer border-b-2 px-3 py-1.5 text-xs font-medium ${
              tab === id
                ? "border-accent"
                : "border-transparent text-muted hover:text-ink"
            }`}
          >
            {id === "pending"
              ? `Pending${pendingCount > 0 ? ` (${pendingCount})` : ""}`
              : t(id === "rules" ? "approvals.allowedTab" : id === "decisions" ? "approvals.decisionsTab" : "approvals.healthTab")}
          </button>
        ))}
      </div>
      <div id="approvals-tabpanel" role="tabpanel" aria-labelledby={`approvals-tab-${tab}`}>
        {tab === "pending" && <PendingApprovalsList />}
        {tab === "rules" && <ApprovalRules workspace={workspace} threadId={threadId} />}
        {tab === "decisions" && <DecisionLog threadId={threadId} />}
        {tab === "health" && <HealthScan />}
      </div>
    </div>
  );
}

// The Chat page's dialog for approvals: saved rules, the decision log and the scan.
export function ApprovalsPanel({
  threadId,
  workspace,
  onClose,
}: {
  threadId: number | null;
  workspace: string | null;
  onClose: () => void;
}) {
  const t = useT();
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }} title={t("approvals.title")} size="wide">
      <ApprovalsTabs threadId={threadId} workspace={workspace} />
    </Dialog>
  );
}

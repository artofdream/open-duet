"use client";

import { Check, ChevronDown, ChevronRight, Inbox, Maximize2, Minimize2, Search, Undo2, X } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { chatRouteHref } from "@/lib/panel";
import {
  filterInboxThreads,
  groupRows,
  matchesInboxSearch,
  nextAfter,
  threadOwnersFromList,
  type InboxRow,
  type ThreadFilter,
} from "@/lib/inbox";
import {
  approveInboxRow,
  closeInbox,
  doneInboxRow,
  markAllInboxRead,
  refreshInbox,
  setInboxReading,
  useInboxSnapshot,
} from "@/lib/inbox-store";
import { IconButton } from "@/components/ui/IconButton";
import { LoadingState, ErrorState } from "@/components/chat/PanelState";
import { RightPanelShell } from "@/components/chat/RightPanelShell";
import { InboxRowItem, type InboxQuickAction } from "./InboxRow";
import { InboxReading } from "./InboxReading";
import { ThreadFilterBar } from "./ThreadFilterBar";
import { FinishedThreads, InboxActiveThreads, PinnedThreads } from "./InboxSections";
import { useInboxHold } from "./useInboxHold";

const INBOX_WIDTH_KEY = "od-inbox-panel-width";
const INBOX_DEFAULT_WIDTH = 380;
const INBOX_WIDE_WIDTH = 640;

export function InboxPanel({
  inline,
  currentThreadId = null,
  onNavigateThread,
  onClose,
}: {
  inline: boolean;
  currentThreadId?: number | null;
  onNavigateThread?: (threadId: number) => void;
  onClose: () => void;
}) {
  const router = useRouter();
  const { view, loading, error, panel } = useInboxSnapshot();
  const [query, setQuery] = useState("");
  const [threadFilter, setThreadFilter] = useState<ThreadFilter>({});
  const [doneOpen, setDoneOpen] = useState(false);
  const [panelWidth, setPanelWidth] = useState(INBOX_DEFAULT_WIDTH);
  const [widthPreset, setWidthPreset] = useState<{ width: number; nonce: number } | null>(null);
  const isWide = panelWidth >= 520;

  const allRows = useMemo(() => view?.rows ?? [], [view?.rows]);
  const filteredRows = useMemo(
    () => (query.trim() ? allRows.filter((r) => matchesInboxSearch(r, query)) : allRows),
    [allRows, query],
  );
  const { forYou, activity, done } = useMemo(() => groupRows(filteredRows), [filteredRows]);

  const navigableIds = useMemo(
    () => [...forYou, ...activity, ...(doneOpen ? done : [])].map((r) => r.id),
    [forYou, activity, done, doneOpen],
  );

  const readingRow = panel.readingId ? allRows.find((r) => r.id === panel.readingId) ?? null : null;
  const readingIndex = readingRow ? navigableIds.indexOf(readingRow.id) : -1;

  const { markedUndoId, undoRead } = useInboxHold(allRows, panel.readingId);

  const allPanelThreads = useMemo(
    () => [
      ...(view?.pinned_threads ?? []),
      ...(view?.active_threads ?? []),
      ...(view?.finished_threads ?? []),
    ],
    [view],
  );
  const owners = useMemo(() => threadOwnersFromList(allPanelThreads), [allPanelThreads]);
  const activeThreads = useMemo(
    () => filterInboxThreads(view?.active_threads ?? [], threadFilter),
    [view?.active_threads, threadFilter],
  );
  const finishedThreads = useMemo(
    () => filterInboxThreads(view?.finished_threads ?? [], threadFilter),
    [view?.finished_threads, threadFilter],
  );

  const navigateToThread = (threadId: number) => {
    if (onNavigateThread) {
      onNavigateThread(threadId);
    } else {
      router.push(chatRouteHref(`thread=${threadId}`, inline ? "inbox" : null));
    }
    if (!inline) {
      closeInbox();
      onClose();
    }
  };

  const handleClose = useCallback(() => {
    closeInbox();
    onClose();
  }, [onClose]);

  const toggleWidePreset = () => {
    const nextWidth = isWide ? INBOX_DEFAULT_WIDTH : INBOX_WIDE_WIDTH;
    setWidthPreset((prev) => ({ width: nextWidth, nonce: (prev?.nonce ?? 0) + 1 }));
  };

  const handleQuickAction = async (row: InboxRow, action: InboxQuickAction) => {
    if (action === "open" || action === "reply") {
      setInboxReading(row.id);
      return;
    }
    if (action === "allow" || action === "deny") {
      try {
        await approveInboxRow(row.id, action, false);
      } catch {
        setInboxReading(row.id);
      }
      return;
    }
    if (action === "done") {
      try {
        await doneInboxRow(row.id);
      } catch {
        setInboxReading(row.id);
      }
      return;
    }
    if (action === "chat" && row.origin.thread_id != null) {
      navigateToThread(row.origin.thread_id);
    }
  };

  const handleSettled = (row: InboxRow) => {
    const next = nextAfter(navigableIds, row.id);
    setInboxReading(next);
  };

  const hasUnread = Boolean(view && view.rows.some((r) => r.unread));
  const header = (
    <header className="flex shrink-0 items-center gap-2 border-b border-line/60 px-4 py-2.5">
      <Inbox size={16} aria-hidden="true" className="shrink-0 text-muted" />
      <h2 className="text-sm font-medium text-ink">Inbox</h2>
      {view && view.counts.for_you > 0 && (
        <span className="text-xs font-medium tabular-nums text-muted">
          {view.counts.for_you}
        </span>
      )}
      <div className="ml-auto flex items-center gap-1.5">
        {hasUnread && (
          <button
            type="button"
            onClick={() => void markAllInboxRead()}
            className="cursor-pointer whitespace-nowrap px-1.5 text-xs text-accent hover:underline"
          >
            Mark all read
          </button>
        )}
        {inline && (
          <IconButton
            label={isWide ? "Narrow inbox panel" : "Widen inbox panel"}
            onClick={toggleWidePreset}
            className="size-8"
          >
            {isWide ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
          </IconButton>
        )}
        <IconButton label="Close inbox" onClick={handleClose} className="size-8">
          <X size={16} />
        </IconButton>
      </div>
    </header>
  );

  const body = (
    <div className="flex min-h-0 flex-1 flex-col">
      {markedUndoId && (
        <div className="flex items-center justify-between border-b border-line bg-inset/80 px-3 py-1.5 text-xs">
          <span className="text-muted">Marked as read</span>
          <button
            type="button"
            onClick={undoRead}
            className="inline-flex cursor-pointer items-center gap-1 font-medium text-accent hover:underline"
          >
            <Undo2 size={12} aria-hidden="true" />
            <span>Undo</span>
          </button>
        </div>
      )}

      {readingRow ? (
        <InboxReading
          row={readingRow}
          index={readingIndex}
          total={navigableIds.length}
          canPrev={readingIndex > 0}
          canNext={readingIndex >= 0 && readingIndex < navigableIds.length - 1}
          onBack={() => setInboxReading(null)}
          onPrev={() => {
            if (readingIndex > 0) setInboxReading(navigableIds[readingIndex - 1] ?? null);
          }}
          onNext={() => {
            if (readingIndex >= 0 && readingIndex < navigableIds.length - 1) {
              setInboxReading(navigableIds[readingIndex + 1] ?? null);
            }
          }}
          onSettled={() => handleSettled(readingRow)}
          onOpenThread={navigateToThread}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="border-b border-line/60 px-3 py-2">
            <label className="relative block">
              <Search
                size={14}
                aria-hidden="true"
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted"
              />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search approvals, questions, results…"
                aria-label="Search inbox"
                className="h-8 w-full rounded-field border border-line bg-raised pl-8 pr-3 text-xs text-ink placeholder:text-faint focus:border-accent focus:outline-none"
              />
            </label>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto">
            {loading && !view && <div className="p-4"><LoadingState rows={4} /></div>}
            {error && !view && <div className="p-4"><ErrorState message={error} onRetry={() => void refreshInbox()} /></div>}

            {view && (
              <>
                {!query.trim() && (
                  <PinnedThreads
                    threads={view.pinned_threads}
                    currentThreadId={currentThreadId}
                    onNavigate={navigateToThread}
                    onUnpinned={() => void refreshInbox(true)}
                  />
                )}

                <section className="px-2 py-2.5" aria-label="For you">
                  {forYou.length > 0 && (
                    <div className="mb-1 flex items-center justify-between px-2 text-[11px] font-semibold uppercase tracking-wider text-muted">
                      <span>For you</span>
                      <span className="font-normal tabular-nums text-faint">{forYou.length}</span>
                    </div>
                  )}
                  {forYou.length === 0 && activity.length === 0 ? (
                    <div className="mx-auto flex max-w-[16rem] flex-col items-center px-4 py-8 text-center">
                      <Inbox size={22} aria-hidden="true" className="text-faint" />
                      <p className="mt-2.5 text-sm font-medium text-ink">All caught up</p>
                      <p className="mt-1 text-xs leading-relaxed text-muted">
                        Approvals, agent questions, and completed work will appear here.
                      </p>
                    </div>
                  ) : forYou.length > 0 ? (
                    <div className="space-y-0.5">
                      {forYou.map((row) => (
                        <InboxRowItem
                          key={row.id}
                          row={row}
                          selected={panel.readingId === row.id}
                          onOpen={(r) => setInboxReading(r.id)}
                          onQuickAction={handleQuickAction}
                        />
                      ))}
                    </div>
                  ) : null}
                </section>

                {activity.length > 0 && (
                  <section className="border-t border-line/60 px-2 py-2.5" aria-label="Activity">
                    <div className="mb-1 flex items-center justify-between px-2 text-[11px] font-semibold uppercase tracking-wider text-muted">
                      <span>Activity</span>
                      <span className="font-normal tabular-nums text-faint">{activity.length}</span>
                    </div>
                    <div className="space-y-0.5">
                      {activity.map((row) => (
                        <InboxRowItem
                          key={row.id}
                          row={row}
                          selected={panel.readingId === row.id}
                          onOpen={(r) => setInboxReading(r.id)}
                          onQuickAction={handleQuickAction}
                        />
                      ))}
                    </div>
                  </section>
                )}

                {(allPanelThreads.length > 0 || view.fixes.length > 0) && (
                  <ThreadFilterBar owners={owners} filter={threadFilter} onChange={setThreadFilter} />
                )}

                <InboxActiveThreads
                  threads={activeThreads}
                  fixes={view.fixes}
                  currentThreadId={currentThreadId}
                  onNavigate={navigateToThread}
                />

                <FinishedThreads
                  threads={finishedThreads}
                  currentThreadId={currentThreadId}
                  onNavigate={navigateToThread}
                />

                {done.length > 0 && (
                  <section className="border-t border-line/60 px-2 py-2.5" aria-label="Done">
                    <button
                      type="button"
                      onClick={() => setDoneOpen((v) => !v)}
                      aria-expanded={doneOpen}
                      className="flex w-full cursor-pointer items-center gap-1.5 px-2 text-xs text-muted hover:text-ink"
                    >
                      {doneOpen ? (
                        <ChevronDown size={13} aria-hidden="true" />
                      ) : (
                        <ChevronRight size={13} aria-hidden="true" />
                      )}
                      <Check size={13} aria-hidden="true" />
                      <span className="font-medium">Done</span>
                      <span className="ml-auto font-normal tabular-nums text-faint">{done.length}</span>
                    </button>
                    {doneOpen && (
                      <div className="mt-1 space-y-0.5">
                        {done.map((row) => (
                          <InboxRowItem
                            key={row.id}
                            row={row}
                            selected={panel.readingId === row.id}
                            onOpen={(r) => setInboxReading(r.id)}
                            onQuickAction={handleQuickAction}
                          />
                        ))}
                      </div>
                    )}
                  </section>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );

  return (
    <RightPanelShell
      inline={inline}
      ariaLabel="Inbox"
      resizeLabel="Resize inbox panel"
      minWidth={320}
      defaultWidth={INBOX_DEFAULT_WIDTH}
      storageKey={INBOX_WIDTH_KEY}
      presetWidth={widthPreset}
      onWidthChange={setPanelWidth}
      onClose={handleClose}
      header={header}
    >
      {body}
    </RightPanelShell>
  );
}

"use client";

import { ArrowLeft, MoreHorizontal, RefreshCw, Settings, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError, type Agent } from "@/lib/api";
import { accountName, type ComposioAccount } from "@/lib/connected-apps";
import {
  accountChoices, accountLabel, CUT_MARK, CUT_NOTE, draftSavedLine, messageShown, parseReceipts, type TicketReceipt, AUTO_DRAFT_LABEL, autoDraftText, AUTO_SORT_COST_NOTE, AUTO_SYNC_HELP, AUTO_SYNC_OPTIONS, autoSortText, chipStatuses, countsFor, errorText, gmailLevel, lastSyncedAt, parseTicketList,
  parseTicketSettings, parseTicketSort, connectedLine, parseNames, suggestAgainProblem, SUGGEST_QUEUED, SUGGEST_STILL_BUSY, parseTicketSync, parseTicketThread, plural, PRIORITY_LABEL, relativeAge, sortResultText, SORT_LABEL, STATUS_HINT, STATUS_LABEL,
  STATUS_LINE_MS, parseSuggestion, suggestionEligible, suggestionPollAction, suggestionView, SUGGEST_HELP, SUGGEST_MODES, SUGGEST_POLL_MAX_MS, SUGGEST_POLL_MS, suggestSettingText, draftsAllowed, type Suggestion, type SuggestMode, syncedShort, syncScheduleText, syncText, titleOf, visibleTickets, type Ticket, type TicketList, type TicketPriority, type TicketSettings, type TicketSortMode,
  type TicketStatus, type TicketThread,
  boxThreadFor, withConversation, openConversationsText, type TicketConversation,
} from "@/lib/support-tickets";
import { copyToClipboard } from "@/lib/clipboard";
import { KnowledgeSources } from "./KnowledgeSources";
import { SuggestedReplyCard } from "./SuggestedReplyCard";
import { TicketsChatBox, type BoxCommand } from "./TicketsChatBox";

function MessageBody({ message }: { message: { text: string; truncated: boolean } }) {
  const [expanded, setExpanded] = useState(false);
  const shown = messageShown(message, expanded);
  return (
    <>
      <p className="mt-1 whitespace-pre-wrap break-words">{shown.text || "(no text)"}{shown.cut ? CUT_MARK : ""}</p>
      {shown.folded && <button type="button" className="mt-1 cursor-pointer text-xs font-medium text-accent hover:underline" onClick={() => setExpanded((v) => !v)}>{expanded ? "Show less" : "Show more"}</button>}
      {shown.cut && <p className="mt-1 text-xs text-muted">{CUT_NOTE}</p>}
    </>
  );
}

const BUTTON = "cursor-pointer rounded-field border border-line px-2.5 py-1 text-xs font-medium hover:bg-hover disabled:cursor-not-allowed disabled:opacity-60";
const FIELD = "rounded-field border border-line bg-transparent px-2 py-1 text-xs";
const ICON = "grid size-7 shrink-0 cursor-pointer place-items-center rounded-full text-muted hover:bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-60";
// The drawer's own tab strip is sticky at the top of the scroll area; the list's chips and search stick just below it.
const STICKY_TOP = "sticky top-[52px] z-[9] -mx-4 bg-surface px-4";
const REFRESHED_KEY = (agentId: number) => `suparagent:tickets-refreshed:${agentId}`;
const PRIORITY_STYLE: Record<TicketPriority, string> = {
  urgent: "bg-danger/15 text-danger", high: "bg-warning/20 text-ink", normal: "bg-inset text-muted", low: "bg-inset text-muted",
};

function readRefreshed(agentId: number): number | null {
  try {
    const raw = window.localStorage.getItem(REFRESHED_KEY(agentId));
    const n = raw === null ? NaN : Number(raw);
    return Number.isFinite(n) ? n : null;
  } catch { return null; }
}

function PriorityBadge({ ticket, long }: { ticket: Ticket; long?: boolean }) {
  if (!ticket.priority) return null;
  return <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[11px] font-medium ${PRIORITY_STYLE[ticket.priority]}`}>{PRIORITY_LABEL[ticket.priority]}{long && ticket.priority_stale ? " (may be out of date)" : ""}</span>;
}

// The Tickets tab of a support agent's drawer: a viewer plus one chat box. The list comes first (chips and search stay at the top, the
// chat box at the bottom); every ticket action is a message to the agent in the chat box, never a button. Settings live in one
// collapsed section at the end. Statuses, priorities and the support filter live in Open Dots only: nothing here changes the mailbox.
export function AgentTicketsTab({ agent }: { agent: Agent }) {
  const agentId = agent.id;
  const [data, setData] = useState<TicketList | null>(null);
  const [savedAnswers, setSavedAnswers] = useState<string[] | null>(null);
  const [againProblem, setAgainProblem] = useState<{ id: number; text: string } | null>(null);
  const [settings, setSettings] = useState<TicketSettings | null>(null);
  const [filterDraft, setFilterDraft] = useState("");
  const [capDraft, setCapDraft] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<ComposioAccount[]>([]);
  const [filter, setFilter] = useState<TicketStatus>("open");
  const [account, setAccount] = useState<string | null>(null);
  const [order, setOrder] = useState<TicketSortMode>("priority");
  const [query, setQuery] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [thread, setThread] = useState<{ id: number; value: TicketThread | null; error: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [sorting, setSorting] = useState(false);
  const overLimit = useRef(0); // tickets the last sync left in To review because of the daily limit; told again when the sort ends
  const [chatThread, setChatThread] = useState<number | null>(null);   // the queue conversation
  const [conversations, setConversations] = useState<TicketConversation[]>([]);   // each ticket's own conversation
  const [refreshedAt, setRefreshedAt] = useState<number | null>(() => readRefreshed(agentId));
  const [now, setNow] = useState(() => Date.now());
  const live = useRef(true);
  const latest = useRef(0);
  const picked = useRef(false);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 30_000); return () => window.clearInterval(timer); }, []);
  // A result line (a sync or a sort) is only a passing remark: it goes away by itself.
  useEffect(() => {
    if (status === null) return;
    const timer = window.setTimeout(() => setStatus(null), STATUS_LINE_MS);
    return () => window.clearTimeout(timer);
  }, [status]);

  const reload = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const parsed = parseTicketList(await api.getTickets(agentId));
      if (!live.current || mine !== latest.current) return;
      if (parsed) {
        setData(parsed); setError(null);
        if (!picked.current) { picked.current = true; if (parsed.counts.open === 0 && parsed.counts.review > 0) setFilter("review"); }
      } else setError("The tickets came back in a form this tab does not read.");
    } catch (err) {
      if (live.current && mine === latest.current) setError(errorText(err instanceof ApiError ? err.status : undefined, err instanceof Error ? err.message : ""));
    }
  }, [agentId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void reload();
    api.getTicketSettings(agentId).then((raw) => { const s = parseTicketSettings(raw); if (live.current && s) { setSettings(s); setFilterDraft(s.filter); setChatThread(s.chat_thread_id); setConversations(s.ticket_conversations); } }, () => {});
    api.getTicketSavedAnswers(agentId).then((raw) => { if (live.current) setSavedAnswers(parseNames(raw.saved_answers)); }, () => {});
    api.listComposioAccounts().then((list) => { if (live.current) setAccounts(list.filter((a) => a.toolkit === "gmail")); }, () => {});
  }, [agentId, reload]);

  const tickets = useMemo(() => data?.tickets ?? [], [data]);
  const choices = useMemo(() => accountChoices(tickets, accounts), [tickets, accounts]);
  const activeAccount = account !== null && choices.some((c) => c.id === account) ? account : null;
  const counts = useMemo(() => countsFor(tickets, activeAccount), [tickets, activeAccount]);
  const rows = useMemo(() => visibleTickets(tickets, filter, query, activeAccount, order), [tickets, filter, query, activeAccount, order]);
  const selected = tickets.find((t) => t.id === selectedId) ?? null;
  const detailTop = useRef<HTMLDivElement>(null);
  // The suggested reply of the open ticket: asked for once when the ticket opens, read every 2 s while it is prepared (at most 10 minutes).
  const [suggestion, setSuggestion] = useState<{ id: number; value: Suggestion | null } | null>(null);
  const [command, setCommand] = useState<BoxCommand>(null);
  const [chatBusy, setChatBusy] = useState(false);
  const [draftsOn, setDraftsOn] = useState(false);
  const commandSeq = useRef(0);
  const suggestRun = useRef(0);
  const selectedStatus = selected?.status ?? null;
  const eligible = selectedStatus !== null && suggestionEligible(selectedStatus);
  const followSuggestion = useCallback(async (id: number, force: boolean) => {
    const mine = ++suggestRun.current;
    const started = Date.now();
    let value: Suggestion | null = null;
    let call: "post" | "get" = "post";
    if (force) setAgainProblem(null);
    let queued = force;   // the owner's click, until the server takes it: it is asked again while another ticket's run goes on
    while (live.current && mine === suggestRun.current) {
      let answered = false;
      try {
        const raw = call === "post" ? await api.startTicketSuggestion(agentId, id, queued) : await api.getTicketSuggestion(agentId, id);
        const parsed = parseSuggestion(raw);
        if (parsed) { value = parsed; answered = true; }
      } catch { /* the card keeps what it had; the next tick tries again */ }
      if (!live.current || mine !== suggestRun.current) return;
      if (queued) {
        const problem = suggestAgainProblem(answered ? value : null);
        if (problem !== null) { setAgainProblem({ id, text: problem }); if (answered) setSuggestion({ id, value }); return; }
        if (value?.busy) {
          const late = Date.now() - started >= SUGGEST_POLL_MAX_MS;
          setAgainProblem({ id, text: late ? SUGGEST_STILL_BUSY : SUGGEST_QUEUED });
          setSuggestion({ id, value });
          if (late) return;
          await new Promise((r) => window.setTimeout(r, SUGGEST_POLL_MS));
          continue;
        }
        queued = false;
        setAgainProblem(null);
      }
      setSuggestion({ id, value });
      const next = suggestionPollAction(value, Date.now() - started);
      if (next === "stop") return;
      call = next;
      await new Promise((r) => window.setTimeout(r, SUGGEST_POLL_MS));
    }
  }, [agentId, setSuggestion, setAgainProblem]);
  useEffect(() => {
    if (selectedId === null || !eligible) { suggestRun.current++; return; }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSuggestion(null);
    void followSuggestion(selectedId, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
    return () => { suggestRun.current++; };
  }, [selectedId, eligible, followSuggestion]);
  // After the chat changed something (an edit of the suggestion, a draft), read the suggestion again.
  const rereadSuggestion = () => {
    if (selectedId === null || !eligible) return;
    api.getTicketSuggestion(agentId, selectedId).then((raw) => { const v = parseSuggestion(raw); if (live.current && v) setSuggestion({ id: selectedId, value: v }); }, () => {});
  };
  const send = (kind: "send" | "allow-drafts", message?: string) => setCommand({ seq: ++commandSeq.current, kind, message });
  const [receipts, setReceipts] = useState<TicketReceipt[] | null>(null);
  // Opening a ticket starts at the top of its conversation, whatever the list's scroll position was.
  useEffect(() => { if (selectedId !== null) detailTop.current?.scrollIntoView({ block: "start" }); }, [selectedId]);
  // The newest receipts, to say when a draft is waiting in Gmail for an open ticket.
  useEffect(() => {
    if (selectedId === null) return;
    let alive = true;
    api.getTicketReceipts(agentId).then((raw) => { if (alive) setReceipts(parseReceipts(raw)); }, () => {});
    return () => { alive = false; };
  }, [agentId, selectedId, data]);
  const draftLine = selected ? draftSavedLine(selected, receipts) : null;
  const labelOf = (id: string) => accountLabel(accounts.map((a) => ({ id: a.id, alias: a.alias, label: accountName(a) === a.id ? null : accountName(a) })), id);

  // Read the conversation of the selected ticket (read-only; the server checks the share again).
  useEffect(() => {
    if (selectedId === null) return;
    let alive = true;
    api.getTicketThread(agentId, selectedId).then(
      (raw) => { if (alive) { const value = parseTicketThread(raw); setThread({ id: selectedId, value, error: value ? null : "The conversation came back in a form this tab does not read." }); } },
      (err) => { if (alive) setThread({ id: selectedId, value: null, error: err instanceof ApiError && err.status === 404 ? "This conversation is no longer available (it may be outside this worker's share)." : "The conversation could not be read from Gmail right now. Try again in a moment." }); },
    );
    return () => { alive = false; };
  }, [agentId, selectedId]);

  // New mail arrives on its own (the server syncs when it does), so quietly re-read the list now and then.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void reload();
      api.getTicketSettings(agentId).then((raw) => {
        const s = parseTicketSettings(raw);
        if (!live.current || !s) return;
        setSettings(s);
        if (s.last_sort?.state === "running" && Date.now() - s.last_sort.at < 2 * 3600_000) setSorting(true); // a sort the server started on its own
      }, () => {});
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [agentId, reload]);

  // While the worker sorts, watch the review count go down; stop when it reaches zero or after two minutes.
  useEffect(() => {
    if (!sorting) return;
    const started = Date.now();
    let serverRunning = false;
    const timer = window.setInterval(() => {
      void reload();
      // The server says when the sort run is over and how it went; the time limit is only the fallback for the "Sorting…" label.
      api.getTicketSettings(agentId).then((raw) => {
        const s = parseTicketSettings(raw);
        if (!live.current || !s) return;
        setSettings(s);
        serverRunning = s.last_sort?.state === "running" && s.last_sort.at >= started - 5000;
        if (s.last_sort && s.last_sort.state !== "running" && s.last_sort.at >= started - 5000) { setSorting(false); setStatus(sortResultText(s.last_sort, overLimit.current)); overLimit.current = 0; }
      }, () => {});
      if (Date.now() - started > (serverRunning ? 45 * 60_000 : 120_000)) setSorting(false);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [sorting, reload, agentId]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (sorting && data && data.counts.review === 0) setSorting(false);
  }, [sorting, data]);

  const act = async (key: string, run: () => Promise<void>) => {
    if (busy) return;
    setBusy(key); setError(null);
    try { await run(); } catch (err) {
      if (live.current) setError(errorText(err instanceof ApiError ? err.status : undefined, err instanceof Error ? err.message : ""));
    } finally { if (live.current) setBusy(null); }
    if (live.current) await reload();
  };

  const refresh = () => act("sync", async () => {
    const result = parseTicketSync(await api.syncTickets(agentId));
    const stamp = Date.now();
    try { window.localStorage.setItem(REFRESHED_KEY(agentId), String(stamp)); } catch { /* the time is only a hint */ }
    if (!live.current) return;
    setRefreshedAt(stamp); setNow(stamp);
    setStatus(result ? syncText(result) : "The refresh came back in a form this tab does not read.");
    if (result && result.created > 0) setFilter("review");
    if (result?.sort?.state === "started") { overLimit.current = result.sort.waiting; setSorting(true); } // the server started the sort run itself
  });
  // Settings autosave when they change.
  const allowSender = (sender: string) => act(`a${sender}`, async () => {
    const s = parseTicketSettings(await api.allowTicketSender(agentId, sender));
    if (live.current && s) setSettings(s);
  });
  const saveFilter = () => {
    if (filterDraft === (settings?.filter ?? "")) return;
    void act("filter", async () => {
      const s = parseTicketSettings(await api.setTicketFilter(agentId, filterDraft));
      if (live.current && s) { setSettings(s); setFilterDraft(s.filter); setStatus(s.filter ? "Support filter saved. The next refresh reads only mail that matches it." : "Support filter cleared."); }
    });
  };
  const saveAutoSort = (enabled: boolean, cap?: number) => act("auto", async () => {
    const s = parseTicketSettings(await api.setTicketAutoSort(agentId, enabled, cap));
    if (live.current && s) { setSettings(s); setCapDraft(null); }
  });
  const saveAutoDraft = (enabled: boolean) => act("autodraft", async () => {
    const s = parseTicketSettings(await api.setTicketAutoDraft(agentId, enabled));
    if (live.current && s) setSettings(s);
  });
  const saveSuggest = (mode: SuggestMode) => act("suggest", async () => {
    const s = parseTicketSettings(await api.setTicketSuggestReplies(agentId, mode));
    if (live.current && s) setSettings(s);
  });
  const saveAutoSync = (minutes: number) => act("autosync", async () => {
    const s = parseTicketSettings(await api.setTicketAutoSync(agentId, minutes));
    if (live.current && s) setSettings(s);
  });
  const saveCap = () => {
    if (!settings || capDraft === null) return;
    if (/^\d+$/.test(capDraft) && Number(capDraft) >= 1 && Number(capDraft) <= 5000 && Number(capDraft) !== settings.auto_sort_cap) void saveAutoSort(settings.auto_sort, Number(capDraft));
    else setCapDraft(null);
  };
  // The '…' menu: sort what is left in To review (for example what was over the daily limit).
  const sort = () => act("sort", async () => {
    const result = parseTicketSort(await api.sortTickets(agentId));
    if (!live.current) return;
    if (!result) setError("The sort came back in a form this tab does not read.");
    else if (result.count === 0) setStatus("Nothing is waiting for review.");
    else if (!result.started) setError("The worker could not start, so nothing was sorted. Its engine may be unavailable; try again in a moment.");
    else { setSorting(true); setStatus(`The worker is sorting ${plural(result.count, "thread")} in ${plural(result.batches, "batch")}. This list updates as it goes.`); }
  });

  const chat = (
    <TicketsChatBox
      key={selected?.id ?? 0}
      agentId={agentId} agentName={agent.name} gmailLevel={gmailLevel(agent.connector_scopes)} threadId={boxThreadFor(selected?.id ?? null, conversations, chatThread)}
      onThread={(id) => (selected ? setConversations((list) => withConversation(list, selected.id, id)) : setChatThread(id))}
      openConversations={conversations.filter((c) => !c.closed).length} onChanged={() => { void reload(); rereadSuggestion(); }}
      command={command} onBusy={setChatBusy} onDraftsAllowed={() => setDraftsOn(true)}
      context={selected ? { id: selected.id, subject: selected.subject, status: selected.status, accountLabel: choices.length > 0 ? labelOf(selected.account_id) : null } : null}
    />
  );

  // -- one ticket ---------------------------------------------------------------------------------------------------------
  if (selected) {
    const view = thread && thread.id === selected.id ? thread : null;
    const latestCustomer = view?.value ? [...view.value.messages].reverse().find((m) => !m.from_owner) : undefined;
    return (
      <div ref={detailTop} className="scroll-mt-14 text-sm">
        <div className="py-1.5">
          <button type="button" className="inline-flex cursor-pointer items-center gap-1 text-xs text-muted hover:text-ink" onClick={() => setSelectedId(null)}>
            <ArrowLeft size={14} aria-hidden="true" /> Back to tickets
          </button>
        </div>
        <div className="space-y-3 pb-3">
          {error && <p role="alert" className="text-danger">{error}</p>}
          <h3 className="break-words text-base font-semibold">{titleOf(selected)}</h3>
          <p className="break-words text-xs text-muted">
            {selected.customer ?? "Unknown sender"} · {STATUS_LABEL[selected.status]}
            {choices.length > 0 ? ` · ${labelOf(selected.account_id)}` : ""}
            {selected.last_message_at ? ` · last message ${new Date(selected.last_message_at).toLocaleString()}` : ""}
            {selected.reopened_count > 0 ? ` · reopened ${plural(selected.reopened_count, "time")}` : ""}
          </p>
          <div className="flex flex-wrap items-center gap-2"><PriorityBadge ticket={selected} long /></div>
          {selected.priority_reason && <p className="text-xs text-muted">Why this priority: {selected.priority_reason}</p>}
          {selected.status === "attention" && selected.summary && <p className="rounded-field border border-line p-3 text-xs"><span className="font-medium">Why it needs your attention:</span> {selected.summary}</p>}
          {selected.status === "ignored" && selected.summary && <p className="rounded-field border border-line p-3 text-xs"><span className="font-medium">Sorted as not support:</span> {selected.summary}</p>}
          {selected.status === "skipped" && <p className="rounded-field border border-line p-3 text-xs"><span className="font-medium">Skipped:</span> {selected.summary ?? "You chose not to act on this one."}</p>}
          {selected.status === "resolved" && selected.summary && (
            <p className="rounded-field border border-line p-3 text-xs"><span className="font-medium">Summary{selected.summary_by === "agent" ? " (by the worker)" : ""}:</span> {selected.summary}</p>
          )}
          {draftLine && <p className="text-xs text-muted">{draftLine}</p>}
          <section aria-label="Conversation" className="space-y-2">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted">Conversation</h4>
            {!view && <p className="text-xs text-muted">Reading the conversation…</p>}
            {view?.error && <p role="alert" className="text-xs text-danger">{view.error}</p>}
            {view?.value && view.value.messages.length === 0 && <p className="text-xs text-muted">No messages could be shown for this thread.</p>}
            {view?.value?.older_not_shown && <p className="text-xs text-muted">Older messages are not shown.</p>}
            {view?.value?.messages.map((m, i) => (
              <article key={i} className={`rounded-field border p-3 ${m === latestCustomer ? "border-ink/30 bg-hover/60" : "border-line"}`}>
                <p className="break-words text-xs text-muted">{m.from_owner ? "You" : (m.sender ?? "Unknown sender")}{m.at ? ` · ${new Date(m.at).toLocaleString()}` : ""}{m === latestCustomer ? " · latest from the customer" : ""}</p>
                <MessageBody message={m} />
              </article>
            ))}
            <p className="text-xs text-muted">Ask the agent below to resolve, move or draft. Nothing is sent.</p>
          </section>
          {(() => {
            const mine = suggestion && suggestion.id === selected.id ? suggestion.value : null;
            const kind = suggestionView(mine, selected.status, suggestion === null || suggestion.id !== selected.id);
            if (kind === "hidden") return null;
            return (
              <SuggestedReplyCard view={kind} suggestion={mine} mayDraft={draftsOn || draftsAllowed(gmailLevel(agent.connector_scopes))} busy={chatBusy} queued={againProblem?.id === selected.id && againProblem.text === SUGGEST_QUEUED}
                connected={connectedLine(savedAnswers?.length ?? null, settings?.reference_sources ?? null)} problem={againProblem?.id === selected.id ? againProblem.text : null}
                onSaveDraft={(message) => send("send", message)} onAllowDrafts={() => send("allow-drafts")} onCopy={copyToClipboard}
                onRetry={() => void followSuggestion(selected.id, true)}
                onDismiss={() => { api.dismissTicketSuggestion(agentId, selected.id).then((raw) => { const v = parseSuggestion(raw); if (live.current && v) setSuggestion({ id: selected.id, value: v }); }, () => {}); }} />
            );
          })()}
        </div>
        {chat}
      </div>
    );
  }

  // -- the list -----------------------------------------------------------------------------------------------------------
  const review = counts.review;
  const chips = chipStatuses(counts, filter);
  const noFilter = settings !== null && settings.filter === "";
  return (
    <div className="text-sm">
      <div className={`${STICKY_TOP} space-y-1.5 pb-1.5`}>
        <div className="flex items-center gap-1">
          <div role="tablist" aria-label="Ticket status" className="flex min-w-0 flex-1 gap-1 overflow-x-auto whitespace-nowrap [scrollbar-width:none]">
            {chips.map((chip) => (
              <button key={chip} type="button" role="tab" aria-selected={filter === chip} onClick={() => setFilter(chip)}
                className={`shrink-0 cursor-pointer rounded-full border px-2.5 py-0.5 text-xs ${filter === chip ? "border-ink bg-ink text-surface" : "border-line text-muted hover:bg-hover hover:text-ink"}`}>
                {STATUS_LABEL[chip]} {counts[chip]}
              </button>
            ))}
          </div>
          <div className="relative">
            <button type="button" aria-label="More options" aria-expanded={menuOpen} className={ICON} onClick={() => setMenuOpen((v) => !v)}><MoreHorizontal size={16} aria-hidden="true" /></button>
            {menuOpen && (
              <div className="absolute right-0 top-8 z-20 w-56 space-y-2 rounded-field border border-line bg-surface p-2 text-xs shadow-md">
                {choices.length > 0 && (
                  <select aria-label="Gmail account" className={`${FIELD} w-full`} value={activeAccount ?? ""} onChange={(e) => { setAccount(e.target.value === "" ? null : e.target.value); setMenuOpen(false); }}>
                    <option value="">All accounts</option>
                    {choices.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
                  </select>
                )}
                <button type="button" className={`${BUTTON} w-full text-left`} disabled={busy !== null || sorting || review === 0} onClick={() => { setFilter("review"); setMenuOpen(false); void sort(); }}>
                  {sorting ? `Sorting… ${review} left` : review > 0 ? `Sort ${plural(review, "ticket")} in To review` : "Nothing to sort"}
                </button>
              </div>
            )}
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          <input type="search" aria-label="Search tickets" placeholder="Search" value={query} onChange={(e) => setQuery(e.target.value)} className={`${FIELD} min-w-0 flex-1`} />
          <select aria-label="Order" className={`${FIELD} w-auto py-0.5 text-[11px]`} value={order} onChange={(e) => setOrder(e.target.value as TicketSortMode)}>
            {(Object.keys(SORT_LABEL) as TicketSortMode[]).map((m) => <option key={m} value={m}>{SORT_LABEL[m]}</option>)}
          </select>
          <button type="button" aria-label="Refresh from Gmail" title="Refresh from Gmail" className={ICON} disabled={busy !== null} onClick={() => void refresh()}>
            <RefreshCw size={14} className={busy === "sync" ? "animate-spin" : ""} aria-hidden="true" />
          </button>
          <span className="hidden shrink-0 text-[11px] text-muted sm:inline" aria-live="polite">{syncedShort(lastSyncedAt(settings, refreshedAt), now)}</span>
        </div>
        {status && (
          <p role="status" className="flex items-center justify-between gap-2 text-xs text-muted"><span className="min-w-0">{status}</span>
            <button type="button" aria-label="Dismiss" className="shrink-0 cursor-pointer hover:text-ink" onClick={() => setStatus(null)}><X size={12} aria-hidden="true" /></button></p>
        )}
        {error && <p role="alert" className="text-xs text-danger">{error}</p>}
      </div>
      {STATUS_HINT[filter] && <p className="px-1 pb-1 text-xs text-muted">{STATUS_HINT[filter]}</p>}
      <ul aria-label={`${STATUS_LABEL[filter]} tickets`} className="-mx-1">
        {!data && !error && <li className="p-3 text-muted">Loading…</li>}
        {data && rows.length === 0 && (
          <li className="p-3 text-muted">
            {tickets.length === 0 ? "No tickets yet. Use the refresh icon to turn recent mail into tickets; new ones are sorted for you." : query ? "No ticket matches that search." : `Nothing in ${STATUS_LABEL[filter]}.`}
          </li>
        )}
        {rows.map((ticket) => (
          <li key={ticket.id}>
            <button type="button" onClick={() => { setSelectedId(ticket.id); setThread(null); }} className="block w-full cursor-pointer border-b border-line px-2 py-1.5 text-left hover:bg-hover">
              <span className="flex items-center justify-between gap-2">
                <span className="block min-w-0 truncate font-medium">{titleOf(ticket)}</span>
                <span className="flex shrink-0 items-center gap-1.5"><PriorityBadge ticket={ticket} /><span className="text-[11px] text-muted">{relativeAge(ticket.last_message_at, now)}</span></span>
              </span>
              <span className="block truncate text-xs text-muted">{ticket.customer ?? "Unknown sender"}{choices.length > 0 ? ` · ${labelOf(ticket.account_id)}` : ""}</span>
              {ticket.status === "skipped" && ticket.summary && <span className="block truncate text-xs text-muted">Skipped: {ticket.summary}</span>}
            </button>
          </li>
        ))}
      </ul>
      <details className="mt-3 rounded-field border border-line p-2 text-xs">
        <summary className="flex cursor-pointer items-center gap-1.5 font-medium">
          <Settings size={13} aria-hidden="true" /> Tickets settings
          {noFilter && <span className="size-1.5 rounded-full bg-warning" role="img" aria-label="No support filter is set" />}
        </summary>
        <div className="mt-2 space-y-3">
          {settings && (
            <div className="space-y-1">
              <label className="flex flex-wrap items-center gap-2 font-medium" htmlFor="auto-sync">Sync automatically
                <select id="auto-sync" className={`${FIELD} w-auto`} value={settings.auto_sync} disabled={busy !== null} onChange={(e) => void saveAutoSync(Number(e.target.value))}>
                  {AUTO_SYNC_OPTIONS.map((o) => <option key={o.minutes} value={o.minutes}>{o.label}</option>)}
                </select>
              </label>
              <p className="text-muted">{AUTO_SYNC_HELP}</p>
              {syncScheduleText(settings, refreshedAt, now) && <p className="text-muted" aria-live="polite">{syncScheduleText(settings, refreshedAt, now)}</p>}
            </div>
          )}
          {settings && (
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <label className="flex items-center gap-2 font-medium">
                  <input type="checkbox" checked={settings.auto_sort} disabled={busy !== null} onChange={(e) => void saveAutoSort(e.target.checked)} />
                  Sort new tickets automatically
                </label>
                <label className="flex items-center gap-1 text-muted" htmlFor="auto-sort-cap">Daily limit
                  <input id="auto-sort-cap" type="number" min={1} max={5000} className={`${FIELD} w-20`} value={capDraft ?? String(settings.auto_sort_cap)}
                    onChange={(e) => setCapDraft(e.target.value)} onBlur={saveCap} onKeyDown={(e) => { if (e.key === "Enter") saveCap(); }} />
                </label>
              </div>
              <p className="text-muted" aria-live="polite">{autoSortText(settings, counts.review)}</p>
              <p className="text-muted">{AUTO_SORT_COST_NOTE}</p>
            </div>
          )}
          {settings && (
            <div className="space-y-1">
              <label className="flex items-center gap-2 font-medium">
                <input type="checkbox" checked={settings.auto_draft} disabled={busy !== null} onChange={(e) => void saveAutoDraft(e.target.checked)} />
                Draft replies automatically
              </label>
              <p className="text-muted">{AUTO_DRAFT_LABEL}</p>
              <p className="text-muted" aria-live="polite">{autoDraftText(settings, gmailLevel(agent.connector_scopes))}</p>
            </div>
          )}
          {settings && (
            <div className="space-y-1">
              <label className="flex flex-wrap items-center gap-2 font-medium" htmlFor="suggest-replies">Suggested replies
                <select id="suggest-replies" className={`${FIELD} w-auto`} value={settings.suggest_replies} disabled={busy !== null} onChange={(e) => void saveSuggest(e.target.value as SuggestMode)}>
                  {SUGGEST_MODES.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              </label>
              <p className="text-muted">{SUGGEST_HELP}</p>
              <p className="text-muted" aria-live="polite">{suggestSettingText(settings)}</p>
            </div>
          )}
          <p className="text-muted" aria-live="polite">Each ticket you ask about has its own conversation. {openConversationsText(conversations.filter((c) => !c.closed).length)}</p>
          <p className="text-muted">Syncing and sorting automatically happen only while Suparagent is open. Closed, nothing runs and the next sync catches up once.</p>
          <div className="space-y-1">
            <label className="block text-muted" htmlFor="support-filter">Support mail filter: a Gmail search, for example label:support or to:support@example.com. It is added to every refresh; the worker&apos;s share still applies.</label>
            <input id="support-filter" className={`${FIELD} w-full`} maxLength={200} value={filterDraft} onChange={(e) => setFilterDraft(e.target.value)}
              onBlur={saveFilter} onKeyDown={(e) => { if (e.key === "Enter") saveFilter(); }} placeholder="label:support" />
            {noFilter && <p className="text-muted">Showing all mail in this worker&apos;s share. Set a filter so only support mail becomes tickets.</p>}
          </div>
          {settings && settings.ignored_senders.length > 0 && (
            <ul className="space-y-1" aria-label="Ignored senders">
              {settings.ignored_senders.map((sender) => (
                <li key={sender} className="flex items-center justify-between gap-2"><span className="truncate">{sender}</span>
                  <button type="button" className={BUTTON} disabled={busy !== null} onClick={() => void allowSender(sender)}>Stop ignoring</button></li>
              ))}
            </ul>
          )}
          {settings && <KnowledgeSources agentId={agentId} settings={settings} savedAnswers={savedAnswers} onSettings={setSettings} />}
        </div>
      </details>
      {chat}
    </div>
  );
}

"use client";

import { ArrowUp } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, type ThreadTurn } from "@/lib/api";
import { chatRouteHref } from "@/lib/panel";
import { GmailDraftsCard } from "@/components/chat/GmailDraftsCard";
import { draftsRequestOf, type DraftsRequest } from "@/lib/gmail-drafts";
import {
  AFTER_DRAFT_LEAVE, afterDraftChips, approvalPreview, approvalTitle, boxStatusLine, pendingApprovalOf, type PendingApproval, afterDraftKey, afterDraftMessage, ALLOW_DRAFTS_CHIP, chatLines, draftedTicketOf, type DraftSeen, type TicketStatus, chipMessage, draftsAllowed, examplePrompts, type GmailLevel, freshReceipt, parseReceipts, parseTicketChat, receiptText, undoResultText,
  type TicketReceipt, ownConversationLine, openConversationsText,
} from "@/lib/support-tickets";

const clock = (): number => Date.now();
type Context = { id: number; subject: string | null; status: TicketStatus; accountLabel: string | null } | null;

// The chat box of the Tickets tab. Every ticket action is a message to the agent: with a ticket open it goes to THAT ticket's own
// conversation (`threadId` is that conversation, or null before the first message), otherwise to the one queue conversation. The agent changes
// tickets with its own tools, and this shows its last few messages and, after a change, a receipt line with Undo. The full chat
// view (streaming, tool cards) is not embedded in this narrow drawer; "Open full chat" goes to it.
export type BoxCommand = { seq: number; kind: "send" | "allow-drafts"; message?: string } | null;

export function TicketsChatBox({ agentId, agentName, gmailLevel, threadId, context, onThread, onChanged, command = null, onBusy, onDraftsAllowed, openConversations = null }: {
  agentId: number; agentName: string; gmailLevel: GmailLevel | null; threadId: number | null; context: Context; onThread: (id: number) => void; onChanged: () => void;
  openConversations?: number | null; // how many tickets have an open conversation (shown in the queue view)
  // A message or the Allow-drafts card asked for by the ticket view (the suggested reply's buttons); `seq` makes each one new.
  command?: BoxCommand; onBusy?: (busy: boolean) => void; onDraftsAllowed?: () => void;
}) {
  const [text, setText] = useState("");
  const [turns, setTurns] = useState<ThreadTurn[]>([]);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<TicketReceipt | null>(null);
  const [undoNote, setUndoNote] = useState<string | null>(null);
  // Whether the agent may save Gmail drafts (its Gmail level), the agent's own "Allow drafts" request seen in the conversation, and the
  // "Allow drafts, then draft a reply" chip's own panel.
  const [allowedNow, setAllowedNow] = useState(false);
  const level: GmailLevel | null = allowedNow ? "write" : gmailLevel;
  const [request, setRequest] = useState<DraftsRequest | null>(null);
  const [chipPanel, setChipPanel] = useState(false);
  const [panelFromChip, setPanelFromChip] = useState(true);
  // The approval the agent waits for in this conversation (read from its stored events), the ids already answered here, and its text's expansion.
  const [pending, setPending] = useState<PendingApproval | null>(null);
  const [answered, setAnswered] = useState<string[]>([]);
  const [answering, setAnswering] = useState(false);
  const [approvalError, setApprovalError] = useState<string | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  // The newest turn's saved draft (from the stored events), the after-draft chips' dismissal, and the open ticket's folded recent turns.
  const [draft, setDraft] = useState<DraftSeen | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const events = useRef<{ type: string; turn_id?: number | null; data: Record<string, unknown> }[]>([]);
  const live = useRef(true);
  const sentAt = useRef(0);
  const follow = useRef(0);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const read = useCallback(async (id: number): Promise<boolean> => {
    const detail = await api.getThread(id);
    if (live.current) setTurns(detail.turns ?? []);
    return detail.active_turn_id === null || detail.active_turn_id === undefined;
  }, []);

  const readReceipt = useCallback(async () => {
    const list = parseReceipts(await api.getTicketReceipts(agentId));
    if (live.current && list) setReceipt(freshReceipt(list, sentAt.current));
  }, [agentId]);

  // Show the conversation that already exists.
  useEffect(() => {
    if (threadId === null) return;
    void read(threadId).catch(() => {});
  }, [threadId, read]);

  // The agent's own request to allow drafts is a card in the full chat; here it is shown from the stored events of the conversation.
  useEffect(() => {
    if (threadId === null) return;
    const stop = new AbortController();
    events.current = [];
    setPending(null);   // eslint-disable-line react-hooks/set-state-in-effect
    void api.streamThread(threadId, null, (event) => {
      const found = draftsRequestOf(event);
      if (found && live.current) setRequest(found);
      if (["turn.started", "tool.started", "tool.completed", "approval.requested", "approval.resolved", "turn.completed", "turn.failed", "turn.cancelled", "turn.interrupted"].includes(event.type)) {
        events.current = [...events.current.slice(-399), event];
        if (live.current) { setDraft(draftedTicketOf(events.current)); setPending(pendingApprovalOf(events.current)); }
      }
    }, stop.signal).catch(() => {});
    return () => stop.abort();
  }, [threadId]);

  // After a message: watch the agent's turn, refresh the list as it goes, then read the receipt of what it changed.
  const watch = useCallback(async (id: number) => {
    const mine = ++follow.current;
    setWorking(true);
    const started = Date.now();
    try {
      while (live.current && mine === follow.current && Date.now() - started < 10 * 60_000) {
        await new Promise((r) => window.setTimeout(r, 1500));
        let idle = false;
        try { idle = await read(id); } catch { /* try again on the next tick */ }
        onChanged();
        if (idle) break;
      }
      await readReceipt().catch(() => {});
      onChanged();
    } finally { if (live.current && mine === follow.current) setWorking(false); }
  }, [read, readReceipt, onChanged]);

  const send = async (message: string): Promise<boolean> => {
    const body = message.trim();
    if (!body || working) return false;
    setError(null); setUndoNote(null); setReceipt(null);
    sentAt.current = clock();
    setWorking(true);
    try {
      // A ticket's own conversation already knows the ticket: no [Ticket #…] line there.
      const chat = parseTicketChat(await api.ticketsChat(agentId, body, context?.id ?? null));
      if (!chat) { setError("The chat came back in a form this tab does not read."); setWorking(false); return false; }
      setText("");
      onThread(chat.thread_id);
      void watch(chat.thread_id);
      return true;
    } catch (err) {
      setWorking(false);
      setError(err instanceof ApiError || err instanceof Error ? err.message : "Could not send the message.");
      return false;
    }
  };

  // A chip sends its plain message (the agent's own tool does the work); "Leave it open" only hides the chips.
  const chooseAfterDraft = async (chip: string) => {
    if (!draft) return;
    setDismissed(afterDraftKey(draft));
    const message = afterDraftMessage(chip);
    if (message) await send(message);
  };

  // Allow or Deny the pending approval: the same route as the main chat's card. Not waiting any more (answered elsewhere, expired) is fine.
  const decide = async (decision: "allow" | "deny") => {
    if (!pending || threadId === null || answering) return;
    const mine = pending;
    setAnswering(true); setApprovalError(null);
    try {
      await api.answerThreadApproval(threadId, mine.approvalId, decision);
      if (live.current) { setAnswered((ids) => [...ids, mine.approvalId]); setPreviewOpen(false); }
    } catch (err) {
      if (err instanceof ApiError && err.code === "approval_not_waiting") { if (live.current) setAnswered((ids) => [...ids, mine.approvalId]); }
      else if (live.current) setApprovalError(err instanceof Error ? err.message : "Could not send your answer.");
    } finally { if (live.current) setAnswering(false); }
  };

  const lastCommand = useRef(command?.seq ?? 0);   // a command that was already there when this box appeared is not sent again
  const [seenSeq, setSeenSeq] = useState(0);
  useEffect(() => { onBusy?.(working); }, [working, onBusy]);
  // The ticket view's request for the Allow-drafts card is taken during render (it only changes this box's own state)...
  if (command && command.seq !== seenSeq && command.kind === "allow-drafts") { setSeenSeq(command.seq); setPanelFromChip(false); setChipPanel(true); }
  // ...and its request to send a message is sent once.
  useEffect(() => {
    if (!command || command.kind !== "send" || !command.message || command.seq === lastCommand.current) return;
    lastCommand.current = command.seq;
    void send(command.message);
  });

  const undo = async () => {
    if (!receipt) return;
    try {
      const result = await api.undoTicketReceipt(agentId, receipt.id);
      if (live.current) { setUndoNote(undoResultText(result)); setReceipt(null); }
    } catch (err) {
      if (live.current) setUndoNote(err instanceof Error ? err.message : "Could not undo that.");
    }
    onChanged();
  };

  const allLines = chatLines(turns, 2);
  // In one ticket's view the recent turns fold to the newest agent line, so the email keeps the height.
  const folded = context !== null && !showAll && allLines.length > 0;
  const lines = folded ? allLines.slice(-1) : allLines;
  const chips = working ? [] : afterDraftChips(draft, context ? { id: context.id, status: context.status } : null, dismissed);

  const mayDraft = draftsAllowed(level);
  const examples = examplePrompts(context !== null, mayDraft);
  const shownApproval = pending && !answered.includes(pending.approvalId) ? pending : null;
  const waitingApproval = shownApproval !== null;
  const preview = shownApproval ? approvalPreview(shownApproval, previewOpen) : null;
  const statusLine = boxStatusLine(working, shownApproval);
  const showRequest = request !== null && !mayDraft && !working;
  return (
    <section aria-label="Ask the agent about tickets" className="sticky bottom-0 z-10 -mx-4 space-y-1.5 border-t border-line bg-surface px-4 pb-2 pt-2 text-xs">
      {lines.length > 0 && (
        <div className={`${folded ? "max-h-16" : "max-h-32"} space-y-1 overflow-y-auto rounded-field bg-inset p-2`} aria-live="polite">
          {lines.map((line, i) => (
            <p key={i} className={`whitespace-pre-wrap break-words ${folded ? "line-clamp-2" : ""} ${line.who === "you" ? "text-muted" : line.failed ? "text-danger" : "text-ink"}`}>
              <span className="font-medium">{line.who === "you" ? "You: " : "Agent: "}</span>{line.running && !line.text ? (waitingApproval ? "waiting for your approval…" : "working…") : line.text}
            </p>
          ))}
          {context !== null && allLines.length > 1 && <button type="button" className="mr-2 cursor-pointer text-accent hover:underline" onClick={() => setShowAll((v) => !v)}>{showAll ? "Show less" : "Show recent messages"}</button>}
          {threadId !== null && <Link href={chatRouteHref(`thread=${threadId}`, null)} className="inline-block text-accent hover:underline">Open full chat</Link>}
        </div>
      )}
      {(receipt || undoNote) && (
        <p role="status" className="flex flex-wrap items-center gap-2 text-muted">
          <span>{undoNote ?? (receipt ? receiptText(receipt) : "")}</span>
          {receipt && receipt.undoable && !undoNote && <button type="button" className="cursor-pointer font-medium text-accent hover:underline" onClick={() => void undo()}>Undo</button>}
        </p>
      )}
      {error && <p role="alert" className="text-danger">{error}</p>}
      {shownApproval && (
        <div role="group" aria-label="Approval needed" className="space-y-1.5 rounded-field border border-warning/60 bg-warning/10 p-2">
          <p className="font-medium">{approvalTitle(shownApproval)}</p>
          {preview && (
            <>
              <p className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-field bg-inset p-1.5">{preview.text}</p>
              {preview.folded && <button type="button" className="cursor-pointer text-accent hover:underline" onClick={() => setPreviewOpen((v) => !v)}>{previewOpen ? "Show less" : "Show all"}</button>}
            </>
          )}
          <div className="flex gap-1.5">
            <button type="button" disabled={answering} className="cursor-pointer rounded-field bg-ink px-2.5 py-1 font-medium text-surface disabled:opacity-60" onClick={() => void decide("allow")}>Allow</button>
            <button type="button" disabled={answering} className="cursor-pointer rounded-field border border-line px-2.5 py-1 font-medium hover:bg-hover disabled:opacity-60" onClick={() => void decide("deny")}>Deny</button>
          </div>
          {approvalError && <p role="alert" className="text-danger">{approvalError}</p>}
        </div>
      )}
      {chips.length > 0 && (
        <div className="flex flex-wrap gap-1" aria-label="What to do with this ticket">
          {chips.map((chip) => (
            <button key={chip} type="button" className={`cursor-pointer rounded-full border px-2 py-0.5 hover:bg-hover ${chip === AFTER_DRAFT_LEAVE ? "border-line text-muted hover:text-ink" : "border-ink/40 text-ink"}`} onClick={() => void chooseAfterDraft(chip)}>{chip}</button>
          ))}
        </div>
      )}
      {showRequest && (
        <GmailDraftsCard key={request.requestId} requestId={request.requestId} agentId={request.agentId || agentId} agentName={request.agentName || agentName}
          reason={request.reason} onDone={(allowed) => { if (allowed) { setAllowedNow(true); onDraftsAllowed?.(); } }} onContinue={send} />
      )}
      {chipPanel && !mayDraft && !showRequest && (
        <GmailDraftsCard requestId={`chip-${agentId}`} agentId={agentId} agentName={agentName} canContinue={false}
          onDone={(allowed) => { setChipPanel(false); if (allowed) { setAllowedNow(true); onDraftsAllowed?.(); if (panelFromChip) setText("Draft a reply"); } }} />
      )}
      {lines.length === 0 && text === "" && (
        <div className="flex flex-wrap gap-1" aria-label="Example requests">
          {examples.map((example) => (
            <button key={example} type="button" className="cursor-pointer rounded-full border border-line px-2 py-0.5 text-muted hover:bg-hover hover:text-ink" onClick={() => { if (example === ALLOW_DRAFTS_CHIP) { setPanelFromChip(true); setChipPanel(true); } else setText(chipMessage(example)); }}>{example}</button>
          ))}
        </div>
      )}
      <form className="flex items-end gap-1.5" onSubmit={(e) => { e.preventDefault(); void send(text); }}>
        <textarea
          aria-label={context ? `Ask the agent about ticket ${context.id}` : "Ask the agent about your tickets"}
          rows={1} maxLength={3800} value={text} onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(text); } }}
          placeholder={context ? "Ask about this ticket…" : "Ask about your tickets…"}
          className="min-h-[2rem] max-h-24 min-w-0 flex-1 resize-none rounded-field border border-line bg-transparent px-2 py-1.5 text-sm"
        />
        <button type="submit" aria-label="Send" disabled={working || text.trim() === ""} className="grid size-8 shrink-0 cursor-pointer place-items-center rounded-full bg-ink text-surface disabled:cursor-not-allowed disabled:opacity-40">
          <ArrowUp size={16} aria-hidden="true" />
        </button>
      </form>
      {statusLine && <p className="text-muted" aria-live="polite">{statusLine}</p>}
      {context !== null && <p className="text-[11px] text-muted">{ownConversationLine(true, threadId !== null)}</p>}
      {context === null && openConversations !== null && openConversations > 0 && <p className="text-[11px] text-muted">{openConversationsText(openConversations)}</p>}
    </section>
  );
}

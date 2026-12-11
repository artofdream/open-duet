"use client";

import { useState } from "react";
import { Check, ChevronDown, Send, ShieldCheck, ThumbsDown, ThumbsUp, TriangleAlert, X } from "lucide-react";
import { ApiError } from "@/lib/api";
import type { InboxRow } from "@/lib/inbox";
import { approveInboxRow, dismissInboxQuestion, doneInboxRow, replyInboxRow } from "@/lib/inbox-store";
import { cn } from "@/lib/cn";
import { Button } from "@/components/ui/Button";

export function InboxAnswer({
  row,
  onSettled,
}: {
  row: InboxRow;
  onSettled: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showDetails, setShowDetails] = useState(false);
  const [replyText, setReplyText] = useState("");
  const [rememberNote, setRememberNote] = useState<string | null>(null);

  if (row.tab === "done") {
    return (
      <div className="rounded-xl border border-line bg-inset/60 px-3 py-2 text-xs text-muted">
        <span className="font-medium text-ink">{row.outcome || "Settled"}</span>
        {rememberNote && <p className="mt-1 text-muted">{rememberNote}</p>}
      </div>
    );
  }

  // 1. Approval Resolution Card
  if (row.reason === "approval" && row.approval) {
    const app = row.approval;
    const handleApprove = async (decision: "allow" | "deny", remember = false) => {
      setBusy(true);
      setError(null);
      try {
        const res = await approveInboxRow(row.id, decision, remember);
        if (res?.remember_error) setRememberNote(res.remember_error);
        onSettled();
      } catch (err) {
        setError(err instanceof ApiError ? err.message : "Could not record approval decision.");
      } finally {
        setBusy(false);
      }
    };

    return (
      <div className="space-y-3 rounded-xl border border-line bg-raised p-3.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-medium text-ink">
            <ShieldCheck size={15} className="shrink-0 text-warning" aria-hidden="true" />
            <span className="font-mono">{app.tool}</span>
          </div>
          {Object.keys(app.input || {}).length > 0 && (
            <button
              type="button"
              onClick={() => setShowDetails((v) => !v)}
              className="inline-flex cursor-pointer items-center gap-1 text-xs text-muted hover:text-ink"
            >
              <span>Parameters</span>
              <ChevronDown
                size={13}
                className={cn("transition-transform", showDetails && "rotate-180")}
                aria-hidden="true"
              />
            </button>
          )}
        </div>

        {app.command && (
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-code p-2.5 font-mono text-xs text-ink">
            {app.command}
          </pre>
        )}

        {app.held_reason && (
          <p className="flex items-start gap-1.5 text-xs text-warning">
            <TriangleAlert size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span>Safety hold: {app.held_reason}</span>
          </p>
        )}

        {showDetails && (
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-code p-2.5 font-mono text-[11px] text-muted">
            {JSON.stringify(app.input, null, 2)}
          </pre>
        )}

        {error && <p role="alert" className="text-xs text-danger">{error}</p>}

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <Button onClick={() => void handleApprove("deny")} disabled={busy}>
            <ThumbsDown size={13} className="mr-1.5 inline" aria-hidden="true" />
            Deny
          </Button>
          {app.can_always_allow && (
            <Button onClick={() => void handleApprove("allow", true)} disabled={busy}>
              Always allow
            </Button>
          )}
          <Button variant="primary" onClick={() => void handleApprove("allow", false)} disabled={busy}>
            <ThumbsUp size={13} className="mr-1.5 inline" aria-hidden="true" />
            Allow once
          </Button>
        </div>
      </div>
    );
  }

  // 2. Question / Task Clarification Card
  if (row.kind === "ask" && row.question) {
    const q = row.question;
    const submitAnswer = async (text: string) => {
      const clean = text.trim();
      if (!clean || busy) return;
      setBusy(true);
      setError(null);
      try {
        await replyInboxRow(row.id, clean);
        setReplyText("");
        onSettled();
      } catch (err) {
        setError(err instanceof ApiError ? err.message : "Could not send answer.");
      } finally {
        setBusy(false);
      }
    };
    const handleDismiss = async () => {
      if (busy) return;
      setBusy(true);
      setError(null);
      try {
        await dismissInboxQuestion(row.id);
        onSettled();
      } catch (err) {
        setError(err instanceof ApiError ? err.message : "Could not dismiss question.");
      } finally {
        setBusy(false);
      }
    };

    return (
      <div className="space-y-3 rounded-xl border border-line bg-raised p-3.5">
        <p className="whitespace-pre-wrap break-words text-sm text-ink">{q.prompt}</p>
        {q.options.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {q.options.map((opt, idx) => (
              <button
                key={opt}
                type="button"
                disabled={busy}
                onClick={() => void submitAnswer(opt)}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-line bg-surface px-3 py-1.5 text-xs font-medium text-ink hover:bg-hover disabled:opacity-50"
              >
                <span className="text-[10px] tabular-nums text-faint">{idx + 1}</span>
                <span>{opt}</span>
              </button>
            ))}
          </div>
        )}
        {q.allow_custom && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submitAnswer(replyText);
            }}
            className="space-y-2"
          >
            <textarea
              rows={2}
              value={replyText}
              onChange={(e) => setReplyText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void submitAnswer(replyText);
                }
              }}
              placeholder="Write your answer…"
              disabled={busy}
              className="w-full rounded-field border border-line bg-surface px-3 py-2 text-sm text-ink focus:border-accent focus:outline-none"
            />
            {error && <p role="alert" className="text-xs text-danger">{error}</p>}
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleDismiss()}
                className="inline-flex cursor-pointer items-center gap-1 text-xs text-muted hover:text-ink"
              >
                <X size={13} aria-hidden="true" />
                <span>Dismiss question</span>
              </button>
              <Button variant="primary" type="submit" disabled={busy || !replyText.trim()}>
                <Send size={13} className="mr-1.5 inline" aria-hidden="true" />
                Send answer
              </Button>
            </div>
          </form>
        )}
      </div>
    );
  }

  // 3. Informational notice / message / result
  const handleDone = async () => {
    setBusy(true);
    setError(null);
    try {
      await doneInboxRow(row.id);
      onSettled();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not mark done.");
    } finally {
      setBusy(false);
    }
  };

  const handleReply = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!replyText.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await replyInboxRow(row.id, replyText.trim());
      setReplyText("");
      onSettled();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not send reply.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3 rounded-xl border border-line bg-raised p-3.5">
      {row.replies && row.origin.thread_id != null && (
        <form onSubmit={(e) => void handleReply(e)} className="space-y-2">
          <textarea
            rows={2}
            value={replyText}
            onChange={(e) => setReplyText(e.target.value)}
            placeholder="Reply directly to this conversation…"
            disabled={busy}
            className="w-full rounded-field border border-line bg-surface px-3 py-2 text-sm text-ink focus:border-accent focus:outline-none"
          />
          <div className="flex items-center justify-end gap-2">
            <Button onClick={() => void handleDone()} disabled={busy}>
              <Check size={13} className="mr-1.5 inline" aria-hidden="true" />
              Mark done
            </Button>
            <Button variant="primary" type="submit" disabled={busy || !replyText.trim()}>
              Reply
            </Button>
          </div>
        </form>
      )}
      {(!row.replies || row.origin.thread_id == null) && (
        <div className="flex items-center justify-end">
          <Button onClick={() => void handleDone()} disabled={busy}>
            <Check size={13} className="mr-1.5 inline" aria-hidden="true" />
            Mark done
          </Button>
        </div>
      )}
      {error && <p role="alert" className="text-xs text-danger">{error}</p>}
    </div>
  );
}

"use client";

import { useEffect, useState, type FormEvent } from "react";
import { Square, Video, X } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Tooltip } from "@/components/ui/Tooltip";
import { api, type Meeting } from "@/lib/api";

const ACTIVE = new Set<Meeting["state"]>(["queued", "joining", "authenticating", "waiting", "live"]);
const STATE_LABEL: Record<Meeting["state"], string> = {
  scheduled: "Scheduled",
  queued: "Starting meeting assistant…",
  joining: "Joining Google Meet…",
  authenticating: "Google sign-in needed in this agent's Browser workspace",
  waiting: "Waiting for the host to admit the assistant",
  live: "Transcribing the meeting",
  ended: "Meeting ended",
  failed: "Meeting assistant stopped",
  cancelled: "Meeting cancelled",
};

function localDateTime(iso: string) {
  const date = new Date(iso);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

export function MeetingCard({ threadId, enabled, open, onClose }: {
  threadId: number | null;
  enabled: boolean;
  open: boolean;
  onClose: () => void;
}) {
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState("");
  const [joinAt, setJoinAt] = useState("");
  const [inviteTime, setInviteTime] = useState<string>();
  const [replies, setReplies] = useState(false);
  const [replyName, setReplyName] = useState("Open Dots");
  const [meetings, setMeetings] = useState<Meeting[]>([]);
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState<string | null>(null);
  const [unreachable, setUnreachable] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const polling = meetings.some((m) => ACTIVE.has(m.state) || m.state === "scheduled" ||
    m.recap_status === "pending" || m.recap_status === "running");

  useEffect(() => {
    if (threadId === null || !enabled) return;
    let current = true;
    let checking = false;
    async function refresh(id: number) {
      if (checking) return;
      checking = true;
      try {
        const result = await api.listMeetings(id);
        if (current) {
          setMeetings(result.meetings);
          setUnreachable(false);
        }
      } catch {
        if (current) setUnreachable(true);
      } finally {
        checking = false;
      }
    }
    void refresh(threadId);
    const timer = polling || (open && unreachable) ? window.setInterval(() => void refresh(threadId), 2500) : null;
    return () => {
      current = false;
      if (timer !== null) window.clearInterval(timer);
    };
  }, [threadId, enabled, polling, open, unreachable]);

  async function importInvite(file: File | undefined) {
    if (threadId === null || !file) return;
    setError(null);
    if (file.size > 128000) {
      setError("Choose a calendar invite smaller than 128 KB.");
      return;
    }
    setBusy(true);
    try {
      const invite = await api.previewMeetingInvite(threadId, await file.text(), Intl.DateTimeFormat().resolvedOptions().timeZone);
      setUrl(invite.url);
      setTitle(invite.title);
      setJoinAt(localDateTime(invite.join_at));
      setInviteTime(invite.join_at);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not read the calendar invite.");
    } finally {
      setBusy(false);
    }
  }

  async function join(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (threadId === null || busy || !url.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const meeting = await api.createMeeting(threadId, {
        url: url.trim(), title: title.trim() || undefined,
        join_at: inviteTime ?? (joinAt ? new Date(joinAt).toISOString() : undefined),
        reply_name: replies ? replyName.trim() : undefined,
      });
      setMeetings((current) => [meeting, ...current.filter((item) => item.id !== meeting.id)]);
      setUrl("");
      setTitle("");
      setJoinAt("");
      setInviteTime(undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start meeting notes.");
    } finally {
      setBusy(false);
    }
  }

  async function cancel(meetingId: string) {
    if (threadId === null) return;
    setStopping(meetingId);
    setError(null);
    try {
      const meeting = await api.cancelMeeting(threadId, meetingId);
      setMeetings((current) => current.map((item) =>
        item.id === meeting.id && (ACTIVE.has(item.state) || item.state === "scheduled") ? meeting : item));
    } catch (err) {
      if (err instanceof Error && err.name === "TimeoutError") {
        setUnreachable(true);
        setError("Stop was not confirmed. Retry Stop or close the assistant’s Meet tab.");
      } else {
        setError(err instanceof Error ? err.message : "Could not stop the meeting assistant.");
      }
    } finally {
      setStopping(null);
    }
  }

  if (!enabled || threadId === null || !open) return null;
  const inputClass = "min-w-0 rounded-field border border-line bg-canvas px-3 py-2 text-sm text-ink focus-visible:ring-2 focus-visible:ring-accent";
  return (
    <section aria-label="Google Meet notes" className="mx-auto mb-2 w-full max-w-3xl px-3">
      <div className="rounded-field border border-line bg-raised px-3 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-medium text-ink">
            <Video size={16} aria-hidden="true" className="mr-2 inline-block" /> Google Meet notes
          </h2>
          <Tooltip content="Close Google Meet notes">
            <button type="button" onClick={onClose} aria-label="Close Google Meet notes"
              className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted hover:bg-hover hover:text-ink">
              <X size={16} aria-hidden="true" />
            </button>
          </Tooltip>
        </div>
        <p className="mt-1 text-xs text-muted">
          The assistant joins muted and posts a notice before transcribing. Speak from your own Meet window or unmute in the assistant’s tab. Keep the app running for scheduled calls.
        </p>
        <form className="mt-2 space-y-2" onSubmit={join}>
          <div className="flex gap-2">
            <input aria-label="Google Meet link" type="url" required value={url}
              onChange={(event) => { setUrl(event.target.value); setTitle(""); }}
              placeholder="https://meet.google.com/abc-defg-hij" className={inputClass + " flex-1"} />
            <Button type="submit" loading={busy} disabled={!url.trim() || (replies && replyName.trim().length < 2)}
              icon={<Video size={15} />}>
              {joinAt ? "Schedule" : "Join"}
            </Button>
          </div>
          {title && <p className="text-xs text-ink">{title}</p>}
          <div className="flex flex-wrap items-end gap-3 text-xs text-muted">
            <label className="flex flex-col gap-1">Join at (optional)
              <input type="datetime-local" value={joinAt} onChange={(event) => { setJoinAt(event.target.value); setInviteTime(undefined); }} className={inputClass} />
            </label>
            <label className="max-w-full">Import calendar invite
              <input type="file" accept=".ics,text/calendar" className="block max-w-full" disabled={busy}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  void importInvite(file);
                }} />
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={replies} onChange={(event) => setReplies(event.target.checked)} />
              Reply in meeting chat when addressed
            </label>
            {replies && <input aria-label="Name to address in the meeting" maxLength={80}
              value={replyName} onChange={(event) => setReplyName(event.target.value)} className={inputClass} />}
          </div>
        </form>
        {error && <p role="alert" className="mt-2 text-xs text-danger">{error}</p>}
        {unreachable && <p role="status" className="mt-2 text-xs text-muted">Meeting status unavailable. Reconnecting…</p>}
        {meetings.length > 0 && (
          <div className="mt-3 max-h-64 space-y-2 overflow-y-auto">
            {meetings.map((meeting) => (
              <article key={meeting.id} className="rounded-field border border-line bg-canvas px-3 py-2">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-ink">{meeting.title}</p>
                    <p className="text-xs text-muted">{unreachable && ACTIVE.has(meeting.state) ? "Status unknown"
                      : stopping === meeting.id || meeting.stopping ? "Stopping assistant…" : STATE_LABEL[meeting.state]}
                      {meeting.state === "scheduled" && meeting.join_at && " · " + new Date(meeting.join_at).toLocaleString()}
                    </p>
                  </div>
                  {(ACTIVE.has(meeting.state) || meeting.state === "scheduled") && (
                    <Button size="sm" variant="danger" loading={stopping === meeting.id} disabled={meeting.stopping && !unreachable}
                      onClick={() => void cancel(meeting.id)} icon={<Square size={13} />}>
                      {meeting.state === "scheduled" ? "Cancel" : "Stop"}
                    </Button>
                  )}
                </div>
                {meeting.failure && <p className="mt-1 text-xs text-danger">{meeting.failure}</p>}
                {meeting.transcript_path && <p className="mt-1 break-all text-xs text-muted">Transcript · {meeting.transcript_path}</p>}
                {(meeting.recap_status === "pending" || meeting.recap_status === "running") &&
                  <p className="mt-1 text-xs text-muted">Writing meeting notes…</p>}
                {meeting.recap_status === "failed" && <p className="mt-1 text-xs text-danger">The agent could not write a recap.</p>}
                {meeting.recap && (
                  <div className="mt-2 border-t border-line pt-2">
                    <p className="whitespace-pre-wrap text-sm text-ink">{meeting.recap.summary}</p>
                    {meeting.recap.actions.length > 0 && (
                      <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-ink">
                        {meeting.recap.actions.map((action, index) => (
                          <li key={index}>{action.text}{action.owner ? " · " + action.owner : ""}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </article>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

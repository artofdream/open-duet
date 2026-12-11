"use client";

import { Hand, Loader2, Maximize2, Minimize2, Monitor, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api, type Computer } from "@/lib/api";

export function DesktopPicture({
  computer,
  agentName,
  opening = false,
  onTakeControl,
  extraActions,
}: {
  computer: Computer;
  agentName?: string;
  opening?: boolean;
  onTakeControl?: (expand?: boolean) => void;
  extraActions?: ReactNode;
}) {
  const [picture, setPicture] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [retryTick, setRetryTick] = useState(0);
  const running = (computer.live_state ?? computer.state) === "running";
  const label = agentName ? `Screen of ${agentName}` : "Desktop screen";

  useEffect(() => {
    let active = true;
    let url: string | null = null;
    let timer: ReturnType<typeof setTimeout>;
    const capture = async () => {
      if (document.visibilityState === "visible" && running) {
        try {
          const next = await api.computerScreenshot(computer.id);
          if (!active) {
            URL.revokeObjectURL(next);
            return;
          }
          if (url) URL.revokeObjectURL(url);
          url = next;
          setPicture(next);
          setError(null);
        } catch (err) {
          if (active) setError(err instanceof Error ? err.message : "The screen could not be shown.");
        }
      }
      if (active) timer = setTimeout(capture, computer.busy ? 4000 : 30000);
    };
    void capture();
    const visible = () => {
      if (document.visibilityState === "visible") {
        clearTimeout(timer);
        void capture();
      }
    };
    document.addEventListener("visibilitychange", visible);
    return () => {
      active = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", visible);
      if (url) URL.revokeObjectURL(url);
    };
  }, [computer.id, computer.busy, running, retryTick]);

  const closeExpanded = useCallback(() => setExpanded(false), []);

  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeExpanded();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [expanded, closeExpanded]);

  const handlePreviewClick = () => {
    if (onTakeControl) {
      onTakeControl(true);
    } else if (running && picture) {
      setExpanded(true);
    }
  };

  return (
    <section className="space-y-2.5">
      <div
        role="region"
        aria-label={running ? `${label} preview` : `${label} stopped`}
        className="relative aspect-[16/10] w-full overflow-hidden rounded-xl border border-line bg-inset"
      >
        {picture && running ? (
          <button
            type="button"
            onClick={handlePreviewClick}
            disabled={opening}
            aria-label={onTakeControl ? `Open live desktop for ${agentName ?? "agent"}` : "Watch full screen"}
            className="group relative flex h-full w-full cursor-pointer items-center justify-center bg-black disabled:cursor-wait"
          >
            {/* Blob URLs require a normal image rather than Next image optimization. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={picture}
              alt={label}
              className="h-full w-full object-contain transition group-hover:brightness-75"
            />
            <span className="absolute right-2.5 top-2.5 flex items-center gap-1 rounded-md bg-black/75 px-2 py-1 text-[11px] font-medium text-white shadow-sm">
              {opening ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : <Maximize2 size={12} aria-hidden="true" />}
              {opening ? "Connecting…" : "Open"}
            </span>
          </button>
        ) : (
          <div className="flex h-full w-full flex-col items-center justify-center gap-2 px-6 text-center text-xs text-muted">
            {running && !error ? (
              <>
                <Loader2 size={18} className="animate-spin text-muted" aria-hidden="true" />
                <span>Connecting to desktop…</span>
              </>
            ) : (
              <>
                <Monitor size={20} className="text-faint" aria-hidden="true" />
                <span>{running ? "Preview paused" : "Start the computer to view its screen"}</span>
              </>
            )}
          </div>
        )}

        {error && (
          <div
            role="status"
            className={`absolute inset-x-0 flex items-center justify-between gap-2 border-t border-line bg-surface/95 px-3 py-2 text-xs text-warning ${
              picture && running ? "bottom-0" : "bottom-0"
            }`}
          >
            <span className="min-w-0 truncate">{error}</span>
            {running && (
              <button
                type="button"
                onClick={() => setRetryTick((n) => n + 1)}
                className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border border-line bg-raised px-2 py-1 text-[11px] font-medium text-ink hover:bg-hover"
              >
                <RefreshCw size={11} aria-hidden="true" />
                Retry
              </button>
            )}
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {onTakeControl && (
          <button
            type="button"
            disabled={!running || opening}
            onClick={() => onTakeControl(false)}
            className="inline-flex flex-1 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-lg bg-accent px-3 py-2 text-xs font-medium text-accent-fg hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {opening ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <Hand size={13} aria-hidden="true" />}
            {opening ? "Taking control…" : "Take control"}
          </button>
        )}
        <button
          type="button"
          disabled={!running}
          onClick={() => setExpanded(true)}
          className="inline-flex flex-1 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-line bg-raised px-3 py-2 text-xs font-medium text-ink hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50"
          title="Watch the desktop full screen"
        >
          <Maximize2 size={13} aria-hidden="true" />
          Full screen
        </button>
        {extraActions}
      </div>

      {expanded && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={label}
          className="fixed inset-0 z-[65] flex flex-col bg-app"
        >
          <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-surface px-4 py-2.5">
            <span className="min-w-0 truncate text-sm font-medium text-ink">{label}</span>
            <span className="rounded-full bg-black/75 px-2.5 py-1 text-[11px] font-medium text-white">
              Watching · View only
            </span>
            <div className="ml-auto flex items-center gap-2">
              <button
                type="button"
                onClick={closeExpanded}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-line bg-raised px-3 py-1.5 text-xs font-medium text-ink hover:bg-hover"
              >
                <Minimize2 size={13} aria-hidden="true" />
                Exit full screen
              </button>
              {onTakeControl && (
                <button
                  type="button"
                  disabled={!running || opening}
                  onClick={() => {
                    closeExpanded();
                    onTakeControl(true);
                  }}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-accent-fg hover:brightness-110 disabled:opacity-50"
                >
                  <Hand size={13} aria-hidden="true" />
                  Take control
                </button>
              )}
            </div>
          </header>
          <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-black">
            {picture && running ? (
              /* eslint-disable-next-line @next/next/no-img-element */
              <img src={picture} alt={label} className="h-full w-full object-contain" />
            ) : (
              <div className="flex items-center gap-2 text-xs text-muted">
                <Loader2 size={16} className="animate-spin" aria-hidden="true" />
                <span>Waiting for frame…</span>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

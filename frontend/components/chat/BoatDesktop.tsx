"use client";

import { Hand, Maximize2, Minimize2, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api, type Computer } from "@/lib/api";
import { DesktopPicture } from "./DesktopPicture";

export function BoatDesktop({
  computer,
  agentName,
  extraActions,
}: {
  computer: Computer;
  agentName?: string;
  extraActions?: ReactNode;
}) {
  const [lease, setLease] = useState<string | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const leaseRef = useRef<string | null>(null);

  const release = useCallback(() => {
    const current = leaseRef.current;
    leaseRef.current = null;
    setLease(null);
    setUrl(null);
    setExpanded(false);
    if (current) void api.releaseComputerControl(computer.id, current).catch(() => {});
  }, [computer.id]);

  useEffect(() => {
    window.addEventListener("pagehide", release);
    return () => {
      window.removeEventListener("pagehide", release);
      release();
    };
  }, [release]);

  useEffect(() => {
    if (!lease) return;
    const timer = setInterval(() => {
      void api.computerControlHeartbeat(computer.id, lease).catch(() => {
        setError("Control was handed back or this view lost its lease.");
        release();
      });
    }, 10_000);
    return () => clearInterval(timer);
  }, [computer.id, lease, release]);

  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setExpanded(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [expanded]);

  const take = async (openFullscreen = false) => {
    setBusy(true);
    setError(null);
    try {
      const result = await api.takeComputerControl(computer.id, leaseRef.current ?? undefined);
      const token = result.lease_id ?? leaseRef.current;
      if (!result.owned || !token) {
        setError("Another view has control. Ask it to hand control back.");
        return;
      }
      leaseRef.current = token;
      setLease(token);
      const desktop = await api.boatDesktopUrl(computer.id, token);
      setUrl(desktop.url);
      if (openFullscreen) setExpanded(true);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not open the cloud desktop.";
      setError(message);
      release();
    } finally {
      setBusy(false);
    }
  };

  if (!lease) {
    return (
      <div className="space-y-2">
        <DesktopPicture
          computer={computer}
          agentName={agentName}
          opening={busy}
          onTakeControl={(openFs) => void take(Boolean(openFs))}
          extraActions={extraActions}
        />
        {error && <p role="status" className="text-xs text-warning">{error}</p>}
      </div>
    );
  }

  const label = agentName ? `Screen of ${agentName}` : "Cloud computer desktop";

  return (
    <section
      className={expanded ? "fixed inset-0 z-[65] flex flex-col bg-app" : "space-y-2.5"}
    >
      {expanded && (
        <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-surface px-4 py-2.5">
          <span className="min-w-0 truncate text-sm font-medium text-ink">{label}</span>
          <span className="flex items-center gap-1.5 rounded-full bg-black/75 px-2.5 py-1 text-[11px] font-medium text-white">
            <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
            You have control
          </span>
          <div className="ml-auto flex items-center gap-2">
            {!url && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void take(true)}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-line bg-raised px-3 py-1.5 text-xs font-medium text-ink hover:bg-hover disabled:opacity-50"
              >
                <RefreshCw size={13} aria-hidden="true" />
                Retry connection
              </button>
            )}
            <button
              type="button"
              onClick={() => setExpanded(false)}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-line bg-raised px-3 py-1.5 text-xs font-medium text-ink hover:bg-hover"
            >
              <Minimize2 size={13} aria-hidden="true" />
              Exit full screen
            </button>
            <button
              type="button"
              onClick={release}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-accent-fg hover:brightness-110"
            >
              <Hand size={13} aria-hidden="true" />
              Hand back
            </button>
          </div>
        </header>
      )}

      <div
        className={
          expanded
            ? "relative min-h-0 flex-1 bg-black"
            : "relative aspect-[16/10] w-full overflow-hidden rounded-xl border border-line bg-black"
        }
      >
        {url ? (
          <iframe
            src={url}
            title={label}
            referrerPolicy="no-referrer"
            allow="clipboard-read; clipboard-write; fullscreen"
            allowFullScreen
            className="h-full w-full border-0 bg-black"
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center text-xs text-muted">
            Connecting to cloud desktop…
          </div>
        )}
      </div>

      {!expanded && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-success/30 bg-success/10 px-2.5 py-1.5 text-xs font-medium text-success">
              <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
              You have control
            </span>
            <button
              type="button"
              onClick={release}
              className="inline-flex flex-1 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-lg bg-accent px-3 py-2 text-xs font-medium text-accent-fg hover:brightness-110"
            >
              <Hand size={13} aria-hidden="true" />
              Hand back
            </button>
            <button
              type="button"
              onClick={() => setExpanded(true)}
              className="inline-flex cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-line bg-raised px-3 py-2 text-xs font-medium text-ink hover:bg-hover"
            >
              <Maximize2 size={13} aria-hidden="true" />
              Full screen
            </button>
            {!url && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void take(false)}
                className="inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-line bg-raised px-3 py-2 text-xs font-medium text-ink hover:bg-hover disabled:opacity-50"
              >
                <RefreshCw size={13} aria-hidden="true" />
                Retry
              </button>
            )}
            {extraActions}
          </div>
          {url && (
            <p className="text-[11px] leading-relaxed text-muted">
              This provider-issued desktop link is secret. Suparagent clears it from this view when you hand control back.
            </p>
          )}
        </>
      )}

      {error && <p role="status" className="text-xs text-warning">{error}</p>}
    </section>
  );
}

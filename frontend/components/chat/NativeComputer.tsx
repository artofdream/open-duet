"use client";

import { Hand, Laptop } from "lucide-react";
import { useEffect, useState } from "react";

export type NativeStatus = {
  platform?: string;
  supported: boolean;
  enabled: boolean;
  held: boolean;
  busy: boolean;
  ready: boolean;
  reason: string | null;
};
export type NativeRequest = { method: "status" | "enable" | "disable" | "take" | "release"; agent: number };

function hostDesktopTitle(platform?: string): string {
  if (platform === "win32") return "This Windows PC — native desktop";
  if (platform === "linux") return "This Linux desktop — native desktop";
  if (platform === "darwin") return "This Mac — native desktop";
  return "This computer — native desktop";
}

export function NativeComputer({ agent, supported, onAccessChanged }: { agent: number; supported: boolean; onAccessChanged?: () => void }) {
  const [status, setStatus] = useState<NativeStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined" || !window.suparagent?.nativeControl) return;
    let alive = true;
    const read = () =>
      void window.suparagent
        ?.nativeControl({ method: "status", agent })
        .then((value) => {
          if (alive) {
            setStatus(value as NativeStatus);
            setError(null);
          }
        })
        .catch((e) => {
          if (alive) {
            setError(e instanceof Error ? e.message : "Native desktop unavailable.");
          }
        });
    read();
    const timer = setInterval(read, 3000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [agent]);

  if (typeof window !== "undefined" && window.suparagent && !window.suparagent.nativeControl) {
    return (
      <section className="rounded-xl border border-line bg-surface p-3.5 text-sm" aria-label="Native desktop">
        <div className="flex items-center gap-2">
          <span className="flex size-7 items-center justify-center rounded-lg border border-line bg-raised text-ink">
            <Laptop size={14} aria-hidden="true" />
          </span>
          <div>
            <h3 className="text-xs font-medium text-ink">This computer — native desktop</h3>
            <p className="text-[11px] text-warning">Restart the Suparagent desktop app to enable native desktop control.</p>
          </div>
        </div>
      </section>
    );
  }

  if (status && !status.supported) return <p className="text-xs text-muted">Native desktop control is unavailable on this installation.</p>;
  if (!status) return error ? <p role="alert" className="text-xs text-danger">Could not read native desktop permissions.</p> : null;

  async function act(method: NativeRequest["method"]) {
    setBusy(true);
    setError(null);
    try {
      await window.suparagent?.nativeControl({ method, agent });
      if (method === "enable" || method === "disable") onAccessChanged?.();
      const value = await window.suparagent?.nativeControl({ method: "status", agent });
      if (value) setStatus(value as NativeStatus);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Native desktop unavailable.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="rounded-xl border border-line bg-surface p-3.5 text-sm" aria-label="Native desktop">
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="flex size-7 items-center justify-center rounded-lg border border-line bg-raised text-ink">
            <Laptop size={14} aria-hidden="true" />
          </span>
          <div>
            <h3 className="text-xs font-medium text-ink">{hostDesktopTitle(status.platform)}</h3>
            <p className="text-[11px] text-muted">
              {status.enabled
                ? status.held
                  ? "You have control · Agent input paused"
                  : status.busy
                    ? "Active native desktop turn"
                    : "Enabled for new turns"
                : "Disabled for this agent"}
            </p>
          </div>
        </div>
        <span
          className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${
            status.enabled
              ? status.held
                ? "border-warning/30 bg-warning/10 text-warning"
                : "border-success/30 bg-success/10 text-success"
              : "border-line bg-raised text-muted"
          }`}
        >
          {status.enabled ? (status.held ? "In control" : "Enabled") : "Off"}
        </span>
      </div>

      <p className="mt-2 text-xs leading-relaxed text-muted">
        Optional access to launch apps and control windows on this computer, including outside the workspace. App launches and screen input need approval. When enabled, this agent uses the native desktop for new turns.
      </p>
      {status.reason && <p className="mt-1.5 text-xs text-muted">{status.reason}</p>}
      {!supported && <p className="mt-1.5 text-xs text-warning">Choose Antigravity (Gemini), Claude, or Codex to use native desktop tools.</p>}
      {error && (
        <p role="alert" className="mt-1.5 text-xs text-danger">
          {error}
        </p>
      )}

      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          className="cursor-pointer rounded-lg border border-line bg-raised px-3 py-1.5 text-xs font-medium text-ink hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50"
          disabled={busy || (!supported && !status.enabled)}
          onClick={() => void act(status.enabled ? "disable" : "enable")}
        >
          {status.enabled ? "Disable native desktop" : "Enable for this agent…"}
        </button>
        {status.enabled && (
          <button
            type="button"
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-accent-fg hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
            disabled={busy}
            onClick={() => void act(status.held ? "release" : "take")}
          >
            <Hand size={12} aria-hidden="true" />
            {status.held ? "Hand control back" : "Take control"}
          </button>
        )}
      </div>
    </section>
  );
}

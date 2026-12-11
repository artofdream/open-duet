"use client";

import { useEffect, useState } from "react";
import { Power } from "lucide-react";
import { Banner } from "@/components/ui/Banner";

export type AlwaysOnState = {
  enabled: boolean;
  platform: string;
  loginAvailable: boolean;
  openAtLogin: boolean;
  awake: "off" | "battery" | "holding" | "ready";
};

type AlwaysOnBridge = (payload: { method: "status" | "set"; enabled?: boolean }) => Promise<AlwaysOnState>;

export function AlwaysOnSection() {
  const bridge =
    typeof window === "undefined"
      ? undefined
      : (window.suparagent as { alwaysOn?: AlwaysOnBridge } | undefined)?.alwaysOn;

  const [state, setState] = useState<AlwaysOnState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!bridge) return;
    let active = true;
    const load = () =>
      void bridge({ method: "status" })
        .then((next) => {
          if (active) setState(next);
        })
        .catch(() => {});
    load();
    const timer = setInterval(load, 15_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [bridge]);

  if (!bridge || !state) return null;

  const toggle = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const next = await bridge({ method: "set", enabled: !state.enabled });
      setState(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update always-on home setting.");
    } finally {
      setBusy(false);
    }
  };

  const awakeLabel =
    state.awake === "holding"
      ? "Keeping system awake on AC power"
      : state.awake === "battery"
        ? "Paused awake lock while on battery power"
        : state.enabled
          ? "Ready"
          : "Off";

  return (
    <section className="space-y-3 rounded-card border border-line bg-raised p-5 shadow-card">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <h3 className="flex items-center gap-2 text-title font-semibold">
            <Power size={15} aria-hidden="true" />
            <span>Always-on home computer</span>
          </h3>
          <p className="mt-1 text-xs text-muted">
            Keep this computer awake on AC power and launch Suparagent at login so scheduled routines and remote access run 24/7.
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={state.enabled}
          aria-label="Always-on home computer"
          disabled={busy}
          onClick={() => void toggle()}
          className={`relative mt-1 inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full transition-colors duration-(--dur-fast) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-50 ${
            state.enabled ? "bg-accent" : "bg-hover"
          }`}
        >
          <span
            aria-hidden="true"
            className={`inline-block size-4 rounded-full bg-raised shadow-sm transition-transform duration-(--dur-fast) ${
              state.enabled ? "translate-x-4.5" : "translate-x-0.5"
            }`}
          />
        </button>
      </div>
      {error && <Banner tone="danger">{error}</Banner>}
      <div className="flex flex-wrap gap-4 text-xs text-muted">
        <span>Power lock: <strong className="text-ink">{awakeLabel}</strong></span>
        {state.loginAvailable && (
          <span>Open at login: <strong className="text-ink">{state.openAtLogin ? "Enabled" : "Off"}</strong></span>
        )}
      </div>
    </section>
  );
}

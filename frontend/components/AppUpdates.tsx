"use client";

import { useEffect, useState } from "react";
import { Download } from "lucide-react";
import { Banner } from "@/components/ui/Banner";
import { Button } from "@/components/ui/Button";
import { Spinner } from "@/components/ui/Spinner";
import { api, type VersionInfo } from "@/lib/api";
import {
  clampDownloadPercent,
  formatUpdateSummary,
  getDownloadStageCopy,
  progressFillWidth,
  type UpdateState,
} from "@/lib/app-updates";
import { cn } from "@/lib/cn";

export type { UpdateState };

export type UpdatesBridge = {
  run(action: "state" | "check" | "download" | "install" | "release-page"): Promise<UpdateState>;
  onState(listener: (state: UpdateState) => void): () => void;
};

function DesktopAppUpdates({ bridge }: { bridge: UpdatesBridge }) {
  const [state, setState] = useState<UpdateState | null>(null);

  useEffect(() => {
    let alive = true;
    void bridge.run("state").then((value) => { if (alive) setState(value); }).catch(() => {});
    const stop = bridge.onState((value) => { if (alive) setState(value); });
    return () => { alive = false; stop(); };
  }, [bridge]);

  if (!state) return null;
  const act = (action: Parameters<UpdatesBridge["run"]>[0]) =>
    void bridge.run(action).then(setState).catch((error) => setState({ ...state, status: "error", message: String(error?.message ?? error) }));

  const percent = clampDownloadPercent(state.percent);
  const fillWidth = progressFillWidth(percent);
  const downloadStage = getDownloadStageCopy(percent, state.version);
  const showNotes = Boolean(state.notesUrl) && (state.status === "available" || state.status === "downloading" || state.status === "downloaded");
  const showCheck = state.status === "idle" || state.status === "checking" || state.status === "available" || state.status === "error";
  const hasActions =
    showCheck ||
    showNotes ||
    (state.status === "available" && Boolean(state.canDownload)) ||
    state.status === "downloaded" ||
    (state.status === "error" && Boolean(state.canDownload));

  return (
    <section aria-labelledby="app-updates" className="space-y-4 rounded-card border border-line bg-raised p-5 shadow-card">
      <div>
        <h3 id="app-updates" className="text-title font-semibold">App updates</h3>
        <p className="mt-1 text-caption text-muted">
          You have version {state.current}. Updates come from the project&apos;s GitHub releases; nothing downloads or installs without your click.
        </p>
      </div>

      {state.status === "downloading" ? (
        <div
          role="status"
          aria-live="polite"
          className="space-y-2.5 rounded-field border border-accent/25 bg-inset/70 p-3.5"
        >
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2 text-sm font-medium text-ink">
              <Spinner size={15} label="" className="shrink-0 text-accent" />
              <span className="truncate">{downloadStage.heading}</span>
            </div>
            <span className="shrink-0 rounded-pill bg-accent/15 px-2.5 py-0.5 text-xs font-semibold tabular-nums text-accent">
              {percent}%
            </span>
          </div>

          <div
            role="progressbar"
            aria-label={downloadStage.heading}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            aria-valuetext={`${percent}%`}
            className={cn("h-2.5 w-full overflow-hidden rounded-full bg-line/80", percent === 0 && "animate-pulse")}
          >
            <div
              className="h-full rounded-full bg-accent transition-[width] duration-(--dur-base) ease-out"
              style={{ width: fillWidth }}
            />
          </div>

          <p className="text-xs text-muted">{downloadStage.detail}</p>
        </div>
      ) : state.status === "checking" ? (
        <div role="status" className="flex items-center gap-2.5 rounded-field border border-line bg-inset/50 px-3.5 py-2.5 text-sm text-ink">
          <Spinner size={15} label="" className="shrink-0 text-muted" />
          <span>{formatUpdateSummary(state)}</span>
        </div>
      ) : state.status === "available" ? (
        <Banner tone="info" title={state.version ? `Version ${state.version} is available` : "Update available"}>
          {state.message ?? "Ready to download from GitHub releases. Nothing installs without your click."}
        </Banner>
      ) : state.status === "downloaded" ? (
        <Banner tone="success" title={state.version ? `Version ${state.version} is ready to install` : "Update ready to install"}>
          {`Downloaded${state.verified ? " and verified" : ""}. Restart to finish updating.`}
        </Banner>
      ) : state.status === "installing" ? (
        <div role="status" className="flex items-center gap-2.5 rounded-field border border-accent/25 bg-inset/70 px-3.5 py-2.5 text-sm text-ink">
          <Spinner size={15} label="" className="shrink-0 text-accent" />
          <span>{formatUpdateSummary(state)}</span>
        </div>
      ) : state.status === "error" ? (
        <Banner tone="danger">{formatUpdateSummary(state)}</Banner>
      ) : (
        <p role="status" className="text-sm text-muted">
          {formatUpdateSummary(state)}
        </p>
      )}

      {hasActions && (
        <div className="flex flex-wrap gap-2">
          {state.status === "available" && state.canDownload && (
            <Button variant="primary" icon={<Download size={14} aria-hidden="true" />} onClick={() => act("download")}>
              Download version {state.version}
            </Button>
          )}
          {state.status === "downloaded" && (
            <Button variant="primary" onClick={() => act("install")}>
              Restart to update
            </Button>
          )}
          {state.status === "error" && state.canDownload && (
            <Button variant="primary" onClick={() => act("download")}>
              Try the download again
            </Button>
          )}
          {showNotes && (
            <Button variant="secondary" onClick={() => act("release-page")}>
              Release notes
            </Button>
          )}
          {showCheck && (
            <Button variant="secondary" loading={state.status === "checking"} onClick={() => act("check")}>
              {state.status === "checking" ? "Checking…" : "Check for updates"}
            </Button>
          )}
        </div>
      )}
    </section>
  );
}

function WebAppUpdates() {
  const [info, setInfo] = useState<VersionInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshCounter, setRefreshCounter] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const isRefresh = refreshCounter > 0;
    api.getVersionInfo(isRefresh)
      .then((data) => {
        if (cancelled) return;
        setInfo(data);
        setError(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [refreshCounter]);

  const handleCheck = () => {
    setLoading(true);
    setRefreshCounter((c) => c + 1);
  };

  if (!info && !error && loading) {
    return (
      <section aria-labelledby="app-updates" className="space-y-3 rounded-card border border-line bg-raised p-5 shadow-card">
        <div>
          <h3 id="app-updates" className="font-semibold">App updates</h3>
          <p className="mt-1 text-xs text-muted">Checking version…</p>
        </div>
      </section>
    );
  }

  if (!info && error) {
    return (
      <section aria-labelledby="app-updates" className="space-y-3 rounded-card border border-line bg-raised p-5 shadow-card">
        <div>
          <h3 id="app-updates" className="font-semibold">App updates</h3>
          <p className="mt-1 text-xs text-danger">Could not check for updates: {error}</p>
        </div>
        <Button size="sm" onClick={handleCheck}>Try again</Button>
      </section>
    );
  }

  if (!info) return null;

  const copyCommand = async () => {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard) {
        await navigator.clipboard.writeText(info.update_command);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      }
    } catch {}
  };

  return (
    <section aria-labelledby="app-updates" className="space-y-3 rounded-card border border-line bg-raised p-5 shadow-card">
      <div>
        <h3 id="app-updates" className="font-semibold">App updates</h3>
        <p className="mt-1 text-xs text-muted">
          You have version {info.current_version}{info.commit ? ` (${info.commit})` : ""}.
          {info.install_kind ? ` Installed via ${info.install_kind}.` : ""}
        </p>
      </div>

      {info.update_available ? (
        <div className="space-y-3">
          <p role="status" className="text-sm font-medium text-accent">
            Version {info.latest_version} is available.
          </p>
          <div className="space-y-1.5">
            <p className="text-xs text-muted">Run this command to update:</p>
            <div className="flex items-center justify-between gap-3 rounded-field border border-line bg-inset p-2.5 font-mono text-xs">
              <span className="overflow-x-auto whitespace-pre">{info.update_command}</span>
              <Button size="sm" variant="secondary" onClick={copyCommand}>
                {copied ? "Copied!" : "Copy"}
              </Button>
            </div>
          </div>
        </div>
      ) : (
        <p role="status" className="text-sm text-muted">
          {info.latest_version ? "Suparagent is up to date." : "Suparagent checks for new versions in the background."}
        </p>
      )}

      <div className="flex flex-wrap gap-2 pt-1">
        {info.release_notes_url && (
          <a
            href={info.release_notes_url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex h-9 items-center justify-center rounded-field border border-line bg-raised px-4 text-sm font-medium text-ink transition-colors hover:bg-hover"
          >
            Release notes
          </a>
        )}
        <Button disabled={loading} loading={loading} onClick={handleCheck}>
          {loading ? "Checking…" : "Check for updates"}
        </Button>
      </div>
    </section>
  );
}

export function AppUpdates() {
  const bridge = typeof window === "undefined" ? undefined : window.suparagent?.updates;
  if (!bridge) {
    return <WebAppUpdates />;
  }
  return <DesktopAppUpdates bridge={bridge} />;
}

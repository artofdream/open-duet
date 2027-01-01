"use client";

import {
  AppWindow,
  ArrowLeft,
  ArrowRight,
  Globe,
  Hand,
  Loader2,
  Maximize,
  Minimize,
  Plus,
  RotateCw,
  Shrink,
  UserRound,
  X,
} from "lucide-react";
import { forwardRef, useEffect, useRef, useState, type ReactNode } from "react";
import {
  tabLabel,
  type BrowserNavState,
  type BrowserTab,
  type ViewState,
} from "@/lib/browser-view";
import { cn } from "@/lib/cn";

const ICON_BTN =
  "inline-flex shrink-0 cursor-pointer items-center justify-center rounded-md p-1.5 text-muted transition-colors hover:bg-inset hover:text-ink disabled:cursor-not-allowed disabled:opacity-40";

type PillState = "connecting" | "watching" | "yours" | "taking" | "lost" | "sleeping";

function controlPill(state: ViewState, paused: boolean): PillState {
  if (state === "waiting" && !paused) return "sleeping";
  if (state === "driving") return "yours";
  if (state === "taking") return "taking";
  if (state === "watching") return "watching";
  if (state === "lost") return "lost";
  return "connecting";
}

export const BrowserToolbar = forwardRef<
  HTMLInputElement,
  {
    agentName: string;
    tabs: BrowserTab[];
    nav: BrowserNavState;
    driving: boolean;
    state: ViewState;
    paused: boolean;
    fullscreen: boolean;
    maximized: boolean;
    profileTitle: string;
    menu: ReactNode;
    onTakeControl: () => void;
    onReleaseControl: () => void;
    onNavigate: (address: string) => void;
    onHistory: (delta: -1 | 1) => void;
    onReload: () => void;
    onTabAction: (action: "activate" | "new" | "close", id?: string) => void;
    onToggleFullscreen: () => void;
    onToggleMaximize: () => void;
    onOpenProfiles: () => void;
  }
>(function BrowserToolbar(
  {
    tabs,
    nav,
    driving,
    state,
    paused,
    fullscreen,
    maximized,
    profileTitle,
    menu,
    onTakeControl,
    onReleaseControl,
    onNavigate,
    onHistory,
    onReload,
    onTabAction,
    onToggleFullscreen,
    onToggleMaximize,
    onOpenProfiles,
  },
  addressRef,
) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const pill = controlPill(state, paused);
  const tabStrip = useRef<HTMLDivElement>(null);
  const activeId = tabs.find((tab) => tab.active)?.id;
  useEffect(() => {
    tabStrip.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeId]);
  const connected = state === "watching" || state === "driving" || state === "taking";
  const commandsReady = driving || state === "watching";
  const shown = !nav.url || nav.url === "about:blank" ? "" : nav.url;

  const pillLabel =
    pill === "yours"
      ? "You have control"
      : pill === "taking"
        ? "Taking control…"
        : pill === "watching"
          ? "Watching"
          : pill === "lost"
            ? "Connection lost"
            : pill === "sleeping"
              ? "Asleep"
              : "Connecting…";

  return (
    <div className="shrink-0 border-b border-line/60 bg-surface">
      {/* Row 1: Tab strip + Control pill + Window/Profile buttons */}
      <div className="@container flex min-h-10 items-center gap-1 px-2 pt-1">
        <div
          ref={tabStrip}
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          role="tablist"
          aria-label="Browser tabs"
        >
          {tabs.length > 0 ? (
            tabs.map((tab) => (
              <div
                key={tab.id}
                className={cn(
                  "flex max-w-52 shrink-0 items-center gap-1 rounded-xl px-1 text-xs transition-colors",
                  tab.active ? "bg-inset text-ink" : "text-muted hover:text-ink",
                )}
              >
                <Globe size={13} className="ml-1.5 shrink-0 opacity-60" aria-hidden="true" />
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab.active}
                  disabled={!commandsReady}
                  onClick={() => {
                    if (commandsReady && !tab.active) onTabAction("activate", tab.id);
                  }}
                  title={tab.title || tab.url || tabLabel(tab)}
                  className={cn(
                    "truncate px-1 py-1.5 text-left disabled:cursor-default",
                    commandsReady && !tab.active ? "cursor-pointer" : "cursor-default",
                  )}
                >
                  {tabLabel(tab)}
                </button>
                <button
                  type="button"
                  className={ICON_BTN}
                  disabled={!commandsReady || tabs.length <= 1}
                  aria-label={`Close ${tabLabel(tab)}`}
                  onClick={() => onTabAction("close", tab.id)}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </div>
            ))
          ) : (
            <div className="flex items-center gap-2 rounded-xl bg-inset px-3 py-1.5 text-xs text-muted">
              <Globe size={13} aria-hidden="true" />
              <span>New tab</span>
            </div>
          )}
        </div>
          <button
            type="button"
            className={ICON_BTN}
            disabled={!commandsReady}
            aria-label="New tab"
            title="New tab"
            onClick={() => onTabAction("new")}
          >
            <Plus size={16} aria-hidden="true" />
          </button>

        <button
          type="button"
          aria-pressed={driving}
          disabled={pill === "connecting" || pill === "taking"}
          onClick={driving ? onReleaseControl : onTakeControl}
          title={
            driving
              ? "Hand browser control back to agent"
              : "Take control to click, type, and navigate"
          }
          className={cn(
            "flex max-w-56 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors disabled:cursor-default disabled:opacity-60",
            driving
              ? "border-accent/40 bg-accent/15 text-accent"
              : "border-line text-muted hover:bg-inset hover:text-ink",
          )}
        >
          {pill === "taking" || pill === "connecting" ? (
            <Loader2 size={12} className="shrink-0 animate-spin" aria-hidden="true" />
          ) : (
            <Hand size={12} className="shrink-0" aria-hidden="true" />
          )}
          <span className="sr-only @min-[465px]:not-sr-only">{pillLabel}</span>
          {pill === "watching" ? (
            <span className="shrink-0 text-ink">Take over</span>
          ) : driving ? (
            <span className="shrink-0">Hand back</span>
          ) : pill === "sleeping" ? (
            <span className="shrink-0 text-ink">· Wake</span>
          ) : null}
        </button>

        <button
          type="button"
          className={ICON_BTN}
          title={maximized ? "Restore panel size" : "Expand browser overlay"}
          aria-label={maximized ? "Restore panel size" : "Maximize"}
          onClick={onToggleMaximize}
        >
          {maximized ? <Shrink size={15} aria-hidden="true" /> : <AppWindow size={15} aria-hidden="true" />}
        </button>
        <button
          type="button"
          className={ICON_BTN}
          title={fullscreen ? "Exit fullscreen" : "Fullscreen"}
          aria-label={fullscreen ? "Exit fullscreen" : "Fullscreen"}
          onClick={onToggleFullscreen}
        >
          {fullscreen ? <Minimize size={15} aria-hidden="true" /> : <Maximize size={15} aria-hidden="true" />}
        </button>
        <button
          type="button"
          className={cn(ICON_BTN, "rounded-xl bg-inset p-1.5")}
          title={profileTitle}
          aria-label="Browser profile"
          onClick={onOpenProfiles}
        >
          <UserRound size={15} aria-hidden="true" />
        </button>
      </div>

      {/* Row 2: Back / Forward / Reload + Omnibox + MoreMenu */}
      <form
        className="relative flex h-10 items-center gap-1 px-2"
        onSubmit={(event) => {
          event.preventDefault();
          const target = (editing ? draft : shown).trim();
          if (!target) return;
          onNavigate(target);
          setEditing(false);
          if (addressRef && typeof addressRef === "object") {
            addressRef.current?.blur();
          }
        }}
      >
        <div className="flex shrink-0 items-center" role="group" aria-label="Page navigation">
          <button
            type="button"
            className={ICON_BTN}
            disabled={!commandsReady || !nav.canGoBack}
            aria-label="Back"
            title="Back"
            onClick={() => onHistory(-1)}
          >
            <ArrowLeft size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={ICON_BTN}
            disabled={!commandsReady || !nav.canGoForward}
            aria-label="Forward"
            title="Forward"
            onClick={() => onHistory(1)}
          >
            <ArrowRight size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={ICON_BTN}
            disabled={!commandsReady}
            aria-label={nav.loading ? "Reloading page" : "Reload page"}
            title="Reload"
            onClick={onReload}
          >
            {nav.loading ? (
              <Loader2 size={16} className="animate-spin" aria-hidden="true" />
            ) : (
              <RotateCw size={16} aria-hidden="true" />
            )}
          </button>
        </div>

        <input
          ref={addressRef}
          aria-label="Browser address"
          readOnly={state === "taking" || state === "starting"}
          value={editing ? draft : shown}
          onChange={(event) => setDraft(event.target.value)}
          onFocus={(event) => {
            setDraft(shown);
            setEditing(true);
            if (state !== "taking") {
              const target = event.currentTarget;
              queueMicrotask(() => target.select());
            }
          }}
          onBlur={() => setEditing(false)}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            setDraft(shown);
            setEditing(false);
            event.currentTarget.blur();
          }}
          placeholder={
            connected || state === "waiting"
              ? "Search or enter website name"
              : "Connecting to browser…"
          }
          spellCheck={false}
          maxLength={2048}
          className="mx-1 min-w-0 flex-1 rounded-lg bg-transparent px-2 py-1.5 text-center text-xs text-ink outline-none placeholder:text-muted focus:bg-inset focus:text-left"
        />

        {menu}

        <div
          aria-hidden="true"
          data-loading={nav.loading}
          className={cn(
            "pointer-events-none absolute bottom-0 left-0 h-0.5 bg-accent transition-[width,opacity] duration-500",
            nav.loading ? "w-2/3 opacity-100" : "w-full opacity-0",
          )}
        />
      </form>
    </div>
  );
});

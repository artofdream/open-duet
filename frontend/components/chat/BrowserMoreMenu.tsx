"use client";

import { Check, EllipsisVertical, Minus, Plus, RotateCcw } from "lucide-react";
import { useEffect, useRef, type ReactNode } from "react";
import { nextZoom, ZOOM_LEVELS, type ViewportSetting } from "@/lib/browser-view";

export const VIEWPORT_OPTIONS: ReadonlyArray<{ label: string; setting: ViewportSetting }> = [
  { label: "Fill panel", setting: { mode: "fill" } },
  { label: "Full HD (1920 × 1080)", setting: { mode: "preset", preset: "fullHd" } },
  { label: "Desktop (1280 × 800)", setting: { mode: "preset", preset: "desktop" } },
  { label: "Tablet (820 × 1180)", setting: { mode: "preset", preset: "tablet" } },
  { label: "Phone (390 × 844)", setting: { mode: "preset", preset: "phone" } },
];

function sameSetting(a: ViewportSetting, b: ViewportSetting): boolean {
  return a.mode === b.mode && (a.mode !== "preset" || (b.mode === "preset" && a.preset === b.preset));
}

const ITEM =
  "flex w-full cursor-pointer items-center gap-2 rounded-md px-3 py-1.5 text-left transition-colors hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40";
const SMALL =
  "cursor-pointer rounded-md border border-line p-1 text-muted transition-colors hover:bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-40";

export function BrowserMoreMenu({
  ready,
  setting,
  zoom,
  pip,
  onViewport,
  onZoom,
  onPip,
  onType,
  onSecret,
  onReconnect,
  onRestart,
}: {
  ready: boolean;
  setting: ViewportSetting;
  zoom: number;
  pip: { open: boolean } | null;
  onViewport: (setting: ViewportSetting) => void;
  onZoom: (factor: number) => void;
  onPip: () => void;
  onType: () => void;
  onSecret: () => void;
  onReconnect: () => void;
  onRestart: () => void;
}) {
  const menuRef = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const dismiss = (event: Event) => {
      const menu = menuRef.current;
      if (!menu?.open) return;
      if (event instanceof KeyboardEvent) {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        menu.querySelector("summary")?.focus();
      } else if (menu.contains(event.target as Node)) return;
      menu.open = false;
    };
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("keydown", dismiss, true);
    return () => {
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("keydown", dismiss, true);
    };
  }, []);
  const run = (action: () => void) => () => {
    menuRef.current?.removeAttribute("open");
    action();
  };
  const section = (children: ReactNode) => (
    <div className="border-b border-line/60 py-1 last:border-b-0">{children}</div>
  );

  return (
    <details ref={menuRef} className="relative shrink-0" onToggle={(event) => {
      const el = event.currentTarget;
      const bottom = el.closest("[data-browser-panel]")?.getBoundingClientRect().bottom ?? window.innerHeight;
      el.style.setProperty("--menu-height", `${Math.max(80, bottom - el.getBoundingClientRect().bottom - 16)}px`);
    }}>
      <summary
        className="cursor-pointer list-none rounded-md p-1.5 text-muted transition-colors hover:bg-hover hover:text-ink [&::-webkit-details-marker]:hidden"
        aria-label="Browser menu"
        title="Browser options"
      >
        <EllipsisVertical size={16} aria-hidden="true" />
      </summary>
      <div
        className="absolute right-0 top-full z-40 mt-2 max-h-[var(--menu-height)] w-56 overflow-y-auto rounded-xl border border-line bg-surface p-1 text-xs text-ink shadow-xl"
        role="menu"
      >
        {section(
          <>
            <div className="px-3 pb-1 pt-1.5 text-[11px] font-medium text-muted">Page size</div>
            {VIEWPORT_OPTIONS.map((viewport) => {
              const selected = sameSetting(viewport.setting, setting);
              return (
                <button
                  key={viewport.label}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  disabled={!ready}
                  onClick={run(() => onViewport(viewport.setting))}
                  className={ITEM}
                >
                  <span className="w-3.5 shrink-0">{selected ? <Check size={13} aria-hidden="true" /> : null}</span>
                  <span>{viewport.label}</span>
                </button>
              );
            })}
            <div className="flex items-center justify-between gap-2 px-3 py-1.5">
              <span>Zoom</span>
              <span className="flex items-center gap-1">
                <button
                  type="button"
                  className={SMALL}
                  aria-label="Zoom out"
                  disabled={!ready || zoom <= ZOOM_LEVELS[0]}
                  onClick={() => onZoom(nextZoom(zoom, -1))}
                >
                  <Minus size={12} aria-hidden="true" />
                </button>
                <span className="min-w-10 text-center tabular-nums text-muted" aria-live="polite">
                  {Math.round(zoom * 100)}%
                </span>
                <button
                  type="button"
                  className={SMALL}
                  aria-label="Zoom in"
                  disabled={!ready || zoom >= ZOOM_LEVELS.at(-1)!}
                  onClick={() => onZoom(nextZoom(zoom, 1))}
                >
                  <Plus size={12} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className={SMALL}
                  aria-label="Reset zoom"
                  disabled={!ready || zoom === 1}
                  onClick={() => onZoom(1)}
                >
                  <RotateCcw size={12} aria-hidden="true" />
                </button>
              </span>
            </div>
          </>,
        )}

        {section(
          <>
            {pip ? (
              <button type="button" role="menuitem" className={ITEM} onClick={run(onPip)}>
                {pip.open ? "Close Picture-in-Picture" : "Open Picture-in-Picture"}
              </button>
            ) : null}
            <button type="button" role="menuitem" disabled={!ready} className={ITEM} onClick={run(onType)}>
              Type text…
            </button>
            <button type="button" role="menuitem" disabled={!ready} className={ITEM} onClick={run(onSecret)}>
              Type password or secret…
            </button>
          </>,
        )}

        {section(
          <>
            <button type="button" role="menuitem" className={ITEM} onClick={run(onReconnect)}>
              Reconnect view
            </button>
            <button type="button" role="menuitem" className={ITEM} onClick={run(onRestart)}>
              Restart browser
            </button>
          </>,
        )}
      </div>
    </details>
  );
}

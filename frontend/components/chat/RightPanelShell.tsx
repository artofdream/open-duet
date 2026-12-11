"use client";

import * as RadixDialog from "@radix-ui/react-dialog";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { cn } from "@/lib/cn";
import { SIDEBAR_INLINE, useMediaQuery } from "@/lib/use-media-query";
import {
  CHAT_MIN_WIDTH,
  PANEL_MAX_WIDTH,
  PANEL_MIN_WIDTH,
  PANEL_WIDTH_KEY,
  readPanelWidth,
} from "@/lib/workspace-panel-resize";

function readStoredWidth(storageKey: string, fallback: number, minWidth: number): number {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (raw === null) return fallback;
    const stored = Number(raw);
    if (Number.isFinite(stored) && stored >= minWidth) {
      return Math.min(PANEL_MAX_WIDTH, stored);
    }
  } catch {
    // storage unavailable
  }
  return fallback;
}

/** Shared resizable right-side panel container (inline aside on desktop, floating/slide-over on narrow viewports). */
export function RightPanelShell({
  inline,
  ariaLabel,
  resizeLabel,
  minWidth = PANEL_MIN_WIDTH,
  defaultWidth = readPanelWidth(),
  storageKey = PANEL_WIDTH_KEY,
  presetWidth = null,
  onWidthChange,
  onClose,
  header,
  children,
}: {
  inline: boolean;
  ariaLabel: string;
  resizeLabel: string;
  minWidth?: number;
  defaultWidth?: number;
  storageKey?: string;
  presetWidth?: { width: number; nonce: number } | null;
  onWidthChange?: (width: number) => void;
  onClose: () => void;
  header: ReactNode;
  children: ReactNode;
}) {
  const effectiveMinWidth = Math.max(280, Math.min(PANEL_MAX_WIDTH, minWidth));
  const clampWidth = (candidate: number, cap: number) =>
    Math.min(cap, Math.max(effectiveMinWidth, Math.round(candidate)));
  const desktopFloating = useMediaQuery(SIDEBAR_INLINE);
  const [width, setWidth] = useState<number>(() => readStoredWidth(storageKey, defaultWidth, effectiveMinWidth));
  const [maxWidth, setMaxWidth] = useState<number>(PANEL_MAX_WIDTH);
  const [dragging, setDragging] = useState(false);
  const asideRef = useRef<HTMLElement>(null);
  const latestWidthRef = useRef(width);
  const draggingRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const lastPresetNonceRef = useRef<number | null>(null);

  useEffect(() => {
    latestWidthRef.current = width;
    onWidthChange?.(width);
  }, [width, onWidthChange]);

  useEffect(() => {
    if (!presetWidth || presetWidth.nonce === lastPresetNonceRef.current) return;
    lastPresetNonceRef.current = presetWidth.nonce;
    const next = Math.min(maxWidth, Math.max(effectiveMinWidth, Math.round(presetWidth.width)));
    latestWidthRef.current = next;
    setWidth(next);
    try {
      window.localStorage.setItem(storageKey, String(next));
    } catch {
      // storage unavailable
    }
  }, [presetWidth, effectiveMinWidth, maxWidth, storageKey]);

  useEffect(
    () => () => {
      if (typeof document !== "undefined") {
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
      }
    },
    [],
  );

  useLayoutEffect(() => {
    if (!inline) {
      if (!desktopFloating) return;
      const updateFloatingMax = () => {
        setMaxWidth(Math.max(effectiveMinWidth, Math.min(PANEL_MAX_WIDTH, window.innerWidth - 96)));
      };
      updateFloatingMax();
      window.addEventListener("resize", updateFloatingMax);
      return () => window.removeEventListener("resize", updateFloatingMax);
    }
    const panel = asideRef.current;
    const row = panel?.parentElement;
    if (!panel || !row) return;
    const measure = () => {
      const chat =
        panel.previousElementSibling instanceof HTMLElement
          ? panel.previousElementSibling
          : row.querySelector<HTMLElement>(":scope > div > main, :scope > main");
      if (!chat) return;
      const room = Math.min(
        PANEL_MAX_WIDTH,
        Math.max(effectiveMinWidth, panel.offsetWidth + chat.offsetWidth - CHAT_MIN_WIDTH),
      );
      setMaxWidth(room);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [inline, desktopFloating, effectiveMinWidth]);

  const effectiveWidth = Math.min(maxWidth, Math.max(effectiveMinWidth, width));

  const saveWidth = (next: number) => {
    try {
      window.localStorage.setItem(storageKey, String(Math.round(next)));
    } catch {
      // storage unavailable
    }
  };

  const holdCursor = (held: boolean) => {
    if (typeof document === "undefined") return;
    document.body.style.cursor = held ? "col-resize" : "";
    document.body.style.userSelect = held ? "none" : "";
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    draggingRef.current = { startX: event.clientX, startWidth: effectiveWidth };
    setDragging(true);
    holdCursor(true);
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    const delta = draggingRef.current.startX - event.clientX;
    const next = clampWidth(draggingRef.current.startWidth + delta, maxWidth);
    latestWidthRef.current = next;
    setWidth(next);
  };

  const onPointerUp = () => {
    if (draggingRef.current) {
      draggingRef.current = null;
      setDragging(false);
      holdCursor(false);
      saveWidth(latestWidthRef.current);
    }
  };

  const onSeparatorKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    let next: number | null = null;
    if (event.key === "ArrowLeft") next = clampWidth(effectiveWidth + 40, maxWidth);
    else if (event.key === "ArrowRight") next = clampWidth(effectiveWidth - 40, maxWidth);
    else if (event.key === "Home") next = maxWidth;
    else if (event.key === "End") next = effectiveMinWidth;
    if (next !== null) {
      event.preventDefault();
      latestWidthRef.current = next;
      setWidth(next);
      saveWidth(next);
    }
  };

  const resizeSeparator = (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={resizeLabel}
      aria-valuemin={effectiveMinWidth}
      aria-valuemax={maxWidth}
      aria-valuenow={effectiveWidth}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onKeyDown={onSeparatorKeyDown}
      className={cn(
        "absolute inset-y-0 -left-1.5 z-20 w-3 cursor-col-resize touch-none select-none outline-none",
        "after:absolute after:inset-y-0 after:left-[5px] after:w-0.5 after:transition-colors",
        dragging ? "after:bg-accent" : "hover:after:bg-accent/50 focus-visible:after:bg-focus",
      )}
    />
  );

  if (inline) {
    return (
      <aside
        ref={asideRef}
        suppressHydrationWarning
        aria-label={ariaLabel}
        onKeyDown={(event) => {
          if (event.key === "Escape") onClose();
        }}
        style={{ width: effectiveWidth }}
        className="relative flex h-full min-h-0 shrink-0 animate-inline-panel-in flex-col overflow-hidden border-l border-line bg-surface"
      >
        {resizeSeparator}
        {header}
        {children}
      </aside>
    );
  }

  // Non-phone narrow viewports float over the right edge without a modal scrim, so interacting with
  // tasks in the chat never accidentally closes the open right sidebar.
  // The header's RadixDialog.Title/Close need a Dialog context, so a non-modal root wraps it.
  if (desktopFloating) {
    return (
      <RadixDialog.Root open modal={false} onOpenChange={(open) => { if (!open) onClose(); }}>
      <aside
        aria-label={ariaLabel}
        suppressHydrationWarning
        onKeyDown={(event) => {
          if (event.key === "Escape") onClose();
        }}
        style={{ width: effectiveWidth }}
        className="fixed inset-y-0 right-0 z-30 flex max-w-[92vw] animate-inspector-in flex-col border-l border-line bg-surface shadow-2xl"
      >
        {resizeSeparator}
        {header}
        {children}
      </aside>
      </RadixDialog.Root>
    );
  }

  return (
    <RadixDialog.Root open onOpenChange={(open) => { if (!open) onClose(); }}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="fixed inset-0 z-40 animate-fade-in bg-scrim" />
        <RadixDialog.Content
          aria-describedby={undefined}
          onOpenAutoFocus={() => {
            opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            opener.current?.focus();
          }}
          className="fixed inset-y-0 right-0 z-50 flex w-[min(32rem,100vw)] animate-inspector-in flex-col border-l border-line bg-surface pb-[env(safe-area-inset-bottom)] shadow-xl"
        >
          <RadixDialog.Title className="sr-only">{ariaLabel}</RadixDialog.Title>
          {header}
          {children}
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}

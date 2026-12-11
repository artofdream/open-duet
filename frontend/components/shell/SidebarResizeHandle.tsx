"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import { cn } from "@/lib/cn";
import {
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MIN_WIDTH,
  clampSidebarWidth,
  maxSidebarWidth,
  saveSidebarWidth,
} from "@/lib/sidebar-resize";

export const ICON_RAIL_SNAP_THRESHOLD = 160;
export const ICON_RAIL_WIDTH = 72;

function holdPageCursor(held: boolean) {
  if (typeof document === "undefined") return;
  document.body.style.cursor = held ? "col-resize" : "";
  document.body.style.userSelect = held ? "none" : "";
}

export function SidebarResizeHandle({
  sidebarRef,
  width,
  rightPanelOpen,
  navRailWidth = 0,
  iconRail = false,
  onIconRailChange,
  onWidthChange,
}: {
  sidebarRef: RefObject<HTMLElement | null>;
  width: number;
  rightPanelOpen: boolean;
  navRailWidth?: number;
  iconRail?: boolean;
  onIconRailChange?: (icons: boolean) => void;
  onWidthChange: (next: number) => void;
}) {
  const draggingRef = useRef(false);
  const latestWidthRef = useRef(width);
  const railRef = useRef(iconRail);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    latestWidthRef.current = width;
  }, [width]);

  useEffect(() => {
    railRef.current = iconRail;
  }, [iconRail]);

  useEffect(() => () => holdPageCursor(false), []);

  const currentMax = typeof window !== "undefined"
    ? maxSidebarWidth(window.innerWidth, rightPanelOpen, navRailWidth)
    : 480;

  const commit = () => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    setDragging(false);
    holdPageCursor(false);
    if (!railRef.current) {
      saveSidebarWidth(latestWidthRef.current);
    }
  };

  return (
    <div
      role="separator"
      aria-label="Resize sidebar"
      aria-orientation="vertical"
      aria-valuemin={onIconRailChange ? ICON_RAIL_WIDTH : SIDEBAR_MIN_WIDTH}
      aria-valuemax={currentMax}
      aria-valuenow={iconRail ? ICON_RAIL_WIDTH : width}
      tabIndex={0}
      data-sidebar-resize={dragging ? "dragging" : ""}
      className={cn(
        "absolute inset-y-0 -right-1.5 z-20 w-3 cursor-col-resize touch-none outline-none",
        "after:absolute after:inset-y-0 after:left-[5px] after:w-0.5 after:transition-colors",
        dragging
          ? "after:bg-accent"
          : "hover:after:bg-accent/50 focus-visible:after:bg-focus",
      )}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        draggingRef.current = true;
        setDragging(true);
        holdPageCursor(true);
      }}
      onPointerMove={(event) => {
        if (!draggingRef.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
        const left = sidebarRef.current?.getBoundingClientRect().left ?? 0;
        const wanted = event.clientX - left;
        if (onIconRailChange) {
          if (wanted < ICON_RAIL_SNAP_THRESHOLD) {
            if (!railRef.current) {
              railRef.current = true;
              onIconRailChange(true);
            }
            return;
          }
          if (railRef.current) {
            railRef.current = false;
            onIconRailChange(false);
          }
        }
        const next = clampSidebarWidth(
          wanted,
          typeof window !== "undefined" ? window.innerWidth : undefined,
          rightPanelOpen,
          navRailWidth,
        );
        latestWidthRef.current = next;
        onWidthChange(next);
      }}
      onPointerUp={commit}
      onPointerCancel={commit}
      onDoubleClick={() => {
        if (onIconRailChange && railRef.current) {
          railRef.current = false;
          onIconRailChange(false);
        }
        const next = clampSidebarWidth(
          SIDEBAR_DEFAULT_WIDTH,
          typeof window !== "undefined" ? window.innerWidth : undefined,
          rightPanelOpen,
          navRailWidth,
        );
        latestWidthRef.current = next;
        onWidthChange(next);
        saveSidebarWidth(next);
      }}
      onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        if (iconRail) {
          if (event.key === "ArrowRight" && onIconRailChange) {
            onIconRailChange(false);
          }
          return;
        }
        if (event.key === "ArrowLeft" && latestWidthRef.current <= SIDEBAR_MIN_WIDTH && onIconRailChange) {
          onIconRailChange(true);
          return;
        }
        const delta = event.key === "ArrowRight" ? 16 : -16;
        const next = clampSidebarWidth(
          latestWidthRef.current + delta,
          typeof window !== "undefined" ? window.innerWidth : undefined,
          rightPanelOpen,
          navRailWidth,
        );
        latestWidthRef.current = next;
        onWidthChange(next);
        saveSidebarWidth(next);
      }}
    />
  );
}

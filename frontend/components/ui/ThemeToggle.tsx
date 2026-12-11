"use client";

import { Monitor, Moon, Sun } from "lucide-react";
import { useEffect, useSyncExternalStore } from "react";
import { cn } from "@/lib/cn";
import { useT } from "@/lib/use-i18n";
import { applyTheme, parseChoice, THEME_CHOICES, writeChoice, type ThemeChoice } from "@/lib/theme";
import { Tooltip } from "./Tooltip";

const ICONS = { system: Monitor, light: Sun, dark: Moon } as const;
const LABELS = { system: "theme.system", light: "theme.light", dark: "theme.dark" } as const;

const DARK_QUERY = "(prefers-color-scheme: dark)";

// The page itself is the source of truth: the pre-paint script (lib/theme.ts) put the choice on
// <html data-theme-choice>. Reading it here means no storage read after hydration.
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const snapshot = (): ThemeChoice => parseChoice(document.documentElement.dataset.themeChoice);
const serverSnapshot = (): ThemeChoice => "system";

function useThemeChoice(onChange?: (choice: ThemeChoice) => void) {
  const choice = useSyncExternalStore(subscribe, snapshot, serverSnapshot);

  useEffect(() => {
    if (choice !== "system") return;
    const query = window.matchMedia(DARK_QUERY);
    const follow = () => applyTheme(document, "system", query.matches);
    query.addEventListener("change", follow);
    return () => query.removeEventListener("change", follow);
  }, [choice]);

  const pick = (next: ThemeChoice) => {
    writeChoice(() => window.localStorage, next);
    applyTheme(document, next, window.matchMedia(DARK_QUERY).matches);
    listeners.forEach((listener) => listener());
    onChange?.(next);
  };

  return { choice, pick };
}

/** Single compact button that cycles System -> Light -> Dark for narrow navigation rails. */
export function ThemeCycleButton({
  className,
  tooltipSide = "right",
}: {
  className?: string;
  tooltipSide?: "top" | "bottom" | "left" | "right";
}) {
  const t = useT();
  const { choice, pick } = useThemeChoice();
  const Icon = ICONS[choice];
  const nextChoice = THEME_CHOICES[(THEME_CHOICES.indexOf(choice) + 1) % THEME_CHOICES.length];
  const currentLabel = t(LABELS[choice]);
  const nextLabel = t(LABELS[nextChoice]);
  const label = `${t("theme.label")}: ${currentLabel}`;

  return (
    <Tooltip
      side={tooltipSide}
      content={label}
      description={`Click to switch to ${nextLabel} mode`}
    >
      <button
        type="button"
        onClick={() => pick(nextChoice)}
        aria-label={label}
        className={cn(
          "flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full border border-line/70 bg-inset/60 text-muted transition-colors duration-(--dur-fast) hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus",
          className,
        )}
      >
        <Icon size={16} aria-hidden="true" />
      </button>
    </Tooltip>
  );
}

// System / Light / Dark. The choice is remembered in this browser only; when it is "system"
// the page follows the operating system live.
export function ThemeToggle({ className, iconOnly = false, onChange }: { className?: string; iconOnly?: boolean; onChange?: (choice: ThemeChoice) => void }) {
  const t = useT();
  const { choice, pick } = useThemeChoice(onChange);

  return (
    <div role="radiogroup" aria-label={t("theme.label")} className={cn("inline-flex shrink-0 items-center rounded-lg border border-line bg-inset p-0.5", className)}>
      {THEME_CHOICES.map((value) => {
        const Icon = ICONS[value];
        const selected = value === choice;
        return (
          <button
            key={value}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={iconOnly ? t(LABELS[value]) : undefined}
            title={iconOnly ? t(LABELS[value]) : undefined}
            onClick={() => pick(value)}
            className={cn(
              "inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-md text-[13px] transition-colors duration-(--dur-fast)",
              iconOnly ? "h-7 px-2 touch:min-h-10 touch:min-w-10" : "h-8 px-3 touch:h-11",
              selected ? "bg-raised text-ink shadow-sm" : "text-muted hover:text-ink",
            )}
          >
            <Icon size={iconOnly ? 13 : 14} aria-hidden="true" />
            {iconOnly ? null : t(LABELS[value])}
          </button>
        );
      })}
    </div>
  );
}

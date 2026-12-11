"use client";

import {
  ArrowUpRight,
  Bell,
  Blocks,
  Cpu,
  LayoutGrid,
  MessageSquare,
  Shield,
  ShieldCheck,
  SlidersHorizontal,
  User,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Component, Fragment, useCallback, useEffect, useRef, type ErrorInfo, type ReactNode } from "react";
import { cn } from "@/lib/cn";
import { SETTINGS_NAV_GROUPS, activeSettingsPage, type SettingsPageId } from "@/lib/settings-nav";
import { SETTINGS_REGISTRY, settingsControlMatches, shouldExpandBeforeSettingsFocus } from "@/lib/settings-registry";
import { Banner } from "@/components/ui/Banner";
import { Button } from "@/components/ui/Button";
import { SettingsSearch } from "./SettingsSearch";
import { useVersionUpdate } from "@/lib/use-version-update";

function matchingControl(scope: HTMLElement, hint: string): HTMLElement | null {
  const needle = hint.toLocaleLowerCase().trim();
  const controls = [...scope.querySelectorAll<HTMLElement>(
    'input:not([type="hidden"]):not(:disabled), select:not(:disabled), textarea:not(:disabled), button:not(:disabled), a[href], [role="tab"], [role="radio"]',
  )];
  const labels = [...scope.querySelectorAll<HTMLLabelElement>("label[for]")];
  const matching = controls.find((control) => {
    const associatedLabel = labels.find((label) => label.htmlFor === control.id)?.textContent ?? "";
    const nestedLabel = control.closest("label")?.textContent ?? "";
    const radioGroupLabel = control.closest('[role="radiogroup"]')?.getAttribute("aria-label") ?? "";
    const text = [control.getAttribute("aria-label"), control.getAttribute("title"), control.textContent, associatedLabel, nestedLabel, radioGroupLabel]
      .filter(Boolean)
      .join(" ")
      .toLocaleLowerCase();
    return settingsControlMatches(needle, text);
  });
  if (matching) return matching;
  const landmark = [...scope.querySelectorAll<HTMLElement>("h1, h2, h3, h4, section[aria-label]")]
    .find((candidate) => `${candidate.getAttribute("aria-label") ?? ""} ${candidate.textContent ?? ""}`.toLocaleLowerCase().includes(needle));
  return landmark ?? (needle.includes("api key") ? scope.querySelector<HTMLElement>('input[type="password"]:not(:disabled)') : null);
}

const NAV_ICONS: Record<SettingsPageId, typeof SlidersHorizontal> = {
  general: SlidersHorizontal,
  notifications: Bell,
  profile: User,
  account: Shield,
  engines: Cpu,
  channels: MessageSquare,
  integrations: Blocks,
  approvals: ShieldCheck,
};

function firstControl(scope: HTMLElement): HTMLElement | null {
  return scope.querySelector<HTMLElement>(
    'input:not([type="hidden"]):not(:disabled), select:not(:disabled), textarea:not(:disabled), button:not(:disabled), a[href], [role="tab"], [role="radio"]',
  );
}

class SettingsErrorBoundary extends Component<
  { children: ReactNode },
  { hasError: boolean; error: Error | null }
> {
  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Settings panel error:", error, info);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="space-y-4">
          <Banner tone="danger">
            {this.state.error?.message || "An unexpected error occurred in this settings panel."}
          </Banner>
          <Button variant="secondary" onClick={() => this.setState({ hasError: false, error: null })}>
            Try again
          </Button>
        </div>
      );
    }
    return this.props.children;
  }
}

// The frame every Settings page shares: a list of the pages beside (above, on a
// phone) the page that is open.
export function SettingsShell({ children }: { children: ReactNode }) {
  const pathname = usePathname() ?? "";
  const active = activeSettingsPage(pathname);
  const { updateAvailable } = useVersionUpdate();
  const pendingFocus = useRef<(() => void) | null>(null);
  const focusAnchor = useCallback((anchorId: string) => {
    pendingFocus.current?.();
    const entry = SETTINGS_REGISTRY.find((item) => item.anchorId === anchorId);
    let observer: MutationObserver | null = null;
    let timeout: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;

    const stop = () => {
      stopped = true;
      observer?.disconnect();
      if (timeout !== null) clearTimeout(timeout);
    };
    const attempt = (allowFallback = false) => {
      if (stopped) return false;
      const anchor = document.getElementById(anchorId);
      if (!anchor) return false;
      const root = anchor.closest<HTMLElement>("[data-setting-root]") ?? anchor.parentElement ?? anchor;
      const row = [...root.querySelectorAll<HTMLElement>("[data-setting-id]")]
        .find((candidate) => candidate.dataset.settingId === anchorId);
      row?.closest<HTMLDetailsElement>("details:not([open])")?.setAttribute("open", "");
      const targetSection = row
        ?? (anchor.matches("[data-setting-container]") ? anchor : anchor.closest<HTMLElement>("[data-setting-container]"))
        ?? (anchor.classList.contains("sr-only") ? root : anchor);
      const control = entry?.focusLabel
        ? matchingControl(targetSection, entry.focusLabel)
        : firstControl(targetSection);
      const expander = [...root.querySelectorAll<HTMLElement>("[data-setting-expand-for]")]
        .find((candidate) => candidate.dataset.settingExpandFor?.split(/\s+/).includes(anchorId));
      if (expander && shouldExpandBeforeSettingsFocus(!!row || !!control, expander.getAttribute("aria-expanded"))) {
        expander.click();
        return false;
      }
      if (entry?.focusLabel && !control && !allowFallback) return false;
      const focusTarget = control ?? targetSection;
      targetSection.scrollIntoView({ block: "start" });
      targetSection.setAttribute("data-settings-highlight", "true");
      window.setTimeout(() => {
        if (targetSection.getAttribute("data-settings-highlight") === "true") {
          targetSection.removeAttribute("data-settings-highlight");
        }
      }, 1300);
      if (!focusTarget.hasAttribute("tabindex") && !focusTarget.matches("input, select, textarea, button, a[href], [tabindex]")) {
        focusTarget.tabIndex = -1;
      }
      focusTarget.focus({ preventScroll: true });
      if (focusTarget.getAttribute("role") === "tab") focusTarget.click();
      stop();
      return true;
    };

    if (attempt()) return;
    observer = new MutationObserver(() => { attempt(); });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true });
    timeout = setTimeout(() => { attempt(true); stop(); }, 5000);
    pendingFocus.current = stop;
  }, []);

  useEffect(() => {
    const focusHash = () => {
      const anchorId = window.location.hash.slice(1);
      if (anchorId && SETTINGS_REGISTRY.some((entry) => entry.anchorId === anchorId)) focusAnchor(anchorId);
    };
    const onSettingsAnchor = (event: Event) => {
      const anchorId = (event as CustomEvent<unknown>).detail;
      if (typeof anchorId === "string" && SETTINGS_REGISTRY.some((entry) => entry.anchorId === anchorId)) focusAnchor(anchorId);
    };
    focusHash();
    window.addEventListener("hashchange", focusHash);
    window.addEventListener("settings:anchor", onSettingsAnchor);
    return () => {
      window.removeEventListener("hashchange", focusHash);
      window.removeEventListener("settings:anchor", onSettingsAnchor);
      pendingFocus.current?.();
      pendingFocus.current = null;
    };
  }, [focusAnchor, pathname]);

  return (
    <div className="flex min-h-full flex-col md:h-full md:overflow-hidden">
      <header className="sticky top-0 z-30 flex h-12 shrink-0 items-center justify-between border-b border-line bg-surface/90 px-5 backdrop-blur-md">
        <div className="flex items-center gap-3">
          <Link href="/chat/" className="text-sm text-muted transition-colors hover:text-ink hover:underline">
            ← Chat
          </Link>
          <span aria-hidden="true" className="h-4 w-px bg-line" />
          <h1 className="text-sm font-semibold">Settings</h1>
        </div>
        <Link
          href="/docs/"
          className="text-xs text-muted transition-colors hover:text-ink hover:underline"
        >
          Documentation ↗
        </Link>
      </header>
      <div className="flex min-h-0 flex-1 flex-col md:flex-row md:overflow-hidden">
        <aside className="flex shrink-0 flex-col border-b border-line bg-surface/50 md:w-64 md:border-b-0 md:border-r">
          <div className="shrink-0 p-3 pb-2 md:border-b md:border-line/60 md:pb-3">
            <SettingsSearch />
          </div>
          <nav
            aria-label="Settings"
            className="px-3 pb-2 md:flex-1 md:overflow-y-auto md:py-3"
          >
            <ul className="flex gap-1 overflow-x-auto pb-1 md:flex-col md:overflow-visible md:pb-0">
              {SETTINGS_NAV_GROUPS.map((group) => (
                <Fragment key={group.label}>
                  <li
                    aria-hidden="true"
                    className="hidden shrink-0 px-2.5 pb-1 pt-4 text-[11px] font-semibold uppercase tracking-wider text-faint first:pt-0 md:block"
                  >
                    {group.label}
                  </li>
                  {group.items.map((item) => {
                    const Icon = item.pageId ? NAV_ICONS[item.pageId] : LayoutGrid;
                    const isCurrent = item.pageId === active.id;
                    const isExternal = !item.pageId;
                    const cleanLabel = item.label.replace(/\s*↗$/, "");
                    return (
                      <li key={item.href} className="shrink-0">
                        <Link
                          href={item.href}
                          aria-current={isCurrent ? "page" : undefined}
                          className={cn(
                            "flex items-center justify-between gap-2 rounded-field px-2.5 py-2 text-sm transition-colors duration-(--dur-fast) hover:bg-hover/70 hover:text-ink touch:py-3",
                            isCurrent
                              ? "bg-hover font-medium text-ink ring-1 ring-inset ring-ink/[0.06] shadow-2xs"
                              : "text-muted"
                          )}
                        >
                          <span className="flex min-w-0 items-center gap-2.5">
                            <Icon size={15} aria-hidden="true" className={cn("shrink-0", isCurrent ? "text-ink" : "text-faint")} />
                            <span className="truncate">{cleanLabel}</span>
                            {isExternal && <ArrowUpRight size={13} aria-hidden="true" className="shrink-0 text-faint" />}
                          </span>
                          {item.pageId === "general" && updateAvailable && (
                            <span className="ml-2 inline-flex shrink-0 items-center rounded-full bg-accent/15 px-1.5 py-0.5 text-[10px] font-semibold text-accent">
                              Update
                            </span>
                          )}
                        </Link>
                      </li>
                    );
                  })}
                </Fragment>
              ))}
            </ul>
          </nav>
        </aside>
        <div className="min-w-0 flex-1 md:overflow-y-auto">
          <main className="mx-auto max-w-3xl space-y-6 px-5 py-7 md:px-10 md:py-8">
            <div className="border-b border-line/60 pb-4">
              <h2 className="text-heading font-semibold tracking-tight">{active.label}</h2>
              <p className="mt-1 text-body text-muted">{active.summary}</p>
            </div>
            <SettingsErrorBoundary key={active.href}>{children}</SettingsErrorBoundary>
          </main>
        </div>
      </div>
    </div>
  );
}

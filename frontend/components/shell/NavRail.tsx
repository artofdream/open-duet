"use client";

import {
  BarChart3,
  Bot,
  CalendarCheck2,
  BookOpen,
  CalendarClock,
  HelpCircle,
  LayoutGrid,
  MoreHorizontal,
  Search,
  Settings,
  ShieldCheck,
  Store,
  UsersRound,
  Workflow,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { openCommandPalette } from "@/components/shell/CommandPalette";
import { Menu, MenuItem, MenuSeparator } from "@/components/ui/Menu";
import { ThemeCycleButton } from "@/components/ui/ThemeToggle";
import { Tooltip } from "@/components/ui/Tooltip";
import { cn } from "@/lib/cn";
import { useT } from "@/lib/use-i18n";
import { useVersionUpdate } from "@/lib/use-version-update";

const RAIL_ITEM =
  "relative flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-xl text-muted transition-colors duration-(--dur-fast) hover:bg-hover/70 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus";
const RAIL_ITEM_ACTIVE =
  "bg-hover text-ink ring-1 ring-inset ring-ink/[0.08] shadow-xs";

const ATTENTION_EVENT = "suparagent:automations-attention";
export const RESET_CHAT_VIEWS_EVENT = "suparagent:reset-chat-views";

export function publishAutomationsAttention(count: number): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<number>(ATTENTION_EVENT, { detail: count }));
  }
}

export function requestResetChatViews(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(RESET_CHAT_VIEWS_EVENT));
  }
}

/** Constant far-left workspace navigation rail rendered across all app views. */
export function NavRail() {
  const t = useT();
  const router = useRouter();
  const pathname = usePathname() ?? "/";
  const searchParams = useSearchParams();
  const { updateAvailable, latestVersion } = useVersionUpdate();
  const [automationsAttention, setAutomationsAttention] = useState(0);

  useEffect(() => {
    const handler = (event: Event) => {
      const next = (event as CustomEvent<number>).detail;
      if (typeof next === "number" && Number.isFinite(next)) {
        setAutomationsAttention(next);
      }
    };
    window.addEventListener(ATTENTION_EVENT, handler);
    return () => window.removeEventListener(ATTENTION_EVENT, handler);
  }, []);

  const view = searchParams.get("view");
  const isTeamMap = pathname.startsWith("/team-map") || view === "team-map";
  const isWorkflows = view === "workflows";
  const isTasks = pathname.startsWith("/tasks") || view === "planner";
  const isAutomations =
    pathname.startsWith("/automations") || view === "routines" || view === "automations";
  const isKnowledge = pathname.startsWith("/knowledge-base");
  const isApps = pathname.startsWith("/apps");
  const isMarketplace = pathname.startsWith("/marketplace");
  const isDocs = pathname.startsWith("/docs");
  const isSettings = pathname.startsWith("/settings");
  const isChat =
    (pathname === "/" || pathname.startsWith("/chat")) &&
    !isTeamMap &&
    !isWorkflows &&
    !isTasks &&
    !isAutomations;

  return (
    <nav
      aria-label="Workspace navigation"
      className="flex h-full w-12 shrink-0 select-none flex-col items-center justify-between gap-2 overflow-y-auto overflow-x-hidden border-r border-line bg-surface py-2.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      <div className="flex flex-col items-center gap-1.5">
        <Tooltip
          side="right"
          content="Agents & Chats"
          description="Browse active chats and switch agents"
        >
          <Link
            href="/chat/"
            onClick={requestResetChatViews}
            aria-label={t("sidebar.agents")}
            aria-current={isChat ? "page" : undefined}
            className={cn(RAIL_ITEM, isChat && RAIL_ITEM_ACTIVE)}
          >
            <Bot size={18} aria-hidden="true" />
          </Link>
        </Tooltip>

        <Tooltip
          side="right"
          content="Team Map"
          description="Departments, live handoffs & coordination map"
        >
          <Link
            href="/team-map/"
            aria-label="Team Map"
            aria-current={isTeamMap ? "page" : undefined}
            className={cn(RAIL_ITEM, isTeamMap && RAIL_ITEM_ACTIVE)}
          >
            <UsersRound size={17} aria-hidden="true" />
          </Link>
        </Tooltip>

        <Tooltip
          side="right"
          content="Workflows"
          description="Design and run multi-step agent pipelines"
        >
          <Link
            href="/chat/?view=workflows"
            aria-label="Workflows"
            aria-current={isWorkflows ? "page" : undefined}
            className={cn(RAIL_ITEM, isWorkflows && RAIL_ITEM_ACTIVE)}
          >
            <Workflow size={17} aria-hidden="true" />
          </Link>
        </Tooltip>

        <Tooltip
          side="right"
          content={t("sidebar.planner")}
          description="Manage planned tasks and scheduled items"
        >
          <Link
            href="/tasks/"
            aria-label={t("sidebar.planner")}
            aria-current={isTasks ? "page" : undefined}
            className={cn(RAIL_ITEM, isTasks && RAIL_ITEM_ACTIVE)}
          >
            <CalendarCheck2 size={17} aria-hidden="true" />
          </Link>
        </Tooltip>

        <Tooltip
          side="right"
          content="Automations"
          description={
            automationsAttention > 0
              ? `${automationsAttention} automation${automationsAttention === 1 ? "" : "s"} need attention`
              : "Scheduled routines, webhooks & triggers"
          }
        >
          <Link
            href="/automations/"
            aria-label={
              automationsAttention > 0
                ? `Automations (${automationsAttention})`
                : "Automations"
            }
            aria-current={isAutomations ? "page" : undefined}
            className={cn(RAIL_ITEM, isAutomations && RAIL_ITEM_ACTIVE)}
          >
            <CalendarClock size={17} aria-hidden="true" />
            {automationsAttention > 0 && (
              <span className="absolute right-1.5 top-1.5 size-2 rounded-full bg-danger ring-2 ring-surface" />
            )}
          </Link>
        </Tooltip>

        <Tooltip
          side="right"
          content="Knowledge base"
          description="What your agents know, and who can read each entry"
        >
          <Link
            href="/knowledge-base/"
            aria-label="Knowledge base"
            aria-current={isKnowledge ? "page" : undefined}
            className={cn(RAIL_ITEM, isKnowledge && RAIL_ITEM_ACTIVE)}
          >
            <BookOpen size={17} aria-hidden="true" />
          </Link>
        </Tooltip>

        <Tooltip
          side="right"
          content={t("sidebar.apps")}
          description="Launch and manage connected workspace apps"
        >
          <Link
            href="/apps/"
            aria-label={t("sidebar.apps")}
            aria-current={isApps ? "page" : undefined}
            className={cn(RAIL_ITEM, isApps && RAIL_ITEM_ACTIVE)}
          >
            <LayoutGrid size={17} aria-hidden="true" />
          </Link>
        </Tooltip>

        <Menu
          side="right"
          align="start"
          tooltip="More tools"
          tooltipDescription="Quick search, usage & approvals"
          tooltipSide="right"
          trigger={
            <button
              type="button"
              aria-label="More tools"
              className={RAIL_ITEM}
            >
              <MoreHorizontal size={17} aria-hidden="true" />
            </button>
          }
        >
          <MenuItem
            icon={<Search size={15} />}
            onSelect={() => {
              if (pathname.startsWith("/chat")) {
                openCommandPalette();
              } else {
                router.push("/chat/");
              }
            }}
          >
            {t("search.label")}
          </MenuItem>
          <MenuSeparator />
          <MenuItem
            icon={<BarChart3 size={15} />}
            onSelect={() => router.push("/chat/?panel=usage")}
          >
            Usage
          </MenuItem>
          <MenuItem
            icon={<ShieldCheck size={15} />}
            onSelect={() => router.push("/settings/approvals/")}
          >
            Approvals
          </MenuItem>
        </Menu>
      </div>

      <div className="flex flex-col items-center gap-1.5 pb-[max(0px,env(safe-area-inset-bottom))]">
        <ThemeCycleButton tooltipSide="right" />

        <Tooltip
          side="right"
          content="Marketplace"
          description="Browse and install plugins, MCP servers & skills"
        >
          <Link
            href="/marketplace/"
            aria-label="Marketplace"
            aria-current={isMarketplace ? "page" : undefined}
            className={cn(RAIL_ITEM, isMarketplace && RAIL_ITEM_ACTIVE)}
          >
            <Store size={17} aria-hidden="true" />
          </Link>
        </Tooltip>

        <Tooltip
          side="right"
          content="Help & Docs"
          description="Guides, keyboard shortcuts & documentation"
        >
          <Link
            href="/docs/"
            aria-label="Help & Docs"
            aria-current={isDocs ? "page" : undefined}
            className={cn(RAIL_ITEM, isDocs && RAIL_ITEM_ACTIVE)}
          >
            <HelpCircle size={17} aria-hidden="true" />
          </Link>
        </Tooltip>

        <Tooltip
          side="right"
          content={t("sidebar.settings")}
          shortcut="Ctrl+,"
          description={
            updateAvailable
              ? `Suparagent ${latestVersion ?? ""} update available`
              : "Preferences, engines, channels & account"
          }
        >
          <Link
            href="/settings/"
            aria-label={t("sidebar.settings")}
            aria-current={isSettings ? "page" : undefined}
            className={cn(RAIL_ITEM, isSettings && RAIL_ITEM_ACTIVE)}
          >
            <Settings size={17} aria-hidden="true" />
            {updateAvailable && (
              <span
                className="absolute right-1.5 top-1.5 size-2 rounded-full bg-accent ring-2 ring-surface"
                aria-hidden="true"
              />
            )}
          </Link>
        </Tooltip>
      </div>
    </nav>
  );
}

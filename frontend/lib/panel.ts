// The right-hand inspector page lives in the address (/chat?thread=3&panel=usage), so a reload
// or a shared link reopens it. No runtime imports, so node tests can load it.

export type Panel = "inbox" | "usage" | "computer" | "skills" | "agent";

export function parsePanel(raw: string | null): Panel | null {
  return raw === "inbox" || raw === "usage" || raw === "computer" || raw === "skills" || raw === "agent"
    ? raw
    : null;
}

// The chat address with the panel set or (null) removed; every other parameter is kept.
export function chatHref(search: string, panel: Panel | null): string {
  const query = new URLSearchParams(search);
  if (panel) query.set("panel", panel);
  else query.delete("panel");
  const text = query.toString();
  return text ? `/chat?${text}` : "/chat";
}

// Match Next.js static export trailing slashes (/chat/) when currently on a trailing-slash route
// so router.push / router.replace never trigger an RSC .txt 404 hard browser reload.
export function chatRouteHref(search: string, panel: Panel | null, pathname?: string | null): string {
  const href = chatHref(search, panel);
  const current = pathname ?? (typeof window !== "undefined" ? window.location.pathname : "");
  if (!current.endsWith("/chat/")) return href;
  return href.startsWith("/chat?") ? `/chat/?${href.slice("/chat?".length)}` : href === "/chat" ? "/chat/" : href;
}

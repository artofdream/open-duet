import { AGENT_APPS, appLabel, type ComposioAccount } from "./connected-apps.ts";

// Bundled apps whose Composio slug reads badly as a label.
const NAMES: Record<string, string> = { twitter: "X (Twitter)" };

// The name shown for a template's one suggested app.
export function templateAppLabel(slug: string): string {
  return AGENT_APPS.find((app) => app.slug === slug)?.label ?? NAMES[slug] ?? appLabel(slug);
}

// The connected accounts of the app that are ready to use.
export function activeAccounts(accounts: ComposioAccount[] | null | undefined, slug: string): ComposioAccount[] {
  return (accounts ?? []).filter((account) => account.toolkit === slug && account.status === "ACTIVE");
}

// What to save on a new agent when the person keeps the template's app: read only, for every account of that app
// already connected. With none connected the app is still saved, with no account: the agent cannot use it yet, and
// its menu says it needs connecting.
export function templateAppGrant(slug: string, accounts: ComposioAccount[] | null | undefined):
  { connector_scopes: Record<string, string>; connector_account_scopes: Record<string, string[]> } {
  return { connector_scopes: { [slug]: "read" }, connector_account_scopes: { [slug]: activeAccounts(accounts, slug).map((account) => account.id) } };
}

export type AgentAppsSummary = { label: string; connected: boolean };

// What the agent's menu says about its apps: the names of the apps it is allowed to use (off ones left out) and
// whether every one has an account selected. Null when it has none, so the menu shows nothing.
export function agentAppsSummary(agent: {
  connector_scopes?: Record<string, string> | null;
  connector_account_scopes?: Record<string, string[]> | null;
}): AgentAppsSummary | null {
  const slugs = Object.entries(agent.connector_scopes ?? {}).filter(([, level]) => level !== "off").map(([slug]) => slug);
  if (slugs.length === 0) return null;
  const names = slugs.map(templateAppLabel);
  const label = names.length <= 2 ? names.join(", ") : `${names.slice(0, 2).join(", ")} +${names.length - 2}`;
  return { label, connected: slugs.every((slug) => (agent.connector_account_scopes?.[slug] ?? []).length > 0) };
}

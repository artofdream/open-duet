export type AgentInspectorSectionId =
  | "overview"
  | "identity"
  | "soul"
  | "skills"
  | "memory"
  | "library"
  | "routines"
  | "access"
  | "model"
  | "permissions"
  | "voice"
  | "history"
  | "usage";

export type AgentInspectorSectionDef = {
  id: AgentInspectorSectionId;
  label: string;
  keywords: string;
};

export const AGENT_INSPECTOR_SECTIONS: readonly AgentInspectorSectionDef[] = [
  { id: "overview", label: "Overview", keywords: "summary checklist status prompt preview quick setup" },
  { id: "identity", label: "Identity", keywords: "name title description avatar role bio" },
  { id: "soul", label: "Soul", keywords: "instructions system prompt personality reply style tone" },
  { id: "skills", label: "Skills", keywords: "skills playbooks recipes commands slash" },
  { id: "memory", label: "Memory", keywords: "notes memory.md recall upkeep compaction" },
  { id: "library", label: "Library", keywords: "library database sql csv tables saved apps files" },
  { id: "routines", label: "Routines", keywords: "routines cron schedules automations recurring runs" },
  { id: "access", label: "Access", keywords: "apps connected gmail calendar workspace folder works on tool scope" },
  { id: "model", label: "Model", keywords: "engine provider model effort fallback helper cache check work" },
  { id: "permissions", label: "Permissions", keywords: "approval mode outbound policy allow rules lead team delegation section" },
  { id: "voice", label: "Voice & alerts", keywords: "voice audio speech speak call sound notifications alerts" },
  { id: "history", label: "History", keywords: "versions revisions snapshots restore audit changelog lessons" },
  { id: "usage", label: "Usage", keywords: "tokens cost spend usage billing stats" },
];

export function agentInspectorSectionMatches(
  section: AgentInspectorSectionDef,
  query: string,
  extraText?: string,
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const hay = `${section.label} ${section.keywords} ${extraText ?? ""}`.toLowerCase();
  return needle.split(/\s+/).every((part) => hay.includes(part));
}

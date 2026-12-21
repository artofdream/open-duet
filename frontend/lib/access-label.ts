// What a pairing code or a paired device may do, in words (docs/AUTH.md). No runtime imports, so node tests can load it.

export type PairingScope = "admin" | "chat" | "files" | "manage" | "mcp" | "mcp_write" | "mcp_manage" | "chrome";

/** The pairing-code choices in the order the Access menu lists them. */
export const PAIRING_CHOICES: { value: PairingScope; label: string }[] = [
  { value: "chat", label: "Chat only" },
  { value: "files", label: "Chat and files (open files the agent made)" },
  { value: "manage", label: "Chat, files and agents (create and edit agents, open files)" },
  { value: "mcp", label: "Outside AI app (MCP, read only)" },
  { value: "mcp_write", label: "Outside AI app (MCP, can send messages)" },
  { value: "mcp_manage", label: "Outside AI app (MCP, manage agents and rooms)" },
  { value: "chrome", label: "Chrome extension (side-panel chat and shared tabs)" },
  { value: "admin", label: "Full access (settings, devices)" },
];

function describe(
  admin: boolean,
  files: boolean,
  manage: boolean,
  mcp = false,
  mcpWrite = false,
  mcpManage = false,
  chrome = false,
): string {
  if (admin) return "full access";
  if (chrome) return "chrome extension and chat";
  if (mcpManage) return "MCP manage agents and rooms";
  if (mcpWrite) return "MCP read and send messages";
  if (mcp) return "MCP read only";
  if (manage) return "chat, files and agents";
  return files ? "chat and files" : "chat only";
}

/** Short form for a code just created, for example "Chat and files". */
export function codeAccess(scope: PairingScope): string {
  const text = describe(
    scope === "admin",
    scope === "files",
    scope === "manage",
    scope === "mcp",
    scope === "mcp_write",
    scope === "mcp_manage",
    scope === "chrome",
  );
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** For a device or browser row, from the scopes the server reports. */
export function deviceAccess(scopes: string[]): string {
  return describe(
    scopes.includes("admin"),
    scopes.includes("files"),
    scopes.includes("manage"),
    scopes.includes("mcp"),
    scopes.includes("mcp_write"),
    scopes.includes("mcp_manage"),
    scopes.includes("chrome"),
  );
}

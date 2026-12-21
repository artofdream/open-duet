// A tool call in plain words, for the Simple interface: "Read a file", "Fetch emails · Gmail". The tool's own name and
// command stay in the details and in Advanced mode.

const PLAIN: Record<string, string> = {
  bash: "Run a command", shell: "Run a command", terminal: "Run a command", run_command: "Run a command", exec: "Run a command",
  read: "Read a file", read_file: "Read a file", view: "Read a file",
  write: "Write a file", create_file: "Write a file",
  edit: "Edit a file", multiedit: "Edit a file", str_replace: "Edit a file", apply_patch: "Edit a file",
  grep: "Search files", glob: "Search files", find: "Search files", ls: "Look through files",
  websearch: "Search the web", web_search: "Search the web", webfetch: "Open a web page", web_fetch: "Open a web page",
  todowrite: "Update the plan", update_plan: "Update the plan", task: "Ask a helper", agent: "Ask a helper",
};

const APPS: Record<string, string> = { gmail: "Gmail", googlecalendar: "Google Calendar", github: "GitHub", muapi: "MuAPI" };

function sentence(words: string): string {
  const flat = words.replace(/_/g, " ").replace(/\s+/g, " ").trim();
  return flat ? flat[0].toUpperCase() + flat.slice(1) : flat;
}

export function plainStepLabel(name: string): string {
  const bare = name.replace(/^mcp__.+?__(?=.)/, "");
  const known = PLAIN[bare.toLowerCase()];
  if (known) return known;
  const app = Object.keys(APPS).find((key) => bare.toLowerCase().startsWith(`${key}_`));
  if (app) return `${sentence(bare.slice(app.length + 1))} · ${APPS[app]}`;
  return sentence(bare);
}

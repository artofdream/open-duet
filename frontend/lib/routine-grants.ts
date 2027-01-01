import { LABEL_TOOL, MARK_TOOL } from "./shadow-grants.ts";

// Shared safe routine app-grant inventory used across both Automation and Workspace Routine editors.
export type RoutineToolGroup = {
  app: string;
  label: string;
  tools: readonly (readonly [string, string])[];
  writes: readonly (readonly [string, string])[];
};

export const ROUTINE_APP_TOOL_GROUPS: readonly RoutineToolGroup[] = [
  {
    app: "github",
    label: "GitHub",
    tools: [
      ["github_get_authenticated_user", "View account profile"],
      ["github_list_my_repositories", "List repositories"],
      ["github_list_issues", "List repository issues"],
      ["github_get_issue", "Read an issue"],
      ["github_list_issue_comments", "Read issue comments"],
      ["github_list_pull_requests", "List pull requests"],
      ["github_get_pull_request", "Read a pull request"],
      ["github_list_pull_request_files", "List pull request files"],
      ["github_list_pull_request_reviews", "Read pull request reviews"],
      ["github_list_pull_request_review_comments", "Read inline review comments"],
      ["github_list_commits", "List commits"],
      ["github_list_branches", "List branches"],
      ["github_get_file", "Read repository files"],
      ["github_search_code", "Search repository code"],
      ["github_search_issues", "Search issues and pull requests"],
      ["github_list_workflow_runs", "List workflow runs"],
    ],
    writes: [
      ["github_fork_repository", "Fork a public repository"],
      ["github_create_branch", "Create a campaign/ branch"],
      ["github_commit_file", "Commit one file to a campaign/ branch"],
      ["github_create_pull_request", "Open a pull request from a campaign/ branch (cannot merge)"],
    ],
  },
  {
    app: "gmail",
    label: "Gmail",
    tools: [
      ["gmail_fetch_emails", "Search messages"],
      ["gmail_fetch_message", "Read a message"],
      ["gmail_fetch_thread", "Read a thread"],
      ["gmail_get_profile", "View account profile"],
    ],
    writes: [
      ["gmail_send_email", "Send one plain-text email to one recipient"],
      ["gmail_prepare_checked_reply", "Draft one reply to a checked message (requires message and profile reads from the same account; no other writes)"],
    ],
  },
  {
    app: "googlecalendar",
    label: "Google Calendar",
    tools: [
      ["googlecalendar_list_calendars", "List calendars"],
      ["googlecalendar_list_events", "List events"],
    ],
    writes: [],
  },
  {
    app: "googleads",
    label: "Google Ads",
    tools: [["googleads_search", "Run a read-only report query"]],
    writes: [],
  },
  {
    app: "metaads",
    label: "Meta Ads",
    tools: [
      ["metaads_get_ad_accounts", "List ad accounts"],
      ["metaads_list_campaigns", "List campaigns"],
      ["metaads_get_insights", "Read performance insights"],
    ],
    writes: [],
  },
  {
    app: "google_search_console",
    label: "Google Search Console",
    tools: [
      ["searchconsole_list_sites", "List your properties"],
      ["searchconsole_list_sitemaps", "List a property's sitemaps"],
      ["searchconsole_query", "Read search clicks, queries and pages"],
      ["searchconsole_inspect_url", "Check how Google sees one URL"],
    ],
    writes: [],
  },
  {
    app: "google_analytics",
    label: "Google Analytics",
    tools: [
      ["analytics_list_properties", "List your properties"],
      ["analytics_run_report", "Run a traffic report"],
    ],
    writes: [],
  },
];

export const ROUTINE_APP_TOOL_NAMES = new Set<string>([
  ...ROUTINE_APP_TOOL_GROUPS.flatMap((group) => [...group.tools, ...group.writes].map(([tool]) => tool)),
  MARK_TOOL,
  LABEL_TOOL,
]);

import type { AgentDraft, ApprovalMode } from "./api";
import type { AgentTemplate } from "./templates";

// The five approval modes, as the three plain choices of the two-step flow. The others (Approve for me, Plan only)
// stay in the full form.
export type AccessChoice = { value: ApprovalMode; label: string; description: string; recommended?: boolean };

export const ACCESS_CHOICES: AccessChoice[] = [
  { value: "ask", label: "Ask me first", description: "Reads freely. Asks before changing files or running commands.", recommended: true },
  { value: "accept_edits", label: "Edit files", description: "Changes files on its own. Still asks before running commands." },
  { value: "full_access", label: "Full access", description: "Acts without asking. Best for trusted, repeatable tasks. Dangerous commands, connected apps and sign-ins still ask you." },
];

// What a person may pick: only the owner can loosen approvals, and Full access needs an engine that supports it.
export function accessChoicesFor(provider: string | null | undefined, admin: boolean): AccessChoice[] {
  if (!admin) return ACCESS_CHOICES.filter((choice) => choice.value === "ask");
  return ACCESS_CHOICES.filter((choice) => choice.value !== "full_access" || provider === "claude" || provider === "codex");
}

export type WizardFields = { name: string; title: string; description: string; instructions: string; approval_mode: ApprovalMode };

// The starting fields of step 2 from a draft the model wrote.
export function fieldsFromDraft(draft: Pick<AgentDraft, "name" | "title" | "instructions">, description: string): WizardFields {
  return { name: draft.name, title: draft.title, description: description.trim(), instructions: draft.instructions, approval_mode: "ask" };
}

// When the draft call fails, step 2 still opens: the sentence becomes the instructions to edit.
export function fallbackFields(description: string): WizardFields {
  const text = description.trim();
  return { name: "New agent", title: "", description: text, instructions: text ? `You help with this job: ${text}` : "", approval_mode: "ask" };
}

// The templates offered on step 1: every one that can be added, the most widely useful first (a chosen order, not
// usage figures). One is picked here, so there is no cap; a cap hid the later ones. One not listed goes to the end.
export const WIZARD_ORDER = [
  "engineering-coding",
  "support-customer-satisfaction",
  "sales-sales",
  "marketing-seo",
  "marketing-social-media",
  "assistant-web",
  "growth-gtm-engineer",
  "marketing-ad-manager",
  "marketing-motion-graphics",
];
export function wizardTemplates(templates: AgentTemplate[]): AgentTemplate[] {
  const rank = (template: AgentTemplate) => { const at = WIZARD_ORDER.indexOf(template.id); return at < 0 ? WIZARD_ORDER.length : at; };
  return templates.filter((template) => template.available).sort((a, b) => rank(a) - rank(b));
}

// An approval mode the flow does not offer (for example from a saved default) is shown as the safe choice.
export function accessValue(mode: ApprovalMode, choices: AccessChoice[]): ApprovalMode {
  return choices.some((choice) => choice.value === mode) ? mode : "ask";
}

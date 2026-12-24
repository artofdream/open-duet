// The "Allow drafts" card (an agent asked, with request_setting_change or support_request_setting, to save reply drafts in Gmail) and the
// Tickets chat box's use of it, apart from the components. The card changes nothing by itself: the owner's click calls the owner-only
// route (api.allowGmailDrafts), which raises only this agent's Gmail level.
import { parseSettingRequest } from "./app-connection.ts";

export const DRAFTS_SETTING = "gmail_drafts";
export const draftsOfferTitle = (agentName: string): string => `${agentName.trim() || "This agent"} wants to save reply drafts in Gmail.`;
export const DRAFTS_OFFER = "It can create drafts only: it never sends mail and never changes, labels, archives or deletes anything.";
export const DRAFTS_OTHER_NOTE = "Any other Gmail action it asks for still needs your approval first. You can switch this off in the agent's Connected apps.";
export const DRAFTS_ALLOW = "Allow drafts";
export const DRAFTS_DECLINE = "Not now";
export const draftsDoneText = (continued: boolean): string => `Drafts are allowed.${continued ? " The agent was asked to continue." : ""}`;
export const DRAFTS_DECLINED_TEXT = "Drafts stay off. The agent will show the reply here instead.";

// The text sent when the owner presses "Not now": the agent must not ask again for this request and shows the reply in chat.
export const DRAFTS_DECLINE_MESSAGE = "Not now: do not save a draft. Show me the reply here in chat instead.";

export type DraftsRequest = { requestId: string; agentId: number; agentName: string; reason: string };

// The newest pending "Allow drafts" request among a thread's stored events, as the transcript reducer reads it (the same parser).
export function draftsRequestOf(event: { type: string; data: Record<string, unknown> }): DraftsRequest | null {
  if (event.type !== "setting.requested") return null;
  const request = parseSettingRequest(event.data);
  return request && request.setting === DRAFTS_SETTING ? { requestId: request.requestId, agentId: request.agentId, agentName: request.agentName, reason: request.reason } : null;
}

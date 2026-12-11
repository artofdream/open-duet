// Check-backs: a time an agent chose to come back to a conversation (BL-181). The chat card, its status text and the
// one call the card makes.
import { request } from "./api.ts";

// The words on the card for each state. `when` is the due time already written for the person's own clock.
export function checkBackHeading(status: string, when: string): string {
  switch (status) {
    case "fired": return "Came back to this conversation";
    case "cancelled": return "Check-back cancelled";
    case "missed": return "Missed check-back";
    default: return when ? `Will check back ${when}` : "Will check back";
  }
}

// The due time as the person's clock shows it: "Tue 3 Dec, 09:00". An unreadable value gives an empty string.
export function checkBackWhen(iso: string, locale?: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  return date.toLocaleString(locale, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

// Only a waiting check-back can be cancelled.
export const canCancelCheckBack = (status: string): boolean => status === "pending";

export const cancelCheckBack = (id: string) =>
  request<{ check_back: { id: string; status: string } }>(`/check-backs/${encodeURIComponent(id)}/cancel`, { method: "POST" })
    .then((r) => r.check_back);

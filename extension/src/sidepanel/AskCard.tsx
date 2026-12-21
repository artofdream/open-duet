import React from "react";
import type { AskChoice, PendingAsk } from "../chrome/messages";

export function AskCard({
  ask,
  onAnswer,
}: {
  ask: PendingAsk;
  onAnswer: (askId: string, choice: AskChoice) => void;
}) {
  const kindLabel: Record<PendingAsk["kind"], string> = {
    site: "Site access",
    password: "Password entry",
    payment: "Card / sensitive field",
    download: "File download",
    "sign-in": "Sign-in / OAuth consent",
  };

  return (
    <div style={{ border: "1px solid #f59e0b", borderRadius: 8, padding: 12, marginBottom: 10, background: "#fffbeb" }}>
      <div style={{ fontSize: 12, fontWeight: 600, color: "#b45309", marginBottom: 4 }}>
        {kindLabel[ask.kind]} · {ask.origin}
      </div>
      <div style={{ fontSize: 13, marginBottom: 10 }}>{ask.summary}</div>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        <button type="button" onClick={() => onAnswer(ask.askId, "once")}>
          Allow once
        </button>
        {ask.allowAlways && (
          <button type="button" onClick={() => onAnswer(ask.askId, "always")}>
            Always for {ask.origin}
          </button>
        )}
        <button type="button" onClick={() => onAnswer(ask.askId, "deny")}>
          Deny
        </button>
      </div>
    </div>
  );
}

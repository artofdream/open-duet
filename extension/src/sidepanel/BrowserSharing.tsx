import React from "react";
import type { AskChoice, PendingAsk } from "../chrome/messages";
import { AskCard } from "./AskCard";

export function BrowserSharing({
  connected,
  sharing,
  asks,
  onToggleSharing,
  onAnswerAsk,
}: {
  connected: boolean;
  sharing: boolean;
  asks: PendingAsk[];
  onToggleSharing: (next: boolean) => void;
  onAnswerAsk: (askId: string, choice: AskChoice) => void;
}) {
  return (
    <div style={{ borderBottom: "1px solid #e5e7eb", padding: "8px 12px" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <div style={{ fontSize: 12 }}>
          <strong>My Chrome</strong> · {connected ? "Connected" : "Reconnecting"}
        </div>
        <label style={{ fontSize: 12, display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={sharing}
            onChange={(e) => onToggleSharing(e.target.checked)}
          />
          Share tabs
        </label>
      </div>
      <p style={{ margin: "6px 0 0", color: "#6b7280", fontSize: 11, lineHeight: 1.4 }}>
        While sharing is on, sanitized tab URLs and titles go to your chosen server. Page content and browser actions are available only for agent browser tasks and follow site approvals.
      </p>
      {asks.length > 0 && (
        <div style={{ marginTop: 8 }}>
          {asks.map((ask) => (
            <AskCard key={ask.askId} ask={ask} onAnswer={onAnswerAsk} />
          ))}
        </div>
      )}
    </div>
  );
}

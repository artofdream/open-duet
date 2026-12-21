import React from "react";

export function SettingsScreen({
  serverUrl,
  deviceLabel,
  sharing,
  allowedOrigins,
  onToggleSharing,
  onRemoveOrigin,
  onSignOut,
}: {
  serverUrl: string;
  deviceLabel: string | null;
  sharing: boolean;
  allowedOrigins: string[];
  onToggleSharing: (next: boolean) => void;
  onRemoveOrigin: (origin: string) => void;
  onSignOut: () => void;
}) {
  return (
    <div style={{ padding: 12, fontSize: 13 }}>
      <h3 style={{ margin: "0 0 8px" }}>Extension settings</h3>
      <p style={{ margin: "4px 0", color: "#4b5563" }}>
        Server: <code>{serverUrl}</code>
      </p>
      {deviceLabel && (
        <p style={{ margin: "4px 0", color: "#4b5563" }}>Device: {deviceLabel}</p>
      )}
      <label style={{ display: "flex", alignItems: "center", gap: 8, margin: "12px 0" }}>
        <input type="checkbox" checked={sharing} onChange={(e) => onToggleSharing(e.target.checked)} />
        Share open http(s) Chrome tabs with agents
      </label>
      <p style={{ margin: "-6px 0 12px", color: "#6b7280", fontSize: 11, lineHeight: 1.4 }}>
        When enabled, sanitized tab URLs and titles are sent to your chosen server. Query strings, fragments, and embedded credentials are removed. Page content and browser actions are limited to agent browser tasks and follow site approvals.
      </p>

      <h4 style={{ margin: "16px 0 6px" }}>Always-allowed sites</h4>
      {allowedOrigins.length === 0 ? (
        <p style={{ color: "#6b7280", fontSize: 12 }}>No sites allowed permanently.</p>
      ) : (
        <ul style={{ paddingLeft: 16, margin: "4px 0 12px" }}>
          {allowedOrigins.map((origin) => (
            <li key={origin} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
              <code>{origin}</code>
              <button type="button" onClick={() => onRemoveOrigin(origin)}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}

      <button type="button" onClick={onSignOut} style={{ marginTop: 12 }}>
        Sign out & revoke device
      </button>
    </div>
  );
}

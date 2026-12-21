import React, { useEffect, useRef, useState } from "react";
import { CONTRACT_VERSION, PANEL_PORT_NAME, type AskChoice, type PendingAsk } from "../chrome/messages";
import {
  clearAuthState,
  isSharingEnabled,
  loadAllowedOrigins,
  loadAuthState,
  removeAllowedOrigin,
  saveAuthState,
} from "../chrome/storage";
import { BrowserSharing } from "./BrowserSharing";
import { ChatScreen } from "./ChatScreen";
import { SettingsScreen } from "./SettingsScreen";
import { normalizeServerUrl, serverPermissionPattern } from "../chrome/server";

export function App() {
  const [serverUrl, setServerUrl] = useState("http://127.0.0.1:8000");
  const [pairingCode, setPairingCode] = useState("");
  const [token, setToken] = useState<string | null>(null);
  const [deviceLabel, setDeviceLabel] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [allowedOrigins, setAllowedOrigins] = useState<string[]>([]);
  const [asks, setAsks] = useState<PendingAsk[]>([]);
  const [tab, setTab] = useState<"chat" | "settings">("chat");
  const [pairError, setPairError] = useState<string | null>(null);
  const portRef = useRef<chrome.runtime.Port | null>(null);

  useEffect(() => {
    void (async () => {
      const auth = await loadAuthState();
      if (auth.serverUrl) setServerUrl(auth.serverUrl);
      setToken(auth.token);
      setDeviceLabel(auth.deviceLabel);
      setSharing(await isSharingEnabled());
      setAllowedOrigins(await loadAllowedOrigins());
    })();

    if (typeof chrome !== "undefined" && chrome.runtime?.connect) {
      const port = chrome.runtime.connect({ name: PANEL_PORT_NAME });
      portRef.current = port;
      port.onMessage.addListener((msg) => {
        if (msg?.type === "status") {
          setConnected(Boolean(msg.connected));
        } else if (msg?.type === "ask" && msg.ask) {
          setAsks((prev) => [...prev.filter((a) => a.askId !== msg.ask.askId), msg.ask as PendingAsk]);
        } else if (msg?.type === "signed-out") {
          setToken(null);
          setConnected(false);
          setSharing(false);
        }
      });
      return () => port.disconnect();
    }
  }, []);

  const pairDevice = async (e: React.FormEvent) => {
    e.preventDefault();
    setPairError(null);
    let parsedUrl: URL;
    try {
      parsedUrl = normalizeServerUrl(serverUrl);
    } catch (error) {
      setPairError(error instanceof Error ? error.message : "Enter a valid server URL.");
      return;
    }
    const cleanUrl = parsedUrl.toString().replace(/\/$/, "");
    try {
      const granted = await chrome.permissions.request({ origins: [serverPermissionPattern(parsedUrl)] });
      if (!granted) {
        setPairError("Allow access to this server in Chrome to connect the extension.");
        return;
      }
      const verRes = await fetch(`${cleanUrl}/api/v1/version`);
      if (verRes.ok) {
        const ver = await verRes.json();
        if (ver?.capabilities?.chrome && ver.capabilities.chrome !== CONTRACT_VERSION) {
          setPairError(`Incompatible server Chrome contract: ${ver.capabilities.chrome}`);
          return;
        }
      }
      const res = await fetch(`${cleanUrl}/api/v1/auth/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: pairingCode.trim(), label: "Chrome extension" }),
      });
      if (!res.ok) {
        setPairError("Pairing failed. Check the server URL and 8-character Chrome extension code.");
        return;
      }
      const body = await res.json();
      await saveAuthState({ serverUrl: cleanUrl, token: body.token, deviceLabel: body.session?.label || "Chrome extension" });
      setToken(body.token);
      setDeviceLabel(body.session?.label || "Chrome extension");
      setPairingCode("");
      portRef.current?.postMessage({ type: "reconnect" });
    } catch {
      setPairError("Could not reach server.");
    }
  };

  const toggleSharing = (next: boolean) => {
    setSharing(next);
    portRef.current?.postMessage({ type: "set-sharing", enabled: next });
  };

  const answerAsk = (askId: string, choice: AskChoice) => {
    setAsks((prev) => prev.filter((a) => a.askId !== askId));
    portRef.current?.postMessage({ type: "ask-response", askId, choice });
    if (choice === "always") {
      void loadAllowedOrigins().then(setAllowedOrigins);
    }
  };

  const signOut = async () => {
    const auth = await loadAuthState();
    if (auth.serverUrl && auth.token) {
      await fetch(`${auth.serverUrl.replace(/\/+$/, "")}/api/v1/auth/logout`, {
        method: "POST",
        headers: { Authorization: `Bearer ${auth.token}` },
      }).catch(() => {});
    }
    await clearAuthState();
    setToken(null);
    setConnected(false);
    setSharing(false);
    portRef.current?.postMessage({ type: "reconnect" });
  };

  if (!token) {
    return (
      <form onSubmit={(e) => void pairDevice(e)} style={{ padding: 16, fontFamily: "system-ui, sans-serif", fontSize: 13 }}>
        <h2 style={{ margin: "0 0 8px", fontSize: 16 }}>Connect Chrome extension</h2>
        <p style={{ color: "#4b5563", margin: "0 0 12px" }}>
          In Settings → Devices, create a <strong>Chrome extension</strong> pairing code and paste it below.
        </p>
        {pairError && <div style={{ color: "#dc2626", marginBottom: 8 }}>{pairError}</div>}
        <label style={{ display: "block", marginBottom: 8 }}>
          Server URL
          <input value={serverUrl} onChange={(e) => setServerUrl(e.target.value)} style={{ width: "100%", padding: 6 }} />
        </label>
        <label style={{ display: "block", marginBottom: 12 }}>
          Pairing code
          <input value={pairingCode} onChange={(e) => setPairingCode(e.target.value)} placeholder="XXXX-XXXX" style={{ width: "100%", padding: 6 }} />
        </label>
        <button type="submit">Pair Chrome extension</button>
      </form>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100vh", fontFamily: "system-ui, sans-serif" }}>
      <div style={{ display: "flex", borderBottom: "1px solid #e5e7eb", padding: "6px 12px", gap: 8 }}>
        <button type="button" onClick={() => setTab("chat")} style={{ fontWeight: tab === "chat" ? 700 : 400 }}>
          Chat
        </button>
        <button type="button" onClick={() => setTab("settings")} style={{ fontWeight: tab === "settings" ? 700 : 400 }}>
          Settings
        </button>
      </div>
      <BrowserSharing
        connected={connected}
        sharing={sharing}
        asks={asks}
        onToggleSharing={toggleSharing}
        onAnswerAsk={answerAsk}
      />
      <div style={{ flex: 1, minHeight: 0, overflow: "auto" }}>
        {tab === "chat" ? (
          <ChatScreen serverUrl={serverUrl} token={token} />
        ) : (
          <SettingsScreen
            serverUrl={serverUrl}
            deviceLabel={deviceLabel}
            sharing={sharing}
            allowedOrigins={allowedOrigins}
            onToggleSharing={toggleSharing}
            onRemoveOrigin={(origin) => void removeAllowedOrigin(origin).then(setAllowedOrigins)}
            onSignOut={() => void signOut()}
          />
        )}
      </div>
    </div>
  );
}

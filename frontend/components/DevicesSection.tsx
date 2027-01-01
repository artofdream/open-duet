"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { API_BASE, ApiError } from "@/lib/api";
import { appPairLink, appServerOrigin } from "@/lib/app-link";
import { auth } from "@/lib/auth";
import { encodeQr, qrSvgPath } from "@/lib/qr";
import { codeAccess, deviceAccess, PAIRING_CHOICES, type PairingScope } from "@/lib/access-label";
import type { Device, PairingCode, PhoneAccess } from "@/lib/session";
import { useSession } from "./AuthGate";
import { Button } from "@/components/ui/Button";
import { Input, Select } from "@/components/ui/Input";
import { Banner } from "@/components/ui/Banner";
import { SkeletonList } from "@/components/ui/Skeleton";
import { EmptyState } from "@/components/ui/EmptyState";


function when(iso: string): string {
  return new Date(iso).toLocaleString();
}

function QrCode({ text, label = "Pairing QR code", testId = "pairing-qr" }: { text: string; label?: string; testId?: string }) {
  const qr = useMemo(() => {
    const matrix = encodeQr(text);
    return matrix ? qrSvgPath(matrix) : null;
  }, [text]);
  if (!qr) return null;
  return (
    <svg role="img" aria-label={label} viewBox={`0 0 ${qr.size} ${qr.size}`} width={192} height={192}
      shapeRendering="crispEdges" className="rounded bg-white" data-testid={testId}>
      <rect width={qr.size} height={qr.size} fill="#fff" />
      <path d={qr.path} fill="#000" />
    </svg>
  );
}

function OpenCode({ code, onDone }: { code: PairingCode; onDone: () => void }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const left = Math.max(0, Math.round((new Date(code.expires_at).getTime() - now) / 1000));
  const origin = appServerOrigin(window.location.origin, API_BASE);
  const link = `${window.location.origin}/pair#code=${encodeURIComponent(code.display_code)}`;
  const appLink = appPairLink(origin, code.display_code);
  const isMcp = code.scope === "mcp" || code.scope === "mcp_write" || code.scope === "mcp_manage";
  const isChrome = code.scope === "chrome";
  return (
    <div className="space-y-3 rounded-md border border-line p-4" aria-live="polite">
      {left > 0 ? (
        <>
          {isMcp ? (
            <div className="space-y-2" data-testid="mcp-pairing">
              <p className="text-sm">Exchange this one-time code for an MCP device token ({codeAccess(code.scope)}), then add the server URL <span className="font-mono text-xs">{origin}/api/v1/mcp</span> to Claude Code, Cursor or Codex:</p>
              <p className="font-mono text-2xl font-semibold tracking-widest" data-testid="pairing-code">{code.display_code}</p>
              <p className="text-xs text-muted">{codeAccess(code.scope)} · works once · {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")} left</p>
              <pre className="overflow-x-auto rounded bg-inset p-2 font-mono text-xs">{`# 1. Exchange code once for TOKEN\ncurl -s -X POST ${origin}/api/v1/auth/pair -H "Content-Type: application/json" -d '{"code":"${code.display_code}","label":"MCP Client"}'\n# 2. Claude Code:\nclaude mcp add --transport http suparagent ${origin}/api/v1/mcp --header "Authorization: Bearer $TOKEN"`}</pre>
            </div>
          ) : isChrome ? (
            <div className="space-y-2" data-testid="chrome-pairing">
              <p className="text-sm">Open the <strong>Suparagent Side Panel</strong> Chrome extension, enter <span className="font-mono text-xs">{origin}</span> and this pairing code:</p>
              <p className="font-mono text-2xl font-semibold tracking-widest" data-testid="pairing-code">{code.display_code}</p>
              <p className="text-xs text-muted">{codeAccess(code.scope)} · works once · {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")} left</p>
            </div>
          ) : (
            <>
              <p className="text-sm">On the other device, scan the code or open <span className="break-all font-mono text-xs">{link}</span></p>
              <div className="flex flex-wrap items-center gap-4">
                <QrCode text={link} />
                <div>
                  <p className="font-mono text-2xl font-semibold tracking-widest" data-testid="pairing-code">{code.display_code}</p>
                  <p className="text-xs text-muted">{codeAccess(code.scope)} · works once · {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")} left</p>
                </div>
              </div>
              {code.scope !== "admin" ? (
                <div className="space-y-2" data-testid="app-pairing">
                  <p className="text-sm">In the phone app, scan this code instead, or open <span className="break-all font-mono text-xs">{appLink}</span></p>
                  <QrCode text={appLink} label="Phone app pairing QR code" testId="app-pairing-qr" />
                </div>
              ) : (
                <p className="text-xs text-muted">The phone app does not accept a Full access code. Create a Chat only, Chat and files, or Chat, files and agents code to pair the app.</p>
              )}
            </>
          )}
        </>
      ) : (
        <p className="text-sm text-muted">That code has expired.</p>
      )}
      <Button type="button" onClick={onDone}>Done</Button>
    </div>
  );
}

// The desktop app has no address a phone can open in a browser: it pairs the phone app only.
const PHONE_SCOPES: PairingScope[] = ["chat", "files", "manage"];

function PhoneCode({ code, server, onDone }: { code: PairingCode; server: string; onDone: () => void }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const left = Math.max(0, Math.round((new Date(code.expires_at).getTime() - now) / 1000));
  return (
    <div className="space-y-3 rounded-md border border-line p-4" aria-live="polite">
      {left > 0 ? (
        <>
          <p className="text-sm">In the phone app, scan this code, or type the address <span className="break-all font-mono text-xs">{server}</span> and the pairing code.</p>
          <div className="flex flex-wrap items-center gap-4">
            <QrCode text={appPairLink(server, code.display_code)} label="Phone app pairing QR code" testId="app-pairing-qr" />
            <div>
              <p className="font-mono text-2xl font-semibold tracking-widest" data-testid="pairing-code">{code.display_code}</p>
              <p className="text-xs text-muted">{codeAccess(code.scope)} · works once · {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")} left</p>
            </div>
          </div>
        </>
      ) : (
        <p className="text-sm text-muted">That code has expired.</p>
      )}
      <Button type="button" onClick={onDone}>Done</Button>
    </div>
  );
}

const REMOTE_PROBLEMS = {
  port_unavailable: "Another program is using a port that away-from-home access needs.",
  tailscale_missing: "Tailscale was not found. Install it on this computer and on the phone, and sign in to both.",
  tailscale_signed_out: "Tailscale is not connected. Open it on this computer and sign in.",
  tailscale_failed: "Tailscale could not serve the address. Check that HTTPS certificates are turned on in your Tailscale admin console (DNS page).",
};

const RELAY_PROBLEMS = {
  relay_signed_out: "Sign in to your app account to use the relay.",
  relay_unreachable: "Could not reach the relay. It will keep trying.",
};

type PhoneChange = Parameters<typeof auth.setPhoneAccess>[0];

function PhoneSwitch({ phone, busy, onChange }: { phone: PhoneAccess; busy: boolean; onChange: (changes: PhoneChange) => void }) {
  return (
    <div className="space-y-2" data-testid="phone-access">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="text-sm font-medium">Phone access is {phone.enabled ? "on" : "off"}</p>
          <p className="text-xs text-muted">Lets the Suparagent phone app reach this computer over your local network.</p>
        </div>
        <Button type="button" disabled={busy} onClick={() => onChange({ enabled: !phone.enabled })}>
          {phone.enabled ? "Turn off phone access" : "Turn on phone access"}
        </Button>
      </div>
      {phone.error === "no_network" && <Banner tone="danger">No local network was found. Connect this computer to Wi-Fi or Ethernet, then reopen this page. A VPN can also hide the network.</Banner>}
      {phone.error === "port_unavailable" && <Banner tone="danger">Another program is using the port phone access needs. Close it, then turn phone access off and on.</Banner>}
      {phone.url && (
        <p className="text-xs text-muted">
          Listening at <span className="font-mono">{phone.url}</span>. This connection is not encrypted, so use a network you trust. Keep this app open. A paired phone can send messages to your agents and allow the actions they ask to run on this computer.
        </p>
      )}
      {phone.enabled && (
        <div className="space-y-2">
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={phone.keep_awake} disabled={busy} onChange={(e) => onChange({ keep_awake: e.target.checked })} />
            <span>Keep this computer awake<span className="block text-xs text-muted">Stops it going to sleep by itself. The screen can still turn off, and closing a laptop lid still sleeps it.</span></span>
          </label>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={phone.remote} disabled={busy} onChange={(e) => onChange({ remote: e.target.checked })} />
            <span>Use it away from home with Tailscale<span className="block text-xs text-muted">Adds an encrypted address that only devices on your Tailscale network can reach.</span></span>
          </label>
          {phone.remote_error && <Banner tone="danger">{REMOTE_PROBLEMS[phone.remote_error]}</Banner>}
          {phone.remote_url && <p className="text-xs text-muted">Away-from-home address: <span className="break-all font-mono">{phone.remote_url}</span>. New pairing codes use it, so the phone needs Tailscale turned on.</p>}
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={phone.relay} disabled={busy} onChange={(e) => onChange({ relay: e.target.checked })} />
            <span>Use it from anywhere through the Suparagent relay<span className="block text-xs text-muted">Nothing to set up. Messages and files pass through suparagent.ai, which can read them in transit and does not store them.</span></span>
          </label>
          {phone.relay_error && <Banner tone="danger">{RELAY_PROBLEMS[phone.relay_error]}</Banner>}
          {phone.relay && !phone.relay_url && !phone.relay_error && <p className="text-xs text-muted">Connecting to the relay…</p>}
          {phone.relay_url && <p className="text-xs text-muted">Relay address: <span className="break-all font-mono">{phone.relay_url}</span>{phone.remote_url ? "" : ". New pairing codes use it."}</p>}
        </div>
      )}
    </div>
  );
}

// Signed-in browsers and paired devices: pair a new one, see and revoke them (docs/AUTH.md).
export function DevicesSection() {
  const { session } = useSession();
  const router = useRouter();
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scope, setScope] = useState<PairingScope>("chat");
  const [label, setLabel] = useState("");
  const [code, setCode] = useState<PairingCode | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<number | null>(null);

  const desktop = session?.kind === "desktop";
  const admin = session !== null && session.scopes.includes("admin");
  const [phone, setPhone] = useState<PhoneAccess | null>(null);
  // An address that also works away from home wins; of the two, Tailscale keeps traffic between your own devices.
  const phoneUrl = phone?.remote_url ?? phone?.relay_url ?? phone?.url;

  useEffect(() => {
    if (desktop) auth.phoneAccess().then(setPhone, () => setError("Could not check phone access."));
  }, [desktop]);

  const connecting = phone?.relay && phone.enabled && !phone.relay_url;
  useEffect(() => {
    if (!connecting) return;
    const timer = setInterval(() => void auth.phoneAccess().then(setPhone, () => {}), 2000);
    return () => clearInterval(timer);
  }, [connecting]);

  const switchPhone = async (changes: PhoneChange) => {
    setBusy(true);
    setError(null);
    setCode(null);
    try {
      setPhone(await auth.setPhoneAccess(changes));
    } catch (err) {
      setError(err instanceof ApiError ? `Could not change phone access. ${err.message}` : "Could not change phone access.");
    } finally {
      setBusy(false);
    }
  };

  const load = useCallback(async () => {
    try {
      setDevices(await auth.devices());
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? `Could not load devices. ${err.message}` : "Could not load devices.");
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (admin) void load();
  }, [admin, load]);

  if (!session) return null;

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      setCode(await auth.createPairingCode(scope, label));
      setLabel("");
    } catch (err) {
      setError(err instanceof ApiError ? `Could not create a pairing code. ${err.message}` : "Could not create a pairing code.");
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (device: Device) => {
    if (confirming !== device.id) {
      setConfirming(device.id);
      return;
    }
    setConfirming(null);
    setBusy(true);
    try {
      await auth.revokeDevice(device.id);
      if (device.current) {
        router.replace("/login/");
        return;
      }
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? `Could not revoke that device. ${err.message}` : "Could not revoke that device.");
    } finally {
      setBusy(false);
    }
  };

  const signOut = async () => {
    try { await auth.logout(); } finally { router.replace("/login/"); }
  };

  return (
    <section className="space-y-4 rounded-card border border-line bg-raised p-5 shadow-card" aria-labelledby="devices-heading">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="devices-heading" className="font-semibold">Devices</h3>
        {session.kind === "browser" && <Button type="button" onClick={signOut}>Sign out</Button>}
      </div>
      {phone && <PhoneSwitch phone={phone} busy={busy} onChange={switchPhone} />}
      {!desktop && <p className="text-xs text-muted">
        {session.kind === "loopback"
          ? "This request is trusted because it comes from this machine (LOOPBACK_TRUST)."
          : `Signed in as ${session.label ?? "this browser"} · ${deviceAccess(session.scopes)}.`}
      </p>}
      {error && <Banner tone="danger">{error}</Banner>}
      {admin && (
        <>
          {desktop && !phoneUrl ? null : code && phoneUrl ? (
            <PhoneCode code={code} server={phoneUrl} onDone={() => { setCode(null); void load(); }} />
          ) : code ? (
            <OpenCode code={code} onDone={() => { setCode(null); void load(); }} />
          ) : (
            <div className="space-y-3">
              <p className="text-sm text-muted">{desktop ? "Pair the phone app with a one-time code." : "Pair a phone, tablet or another browser with a one-time code."}</p>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label htmlFor="pair-scope" className="block text-sm font-medium">Access</label>
                  <Select id="pair-scope" value={scope} onChange={(e) => setScope(e.target.value as PairingScope)}>
                    {PAIRING_CHOICES.filter((choice) => !desktop || PHONE_SCOPES.includes(choice.value)).map((choice) => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
                  </Select>
                </div>
                <div className="space-y-1">
                  <label htmlFor="pair-label" className="block text-sm font-medium">Name (optional)</label>
                  <Input id="pair-label" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="My phone" maxLength={80} />
                </div>
              </div>
              <Button type="button" onClick={create} disabled={busy}>Create pairing code</Button>
            </div>
          )}
          <div>
            <h4 className="mb-2 text-sm font-medium">Signed in</h4>
            {devices === null ? <SkeletonList rows={3} /> : devices.length === 0 ? (
              <EmptyState title="No signed-in browsers or paired devices." description="Create a pairing code above to add your phone." className="py-6" />
            ) : (
              <ul className="divide-y divide-line">
                {devices.map((device) => (
                  <li key={device.id} className="flex flex-wrap items-center justify-between gap-2 py-2" data-testid="device-row">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium">{device.label}{device.current && <span className="ml-2 rounded bg-inset px-1.5 py-0.5 text-xs font-normal">this browser</span>}</p>
                      <p className="text-xs text-muted">{device.kind === "browser" ? "Browser" : "Device token"} · {deviceAccess(device.scopes)} · last seen {when(device.last_seen_at)} · since {when(device.created_at)}</p>
                    </div>
                    <Button type="button" disabled={busy} onClick={() => revoke(device)} aria-label={`Revoke ${device.label}`}>
                      {confirming === device.id ? "Confirm revoke" : "Revoke"}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </section>
  );
}

// Owner sign-in, pairing and devices (docs/AUTH.md).
import { request, setCsrfToken } from "./api";
import type { PairingScope } from "./access-label";
import type { AuthStatus, Device, PairingCode, PhoneAccess, SessionInfo } from "./session";

function remember(session: SessionInfo): SessionInfo {
  setCsrfToken(session.csrf_token);
  return session;
}

export const auth = {
  status: () => request<AuthStatus>("/auth/status"),
  session: async () => remember(await request<SessionInfo>("/auth/session")),
  setup: async (passphrase: string) =>
    remember(await request<SessionInfo>("/auth/setup", { method: "POST", body: JSON.stringify({ passphrase }) })),
  login: async (passphrase: string) =>
    remember(await request<SessionInfo>("/auth/login", { method: "POST", body: JSON.stringify({ passphrase }) })),
  // Members of a shared workspace: join by invitation, then sign in with email and password.
  acceptInvite: async (body: { token: string; email: string; display_name: string; password: string }) =>
    remember(await request<SessionInfo>("/auth/invites/accept", { method: "POST", body: JSON.stringify(body) })),
  memberLogin: async (email: string, password: string) =>
    remember(await request<SessionInfo>("/auth/people/login", { method: "POST", body: JSON.stringify({ email, password }) })),
  logout: async () => {
    try {
      await request<void>("/auth/logout", { method: "POST" });
    } finally {
      setCsrfToken(null);
    }
  },
  pair: async (code: string, label: string) => {
    const result = await request<{ token: string | null; session: SessionInfo }>("/auth/pair", {
      method: "POST",
      body: JSON.stringify({ code, label, cookie: true }),
    });
    return remember(result.session);
  },
  createPairingCode: (scope: PairingScope, label: string) =>
    request<PairingCode>("/auth/pairing-codes", { method: "POST", body: JSON.stringify({ scope, label }) }),
  devices: () => request<Device[]>("/auth/devices"),
  phoneAccess: () => request<PhoneAccess>("/phone-access"),
  setPhoneAccess: (changes: Partial<Pick<PhoneAccess, "enabled" | "keep_awake" | "remote" | "relay">>) =>
    request<PhoneAccess>("/phone-access", { method: "PUT", body: JSON.stringify(changes) }),
  revokeDevice: (id: number) => request<void>(`/auth/devices/${id}`, { method: "DELETE" }),
  setIdentity: (body: { link_code: string } | { guest: true } | { legacy_user_id: string }) =>
    request<{ user_id: string | null }>("/auth/identity", { method: "PUT", body: JSON.stringify(body) }),
  clearIdentity: () => request<{ user_id: string | null }>("/auth/identity", { method: "DELETE" }),
};


// Persistent browser storage for webhook bearer/HMAC credentials created or rotated in the UI.
import { webhookUrl } from "./routines.ts";

export type StoredWebhookCredential = {
  routineId: number;
  url: string;
  path: string;
  secret?: string;
  hmacSecret?: string;
  savedAt: string;
};

const STORAGE_KEY = "suparagent.webhook.credentials.v1";

function readAll(): Record<string, StoredWebhookCredential> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, StoredWebhookCredential>;
  } catch {
    return {};
  }
}

function writeAll(map: Record<string, StoredWebhookCredential>): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota / privacy mode failures.
  }
}

export function getStoredWebhookCredential(routineId: number): StoredWebhookCredential | null {
  const entry = readAll()[String(routineId)];
  return entry && typeof entry.path === "string" ? entry : null;
}

export function saveStoredWebhookCredential(input: {
  routineId: number;
  path: string;
  secret?: string;
  hmacSecret?: string;
}): StoredWebhookCredential {
  const all = readAll();
  const prev = all[String(input.routineId)];
  const next: StoredWebhookCredential = {
    routineId: input.routineId,
    path: input.path,
    url: webhookUrl(input.path),
    secret: input.secret ?? prev?.secret,
    hmacSecret: input.hmacSecret ?? prev?.hmacSecret,
    savedAt: new Date().toISOString(),
  };
  all[String(input.routineId)] = next;
  writeAll(all);
  return next;
}

export function clearStoredWebhookCredential(routineId: number): void {
  const all = readAll();
  if (String(routineId) in all) {
    delete all[String(routineId)];
    writeAll(all);
  }
}

/** Build the runnable webhook URL including bearer token query or clean path fallback. */
export function webhookAddressWithSecret(pathOrUrl: string, secret?: string | null): string {
  const base = pathOrUrl.startsWith("http://") || pathOrUrl.startsWith("https://")
    ? pathOrUrl
    : webhookUrl(pathOrUrl);
  if (!secret) return base;
  const joiner = base.includes("?") ? "&" : "?";
  return `${base}${joiner}secret=${encodeURIComponent(secret)}`;
}

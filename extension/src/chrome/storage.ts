/** Extension local storage wrapper (BL-184): keeps token, serverUrl, sharing flag, and allowed origins. */

import { STORAGE_KEYS, decodeSharingEnabled } from "./messages.ts";

export interface ExtensionAuthState {
  serverUrl: string | null;
  token: string | null;
  deviceLabel: string | null;
}

function getStorageArea(): chrome.storage.StorageArea {
  return chrome.storage.local;
}

export async function loadAuthState(): Promise<ExtensionAuthState> {
  const data = await getStorageArea().get([
    STORAGE_KEYS.serverUrl,
    STORAGE_KEYS.token,
    STORAGE_KEYS.deviceLabel,
  ]);
  return {
    serverUrl: typeof data[STORAGE_KEYS.serverUrl] === "string" ? data[STORAGE_KEYS.serverUrl] : null,
    token: typeof data[STORAGE_KEYS.token] === "string" ? data[STORAGE_KEYS.token] : null,
    deviceLabel: typeof data[STORAGE_KEYS.deviceLabel] === "string" ? data[STORAGE_KEYS.deviceLabel] : null,
  };
}

export async function saveAuthState(state: ExtensionAuthState): Promise<void> {
  await getStorageArea().set({
    [STORAGE_KEYS.serverUrl]: state.serverUrl,
    [STORAGE_KEYS.token]: state.token,
    [STORAGE_KEYS.deviceLabel]: state.deviceLabel,
  });
}

export async function clearAuthState(): Promise<void> {
  await getStorageArea().remove([
    STORAGE_KEYS.serverUrl,
    STORAGE_KEYS.token,
    STORAGE_KEYS.deviceLabel,
    STORAGE_KEYS.sharingEnabled,
  ]);
}

export async function isSharingEnabled(): Promise<boolean> {
  const data = await getStorageArea().get(STORAGE_KEYS.sharingEnabled);
  return decodeSharingEnabled(data[STORAGE_KEYS.sharingEnabled]);
}

export async function setSharingEnabled(enabled: boolean): Promise<void> {
  await getStorageArea().set({ [STORAGE_KEYS.sharingEnabled]: Boolean(enabled) });
}

export async function loadAllowedOrigins(): Promise<string[]> {
  const data = await getStorageArea().get(STORAGE_KEYS.allowedOrigins);
  const raw = data[STORAGE_KEYS.allowedOrigins];
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string" && item.length > 0);
}

export async function addAllowedOrigin(origin: string): Promise<string[]> {
  const current = await loadAllowedOrigins();
  if (!current.includes(origin)) {
    const next = [...current, origin];
    await getStorageArea().set({ [STORAGE_KEYS.allowedOrigins]: next });
    return next;
  }
  return current;
}

export async function removeAllowedOrigin(origin: string): Promise<string[]> {
  const current = await loadAllowedOrigins();
  const next = current.filter((o) => o !== origin);
  await getStorageArea().set({ [STORAGE_KEYS.allowedOrigins]: next });
  return next;
}

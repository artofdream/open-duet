// The optional app lock: the phone's own biometrics, with its passcode as the fallback. It only hides
// the app on this phone; the server still decides what the phone's token may do.

import * as LocalAuthentication from 'expo-local-authentication';
import * as SecureStore from 'expo-secure-store';

const KEY = 'app_lock';
/** Time away before the app locks again. Long enough for a system photo or file picker. */
export const RELOCK_AFTER_MS = 30_000;

export async function isLockOn(): Promise<boolean> {
  try {
    return (await SecureStore.getItemAsync(KEY)) === 'on';
  } catch {
    return false;
  }
}

export async function saveLock(on: boolean): Promise<void> {
  if (on) await SecureStore.setItemAsync(KEY, 'on');
  else await SecureStore.deleteItemAsync(KEY);
}

/** False when the phone has no screen lock at all, so there is nothing to check against. */
export async function canLock(): Promise<boolean> {
  return (await LocalAuthentication.getEnrolledLevelAsync()) !== LocalAuthentication.SecurityLevel.NONE;
}

export async function unlock(promptMessage: string): Promise<boolean> {
  try {
    return (await LocalAuthentication.authenticateAsync({ promptMessage })).success;
  } catch {
    return false;
  }
}

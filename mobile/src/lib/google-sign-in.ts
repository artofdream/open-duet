// "Continue with Google" for the hosted workspace. The system browser does the Google part on the hosted
// service, which sends a one-time grant back to this app's own link. The grant is useless without the secret
// made here, which never leaves the phone until the exchange.

import { isRunningInExpoGo } from 'expo';
import * as Crypto from 'expo-crypto';
import * as WebBrowser from 'expo-web-browser';

import { HostedError } from './hosted';

export const GOOGLE_RETURN = 'suparagent://hosted-auth';

/** Expo Go does not own the `suparagent://` link, so the browser could never come back to it. */
export function googleAvailable(): boolean {
  return !isRunningInExpoGo();
}

async function secret(bytes: number): Promise<string> {
  return Array.from(await Crypto.getRandomBytesAsync(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The grant and its secret, or null when the person closed the browser. */
export async function askGoogle(startUrl: (args: { challenge: string; nonce: string }) => string): Promise<{ grant: string; verifier: string } | null> {
  const verifier = await secret(32);
  const nonce = await secret(16);
  const digest = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, verifier, { encoding: Crypto.CryptoEncoding.BASE64 });
  const challenge = digest.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const result = await WebBrowser.openAuthSessionAsync(startUrl({ challenge, nonce }), GOOGLE_RETURN);
  if (result.type !== 'success') return null;
  const params = new URL(result.url).searchParams;
  // Anything on the phone can open our link: only the answer to this attempt counts.
  if (params.get('nonce') !== nonce) throw new HostedError(0, 'google_failed');
  const problem = params.get('error');
  if (problem === 'cancelled') return null;
  if (problem === 'no_account') throw new HostedError(0, 'google_no_account');
  const grant = params.get('grant');
  if (problem || !grant) throw new HostedError(0, 'google_failed');
  return { grant, verifier };
}

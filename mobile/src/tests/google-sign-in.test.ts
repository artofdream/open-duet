import { redirectSystemPath } from '@/app/+native-intent';
import { askGoogle, GOOGLE_RETURN, googleAvailable } from '@/lib/google-sign-in';
import { createHostedApi } from '@/lib/hosted';

const mockOpen = jest.fn();
let mockExpoGo = false;
jest.mock('expo', () => ({ ...jest.requireActual('expo'), isRunningInExpoGo: () => mockExpoGo }));
jest.mock('expo-web-browser', () => ({ openAuthSessionAsync: (url: string, back: string) => mockOpen(url, back) }));
jest.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  CryptoEncoding: { BASE64: 'base64' },
  getRandomBytesAsync: async (count: number) => new Uint8Array(count).fill(7),
  digestStringAsync: async () => 'ab+/cd==',
}));

const startUrl = ({ challenge, nonce }: { challenge: string; nonce: string }) => `https://example.test/start?c=${challenge}&n=${nonce}`;
const nonce = '07'.repeat(16);
const back = (query: string) => mockOpen.mockResolvedValue({ type: 'success', url: `${GOOGLE_RETURN}?${query}` });

beforeEach(() => mockOpen.mockReset());

it('sends only the challenge to the browser and hands back the grant with its secret', async () => {
  back(`nonce=${nonce}&grant=abc.def`);
  await expect(askGoogle(startUrl)).resolves.toEqual({ grant: 'abc.def', verifier: '07'.repeat(32) });
  expect(mockOpen).toHaveBeenCalledWith(`https://example.test/start?c=ab-_cd&n=${nonce}`, GOOGLE_RETURN);
});

it('answers nothing when the person closes the browser or cancels at Google', async () => {
  mockOpen.mockResolvedValue({ type: 'cancel' });
  await expect(askGoogle(startUrl)).resolves.toBeNull();
  back(`nonce=${nonce}&error=cancelled`);
  await expect(askGoogle(startUrl)).resolves.toBeNull();
});

it('refuses an answer to another attempt, and says when there is no account', async () => {
  back('nonce=someone-else&grant=abc.def');
  await expect(askGoogle(startUrl)).rejects.toMatchObject({ code: 'google_failed' });
  back(`nonce=${nonce}&error=no_account`);
  await expect(askGoogle(startUrl)).rejects.toMatchObject({ code: 'google_no_account' });
});

it('exchanges the grant on the fixed origin, with the secret in the body and not the address', async () => {
  const fetchImpl = jest.fn(async (url: string) => ({ ok: true, status: 200, url, headers: { get: () => null }, json: async () => ({ account_token: 'odm_x', user: { email: 'me@example.com' } }) }));
  const api = createHostedApi({ fetchImpl: fetchImpl as unknown as typeof fetch, origin: 'https://suparagent.ai' });
  await expect(api.exchangeGoogle({ grant: 'g', verifier: 'v', deviceId: 'install-1234', label: 'Pixel', platform: 'android' })).resolves.toMatchObject({ token: 'odm_x', email: 'me@example.com' });
  expect(fetchImpl.mock.calls[0][0]).toBe('https://suparagent.ai/api/v1/accounts/mobile/google/exchange');
});

it('keeps the answer link away from the router', () => {
  expect(redirectSystemPath({ path: `${GOOGLE_RETURN}?grant=a`, initial: false })).toBe('');
  expect(redirectSystemPath({ path: '/hosted-auth?grant=a', initial: false })).toBe('');
  expect(redirectSystemPath({ path: `${GOOGLE_RETURN}?grant=a`, initial: true })).toBe('/hosted');
  expect(redirectSystemPath({ path: '/thread/3', initial: false })).toBe('/thread/3');
});

it('is off in Expo Go, which cannot receive the answer', () => {
  mockExpoGo = true;
  expect(googleAvailable()).toBe(false);
  mockExpoGo = false;
  expect(googleAvailable()).toBe(true);
});

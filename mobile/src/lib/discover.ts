// Finds a Suparagent desktop app with phone access turned on, on this phone's own Wi-Fi, by asking each
// neighbouring address the public status question. Nothing but that question is sent: no code, no token.
// What answers is only a suggestion; the person still checks the address and types the code from their computer.

/** The port the desktop app listens on (backend app/desktop/phone_access.py). */
export const DESKTOP_PORT = 47821;
const TIMEOUT_MS = 1500;
const AT_ONCE = 32;

/** Every other address on a private /24, or nothing when the phone is not on such a network. */
export function neighbours(own: string): string[] {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(own);
  if (!match) return [];
  const [a, b, c, d] = match.slice(1).map(Number);
  if ([a, b, c, d].some((part) => part > 255)) return [];
  const isPrivate = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  if (!isPrivate) return [];
  return Array.from({ length: 254 }, (_, i) => i + 1)
    .filter((last) => last !== d)
    .map((last) => `${a}.${b}.${c}.${last}`);
}

async function isDesktop(server: string, fetchImpl: typeof fetch): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetchImpl(`${server}/api/v1/auth/status`, { signal: controller.signal });
    if (!response.ok) return false;
    const body = (await response.json()) as { desktop?: unknown } | null;
    return body?.desktop === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** The addresses of the desktop apps that answered, in address order. */
export async function findDesktops(own: string, fetchImpl: typeof fetch = fetch): Promise<string[]> {
  const hosts = neighbours(own);
  const found: string[] = [];
  let next = 0;
  const worker = async () => {
    while (next < hosts.length) {
      const server = `http://${hosts[next++]}:${DESKTOP_PORT}`;
      if (await isDesktop(server, fetchImpl)) found.push(server);
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, worker));
  return found.sort((x, y) => x.localeCompare(y, undefined, { numeric: true }));
}

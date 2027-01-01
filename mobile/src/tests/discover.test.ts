import { DESKTOP_PORT, findDesktops, neighbours } from '@/lib/discover';

const reply = (body: unknown, ok = true) => ({ ok, json: async () => body }) as Response;

describe('neighbours', () => {
  it('lists the rest of a private /24', () => {
    const hosts = neighbours('192.168.1.20');
    expect(hosts).toHaveLength(253);
    expect(hosts).toContain('192.168.1.1');
    expect(hosts).not.toContain('192.168.1.20');
  });

  it.each(['0.0.0.0', '8.8.8.8', '100.64.0.2', '172.32.0.2', '999.1.1.1', 'fe80::1', ''])('searches nothing from %s', (own) => {
    expect(neighbours(own)).toEqual([]);
  });
});

describe('findDesktops', () => {
  it('returns only the addresses that answer as a desktop app, and sends them nothing else', async () => {
    const calls: [string, RequestInit | undefined][] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push([url, init]);
      if (url.startsWith('http://10.0.0.30:')) return reply({ desktop: true });
      if (url.startsWith('http://10.0.0.4:')) return reply({ desktop: true });
      if (url.startsWith('http://10.0.0.5:')) return reply({ desktop: false });
      if (url.startsWith('http://10.0.0.6:')) return reply({ desktop: true }, false);
      throw new Error('nothing there');
    }) as typeof fetch;

    await expect(findDesktops('10.0.0.2', fetchImpl)).resolves.toEqual([`http://10.0.0.4:${DESKTOP_PORT}`, `http://10.0.0.30:${DESKTOP_PORT}`]);
    expect(calls).toHaveLength(253);
    expect(calls.every(([url, init]) => url.endsWith('/api/v1/auth/status') && !init?.headers && !init?.body)).toBe(true);
  });
});

import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { action, loader } from '../../pages/logout.server.ts';

const app = new Hono()
  .get('/logout', (context) => loader(context as never) as Response)
  .post('/logout', (context) => action(context as never) as Promise<Response>);

function signOut({
  origin = 'https://dashboard.example.com',
  cookie = '__Host-void_token=void_s_session',
}: { origin?: string; cookie?: string } = {}) {
  return app.request(
    'https://dashboard.example.com/logout',
    { method: 'POST', headers: { Origin: origin, Cookie: cookie } },
    { API_URL: 'https://api.example.com' },
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('dashboard logout', () => {
  it('revokes the session on the platform, then clears the cookie', async () => {
    const fetch = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetch);

    const response = await signOut();

    expect(response.status).toBe(303);
    expect(response.headers.get('Location')).toBe('/login');
    expect(response.headers.getSetCookie()).toEqual([
      expect.stringMatching(/^__Host-void_token=;.*Max-Age=0/),
      expect.stringMatching(/^void_token=;.*Max-Age=0/),
    ]);
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.example.com/auth/logout');
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer void_s_session');
  });

  it('clears the cookie when the platform cannot be reached', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('API request timed out')));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await signOut();

    expect(response.status).toBe(303);
    expect(response.headers.getSetCookie()).toEqual([
      expect.stringMatching(/^__Host-void_token=;.*Max-Age=0/),
      expect.stringMatching(/^void_token=;.*Max-Age=0/),
    ]);
  });

  it('ignores an unprefixed session cookie another subdomain could plant', async () => {
    const fetch = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetch);

    const response = await signOut({ cookie: 'void_token=void_s_planted' });

    expect(response.status).toBe(303);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses a sign-out posted from another site', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

    const response = await signOut({ origin: 'https://attacker.example' });

    expect(response.status).toBe(403);
    expect(response.headers.get('Set-Cookie')).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not sign out on a GET', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

    const response = await app.request(
      'https://dashboard.example.com/logout',
      { headers: { Cookie: '__Host-void_token=void_s_session' } },
      { API_URL: 'https://api.example.com' },
    );

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('/');
    expect(response.headers.get('Set-Cookie')).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});

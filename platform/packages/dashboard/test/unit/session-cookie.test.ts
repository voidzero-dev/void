import { Hono } from 'hono';
import { describe, expect, it } from 'vite-plus/test';
import { clearSessionToken, readSessionToken } from '../../lib/session-cookie.ts';

const app = new Hono()
  .get('/read', (context) => context.text(readSessionToken(context) ?? ''))
  .get('/clear', (context) => {
    clearSessionToken(context);
    return context.body(null, 204);
  });

describe('dashboard session cookie', () => {
  it('prefers the __Host- cookie and still reads one saved before the upgrade', async () => {
    const read = (cookie: string) =>
      app.request('https://dash.example.com/read', { headers: { Cookie: cookie } });
    expect(await (await read('void_token=legacy')).text()).toBe('legacy');
    expect(await (await read('void_token=planted; __Host-void_token=real')).text()).toBe('real');
  });

  it('clears both names on sign out', async () => {
    const response = await app.request('https://dash.example.com/clear');
    expect(response.headers.getSetCookie()).toEqual([
      expect.stringMatching(/^__Host-void_token=;.*Max-Age=0.*Path=\/.*Secure/),
      expect.stringMatching(/^void_token=;.*Max-Age=0.*Path=\//),
    ]);
  });
});

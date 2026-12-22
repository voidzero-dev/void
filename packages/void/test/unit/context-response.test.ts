import { Hono } from 'hono';
import { describe, expect, it } from 'vite-plus/test';
import { contextResponseInit } from '../../src/runtime/handler/context-response.ts';

describe('contextResponseInit', () => {
  it('reads the status and headers set on c', async () => {
    const app = new Hono();
    app.get('/set', (c) => {
      c.status(503);
      c.header('Retry-After', '120');
      const { status, headers } = contextResponseInit(c);
      return c.json({ status, retryAfter: headers.get('retry-after') });
    });
    app.get('/unset', (c) => c.json({ status: contextResponseInit(c).status }));
    await expect((await app.request('/set')).json()).resolves.toEqual({
      status: 503,
      retryAfter: '120',
    });
    await expect((await app.request('/unset')).json()).resolves.toEqual({ status: 200 });
  });

  it("doesn't create c.res, so middleware headers don't override the handler's", async () => {
    const app = new Hono();
    app.use(async (c, next) => {
      c.header('X-A', 'mw');
      await next();
    });
    app.get('/', (c) => {
      contextResponseInit(c);
      return new Response('ok', { headers: { 'x-a': 'handler' } });
    });
    const response = await app.request('/');
    expect(response.headers.get('x-a')).toBe('handler');
  });
});

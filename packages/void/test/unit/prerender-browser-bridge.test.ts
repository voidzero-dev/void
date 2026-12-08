import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import {
  buildCloudflareBrowserRestRequest,
  createPrerenderBrowserHostHandler,
} from '../../src/prerender-browser-bridge.ts';
import { PrerenderBrowserCache } from '../../src/prerender-browser-cache.ts';
import { createPrerenderThrottleController } from '../../src/prerender-render.ts';

const TMP = packageFixturePath(import.meta.dirname, '__tmp_browser_bridge__');
const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 4, 5, 6]);

afterEach(() => {
  rmSync(TMP, { recursive: true, force: true });
});

function quickActionReq(action: string, options: Record<string, unknown>) {
  return new Request('http://void-browser-host/quick-action', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action, options }),
  });
}

describe('buildCloudflareBrowserRestRequest', () => {
  it('lifts cacheTTL and browser to query parameters and keeps the rest in JSON body', () => {
    const { url, body } = buildCloudflareBrowserRestRequest(
      'acc_123',
      'screenshot',
      {
        html: '<h1>Hello</h1>',
        viewport: { width: 1200, height: 630 },
        cacheTTL: 0,
        browser: 'chrome',
      },
      'https://api.cloudflare.com/client/v4/',
    );
    expect(url).toBe(
      'https://api.cloudflare.com/client/v4/accounts/acc_123/browser-rendering/screenshot?cacheTTL=0&browser=chrome',
    );
    expect(body).toEqual({
      html: '<h1>Hello</h1>',
      viewport: { width: 1200, height: 630 },
    });
  });
});

describe('createPrerenderBrowserHostHandler', () => {
  it('forwards to Cloudflare REST API, caches the PNG, and serves subsequent calls from disk', async () => {
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe(
        'https://api.cloudflare.com/client/v4/accounts/acc_1/browser-rendering/screenshot?cacheTTL=0',
      );
      const headers = init?.headers as Record<string, string> | undefined;
      expect(headers?.Authorization).toBe('Bearer cf-secret');
      return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
    });

    const cache = new PrerenderBrowserCache({ cacheDir: join(TMP, 'cache-cf') });
    const bridge = createPrerenderBrowserHostHandler({
      backend: { kind: 'cloudflare', accountId: 'acc_1', apiToken: 'cf-secret' },
      cache,
      fetchImpl,
    });

    const first = await bridge.handle(
      quickActionReq('screenshot', { html: '<p>a</p>', cacheTTL: 0 }),
    );
    expect(first.status).toBe(200);
    expect(new Uint8Array(await first.arrayBuffer())).toEqual(PNG);

    const second = await bridge.handle(
      quickActionReq('screenshot', { html: '<p>a</p>', cacheTTL: 0 }),
    );
    expect(second.status).toBe(200);
    expect(new Uint8Array(await second.arrayBuffer())).toEqual(PNG);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(bridge.stats).toEqual({ cacheHits: 1, cacheMisses: 1, rateLimitRetries: 0 });
  });

  it('returns an actionable Browser Rendering: Edit message on Cloudflare 403', async () => {
    const fetchImpl = vi.fn(async () => new Response('Forbidden', { status: 403 }));
    const bridge = createPrerenderBrowserHostHandler({
      backend: {
        kind: 'cloudflare',
        accountId: 'acc_1',
        apiToken: 'tok',
        authType: 'api_token',
      },
      fetchImpl,
    });

    const res = await bridge.handle(quickActionReq('screenshot', { html: '<p>a</p>' }));
    expect(res.status).toBe(403);
    const body = await res.json<{ errors: Array<{ message: string }> }>();
    expect(body.errors[0].message).toContain('Browser Rendering: Edit');
    expect(body.errors[0].message).toContain('VOID_BROWSER_REMOTE=never');
  });

  it('calls Void platform proxy /browser/quick-action and surfaces an upgrade hint on 404', async () => {
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('https://proxy.void.test/browser/quick-action');
      const headers = init?.headers as Record<string, string> | undefined;
      expect(headers?.Authorization).toBe('Bearer prerender-jwt');
      expect(JSON.parse(String(init?.body))).toEqual({
        projectId: 'proj_123',
        action: 'screenshot',
        options: { html: '<p>a</p>' },
      });
      return new Response('Not Found', { status: 404 });
    });

    const bridge = createPrerenderBrowserHostHandler({
      backend: {
        kind: 'void-proxy',
        proxyUrl: 'https://proxy.void.test',
        token: 'prerender-jwt',
        projectId: 'proj_123',
      },
      fetchImpl,
    });

    const res = await bridge.handle(quickActionReq('screenshot', { html: '<p>a</p>' }));
    expect(res.status).toBe(501);
    const body = await res.json<{ errors: Array<{ message: string }> }>();
    expect(body.errors[0].message).toContain('POST /browser/quick-action');
    expect(body.errors[0].message).toContain('VOID_BROWSER_REMOTE=never');
  });

  it('throttles concurrency to serial on 429 rate_limit, honors retryAt, and retries cleanly', async () => {
    let calls = 0;
    const nowMs = 1_700_000_000_000;
    const sleeps: Array<number> = [];
    const warnings: Array<string> = [];
    const throttle = createPrerenderThrottleController();

    const fetchImpl = vi.fn(async () => {
      calls++;
      if (calls === 1) {
        return Response.json(
          {
            code: 'usage_limit',
            resource: 'browser',
            reason: 'rate_limit',
            message: 'Browser Run rate limit exceeded',
            retryAt: new Date(nowMs + 4000).toISOString(),
          },
          { status: 429 },
        );
      }
      return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
    });

    const bridge = createPrerenderBrowserHostHandler({
      backend: {
        kind: 'void-proxy',
        proxyUrl: 'https://proxy.void.test',
        token: 'tok',
        projectId: 'proj_123',
      },
      throttle,
      onWarning: (msg) => warnings.push(msg),
      fetchImpl,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      now: () => nowMs,
    });

    const res = await bridge.handle(quickActionReq('screenshot', { html: '<p>rate</p>' }));
    expect(res.status).toBe(200);
    expect(throttle.throttled).toBe(true);
    expect(calls).toBe(2);
    expect(sleeps).toEqual([4250]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('VOID_BROWSER_REMOTE=never');
  });

  it('fails immediately without retrying on monthly_quota exhaustion', async () => {
    const sleeps: Array<number> = [];
    const throttle = createPrerenderThrottleController();
    const fetchImpl = vi.fn(async () =>
      Response.json(
        {
          code: 'usage_limit',
          resource: 'browser',
          reason: 'monthly_quota',
          message: 'Browser Run usage limit exceeded',
        },
        { status: 429 },
      ),
    );

    const bridge = createPrerenderBrowserHostHandler({
      backend: {
        kind: 'void-proxy',
        proxyUrl: 'https://proxy.void.test',
        token: 'tok',
        projectId: 'proj_123',
      },
      throttle,
      fetchImpl,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const res = await bridge.handle(quickActionReq('screenshot', { html: '<p>quota</p>' }));
    expect(res.status).toBe(429);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
    expect(throttle.throttled).toBe(false);
  });

  it('resolves a lazy backend once on first request and signals local fallback on 204', async () => {
    const cache = new PrerenderBrowserCache({ cacheDir: join(TMP, 'cache-lazy') });
    const resolveBackend = vi.fn(async () => ({ kind: 'local' as const }));

    const bridge = createPrerenderBrowserHostHandler({
      backend: resolveBackend,
      cache,
    });

    expect(resolveBackend).not.toHaveBeenCalled();

    const [first, second] = await Promise.all([
      bridge.handle(quickActionReq('screenshot', { html: '<p>lazy-1</p>' })),
      bridge.handle(quickActionReq('screenshot', { html: '<p>lazy-2</p>' })),
    ]);

    expect(resolveBackend).toHaveBeenCalledTimes(1);
    expect(first.status).toBe(204);
    expect(first.headers.get('x-void-browser-fallback')).toBe('local');
    expect(second.status).toBe(204);
    expect(second.headers.get('x-void-browser-fallback')).toBe('local');

    const modeRes = await bridge.handle(new Request('http://void-browser-host/session-mode'));
    expect(await modeRes.json()).toEqual({ local: true });
    expect(resolveBackend).toHaveBeenCalledTimes(1);
  });
});

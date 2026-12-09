import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import {
  BROWSER_SHIM_ENTRYPOINT,
  BROWSER_SHIM_WORKER_NAME,
  buildCloudflareBrowserRestRequest,
  createBrowserShimWorkerScript,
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

  it('returns an actionable Browser Run - Edit message on Cloudflare 403', async () => {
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
    expect(body.errors[0].message).toContain('Browser Run - Edit');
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

  it('serializes 12 concurrent requests cleanly under a 1 req / 10s Workers Free rate limit', async () => {
    let clockMs = 1_700_000_000_000;
    let lastAcceptedAt = -Infinity;
    const throttle = createPrerenderThrottleController();
    const sleeps: Array<number> = [];

    const fetchImpl = vi.fn(async () => {
      if (clockMs - lastAcceptedAt < 10_000) {
        const remainingSec = Math.max(1, Math.ceil((10_000 - (clockMs - lastAcceptedAt)) / 1000));
        return Response.json(
          { success: false, errors: [{ code: 10_000, message: 'Rate limit exceeded' }] },
          { status: 429, headers: { 'retry-after': String(remainingSec) } },
        );
      }
      lastAcceptedAt = clockMs;
      return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
    });

    const bridge = createPrerenderBrowserHostHandler({
      backend: {
        kind: 'cloudflare',
        accountId: 'acc_free',
        apiToken: 'tok_free',
      },
      throttle,
      fetchImpl,
      now: () => clockMs,
      sleep: async (ms) => {
        sleeps.push(ms);
        clockMs += ms;
      },
    });

    const responses = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        bridge.handle(quickActionReq('screenshot', { html: `<p>${idx}</p>` })),
      ),
    );

    expect(responses.every((res) => res.status === 200)).toBe(true);
    expect(throttle.throttled).toBe(true);
    // 11 initial burst 429s + 1 probe 429 to learn 10s spacing, zero retries wasted thereafter.
    expect(bridge.stats.rateLimitRetries).toBeLessThanOrEqual(13);
    expect(sleeps.length).toBeGreaterThanOrEqual(11);
  });

  it('learns full start-to-start spacing under realistic render latency without starving 25+ renders', async () => {
    let clockMs = 1_700_000_000_000;
    let lastAcceptedAt = -Infinity;
    const renderLatencyMs = 1500;
    const throttle = createPrerenderThrottleController();

    const fetchImpl = vi.fn(async () => {
      if (clockMs - lastAcceptedAt < 10_000) {
        const remainingSec = Math.max(1, Math.ceil((10_000 - (clockMs - lastAcceptedAt)) / 1000));
        return Response.json(
          { success: false, errors: [{ code: 10_000, message: 'Rate limit exceeded' }] },
          { status: 429, headers: { 'retry-after': String(remainingSec) } },
        );
      }
      lastAcceptedAt = clockMs;
      clockMs += renderLatencyMs;
      return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
    });

    const bridge = createPrerenderBrowserHostHandler({
      backend: {
        kind: 'cloudflare',
        accountId: 'acc_free',
        apiToken: 'tok_free',
      },
      throttle,
      fetchImpl,
      now: () => clockMs,
      sleep: async (ms) => {
        clockMs += ms;
      },
    });

    // Simulate 12 initial concurrent workers followed by 18 queued renders (30 total).
    let next = 0;
    const total = 30;
    const results: Array<Response> = [];
    await Promise.all(
      Array.from({ length: 12 }, async (_unused, workerIndex) => {
        while (next < total) {
          if (workerIndex > 0 && throttle.throttled) {
            return;
          }
          const idx = next++;
          results.push(
            await bridge.handle(quickActionReq('screenshot', { html: `<p>slow-${idx}</p>` })),
          );
        }
      }),
    );

    expect(results).toHaveLength(total);
    expect(results.every((res) => res.status === 200)).toBe(true);
    // 11 initial burst 429s + 1 probe 429 to learn the full start-to-start interval;
    // zero steady-state 429s across all remaining renders.
    expect(bridge.stats.rateLimitRetries).toBeLessThanOrEqual(13);
  });

  it('caps local fallback concurrency in BrowserRunShim and throttle controller', async () => {
    const throttle = createPrerenderThrottleController();
    expect(throttle.maxConcurrency).toBe(Infinity);
    expect(throttle.throttled).toBe(false);

    throttle.setMaxConcurrency(4);
    expect(throttle.maxConcurrency).toBe(4);
    expect(throttle.throttled).toBe(false);

    throttle.throttleToSerial();
    expect(throttle.maxConcurrency).toBe(1);
    expect(throttle.throttled).toBe(true);

    // Lower cap cannot be raised back up.
    throttle.setMaxConcurrency(4);
    expect(throttle.maxConcurrency).toBe(1);

    const lazyScript = createBrowserShimWorkerScript('lazy', { maxLocalConcurrency: 4 });
    expect(lazyScript).toContain('const MAX_LOCAL_CONCURRENCY = 4;');
    expect(lazyScript).toContain('withLocalSlot');
  });

  it('fails immediately without retrying on Workers Free daily quota exhaustion', async () => {
    const sleeps: Array<number> = [];
    const throttle = createPrerenderThrottleController();
    const fetchImpl = vi.fn(async () =>
      Response.json(
        {
          success: false,
          errors: [{ code: 10_000, message: 'Browser time limit exceeded for today' }],
        },
        {
          status: 429,
          headers: {
            'content-encoding': 'gzip',
            'content-length': '12',
            'transfer-encoding': 'chunked',
          },
        },
      ),
    );

    const bridge = createPrerenderBrowserHostHandler({
      backend: {
        kind: 'cloudflare',
        accountId: 'acc_free',
        apiToken: 'tok_free',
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
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(res.headers.get('content-length')).toBeNull();
    expect(res.headers.get('transfer-encoding')).toBeNull();
  });

  it.each([
    { status: 200, statusText: 'OK', withCache: true },
    { status: 200, statusText: 'OK', withCache: false },
    { status: 422, statusText: 'Invalid screenshot', withCache: true },
  ])(
    'strips stale transport headers from a decoded HTTP $status response (cache: $withCache)',
    async ({ status, statusText, withCache }) => {
      const body = status === 422 ? '{"error":"Invalid screenshot"}' : '<p>Hello decoded world</p>';
      const contentType = status === 422 ? 'application/json' : 'text/html; charset=utf-8';
      const upstream = new Response(body, {
        status,
        statusText,
        headers: {
          'content-type': contentType,
          'content-encoding': 'gzip',
          'content-length': '10',
          'transfer-encoding': 'chunked',
          'x-custom': 'preserved',
        },
      });
      const bridge = createPrerenderBrowserHostHandler({
        backend: { kind: 'cloudflare', accountId: 'acc_1', apiToken: 'tok' },
        cache: withCache
          ? new PrerenderBrowserCache({ cacheDir: join(TMP, 'cache-headers') })
          : undefined,
        fetchImpl: async () => upstream,
      });

      const res = await bridge.handle(quickActionReq('content', { html: '<p>test</p>' }));
      expect(upstream.bodyUsed).toBe(upstream.ok && withCache);
      expect(res.status).toBe(status);
      expect(res.statusText).toBe(statusText);
      expect(await res.text()).toBe(body);
      expect(res.headers.get('content-type')).toBe(contentType);
      expect(res.headers.get('x-custom')).toBe('preserved');
      expect(res.headers.get('content-encoding')).toBeNull();
      expect(res.headers.get('content-length')).toBeNull();
      expect(res.headers.get('transfer-encoding')).toBeNull();
    },
  );

  it('fails immediately without retrying when Void platform proxy returns HTTP 408 request body timeout', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({ error: 'request body timeout' }, { status: 408 }),
    );
    const bridge = createPrerenderBrowserHostHandler({
      backend: {
        kind: 'void-proxy',
        proxyUrl: 'https://proxy.void.test',
        projectId: 'proj_123',
        token: 'jwt_123',
      },
      fetchImpl,
    });

    const res = await bridge.handle(quickActionReq('screenshot', { html: '<p>huge</p>' }));
    expect(res.status).toBe(408);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const body = await res.json<{ errors: Array<{ message: string }> }>();
    expect(body.errors[0].message).toContain('timed out before finishing upload');
  });
});

describe('BrowserRunShim WorkerEntrypoint', () => {
  it('exposes Browser Sessions RPC methods with actionable remote errors and local forwarding, and strips stale encoding headers', async () => {
    const fakeLocalBrowserScript = `
import { WorkerEntrypoint } from "cloudflare:workers";
export class FakeLocalBrowser extends WorkerEntrypoint {
  async quickAction(action, options) {
    return new Response(JSON.stringify({ action, options }), {
      status: 200,
      headers: {
        "content-type": "application/json",
        "content-encoding": "gzip",
        "content-length": "5",
        "transfer-encoding": "chunked",
      },
    });
  }
  async fetch() { return new Response("local-fetch"); }
  async launch(opts) { return { method: "launch", opts }; }
  async acquire(opts) { return { method: "acquire", opts }; }
  async connectSession(opts) { return { method: "connectSession", opts }; }
  async getLiveView(opts) { return { method: "getLiveView", opts }; }
  async listSessions() { return [{ id: "sess_1" }]; }
  async limits() { return { maxConcurrentSessions: 2 }; }
  async history() { return [{ id: "hist_1" }]; }
  async getSession(opts) { return { method: "getSession", opts }; }
  async closeSession(opts) { return { method: "closeSession", opts }; }
  async script(opts) { return { method: "script", opts }; }
  async sessions() { return [{ id: "sess_2" }]; }
}
export default { fetch() { return new Response("ok"); } };
`;

    const appScript = `
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const method = url.searchParams.get("method");
    if (method === "quickAction") {
      const res = await env.BROWSER.quickAction("content", { html: "<p>hi</p>" });
      return Response.json({
        status: res.status,
        body: await res.json(),
        contentEncoding: res.headers.get("content-encoding"),
        contentLength: res.headers.get("content-length"),
        transferEncoding: res.headers.get("transfer-encoding"),
      });
    }
    try {
      const result = await env.BROWSER[method]({ id: "arg" });
      return Response.json({ ok: true, result });
    } catch (error) {
      return Response.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 500 });
    }
  },
};
`;

    // 1. Remote mode: all Browser Run session RPC methods throw the actionable remote-mode error.
    const allSessionMethods = [
      'acquire',
      'launch',
      'connectSession',
      'getLiveView',
      'listSessions',
      'history',
      'limits',
      'getSession',
      'closeSession',
      'script',
      'sessions',
    ];
    const remoteBridge = createPrerenderBrowserHostHandler({
      backend: { kind: 'cloudflare', accountId: 'acc', apiToken: 'tok' },
    });
    const remoteMf = new Miniflare(
      convertV4MiniflareOptions({
        workers: [
          {
            name: 'app',
            modules: true,
            script: appScript,
            compatibilityDate: '2026-03-24',
            serviceBindings: {
              BROWSER: { name: BROWSER_SHIM_WORKER_NAME, entrypoint: BROWSER_SHIM_ENTRYPOINT },
            },
          },
          {
            name: BROWSER_SHIM_WORKER_NAME,
            modules: true,
            script: createBrowserShimWorkerScript('remote'),
            compatibilityDate: '2026-03-24',
            serviceBindings: {
              HOST: (request) => remoteBridge.handle(request as unknown as Request) as never,
            },
          },
        ],
      }),
    );

    try {
      for (const method of allSessionMethods) {
        const res = await remoteMf.dispatchFetch(`http://localhost/?method=${method}`);
        expect(res.status).toBe(500);
        const body = (await res.json()) as { ok: boolean; error: string };
        expect(body.ok).toBe(false);
        expect(body.error).toContain('VOID_BROWSER_REMOTE=never');
      }
    } finally {
      await remoteMf.dispose();
    }

    // 2. Lazy -> local mode: forwards all 6 session RPC methods and strips encoding headers on local quickAction.
    const cache = new PrerenderBrowserCache({ cacheDir: join(TMP, 'cache-shim-local') });
    const localBridge = createPrerenderBrowserHostHandler({
      backend: async () => ({ kind: 'local' }),
      cache,
    });
    const lazyLocalMf = new Miniflare(
      convertV4MiniflareOptions({
        workers: [
          {
            name: 'app',
            modules: true,
            script: appScript,
            compatibilityDate: '2026-03-24',
            serviceBindings: {
              BROWSER: { name: BROWSER_SHIM_WORKER_NAME, entrypoint: BROWSER_SHIM_ENTRYPOINT },
            },
          },
          {
            name: BROWSER_SHIM_WORKER_NAME,
            modules: true,
            script: createBrowserShimWorkerScript('lazy'),
            compatibilityDate: '2026-03-24',
            serviceBindings: {
              HOST: (request) => localBridge.handle(request as unknown as Request) as never,
              LOCAL_BROWSER: { name: 'fake-local-browser', entrypoint: 'FakeLocalBrowser' },
            },
          },
          {
            name: 'fake-local-browser',
            modules: true,
            script: fakeLocalBrowserScript,
            compatibilityDate: '2026-03-24',
          },
        ],
      }),
    );

    try {
      const qaRes = await lazyLocalMf.dispatchFetch('http://localhost/?method=quickAction');
      expect(qaRes.status).toBe(200);
      expect(await qaRes.json()).toEqual({
        status: 200,
        body: { action: 'content', options: { html: '<p>hi</p>' } },
        contentEncoding: null,
        contentLength: null,
        transferEncoding: null,
      });

      const launchRes = await lazyLocalMf.dispatchFetch('http://localhost/?method=launch');
      expect(await launchRes.json()).toEqual({
        ok: true,
        result: { method: 'launch', opts: { id: 'arg' } },
      });

      const limitsRes = await lazyLocalMf.dispatchFetch('http://localhost/?method=limits');
      expect(await limitsRes.json()).toEqual({
        ok: true,
        result: { maxConcurrentSessions: 2 },
      });

      const listRes = await lazyLocalMf.dispatchFetch('http://localhost/?method=listSessions');
      expect(await listRes.json()).toEqual({
        ok: true,
        result: [{ id: 'sess_1' }],
      });

      const connectRes = await lazyLocalMf.dispatchFetch('http://localhost/?method=connectSession');
      expect(await connectRes.json()).toEqual({
        ok: true,
        result: { method: 'connectSession', opts: { id: 'arg' } },
      });

      const scriptRes = await lazyLocalMf.dispatchFetch('http://localhost/?method=script');
      expect(await scriptRes.json()).toEqual({
        ok: true,
        result: { method: 'script', opts: { id: 'arg' } },
      });
    } finally {
      await lazyLocalMf.dispose();
    }
  });
});

import { USAGE_SIGNING_KEY_KV_KEY, verifyUsageEnvelope } from '@voidcloud/api/usage-auth';
import { describe, expect, it, vi } from 'vite-plus/test';
import {
  BROWSER_SESSIONS_UNAVAILABLE,
  BrowserRun,
  browserBlockKey,
  browserRateKey,
  runBrowserQuickAction,
} from '../../src/browser.ts';
import worker from '../../src/index.ts';
import { PLATFORM_DISABLED_KEY, PLATFORM_DISABLED_VALUE } from '../../src/platform-lifecycle.ts';
import type { Env } from '../../src/types.ts';

const PROJECT_ID = 'proj_abc123def456';
const SIGNING_KEY = 'test-usage-signing-key';
const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

function createEnv(
  options: {
    kv?: Record<string, string>;
    browserMs?: string | null;
    status?: number;
    browser?: boolean;
    rateLimited?: boolean;
    freeRateLimited?: boolean;
  } = {},
) {
  const kv = new Map(Object.entries({ [USAGE_SIGNING_KEY_KV_KEY]: SIGNING_KEY, ...options.kv }));
  const quickAction = vi.fn(async () => {
    const headers = new Headers({ 'content-type': 'image/png' });
    if (options.browserMs !== null) {
      headers.set('x-browser-ms-used', options.browserMs ?? '1250');
    }
    return new Response(PNG, { status: options.status ?? 200, headers });
  });
  const send = vi.fn(async (_message: unknown) => {});
  const writeDataPoint = vi.fn((_point: AnalyticsEngineDataPoint) => {});
  const limit = vi.fn(async (_options: RateLimitOptions) => ({ success: !options.rateLimited }));
  const freeLimit = vi.fn(async (_options: RateLimitOptions) => ({
    success: !options.freeRateLimited,
  }));
  const env = {
    ROUTING: { get: vi.fn(async (key: string) => kv.get(key) ?? null) },
    ...(options.browser === false ? {} : { BROWSER: { quickAction } }),
    USAGE_QUEUE: { send },
    BROWSER_RATE_LIMIT: { limit },
    BROWSER_RATE_LIMIT_FREE: { limit: freeLimit },
    ANALYTICS: { writeDataPoint },
  } as unknown as Env;
  return { env, quickAction, send, writeDataPoint, limit, freeLimit };
}

async function run(
  env: Env,
  action: unknown = 'screenshot',
  options: unknown = { html: '<p>hi</p>' },
  projectId: unknown = PROJECT_ID,
) {
  const pending: Array<Promise<unknown>> = [];
  const response = await runBrowserQuickAction(
    env,
    (promise) => pending.push(promise),
    projectId,
    action,
    options,
  );
  await Promise.all(pending);
  return response;
}

describe('BrowserRun Quick Actions', () => {
  it('returns the native response and meters its reported browser time', async () => {
    const { env, quickAction, send } = createEnv();

    const response = await run(env, 'screenshot', { html: '<p>hi</p>' });

    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG);
    expect(quickAction).toHaveBeenCalledWith('screenshot', { html: '<p>hi</p>' });
    expect(send).toHaveBeenCalledOnce();
    const envelope = await verifyUsageEnvelope<Record<string, unknown>>(
      send.mock.calls[0][0],
      SIGNING_KEY,
    );
    expect(envelope?.source).toBe('proxy-browser');
    expect(envelope?.event).toMatchObject({
      projectId: PROJECT_ID,
      requests: 0,
      responseBytes: 0,
      browserMs: 1250,
    });
    expect(envelope?.eventId).toBe(`browser:${envelope?.event.browserCallId}`);
  });

  it('reports the call to the requests dataset without adding requests or bytes', async () => {
    const { env, writeDataPoint } = createEnv();

    await run(env, 'screenshot', { html: '<p>hi</p>' });

    expect(writeDataPoint).toHaveBeenCalledOnce();
    const point = writeDataPoint.mock.calls[0][0];
    expect(point.indexes).toEqual([PROJECT_ID]);
    expect(point.blobs).toEqual([PROJECT_ID, 'browser', 'screenshot', '200', '', '']);
    // double1 (requests) and double2 (bytes) stay zero; double4 is the browser time.
    expect(point.doubles).toEqual([0, 0, expect.any(Number), 1250]);
  });

  it('still meters the call when the dataset write fails or is not bound', async () => {
    const failing = createEnv();
    failing.writeDataPoint.mockImplementation(() => {
      throw new Error('dataset unavailable');
    });
    expect((await run(failing.env)).status).toBe(200);
    expect(failing.send).toHaveBeenCalledOnce();

    const unbound = createEnv();
    delete (unbound.env as { ANALYTICS?: unknown }).ANALYTICS;
    expect((await run(unbound.env)).status).toBe(200);
    expect(unbound.send).toHaveBeenCalledOnce();
  });

  it('does not meter a call that reports no browser time', async () => {
    const { env, send, writeDataPoint } = createEnv({ browserMs: null, status: 500 });

    expect((await run(env)).status).toBe(500);
    expect(send).not.toHaveBeenCalled();
    expect(writeDataPoint).not.toHaveBeenCalled();
  });

  it('refuses a project over its monthly allowance before calling Browser Run', async () => {
    const { env, quickAction } = createEnv({ kv: { [browserBlockKey(PROJECT_ID)]: '1' } });

    const response = await run(env);

    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({
      code: 'usage_limit',
      resource: 'browser',
      reason: 'monthly_quota',
      message: 'Browser Run usage limit exceeded',
    });
    expect(quickAction).not.toHaveBeenCalled();
  });

  it('refuses a project over its rate limit before calling Browser Run', async () => {
    const { env, quickAction, send, limit } = createEnv({ rateLimited: true });

    const response = await run(env);

    expect(limit).toHaveBeenCalledWith({ key: PROJECT_ID });
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('10');
    expect(await response.json()).toMatchObject({
      code: 'usage_limit',
      resource: 'browser',
      reason: 'rate_limit',
    });
    expect(quickAction).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('applies the Free rate to a project whose published rate is 1', async () => {
    const { env, quickAction, limit, freeLimit } = createEnv({
      kv: { [browserRateKey(PROJECT_ID)]: '1' },
      freeRateLimited: true,
    });

    const response = await run(env);

    expect(freeLimit).toHaveBeenCalledWith({ key: PROJECT_ID });
    expect(limit).not.toHaveBeenCalled();
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ resource: 'browser', reason: 'rate_limit' });
    expect(quickAction).not.toHaveBeenCalled();
  });

  it.each([
    ['without a published rate', {}],
    ['with a published rate of 300', { [browserRateKey(PROJECT_ID)]: '300' }],
  ])('applies the Paid rate to a project %s', async (_name, kv) => {
    const { env, limit, freeLimit } = createEnv({ kv, freeRateLimited: true });

    expect((await run(env)).status).toBe(200);
    expect(limit).toHaveBeenCalledWith({ key: PROJECT_ID });
    expect(freeLimit).not.toHaveBeenCalled();
  });

  it('applies no rate limit to a project whose published rate is 0', async () => {
    const { env, limit, freeLimit } = createEnv({
      kv: { [browserRateKey(PROJECT_ID)]: '0' },
      rateLimited: true,
      freeRateLimited: true,
    });

    expect((await run(env)).status).toBe(200);
    expect(limit).not.toHaveBeenCalled();
    expect(freeLimit).not.toHaveBeenCalled();
  });

  it('applies the standard rate to a Free-rate project when the Free binding is absent', async () => {
    const { env, limit } = createEnv({
      kv: { [browserRateKey(PROJECT_ID)]: '1' },
      rateLimited: true,
    });
    delete (env as { BROWSER_RATE_LIMIT_FREE?: unknown }).BROWSER_RATE_LIMIT_FREE;

    expect((await run(env)).status).toBe(429);
    expect(limit).toHaveBeenCalledWith({ key: PROJECT_ID });
  });

  it('logs a call refused by a limit', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { env } = createEnv({ rateLimited: true });

    expect((await run(env)).status).toBe(429);
    expect(log.mock.calls.map(([line]): unknown => JSON.parse(String(line)))).toEqual([
      {
        event: 'browser_quick_action_limited',
        projectId: PROJECT_ID,
        action: 'screenshot',
        reason: 'rate_limit',
      },
    ]);
    log.mockRestore();
  });

  it('runs without a rate limit when the binding is absent', async () => {
    const { env, quickAction } = createEnv();
    delete (env as { BROWSER_RATE_LIMIT?: unknown }).BROWSER_RATE_LIMIT;

    expect((await run(env)).status).toBe(200);
    expect(quickAction).toHaveBeenCalledOnce();
  });

  it('warns when a completed call reports no browser time', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { env, send } = createEnv({ browserMs: null });

    expect((await run(env)).status).toBe(200);
    expect(send).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
      event: 'browser_usage_header_missing',
      projectId: PROJECT_ID,
      status: 200,
    });
    warn.mockRestore();
  });

  it('fails closed when usage cannot be signed', async () => {
    const { env, quickAction } = createEnv({ kv: { [USAGE_SIGNING_KEY_KV_KEY]: '' } });

    expect((await run(env)).status).toBe(503);
    expect(quickAction).not.toHaveBeenCalled();
  });

  it('answers 501 when the platform has no Browser Run binding', async () => {
    const { env } = createEnv({ browser: false });

    expect((await run(env)).status).toBe(501);
  });

  it('stops while the platform is disabled', async () => {
    const { env, quickAction } = createEnv({
      kv: { [PLATFORM_DISABLED_KEY]: PLATFORM_DISABLED_VALUE },
    });
    const installed = { ...env, PLATFORM_INSTALLATION_ID: 'inst' } as Env;

    expect((await run(installed)).status).toBe(503);
    expect(quickAction).not.toHaveBeenCalled();
  });

  it.each([
    ['json', { prompt: 'extract' }, 400],
    ['snapshot', { formats: ['screenshot', 'json'] }, 400],
    ['crawl', { url: 'https://example.com' }, 400],
    ['screenshot', 'not options', 400],
    ['screenshot', { html: '<p>hi</p>', browser: 'kitesurf' }, 400],
    ['screenshot', { html: '<p>hi</p>', viewport: { width: 1n } }, 400],
    ['screenshot', { html: 'x'.repeat(8 * 1024 * 1024) }, 413],
  ])('rejects %s with unsupported options', async (action, options, status) => {
    const { env, quickAction } = createEnv();

    const response = await run(env, action, options);

    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ success: false });
    expect(quickAction).not.toHaveBeenCalled();
  });

  it('refuses a binding without a valid project identity', async () => {
    const { env, quickAction } = createEnv();

    expect((await run(env, 'screenshot', {}, 'not-a-project')).status).toBe(403);
    expect(quickAction).not.toHaveBeenCalled();
  });
});

describe('BrowserRun entrypoint', () => {
  function entrypoint(env: Env) {
    const waitUntil = vi.fn();
    const target = new BrowserRun(
      { props: { projectId: PROJECT_ID }, waitUntil } as unknown as ExecutionContext,
      env,
    );
    // The test stub of WorkerEntrypoint keeps ctx as given.
    return { target, waitUntil };
  }

  it('runs Quick Actions as the project fixed in the binding props', async () => {
    const { env, quickAction } = createEnv();
    const { target, waitUntil } = entrypoint(env);

    const response = await target.quickAction('pdf', { url: 'https://example.com' });

    expect(response.status).toBe(200);
    expect(quickAction).toHaveBeenCalledWith('pdf', { url: 'https://example.com' });
    expect(waitUntil).toHaveBeenCalledOnce();
  });

  it('refuses Browser Sessions with an actionable message', async () => {
    const { env } = createEnv();
    const { target } = entrypoint(env);

    const response = await target.fetch();
    expect(response.status).toBe(501);
    expect(await response.json()).toEqual({
      success: false,
      errors: [{ message: BROWSER_SESSIONS_UNAVAILABLE }],
    });
    for (const method of [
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
    ] as const) {
      expect(() => target[method]()).toThrow(BROWSER_SESSIONS_UNAVAILABLE);
    }
  });
});

async function signPrerenderJwt(
  payload: { sub: string; login: string; project: string; aud?: string },
  secret: string,
): Promise<string> {
  const encoder = new TextEncoder();
  const encodeB64Url = (data: Uint8Array) => {
    let binary = '';
    for (const byte of data) {
      binary += String.fromCharCode(byte);
    }
    return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  };
  const header = encodeB64Url(encoder.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const body = encodeB64Url(
    encoder.encode(
      JSON.stringify({
        ...payload,
        aud: payload.aud ?? 'prerender',
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
    ),
  );
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(`${header}.${body}`));
  return `${header}.${body}.${encodeB64Url(new Uint8Array(sig))}`;
}

describe('POST /browser/quick-action HTTP endpoint', () => {
  const JWT_SECRET = 'test-prerender-secret';

  it('authenticates a prerender JWT and delegates to runBrowserQuickAction', async () => {
    const { env, quickAction, send } = createEnv();
    const pending: Array<Promise<unknown>> = [];
    const proxyEnv = {
      ...env,
      JWT_SECRET,
      API: {
        fetch: vi.fn(async () => Response.json({ active: true })),
      },
    };
    const token = await signPrerenderJwt(
      { sub: 'usr_1', login: 'alice', project: PROJECT_ID },
      JWT_SECRET,
    );

    const response = await worker.fetch(
      new Request('https://proxy.void.test/browser/quick-action', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          projectId: PROJECT_ID,
          action: 'screenshot',
          options: { html: '<p>og</p>', cacheTTL: 0 },
        }),
      }),
      proxyEnv,
      { waitUntil: (p: Promise<unknown>) => pending.push(p) } as unknown as ExecutionContext,
    );
    await Promise.all(pending);

    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG);
    expect(quickAction).toHaveBeenCalledWith('screenshot', { html: '<p>og</p>', cacheTTL: 0 });
    expect(send).toHaveBeenCalledOnce();
  });

  it('rejects missing auth and mismatched prerender project tokens', async () => {
    const { env, quickAction } = createEnv();
    const proxyEnv = {
      ...env,
      JWT_SECRET,
      API: { fetch: vi.fn(async () => Response.json({ active: true })) },
    };

    const unauth = await worker.fetch(
      new Request('https://proxy.void.test/browser/quick-action', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectId: PROJECT_ID, action: 'screenshot', options: {} }),
      }),
      proxyEnv,
    );
    expect(unauth.status).toBe(401);

    const otherToken = await signPrerenderJwt(
      { sub: 'usr_1', login: 'alice', project: 'proj_other123456' },
      JWT_SECRET,
    );
    const wrongProject = await worker.fetch(
      new Request('https://proxy.void.test/browser/quick-action', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${otherToken}`,
        },
        body: JSON.stringify({ projectId: PROJECT_ID, action: 'screenshot', options: {} }),
      }),
      proxyEnv,
    );
    expect(wrongProject.status).toBe(403);
    expect(quickAction).not.toHaveBeenCalled();
  });

  it('rejects service-binding aiToken calls on HTTP /browser/quick-action', async () => {
    const { env, quickAction } = createEnv();
    const proxyEnv = {
      ...env,
      JWT_SECRET,
      API: { fetch: vi.fn(async () => Response.json({ active: true })) },
    };

    const res = await worker.fetch(
      new Request('http://proxy/browser/quick-action', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          projectId: PROJECT_ID,
          aiToken: 'tenant-token',
          action: 'screenshot',
          options: { html: '<p>og</p>' },
        }),
      }),
      proxyEnv,
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      error: 'forbidden',
    });
    expect(quickAction).not.toHaveBeenCalled();
  });
});

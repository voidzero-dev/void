import { handleIsr } from '@void/isr/runtime';
import type { IsrCacheEnv } from '@void/isr/runtime';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { Hono } from 'hono';
import type { Context, NotFoundHandler } from 'hono';
import { etag } from 'hono/etag';
import { describe, expect, it } from 'vite-plus/test';
import { PAGES_PROTOCOL_VERSION } from '../../../edge/src/pages-protocol.ts';
import { createVoidAuthRuntime } from '../../src/runtime/auth/better-auth-shared.ts';
import { getUser } from '../../src/runtime/auth/index.ts';
import type { VoidAuthConfig } from '../../src/runtime/auth/index.ts';
import { defineHandler } from '../../src/runtime/handler/index.ts';
import type { CloudContext, defineMiddleware } from '../../src/runtime/handler/index.ts';
import { createErrorRenderer } from '../../src/runtime/routing/errors.ts';
import {
  createAppFiles,
  createHttpRouteHandler,
  createRoutingRuntime,
} from '../../src/runtime/routing/index.ts';
import type { RoutingContext, RoutingHeaderRule } from '../../src/runtime/routing/index.ts';
import {
  createAssetNotFound,
  createPageGetHandler,
  createPagesFallback,
  createSsrFallback,
} from '../../src/runtime/routing/pages.ts';
import { openTestRequest } from '../helpers/request-scope.ts';

const env = { BETTER_AUTH_SECRET: 'local-test-secret-with-at-least-32-characters' };
const options = { dialect: 'sqlite' as const, providers: null };

function fixture() {
  const database = memoryAdapter({});
  const runtime = createVoidAuthRuntime('sqlite', async () => {});
  const app = new Hono();
  app.use(openTestRequest);
  app.use(async (c, next) => runtime.runVoidAuthMiddleware(c, next, options, database));
  return { app, runtime, database };
}

describe('real anonymous Better Auth lookup cache policy', () => {
  it('does not copy the null-session lookup policy onto an ordinary response', async () => {
    const { app, runtime, database } = fixture();
    const request = new Request('https://app.test/assets/client-abcdefgh.js');
    const auth = await runtime.createVoidAuth(request, env, options, database);
    const lookup = await auth.api.getSession({
      headers: request.headers,
      asResponse: false,
      returnHeaders: true,
    });
    expect(lookup.response).toBeNull();
    expect(lookup.headers.get('cache-control')).toBe('no-store');
    expect(lookup.headers.get('pragma')).toBe('no-cache');
    expect(lookup.headers.has('set-cookie')).toBe(false);
    app.get(
      '/assets/client-abcdefgh.js',
      () =>
        new Response('export const value = 1;', {
          headers: { 'cache-control': 'public, max-age=31536000, immutable' },
        }),
    );
    const response = await app.fetch(request, env);
    expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(response.headers.has('pragma')).toBe(false);
    await expect(response.text()).resolves.toBe('export const value = 1;');
  });

  it('allows anonymous ISR to populate KV and serve a hit on the next request', async () => {
    const { app } = fixture();
    let renders = 0;
    app.get('/revalidate', (c) => c.html(`<html>render ${++renders}</html>`));
    const records = new Map<string, { value: ArrayBuffer; metadata: unknown }>();
    const cacheEnv: IsrCacheEnv = {
      ISR_CACHE: {
        async getWithMetadata(key: string) {
          return records.get(key) ?? { value: null, metadata: null };
        },
        async put(key: string, value: ArrayBuffer, config: { metadata: unknown }) {
          records.set(key, { value, metadata: config.metadata });
        },
        async list() {
          return { keys: [...records.keys()].map((name) => ({ name })), list_complete: true };
        },
      } as unknown as KVNamespace,
    };
    const request = new Request('https://app.test/revalidate', {
      headers: { 'x-fixture-guard': 'allowed' },
    });
    const tasks: Array<Promise<unknown>> = [];
    const context = {
      waitUntil: (task: Promise<unknown>) => tasks.push(task),
      passThroughOnException() {},
      props: {},
    } as unknown as ExecutionContext;
    const render = async (input: Request): Promise<Response> => app.fetch(input, env);
    const policy = { deploymentId: 'test-deployment', revalidate: { '/revalidate': 60 } };
    const first = await handleIsr(request, cacheEnv, context, policy, render);
    expect(first?.headers.get('x-isr-cache')).toBe('MISS');
    await Promise.all(tasks);
    expect(records.size).toBeGreaterThan(0);
    const second = await handleIsr(request, cacheEnv, context, policy, render);
    expect(second?.headers.get('x-isr-cache')).toBe('HIT');
    expect(renders).toBe(1);
    await expect(second?.text()).resolves.toBe('<html>render 1</html>');
  });

  it('retains the actual auth endpoint no-store and no-cache headers', async () => {
    const { app, runtime, database } = fixture();
    app.get('/api/auth/get-session', (c) => runtime.handleVoidAuthRequest(c, options, database));
    const response = await app.request('https://app.test/api/auth/get-session', undefined, env);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('pragma')).toBe('no-cache');
    await expect(response.json()).resolves.toBeNull();
  });
});

describe('auth cache policy with authored headers', () => {
  const cdnHeaders = ['CDN-Cache-Control', 'Cloudflare-CDN-Cache-Control', 'Surrogate-Control'];
  function headerFixture(dev = false) {
    const database = memoryAdapter({ user: [], session: [], account: [], verification: [] });
    const runtime = createVoidAuthRuntime('sqlite', async () => {});
    const app = new Hono();
    const routing = createRoutingRuntime(app, { nodeTarget: true, dev });
    const rules: Array<RoutingHeaderRule> = [
      {
        pattern: '/*',
        headers: [
          ['Cache-Control', 'public, max-age=31536000, immutable'],
          ...cdnHeaders.map((name): [string, string] => [name, 'max-age=600']),
          ['X-Frame-Options', 'DENY'],
          ['Access-Control-Allow-Origin', 'https://client.test'],
        ],
      },
    ];
    app.use(routing.contextMiddleware);
    app.use(routing.requestMiddleware);
    app.use(routing.headerMiddleware(rules, 'auth-error'));
    app.use(async (c, next) => runtime.runVoidAuthMiddleware(c, next, options, database));
    app.use(routing.headerMiddleware(rules));
    app.on(['GET', 'POST'], '/api/auth/*', (c) =>
      runtime.handleVoidAuthRequest(c, options, database),
    );
    return { app, routing };
  }

  it('retains anonymous auth endpoint cache protection under a public rule', async () => {
    const { app } = headerFixture();
    const response = await app.request('https://app.test/api/auth/get-session', undefined, env);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('pragma')).toBe('no-cache');
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    for (const name of cdnHeaders) {
      expect(response.headers.has(name)).toBe(false);
    }
    await expect(response.json()).resolves.toBeNull();
  });

  it.each([false, true])('keeps a nested session rewrite private (dev=%s)', async (dev) => {
    const { app } = headerFixture(dev);
    app.get('/session', async (c) =>
      (await (c as RoutingContext).rewrite('/session-alias')).clone(),
    );
    app.get('/session-alias', (c) => (c as RoutingContext).rewrite('/api/auth/get-session'));

    const response = await app.request('https://app.test/session', undefined, env);

    expect(response.status).toBe(200);
    expect(response.headers.has('set-cookie')).toBe(false);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('pragma')).toBe('no-cache');
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    for (const name of cdnHeaders) {
      expect(response.headers.has(name)).toBe(false);
    }
    await expect(response.json()).resolves.toBeNull();
  });

  it('protects a HEAD session rewrite when Hono merges response headers', async () => {
    const { app } = headerFixture();
    app.get('/session', (c) => {
      c.res.headers.set('cache-control', 'public, max-age=60');
      c.res.headers.set('cdn-cache-control', 'max-age=90');
      return (c as RoutingContext).rewrite('/api/auth/get-session');
    });

    const method = { method: 'HEAD' };
    const direct = await app.request('https://app.test/api/auth/get-session', method, env);
    const response = await app.request('https://app.test/session', method, env);

    expect(response.status).toBe(direct.status);
    expect(direct.headers.get('cache-control')).toBe('no-store');
    expect(response.body).toBeNull();
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.has('cdn-cache-control')).toBe(false);
  });

  it('keeps authored headers when auth fails before routing', async () => {
    const { app } = headerFixture();
    app.onError(
      createErrorRenderer({ dev: false, projectRoot: process.cwd(), homeDir: process.cwd() })
        .onError,
    );
    app.get('/page', (c) => c.text('page'));

    const response = await app.request('https://app.test/page', undefined, {});

    expect(response.status).toBe(500);
    expect(response.headers.get('access-control-allow-origin')).toBe('https://client.test');
    expect(response.headers.get('cache-control')).toBe('no-store');
    for (const name of cdnHeaders) {
      expect(response.headers.has(name)).toBe(false);
    }
  });

  it('keeps authored headers when notFound throws past the inner header pass', async () => {
    const { app } = headerFixture();
    app.onError(
      createErrorRenderer({ dev: false, projectRoot: process.cwd(), homeDir: process.cwd() })
        .onError,
    );
    app.notFound(() => {
      throw new Error('not found failed');
    });

    const response = await app.request('https://app.test/missing', undefined, env);

    expect(response.status).toBe(500);
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('access-control-allow-origin')).toBe('https://client.test');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it.each(['/api/auth/sign-in/email', '/login', '/fallback-login'])(
    'keeps an anonymous body-credential sign-in private through %s',
    async (path) => {
      const { app, routing } = headerFixture();
      const email = 'auth-headers@example.test';
      const password = 'correct-horse-battery-staple';
      app.post('/login', (c) => (c as RoutingContext).rewrite('/api/auth/sign-in/email'));
      app.notFound(
        async (c) =>
          (await routing.applyFallback(c, [
            { source: '/fallback-login', destination: '/api/auth/sign-in/email', status: 200 },
          ])) ?? c.text('not found', 404),
      );
      const signUp = await app.request(
        'https://app.test/api/auth/sign-up/email',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Auth headers', email, password }),
        },
        env,
      );
      expect(signUp.status).toBe(200);
      await signUp.arrayBuffer();
      const response = await app.request(
        'https://app.test' + path,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email, password }),
        },
        env,
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('pragma')).toBe('no-cache');
      expect(response.headers.get('x-frame-options')).toBe('DENY');
      const cookie = response.headers
        .getSetCookie()
        .map((value) => value.split(';')[0])
        .join('; ');
      expect(cookie).toContain('better-auth.session_token=');
      await expect(response.json()).resolves.toMatchObject({ user: { email } });
      const session = await app.request(
        'https://app.test/api/auth/get-session',
        {
          headers: { cookie },
        },
        env,
      );
      await expect(session.json()).resolves.toMatchObject({ user: { email } });
    },
  );

  it('keeps authored headers on a user middleware redirect', async () => {
    const { app } = headerFixture();
    app.use('/private', async (c) => c.redirect('/login'));
    const response = await app.request('https://app.test/private', undefined, env);
    for (const name of cdnHeaders) {
      expect(response.headers.get(name)).toBe('max-age=600');
    }
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/login');
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    await response.arrayBuffer();
  });
});

describe('real authenticated Better Auth session cache policy', () => {
  async function signedInApp(
    routeHeaders: Record<string, string>,
    {
      withEtag = false,
      fallback,
      userConfig,
      rules,
      replaceBody = false,
      afterFeed,
      afterReport,
      beforeReport,
      routeMiddleware,
      wrap,
      returnValue = false,
    }: {
      withEtag?: boolean;
      fallback?: (app: Hono) => NotFoundHandler;
      userConfig?: VoidAuthConfig;
      rules?: Array<RoutingHeaderRule>;
      replaceBody?: boolean;
      afterFeed?: (c: Context) => void;
      afterReport?: (c: Context) => void;
      beforeReport?: (c: Context) => void;
      routeMiddleware?: Array<Parameters<typeof defineMiddleware>[0]>;
      wrap?: (handler: (c: CloudContext) => unknown) => (c: CloudContext) => unknown;
      returnValue?: boolean;
    } = {},
  ) {
    const database = memoryAdapter({ user: [], session: [], account: [], verification: [] });
    const runtime = createVoidAuthRuntime('sqlite', async () => {});
    const authOptions = { ...options, userConfig };
    const app = new Hono();
    if (fallback) {
      app.notFound(fallback(app));
    }
    const routing = createRoutingRuntime(app, { nodeTarget: true });
    app.use(routing.contextMiddleware);
    app.use(routing.requestMiddleware);
    app.use(async (c, next) => runtime.runVoidAuthMiddleware(c, next, authOptions, database));
    if (rules) {
      app.use(routing.headerMiddleware(rules));
    }
    app.use(
      createAppFiles({
        policies: [[['cache-control', 'public, max-age=0, must-revalidate']]],
        files: { '/favicon.ico': 0 },
        buildFolder: { path: '/assets/', patterns: [] },
      }).handler(routing),
    );
    if (replaceBody) {
      // Hono copies the previous response's headers onto the replacement.
      app.use('/api/report', async (c, next) => {
        await next();
        c.res = new Response(`Signed in as ${getUser()?.email}`);
      });
    }
    // The documented way to give every page the signed-in user.
    app.use(async (c, next) => {
      c.set('shared' as never, { auth: { user: getUser() } } as never);
      await next();
    });
    app.on(['GET', 'POST'], '/api/auth/*', (c) =>
      runtime.handleVoidAuthRequest(c, authOptions, database),
    );
    if (withEtag) {
      app.use('/api/report', etag());
    }
    if (beforeReport) {
      app.use('/api/report', async (c, next) => {
        beforeReport(c);
        await next();
      });
    }
    if (afterReport) {
      app.use('/api/report', async (c, next) => {
        await next();
        afterReport(c);
      });
    }
    if (afterFeed) {
      app.use('/api/feed', async (c, next) => {
        await next();
        afterFeed(c);
      });
    }
    // Handlers in routes/ are registered through createHttpRouteHandler.
    const route = (handler: (c: CloudContext) => unknown) =>
      createHttpRouteHandler(async () => ({ GET: handler }), 'GET');
    const report = (c: CloudContext) => {
      if (!returnValue) {
        return c.text('report', 200, routeHeaders);
      }
      for (const [name, value] of Object.entries(routeHeaders)) {
        c.header(name, value);
      }
      return { report: true };
    };
    app.get(
      '/api/report',
      route(
        (wrap ?? ((handler) => handler))(
          routeMiddleware?.length === 2
            ? defineHandler(routeMiddleware[0], routeMiddleware[1], report)
            : routeMiddleware
              ? defineHandler(routeMiddleware[0], report)
              : report,
        ),
      ),
    );
    app.get(
      '/api/feed',
      route((c) => (c as unknown as RoutingContext).rewrite('/api/report')),
    );
    app.get(
      '/feed/:id',
      route((c) => c.notFound()),
    );
    app.get(
      '/report',
      createPageGetHandler({
        componentId: 'report',
        load: async () => ({
          loader: defineHandler((c) => {
            for (const [name, value] of Object.entries(routeHeaders)) {
              c.header(name, value);
            }
            return { title: 'Report' };
          }),
        }),
        // Adapters embed the page data, shared data included, in the document.
        render: async (page) => `<main>${JSON.stringify(page)}</main>`,
        assets: async () => ({ css: '', body: '', preloads: '' }),
        headConfig: null,
        renderOptions: {},
      }),
    );
    const signUp = await app.request(
      'https://app.test/api/auth/sign-up/email',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Cache user',
          email: 'cache-user@example.test',
          password: 'correct-horse-battery-staple',
        }),
      },
      env,
    );
    expect(signUp.status).toBe(200);
    const cookie = signUp.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
    const session = await app.request(
      'https://app.test/api/auth/get-session',
      { headers: { cookie } },
      env,
    );
    await expect(session.json()).resolves.toMatchObject({
      user: { email: 'cache-user@example.test' },
    });
    return { app, cookie };
  }

  it.each(['private, no-cache', 'no-store', 'Private, No-Cache, max-age=60', 'private,\tno-cache'])(
    'keeps a no-store or private, no-cache route policy: %s',
    async (policy) => {
      const { app, cookie } = await signedInApp({ 'cache-control': policy, etag: 'W/"report-1"' });
      const response = await app.request(
        'https://app.test/api/report',
        { headers: { cookie } },
        env,
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe(policy);
      expect(response.headers.has('pragma')).toBe(false);
      expect(response.headers.get('etag')).toBe('W/"report-1"');
    },
  );

  it.each([
    null,
    'no-cache',
    'public',
    'public, no-cache',
    'public, s-maxage=600',
    'public, max-age=',
    'public, max-age=abc',
    'public, max-age=-1',
    'private="set-cookie", max-age=60',
    'private',
    'private, max-age=60',
    'public, private, max-age=60',
    'private, no-cache="set-cookie"',
    'no-cache="x,private,y", max-age=600',
    'no-cache="x,no-store,y", max-age=600',
    String.raw`no-cache="a\",no-store,b", max-age=600`,
    'no-cache="x,public,y", max-age=600',
  ])('applies the session lookup no-store to a route policy of %s', async (policy) => {
    const { app, cookie } = await signedInApp(policy ? { 'cache-control': policy } : {});
    const response = await app.request('https://app.test/api/report', { headers: { cookie } }, env);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('pragma')).toBe('no-cache');
  });

  describe('a public route policy on an API route', () => {
    const path = '/api/report';
    it.each([
      ['public, max-age=3600', 'private, max-age=3600'],
      ['public, max-age=31536000, immutable', 'private, max-age=31536000, immutable'],
      [
        'Public, max-age=60, stale-while-revalidate=600, s-maxage=600',
        'private, max-age=60, stale-while-revalidate=600',
      ],
      [
        'no-cache="x,no-store,y", public, max-age=600',
        'private, no-cache="x,no-store,y", max-age=600',
      ],
      ['public, max-age="60"', 'private, max-age="60"'],
    ])('keeps %s for this browser only', async (policy, expected) => {
      const { app, cookie } = await signedInApp({
        'cache-control': policy,
        'cdn-cache-control': 'max-age=600',
      });
      const response = await app.request('https://app.test' + path, { headers: { cookie } }, env);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe(expected);
      expect(response.headers.has('pragma')).toBe(false);
      expect(response.headers.has('cdn-cache-control')).toBe(false);
      expect(response.headers.has('set-cookie')).toBe(false);
    });

    it('keeps the policy a route sets on c before it returns a value', async () => {
      const { app, cookie } = await signedInApp(
        { 'cache-control': 'public, max-age=3600' },
        { returnValue: true },
      );
      const response = await app.request('https://app.test' + path, { headers: { cookie } }, env);
      expect(response.headers.get('cache-control')).toBe('private, max-age=3600');
    });

    it('applies no-store to a returned value when app middleware set the policy', async () => {
      const { app, cookie } = await signedInApp(
        {},
        {
          returnValue: true,
          beforeReport: (c) => c.header('Cache-Control', 'public, max-age=3600'),
        },
      );
      const response = await app.request('https://app.test' + path, { headers: { cookie } }, env);
      expect(response.headers.get('cache-control')).toBe('no-store');
    });

    it('applies no-store when the session lookup refreshes the cookie', async () => {
      const { app, cookie } = await signedInApp(
        { 'cache-control': 'public, max-age=3600' },
        { userConfig: { session: { updateAge: 0 } } },
      );
      const response = await app.request('https://app.test' + path, { headers: { cookie } }, env);
      expect(response.status).toBe(200);
      expect(response.headers.getSetCookie().join()).toContain('better-auth.session_token=');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('pragma')).toBe('no-cache');
    });

    it('applies no-store when the route sets a cookie', async () => {
      const { app, cookie } = await signedInApp({
        'cache-control': 'public, max-age=3600',
        'set-cookie': 'theme=dark; Path=/',
      });
      const response = await app.request('https://app.test' + path, { headers: { cookie } }, env);
      expect(response.status).toBe(200);
      expect(response.headers.getSetCookie()).toEqual(['theme=dark; Path=/']);
      expect(response.headers.get('cache-control')).toBe('no-store');
    });

    it('keeps the policy through c.rewrite()', async () => {
      const { app, cookie } = await signedInApp({ 'cache-control': 'public, max-age=90' });
      const response = await app.request('https://app.test/api/feed', { headers: { cookie } }, env);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('private, max-age=90');
      expect(response.headers.has('pragma')).toBe(false);
      await expect(response.text()).resolves.toBe('report');
    });

    it.each<[string, { afterFeed?: (c: Context) => void; rules?: Array<RoutingHeaderRule> }]>([
      [
        'changes the status',
        {
          afterFeed: (c) => {
            c.res = new Response(c.res.body, { status: 403, headers: c.res.headers });
          },
        },
      ],
      ['sets a cookie', { afterFeed: (c) => c.header('Set-Cookie', 'theme=dark; Path=/') }],
      ['changes the policy', { afterFeed: (c) => c.header('Cache-Control', 'max-age=60') }],
      [
        'applies a header rule',
        { rules: [{ pattern: '/api/feed', headers: [['Cache-Control', 'private, max-age=600']] }] },
      ],
    ])('applies no-store when the outer side of c.rewrite() %s', async (_label, outer) => {
      const { app, cookie } = await signedInApp({ 'cache-control': 'public, max-age=90' }, outer);
      const response = await app.request('https://app.test/api/feed', { headers: { cookie } }, env);
      expect(response.headers.get('cache-control')).toBe('no-store');
      await response.arrayBuffer();
    });

    it('ignores a public header rule on the outer side of c.rewrite()', async () => {
      const rules: Array<RoutingHeaderRule> = [
        { pattern: '/api/feed', headers: [['Cache-Control', 'public, max-age=600']] },
      ];
      const { app, cookie } = await signedInApp(
        { 'cache-control': 'public, max-age=90' },
        { rules },
      );
      const response = await app.request('https://app.test/api/feed', { headers: { cookie } }, env);
      expect(response.headers.get('cache-control')).toBe('private, max-age=90');
      await expect(response.text()).resolves.toBe('report');
    });

    it('applies no-store to a policy that middleware added', async () => {
      const { app, cookie } = await signedInApp(
        {},
        { afterReport: (c) => c.header('Cache-Control', 'public, max-age=60') },
      );
      const response = await app.request('https://app.test' + path, { headers: { cookie } }, env);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('pragma')).toBe('no-cache');
    });

    it.each([
      ['no cache header', {}],
      ['the same policy', { 'cache-control': 'public, max-age=60' }],
    ])(
      'applies no-store to a policy middleware set before the handler, with %s',
      async (_label, routeHeaders) => {
        const { app, cookie } = await signedInApp(routeHeaders, {
          beforeReport: (c) => c.header('Cache-Control', 'public, max-age=60'),
        });
        const response = await app.request('https://app.test' + path, { headers: { cookie } }, env);
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toBe('no-store');
      },
    );

    describe('with route-local middleware from defineHandler()', () => {
      const passThrough = async (_c: CloudContext, next: () => Promise<void>) => next();

      it("applies no-store even to the handler's own policy", async () => {
        const { app, cookie } = await signedInApp(
          { 'cache-control': 'public, max-age=60' },
          { routeMiddleware: [passThrough] },
        );
        const response = await app.request('https://app.test' + path, { headers: { cookie } }, env);
        expect(response.headers.get('cache-control')).toBe('no-store');
        await expect(response.text()).resolves.toBe('report');
      });

      it('applies no-store to a policy the middleware adds', async () => {
        const { app, cookie } = await signedInApp(
          {},
          {
            routeMiddleware: [
              async (c, next) => {
                await next();
                c.header('Cache-Control', 'public, max-age=60');
              },
            ],
          },
        );
        const response = await app.request('https://app.test' + path, { headers: { cookie } }, env);
        expect(response.headers.get('cache-control')).toBe('no-store');
      });

      it('applies no-store when the middleware replaces the body', async () => {
        const { app, cookie } = await signedInApp(
          { 'cache-control': 'public, max-age=60' },
          {
            routeMiddleware: [
              async (c, next) => {
                await next();
                c.res = new Response(`Signed in as ${getUser()?.email}`);
              },
            ],
          },
        );
        const response = await app.request('https://app.test' + path, { headers: { cookie } }, env);
        await expect(response.text()).resolves.toBe('Signed in as cache-user@example.test');
        expect(response.headers.get('cache-control')).toBe('no-store');
      });

      it('applies no-store when inner middleware returns early and outer middleware adds a policy', async () => {
        const { app, cookie } = await signedInApp(
          { 'cache-control': 'public, max-age=60' },
          {
            routeMiddleware: [
              async (c, next) => {
                await next();
                c.header('Cache-Control', 'public, max-age=60');
              },
              async (c) => c.text(`Signed in as ${getUser()?.email}`),
            ],
          },
        );
        const response = await app.request('https://app.test' + path, { headers: { cookie } }, env);
        await expect(response.text()).resolves.toBe('Signed in as cache-user@example.test');
        expect(response.headers.get('cache-control')).toBe('no-store');
      });

      it.each<[string, (handler: (c: CloudContext) => unknown) => (c: CloudContext) => unknown]>([
        [
          'a Proxy',
          (handler) =>
            new Proxy(handler, {
              apply(target, _thisArg, [c]: [CloudContext]) {
                c.header('Server-Timing', 'app;dur=1');
                return target(c);
              },
            }),
        ],
        [
          'a wrapper function',
          (handler) => (c) => {
            c.header('Server-Timing', 'app;dur=1');
            return handler(c);
          },
        ],
      ])('applies no-store behind %s, which still runs', async (_label, wrap) => {
        const { app, cookie } = await signedInApp(
          { 'cache-control': 'public, max-age=60' },
          { routeMiddleware: [passThrough], wrap },
        );
        const response = await app.request('https://app.test' + path, { headers: { cookie } }, env);
        expect(response.headers.get('server-timing')).toBe('app;dur=1');
        expect(response.headers.get('cache-control')).toBe('no-store');
      });
    });

    it('applies no-store when middleware replaces the body', async () => {
      const { app, cookie } = await signedInApp(
        { 'cache-control': 'public, max-age=3600' },
        { replaceBody: true },
      );
      const response = await app.request('https://app.test' + path, { headers: { cookie } }, env);
      expect(response.status).toBe(200);
      await expect(response.text()).resolves.toBe('Signed in as cache-user@example.test');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('pragma')).toBe('no-cache');
    });

    it('applies no-store to a public header rule', async () => {
      const { app, cookie } = await signedInApp(
        {},
        { rules: [{ pattern: '/*', headers: [['Cache-Control', 'public, max-age=600']] }] },
      );
      const response = await app.request('https://app.test' + path, { headers: { cookie } }, env);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('pragma')).toBe('no-cache');
    });

    it('keeps the public policy for an anonymous request', async () => {
      const { app } = await signedInApp({ 'cache-control': 'public, max-age=3600' });
      const response = await app.request('https://app.test' + path, undefined, env);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('public, max-age=3600');
      expect(response.headers.has('pragma')).toBe(false);
    });
  });

  describe('a public loader policy on a Pages route', () => {
    it.each([
      ['HTML', { accept: 'text/html' }],
      ['Pages JSON', { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION }],
    ])(
      'applies no-store to the %s response, which carries shared data',
      async (_label, headers) => {
        const { app, cookie } = await signedInApp({ 'cache-control': 'public, max-age=3600' });
        const response = await app.request(
          'https://app.test/report',
          { headers: { ...headers, cookie } },
          env,
        );
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(response.headers.get('pragma')).toBe('no-cache');
        await expect(response.text()).resolves.toContain('cache-user@example.test');
      },
    );

    it('applies no-store to a not-found page reached through a route', async () => {
      const errors = createErrorRenderer({ projectRoot: '/project', homeDir: '/home' });
      const { app, cookie } = await signedInApp(
        {},
        {
          fallback: (app) =>
            createPagesFallback({
              routing: createRoutingRuntime(app, {}),
              errors,
              pageNotFound: createPageGetHandler({
                componentId: 'not-found',
                load: async () => ({
                  loader: defineHandler((c) => {
                    c.header('Cache-Control', 'public, max-age=600');
                    c.status(404);
                    return {};
                  }),
                }),
                render: async (page) => `<main>${JSON.stringify(page)}</main>`,
                assets: async () => ({ css: '', body: '', preloads: '' }),
                headConfig: null,
                renderOptions: {},
              }),
            }),
        },
      );
      const response = await app.request(
        'https://app.test/feed/missing',
        { headers: { accept: 'text/html', cookie } },
        env,
      );
      expect(response.status).toBe(404);
      expect(response.headers.get('cache-control')).toBe('no-store');
      await expect(response.text()).resolves.toContain('cache-user@example.test');
    });

    it('keeps the public policy for an anonymous request', async () => {
      const { app } = await signedInApp({ 'cache-control': 'public, max-age=3600' });
      const response = await app.request(
        'https://app.test/report',
        { headers: { accept: 'text/html' } },
        env,
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('public, max-age=3600');
    });
  });

  it('answers a signed-in repeat request with 304 through etag()', async () => {
    const { app, cookie } = await signedInApp(
      { 'cache-control': 'private, no-cache' },
      { withEtag: true },
    );
    const first = await app.request('https://app.test/api/report', { headers: { cookie } }, env);
    expect(first.status).toBe(200);
    const tag = first.headers.get('etag');
    expect(tag).toBeTruthy();
    const repeat = await app.request(
      'https://app.test/api/report',
      { headers: { cookie, 'if-none-match': tag! } },
      env,
    );
    expect(repeat.status).toBe(304);
    expect(repeat.headers.get('cache-control')).toBe('private, no-cache');
    expect(repeat.headers.has('pragma')).toBe(false);
    expect(repeat.headers.get('etag')).toBe(tag);
  });

  describe('static assets', () => {
    const revalidate = 'public, max-age=0, must-revalidate';
    const assetEnv = {
      ...env,
      ASSETS: {
        async fetch(request: Request) {
          const path = new URL(request.url).pathname;
          if (!['/assets/client-abcdefgh.js', '/favicon.ico'].includes(path)) {
            return new Response('Not Found', { status: 404 });
          }
          const headers = { 'cache-control': revalidate, etag: '"file"' };
          return request.headers.get('if-none-match') === '"file"'
            ? new Response(null, { status: 304, headers })
            : new Response('file', { headers });
        },
      },
    };
    const errors = createErrorRenderer({ projectRoot: '/project', homeDir: '/home' });
    const fallbacks: Array<[string, (app: Hono) => NotFoundHandler]> = [
      ['Pages', (app) => createPagesFallback({ routing: createRoutingRuntime(app, {}), errors })],
      [
        'SSR',
        (app) =>
          createSsrFallback({
            routing: createRoutingRuntime(app, {}),
            load: async () => ({ render: async () => new Response('rendered') }),
            assets: async () => ({ css: '', body: '', preloads: '' }),
          }),
      ],
      ['asset-only', (app) => createAssetNotFound({ routing: createRoutingRuntime(app, {}) })],
    ];

    async function fetchAsset(
      app: Hono,
      path: string,
      headers: Record<string, string> = {},
    ): Promise<Response> {
      return app.request('https://app.test' + path, { headers }, assetEnv);
    }

    it.each(fallbacks)(
      'keeps the file policy private in an app with the %s fallback',
      async (_label, fallback) => {
        const { app, cookie } = await signedInApp({}, { fallback });
        const signedIn = await fetchAsset(app, '/assets/client-abcdefgh.js', { cookie });
        expect(signedIn.status).toBe(200);
        expect(signedIn.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
        expect(signedIn.headers.has('pragma')).toBe(false);
        expect(signedIn.headers.get('etag')).toBe('"file"');
        await expect(signedIn.text()).resolves.toBe('file');

        const unrelatedCookie = await fetchAsset(app, '/assets/client-abcdefgh.js', {
          cookie: '_ga=1',
        });
        expect(unrelatedCookie.headers.get('cache-control')).toBe(
          'private, max-age=31536000, immutable',
        );
        expect(unrelatedCookie.headers.has('pragma')).toBe(false);

        const anonymous = await fetchAsset(app, '/assets/client-abcdefgh.js');
        expect(anonymous.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');

        const publicFile = await fetchAsset(app, '/favicon.ico', { cookie });
        expect(publicFile.headers.get('cache-control')).toBe('private, max-age=0, must-revalidate');
        expect(publicFile.headers.has('pragma')).toBe(false);

        const revalidated = await fetchAsset(app, '/favicon.ico', {
          cookie,
          'if-none-match': '"file"',
        });
        expect(revalidated.status).toBe(304);
        expect(revalidated.headers.get('cache-control')).toBe(
          'private, max-age=0, must-revalidate',
        );
        expect(revalidated.headers.has('pragma')).toBe(false);
      },
    );

    it('still applies no-store to a signed-in page miss', async () => {
      const { app, cookie } = await signedInApp({}, { fallback: fallbacks[0][1] });
      const response = await fetchAsset(app, '/missing', { cookie });
      expect(response.status).toBe(404);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('pragma')).toBe('no-cache');
    });
  });
});

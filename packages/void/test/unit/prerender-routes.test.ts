import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import { analyzeApplication } from '../../src/application-routing.ts';
import { Buffer } from '../../src/cli/node-buffer.ts';
import { generateRouteTypes } from '../../src/codegen/route-types.ts';
import { readConfig } from '../../src/config.ts';
import { prerenderPlugin } from '../../src/plugin-prerender.ts';
import {
  assertNoPrerenderFailures,
  canonicalizePrerenderPathname,
  cleanPrerenderedRoutesOutput,
  createPrerenderThrottleController,
  prerenderFailureKind,
  readPrerenderCollectionResponse,
  renderPrerenderPaths,
  renderPrerenderRoutes,
  syncPrerenderedAssetsToWorker,
} from '../../src/prerender-render.ts';
import { prerenderPages } from '../../src/prerender.ts';
import { compileRouteTable } from '../../src/router/compile.ts';
import type { CompileOptions } from '../../src/router/compile.ts';
import { detectRouteExports } from '../../src/router/detect-exports.ts';
import {
  hasUnnamedCatchAll,
  isPrerenderedRoute,
  parseRouteFilename,
} from '../../src/router/parse-filename.ts';
import type { RouteDefinition } from '../../src/router/parse-filename.ts';
import type { ScanResult } from '../../src/router/scan.ts';
import { defineHandler, defineMiddleware } from '../../src/runtime/handler/index.ts';
import { createRoutingRuntime } from '../../src/runtime/routing/index.ts';
import {
  createAssetNotFound,
  createPagesFallback,
  createSsrFallback,
} from '../../src/runtime/routing/pages.ts';
import {
  PRERENDER_ERROR_HEADER,
  PRERENDER_ROUTE_REQUEST_HEADER,
  createPrerenderedHttpRouteHandler,
  createPrerenderedRouteManifestLoader,
  withPrerenderRouteCapture,
} from '../../src/runtime/routing/prerender-route.ts';
import type { PrerenderedRouteManifest } from '../../src/runtime/routing/prerender-route.ts';
import type { RuntimeEnvironment } from '../../src/runtime/routing/worker.ts';
import { createAssetFallback, prerenderPathsResponse } from '../../src/runtime/routing/worker.ts';

const TMP = packageFixturePath(import.meta.dirname, '__tmp_prerender_routes__');

function writeTemp(rel: string, content: string): string {
  const full = join(TMP, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content);
  return full;
}

afterEach(() => {
  rmSync(TMP, { recursive: true, force: true });
});

describe('detectRouteExports & isPrerenderedRoute', () => {
  it('detects literal boolean prerender and getPrerenderPaths exports', () => {
    const file = writeTemp(
      'og/[slug].tsx',
      `
        export const prerender = true as const;
        export async function getPrerenderPaths() { return [{ slug: 'hello' }]; }
        export const GET = () => new Response('ok');
      `,
    );
    const meta = detectRouteExports(file, 'og/[slug].tsx');
    expect(meta).toEqual({
      methods: ['GET'],
      prerender: true,
      hasGetPrerenderPaths: true,
      warnings: [],
    });
  });

  it('warns on non-literal or re-exported prerender values', () => {
    const nonLiteral = writeTemp(
      'a.ts',
      'const flag = true; export const prerender = flag; export const GET = () => {};',
    );
    expect(detectRouteExports(nonLiteral, 'a.ts').warnings[0]).toContain(
      'must be `true` or `false`',
    );

    const reExported = writeTemp(
      'b.ts',
      'export { prerender } from "./flag"; export const GET = () => {};',
    );
    expect(detectRouteExports(reExported, 'b.ts').warnings[0]).toContain('is ignored');
  });

  it('evaluates eligibility rules accurately', () => {
    const staticGet: RouteDefinition = {
      ...parseRouteFilename('feed.xml.ts'),
      methods: ['GET'],
      prerender: true,
    };
    expect(isPrerenderedRoute(staticGet)).toBe(true);
    expect(isPrerenderedRoute({ ...staticGet, prerender: false })).toBe(false);
    expect(isPrerenderedRoute({ ...staticGet, methods: ['POST'] })).toBe(false);

    const dynamicGet: RouteDefinition = {
      ...parseRouteFilename('og/[slug].tsx'),
      methods: ['GET'],
      prerender: true,
      hasGetPrerenderPaths: false,
    };
    expect(isPrerenderedRoute(dynamicGet)).toBe(false);
    expect(isPrerenderedRoute({ ...dynamicGet, hasGetPrerenderPaths: true })).toBe(true);
  });
});

describe('RouteParams codegen', () => {
  it('emits exported RouteParams<P extends RoutePath> in generated routes.d.ts', () => {
    const scan: ScanResult = {
      routes: [
        {
          ...parseRouteFilename('og/article/[slug].tsx'),
          methods: ['GET'],
          prerender: true,
          hasGetPrerenderPaths: true,
        },
      ],
      middleware: [],
      jobs: [],
      queues: [],
      pages: { pages: [], layouts: [], namedLayouts: [] },
    };
    const { dts } = generateRouteTypes(scan, '/app/routes', '/app/.void');
    expect(dts).toContain('export type RouteParams<P extends RoutePath> = P extends RoutePath');
    expect(dts).toContain('"/og/article/[slug]": "slug";');
  });
});

describe('compileRouteTable zero-overhead & prerendered route wiring', () => {
  const emptyScanBase = {
    middleware: [],
    jobs: [],
    queues: [],
    pages: { pages: [], layouts: [], namedLayouts: [] },
  };

  const baseCompileOptions: CompileOptions = {
    runtimeEnvPath: '/app/.void/env.ts',
    projectRoot: '/app',
    homeDir: '/home/test',
    reactRefresh: false,
    auth: null,
  };

  it('emits zero prerender-route machinery when no route is flagged', () => {
    const code = compileRouteTable(
      {
        ...emptyScanBase,
        routes: [{ ...parseRouteFilename('api/hello.ts'), methods: ['GET'], prerender: false }],
      },
      '/app/routes',
      '/app/middleware',
      '/app/crons',
      '/app/queues',
      null,
      baseCompileOptions,
    );
    expect(code).not.toContain('createPrerenderedHttpRouteHandler');
    expect(code).not.toContain('createPrerenderedRouteManifestLoader');
    expect(code).not.toContain('const routes = [];');
  });

  it('wraps only flagged GET handlers in prod, leaves POST live, and omits wrapper in dev', () => {
    const scan: ScanResult = {
      ...emptyScanBase,
      routes: [
        {
          ...parseRouteFilename('og/[slug].tsx'),
          methods: ['GET', 'POST'],
          prerender: true,
          hasGetPrerenderPaths: true,
        },
      ],
    };

    const prod = compileRouteTable(
      scan,
      '/app/routes',
      '/app/middleware',
      '/app/crons',
      '/app/queues',
      null,
      baseCompileOptions,
    );
    expect(prod).toContain('createPrerenderedHttpRouteHandler');
    expect(prod).toContain('__getRawEnv()?.__VOID_PRERENDER === "1"');
    expect(prod).toContain('app.get("/og/:slug", __createPrerenderedHttpRouteHandler(');
    expect(prod).toContain('app.post("/og/:slug", __createHttpRouteHandler(');
    expect(prod).toContain('return { paths: [...new Set(paths)], routes: [...new Set(routes)] };');

    const dev = compileRouteTable(
      scan,
      '/app/routes',
      '/app/middleware',
      '/app/crons',
      '/app/queues',
      null,
      { ...baseCompileOptions, dev: true },
    );
    expect(dev).not.toContain('createPrerenderedHttpRouteHandler');
  });
});

describe('createPrerenderedHttpRouteHandler', () => {
  it('serves cached bytes + headers (ignoring query), handles HEAD, falls back on miss, and bypasses during prerendering', async () => {
    const manifest = {
      '/og/hello': {
        file: '__void/prerendered/abc123',
        headers: [
          ['content-type', 'image/png'],
          ['cache-control', 'public, max-age=3600'],
          ['x-multi', 'one'],
          ['x-multi', 'two'],
        ] as Array<[string, string]>,
      },
    };
    const assetsFetch = vi.fn(async (req: Request) => {
      const path = new URL(req.url).pathname;
      if (path === '/__void/prerendered.json') {
        return Response.json(manifest);
      }
      if (path === '/__void/prerendered/abc123') {
        return new Response(new Uint8Array([1, 2, 3, 4]));
      }
      return new Response('Not Found', { status: 404 });
    });

    const liveGet = vi.fn(() => new Response('live-response', { headers: { 'x-live': '1' } }));
    const loadManifest = createPrerenderedRouteManifestLoader();
    let prerendering = false;
    const app = new Hono<{ Bindings: RuntimeEnvironment }>();
    app.get(
      '/og/:slug',
      createPrerenderedHttpRouteHandler(
        async () => ({ GET: liveGet }),
        'GET',
        loadManifest,
        () => prerendering,
      ),
    );
    const env: RuntimeEnvironment = { ASSETS: { fetch: assetsFetch } };

    // Hit with query string (ignored)
    const hit = await app.fetch(new Request('http://localhost/og/hello?v=42'), env);
    expect(hit.status).toBe(200);
    expect(new Uint8Array(await hit.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(hit.headers.get('content-type')).toBe('image/png');
    expect(hit.headers.get('cache-control')).toBe('public, max-age=3600');
    expect(hit.headers.get('x-multi')).toBe('one, two');
    expect(liveGet).not.toHaveBeenCalled();

    // Second hit reuses cached manifest (no second fetch to /__void/prerendered.json)
    const head = await app.fetch(new Request('http://localhost/og/hello', { method: 'HEAD' }), env);
    expect(head.status).toBe(200);
    expect(head.headers.get('content-type')).toBe('image/png');
    expect(await head.text()).toBe('');
    expect(
      assetsFetch.mock.calls.filter(
        ([r]) => new URL(r.url).pathname === '/__void/prerendered.json',
      ),
    ).toHaveLength(1);

    // Unlisted slug falls back to live handler
    const miss = await app.fetch(new Request('http://localhost/og/other'), env);
    expect(await miss.text()).toBe('live-response');
    expect(liveGet).toHaveBeenCalledTimes(1);

    // During build-time prerendering, bypasses manifest even for a listed slug
    prerendering = true;
    const bypass = await app.fetch(new Request('http://localhost/og/hello'), env);
    expect(await bypass.text()).toBe('live-response');
    expect(liveGet).toHaveBeenCalledTimes(2);
  });

  it('executes per-route defineHandler(mw, handler) middleware on prerender hits without running the leaf', async () => {
    const manifest: PrerenderedRouteManifest = {
      '/reports/q1.pdf': {
        file: '__void/prerendered/pdf123',
        headers: [['content-type', 'application/pdf']],
      },
      '/reports/missing-asset.pdf': {
        file: '__void/prerendered/does-not-exist',
        headers: [['content-type', 'application/pdf']],
      },
    };
    const assetsFetch = vi.fn(async (req: Request) => {
      const path = new URL(req.url).pathname;
      if (path === '/__void/prerendered.json') {
        return Response.json(manifest);
      }
      if (path === '/__void/prerendered/pdf123') {
        return new Response('prerendered-pdf-bytes');
      }
      return new Response('Not Found', { status: 404 });
    });

    const mwCalls: Array<string> = [];
    const leafCalls = vi.fn();

    const requireApiKey = defineMiddleware(async (c, next) => {
      mwCalls.push(`auth:${c.req.path}`);
      if (c.req.header('x-api-key') !== 'secret') {
        return c.json({ error: 'Unauthorized' }, 401);
      }
      c.header('x-before-next', 'yes');
      await next();
      c.res.headers.set('x-after-next', 'yes');
    });

    const composedGet = defineHandler(requireApiKey, (c) => {
      leafCalls(c.req.path);
      return new Response('live-pdf-bytes', { headers: { 'content-type': 'application/pdf' } });
    });

    const app = new Hono<{ Bindings: RuntimeEnvironment }>();
    app.get(
      '/reports/:name',
      createPrerenderedHttpRouteHandler(
        async () => ({ GET: composedGet }),
        'GET',
        createPrerenderedRouteManifestLoader(),
      ),
    );
    const env: RuntimeEnvironment = { ASSETS: { fetch: assetsFetch } };

    // Unauthorized request is rejected by per-route middleware before fetching the asset body
    const denied = await app.fetch(new Request('http://localhost/reports/q1.pdf'), env);
    expect(denied.status).toBe(401);
    expect(await denied.json()).toEqual({ error: 'Unauthorized' });
    expect(leafCalls).not.toHaveBeenCalled();
    expect(
      assetsFetch.mock.calls.filter(
        ([r]) => new URL(r.url).pathname === '/__void/prerendered/pdf123',
      ),
    ).toHaveLength(0);

    // Authorized request runs middleware around the prerendered asset without calling leaf
    const allowed = await app.fetch(
      new Request('http://localhost/reports/q1.pdf', { headers: { 'x-api-key': 'secret' } }),
      env,
    );
    expect(allowed.status).toBe(200);
    expect(await allowed.text()).toBe('prerendered-pdf-bytes');
    expect(allowed.headers.get('content-type')).toBe('application/pdf');
    expect(allowed.headers.get('x-before-next')).toBe('yes');
    expect(allowed.headers.get('x-after-next')).toBe('yes');
    expect(leafCalls).not.toHaveBeenCalled();

    // Missing asset file falls back to leaf without running middleware a second time
    mwCalls.length = 0;
    const fallback = await app.fetch(
      new Request('http://localhost/reports/missing-asset.pdf', {
        headers: { 'x-api-key': 'secret' },
      }),
      env,
    );
    expect(fallback.status).toBe(200);
    expect(await fallback.text()).toBe('live-pdf-bytes');
    expect(mwCalls).toEqual(['auth:/reports/missing-asset.pdf']);
    expect(leafCalls).toHaveBeenCalledTimes(1);
  });

  it('blocks external requests to /__void/* internal assets across asset fallback, pages fallback, custom SSR fallback, and asset not-found', async () => {
    const assetsFetch = vi.fn(async () => new Response('secret-manifest-or-body'));
    const env: RuntimeEnvironment = { ASSETS: { fetch: assetsFetch } };
    const blockedPaths = [
      '/__void/prerendered.json',
      '/__void/prerendered/abc123',
      '/%5F%5Fvoid/prerendered.json',
      '/__void%2Fprerendered.json',
      '/foo/../__void/prerendered.json',
      '//__void/prerendered.json',
      '/%2f__void/prerendered.json',
      '///__void/prerendered/abc123',
    ];

    const assetFallback = createAssetFallback({ serveSpaFallback: true });
    for (const path of blockedPaths) {
      const req = new Request(`https://example.com${path}`);
      const res = await assetFallback(req, env, new Response('Not Found', { status: 404 }));
      expect(res.status).toBe(404);
    }

    const pagesApp = new Hono<{ Bindings: RuntimeEnvironment }>();
    const pagesRouting = createRoutingRuntime(pagesApp as unknown as Hono);
    pagesApp.notFound(
      createPagesFallback({
        routing: pagesRouting,
        errors: {
          renderError: () => new Response('Not Found', { status: 404 }),
          serveCustomPage: async () => new Response('Not Found', { status: 404 }),
          notFound: async () => new Response('Not Found', { status: 404 }),
          serverError: async () => new Response('Error', { status: 500 }),
        } as never,
      }),
    );
    for (const path of blockedPaths) {
      const res = await pagesApp.fetch(new Request(`https://example.com${path}`), env);
      expect(res.status).toBe(404);
    }

    const ssrRender = vi.fn(async () => new Response('<html>ssr</html>'));
    const ssrApp = new Hono<{ Bindings: RuntimeEnvironment }>();
    ssrApp.notFound(
      createSsrFallback({
        routing: createRoutingRuntime(ssrApp as unknown as Hono),
        load: async () => ({ render: ssrRender }),
        assets: async () => ({ head: '', body: '', css: '', preloads: '' }),
      }),
    );
    for (const path of blockedPaths) {
      const res = await ssrApp.fetch(
        new Request(`https://example.com${path}`, { headers: { 'sec-fetch-dest': 'image' } }),
        env,
      );
      expect(res.status).toBe(404);
    }
    expect(ssrRender).not.toHaveBeenCalled();

    const assetNotFoundApp = new Hono<{ Bindings: RuntimeEnvironment }>();
    assetNotFoundApp.notFound(
      createAssetNotFound({ routing: createRoutingRuntime(assetNotFoundApp as unknown as Hono) }),
    );
    for (const path of blockedPaths) {
      const res = await assetNotFoundApp.fetch(new Request(`https://example.com${path}`), env);
      expect(res.status).toBe(404);
    }

    expect(assetsFetch).not.toHaveBeenCalled();
  });
});

describe('renderPrerenderRoutes & prerenderPathsResponse', () => {
  it('checks middleware cookies, failures and short circuits before saving handler headers', async () => {
    const app = new Hono();
    let building = true;
    app.fetch = withPrerenderRouteCapture(app.fetch, () => building);
    app.use(async (c, next) => {
      if (c.req.path === '/short') {
        return c.text('middleware only');
      }
      if (c.req.path === '/cookie-before') {
        c.header('Set-Cookie', 'a=1');
      }
      await next();
      if (c.req.path === '/cookie-after') {
        c.header('Set-Cookie', 'b=2');
      }
      if (c.req.path === '/denied') {
        c.res = c.text('Forbidden', 403);
      }
    });
    app.get(
      '/:name',
      createPrerenderedHttpRouteHandler(
        async () => ({ GET: defineHandler((c) => c.json({ ok: true })) }),
        'GET',
        createPrerenderedRouteManifestLoader(),
        () => building,
      ),
    );
    const fetchRoute = (path: string) =>
      app.request(`http://localhost${path}`, {
        headers: { [PRERENDER_ROUTE_REQUEST_HEADER]: '1' },
      });
    const clientDir = join(TMP, 'middleware-errors');
    const result = await renderPrerenderRoutes(
      ['/cookie-before', '/cookie-after', '/denied', '/short'],
      clientDir,
      async (path) => fetchRoute(path),
    );
    expect(result.failed).toEqual([
      { path: '/cookie-before', error: expect.stringContaining('Set-Cookie') },
      { path: '/cookie-after', error: expect.stringContaining('Set-Cookie') },
      { path: '/denied', error: expect.stringContaining('HTTP 403') },
      { path: '/short', error: expect.stringContaining('without running its GET handler') },
    ]);
    expect(existsSync(join(clientDir, '__void', 'prerendered.json'))).toBe(false);
    building = false;
    expect(await (await fetchRoute('/short')).text()).toBe('middleware only');
  });

  it('writes SHA-256 deduplicated files, strips hop-by-hop headers, rejects non-200/Set-Cookie/stream errors, and cleans stale files', async () => {
    const clientDir = join(TMP, 'client');
    mkdirSync(join(clientDir, '__void', 'prerendered'), { recursive: true });
    writeFileSync(join(clientDir, '__void', 'prerendered', 'stale'), 'old');

    const payload = new Uint8Array([10, 20, 30, 40]);
    const res = await renderPrerenderRoutes(
      ['/og/a', '/og/b', '/og/cookie', '/og/redirect', '/og/stream-err'],
      clientDir,
      async (path) => {
        if (path === '/og/a' || path === '/og/b') {
          return new Response(payload, {
            status: 200,
            headers: {
              'content-type': 'image/png',
              'cache-control': 'public, max-age=3600',
              'content-length': '4',
              date: 'Mon, 07 Dec 2026 00:00:00 GMT',
            },
          });
        }
        if (path === '/og/cookie') {
          return new Response('ok', { headers: { 'set-cookie': 'sid=123' } });
        }
        if (path === '/og/redirect') {
          return new Response(null, { status: 302, headers: { location: '/elsewhere' } });
        }
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error('lazy PNG render failed'));
            },
          }),
          { status: 200 },
        );
      },
    );

    expect(res.rendered).toEqual(['/og/a', '/og/b']);
    expect(res.failed).toEqual([
      {
        path: '/og/cookie',
        error: 'prerendered route response must not set cookies (Set-Cookie header)',
      },
      { path: '/og/redirect', error: 'HTTP 302 (prerendered routes must return 200)' },
      { path: '/og/stream-err', error: 'lazy PNG render failed' },
    ]);

    // Stale artifact removed
    expect(existsSync(join(clientDir, '__void', 'prerendered', 'stale'))).toBe(false);

    // Manifest written with deduplicated SHA-256 file and stripped headers
    const manifest = JSON.parse(
      readFileSync(join(clientDir, '__void', 'prerendered.json'), 'utf8'),
    ) as Record<string, { file: string; headers: Array<[string, string]> }>;
    expect(manifest['/og/a'].file).toBe(manifest['/og/b'].file);
    expect(readFileSync(join(clientDir, manifest['/og/a'].file))).toEqual(Buffer.from(payload));
    const headerNames = manifest['/og/a'].headers.map(([k]) => k.toLowerCase());
    expect(headerNames).toContain('content-type');
    expect(headerNames).toContain('cache-control');
    expect(headerNames).not.toContain('content-length');
    expect(headerNames).not.toContain('date');

    // Clean removes both directory and manifest
    cleanPrerenderedRoutesOutput(clientDir);
    expect(existsSync(join(clientDir, '__void', 'prerendered.json'))).toBe(false);
    expect(existsSync(join(clientDir, '__void', 'prerendered'))).toBe(false);
  });

  it('drops concurrency to 1 when throttle.throttleToSerial() is triggered', async () => {
    const clientDir = join(TMP, 'client-throttle');
    const throttle = createPrerenderThrottleController();
    let active = 0;
    let peakInitialWave = 0;
    let wave2Active = 0;
    let startedInWave2 = 0;
    let peakWave2Active = 0;
    let startedCount = 0;

    const result = await renderPrerenderRoutes(
      ['/1', '/2', '/3', '/4', '/5', '/6', '/7', '/8'],
      clientDir,
      async (path) => {
        const order = startedCount++;
        const isWave2 = order >= 4;
        active++;
        if (isWave2) {
          startedInWave2++;
          wave2Active++;
          peakWave2Active = Math.max(peakWave2Active, wave2Active);
        } else {
          peakInitialWave = Math.max(peakInitialWave, active);
          if (peakInitialWave >= 2 && !throttle.throttled) {
            throttle.throttleToSerial();
          }
        }
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 10);
        });
        active--;
        if (isWave2) {
          wave2Active--;
        }
        return new Response(path);
      },
      undefined,
      { concurrency: 4, throttle },
    );

    expect(result.rendered).toHaveLength(8);
    expect(result.failed).toEqual([]);
    // Wait until workers 1..3 exit after their first in-flight task, then only worker 0 runs
    expect(throttle.throttled).toBe(true);
    expect(peakInitialWave).toBeGreaterThan(1);
    expect(startedInWave2).toBe(4);
    expect(peakWave2Active).toBe(1);
  });

  it('round-trips both paths and routes through prerenderPathsResponse', async () => {
    const res = await prerenderPathsResponse(async () => ({
      paths: ['/about'],
      routes: ['/og/hello'],
    }));
    expect(await readPrerenderCollectionResponse(res)).toEqual({
      paths: ['/about'],
      routes: ['/og/hello'],
    });
  });

  it('matches slugs with spaces and non-ASCII characters identically at build time and request time', async () => {
    const { buildPrerenderPath } = await import('../../src/runtime/routing/prerender-path.ts');
    const paths = [
      buildPrerenderPath('/og/:slug', { slug: 'hello world' }, 'routes/og/[slug].ts', 0),
      buildPrerenderPath('/og/:slug', { slug: 'café-日本語' }, 'routes/og/[slug].ts', 1),
    ];
    expect(paths).toEqual(['/og/hello%20world', '/og/caf%C3%A9-%E6%97%A5%E6%9C%AC%E8%AA%9E']);

    const app = new Hono();
    const manifest: PrerenderedRouteManifest = Object.fromEntries(
      paths.map((pathname) => [
        pathname,
        {
          file: `/__void/prerendered/${encodeURIComponent(pathname)}`,
          headers: [['content-type', 'text/plain']],
        },
      ]),
    );
    const getManifest = createPrerenderedRouteManifestLoader();
    let liveCalled = 0;
    app.get(
      '/og/:slug',
      createPrerenderedHttpRouteHandler(
        async () => ({
          GET: () => {
            liveCalled++;
            return new Response('live');
          },
        }),
        'GET',
        getManifest,
      ),
    );

    const assets = {
      async fetch(input: RequestInfo | URL) {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const pathname = new URL(url).pathname;
        if (pathname === '/__void/prerendered.json') {
          return new Response(JSON.stringify(manifest));
        }
        return new Response(`asset:${pathname}`);
      },
    };

    const spaceRes = await app.fetch(new Request('https://example.com/og/hello world'), {
      ASSETS: assets,
    });
    expect(await spaceRes.text()).toBe(`asset:${manifest['/og/hello%20world'].file}`);

    const unicodeRes = await app.fetch(new Request('https://example.com/og/café-日本語'), {
      ASSETS: assets,
    });
    expect(await unicodeRes.text()).toBe(
      `asset:${manifest['/og/caf%C3%A9-%E6%97%A5%E6%9C%AC%E8%AA%9E'].file}`,
    );
    expect(liveCalled).toBe(0);
  });

  it('canonicalizes static non-ASCII/space routes, sub-delims, lowercase percent-escapes, and preserves %2F boundaries', async () => {
    expect(canonicalizePrerenderPathname('/café.txt')).toBe('/caf%C3%A9.txt');
    expect(canonicalizePrerenderPathname('/caf%c3%a9.txt')).toBe('/caf%C3%A9.txt');
    expect(canonicalizePrerenderPathname('/my feed.xml')).toBe('/my%20feed.xml');
    expect(canonicalizePrerenderPathname('/tags/c:d')).toBe('/tags/c%3Ad');
    expect(canonicalizePrerenderPathname('/tags/c%3Ad')).toBe('/tags/c%3Ad');
    expect(canonicalizePrerenderPathname('/tags/x+y')).toBe('/tags/x%2By');
    expect(canonicalizePrerenderPathname('/tags/a%2fb')).toBe('/tags/a%2Fb');
    expect(canonicalizePrerenderPathname('/tags/a/b')).toBe('/tags/a/b');

    const clientDir = join(TMP, 'canonical-client');
    mkdirSync(clientDir, { recursive: true });
    await renderPrerenderRoutes(
      ['/café.txt', '/my feed.xml', '/tags/c%3Ad', '/tags/./x%2By', '/tags/drafts/../caf%C3%A9'],
      clientDir,
      async (path) =>
        new Response(`body:${path}`, {
          status: 200,
          headers: {
            'content-type': 'text/plain',
            'mf-content-encoding': 'gzip',
          },
        }),
    );

    const rawManifest = readFileSync(join(clientDir, '__void', 'prerendered.json'), 'utf8');
    // Compact JSON (no pretty-print newlines).
    expect(rawManifest).not.toContain('\n');
    const manifest = JSON.parse(rawManifest) as PrerenderedRouteManifest;
    expect(Object.keys(manifest)).toEqual([
      '/caf%C3%A9.txt',
      '/my%20feed.xml',
      '/tags/c%3Ad',
      '/tags/caf%C3%A9',
      '/tags/x%2By',
    ]);
    // Miniflare internal mf-content-encoding header must be stripped.
    for (const entry of Object.values(manifest)) {
      expect(entry.headers.map(([k]) => k.toLowerCase())).not.toContain('mf-content-encoding');
    }

    const app = new Hono();
    const getManifest = createPrerenderedRouteManifestLoader();
    let liveCalled = 0;
    const liveHandler = () => {
      liveCalled++;
      return new Response('live');
    };
    for (const pattern of ['/café.txt', '/my feed.xml', '/tags/:tag']) {
      app.get(
        pattern,
        createPrerenderedHttpRouteHandler(async () => ({ GET: liveHandler }), 'GET', getManifest),
      );
    }

    const assets = {
      async fetch(input: RequestInfo | URL) {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const pathname = new URL(url).pathname;
        if (pathname === '/__void/prerendered.json') {
          return new Response(rawManifest);
        }
        const filePath = join(clientDir, pathname.slice(1));
        return new Response(readFileSync(filePath));
      },
    };

    for (const reqUrl of [
      'https://example.com/caf%C3%A9.txt',
      'https://example.com/caf%c3%a9.txt',
      'https://example.com/my%20feed.xml',
      'https://example.com/tags/c:d',
      'https://example.com/tags/x+y',
      'https://example.com/tags/caf%c3%a9',
    ]) {
      const res = await app.fetch(new Request(reqUrl), { ASSETS: assets });
      expect(res.status).toBe(200);
      expect(await res.text()).toMatch(/^body:\//);
    }
    expect(liveCalled).toBe(0);
  });

  it('excludes unnamed catch-all [...] routes from prerendering while keeping named [...slug]', () => {
    const unnamed = {
      ...parseRouteFilename('docs/[...].ts'),
      methods: ['GET'],
      prerender: true,
      hasGetPrerenderPaths: true,
    };
    expect(hasUnnamedCatchAll(unnamed)).toBe(true);
    expect(isPrerenderedRoute(unnamed)).toBe(false);

    const named = {
      ...parseRouteFilename('docs/[...slug].ts'),
      methods: ['GET'],
      prerender: true,
      hasGetPrerenderPaths: true,
    };
    expect(hasUnnamedCatchAll(named)).toBe(false);
    expect(isPrerenderedRoute(named)).toBe(true);
  });

  it('caches a verified 404 manifest per isolate while retrying transient 500 responses', async () => {
    const loader404 = createPrerenderedRouteManifestLoader();
    const fetch404 = vi.fn(async () => new Response('Not Found', { status: 404 }));
    const env404 = { ASSETS: { fetch: fetch404 } } as unknown as RuntimeEnvironment;

    expect(await loader404(new Request('https://example.com/a'), env404)).toEqual({});
    expect(await loader404(new Request('https://example.com/b'), env404)).toEqual({});
    expect(fetch404).toHaveBeenCalledTimes(1);

    const loader500 = createPrerenderedRouteManifestLoader();
    let calls = 0;
    const fetch500 = vi.fn(async () => {
      calls++;
      if (calls === 1) {
        return new Response('Error', { status: 500 });
      }
      return new Response(JSON.stringify({ '/ok': { file: '__void/prerendered/x', headers: [] } }));
    });
    const env500 = { ASSETS: { fetch: fetch500 } } as unknown as RuntimeEnvironment;

    expect(await loader500(new Request('https://example.com/ok'), env500)).toBeNull();
    expect(await loader500(new Request('https://example.com/ok'), env500)).toEqual({
      '/ok': { file: '__void/prerendered/x', headers: [] },
    });
    expect(fetch500).toHaveBeenCalledTimes(2);
  });

  it('rejects 302 redirects to 200 routes and surfaces lazy stream render errors verbatim across Miniflare', async () => {
    const root = join(TMP, 'miniflare-prerender-errors');
    const workerDir = join(root, 'dist', 'ssr');
    const clientDir = join(root, 'dist', 'client');
    const persistDir = join(root, '.void');
    mkdirSync(workerDir, { recursive: true });
    mkdirSync(clientDir, { recursive: true });
    writeFileSync(
      join(workerDir, 'wrangler.json'),
      JSON.stringify({
        name: 'prerender-errors-test',
        main: './index.js',
        compatibility_date: '2026-03-24',
      }),
    );
    writeFileSync(
      join(workerDir, 'index.js'),
      `
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/__void/prerender-paths" && request.method === "POST") {
      return Response.json({ paths: [], routes: ["/redirect-me", "/lazy-fail"] });
    }
    if (url.pathname === "/redirect-me") {
      return Response.redirect("http://localhost/target", 302);
    }
    if (url.pathname === "/target") {
      return new Response("target-ok", { status: 200 });
    }
    if (url.pathname === "/lazy-fail") {
      return new Response("CLOUDFLARE_API_TOKEN is missing Account → Browser Run - Edit permission…", {
        status: 500,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          ${JSON.stringify(PRERENDER_ERROR_HEADER)}: "1",
        },
      });
    }
    return new Response("Not Found", { status: 404 });
  },
};
`,
    );

    const result = await prerenderPages({
      root,
      workerDir,
      persistDir,
      clientDir,
      prerenderStaticPages: false,
    });
    expect(result.rendered).toEqual([]);
    expect(result.failed).toEqual([
      { path: '/redirect-me', error: 'HTTP 302 (prerendered routes must return 200)' },
      {
        path: '/lazy-fail',
        error: 'CLOUDFLARE_API_TOKEN is missing Account → Browser Run - Edit permission…',
      },
    ]);
  });

  it('materializes failing lazy streams during prerender and returns UTF-8 error bodies safely', async () => {
    const message = 'CLOUDFLARE_API_TOKEN is missing Account → Browser Run - Edit permission…';
    const app = new Hono();
    app.get(
      '/og/boom',
      createPrerenderedHttpRouteHandler(
        async () => ({
          GET: () =>
            new Response(
              new ReadableStream({
                pull(controller) {
                  controller.error(new Error(message));
                },
              }),
              { status: 200, headers: { 'content-type': 'image/png' } },
            ),
        }),
        'GET',
        createPrerenderedRouteManifestLoader(),
        () => true,
      ),
    );

    const res = await app.fetch(new Request('https://example.com/og/boom'));
    expect(res.status).toBe(500);
    expect(res.headers.get(PRERENDER_ERROR_HEADER)).toBe('1');
    expect(await res.text()).toBe(message);
  });

  it('scopes __voidCollectPrerenderPaths via JSON body when flagged routes exist and omits scope boilerplate otherwise', () => {
    const baseOptions: CompileOptions = {
      runtimeEnvPath: '/resolved/env.mjs',
      projectRoot: '/project',
      homeDir: '/home/test',
      webSocketRuntimePath: '/resolved/ws.mjs',
      reactRefresh: false,
      auth: null,
    };
    const emptyPages = { pages: [], layouts: [], namedLayouts: [] };
    const dynamicPage = {
      componentId: 'pages/blog/[slug].tsx',
      componentPath: '/project/pages/blog/[slug].tsx',
      serverPath: null,
      pattern: '/blog/:slug',
      params: ['slug'],
      catchAll: false,
      methods: [],
      ssrMode: 'auto' as const,
      prerenderMode: 'auto' as const,
      renderMode: 'server' as const,
      shouldPrerender: true,
      hasGetPrerenderPaths: true,
    };
    const flaggedRoute: RouteDefinition = {
      pattern: '/og/:slug',
      methods: ['GET'],
      params: ['slug'],
      catchAll: false,
      env: null,
      filePath: 'og/[slug].ts',
      prerender: true,
      hasGetPrerenderPaths: true,
    };

    const withoutFlagged = compileRouteTable(
      {
        routes: [],
        middleware: [],
        jobs: [],
        queues: [],
        pages: { ...emptyPages, pages: [dynamicPage] },
      },
      '/project/routes',
      '/project/middleware',
      '/project/crons',
      '/project/queues',
      null,
      baseOptions,
      { pagesDir: '/project/pages', pagesDirRelative: 'pages', clientEntryId: 'virtual:client' },
    );
    expect(withoutFlagged).not.toContain('includePages');
    expect(withoutFlagged).not.toContain('includeRoutes');

    const withFlagged = compileRouteTable(
      {
        routes: [flaggedRoute],
        middleware: [],
        jobs: [],
        queues: [],
        pages: { ...emptyPages, pages: [dynamicPage] },
      },
      '/project/routes',
      '/project/middleware',
      '/project/crons',
      '/project/queues',
      null,
      baseOptions,
      { pagesDir: '/project/pages', pagesDirRelative: 'pages', clientEntryId: 'virtual:client' },
    );
    expect(withFlagged).toContain('if (includePages)');
    expect(withFlagged).toContain('if (includeRoutes)');
  });

  it('honors custom concurrency and throttleToSerial in renderPrerenderPaths', async () => {
    const clientDir = join(TMP, 'static-pages-concurrency');
    mkdirSync(clientDir, { recursive: true });
    const throttle = createPrerenderThrottleController();
    let active = 0;
    let peakBeforeThrottle = 0;
    let wave2Active = 0;
    let startedAfterInitialWave = 0;
    let peakWave2Active = 0;

    const paths = Array.from({ length: 18 }, (_, idx) => `/p-${idx}`);
    let startedCount = 0;
    await renderPrerenderPaths(
      paths,
      clientDir,
      async (path) => {
        const order = startedCount++;
        const isWave2 = order >= 12;
        active++;
        if (isWave2) {
          startedAfterInitialWave++;
          wave2Active++;
          peakWave2Active = Math.max(peakWave2Active, wave2Active);
        } else {
          peakBeforeThrottle = Math.max(peakBeforeThrottle, active);
          if (peakBeforeThrottle >= 6 && !throttle.throttled) {
            throttle.throttleToSerial();
          }
        }
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 10);
        });
        active--;
        if (isWave2) {
          wave2Active--;
        }
        return new Response(`<html><body>${path}</body></html>`, {
          headers: { 'content-type': 'text/html' },
        });
      },
      undefined,
      undefined,
      'cloudflare',
      { concurrency: 12, throttle },
    );

    expect(peakBeforeThrottle).toBeGreaterThan(4);
    expect(startedAfterInitialWave).toBe(6);
    expect(peakWave2Active).toBe(1);
  });

  it('reports page vs route vs path failure kinds accurately', () => {
    expect(
      prerenderFailureKind({ failedPages: [], failedRoutes: [{ path: '/a', error: 'err' }] }),
    ).toBe('route');
    expect(
      prerenderFailureKind({ failedPages: [{ path: '/p', error: 'err' }], failedRoutes: [] }),
    ).toBe('page');
    expect(
      prerenderFailureKind({
        failedPages: [{ path: '/p', error: 'err' }],
        failedRoutes: [{ path: '/a', error: 'err' }],
      }),
    ).toBe('path');
    expect(() =>
      assertNoPrerenderFailures(
        [{ path: '/feed.xml', error: 'HTTP 500' }],
        prerenderFailureKind({
          failedPages: [],
          failedRoutes: [{ path: '/feed.xml', error: 'HTTP 500' }],
        }),
      ),
    ).toThrow('1 route(s) failed to prerender');
  });

  it('syncs only __void/prerendered* on server builds and cleans stale artifacts when last route opts out', async () => {
    const clientDir = join(TMP, 'sync-client');
    const assetsDir = join(TMP, 'sync-assets');
    mkdirSync(join(clientDir, '__void', 'prerendered'), { recursive: true });
    mkdirSync(join(clientDir, 'assets'), { recursive: true });
    mkdirSync(assetsDir, { recursive: true });
    writeFileSync(join(clientDir, 'assets', 'app.js'), 'console.log(1)');
    writeFileSync(join(clientDir, '__void', 'prerendered.json'), '{}');
    writeFileSync(join(clientDir, '__void', 'prerendered', 'abc'), 'body');

    syncPrerenderedAssetsToWorker(clientDir, assetsDir, { fullClient: false });
    expect(existsSync(join(assetsDir, '__void', 'prerendered.json'))).toBe(true);
    expect(existsSync(join(assetsDir, '__void', 'prerendered', 'abc'))).toBe(true);
    expect(existsSync(join(assetsDir, 'assets', 'app.js'))).toBe(false);

    // Node prerenderPlugin has no closeBundle hook (prevents double prerender with pages/)
    // and cleans stale dist/client/__void/prerendered* when no routes remain flagged.
    const nodeRoot = join(TMP, 'node-stale-cleanup');
    const nodeClientDir = join(nodeRoot, 'dist', 'client');
    mkdirSync(join(nodeClientDir, '__void', 'prerendered'), { recursive: true });
    mkdirSync(join(nodeRoot, 'routes'), { recursive: true });
    writeFileSync(join(nodeRoot, 'routes', 'health.ts'), 'export const GET = () => "ok";\n');
    writeFileSync(join(nodeClientDir, '__void', 'prerendered.json'), '{}');
    writeFileSync(join(nodeClientDir, '__void', 'prerendered', 'stale'), 'old');

    const plugin = prerenderPlugin(nodeRoot, { target: 'node', output: 'server' });
    expect(plugin.closeBundle).toBeUndefined();
    const buildAppHook = plugin.buildApp;
    expect(typeof buildAppHook === 'object' && typeof buildAppHook.handler === 'function').toBe(
      true,
    );
    if (typeof buildAppHook === 'object' && typeof buildAppHook.handler === 'function') {
      await buildAppHook.handler.call({} as never, {} as never);
    }
    expect(existsSync(join(nodeClientDir, '__void', 'prerendered.json'))).toBe(false);
    expect(existsSync(join(nodeClientDir, '__void', 'prerendered', 'stale'))).toBe(false);
  });

  it('emits accurate scanner warnings without duplicates and warns on export * from', async () => {
    const root = join(TMP, 'scanner-warnings');
    const routesDir = join(root, 'routes');
    mkdirSync(routesDir, { recursive: true });
    // #33: invalid prerender alongside getPrerenderPaths() should warn once, not twice
    writeFileSync(
      join(routesDir, 'invalid.ts'),
      `export const prerender = Boolean(1);\nexport function getPrerenderPaths() { return []; }\nexport const GET = () => 'ok';\n`,
    );
    // #34B: export * from should warn
    writeFileSync(
      join(routesDir, 'wildcard.ts'),
      `export * from './shared.ts';\nexport const GET = () => 'ok';\n`,
    );
    // prerender = true without GET
    writeFileSync(
      join(routesDir, 'post-only.ts'),
      `export const prerender = true;\nexport const POST = () => 'ok';\n`,
    );
    // dynamic prerender = true without getPrerenderPaths
    mkdirSync(join(routesDir, 'items'), { recursive: true });
    writeFileSync(
      join(routesDir, 'items', '[id].ts'),
      `export const prerender = true;\nexport const GET = () => 'ok';\n`,
    );
    // unnamed catch-all with prerender = true
    mkdirSync(join(routesDir, 'files'), { recursive: true });
    writeFileSync(
      join(routesDir, 'files', '[...].ts'),
      `export const prerender = true;\nexport const GET = () => 'ok';\n`,
    );

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { scan } = await analyzeApplication(root, { config: readConfig(root) });
      expect(scan.routes.find((r) => r.filePath === 'files/[...].ts')?.prerender).toBe(true);
      const messages = logSpy.mock.calls.map((args) => args.map(String).join(' '));
      const invalidWarnings = messages.filter((m) => m.includes('invalid.ts'));
      expect(invalidWarnings).toHaveLength(1);
      expect(invalidWarnings[0]).toContain('is ignored');
      expect(
        messages.some(
          (m) =>
            m.includes('wildcard.ts') &&
            m.includes('export * from') &&
            m.includes('Void does not see route exports through it') &&
            m.includes('export { GET }'),
        ),
      ).toBe(true);
      expect(
        messages.some((m) => m.includes('post-only.ts') && m.includes('without a `GET`')),
      ).toBe(true);
      expect(
        messages.some(
          (m) =>
            m.includes('items/[id].ts') && m.includes('without exporting `getPrerenderPaths()`'),
        ),
      ).toBe(true);
      expect(
        messages.some((m) => m.includes('files/[...].ts') && m.includes('unnamed catch-all')),
      ).toBe(true);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('uses configured routesDir relative path in buildPrerenderPath labels and preserves trailingSlash routes', () => {
    const baseOptions: CompileOptions = {
      runtimeEnvPath: '/resolved/env.mjs',
      projectRoot: '/project',
      homeDir: '/home/test',
      webSocketRuntimePath: '/resolved/ws.mjs',
      reactRefresh: false,
      auth: null,
      trailingSlash: true,
    };
    const flaggedRoute: RouteDefinition = {
      pattern: '/og/:slug',
      methods: ['GET'],
      params: ['slug'],
      catchAll: false,
      env: null,
      filePath: 'og/[slug].ts',
      prerender: true,
      hasGetPrerenderPaths: true,
    };

    const compiled = compileRouteTable(
      {
        routes: [flaggedRoute],
        middleware: [],
        jobs: [],
        queues: [],
        pages: { pages: [], layouts: [], namedLayouts: [] },
      },
      '/project/src/routes',
      '/project/src/middleware',
      '/project/src/crons',
      '/project/src/queues',
      null,
      baseOptions,
    );
    expect(compiled).toContain('"src/routes/og/[slug].ts"');
    expect(compiled).not.toContain('"routes/og/[slug].ts"');
    expect(compiled).toContain('routes: [...new Set(routes)]');
  });

  it('handles malformed manifest, prototype keys, failed manifest reload, and global middleware + headers on prerender hits', async () => {
    // 1. Malformed manifest does not crash and falls back to live handler
    const malformedAssets = vi.fn(async () => new Response('{not-json', { status: 200 }));
    const liveLeaf = vi.fn(() => new Response('live-fallback'));
    const appMalformed = new Hono<{ Bindings: RuntimeEnvironment }>();
    appMalformed.get(
      '/feed.xml',
      createPrerenderedHttpRouteHandler(
        async () => ({ GET: liveLeaf }),
        'GET',
        createPrerenderedRouteManifestLoader(),
      ),
    );
    const malformedRes = await appMalformed.fetch(new Request('http://localhost/feed.xml'), {
      ASSETS: { fetch: malformedAssets },
    });
    expect(malformedRes.status).toBe(200);
    expect(await malformedRes.text()).toBe('live-fallback');

    // 2. Prototype keys (__proto__, constructor, toString) never match inherited Object properties
    const protoAssets = vi.fn(
      async () =>
        new Response(
          '{"/ok":{"file":"__void/prerendered/ok","headers":[]},"__proto__":{"file":"bad","headers":[]}}',
          {
            status: 200,
          },
        ),
    );
    const protoLeaf = defineHandler((c) => c.text(`live:${new URL(c.req.url).pathname}`));
    const appProto = new Hono<{ Bindings: RuntimeEnvironment }>();
    appProto.get(
      '/:key',
      createPrerenderedHttpRouteHandler(
        async () => ({ GET: protoLeaf }),
        'GET',
        createPrerenderedRouteManifestLoader(),
      ),
    );
    const ctorRes = await appProto.fetch(new Request('http://localhost/constructor'), {
      ASSETS: { fetch: protoAssets },
    });
    expect(await ctorRes.text()).toBe('live:/constructor');

    // 3. Transient manifest failure (500) is NOT cached so a subsequent healthy ASSETS call succeeds
    let healthy = false;
    const flakyAssets = vi.fn(async (req: Request) => {
      const p = new URL(req.url).pathname;
      if (p === '/__void/prerendered.json') {
        if (!healthy) {
          return new Response('boom', { status: 500 });
        }
        return Response.json({
          '/card': { file: '__void/prerendered/card1', headers: [['x-source', 'prerendered']] },
        });
      }
      if (p === '/__void/prerendered/card1') {
        return new Response('cached-body', { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    });
    const flakyLeaf = vi.fn(() => new Response('live-card'));
    const appFlaky = new Hono<{ Bindings: RuntimeEnvironment }>();
    // Global middleware + response header rule
    appFlaky.use('*', async (c, next) => {
      await next();
      c.header('x-global-mw', 'ran');
    });
    appFlaky.get(
      '/card',
      createPrerenderedHttpRouteHandler(
        async () => ({ GET: flakyLeaf }),
        'GET',
        createPrerenderedRouteManifestLoader(),
      ),
    );

    const first = await appFlaky.fetch(new Request('http://localhost/card'), {
      ASSETS: { fetch: flakyAssets },
    });
    expect(await first.text()).toBe('live-card');
    expect(first.headers.get('x-global-mw')).toBe('ran');

    healthy = true;
    const second = await appFlaky.fetch(new Request('http://localhost/card'), {
      ASSETS: { fetch: flakyAssets },
    });
    expect(await second.text()).toBe('cached-body');
    expect(second.headers.get('x-source')).toBe('prerendered');
    expect(second.headers.get('x-global-mw')).toBe('ran');
  });

  it.each([
    ['/', '/'],
    ['/feed.xml', '/feed.xml'],
    ['/og/a..b', '/og/a..b'],
    ['/.well-known/card', '/.well-known/card'],
    ['/.', '/'],
    ['/og/.', '/og/'],
    ['/og/..', '/'],
    ['/og/drafts/..', '/og/'],
    ['/og/./current', '/og/current'],
    ['/og/a/../b', '/og/b'],
    ['/og/%2e/current', '/og/current'],
    ['/og/%2e%2e/secret', '/secret'],
    ['/og/.%2E/secret', '/secret'],
    ['/og/%2E./secret', '/secret'],
    ['/og//./card/', '/og//card/'],
    ['/og//../card', '/og/card'],
    ['/og/a%2Fb/../card', '/og/card'],
    ['/og/%252e%252e/card', '/og/%252e%252e/card'],
  ])('canonicalizes prerender route %s to %s', (path, expected) => {
    expect(canonicalizePrerenderPathname(path)).toBe(expected);
  });

  it.each([
    '',
    'relative/path',
    '../../asd',
    './foo',
    '../foo',
    String.raw`\/evil.example/foo`,
    '//evil.example/og',
    '///triple',
  ])('requires a root-relative prerender route: %j', (path) => {
    expect(() => canonicalizePrerenderPathname(path)).toThrow('must start with a single "/"');
  });

  it.each(['/..', '/../../qwe', '/asd/../../../../qwe', '/asd/%2e%2e/%2e%2e/qwe'])(
    'rejects traversal above the route root: %s',
    (path) => {
      expect(() => canonicalizePrerenderPathname(path)).toThrow('goes above the route root');
    },
  );

  it('fetches and records canonical paths and reports invalid inputs without fetching them', async () => {
    const clientDir = join(TMP, 'client-unsafe-paths');
    const fetched: Array<string> = [];
    const result = await renderPrerenderRoutes(
      [
        '/og/valid',
        '/og/a/../b',
        '/asd/../../../../qwe',
        '/og/../../api/posts.json',
        '/og/%2e%2e/secret',
        '/og/%2e/current',
        '/og/..//other.example',
        '//evil.example/og',
        'relative/path',
      ],
      clientDir,
      async (path) => {
        fetched.push(path);
        return new Response(`ok:${path}`, {
          headers: { 'content-type': 'text/plain' },
        });
      },
    );

    expect(fetched).toEqual(['/og/valid', '/og/b', '/secret', '/og/current']);
    expect(result.failed).toEqual([
      { path: '/asd/../../../../qwe', error: 'prerender route path goes above the route root' },
      { path: '/og/../../api/posts.json', error: 'prerender route path goes above the route root' },
      {
        path: '/og/..//other.example',
        error: 'prerender route path resolves to a path starting with "//"',
      },
      { path: '//evil.example/og', error: 'prerender route path must start with a single "/"' },
      { path: 'relative/path', error: 'prerender route path must start with a single "/"' },
    ]);
    const manifest = JSON.parse(
      readFileSync(join(clientDir, '__void', 'prerendered.json'), 'utf8'),
    ) as Record<string, { file: string }>;
    expect(Object.keys(manifest)).toEqual([...fetched].sort());
  });
});

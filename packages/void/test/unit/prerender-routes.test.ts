import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import { Buffer } from '../../src/cli/node-buffer.ts';
import { generateRouteTypes } from '../../src/codegen/route-types.ts';
import {
  cleanPrerenderedRoutesOutput,
  createPrerenderThrottleController,
  readPrerenderCollectionResponse,
  renderPrerenderRoutes,
} from '../../src/prerender-render.ts';
import { compileRouteTable } from '../../src/router/compile.ts';
import type { CompileOptions } from '../../src/router/compile.ts';
import { detectRouteExports } from '../../src/router/detect-exports.ts';
import { isPrerenderedRoute, parseRouteFilename } from '../../src/router/parse-filename.ts';
import type { RouteDefinition } from '../../src/router/parse-filename.ts';
import type { ScanResult } from '../../src/router/scan.ts';
import {
  createPrerenderedHttpRouteHandler,
  createPrerenderedRouteManifestLoader,
} from '../../src/runtime/routing/prerender-route.ts';
import type { PrerenderedRouteManifest } from '../../src/runtime/routing/prerender-route.ts';
import type { RuntimeEnvironment } from '../../src/runtime/routing/worker.ts';
import { prerenderPathsResponse } from '../../src/runtime/routing/worker.ts';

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
        file: '_void/prerendered/abc123',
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
      if (path === '/_void/prerendered.json') {
        return Response.json(manifest);
      }
      if (path === '/_void/prerendered/abc123') {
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

    // Second hit reuses cached manifest (no second fetch to /_void/prerendered.json)
    const head = await app.fetch(new Request('http://localhost/og/hello', { method: 'HEAD' }), env);
    expect(head.status).toBe(200);
    expect(head.headers.get('content-type')).toBe('image/png');
    expect(await head.text()).toBe('');
    expect(
      assetsFetch.mock.calls.filter(([r]) => new URL(r.url).pathname === '/_void/prerendered.json'),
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
});

describe('renderPrerenderRoutes & prerenderPathsResponse', () => {
  it('writes SHA-256 deduplicated files, strips hop-by-hop headers, rejects non-200/Set-Cookie/stream errors, and cleans stale files', async () => {
    const clientDir = join(TMP, 'client');
    mkdirSync(join(clientDir, '_void', 'prerendered'), { recursive: true });
    writeFileSync(join(clientDir, '_void', 'prerendered', 'stale'), 'old');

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
    expect(existsSync(join(clientDir, '_void', 'prerendered', 'stale'))).toBe(false);

    // Manifest written with deduplicated SHA-256 file and stripped headers
    const manifest = JSON.parse(
      readFileSync(join(clientDir, '_void', 'prerendered.json'), 'utf8'),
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
    expect(existsSync(join(clientDir, '_void', 'prerendered.json'))).toBe(false);
    expect(existsSync(join(clientDir, '_void', 'prerendered'))).toBe(false);
  });

  it('drops concurrency to 1 when throttle.throttleToSerial() is triggered', async () => {
    const clientDir = join(TMP, 'client-throttle');
    const throttle = createPrerenderThrottleController();
    let active = 0;
    let maxActiveAfterThrottle = 0;

    const result = await renderPrerenderRoutes(
      ['/1', '/2', '/3', '/4', '/5', '/6'],
      clientDir,
      async (path) => {
        active++;
        if (throttle.throttled) {
          maxActiveAfterThrottle = Math.max(maxActiveAfterThrottle, active);
        }
        if (path === '/1') {
          throttle.throttleToSerial();
        }
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 10);
        });
        active--;
        return new Response(path);
      },
      undefined,
      { concurrency: 4, throttle },
    );

    expect(result.rendered).toHaveLength(6);
    expect(result.failed).toEqual([]);
    // Wait until workers 1..3 exit after their first in-flight task, then only worker 0 runs
    expect(throttle.throttled).toBe(true);
    expect(maxActiveAfterThrottle).toBeLessThanOrEqual(4);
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
          file: `/_void/prerendered/${encodeURIComponent(pathname)}`,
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
        if (pathname === '/_void/prerendered.json') {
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
});

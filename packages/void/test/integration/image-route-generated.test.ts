import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { resolveImageConfig } from '../../src/image-config.ts';
import { compileRouteTable, compileWorkerEntry } from '../../src/router/compile.ts';
import type { PagesCompileOptions } from '../../src/router/compile.ts';
import type { ScanResult } from '../../src/router/scan.ts';

const runtimeSource = (file: string) => join(import.meta.dirname, '../../src/runtime', file);
const fixtures = join(import.meta.dirname, '../fixtures/images');

let directory: string;
let runtime: Miniflare | undefined;
let pagesDirectory: string;
let pagesRuntime: Miniflare | undefined;
let assetsDirectory: string;
let assetsRuntime: Miniflare | undefined;

const CHROME = 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8';

/** Builds the generated Worker of an app in `directory` and starts it over `directory/client`. */
async function startWorker(
  directory: string,
  scan: ScanResult,
  pages: PagesCompileOptions | null = null,
  modules: Record<string, string> = {},
  image?: Parameters<typeof resolveImageConfig>[0],
  headerRules?: Array<{ pattern: string; headers: Array<[string, string]> }>,
): Promise<Miniflare> {
  const assets = join(directory, 'client');
  const output = join(directory, 'output');
  const routeTable = join(directory, 'generated-routes.ts');
  const entry = join(directory, 'generated-worker.ts');
  writeFileSync(
    routeTable,
    compileRouteTable(
      scan,
      join(directory, 'routes'),
      join(directory, 'middleware'),
      join(directory, 'crons'),
      join(directory, 'queues'),
      null,
      {
        runtimeEnvPath: runtimeSource('env/runtime.ts'),
        projectRoot: directory,
        homeDir: tmpdir(),
        reactRefresh: false,
        auth: null,
        assetsDir: 'assets',
        ...(headerRules && { headerRules }),
        images: { config: resolveImageConfig(image, { root: directory, dev: false }) },
      },
      pages,
    ),
  );
  writeFileSync(entry, compileWorkerEntry({ runtimeEnvPath: runtimeSource('env/runtime.ts') }));
  // Vitest runs with NODE_ENV=test, which Vite builds as development
  // (`import.meta.env.DEV`). A deployed Worker is a production build.
  const nodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    await build({
      configFile: false,
      logLevel: 'silent',
      plugins: [
        {
          name: 'image-route-fixture',
          enforce: 'pre',
          resolveId(id) {
            if (id.endsWith('/dist/runtime/routing/index.mjs')) {
              return runtimeSource('routing/index.ts');
            }
            if (id === 'virtual:void-routes') {
              return routeTable;
            }
            return modules[id] ?? null;
          },
        },
      ],
      ssr: { noExternal: true },
      build: {
        outDir: output,
        emptyOutDir: true,
        ssr: entry,
        target: 'esnext',
        rollupOptions: {
          external: [/^cloudflare:/, /^node:/],
          output: { entryFileNames: 'worker.mjs', codeSplitting: false },
        },
      },
    });
  } finally {
    process.env.NODE_ENV = nodeEnv;
  }
  return new Miniflare(
    convertV4MiniflareOptions({
      compatibilityDate: '2026-07-01',
      compatibilityFlags: ['nodejs_compat'],
      modules: true,
      modulesRoot: output,
      scriptPath: join(output, 'worker.mjs'),
      images: { binding: 'IMAGES' },
      assets: {
        directory: assets,
        binding: 'ASSETS',
        run_worker_first: true,
        routerConfig: { has_user_worker: true },
        assetConfig: { not_found_handling: 'none' },
      },
    }),
  );
}

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), 'void-image-route-'));
  const routes = join(directory, 'routes');
  const middleware = join(directory, 'middleware');
  const assets = join(directory, 'client');
  for (const path of [
    routes,
    join(routes, 'og'),
    middleware,
    assets,
    join(assets, 'members'),
    join(assets, 'og'),
  ]) {
    mkdirSync(path);
  }
  copyFileSync(join(fixtures, 'test.png'), join(assets, 'hero.png'));
  copyFileSync(join(fixtures, 'test.png'), join(assets, 'members', 'premium.png'));
  // A static file at the path the image route answers 404 for.
  copyFileSync(join(fixtures, 'test.png'), join(assets, 'og', 'missing'));
  // Generated images: the renderer counts its calls and records the async
  // scope it runs in, and returns a PNG without a browser.
  const state = join(directory, 'state.ts');
  writeFileSync(
    state,
    `import { AsyncLocalStorage } from 'node:async_hooks';
export { html } from ${JSON.stringify(runtimeSource('html.ts'))};
export { ImageResponse, OgImageResponse } from ${JSON.stringify(runtimeSource('image/generate/image-response.ts'))};
export { getImageUrl } from ${JSON.stringify(runtimeSource('image/optimize/index.ts'))};
import { UsageLimit } from ${JSON.stringify(runtimeSource('limits/index.ts'))};
export const limit = () => new UsageLimit({
  resource: 'browser',
  reason: 'rate_limit',
  message: 'Browser Run is rate limited.',
  retryAt: new Date(Date.now() + 60_000).toISOString(),
});
export const scope = new AsyncLocalStorage();
export const renders = { count: 0, scopes: [], html: '' };
export const renderer = (c) => async (input) => {
  renders.count++;
  renders.scopes.push(scope.getStore() ?? null);
  renders.html = String(await input);
  if (c.req.path === '/og/broken') throw new Error('render failed');
  if (c.req.path === '/og/limited') throw limit();
  const png = await c.env.ASSETS.fetch(new Request(new URL('/hero.png', c.req.url)));
  return new Uint8Array(await png.arrayBuffer());
};
`,
  );
  writeFileSync(
    join(routes, 'og', '[slug].ts'),
    `import { getImageUrl, html, limit, OgImageResponse, renderer, scope } from ${JSON.stringify(state)};
export function GET(c) {
  const slug = c.req.param('slug');
  if (slug === 'missing') return c.notFound();
  if (slug === 'cover') {
    const cover = getImageUrl({ src: '/hero.png', width: 64, base: c.req.url });
    return new OgImageResponse(html\`<img src="\${cover}" />\`, { renderer: renderer(c) });
  }
  if (slug === 'live') {
    return scope.run(
      slug,
      () =>
        new OgImageResponse(html\`<h1>live</h1>\`, {
          headers: { 'cache-control': 'no-store' },
          renderer: renderer(c),
        }),
    );
  }
  // As \`await renderOgImage()\` does when the limit is reached.
  if (slug === 'limited-early') throw limit();
  return scope.run(slug, () => new OgImageResponse(html\`<h1>\${slug}</h1>\`, { renderer: renderer(c) }));
}
`,
  );
  writeFileSync(
    join(routes, 'badge.png.ts'),
    `import { html, ImageResponse, renderer, scope } from ${JSON.stringify(state)};
export function GET(c) {
  const label = c.req.query('label') ?? 'none';
  return scope.run(label, () => new ImageResponse(html\`<b>\${label}</b>\`, { width: 320, height: 64, renderer: renderer(c) }));
}
`,
  );
  writeFileSync(
    join(routes, 'renders.ts'),
    `import { renders } from ${JSON.stringify(state)};
export function GET() { return Response.json(renders); }
`,
  );
  // The catch-all owns these paths, so it must serve the assets it accepts.
  writeFileSync(
    join(routes, '[...path].ts'),
    `export function GET(c) {
  if (c.req.path === '/hero.png' || c.req.path === '/members/premium.png') return c.env.ASSETS.fetch(c.req.raw);
  return c.req.path.endsWith('.png') ? c.notFound() : new Response('catch-all ' + c.req.path);
}
export function POST() { return new Response('catch-all post'); }
`,
  );
  writeFileSync(
    join(middleware, '01.headers.ts'),
    `export default async (c, next) => { await next(); c.header('x-user-middleware', 'ran'); };\n`,
  );
  writeFileSync(
    join(middleware, '02.members.ts'),
    `export default async (c, next) => { if (c.req.path.startsWith('/members/') && c.req.header('cookie') !== 'session=ok') return c.text('Unauthorized', 401); await next(); };\n`,
  );
  const scan: ScanResult = {
    routes: [
      {
        pattern: '/og/:slug',
        filePath: 'og/[slug].ts',
        params: ['slug'],
        catchAll: false,
        env: null,
        methods: ['GET'],
      },
      {
        pattern: '/badge.png',
        filePath: 'badge.png.ts',
        params: [],
        catchAll: false,
        env: null,
        methods: ['GET'],
      },
      {
        pattern: '/renders',
        filePath: 'renders.ts',
        params: [],
        catchAll: false,
        env: null,
        methods: ['GET'],
      },
      {
        pattern: '/:path{.+}',
        filePath: '[...path].ts',
        params: ['path'],
        catchAll: true,
        env: null,
        methods: ['GET', 'POST'],
      },
    ],
    middleware: [
      { order: 1, filePath: '01.headers.ts' },
      { order: 2, filePath: '02.members.ts' },
    ],
    jobs: [],
    queues: [],
    pages: { pages: [], layouts: [], namedLayouts: [] },
  };
  // Any query on the badge route, none on other paths.
  runtime = await startWorker(
    directory,
    scan,
    null,
    {},
    {
      localPatterns: [{ pathname: '/badge.png' }, { pathname: '/**', search: '' }],
    },
  );

  // A Pages app: a catch-all page with a root error boundary behind a guard.
  pagesDirectory = mkdtempSync(join(tmpdir(), 'void-image-route-pages-'));
  for (const path of ['routes', 'middleware', 'client']) {
    mkdirSync(join(pagesDirectory, path));
  }
  writeFileSync(
    join(pagesDirectory, 'middleware', '01.guard.ts'),
    `import { HTTPException } from 'hono/http-exception';
export default async (c, next) => {
  if (c.req.header('x-guard')) throw new HTTPException(403, { message: 'Access denied' });
  await next();
};
`,
  );
  const renderer = join(pagesDirectory, 'renderer.ts');
  writeFileSync(
    renderer,
    `export const renderPage = async (page) => '<!doctype html><html><head></head><body>page ' + page.component + '</body></html>';\n`,
  );
  pagesRuntime = await startWorker(
    pagesDirectory,
    {
      routes: [],
      middleware: [{ order: 1, filePath: '01.guard.ts' }],
      jobs: [],
      queues: [],
      pages: {
        pages: [
          {
            pattern: '/:slug{.+}',
            params: ['slug'],
            catchAll: true,
            componentPath: '[...slug].tsx',
            componentId: '[...slug]',
            serverPath: null,
            methods: [],
            ssrMode: 'auto',
            prerenderMode: 'auto',
            renderMode: 'server',
            shouldPrerender: false,
          },
        ],
        layouts: [],
        namedLayouts: [],
        boundaries: [
          { kind: 'error', directory: '', componentId: '_error', filePath: '_error.tsx' },
        ],
      },
    },
    {
      pagesDir: join(pagesDirectory, 'pages'),
      pagesDirRelative: 'pages',
      clientEntryId: 'virtual:void-pages-client',
    },
    {
      'virtual:void-pages-renderer': renderer,
      'hono/http-exception': fileURLToPath(import.meta.resolve('hono/http-exception')),
    },
  );

  // An app with public files and routing.headers (no root catch-all).
  assetsDirectory = mkdtempSync(join(tmpdir(), 'void-image-route-assets-'));
  for (const path of ['routes', 'middleware', 'client']) {
    mkdirSync(join(assetsDirectory, path));
  }
  copyFileSync(join(fixtures, 'test.png'), join(assetsDirectory, 'client', 'hero.png'));
  copyFileSync(join(fixtures, 'test.png'), join(assetsDirectory, 'client', 'authored.png'));
  copyFileSync(join(fixtures, 'test.png'), join(assetsDirectory, 'client', 'private.png'));
  assetsRuntime = await startWorker(
    assetsDirectory,
    {
      routes: [],
      middleware: [],
      jobs: [],
      queues: [],
      pages: { pages: [], layouts: [], namedLayouts: [] },
    },
    null,
    {},
    undefined,
    [
      {
        pattern: '/authored.png',
        headers: [
          ['Cache-Control', 'public, max-age=600'],
          ['Cache-Tag', 'hero-assets'],
        ],
      },
      { pattern: '/private.png', headers: [['Cache-Control', 'no-store']] },
    ],
  );
}, 120_000);

afterAll(async () => {
  await Promise.all([runtime?.dispose(), pagesRuntime?.dispose(), assetsRuntime?.dispose()]);
  for (const path of [directory, pagesDirectory, assetsDirectory]) {
    if (path) {
      rmSync(path, { recursive: true, force: true });
    }
  }
});

describe('image optimizer in a generated Worker', () => {
  it('serves /_void/image after user middleware and ahead of a catch-all route', async () => {
    const response = await runtime!.dispatchFetch(
      'https://app.test/_void/image?url=%2Fhero.png&w=64&q=75',
      { headers: { accept: CHROME } },
    );
    const bytes = new Uint8Array(await response.arrayBuffer());

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/webp');
    expect(String.fromCharCode(...bytes.subarray(8, 12))).toBe('WEBP');
    expect(response.headers.get('vary')).toBe('Accept');
    expect(response.headers.get('x-user-middleware')).toBe('ran');
  });

  it('applies middleware that guards the source path', async () => {
    const direct = await runtime!.dispatchFetch('https://app.test/members/premium.png');
    expect(direct.status).toBe(401);
    await direct.arrayBuffer();
    const member = await runtime!.dispatchFetch('https://app.test/members/premium.png', {
      headers: { cookie: 'session=ok' },
    });
    expect(member.status).toBe(200);
    await member.arrayBuffer();
    // The source request carries no cookies, as in Next.js, so even a member
    // cannot optimize a guarded file.
    for (const cookie of [undefined, 'session=ok']) {
      const response = await runtime!.dispatchFetch(
        'https://app.test/_void/image?url=%2Fmembers%2Fpremium.png&w=3840&q=75',
        { headers: { accept: CHROME, ...(cookie ? { cookie } : {}) } },
      );
      expect(response.status).toBe(401);
      expect(await response.text()).toBe(
        '"url" parameter is valid but internal response is invalid',
      );
    }
  });

  it('answers other methods itself instead of the catch-all route', async () => {
    const response = await runtime!.dispatchFetch(
      'https://app.test/_void/image?url=%2Fhero.png&w=64&q=75',
      { method: 'POST' },
    );
    expect(response.status).toBe(405);
    expect(await response.text()).not.toContain('catch-all');
  });

  it('leaves other paths to the app routes', async () => {
    const response = await runtime!.dispatchFetch('https://app.test/_void/other');
    expect(await response.text()).toBe('catch-all /_void/other');
  });

  it('answers a middleware exception itself instead of the error boundary of a catch-all page', async () => {
    const headers = { accept: CHROME, 'x-guard': '1' };
    const page = await pagesRuntime!.dispatchFetch('https://app.test/guide/intro', { headers });
    expect(page.status).toBe(403);
    expect(page.headers.get('content-type')).toContain('text/html');
    expect(await page.text()).toContain('_error');

    const response = await pagesRuntime!.dispatchFetch(
      'https://app.test/_void/image?url=%2Fhero.png&w=64&q=75',
      { headers },
    );
    expect(response.status).toBe(403);
    expect(response.headers.get('content-type')).not.toContain('text/html');
    expect(await response.text()).toBe('Access denied');
  });

  it('ignores Cloudflare default static headers on public files while honoring routing.headers', async () => {
    const plain = await assetsRuntime!.dispatchFetch(
      'https://app.test/_void/image?url=%2Fhero.png&w=64&q=75',
      { headers: { accept: CHROME } },
    );
    expect(plain.status).toBe(200);
    await plain.arrayBuffer();
    expect(plain.headers.get('cache-control')).toBe('public, max-age=14400, must-revalidate');

    const authored = await assetsRuntime!.dispatchFetch(
      'https://app.test/_void/image?url=%2Fauthored.png&w=64&q=75',
      { headers: { accept: CHROME } },
    );
    expect(authored.status).toBe(200);
    await authored.arrayBuffer();
    expect(authored.headers.get('cache-control')).toBe('public, max-age=600, must-revalidate');
    expect(authored.headers.has('cache-tag')).toBe(false);
    const caches = await assetsRuntime!.getCaches();
    const cachedAuthored = await caches.default.match(
      'https://app.test/_void/image?url=%2Fauthored.png&w=64&q=75&__void_img_fmt=image%2Fwebp&__void_img_v=2',
    );
    expect(cachedAuthored?.headers.get('cache-tag')).toBe(
      'void:image,void:image:/authored.png,hero-assets',
    );

    const optedOut = await assetsRuntime!.dispatchFetch(
      'https://app.test/_void/image?url=%2Fprivate.png&w=64&q=75',
      { headers: { accept: CHROME } },
    );
    expect(optedOut.status).toBe(200);
    await optedOut.arrayBuffer();
    expect(optedOut.headers.get('cache-control')).toBe('no-store');
  });
});

describe('generated image through the optimizer', () => {
  type Renders = { count: number; scopes: Array<string | null>; html: string };

  async function renders(): Promise<Renders> {
    const response = await runtime!.dispatchFetch('https://app.test/renders');
    return (await response.json()) as Renders;
  }

  async function optimize(
    source: string,
    width = 64,
  ): Promise<{ status: number; headers: Headers; bytes: Uint8Array }> {
    const response = await runtime!.dispatchFetch(
      `https://app.test/_void/image?url=${encodeURIComponent(source)}&w=${width}&q=75`,
      { headers: { accept: CHROME } },
    );
    return {
      status: response.status,
      headers: response.headers as unknown as Headers,
      bytes: new Uint8Array(await response.arrayBuffer()),
    };
  }

  /** The cache write finishes after the response, through waitUntil. */
  async function untilHit(source: string, width = 64): Promise<void> {
    for (let attempt = 0; attempt < 40; attempt++) {
      const { headers } = await optimize(source, width);
      if (headers.get('x-void-image-cache') === 'HIT') {
        return;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });
    }
    throw new Error(`${source} was never served from the cache`);
  }

  const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

  it('optimizes a route image, caches it by URL for the route max-age, and renders once for every variant', async () => {
    const before = await renders();
    const first = await optimize('/og/hello');

    expect(first.status).toBe(200);
    expect(first.headers.get('content-type')).toBe('image/webp');
    expect(String.fromCharCode(...first.bytes.subarray(8, 12))).toBe('WEBP');
    expect(first.headers.get('x-void-image-cache')).toBe('MISS');
    // OgImageResponse's one day is longer than defaultCacheTtl.
    expect(first.headers.get('cache-control')).toBe('public, max-age=86400, must-revalidate');
    expect((await renders()).count).toBe(before.count + 1);

    await untilHit('/og/hello');
    const cached = await renders();
    const hit = await optimize('/og/hello');
    expect(hit.headers.get('x-void-image-cache')).toBe('HIT');
    expect(hit.bytes).toEqual(first.bytes);
    expect((await renders()).count).toBe(cached.count);

    // Another width is another entry, made from the stored PNG: the route's
    // one day lets the optimizer keep it, and the image gets the time left.
    const wider = await optimize('/og/hello', 128);
    expect(wider.status).toBe(200);
    expect(wider.headers.get('x-void-image-cache')).toBe('MISS');
    expect((await renders()).count).toBe(cached.count);
    const left = Number(/max-age=(\d+)/.exec(wider.headers.get('cache-control') ?? '')?.[1]);
    expect(left).toBeGreaterThan(86_000);
    expect(left).toBeLessThanOrEqual(86_400);
  });

  it('renders in the async scope of the route handler', async () => {
    await optimize('/og/scoped', 96);
    expect((await renders()).scopes).toContain('scoped');
  });

  it('allows a query string only where localPatterns does, with an entry per query', async () => {
    const refused = await optimize('/og/hello?x=1');
    expect(refused.status).toBe(400);
    expect(text(refused.bytes)).toBe('"url" parameter is not allowed');

    const before = await renders();
    const a = await optimize('/badge.png?label=A');
    expect(a.status).toBe(200);
    expect(a.headers.get('x-void-image-cache')).toBe('MISS');
    // ImageResponse sets no Cache-Control, so defaultCacheTtl applies.
    expect(a.headers.get('cache-control')).toBe('public, max-age=14400, must-revalidate');
    const b = await optimize('/badge.png?label=B');
    expect(b.headers.get('x-void-image-cache')).toBe('MISS');
    const after = await renders();
    expect(after.count).toBe(before.count + 2);
    expect(after.scopes.slice(-2)).toEqual(['A', 'B']);

    await untilHit('/badge.png?label=A');
    const cached = await renders();
    expect((await optimize('/badge.png?label=A')).headers.get('x-void-image-cache')).toBe('HIT');
    expect((await renders()).count).toBe(cached.count);

    // Without a Cache-Control from the route nothing keeps its PNG, so
    // another width renders again.
    expect((await optimize('/badge.png?label=A', 128)).status).toBe(200);
    expect((await renders()).count).toBe(cached.count + 1);
  });

  it('answers 404 for a path the route refuses, without the static file or a cache entry', async () => {
    const before = await renders();
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await optimize('/og/missing');
      expect(response.status).toBe(404);
      expect(text(response.bytes)).toBe(
        '"url" parameter is valid but internal response is invalid',
      );
      expect(response.headers.get('x-void-image-cache')).toBeNull();
    }
    expect((await renders()).count).toBe(before.count);
  });

  it('answers 500 for a failed render and renders again on the next request', async () => {
    const before = await renders();
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await optimize('/og/broken');
      expect(response.status).toBe(500);
      expect(text(response.bytes)).toBe(
        '"url" parameter is valid but upstream response is invalid',
      );
    }
    expect((await renders()).count).toBe(before.count + 2);
  });

  it('gives a card the URL of one width of its cover, which the endpoint serves', async () => {
    const card = await runtime!.dispatchFetch('https://app.test/og/cover?utm=1');
    expect(card.status).toBe(200);
    await card.arrayBuffer();
    // The browser that draws the card decodes the attribute and requests it.
    const src = /<img src="([^"]+)"/.exec((await renders()).html)?.[1].replaceAll('&amp;', '&');
    expect(src).toBe('https://app.test/_void/image?url=%2Fhero.png&w=64&q=75');

    const cover = await runtime!.dispatchFetch(src!, { headers: { accept: CHROME } });
    const bytes = new Uint8Array(await cover.arrayBuffer());
    expect(cover.status).toBe(200);
    expect(cover.headers.get('content-type')).toBe('image/webp');
    expect(String.fromCharCode(...bytes.subarray(8, 12))).toBe('WEBP');
  });

  it.each([
    ['fails with a usage limit while it renders', '/og/limited', 1],
    ['answers 429 for a usage limit', '/og/limited-early', 0],
  ])('answers 429 with Retry-After when the route %s', async (_name, source, rendersPerRequest) => {
    const before = await renders();
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await optimize(source);
      expect(response.status).toBe(429);
      expect(text(response.bytes)).toBe(
        '"url" parameter is valid but internal response is invalid',
      );
      const retryAfter = Number(response.headers.get('retry-after'));
      expect(retryAfter).toBeGreaterThan(0);
      expect(retryAfter).toBeLessThanOrEqual(60);
      expect(response.headers.get('x-void-image-cache')).toBeNull();
    }
    // Nothing remembers the failure: each request asks the route again.
    expect((await renders()).count).toBe(before.count + 2 * rendersPerRequest);
  });

  it('forwards no-store and skips caching when a route opts out', async () => {
    const before = await renders();
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await optimize('/og/live');
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('x-void-image-cache')).toBe('MISS');
    }
    expect((await renders()).count).toBe(before.count + 2);
  });
});

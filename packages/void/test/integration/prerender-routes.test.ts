import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { afterAll, describe, expect, it } from 'vite-plus/test';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import { Buffer } from '../../src/cli/node-buffer.ts';
import { collectPrerenderWorkerModules } from '../../src/prerender.ts';

const execFileAsync = promisify(execFile);

// Minimal valid 1x1 PNG (89 50 4E 47 ... IEND)
const VALID_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const TMP_ROOT = packageFixturePath(import.meta.dirname, '__tmp_prerender_routes_int__');

function writeFixture(dir: string, nodeModulesPlayground: string, files: Record<string, string>) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  symlinkSync(
    join(REPO_ROOT, 'playground', nodeModulesPlayground, 'node_modules'),
    join(dir, 'node_modules'),
    'junction',
  );
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
}

async function startMockCloudflareBrowserServer() {
  const requests: Array<{ url: string; auth: string | undefined; body: unknown }> = [];
  const server = createServer(async (req, res) => {
    const chunks: Array<Buffer> = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array | string));
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    requests.push({
      url: req.url ?? '',
      auth: req.headers.authorization,
      body: raw ? JSON.parse(raw) : null,
    });
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end(VALID_PNG);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
}

afterAll(() => {
  rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe('build-time route prerendering integration', () => {
  it('prerenders static, dynamic, and remote Browser Run routes in output: "server", serves them from ASSETS, and reuses the disk cache on rebuild', async () => {
    const appDir = join(TMP_ROOT, 'cf-server');
    const mockCf = await startMockCloudflareBrowserServer();
    try {
      writeFixture(appDir, 'image-gen', {
        'package.json': JSON.stringify({ name: 'test-prerender-cf', type: 'module' }),
        'vite.config.ts': `import { defineConfig } from 'vite';
import { voidPlugin } from 'void';
export default defineConfig({ plugins: [voidPlugin()] });
`,
        'void.config.ts': `import { defineConfig } from 'void/config';
export default defineConfig({
  output: 'server',
  worker: { compatibility_date: '2026-03-24' },
});
`,
        'routes/feed.xml.ts': `import { defineHandler } from 'void';
export const prerender = true;
export const GET = defineHandler(() => new Response('<rss>static</rss>', {
  headers: {
    'content-type': 'application/xml; charset=utf-8',
    'cache-control': 'public, max-age=3600',
  },
}));
`,
        'routes/og/[slug].ts': `import { defineHandler } from 'void';
import type { RouteParams } from 'void/routes';

export const prerender = true;
export function getPrerenderPaths(): Array<RouteParams<'/og/[slug]'>> {
  return [{ slug: 'hello' }];
}

let liveCalls = 0;
export const GET = defineHandler((c) => {
  liveCalls++;
  return new Response(\`slug:\${c.req.param('slug')}:calls:\${liveCalls}\`, {
    headers: { 'content-type': 'text/plain', 'x-custom': 'preserved' },
  });
});

export const POST = defineHandler((c) => c.json({ posted: c.req.param('slug') }));
`,
        'routes/card/[slug].tsx': `/** @jsxImportSource void/jsx */
import { defineHandler } from 'void';
import { ImageResponse } from 'void/image';

export const prerender = true;
export function getPrerenderPaths() {
  return [{ slug: 'one' }, { slug: 'two' }];
}

export const GET = defineHandler((c) =>
  new ImageResponse(<div>{c.req.param('slug')}</div>, { width: 120, height: 63 }),
);
`,
        'middleware/headers.ts': `import { defineMiddleware } from 'void';
export default defineMiddleware(async (c, next) => {
  c.header('x-request-id', c.req.header('x-request-id') ?? 'build');
  c.set('label', 'protected');
  await next();
  c.res.headers.append('Vary', 'Origin');
});
`,
        'routes/protected.txt.ts': `import { defineHandler, defineMiddleware } from 'void';
export const prerender = true;
const addRuntimeHeader = defineMiddleware(async (c, next) => {
  if (c.req.header('x-deny') === '1') {
    return c.text('Forbidden', 403);
  }
  c.header('x-before', c.req.header('x-before') ?? 'build');
  await next();
  c.res = new Response((await c.res.text()) + ':wrapped', c.res);
  c.res.headers.set('x-mw-ran', '1');
});
let liveCalls = 0;
export const GET = defineHandler(addRuntimeHeader, (c) => {
  liveCalls++;
  c.header('x-leaf', 'preserved');
  return c.text(\`\${c.get('label')}:calls:\${liveCalls}\`, 200, { Vary: 'Accept' });
});
`,
      });

      const buildEnv = {
        ...process.env,
        VOID_INSPECTOR_PORT: 'false',
        CLOUDFLARE_ACCOUNT_ID: 'acc_test',
        CLOUDFLARE_API_TOKEN: 'cf-test-token',
        CLOUDFLARE_API_BASE_URL: mockCf.baseUrl,
      };

      // First build: renders all prerendered routes and calls mock remote Browser Run for /card/one & /card/two
      await execFileAsync('vp', ['build'], {
        cwd: appDir,
        timeout: 60_000,
        env: buildEnv,
      });

      const clientDir = join(appDir, 'dist', 'client');
      const workerDir = join(appDir, 'dist', 'ssr');
      const manifestPath = join(clientDir, '__void', 'prerendered.json');
      expect(existsSync(manifestPath)).toBe(true);

      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<
        string,
        { file: string; headers: Array<[string, string]> }
      >;
      expect(Object.keys(manifest).sort()).toEqual([
        '/card/one',
        '/card/two',
        '/feed.xml',
        '/og/hello',
        '/protected.txt',
      ]);
      expect(mockCf.requests).toHaveLength(2);
      expect(mockCf.requests[0].url).toBe(
        '/accounts/acc_test/browser-rendering/screenshot?cacheTTL=0',
      );
      expect(mockCf.requests[0].auth).toBe('Bearer cf-test-token');
      const saved = new Headers(manifest['/protected.txt'].headers);
      expect(saved.get('x-request-id')).toBeNull();
      expect(saved.get('x-before')).toBeNull();
      expect(saved.get('x-mw-ran')).toBeNull();
      expect(saved.get('x-leaf')).toBe('preserved');
      expect(saved.get('vary')).toBe('Accept');

      // Also copied into Cloudflare Build Output assets dir
      expect(
        existsSync(
          join(appDir, '.cloudflare/output/v1/workers/default/assets/__void/prerendered.json'),
        ),
      ).toBe(true);

      // Run the built Worker in Miniflare (without __VOID_PRERENDER) and verify runtime serving
      const wrangler = JSON.parse(readFileSync(join(workerDir, 'wrangler.json'), 'utf8')) as {
        main: string;
        compatibility_date: string;
        compatibility_flags?: Array<string>;
      };
      const mf = new Miniflare(
        convertV4MiniflareOptions({
          modules: collectPrerenderWorkerModules(workerDir, wrangler.main),
          modulesRoot: workerDir,
          compatibilityDate: wrangler.compatibility_date,
          compatibilityFlags: wrangler.compatibility_flags ?? [],
          serviceBindings: {
            ASSETS(request: Request) {
              const pathname = new URL(request.url).pathname;
              const file = join(clientDir, pathname);
              try {
                return new Response(readFileSync(file));
              } catch {
                return new Response('Not Found', { status: 404 });
              }
            },
          },
        }),
      );
      try {
        // Prerendered static route
        const feed = await mf.dispatchFetch('http://localhost/feed.xml');
        expect(feed.status).toBe(200);
        expect(feed.headers.get('content-type')).toBe('application/xml; charset=utf-8');
        expect(feed.headers.get('cache-control')).toBe('public, max-age=3600');
        expect(await feed.text()).toBe('<rss>static</rss>');

        // Prerendered dynamic route (query string ignored, live handler NOT re-run)
        const og1 = await mf.dispatchFetch('http://localhost/og/hello?v=1');
        const og2 = await mf.dispatchFetch('http://localhost/og/hello?v=2');
        expect(await og1.text()).toBe('slug:hello:calls:1');
        expect(await og2.text()).toBe('slug:hello:calls:1');
        expect(og1.headers.get('x-custom')).toBe('preserved');

        // HEAD on prerendered route
        const head = await mf.dispatchFetch('http://localhost/og/hello', { method: 'HEAD' });
        expect(head.status).toBe(200);
        expect(head.headers.get('x-custom')).toBe('preserved');
        expect(await head.text()).toBe('');

        // Unlisted dynamic slug falls back to live handler
        const unlisted = await mf.dispatchFetch('http://localhost/og/fresh');
        expect(await unlisted.text()).toBe('slug:fresh:calls:1');

        // POST on the same file stays live
        const posted = await mf.dispatchFetch('http://localhost/og/hello', { method: 'POST' });
        expect(posted.status).toBe(200);
        expect(await posted.json()).toEqual({ posted: 'hello' });

        // Prerendered PNG route served directly from ASSETS without BROWSER binding at runtime
        const card = await mf.dispatchFetch('http://localhost/card/one');
        expect(card.status).toBe(200);
        expect(card.headers.get('content-type')).toBe('image/png');
        expect(Buffer.from(await card.arrayBuffer())).toEqual(VALID_PNG);

        // Per-route defineHandler(mw, handler) middleware still runs on prerender hits
        const denied = await mf.dispatchFetch('http://localhost/protected.txt', {
          headers: { 'x-deny': '1' },
        });
        expect(denied.status).toBe(403);
        const allowed = await mf.dispatchFetch('http://localhost/protected.txt', {
          headers: { 'x-request-id': 'live', 'x-before': 'current' },
        });
        expect(allowed.status).toBe(200);
        expect(await allowed.text()).toBe('protected:calls:1:wrapped');
        expect(allowed.headers.get('x-mw-ran')).toBe('1');
        expect(allowed.headers.get('x-request-id')).toBe('live');
        expect(allowed.headers.get('x-before')).toBe('current');
        expect(allowed.headers.get('vary')).toBe('Accept, Origin');

        // Direct requests to internal prerender manifest and body files return 404
        const rawManifest = await mf.dispatchFetch('http://localhost/__void/prerendered.json');
        expect(rawManifest.status).toBe(404);
        const rawBody = await mf.dispatchFetch(`http://localhost/${manifest['/feed.xml'].file}`);
        expect(rawBody.status).toBe(404);
      } finally {
        await mf.dispose();
      }

      // Second build: disk cache in .void/cache/browser-run/ serves both cards with 0 remote calls!
      await execFileAsync('vp', ['build'], {
        cwd: appDir,
        timeout: 60_000,
        env: buildEnv,
      });
      expect(mockCf.requests).toHaveLength(2);
    } finally {
      await mockCf.close();
    }
  }, 180_000);

  it('prerenders flagged routes on target: "node" in output: "server" (API-only, no pages/)', async () => {
    const appDir = join(TMP_ROOT, 'node-server');
    writeFixture(appDir, 'node-app', {
      'package.json': JSON.stringify({ name: 'test-prerender-node', type: 'module' }),
      'vite.config.ts': `import { defineConfig } from 'vite';
import { voidPlugin } from 'void';
export default defineConfig({ plugins: [voidPlugin()] });
`,
      'void.config.ts': `import { defineConfig } from 'void/config';
export default defineConfig({
  target: 'node',
  output: 'server',
});
`,
      'middleware/headers.ts': `import { defineMiddleware } from 'void';
export default defineMiddleware(async (c, next) => {
  c.header('x-request-id', c.req.header('x-request-id') ?? 'build');
  await next();
  c.res.headers.append('vary', 'Origin');
});
`,
      'routes/data/[id].ts': `import { defineHandler } from 'void';
export const prerender = true;
export function getPrerenderPaths() {
  return [{ id: 'a' }];
}
let calls = 0;
export const GET = defineHandler((c) => {
  calls++;
  return c.json({ id: c.req.param('id'), calls });
});
`,
    });

    await execFileAsync('vp', ['build'], {
      cwd: appDir,
      timeout: 60_000,
      env: { ...process.env, VOID_INSPECTOR_PORT: 'false' },
    });

    expect(existsSync(join(appDir, 'dist', 'client', '__void', 'prerendered.json'))).toBe(true);

    const appMod = (await import(pathToFileURL(join(appDir, 'dist', 'ssr', 'app.js')).href)) as {
      default: { fetch: (req: Request) => Promise<Response> };
    };
    const hit1 = await appMod.default.fetch(
      new Request('http://localhost/data/a', {
        headers: { 'x-request-id': 'current' },
      }),
    );
    const hit2 = await appMod.default.fetch(new Request('http://localhost/data/a?ignore=1'));
    expect(await hit1.json()).toEqual({ id: 'a', calls: 1 });
    expect(await hit2.json()).toEqual({ id: 'a', calls: 1 });
    expect(hit1.headers.get('x-request-id')).toBe('current');
    expect(hit1.headers.get('vary')).toBe('Origin');
    expect(hit1.headers.get('content-type')).toMatch(/application\/json/);

    const miss = await appMod.default.fetch(new Request('http://localhost/data/b'));
    expect(await miss.json()).toEqual({ id: 'b', calls: 1 });

    // Direct requests to internal prerender manifest/body return 404 on Node too
    const nodeManifest = JSON.parse(
      readFileSync(join(appDir, 'dist', 'client', '__void', 'prerendered.json'), 'utf8'),
    ) as Record<string, { file: string }>;
    expect(
      (await appMod.default.fetch(new Request('http://localhost/__void/prerendered.json'))).status,
    ).toBe(404);
    expect(
      (await appMod.default.fetch(new Request(`http://localhost/${nodeManifest['/data/a'].file}`)))
        .status,
    ).toBe(404);
  }, 120_000);

  it('writes no prerendered manifest for output: "server" apps with no flagged routes', async () => {
    const appDir = join(TMP_ROOT, 'cf-plain');
    writeFixture(appDir, 'image-gen', {
      'package.json': JSON.stringify({ name: 'test-plain-cf', type: 'module' }),
      'vite.config.ts': `import { defineConfig } from 'vite';
import { voidPlugin } from 'void';
export default defineConfig({ plugins: [voidPlugin()] });
`,
      'void.config.ts': `import { defineConfig } from 'void/config';
export default defineConfig({ output: 'server' });
`,
      'routes/api/hello.ts': `import { defineHandler } from 'void';
export const GET = defineHandler(() => ({ ok: true }));
`,
    });

    await execFileAsync('vp', ['build'], {
      cwd: appDir,
      timeout: 60_000,
      env: { ...process.env, VOID_INSPECTOR_PORT: 'false' },
    });

    expect(existsSync(join(appDir, 'dist', 'client', '__void', 'prerendered.json'))).toBe(false);
  }, 120_000);

  it('builds playground/prerender and serves favicon, OG images, RSS, sitemap, llms.txt, and GET/POST JSON in vp preview', async () => {
    const fixture = createIsolatedPlayground(REPO_ROOT, 'playground/prerender');
    let child: ReturnType<typeof spawnFixtureServer> | undefined;
    try {
      await execFileAsync('vp', ['build'], {
        cwd: fixture.root,
        timeout: 120_000,
        env: { ...process.env, VOID_INSPECTOR_PORT: 'false', VOID_BROWSER_REMOTE: 'never' },
      });

      const manifest = JSON.parse(
        readFileSync(join(fixture.root, 'dist/client/__void/prerendered.json'), 'utf8'),
      ) as Record<string, { file: string; headers: Array<[string, string]> }>;
      expect(Object.keys(manifest).sort()).toEqual([
        '/api/posts.json',
        '/favicon.png',
        '/feed.xml',
        '/llms.txt',
        '/og/caching',
        '/og/hello',
        '/sitemap.xml',
      ]);

      const { base } = await startServer((port) => {
        child = spawnFixtureServer(fixture.root, 'preview', port);
        return child;
      }, 30_000);

      // Prerendered favicon PNG
      const favicon = await fetch(`${base}/favicon.png`);
      expect(favicon.status).toBe(200);
      expect(favicon.headers.get('content-type')).toBe('image/png');
      const faviconBytes = readFileSync(
        join(fixture.root, 'dist/client', manifest['/favicon.png'].file),
      );
      expect(Buffer.from(await favicon.arrayBuffer())).toEqual(faviconBytes);

      // Prerendered OG image vs on-demand fallback vs 404
      const ogHello = await fetch(`${base}/og/hello`);
      expect(ogHello.status).toBe(200);
      expect(ogHello.headers.get('content-type')).toBe('image/png');
      const ogHelloBytes = readFileSync(
        join(fixture.root, 'dist/client', manifest['/og/hello'].file),
      );
      expect(Buffer.from(await ogHello.arrayBuffer())).toEqual(ogHelloBytes);

      const ogOnDemand = await fetch(`${base}/og/on-demand`);
      expect(ogOnDemand.status).toBe(200);
      expect(ogOnDemand.headers.get('content-type')).toBe('image/png');
      expect(Buffer.from(await ogOnDemand.arrayBuffer()).subarray(0, 8)).toEqual(
        ogHelloBytes.subarray(0, 8),
      );

      const ogMissing = await fetch(`${base}/og/missing`);
      expect(ogMissing.status).toBe(404);

      // Prerendered RSS, sitemap, llms.txt
      const rss = await fetch(`${base}/feed.xml`);
      expect(rss.status).toBe(200);
      expect(rss.headers.get('content-type')).toBe('application/rss+xml; charset=utf-8');
      expect(await rss.text()).toContain('<rss version="2.0">');

      const sitemap = await fetch(`${base}/sitemap.xml`);
      expect(sitemap.status).toBe(200);
      expect(sitemap.headers.get('content-type')).toBe('application/xml; charset=utf-8');
      expect(await sitemap.text()).toContain('<urlset');

      const llms = await fetch(`${base}/llms.txt`);
      expect(llms.status).toBe(200);
      expect(llms.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(await llms.text()).toContain('# Void Route Prerendering Playground');

      // Prerendered GET JSON (ignoring query string) + live POST in same file
      const json1 = await fetch(`${base}/api/posts.json?tag=a`);
      const json2 = await fetch(`${base}/api/posts.json?tag=b`);
      expect(json1.status).toBe(200);
      expect(json1.headers.get('x-rendered-at')).toBe(json2.headers.get('x-rendered-at'));
      expect((await json1.json<{ count: number }>()).count).toBe(3);

      const postRes = await fetch(`${base}/api/posts.json`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ note: 'hello' }),
      });
      expect(postRes.status).toBe(200);
      expect(await postRes.json<{ live: boolean; note: string }>()).toMatchObject({
        live: true,
        note: 'hello',
      });

      // Internal prerender manifest and body files are not publicly fetchable in vp preview
      expect((await fetch(`${base}/__void/prerendered.json`)).status).toBe(404);
      expect((await fetch(`${base}/${manifest['/feed.xml'].file}`)).status).toBe(404);
    } finally {
      if (child) {
        await killChild(child);
      }
      fixture.cleanup();
    }
  }, 180_000);
});

import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import { renderVoidConfig } from '../../src/config-write.ts';
import { readConfig } from '../../src/config.ts';
import { deserializePageData } from '../../src/pages/serialize.ts';
import { collectPrerenderPathsNode } from '../../src/prerender.ts';

declare global {
  interface Window {
    __SPA_MARKER?: boolean;
  }
}

type NavElement = HTMLElement & { __STAMP?: number };

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const PLAYGROUND = 'playground/node-static';

// Share the Chromium process. browser.newPage() owns a fresh context for each test.
const browserTest = it
  // Vitest requires destructuring even when a fixture has no dependencies.
  // eslint-disable-next-line no-empty-pattern
  .extend('browser', { scope: 'file' }, async ({}, { onCleanup }) => {
    const browser = await chromium.launch();
    onCleanup(() => browser.close());
    return browser;
  })
  .extend('page', async ({ browser }, { onCleanup }) => {
    const page = await browser.newPage();
    onCleanup(() => page.close());
    return page;
  });

// The dev test and both build groups share one copy, as they shared the source directory.
let fixture: IsolatedPlayground;
let DIST: string;
let VOID_CONFIG: string;

beforeAll(async () => {
  fixture = await createIsolatedPlayground(ROOT, PLAYGROUND);
  DIST = join(fixture.root, 'dist');
  VOID_CONFIG = join(fixture.root, 'void.config.ts');
});

afterAll(async () => {
  await fixture?.cleanup();
});

let staticServer: Server | undefined;
let staticBase: string;

function contentType(filePath: string): string {
  switch (extname(filePath)) {
    case '.html':
      return 'text/html; charset=utf-8';
    case '.js':
      return 'text/javascript; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    default:
      return 'application/octet-stream';
  }
}

async function resolveStaticFile(clientDir: string, requestUrl: string): Promise<string | null> {
  const url = new URL(requestUrl, 'http://localhost');
  const pathname = decodeURIComponent(url.pathname);
  const candidates =
    pathname === '/'
      ? ['index.html']
      : [pathname.slice(1), `${pathname.slice(1)}.html`, `${pathname.slice(1)}/index.html`];

  const root = resolve(clientDir);
  for (const candidate of candidates) {
    const filePath = resolve(root, candidate);
    const relativePath = relative(root, filePath);
    if (relativePath.startsWith('..') || isAbsolute(relativePath)) {
      continue;
    }
    if ((await pathExists(filePath)) && (await stat(filePath)).isFile()) {
      return filePath;
    }
  }
  return null;
}

browserTest(
  'uses server page data for navigation and prefetch in static-output dev',
  async ({ page }) => {
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    try {
      server = await startServer((port) => spawnFixtureServer(fixture.root, 'dev', port), 20_000);
      page.setDefaultTimeout(10_000);
      await page.goto(server.base);
      await page.waitForSelector('#app[data-hydrated="true"]');
      await page.evaluate(() => {
        window.__SPA_MARKER = true;
      });
      const requests: Array<string> = [];
      page.on('request', (request) => {
        if (request.resourceType() === 'fetch') {
          requests.push(new URL(request.url()).pathname);
        }
      });

      await page.locator('a[href="/legacy"]').click();
      await page.waitForSelector('[data-testid="legacy-title"]');

      await Promise.all([
        page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === '/about' &&
            response.request().headers().purpose === 'prefetch',
        ),
        page.locator('a[href="/about"]').hover(),
      ]);
      await page.locator('a[href="/about"]').click();
      await page.waitForSelector('[data-testid="about-title"]');

      expect(await page.evaluate(() => window.__SPA_MARKER)).toBe(true);
      expect(requests).toEqual(['/legacy', '/about']);
    } finally {
      if (server) {
        await killChild(server.child);
      }
    }
  },
  30_000,
);

describe('playground/node-static build (target: node, output: static)', () => {
  beforeAll(async () => {
    // The dev test above leaves local state behind.
    await rm(join(fixture.root, '.void'), { recursive: true, force: true });
    // Global middleware publishes how it sees /request-kind while prerendering.
    await mkdir(join(fixture.root, 'middleware'), { recursive: true });
    await writeFile(
      join(fixture.root, 'middleware/kind.ts'),
      `
      import { defineMiddleware } from 'void';
      export default defineMiddleware(async (c, next) => {
        if (c.req.path === '/request-kind') {
          c.set('shared', { page: c.isPageRequest(), nav: c.isClientNavigation(), pre: c.isPrefetch() });
        }
        await next();
      });
    `,
    );
    // Path discovery runs as a request too: its waitUntil() work finishes before the build
    // moves on.
    await mkdir(join(fixture.root, 'pages/background'), { recursive: true });
    await writeFile(
      join(fixture.root, 'pages/background/[id].server.ts'),
      `import { writeFileSync } from 'node:fs';
import { defineHandler, waitUntil } from 'void';
export const prerender = true;
export function getPrerenderPaths() {
  waitUntil(
    new Promise((resolve) => setTimeout(resolve, 50)).then(() => {
      writeFileSync(${JSON.stringify(join(fixture.root, 'prerender-paths-work.txt'))}, 'done');
    }),
  );
  return [{ id: 'a' }];
}
export const loader = defineHandler((c) => ({ id: c.req.param('id') ?? '' }));
`,
    );
    await writeFile(
      join(fixture.root, 'pages/background/[id].tsx'),
      'export default function Background({ id }: { id: string }) {\n  return <p>background {id}</p>;\n}\n',
    );
    await execFileAsync('vp', ['run', 'build'], { cwd: fixture.root, stdio: 'pipe' });

    const clientDir = join(DIST, 'client');
    staticServer = createServer(async (req, res) => {
      const filePath = await resolveStaticFile(clientDir, req.url || '/');
      if (!filePath) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      res.writeHead(200, { 'content-type': contentType(filePath) });
      res.end(await readFile(filePath));
    });
    await new Promise<void>((resolveListen) => {
      staticServer!.listen(0, '127.0.0.1', resolveListen);
    });
    const address = staticServer.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to start static test server');
    }
    staticBase = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    if (staticServer) {
      await new Promise<void>((resolveClose) => {
        staticServer!.close(() => resolveClose());
      });
    }
  });

  it("finishes getPrerenderPaths()'s waitUntil() work before the build moves on", async () => {
    expect(await readFile(join(fixture.root, 'prerender-paths-work.txt'), 'utf8')).toBe('done');
    expect(await readFile(join(DIST, 'client/background/a.html'), 'utf8')).toContain('background');
  });

  it('emits Node SSR entry', async () => {
    expect(await pathExists(join(DIST, 'ssr/app.js'))).toBe(true);
  });

  it('emits the default 404 page', async () => {
    const html = await readFile(join(DIST, 'client/404.html'), 'utf8');
    expect(html).toContain('<title>404: Not Found</title>');
    expect(html).toContain('<style>');
    expect(html).toContain('<script>');
  });

  it('prerenders index.html with production asset URLs', async () => {
    const indexPath = join(DIST, 'client/index.html');
    expect(await pathExists(indexPath)).toBe(true);

    const html = await readFile(indexPath, 'utf8');
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('data-testid="home-title"');
    expect(html).toContain('Home');

    // Must use production asset URLs, not dev-time URLs
    expect(html).toContain('src="/assets/');
    expect(html).not.toContain('/@vite/client');
    expect(html).not.toContain('/@id/');
  });

  it('proves rendering happened in Node.js via process.versions.node', async () => {
    const html = await readFile(join(DIST, 'client/index.html'), 'utf8');
    const match = html.match(/data-testid="runtime"[^>]*>([^<]+)</);
    expect(match).not.toBeNull();
    // Node.js version string like "24.13.1"
    expect(match![1]).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('prerenders about.html with production asset URLs', async () => {
    const aboutPath = join(DIST, 'client/about.html');
    expect(await pathExists(aboutPath)).toBe(true);

    const html = await readFile(aboutPath, 'utf8');
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('data-testid="about-title"');
    expect(html).toContain('About');

    // Must use production asset URLs, not dev-time URLs
    expect(html).toContain('src="/assets/');
    expect(html).not.toContain('/@vite/client');
    expect(html).not.toContain('/@id/');
  });

  it('emits static page data for prerendered routes', async () => {
    const indexData = deserializePageData<{
      component: string;
      props: Record<string, unknown>;
      url: string;
    }>(await readFile(join(DIST, 'client/_void/pages/index.json'), 'utf8'));
    const aboutData = deserializePageData<{
      component: string;
      props: Record<string, unknown>;
      url: string;
    }>(await readFile(join(DIST, 'client/_void/pages/about.json'), 'utf8'));
    const legacyData = deserializePageData<{
      component: string;
      props: Record<string, unknown>;
      url: string;
    }>(await readFile(join(DIST, 'client/_void/pages/legacy.json'), 'utf8'));

    expect(indexData.component).toBe('index');
    expect(indexData.url).toBe('/');
    expect(indexData.props.title).toBe('Home');
    expect(aboutData.component).toBe('about');
    expect(aboutData.url).toBe('/about');
    expect(aboutData.props.description).toBe('A statically prerendered page from Node.js.');
    expect(legacyData.component).toBe('legacy');
    expect(legacyData.url).toBe('/legacy');
  });

  it('keeps relative social preview URLs in prerendered head as written', async () => {
    const html = await readFile(join(DIST, 'client/about.html'), 'utf8');
    expect(html).toContain('<meta property="og:image" content="/og.jpg"');
    expect(html).not.toContain('http://localhost/og.jpg');
    const data = deserializePageData<{ head?: { meta?: Array<Record<string, string>> } }>(
      await readFile(join(DIST, 'client/_void/pages/about.json'), 'utf8'),
    );
    expect(data.head?.meta).toContainEqual({ property: 'og:image', content: '/og.jpg' });
  });

  it('prerenders the document and the page data a loader tells apart', async () => {
    const html = await readFile(join(DIST, 'client/request-kind.html'), 'utf8');
    expect(html).toContain('>document</p>');
    // The file serves client navigations and prefetches alike.
    const data = deserializePageData<{ props: { kind: string } }>(
      await readFile(join(DIST, 'client/_void/pages/request-kind.json'), 'utf8'),
    );
    expect(data.props.kind).toBe('navigation');
  });

  it('prerenders with global middleware seeing the document load and the navigation', async () => {
    type Kind = { shared: { page: boolean; nav: boolean; pre: boolean } };
    const html = await readFile(join(DIST, 'client/request-kind.html'), 'utf8');
    const script =
      /<script id="__VOID_PAGE_DATA__" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
    expect(script).not.toBeNull();
    expect(deserializePageData<Kind>(script?.[1] ?? '').shared).toEqual({
      page: true,
      nav: false,
      pre: false,
    });
    const data = deserializePageData<Kind>(
      await readFile(join(DIST, 'client/_void/pages/request-kind.json'), 'utf8'),
    );
    // The page data file serves prefetches too, so it never answers as one.
    expect(data.shared).toEqual({ page: true, nav: true, pre: false });
  });

  browserTest(
    'serves static output with SPA navigation between prerendered Link routes',
    async ({ page }) => {
      page.setDefaultTimeout(10_000);

      await page.goto(`${staticBase}/`);
      await page.waitForSelector('#app[data-hydrated="true"]');

      await page.evaluate(() => {
        window.__SPA_MARKER = true;
        document.querySelector<NavElement>('nav')!.__STAMP = 1;
      });

      await page.click('a[href="/about"]');
      await page.waitForSelector('[data-testid="about-title"]');

      expect(page.url()).toBe(`${staticBase}/about`);
      expect(await page.evaluate(() => window.__SPA_MARKER)).toBe(true);
      expect(await page.evaluate(() => document.querySelector<NavElement>('nav')?.__STAMP)).toBe(1);
    },
  );

  browserTest('loads static page data directly during SPA navigation', async ({ page }) => {
    page.setDefaultTimeout(10_000);

    await page.goto(`${staticBase}/`);
    await page.waitForSelector('#app[data-hydrated="true"]');

    const requests: Array<string> = [];
    page.on('request', (request) => {
      const url = request.url();
      if (url.startsWith(staticBase)) {
        requests.push(`${request.resourceType()} ${url.slice(staticBase.length)}`);
      }
    });

    await page.evaluate(() => {
      (document.querySelector('a[href="/about"]') as HTMLAnchorElement).click();
    });
    await page.waitForSelector('[data-testid="about-title"]');

    expect(requests).toContain('fetch /_void/pages/about.json');
    expect(requests).not.toContain('fetch /about');
    expect(requests).not.toContain('document /about');
  });

  browserTest(
    'reuses on-demand static page data for non-prefetched Link routes',
    async ({ page }) => {
      page.setDefaultTimeout(10_000);

      await page.goto(`${staticBase}/`);
      await page.waitForSelector('#app[data-hydrated="true"]');

      const requests: Array<string> = [];
      page.on('request', (request) => {
        const url = request.url();
        if (url.startsWith(staticBase)) {
          requests.push(`${request.resourceType()} ${url.slice(staticBase.length)}`);
        }
      });

      await page.evaluate(() => {
        (document.querySelector('a[href="/legacy"]') as HTMLAnchorElement).click();
      });
      await page.waitForSelector('[data-testid="legacy-title"]');

      await page.evaluate(() => {
        (document.querySelector('a[href="/"]') as HTMLAnchorElement).click();
      });
      await page.waitForSelector('[data-testid="home-title"]');

      await page.evaluate(() => {
        (document.querySelector('a[href="/legacy"]') as HTMLAnchorElement).click();
      });
      await page.waitForSelector('[data-testid="legacy-title"]');

      expect(
        requests.filter((request) => request === 'fetch /_void/pages/legacy.json'),
      ).toHaveLength(1);
    },
  );

  browserTest(
    'keeps the query string in router.url on a prerendered React page',
    async ({ page }) => {
      page.setDefaultTimeout(10_000);
      const errors: Array<string> = [];
      page.on('console', (message) => {
        const text = message.text();
        // React reports a hydration text mismatch as minified error #418.
        if (text.toLowerCase().includes('hydrat') || text.includes('#418')) {
          errors.push(text);
        }
      });
      page.on('pageerror', (error) => errors.push(error.message));
      // Mark the server-rendered lazy note before React hydrates it.
      await page.addInitScript(() => {
        document.addEventListener('readystatechange', () => {
          if (document.readyState === 'interactive') {
            const note = document.querySelector<NavElement>('[data-testid="lazy-note"]');
            if (note) {
              note.__STAMP = 1;
            }
          }
        });
      });
      const routerUrl = () => page.textContent('[data-testid="router-url"]');

      // The page HTML and its static page data were rendered for the path, without a query.
      const pageData = deserializePageData<{ url: string }>(
        await readFile(join(DIST, 'client/_void/pages/router-url/plain.json'), 'utf8'),
      );
      expect(pageData.url).toBe('/router-url/plain');
      await page.goto(`${staticBase}/router-url/plain?foo=bar#baz`);
      await page.waitForSelector('#app[data-hydrated="true"]');
      await expect.poll(routerUrl).toBe('/router-url/plain?foo=bar#baz');
      expect(await page.textContent('[data-testid="router-path"]')).toBe(
        '/router-url/plain?foo=bar',
      );
      // An effect that runs once, on mount, sees the query too.
      expect(await page.textContent('[data-testid="router-mount-search"]')).toBe('?foo=bar');
      // The URL switch after hydration keeps the server HTML of a Suspense boundary that has not
      // hydrated yet.
      expect(
        await page.$eval('[data-testid="lazy-note"]', (note: NavElement) => note.__STAMP),
      ).toBe(1);

      await page.click('a[href="#details"]');
      await expect.poll(routerUrl).toBe('/router-url/plain?foo=bar#details');

      await page.click('a[href="/router-url/plain?foo=two"]');
      await page.waitForURL(`${staticBase}/router-url/plain?foo=two`);
      await expect.poll(routerUrl).toBe('/router-url/plain?foo=two');
      expect(await page.textContent('[data-testid="router-path"]')).toBe(
        '/router-url/plain?foo=two',
      );

      // Page data holds the decoded path of a page served at an encoded path.
      await page.goto(`${staticBase}/router-url/a%20b?x=1#a`);
      await page.waitForSelector('#app[data-hydrated="true"]');
      await expect.poll(routerUrl).toBe('/router-url/a%20b?x=1#a');
      await page.click('a[href="#details"]');
      await expect.poll(routerUrl).toBe('/router-url/a%20b?x=1#details');

      // Static hosts also serve the page at its .html path. router.url keeps the page path.
      await page.goto(`${staticBase}/router-url/plain.html?foo=bar#baz`);
      await page.waitForSelector('#app[data-hydrated="true"]');
      await expect.poll(routerUrl).toBe('/router-url/plain?foo=bar#baz');

      // A page rendered only in the browser has no prerendered HTML to match.
      await page.goto(`${staticBase}/router-url-client?foo=bar`);
      await page.waitForSelector('#app[data-hydrated="true"]');
      expect(await page.textContent('[data-testid="router-first-search"]')).toBe('?foo=bar');

      expect(errors).toEqual([]);
    },
  );

  it('collects prerender paths from the built node app endpoint', async () => {
    const paths = await collectPrerenderPathsNode({
      root: fixture.root,
      ssrDir: join(DIST, 'ssr'),
      clientDir: join(DIST, 'client'),
    });

    expect(paths).toEqual(expect.arrayContaining(['/', '/about', '/legacy']));
  });

  it('does not emit wrangler.json (Node target)', async () => {
    expect(await pathExists(join(DIST, 'ssr/wrangler.json'))).toBe(false);
    expect(await pathExists(join(DIST, 'ssr/wrangler.jsonc'))).toBe(false);
  });
});

describe('playground/node-static routing rules (target: node, output: static)', () => {
  let redirectedServer: Server | undefined;
  let externalServer: Server | undefined;
  let redirectedBase: string;
  let externalBase: string;
  let originalConfig: string | undefined;

  beforeAll(async () => {
    originalConfig = await readFile(VOID_CONFIG, 'utf8');
    await writeFile(
      VOID_CONFIG,
      renderVoidConfig({
        ...readConfig(fixture.root),
        routing: {
          redirects: {
            '/legacy': '/about',
            '/external-legacy': 'https://example.com/external',
          },
          rewrites: { '/alias': '/about' },
        },
      }),
    );

    await writeFile(
      join(fixture.root, 'pages/kind-start.tsx'),
      `
      import { Link } from '@void/react';
      export default function Page() { return <Link href="/request-kind">Request kind</Link>; }
    `,
    );
    await writeFile(
      join(fixture.root, 'pages/alias-start.tsx'),
      `
      import { Link } from '@void/react';
      export default function Page() { return <Link href="/alias" prefetch>Alias</Link>; }
    `,
    );
    await writeFile(
      join(fixture.root, 'pages/about.server.ts'),
      `
      import { defineHandler, defer } from 'void';
      export const loader = defineHandler(() => ({
        description: 'About this app',
        details: defer(async () => 'Prerendered details'),
      }));
    `,
    );
    // Clear the previous group's build.
    await rm(join(fixture.root, 'dist'), { recursive: true, force: true });
    await rm(join(fixture.root, '.void'), { recursive: true, force: true });
    await execFileAsync('vp', ['run', 'build'], { cwd: fixture.root, stdio: 'pipe' });
    await writeFile(VOID_CONFIG, originalConfig);

    externalServer = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>External Target</title><h1>External Target</h1>');
    });
    await new Promise<void>((resolveListen) => {
      externalServer!.listen(0, '127.0.0.1', resolveListen);
    });
    const externalAddress = externalServer.address();
    if (!externalAddress || typeof externalAddress === 'string') {
      throw new Error('Failed to start external static test server');
    }
    externalBase = `http://127.0.0.1:${externalAddress.port}`;

    const clientDir = join(DIST, 'client');
    redirectedServer = createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://localhost');
      if (url.pathname === '/legacy') {
        res.writeHead(302, { location: '/about' });
        res.end();
        return;
      }
      if (url.pathname === '/external-legacy') {
        res.writeHead(302, { location: `${externalBase}/external-target` });
        res.end();
        return;
      }

      const filePath = await resolveStaticFile(
        clientDir,
        url.pathname === '/alias' ? '/about' : url.pathname,
      );
      if (!filePath) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      res.writeHead(200, { 'content-type': contentType(filePath) });
      res.end(await readFile(filePath));
    });
    await new Promise<void>((resolveListen) => {
      redirectedServer!.listen(0, '127.0.0.1', resolveListen);
    });
    const address = redirectedServer.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to start redirected static test server');
    }
    redirectedBase = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    if (originalConfig !== undefined) {
      await writeFile(VOID_CONFIG, originalConfig);
    }
    if (redirectedServer) {
      await new Promise<void>((resolveClose) => {
        redirectedServer!.close(() => resolveClose());
      });
    }
    if (externalServer) {
      await new Promise<void>((resolveClose) => {
        externalServer!.close(() => resolveClose());
      });
    }
  });

  browserTest(
    'honors page redirects before loading static page data sidecars',
    async ({ page }) => {
      page.setDefaultTimeout(10_000);

      await page.goto(`${redirectedBase}/`);
      await page.waitForSelector('#app[data-hydrated="true"]');

      const requests: Array<string> = [];
      page.on('request', (request) => {
        const url = request.url();
        if (url.startsWith(redirectedBase)) {
          requests.push(`${request.method()} ${url.slice(redirectedBase.length)}`);
        }
      });

      await page.click('a[href="/legacy"]');
      await page.waitForURL(`${redirectedBase}/about`);
      await page.waitForSelector('[data-testid="about-title"]');

      expect(requests).toContain('GET /legacy');
      expect(requests).not.toContain('GET /_void/pages/legacy.json');
      expect(await page.locator('[data-testid="legacy-title"]').count()).toBe(0);
    },
  );

  browserTest(
    'navigates with the page data a loader returned for client navigations',
    async ({ page }) => {
      page.setDefaultTimeout(10_000);
      await page.goto(`${redirectedBase}/kind-start`);
      await page.waitForSelector('#app[data-hydrated="true"]');
      await page.evaluate(() => {
        window.__SPA_MARKER = true;
      });
      const requests: Array<string> = [];
      page.on('request', (request) => {
        requests.push(new URL(request.url()).pathname);
      });
      // Redirects turn off the static page-data fast path, so the prerendered
      // HTML answers first. Its props are the document's.
      await page.getByRole('link', { name: 'Request kind', exact: true }).click();
      await page.waitForURL(`${redirectedBase}/request-kind`);
      await expect.poll(() => page.getByTestId('request-kind').textContent()).toBe('navigation');
      expect(await page.evaluate(() => window.__SPA_MARKER)).toBe(true);
      expect(requests).toEqual(
        expect.arrayContaining(['/request-kind', '/_void/pages/request-kind.json']),
      );
    },
  );

  browserTest(
    'prefetches rewritten deferred data and keeps the alias during navigation',
    async ({ page }) => {
      await page.goto(`${redirectedBase}/alias-start`);
      await page.waitForSelector('#app[data-hydrated="true"]');
      await page.evaluate(() => {
        window.__SPA_MARKER = true;
      });
      const alias = page.getByRole('link', { name: 'Alias', exact: true });
      const [sidecar] = await Promise.all([
        page.waitForResponse((response) =>
          new URL(response.url()).pathname.startsWith('/_void/pages/'),
        ),
        alias.hover(),
      ]);
      expect(new URL(sidecar.url()).pathname).toBe('/_void/pages/about.json');
      expect(sidecar.ok()).toBe(true);
      await alias.click();
      await page.waitForSelector('[data-testid="about-title"]');
      expect(page.url()).toBe(`${redirectedBase}/alias`);
      expect(await page.evaluate(() => window.__SPA_MARKER)).toBe(true);
    },
  );

  browserTest('falls back to document navigation for external page redirects', async ({ page }) => {
    page.setDefaultTimeout(10_000);

    await page.goto(`${redirectedBase}/`);
    await page.waitForSelector('#app[data-hydrated="true"]');

    await page.click('a[href="/external-legacy"]');
    await page.waitForURL(`${externalBase}/external-target`);
    await page.waitForSelector('text=External Target');
  });
});

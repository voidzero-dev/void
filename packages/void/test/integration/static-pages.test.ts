import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import { createIsolatedPlayground } from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { GENERATED_ASSET_HEADERS_MARKER } from '../../src/asset-worker-bypass.ts';
import type { ManifestOnlyDeployPayload, PlatformClient } from '../../src/cli/client.ts';
import { runFullDeploy } from '../../src/cli/deploy-managed-full.ts';
import { savePlatformConnection } from '../../src/cli/platform-registry.ts';
import { renderVoidConfig } from '../../src/config-write.ts';
import { readConfig } from '../../src/config.ts';
import { deserializePageData } from '../../src/pages/serialize.ts';
import { collectPrerenderPaths } from '../../src/prerender.ts';
import { isolateVoidHome } from '../helpers/temp-void-home.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const PLAYGROUND = 'playground/static-pages';
let fixture: IsolatedPlayground;
let DIST: string;

function removeWranglerConfig(root: string) {
  rmSync(join(root, 'wrangler.jsonc'), { force: true });
  rmSync(join(root, 'wrangler.json'), { force: true });
}

vi.mock('../../src/cli/void-home.ts', () => import('../helpers/temp-void-home.ts'));
isolateVoidHome();

it('prerenders all 12 pages with a shared rate limit of three', async () => {
  const { root, cleanup } = createIsolatedPlayground(ROOT, PLAYGROUND);
  onTestFinished(cleanup);
  removeWranglerConfig(root);
  const ratelimits = [{ name: 'LIMITER', namespace_id: '1001', simple: { limit: 3, period: 60 } }];
  writeFileSync(
    join(root, 'void.config.ts'),
    renderVoidConfig({
      ...readConfig(root),
      cloudflare: {
        d1_databases: [
          {
            binding: 'DB',
            database_name: 'local',
            database_id: '00000000-0000-0000-0000-000000000001',
          },
        ],
        ratelimits,
      },
    }),
  );

  const pages = Array.from({ length: 12 }, (_, index) => ({ slug: `article-${index + 1}` }));
  rmSync(join(root, 'pages'), { recursive: true });
  mkdirSync(join(root, 'pages'));
  writeFileSync(join(root, 'pages/[slug].vue'), '<template><h1>Article</h1></template>');
  writeFileSync(
    join(root, 'pages/[slug].server.ts'),
    `export function getPrerenderPaths() { return ${JSON.stringify(pages)}; }`,
  );
  mkdirSync(join(root, 'middleware'), { recursive: true });
  writeFileSync(
    join(root, 'middleware/01.rate-limit.ts'),
    `import { defineMiddleware } from 'void';
export default defineMiddleware(async (c, next) => {
  const { success } = await c.env.LIMITER.limit({ key: 'shared-key' });
  if (!success) return c.text('Too Many Requests', 429);
  await next();
});
`,
  );

  await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });

  for (const { slug } of pages) {
    expect(readFileSync(join(root, `dist/client/${slug}.html`), 'utf8')).toContain(
      '<h1>Article</h1>',
    );
  }
  const wrangler = JSON.parse(readFileSync(join(root, 'dist/ssr/wrangler.json'), 'utf8')) as {
    ratelimits?: unknown;
  };
  expect(wrangler.ratelimits).toEqual(ratelimits);
  expect(existsSync(join(root, '.void/v3/ratelimit'))).toBe(false);
});

it('deploys prerendered flag fallbacks as a static site when feature flags are available', async () => {
  const { root, cleanup } = createIsolatedPlayground(ROOT, PLAYGROUND);
  onTestFinished(cleanup);
  removeWranglerConfig(root);
  rmSync(join(root, 'pages/items'), { recursive: true });
  const origin = 'http://127.0.0.1:8715';
  vi.stubEnv('VOID_API_URL', origin);
  vi.stubEnv('VOID_PLATFORM_REGISTRY_DIR', join(root, 'registry'));
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  savePlatformConnection({
    accountId: null,
    apiUrl: origin,
    applicationDomain: 'apps.example.test',
    displayName: 'Fixture platform',
    installationId: null,
    kind: 'connected',
    proxyUrl: origin,
  });
  writeFileSync(
    join(root, 'pages/about.server.ts'),
    `import { defineHandler } from 'void';
import { defineFlags } from 'void/flags';

const flags = defineFlags({ message: false });
export const loader = defineHandler(async () => ({
  content: await flags.getBoolean('message') ? 'enabled' : 'declared fallback',
}));
`,
  );
  const requireFlagsSupport = vi.fn(async () => {});
  const finalizeDeploy = vi.fn(async function* (
    _projectId: string,
    payload: ManifestOnlyDeployPayload,
  ) {
    const url = 'https://static.test';
    yield {
      event: 'done' as const,
      deployment: 'dep_static',
      url,
      urls: [url],
      assets: Object.keys(payload.assetManifest).length,
      workers: 0,
    };
  });
  const client = {
    createPrerenderToken: async () => 'fixture-prerender-token',
    preflight: async (_projectId: string, assets: ManifestOnlyDeployPayload['assetManifest']) => ({
      needed: [],
      skipped: Object.keys(assets).length,
    }),
    requireFlagsSupport,
    finalizeDeploy,
    getProjectSecurity: async () => null,
  } as unknown as PlatformClient;

  await runFullDeploy(root, { projectId: 'proj_static', slug: 'static' }, client, readConfig(root));

  expect(requireFlagsSupport).toHaveBeenCalledOnce();
  expect(finalizeDeploy).toHaveBeenCalledOnce();
  const [, payload] = finalizeDeploy.mock.calls[0];
  expect(payload.manifest).toMatchObject({ version: 3, type: 'static' });
  expect(payload.manifest.bindings).toEqual({});
  expect(payload.workerInput).toBeUndefined();
  expect(payload.workerFiles).toBeUndefined();
  expect(payload.assetManifest['/about.html']).toBeDefined();
  const page = deserializePageData<{ props: { content: string } }>(
    readFileSync(join(root, 'dist/client/_void/pages/about.json'), 'utf8'),
  );
  expect(page.props.content).toBe('declared fallback');
});

describe('playground/static-pages build (output: static)', () => {
  beforeAll(async () => {
    fixture = createIsolatedPlayground(ROOT, PLAYGROUND);
    DIST = join(fixture.root, 'dist');
    removeWranglerConfig(fixture.root);
    await execFileAsync('vp', ['run', 'build'], { cwd: fixture.root, stdio: 'pipe' });
  });

  afterAll(() => {
    fixture?.cleanup();
  });

  it('emits worker entry and client manifest', () => {
    const workerEntry = join(DIST, 'ssr/index.js');
    const clientManifest = join(DIST, 'client/.vite/manifest.json');

    expect(existsSync(workerEntry)).toBe(true);
    expect(existsSync(clientManifest)).toBe(true);
  });

  it('serves the generated 404 for missing static URLs with HTTP 404', async () => {
    const html = readFileSync(join(DIST, 'client/404.html'), 'utf8');
    expect(html).toContain('<title>404: Not Found</title>');
    const runtime = new Miniflare(
      convertV4MiniflareOptions({
        compatibilityDate: '2026-07-01',
        modules: true,
        script: 'export default { fetch(request, env) { return env.ASSETS.fetch(request); } };',
        assets: {
          directory: join(DIST, 'client'),
          binding: 'ASSETS',
          run_worker_first: true,
          routerConfig: { has_user_worker: true },
          assetConfig: { not_found_handling: '404-page' },
        },
      }),
    );
    try {
      for (const path of ['/missing', '/nested/missing']) {
        const response = await runtime.dispatchFetch(`http://localhost${path}`);
        expect(response.status).toBe(404);
        expect(response.headers.get('content-type')).toContain('text/html');
        expect(await response.text()).toBe(html);
      }
    } finally {
      await runtime.dispose();
    }
  });

  it('prerenders index.html with production asset URLs', () => {
    const indexPath = join(DIST, 'client/index.html');
    expect(existsSync(indexPath)).toBe(true);

    const html = readFileSync(indexPath, 'utf8');
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('data-testid="home-title"');
    expect(html).toContain('Home');
    expect(html).toContain('static pages playground');

    // Must use production asset URLs, not dev-time URLs
    expect(html).toContain('src="/assets/');
    expect(html).not.toContain('/@vite/client');
    expect(html).not.toContain('/@id/');
  });

  it('prerenders about.html with production asset URLs', () => {
    const aboutPath = join(DIST, 'client/about.html');
    expect(existsSync(aboutPath)).toBe(true);

    const html = readFileSync(aboutPath, 'utf8');
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('data-testid="about-title"');
    expect(html).toContain('About');
    expect(html).toContain('static HTML');

    // Must use production asset URLs, not dev-time URLs
    expect(html).toContain('src="/assets/');
    expect(html).not.toContain('/@vite/client');
    expect(html).not.toContain('/@id/');
  });

  it('emits static page data for prerendered routes', () => {
    const indexData = deserializePageData<{
      component: string;
      props: Record<string, unknown>;
      url: string;
    }>(readFileSync(join(DIST, 'client/_void/pages/index.json'), 'utf8'));
    const aboutData = deserializePageData<{
      component: string;
      props: Record<string, unknown>;
      url: string;
    }>(readFileSync(join(DIST, 'client/_void/pages/about.json'), 'utf8'));

    expect(indexData.component).toBe('index');
    expect(indexData.url).toBe('/');
    expect(indexData.props.title).toBe('Home');
    expect(aboutData.component).toBe('about');
    expect(aboutData.url).toBe('/about');
    expect(aboutData.props.content).toBe('About page content');
  });

  it('keeps relative social preview URLs in prerendered head as written', () => {
    const html = readFileSync(join(DIST, 'client/about.html'), 'utf8');
    expect(html).toContain('<meta property="og:image" content="/og.jpg"');
    expect(html).not.toContain('http://localhost/og.jpg');
    const data = deserializePageData<{ head?: { meta?: Array<Record<string, string>> } }>(
      readFileSync(join(DIST, 'client/_void/pages/about.json'), 'utf8'),
    );
    expect(data.head?.meta).toContainEqual({ property: 'og:image', content: '/og.jpg' });
  });

  it('prerenders the document and the page data a loader tells apart', () => {
    const html = readFileSync(join(DIST, 'client/request-kind.html'), 'utf8');
    expect(html).toContain('>document</p>');
    // The file serves client navigations and prefetches alike.
    const data = deserializePageData<{ props: { kind: string } }>(
      readFileSync(join(DIST, 'client/_void/pages/request-kind.json'), 'utf8'),
    );
    expect(data.props.kind).toBe('navigation');
  });

  it('prerenders client-only pages as shells with static page data', () => {
    const clientOnlyPath = join(DIST, 'client/client-only.html');
    expect(existsSync(clientOnlyPath)).toBe(true);

    const html = readFileSync(clientOnlyPath, 'utf8');
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('__VOID_PAGE_DATA__');
    expect(html).toContain('data-void-ssr="false"');
    expect(html).toContain('Client-only Static Page');
    expect(html).not.toContain('data-testid="client-only-title"');
    expect(html).not.toContain('client-only static page component rendered on the server');

    const pageData = deserializePageData<{
      component: string;
      props: Record<string, unknown>;
      url: string;
    }>(readFileSync(join(DIST, 'client/_void/pages/client-only.json'), 'utf8'));
    expect(pageData.component).toBe('client-only');
    expect(pageData.url).toBe('/client-only');
    expect(pageData.props.title).toBe('Client-only Static Page');
    expect(pageData.props.marker).toBe('static-loader-props');
  });

  it('prerenders dynamic pages with getPrerenderPaths', () => {
    // posts/[slug] exports getPrerenderPaths returning [{slug:"hello"},{slug:"world"}]
    const helloPath = join(DIST, 'client/posts/hello.html');
    const worldPath = join(DIST, 'client/posts/world.html');
    expect(existsSync(helloPath)).toBe(true);
    expect(existsSync(worldPath)).toBe(true);

    const html = readFileSync(helloPath, 'utf8');
    expect(html).toContain('data-testid="post-title"');
    expect(html).toContain('Post hello');
  });

  it('collects prerender paths from the built worker endpoint', async () => {
    const paths = await collectPrerenderPaths({
      root: fixture.root,
      workerDir: join(DIST, 'ssr'),
      clientDir: join(DIST, 'client'),
      persistDir: join(fixture.root, '.void'),
    });

    expect(paths).toEqual(
      expect.arrayContaining([
        '/',
        '/about',
        '/client-only',
        '/posts/hello',
        '/posts/world',
        '/tags/vue',
        '/tags/vite',
        '/docs/getting-started',
        '/docs/guides/sidebar-nesting',
      ]),
    );
    expect(paths).not.toContain('/items/:id');
    // Catch-all paths must not contain the raw pattern suffix
    for (const p of paths) {
      expect(p).not.toContain('{.+}');
    }
  });

  it('prerenders dynamic pages with getPrerenderPaths using virtual modules', () => {
    const vuePath = join(DIST, 'client/tags/vue.html');
    const vitePath = join(DIST, 'client/tags/vite.html');
    expect(existsSync(vuePath)).toBe(true);
    expect(existsSync(vitePath)).toBe(true);

    const html = readFileSync(vuePath, 'utf8');
    expect(html).toContain('data-testid="tag-title"');
    expect(html).toContain('Tag vue');
  });

  it('prerenders catch-all pages with getPrerenderPaths', () => {
    // docs/[...slug] exports getPrerenderPaths returning single and multi-segment slugs
    const gettingStartedPath = join(DIST, 'client/docs/getting-started.html');
    const sidebarNestingPath = join(DIST, 'client/docs/guides/sidebar-nesting.html');
    expect(existsSync(gettingStartedPath)).toBe(true);
    expect(existsSync(sidebarNestingPath)).toBe(true);

    const html = readFileSync(gettingStartedPath, 'utf8');
    expect(html).toContain('data-testid="doc-title"');
    expect(html).toContain('Doc getting-started');

    // Filenames must not contain the raw catch-all pattern suffix
    expect(existsSync(join(DIST, 'client/docs/getting-started{.+}.html'))).toBe(false);
    expect(existsSync(join(DIST, 'client/docs/guides/sidebar-nesting{.+}.html'))).toBe(false);
  });

  it('does not prerender dynamic pages without getPrerenderPaths', () => {
    // items/[id] has no getPrerenderPaths, so it should NOT be prerendered
    expect(existsSync(join(DIST, 'client/items'))).toBe(false);
  });

  it('wrangler.json has correct asset config', () => {
    const wranglerConfig = JSON.parse(readFileSync(join(DIST, 'ssr/wrangler.json'), 'utf8')) as {
      assets?: {
        directory?: string;
        not_found_handling?: string;
        run_worker_first?: boolean | Array<string>;
      };
    };
    expect(wranglerConfig.assets?.directory).toBe('../client');
    // Pages with a server module stay on the Worker; /plain has none, so its file answers.
    expect(wranglerConfig.assets?.run_worker_first).toEqual([
      '/__void',
      '/__void/*',
      '/',
      '/about',
      '/client-only',
      '/docs/*',
      '/items/*',
      '/posts/*',
      '/request-kind',
      '/tags/*',
    ]);
    expect(wranglerConfig.assets?.not_found_handling).toBe('none');
  });

  it('serves a page without a server module from its prerendered file', async () => {
    const wranglerConfig = JSON.parse(readFileSync(join(DIST, 'ssr/wrangler.json'), 'utf8')) as {
      assets: { run_worker_first: Array<string> };
    };
    // Hashed files keep the immutable policy without the Worker.
    const headers = readFileSync(join(DIST, 'client/_headers'), 'utf8');
    expect(headers.startsWith(GENERATED_ASSET_HEADERS_MARKER)).toBe(true);
    expect(headers).toContain('/assets/');
    expect(headers).toContain('immutable');
    const runtime = new Miniflare(
      convertV4MiniflareOptions({
        compatibilityDate: '2026-07-01',
        modules: true,
        script: "export default { fetch() { return new Response('worker'); } };",
        assets: {
          directory: join(DIST, 'client'),
          binding: 'ASSETS',
          run_worker_first: wranglerConfig.assets.run_worker_first,
          routerConfig: { has_user_worker: true },
          assetConfig: { not_found_handling: 'none' },
        },
      }),
    );
    try {
      const plain = await runtime.dispatchFetch('http://localhost/plain');
      expect(plain.status).toBe(200);
      expect(await plain.text()).toContain('data-testid="plain-title"');
      // A page with a server module still reaches the Worker first.
      const about = await runtime.dispatchFetch('http://localhost/about');
      expect(await about.text()).toBe('worker');
    } finally {
      await runtime.dispose();
    }
  });
});

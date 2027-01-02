import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { resolveAssetFilePolicies } from '../../../api/src/asset-segments/file-policies.ts';
import app from '../../src/index.ts';
import {
  createAssetStore,
  createAssetStoreEnv,
  fakeAssetHash,
  writeShardedDeployment,
} from '../asset-index-fixture.ts';
import { createMockExecutionContext, waitForBackgroundTasks } from '../execution-context.ts';

const PROJECT = 'proj-files';
const YEAR = 'public, max-age=31536000, immutable';
const ASK_AGAIN = 'public, max-age=0, must-revalidate';
const SITE = {
  '/index.html': '<h1>home</h1>',
  '/404.html': '<h1>missing</h1>',
  '/about.html': '<h1>about</h1>',
  '/docs/404.html': '<h1>missing doc</h1>',
  '/robots.txt': 'robots',
  '/captions.vtt': 'WEBVTT',
  '/LICENSE': 'license',
  '/assets/app-1a2b.js': 'export const app = 1;',
  '/assets/list.json': '[]',
  '/assets/hero-7c.riv': 'riv',
};
const FINGERPRINTED = new Set(['/assets/app-1a2b.js', '/assets/old-9z.js']);
const headerRules = [
  { pattern: '/robots.txt', headers: [['Cache-Control', 'public, max-age=60']] },
  {
    pattern: '/assets/*',
    headers: [
      ['X-Rule', 'assets'],
      ['CDN-Cache-Control', 'public, max-age=31536000'],
      ['Content-Encoding', 'gzip'],
    ],
  },
  { pattern: '/about', headers: [['X-Rule', 'about']] },
  { pattern: '/assets/*.riv', headers: [['Content-Type', 'application/rive']] },
] as Array<{ pattern: string; headers: Array<[string, string]> }>;

const edgeCache = new Map<string, Response>();
let sequence = 0;

beforeEach(() => {
  edgeCache.clear();
  vi.stubGlobal('caches', {
    default: {
      match: async (key: Request) => edgeCache.get(key.url)?.clone(),
      put: async (key: Request, response: Response) => {
        edgeCache.set(key.url, new Response(await response.arrayBuffer(), response));
      },
      delete: async (key: Request) => edgeCache.delete(key.url),
    },
  });
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A deployment as the API stores it for a CLI that says which files are fingerprinted. */
function deploy(
  store: ReturnType<typeof createAssetStore>,
  files: Readonly<Record<string, string>>,
  rules = headerRules,
): string {
  const id = `files-${++sequence}`;
  const manifest = Object.fromEntries(
    Object.keys(files).map((path) => [
      path,
      { hash: path, size: 1, fingerprinted: FINGERPRINTED.has(path) },
    ]),
  );
  const policies = resolveAssetFilePolicies(manifest, { filesFirst: true, headerRules: rules });
  writeShardedDeployment(store, PROJECT, id, files, { shards: 5, policies });
  return id;
}

function createApp(
  routing: Readonly<Record<string, unknown>> = {},
  answer: () => Response = () => new Response('app'),
) {
  const store = createAssetStore();
  const id = deploy(store, SITE);
  const worker = vi.fn(answer);
  const { env, kvReads } = createAssetStoreEnv(
    store,
    {
      projectId: PROJECT,
      workerName: 'user-app',
      assetManifestId: id,
      version: id,
      type: 'void',
      ssr: true,
      filesFirst: true,
      hashedAssetsPrefix: 'assets',
      headerRules,
      ...routing,
      assetConfig: {
        not_found_handling: 'none',
        // Cloudflare's asset layer never has the bytes here, so they come from storage.
        run_worker_first: ['/account/*'],
        ...(routing.assetConfig as object | undefined),
      },
    },
    worker,
  );
  const get = async (path: string, init?: RequestInit) => {
    const ctx = createMockExecutionContext();
    const response = await app.fetch(new Request(`https://app.void.app${path}`, init), env, ctx);
    await waitForBackgroundTasks(ctx);
    return response;
  };
  return { env, get, id, kvReads, store, worker };
}

const asked = (kind: string) => ({ headers: { 'Sec-Fetch-Dest': kind } });

describe('a deployment that stores what its files are sent with', () => {
  it('sends a file with its stored headers to every visitor', async () => {
    const { get, worker } = createApp();
    for (const headers of [{}, { Cookie: 'session=1' }, { Authorization: 'Bearer token' }] as Array<
      Record<string, string>
    >) {
      const script = await get('/assets/app-1a2b.js', { headers });
      expect(await script.text()).toBe(SITE['/assets/app-1a2b.js']);
      expect(script.headers.get('Cache-Control')).toBe(YEAR);
      expect(script.headers.get('X-Rule')).toBe('assets');
      expect(script.headers.get('Content-Encoding')).toBeNull();
      expect((await get('/assets/list.json', { headers })).headers.get('Cache-Control')).toBe(
        ASK_AGAIN,
      );
      expect((await get('/robots.txt', { headers })).headers.get('Cache-Control')).toBe(
        'public, max-age=60',
      );
      expect((await get('/about', { headers })).headers.get('X-Rule')).toBe('about');
    }
    // Once for each of the four files, to ask Cloudflare's asset layer for its bytes.
    expect(worker).toHaveBeenCalledTimes(4);
  });

  it('answers with a 304 for a file that did not change, for every visitor', async () => {
    const { get } = createApp();
    for (const [path, cache] of [
      ['/assets/app-1a2b.js', YEAR],
      ['/assets/list.json', ASK_AGAIN],
    ] as const) {
      const etag = `"${fakeAssetHash(SITE[path])}"`;
      for (const visitor of [{}, { Cookie: 'session=1' }] as Array<Record<string, string>>) {
        const again = await get(path, { headers: { ...visitor, 'If-None-Match': etag } });
        expect([again.status, await again.text()]).toEqual([304, '']);
        expect(again.headers.get('Cache-Control')).toBe(cache);
      }
    }
  });

  it('gives a rewritten URL no year either in a 304, a part or a HEAD', async () => {
    const { get } = createApp(
      {
        redirectRules: [{ source: '/latest.js', destination: '/assets/app-1a2b.js', status: 200 }],
      },
      () =>
        new Response('exp', {
          status: 206,
          headers: { 'Content-Range': 'bytes 0-2/21', 'Content-Length': '3' },
        }),
    );
    const etag = `"${fakeAssetHash(SITE['/assets/app-1a2b.js'])}"`;
    for (const [init, status] of [
      [{ headers: { 'If-None-Match': etag } }, 304],
      [{ headers: { 'If-None-Match': etag, Range: 'bytes=0-2' } }, 304],
      [{ headers: { Range: 'bytes=0-2' } }, 206],
      [{ method: 'HEAD' }, 200],
    ] as Array<[RequestInit, number]>) {
      const response = await get('/latest.js', init);
      expect(response.status).toBe(status);
      expect(response.headers.get('Cache-Control')).toBe(ASK_AGAIN);
    }
  });

  it('sends a file when the edge cache fails', async () => {
    const { get } = createApp();
    vi.stubGlobal('caches', {
      default: {
        match: async () => {
          throw new Error('cache unavailable');
        },
        put: async () => {},
      },
    });
    expect(await (await get('/robots.txt')).text()).toBe('robots');
  });

  it("uses no shared cache on a name below the project's own", async () => {
    const { env, store, id } = createApp({ subdomains: true });
    const previous = deploy(store, { '/assets/old-9z.js': 'old' });
    store.r2.set(
      `recent-deployments/${PROJECT}.json`,
      JSON.stringify({ deployments: [id, previous] }),
    );
    for (const path of ['/robots.txt', '/assets/app-1a2b.js', '/assets/old-9z.js']) {
      const ctx = createMockExecutionContext();
      const response = await app.fetch(new Request(`https://red.app.void.app${path}`), env, ctx);
      expect(response.status, path).toBe(200);
      await response.text();
      await waitForBackgroundTasks(ctx);
    }
    expect(edgeCache.size).toBe(0);
  });

  it('goes by the index, also for a deployment that names no folder', async () => {
    const { get, worker } = createApp(
      { hashedAssetsPrefix: undefined },
      () => new Response('page'),
    );
    expect((await get('/assets/app-1a2b.js')).headers.get('Cache-Control')).toBe(YEAR);
    worker.mockClear();
    // Nothing says that this is the build's folder, so the app answers and keeps its policy.
    const missing = await get('/assets/gone.js');
    expect(await missing.text()).toBe('page');
    expect(missing.headers.get('Cache-Control')).toBeNull();
    expect(worker).toHaveBeenCalledOnce();
  });

  it('asks again with the ETag, and refuses other methods', async () => {
    const { get } = createApp();
    const etag = `"${fakeAssetHash(SITE['/robots.txt'])}"`;
    expect((await get('/robots.txt')).headers.get('ETag')).toBe(etag);
    for (const header of [etag, `W/${etag}`, `"other", ${etag}`]) {
      const again = await get('/robots.txt', { headers: { 'If-None-Match': header } });
      expect(again.status).toBe(304);
      expect(again.headers.get('Cache-Control')).toBe('public, max-age=60');
    }
    const head = await get('/robots.txt', { method: 'HEAD' });
    expect([head.status, await head.text(), head.headers.get('Content-Length')]).toEqual([
      200,
      '',
      '6',
    ]);
    expect((await get('/robots.txt', { method: 'POST' })).status).toBe(405);
  });

  it('leads to the one URL of a page, but sends the file that a rule names', async () => {
    const { get } = createApp({
      redirectRules: [
        { source: '/legal', destination: '/about.html', status: 200 },
        { source: '/latest.js', destination: '/assets/app-1a2b.js', status: 200 },
      ],
    });
    const redirect = await get('/about.html?a=1');
    expect([redirect.status, redirect.headers.get('Location')]).toEqual([307, '/about?a=1']);
    const named = await get('/legal');
    expect([named.status, await named.text()]).toEqual([200, SITE['/about.html']]);
    const script = await get('/latest.js');
    expect(await script.text()).toBe(SITE['/assets/app-1a2b.js']);
    expect(script.headers.get('Cache-Control')).toBe(ASK_AGAIN);
    // From a header rule for the file, as on every other target.
    expect(script.headers.get('CDN-Cache-Control')).toBe('public, max-age=31536000');
  });

  it('answers a missing build file itself, and no cache may keep that', async () => {
    const { get, worker } = createApp();
    for (const path of ['/assets/gone.js', '/assets/gone', '/%61ssets/gone.js']) {
      for (const init of [
        asked('document'),
        { headers: { Cookie: 'session=1' } },
        { method: 'HEAD' },
      ]) {
        const response = await get(path, init);
        expect(response.status).toBe(404);
        expect(response.headers.get('Cache-Control')).toBe('no-store');
        expect(response.headers.get('CDN-Cache-Control')).toBeNull();
      }
    }
    expect(worker).not.toHaveBeenCalled();
  });

  it('knows the whole name of a nested build folder', async () => {
    const { get } = createApp({ hashedAssetsPrefix: 'blog/static' });
    expect(await (await get('/blog/release.v2')).text()).toBe('app');
    expect((await get('/blog/static/gone.js')).status).toBe(404);
  });

  it('asks each time whether the deployment has a file', async () => {
    const { get } = createApp();
    expect((await get('/assets/app-1a2b.js')).status).toBe(200);
    // The deploy was undone. Its bytes are still in the edge cache.
    const undone = createApp({ assetManifestId: 'files-before', version: 'files-before' });
    writeShardedDeployment(
      undone.store,
      PROJECT,
      'files-before',
      { '/index.html': 'before' },
      {
        shards: 5,
        policies: resolveAssetFilePolicies(
          { '/index.html': { hash: 'before', size: 6, fingerprinted: false } },
          { filesFirst: true, headerRules: [] },
        ),
      },
    );
    expect((await undone.get('/assets/app-1a2b.js')).status).toBe(404);
  });

  it('asks a framework about a missing file, which its own route can have', async () => {
    const { get, worker } = createApp(
      { type: 'framework' },
      () => new Response('from a route', { headers: { 'Cache-Control': 'max-age=30' } }),
    );
    const response = await get('/assets/report.json');
    expect(await response.text()).toBe('from a route');
    expect(response.headers.get('Cache-Control')).toBe('max-age=30');
    expect(worker).toHaveBeenCalledOnce();
  });

  it('sends the type that Cloudflare gives a file, and none for a name without one', async () => {
    const { get } = createApp();
    expect((await get('/captions.vtt')).headers.get('Content-Type')).toBe(
      'text/vtt; charset=utf-8',
    );
    expect((await get('/LICENSE')).headers.get('Content-Type')).toBeNull();
    // A rule can say it, for every visitor.
    for (const headers of [{}, { Cookie: 'session=1' }] as Array<Record<string, string>>) {
      const file = await get('/assets/hero-7c.riv', { headers });
      expect(file.headers.get('Content-Type')).toBe('application/rive');
    }
  });

  it('leaves another missing path, and every path the app sees first, to the app', async () => {
    const { get, worker } = createApp();
    for (const path of ['/pricing', '/account/me', '/old-script.js', '/api/items']) {
      expect(await (await get(path)).text()).toBe('app');
    }
    expect(worker).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['single-page-application', '/settings/profile', 200, '/index.html'],
    ['404-page', '/settings/profile', 404, '/404.html'],
    ['404-page', '/docs/v2/intro', 404, '/docs/404.html'],
  ] as const)('answers with %s for %s', async (handling, path, status, page) => {
    const { get, worker } = createApp({ assetConfig: { not_found_handling: handling } });
    for (const init of [asked('document'), asked('iframe'), {}]) {
      const response = await get(path, init);
      expect([response.status, await response.text()]).toEqual([status, SITE[page]]);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(response.headers.get('ETag')).toBeNull();
    }
    for (const kind of ['script', 'image', 'empty']) {
      const response = await get(path, asked(kind));
      expect([response.status, await response.text()]).toEqual([404, 'Not Found']);
    }
    // Only for the bytes of the page.
    expect(worker).toHaveBeenCalledTimes(1);
  });

  it('sends the fingerprinted files of a recent deployment, and only those', async () => {
    const { get, id, store, worker } = createApp();
    const previous = deploy(store, { '/assets/old-9z.js': 'old', '/assets/old.json': 'old' }, [
      { pattern: '/assets/*', headers: [['X-Rule', 'of the old version']] },
    ]);
    const recent = `recent-deployments/${PROJECT}.json`;
    store.r2.set(recent, JSON.stringify({ deployments: [id, previous] }));
    for (let visit = 0; visit < 2; visit++) {
      const script = await get('/assets/old-9z.js');
      expect([script.status, await script.text()]).toEqual([200, 'old']);
      expect(script.headers.get('Cache-Control')).toBe(YEAR);
      // A file keeps the headers it was deployed with.
      expect(script.headers.get('X-Rule')).toBe('of the old version');
      // What was found once needs no list.
      store.r2.delete(recent);
    }
    store.r2.set(recent, JSON.stringify({ deployments: [id, previous] }));
    expect((await get('/assets/old.json')).status).toBe(404);
    expect(worker).not.toHaveBeenCalled();
  });

  it('looks for a replaced script again when it moved to another object in storage', async () => {
    const { get, id, store } = createApp();
    const script = 'export const old = 1;';
    const recent = `recent-deployments/${PROJECT}.json`;
    const first = deploy(store, { '/assets/old-9z.js': script, '/robots.txt': 'first' });
    store.r2.set(recent, JSON.stringify({ deployments: [id, first] }));
    // Keeps where the file is, without its bytes.
    expect((await get('/assets/old-9z.js', { headers: { 'If-None-Match': '*' } })).status).toBe(
      304,
    );
    expect((await get('/assets/old-9z.js', { method: 'HEAD' })).status).toBe(200);
    for (const key of store.r2.keys()) {
      if (store.r2.get(key)?.includes(script)) {
        store.r2.delete(key);
      }
    }
    const second = deploy(store, { '/assets/old-9z.js': script, '/robots.txt': 'second' });
    store.r2.set(recent, JSON.stringify({ deployments: [id, second] }));
    const response = await get('/assets/old-9z.js');
    expect([response.status, await response.text()]).toEqual([200, script]);
  });

  it('answers for a missing script within a second when storage hangs', async () => {
    const { env, get } = createApp();
    env.STATIC_ASSETS_R2.get = (async () =>
      new Promise(() => {})) as unknown as typeof env.STATIC_ASSETS_R2.get;
    vi.useFakeTimers();
    try {
      const answer = get('/assets/none.js');
      await vi.advanceTimersByTimeAsync(1000);
      expect((await answer).status).toBe(404);
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets the app answer when the list of files cannot be read', async () => {
    const { env, get } = createApp();
    const read = env.ROUTING.get.bind(env.ROUTING) as (key: string) => Promise<string | null>;
    env.ROUTING.get = (async (key: string) => {
      if (key.startsWith('manifest:')) {
        throw new Error('KV unavailable');
      }
      return read(key);
    }) as unknown as typeof env.ROUTING.get;
    expect(await (await get('/pricing')).text()).toBe('app');
    expect(await (await get('/robots.txt')).text()).toBe('app');
  });

  // `0` turns off the limit for the whole request, and not these.
  it.each([undefined, '0'])(
    'limits each read when storage hangs and DISPATCH_TIMEOUT_MS is %s',
    async (timeout) => {
      const { env, get } = createApp();
      Object.assign(env, { DISPATCH_TIMEOUT_MS: timeout });
      const read = env.ROUTING.get.bind(env.ROUTING) as (key: string) => Promise<string | null>;
      env.STATIC_ASSETS_R2.get = (async () =>
        new Promise(() => {})) as unknown as typeof env.STATIC_ASSETS_R2.get;
      vi.useFakeTimers();
      try {
        const script = get('/assets/none.js');
        await vi.advanceTimersByTimeAsync(1000);
        expect((await script).status).toBe(404);
        env.ROUTING.get = (async (key: string) =>
          key.startsWith('manifest:')
            ? new Promise(() => {})
            : read(key)) as unknown as typeof env.ROUTING.get;
        const page = get('/pricing');
        await vi.advanceTimersByTimeAsync(2000);
        expect(await (await page).text()).toBe('app');
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('lets the app answer when reading the list takes too long', async () => {
    const { env, get } = createApp();
    const read = env.ROUTING.get.bind(env.ROUTING) as (key: string) => Promise<string | null>;
    env.ROUTING.get = (async (key: string) =>
      key.startsWith('manifest:')
        ? new Promise(() => {})
        : read(key)) as unknown as typeof env.ROUTING.get;
    vi.useFakeTimers();
    try {
      const answers = [get('/robots.txt'), get('/account/a.txt')];
      await vi.advanceTimersByTimeAsync(2000);
      for (const answer of answers) {
        expect(await (await answer).text()).toBe('app');
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits once for a list that cannot be read, and not for each page', async () => {
    const { env, get } = createApp();
    const read = env.ROUTING.get.bind(env.ROUTING) as (key: string) => Promise<string | null>;
    const readList = vi.fn(() => new Promise<null>(() => {}));
    env.ROUTING.get = (async (key: string) =>
      key.startsWith('manifest:') ? readList() : read(key)) as unknown as typeof env.ROUTING.get;
    vi.useFakeTimers();
    try {
      const first = get('/pricing');
      await vi.advanceTimersByTimeAsync(2000);
      expect(await (await first).text()).toBe('app');
      const reads = readList.mock.calls.length;
      expect(await (await get('/pricing')).text()).toBe('app');
      expect(readList).toHaveBeenCalledTimes(reads);
      // And reads it again a few seconds later.
      vi.setSystemTime(Date.now() + 5000);
      const later = get('/pricing');
      await vi.advanceTimersByTimeAsync(2000);
      await later;
      expect(readList.mock.calls.length).toBeGreaterThan(reads);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads the parts of the list that a page needs at once', async () => {
    const { env, get } = createApp();
    const read = env.ROUTING.get.bind(env.ROUTING) as (key: string) => Promise<string | null>;
    let rounds = 0;
    let isReading = false;
    env.ROUTING.get = (async (key: string) => {
      if (key.startsWith('manifest:') && !isReading) {
        isReading = true;
        rounds++;
        setTimeout(() => {
          isReading = false;
        }, 5);
        await new Promise((resolve) => {
          setTimeout(resolve, 5);
        });
      } else if (key.startsWith('manifest:')) {
        await new Promise((resolve) => {
          setTimeout(resolve, 5);
        });
      }
      return read(key);
    }) as unknown as typeof env.ROUTING.get;
    expect(await (await get('/pricing')).text()).toBe('app');
    // The size of the list, and then every part.
    expect(rounds).toBe(2);
  });

  it('sends a small text file from the asset layer when storage fails', async () => {
    const { env, get } = createApp(
      {},
      () =>
        new Response('robots', {
          headers: { 'Content-Type': 'text/plain', 'Content-Length': '6' },
        }),
    );
    env.STATIC_ASSETS_R2.get = async () => {
      throw new Error('R2 unavailable');
    };
    const response = await get('/robots.txt');
    expect([response.status, await response.text()]).toEqual([200, 'robots']);
  });

  it("keeps the policy of another app's answer that this one passes on", async () => {
    const { get } = createApp(
      {},
      () =>
        new Response('passed on', {
          headers: { 'X-Void-No-Match': '1', 'Cache-Control': 'public, max-age=30' },
        }),
    );
    expect((await get('/pricing')).headers.get('Cache-Control')).toBe('public, max-age=30');
  });

  describe('on a static site', () => {
    const site = (
      fallbackRules: Array<{ source: string; destination: string; status: number }>,
      assetConfig: Record<string, string> = { not_found_handling: '404-page' },
      headerRules = [{ pattern: '/fresh.txt', headers: [['Cache-Control', 'no-store']] }] as Array<{
        pattern: string;
        headers: Array<Array<string>>;
      }>,
    ) => {
      const { store, env, get } = createApp({ fallbackRules });
      const id = deploy(
        store,
        {
          ...SITE,
          '/a b.txt': 'space',
          '/ü.txt': 'accent',
          '/docs/index.html': 'docs',
          '/fresh.txt': 'fresh',
          '/.vite/manifest.json': '{}',
        },
        headerRules as Parameters<typeof deploy>[2],
      );
      const read = env.ROUTING.get.bind(env.ROUTING) as (key: string) => Promise<string | null>;
      env.ROUTING.get = (async (key: string) => {
        const value = await read(key);
        return key.startsWith('manifest:') || key.includes('analytics') || key.startsWith('__void')
          ? value
          : JSON.stringify({
              projectId: PROJECT,
              type: 'static',
              staticDeploymentId: id,
              version: id,
              filesFirst: true,
              hashedAssetsPrefix: 'assets',
              assetConfig,
              headerRules,
              fallbackRules,
            });
      }) as unknown as typeof env.ROUTING.get;
      return get;
    };

    it.each([
      ['/a b.txt', 'space'],
      ['/ü.txt', 'accent'],
      ['/about.html', SITE['/about.html']],
      ['/docs/index.html', 'docs'],
      ['/assets/../ü.txt', 'accent'],
    ])('sends %s for a fallback rule that names it', async (destination, body) => {
      const response = await site([{ source: '/gone', destination, status: 200 }])('/gone');
      expect([response.status, await response.text()]).toEqual([200, body]);
    });

    it('leads a visitor who picks an HTML file to its own URL', async () => {
      const get = site([{ source: '/old/*', destination: '/:splat', status: 200 }]);
      expect((await get('/old/about.html')).headers.get('Location')).toBe('/about');
      expect((await get('/old/docs/index.html')).headers.get('Location')).toBe('/docs/');
      expect((await get('/old/a%20b.txt')).status).toBe(200);
      expect((await get('/old/fresh.txt')).headers.get('Cache-Control')).toBe('no-store');
    });

    it('gives a missing path the page of an SPA without the header rules of the page', async () => {
      const rules = [
        {
          pattern: '/',
          headers: [
            ['Link', '</hero.png>; rel=preload'],
            ['X-Rule', 'home'],
          ],
        },
        { pattern: '/projects', headers: [['X-Rule', 'projects']] },
      ];
      const get = site([], { not_found_handling: 'single-page-application' }, rules);
      const headers = async (path: string) => {
        const response = await get(path);
        expect([response.status, await response.text()]).toEqual([200, SITE['/index.html']]);
        return ['Link', 'X-Rule', 'Content-Type', 'Content-Length'].map((name) =>
          response.headers.get(name),
        );
      };
      const html = ['text/html; charset=utf-8', '13'];
      expect(await headers('/')).toEqual(['</hero.png>; rel=preload', 'home', ...html]);
      expect(await headers('/projects')).toEqual([null, 'projects', ...html]);
      expect(await headers('/settings')).toEqual([null, null, ...html]);
    });

    it("keeps the build's own manifest to itself", async () => {
      expect((await site([])('/.vite/manifest.json')).status).toBe(404);
    });
  });

  describe('from before the deploy said that files come first', () => {
    const before = (routing: Readonly<Record<string, unknown>> = {}, answer?: () => Response) => {
      const created = createApp({ filesFirst: undefined, ...routing }, answer);
      const { store } = created;
      const id = `before-${++sequence}`;
      writeShardedDeployment(
        store,
        PROJECT,
        id,
        {
          ...SITE,
          '/index.html': 'home',
          '/404.html': 'missing',
          '/docs/index.html': 'docs',
          '/docs/404.html': 'missing in docs',
        },
        { shards: 5 },
      );
      return { ...created, id };
    };
    const staticSite = (routing: Readonly<Record<string, unknown>> = {}) => {
      const { env, id } = before();
      const read = env.ROUTING.get.bind(env.ROUTING) as (key: string) => Promise<string | null>;
      env.ROUTING.get = (async (key: string) => {
        const value = await read(key);
        return key.startsWith('manifest:') || key.includes('analytics') || key.startsWith('__void')
          ? value
          : JSON.stringify({
              projectId: PROJECT,
              type: 'static',
              staticDeploymentId: id,
              version: id,
              hashedAssetsPrefix: 'assets',
              assetConfig: { not_found_handling: '404-page' },
              ...routing,
            });
      }) as unknown as typeof env.ROUTING.get;
      return async (path: string, init?: RequestInit) => {
        const ctx = createMockExecutionContext();
        const response = await app.fetch(
          new Request(`https://app.void.app${path}`, init),
          env,
          ctx,
        );
        await waitForBackgroundTasks(ctx);
        return response;
      };
    };
    const rule = (pattern: string, name: string, value: string) => ({
      pattern,
      headers: [[name, value]],
    });

    it('takes `:name` in a header rule as text', async () => {
      const headerRules = [rule('/api/v1:health', 'Cache-Control', 'public, max-age=3600')];
      const answer = () => new Response('api', { headers: { 'Cache-Control': 'no-store' } });
      const old = before({ headerRules }, answer);
      expect((await old.get('/api/v12')).headers.get('Cache-Control')).toBe('no-store');
      expect((await old.get('/api/v1:health')).headers.get('Cache-Control')).toBe(
        'public, max-age=3600',
      );
      const open = createApp({ headerRules }, () => new Response('api'));
      expect((await open.get('/api/v12')).headers.get('Cache-Control')).toBe(
        'public, max-age=3600',
      );
      // Only a later deploy keeps the policy of the app.
      const { get } = createApp({ headerRules }, answer);
      expect((await get('/api/v12')).headers.get('Cache-Control')).toBe('no-store');
    });

    it('moves a request for a build file to HTTPS', async () => {
      const old = before({ alwaysUseHttps: true });
      const ctx = createMockExecutionContext();
      const request = new Request('http://app.void.app/assets/app-1a2b.js');
      const response = await app.fetch(request, old.env, ctx);
      expect([response.status, response.headers.get('Location')]).toEqual([
        308,
        'https://app.void.app/assets/app-1a2b.js',
      ]);
    });

    it('sends the pages of a static site as before', async () => {
      const headerRules = [rule('/robots.txt', 'Cache-Control', 'public, max-age=3600')];
      const get = staticSite({ headerRules });
      for (const path of ['/about.html', '/about']) {
        const about = await get(path);
        expect([about.status, await about.text()]).toEqual([200, SITE['/about.html']]);
      }
      expect((await get('/robots.txt')).headers.get('Cache-Control')).toBe(ASK_AGAIN);
      expect((await get('/assets/app-1a2b.js')).headers.get('Cache-Control')).toBe(YEAR);
      // The root's page, for a script as well.
      const missing = await get('/docs/none.js', asked('script'));
      expect([missing.status, await missing.text()]).toEqual([404, 'missing']);
      expect((await get('/assets/none.js')).status).toBe(404);
    });

    it('sends the shell of an SPA to every request, before a fallback rule', async () => {
      const get = staticSite({
        assetConfig: { not_found_handling: 'single-page-application' },
        fallbackRules: [{ source: '/*', destination: '/about', status: 200 }],
      });
      for (const init of [undefined, asked('script'), asked('image')]) {
        const response = await get('/none', init);
        expect([response.status, await response.text()]).toEqual([200, 'home']);
      }
    });
  });

  it("never takes Cloudflare's stub for a file, also without its length", async () => {
    const stub = 'Assets have not yet been deployed to this script.\n';
    const { get } = createApp(
      {},
      () =>
        new Response(new Response(stub).body, {
          headers: { 'Content-Type': 'text/plain' },
        }),
    );
    for (let visit = 0; visit < 2; visit++) {
      expect(await (await get('/robots.txt')).text()).toBe('robots');
    }
  });

  it("sends part of a file from Cloudflare's asset layer", async () => {
    const { get } = createApp(
      {},
      () =>
        new Response('rob', {
          status: 206,
          headers: { 'Content-Range': 'bytes 0-2/6', 'Content-Length': '3', ETag: '"theirs"' },
        }),
    );
    const part = await get('/robots.txt', { headers: { Range: 'bytes=0-2' } });
    expect([part.status, await part.text()]).toEqual([206, 'rob']);
    expect(part.headers.get('Content-Range')).toBe('bytes 0-2/6');
    expect(part.headers.get('ETag')).toBe(`"${fakeAssetHash('robots')}"`);
    expect(edgeCache.size).toBe(0);
  });

  it('sends the whole file to a browser that has part of another version', async () => {
    const part = () =>
      new Response('rob', { status: 206, headers: { 'Content-Range': 'bytes 0-2/6' } });
    const { get } = createApp({}, part);
    const headers = { Range: 'bytes=0-2', 'If-Range': '"earlier"' };
    const whole = await get('/robots.txt', { headers });
    expect([whole.status, await whole.text()]).toEqual([200, 'robots']);
  });
});

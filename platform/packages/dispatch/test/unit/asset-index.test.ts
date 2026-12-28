import { assetIndexShardKey, assetIndexShardOf } from '@voidcloud/api/asset-index-records';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { openDeploymentAssetIndex } from '../../src/asset-index.ts';
import type { DeployedFileMatch, ResolvedDeploymentAsset } from '../../src/asset-index.ts';
import type { Env } from '../../src/env.ts';
import app from '../../src/index.ts';
import type { AssetConfig } from '../../src/static.ts';
import { StaticAssetBudget } from '../../src/with-timeout.ts';
import {
  createAssetStore,
  createAssetStoreEnv,
  fakeAssetHash,
  writeLegacyDeployment,
  writeShardedDeployment,
} from '../asset-index-fixture.ts';
import {
  createMockExecutionContext as createCtx,
  waitForBackgroundTasks,
} from '../execution-context.ts';

// No edge cache: every request below reaches the deployment index.
const NO_EDGE_CACHE = {
  default: { match: async () => undefined, put: async () => {}, delete: async () => false },
};
vi.stubGlobal('caches', NO_EDGE_CACHE);

const PROJECT = 'proj-segments';
let deploymentSequence = 0;
// Parsed shards live for the isolate, so each test names its own deployments.
function deploymentId(label: string): string {
  return `${label}-${++deploymentSequence}`;
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

const SITE: Record<string, string> = {
  '/index.html': '<!doctype html><h1>home</h1>',
  '/404.html': '<!doctype html><h1>missing</h1>',
  '/about.html': '<!doctype html><h1>about</h1>',
  '/docs/index.html': '<!doctype html><h1>docs</h1>',
  '/docs/a b.html': '<!doctype html><h1>a b</h1>',
  '/blog/post/index.html': '<!doctype html><h1>post</h1>',
  '/a#b/index.html': '<!doctype html><h1>hash dir</h1>',
  '/x.html': '<!doctype html><h1>x file</h1>',
  '/x/index.html': '<!doctype html><h1>x dir</h1>',
  '/café.html': '<!doctype html><h1>café</h1>',
  '/%41.txt': 'literal percent',
  '/[slug].html': '<!doctype html><h1>slug</h1>',
  '/assets/app-1a2b.js': 'export const app = 1;',
  '/assets/style-3c4d.css': 'body{color:red}',
  '/empty.txt': '',
};

async function get(env: Env, path: string, headers?: Record<string, string>) {
  const ctx = createCtx();
  const response = await app.fetch(
    new Request(`https://app.void.app${path}`, { headers }),
    env,
    ctx,
  );
  await waitForBackgroundTasks(ctx);
  return response;
}

function staticRouting(id: string, assetConfig?: AssetConfig) {
  return {
    projectId: PROJECT,
    staticDeploymentId: id,
    version: id,
    hashedAssetsPrefix: 'assets',
    ...(assetConfig ? { assetConfig } : {}),
  };
}

describe('sharded deployment index resolution', () => {
  const requests = [
    '/',
    '/index.html',
    '/about',
    '/about/',
    '/about.html',
    '/docs',
    '/docs/',
    '/docs/index.html',
    '/docs/a%20b',
    '/docs/a%20b/',
    '/docs/a%20b.html',
    '/blog/post',
    '/blog/post/',
    '/a%23b',
    '/a%23b/',
    '/x',
    '/x/',
    '/x.html',
    '/x/index.html',
    '/caf%C3%A9',
    '/caf%c3%a9.html',
    '/%41.txt',
    '/%2541.txt',
    '/%5Bslug%5D',
    '/[slug]',
    '/assets/app-1a2b.js',
    '/assets/missing.js',
    '/missing',
    '/missing/',
    '/%E0%A4%A',
    '/empty.txt',
  ];
  const htmlModes = [
    undefined,
    'auto-trailing-slash',
    'force-trailing-slash',
    'drop-trailing-slash',
    'none',
  ] as const;
  const notFoundModes = [undefined, 'none', 'single-page-application', '404-page'] as const;

  const comparable = (resolved: ResolvedDeploymentAsset | null) =>
    resolved && {
      path: resolved.path,
      hash: resolved.asset.hash.replace(/^!/, ''),
      redirect: resolved.redirect,
      notFound: resolved.notFound,
      spa: resolved.spa,
    };

  const comparableFile = (match: DeployedFileMatch | null) =>
    match && 'asset' in match ? { ...match, asset: match.asset.hash.replace(/^!/, '') } : match;

  it.each([
    ['with index and 404 pages', SITE],
    [
      'without index and 404 pages',
      Object.fromEntries(
        Object.entries(SITE).filter(([path]) => path !== '/index.html' && path !== '/404.html'),
      ),
    ],
  ])('resolves every path like the legacy map, %s', async (_label, files) => {
    const store = createAssetStore();
    const legacyId = deploymentId('legacy');
    const shardedId = deploymentId('sharded');
    writeLegacyDeployment(store, PROJECT, legacyId, files);
    // Many shards for few files, so candidate paths land in different shards.
    writeShardedDeployment(store, PROJECT, shardedId, files, { shards: 7 });
    const { env } = createAssetStoreEnv(store, {});
    const legacy = (await openDeploymentAssetIndex(
      env,
      legacyId,
      PROJECT,
      new StaticAssetBudget(0),
    ))!;
    const sharded = (await openDeploymentAssetIndex(
      env,
      shardedId,
      PROJECT,
      new StaticAssetBudget(0),
    ))!;

    let resolvedCount = 0;
    for (const html_handling of htmlModes) {
      for (const request of requests) {
        const expected = comparableFile(await legacy.find(request, html_handling));
        expect(comparableFile(await sharded.find(request, html_handling)), request).toEqual(
          expected,
        );
      }
      for (const not_found_handling of notFoundModes) {
        const config: AssetConfig = { html_handling, not_found_handling };
        for (const request of requests) {
          const expected = comparable(await legacy.resolve(request, config));
          expect(comparable(await sharded.resolve(request, config)), request).toEqual(expected);
          if (expected) {
            resolvedCount++;
          }
        }
      }
    }
    expect(resolvedCount).toBeGreaterThan(100);
    for (const path of [...Object.keys(SITE), '/missing.txt']) {
      expect((await sharded.file(path))?.hash).toBe(
        (await legacy.file(path))?.hash.replace(/^!/, ''),
      );
    }
  });
});

describe('static deployment with a sharded index', () => {
  it('serves a file with one ranged read of its segment', async () => {
    const store = createAssetStore();
    const id = deploymentId('static');
    writeShardedDeployment(store, PROJECT, id, SITE, { shards: 3 });
    const { env, r2Reads } = createAssetStoreEnv(store, staticRouting(id));

    for (const path of ['/assets/app-1a2b.js', '/about']) {
      r2Reads.length = 0;
      const response = await get(env, path);
      const file = path === '/about' ? '/about.html' : path;
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(SITE[file]);
      expect(response.headers.get('ETag')).toBe(`"${fakeAssetHash(SITE[file])}"`);
      expect(response.headers.get('Content-Length')).toBe(String(SITE[file].length));
      expect(r2Reads).toHaveLength(1);
      const [read] = r2Reads;
      expect(read.key).toMatch(new RegExp(`^asset-segments/${PROJECT}/`));
      expect(read.range).toEqual({
        offset: store.r2.get(read.key)!.indexOf(SITE[file]),
        length: SITE[file].length,
      });
    }
    const script = await get(env, '/assets/app-1a2b.js');
    expect(script.headers.get('Content-Type')).toBe('text/javascript; charset=utf-8');
  });

  it('serves an empty file without reading R2', async () => {
    const store = createAssetStore();
    const id = deploymentId('static');
    writeShardedDeployment(store, PROJECT, id, SITE);
    const { env, r2Reads } = createAssetStoreEnv(store, staticRouting(id));

    const response = await get(env, '/empty.txt');

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('');
    expect(response.headers.get('Content-Length')).toBe('0');
    expect(r2Reads).toEqual([]);
  });

  it.each([
    [{ not_found_handling: '404-page' }, '/nowhere', 404, '/404.html'],
    [{ not_found_handling: 'single-page-application' }, '/app/route', 200, '/index.html'],
    [{ html_handling: 'force-trailing-slash' }, '/docs/', 200, '/docs/index.html'],
    [{}, '/blog/post', 200, '/blog/post/index.html'],
  ] as const)('applies %j to %s', async (assetConfig, path, status, file) => {
    const store = createAssetStore();
    const id = deploymentId('static');
    writeShardedDeployment(store, PROJECT, id, SITE, { shards: 5 });
    const { env } = createAssetStoreEnv(store, staticRouting(id, assetConfig));

    const response = await get(env, path);

    expect(response.status).toBe(status);
    expect(await response.text()).toBe(SITE[file]);
  });

  it('redirects like the legacy map', async () => {
    const store = createAssetStore();
    const id = deploymentId('static');
    writeShardedDeployment(store, PROJECT, id, SITE, { shards: 5 });
    const { env } = createAssetStoreEnv(
      store,
      staticRouting(id, { html_handling: 'drop-trailing-slash' }),
    );

    const response = await get(env, '/about/');

    expect(response.status).toBe(308);
    expect(response.headers.get('Location')).toBe('/about');
  });

  it('reads no deployment index key again in the same isolate', async () => {
    const store = createAssetStore();
    const id = deploymentId('static');
    writeShardedDeployment(store, PROJECT, id, SITE, { shards: 3 });
    const { env, kvReads } = createAssetStoreEnv(store, staticRouting(id));

    expect(await (await get(env, '/assets/app-1a2b.js')).text()).toBe(SITE['/assets/app-1a2b.js']);
    expect(kvReads.map((read) => read.key)).toEqual([
      `manifest:${id}`,
      assetIndexShardKey(id, assetIndexShardOf('/assets/app-1a2b.js', 3)),
    ]);
    expect(kvReads[1].cacheTtl).toBe(86_400);

    kvReads.length = 0;
    expect(await (await get(env, '/assets/app-1a2b.js')).text()).toBe(SITE['/assets/app-1a2b.js']);
    expect(kvReads).toEqual([]);
  });

  it('still serves a legacy deployment, reading its map once per isolate', async () => {
    const store = createAssetStore();
    const id = deploymentId('legacy');
    writeLegacyDeployment(store, PROJECT, id, SITE);
    const { env, kvReads, r2Reads } = createAssetStoreEnv(store, staticRouting(id));

    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await get(env, '/about');
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(SITE['/about.html']);
    }
    expect(kvReads.map((read) => read.key)).toEqual([`manifest:${id}`]);
    expect(r2Reads.map((read) => [read.key, read.range])).toEqual([
      [`assets/${PROJECT}/${fakeAssetHash(SITE['/about.html'])}`, undefined],
      [`assets/${PROJECT}/${fakeAssetHash(SITE['/about.html'])}`, undefined],
    ]);
  });
});

describe('Workers for Platforms asset fallback with a sharded index', () => {
  it('serves the file behind the Cloudflare asset stub', async () => {
    const store = createAssetStore();
    const id = deploymentId('worker');
    writeShardedDeployment(store, PROJECT, id, SITE, { shards: 5 });
    const stub = 'Assets have not yet been deployed to this script.\n';
    const { env, r2Reads } = createAssetStoreEnv(
      store,
      { projectId: PROJECT, workerName: 'user-app', assetManifestId: id, version: id },
      () =>
        new Response(stub, {
          headers: { 'Content-Type': 'text/plain', 'Content-Length': String(stub.length) },
        }),
    );

    const response = await get(env, '/docs/');

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(SITE['/docs/index.html']);
    expect(r2Reads).toHaveLength(1);
    expect(r2Reads[0].range?.length).toBe(SITE['/docs/index.html'].length);
  });
});

describe('hashed assets of another recent deployment', () => {
  const OLD_ASSET = '/assets/main-old111.js';
  const NEW_ASSET = '/assets/main-new222.js';

  function deployment(asset: string): Record<string, string> {
    return {
      '/index.html': '<!doctype html><div id="app"></div>',
      [asset]: `// ${asset}`,
      '/.vite/manifest.json': JSON.stringify({
        main: { file: asset.slice(1), immutableFiles: [asset.slice(1)] },
      }),
    };
  }

  it.each([
    ['a sharded routed and a legacy previous', 'sharded', 'legacy'],
    ['a legacy routed and a sharded previous', 'legacy', 'sharded'],
  ] as const)('serves across %s deployment', async (_label, routedKind, previousKind) => {
    const store = createAssetStore();
    const write = (kind: 'legacy' | 'sharded', id: string, files: Record<string, string>) =>
      kind === 'legacy'
        ? writeLegacyDeployment(store, PROJECT, id, files)
        : writeShardedDeployment(store, PROJECT, id, files, { shards: 2 });
    const routedId = deploymentId(routedKind);
    const previousId = deploymentId(previousKind);
    write(routedKind, routedId, deployment(NEW_ASSET));
    write(previousKind, previousId, deployment(OLD_ASSET));
    store.r2.set(
      `recent-deployments/${PROJECT}.json`,
      JSON.stringify({ deployments: [routedId, previousId] }),
    );
    const { env } = createAssetStoreEnv(store, {
      ...staticRouting(routedId, { not_found_handling: 'single-page-application' }),
      type: 'spa',
    });

    const response = await get(env, OLD_ASSET);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(`// ${OLD_ASSET}`);
    expect(response.headers.get('Cache-Control')).toContain('immutable');
  });

  /** Each way a static deployment answers a path it does not list. */
  const FALLBACKS = [
    [
      'a fallback rule',
      '/index.html',
      200,
      { fallbackRules: [{ source: '/*', destination: '/index.html', status: 200 }] },
    ],
    [
      'single-page-application',
      '/index.html',
      200,
      { assetConfig: { not_found_handling: 'single-page-application' } },
    ],
    ['404-page', '/404.html', 404, { assetConfig: { not_found_handling: '404-page' } }],
  ] as const;

  /** The HTML files `html_handling` would serve `path` from. */
  const htmlSourcesOf = (path: string) => [`${path}.html`, `${path}/index.html`];
  /** The paths a lookup of `path` probes before any fallback. */
  const probesOf = (path: string) => [path, ...htmlSourcesOf(path)];

  /**
   * A routed deployment with NEW_ASSET, and a previous one with OLD_ASSET. The
   * routed one's shard count keeps `fallbackPage` apart from every path a
   * lookup of either asset probes, so only a fallback reads that page's shard,
   * and OLD_ASSET apart from its HTML sources.
   */
  function twoDeployments(
    fallbackPage: string,
    routing: Record<string, unknown>,
    worker?: () => Response,
  ) {
    const store = createAssetStore();
    const files: Record<string, string> = {
      ...deployment(NEW_ASSET),
      '/404.html': '<!doctype html><h1>missing</h1>',
    };
    const probes = [...probesOf(OLD_ASSET), ...probesOf(NEW_ASSET), ...probesOf('/assets/gone.js')];
    let shards = 2;
    const shareShard = (one: string, other: string) =>
      assetIndexShardOf(one, shards) === assetIndexShardOf(other, shards);
    while (
      probes.some((path) => shareShard(path, fallbackPage)) ||
      htmlSourcesOf(OLD_ASSET).some((path) => shareShard(path, OLD_ASSET))
    ) {
      shards++;
    }
    const routedId = deploymentId('fallback-routed');
    const previousId = deploymentId('fallback-previous');
    writeShardedDeployment(store, PROJECT, routedId, files, { shards });
    writeShardedDeployment(store, PROJECT, previousId, deployment(OLD_ASSET), { shards: 2 });
    store.r2.set(
      `recent-deployments/${PROJECT}.json`,
      JSON.stringify({ deployments: [routedId, previousId] }),
    );
    const { env, kvReads, r2Reads } = createAssetStoreEnv(
      store,
      worker
        ? {
            projectId: PROJECT,
            workerName: 'user-app',
            assetManifestId: routedId,
            version: routedId,
            hashedAssetsPrefix: 'assets',
            ...routing,
          }
        : { ...staticRouting(routedId), ...routing },
      worker,
    );
    const shardKey = (path: string) =>
      assetIndexShardKey(routedId, assetIndexShardOf(path, shards));
    return { env, files, kvReads, r2Reads, routedId, shardKey };
  }

  /** What Cloudflare serves for an asset it deduplicated but does not hold. */
  function assetStub(): Response {
    const stub = 'Assets have not yet been deployed to this script.\n';
    return new Response(stub, {
      headers: { 'Content-Type': 'text/plain', 'Content-Length': String(stub.length) },
    });
  }

  /** `env`, with reads of the KV key `unavailableKey` answered by `unavailable`. */
  function withUnavailableKey(env: Env, unavailableKey: string, unavailable: () => Promise<never>) {
    return {
      ...env,
      ROUTING: {
        get: (key: string, options?: KVNamespaceGetOptions<'text'>) =>
          key === unavailableKey ? unavailable() : env.ROUTING.get(key, options),
      },
    } as Env;
  }

  describe.each([
    ['fails', () => Promise.reject(new Error('KV unavailable'))],
    ['never answers', () => new Promise<never>(() => {})],
  ] as const)('when an index read %s', (_failure, unavailable) => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    // A cookie skips the shared cache, whose hashed path never applies
    // fallbacks; a plain request goes through it.
    const requests = [{ Cookie: 'session=1' }, undefined];

    it.each(FALLBACKS)(
      'serves a hashed asset of another deployment without the fallback page, with %s',
      async (_fallback, page, _status, routing) => {
        const { env, shardKey } = twoDeployments(page, routing);
        const degraded = withUnavailableKey(env, shardKey(page), unavailable);

        for (const headers of requests) {
          const pending = get(degraded, OLD_ASSET, headers);
          await vi.advanceTimersByTimeAsync(100);
          const response = await pending;

          expect(response.status).toBe(200);
          expect(await response.text()).toBe(`// ${OLD_ASSET}`);
        }
      },
    );

    it.each(FALLBACKS)(
      'reports the failure when no deployment has the asset, with %s',
      async (_fallback, page, _status, routing) => {
        const { env, shardKey } = twoDeployments(page, routing);
        const degraded = withUnavailableKey(env, shardKey(page), unavailable);

        const pending = get(degraded, '/assets/gone.js', { Cookie: 'session=1' });
        await vi.advanceTimersByTimeAsync(11_000);

        expect((await pending).status).toBe(503);
      },
    );

    it.each([
      ['a static deployment', '.html', undefined],
      ['a static deployment', '/index.html', undefined],
      ['the Cloudflare asset stub', '.html', assetStub],
      ['the Cloudflare asset stub', '/index.html', assetStub],
    ] as const)(
      'serves a hashed asset of another deployment behind %s without its %s source',
      async (_label, source, worker) => {
        const { env, shardKey } = twoDeployments('/index.html', FALLBACKS[1][3], worker);
        const degraded = withUnavailableKey(env, shardKey(`${OLD_ASSET}${source}`), unavailable);

        for (const headers of requests) {
          const pending = get(degraded, OLD_ASSET, headers);
          await vi.advanceTimersByTimeAsync(100);
          const response = await pending;

          expect(response.status).toBe(200);
          expect(await response.text()).toBe(`// ${OLD_ASSET}`);
        }
      },
    );

    it('reports a failed read of the requested path itself', async () => {
      const { env, shardKey } = twoDeployments('/index.html', FALLBACKS[1][3]);
      const degraded = withUnavailableKey(env, shardKey(OLD_ASSET), unavailable);

      const pending = get(degraded, OLD_ASSET, { Cookie: 'session=1' });
      await vi.advanceTimersByTimeAsync(11_000);

      expect((await pending).status).toBe(503);
    });

    it.each(FALLBACKS.slice(1))(
      'serves it behind the Cloudflare asset stub, with %s',
      async (_fallback, page, _status, routing) => {
        const { env, shardKey } = twoDeployments(page, routing, assetStub);
        const degraded = withUnavailableKey(env, shardKey(page), unavailable);

        for (const headers of requests) {
          const pending = get(degraded, OLD_ASSET, headers);
          await vi.advanceTimersByTimeAsync(100);
          const response = await pending;

          expect(response.status).toBe(200);
          expect(await response.text()).toBe(`// ${OLD_ASSET}`);
          expect(response.headers.get('Cache-Control')).toContain('immutable');
        }
      },
    );
  });

  it.each(FALLBACKS)(
    'answers a path no deployment has with the fallback page, with %s',
    async (_fallback, page, status, routing) => {
      const { env, files } = twoDeployments(page, routing);

      for (const path of ['/assets/gone.js', '/gone']) {
        const response = await get(env, path, { Cookie: 'session=1' });

        expect(response.status).toBe(status);
        expect(await response.text()).toBe(files[page]);
      }
    },
  );

  it.each(FALLBACKS.slice(1))(
    'looks in other deployments once behind the Cloudflare asset stub, with %s',
    async (_fallback, page, status, routing) => {
      const { env, files, r2Reads } = twoDeployments(page, routing, assetStub);

      for (const headers of [{ Cookie: 'session=1' }, undefined]) {
        r2Reads.length = 0;
        const response = await get(env, '/assets/gone.js', headers);

        expect(response.status).toBe(status);
        expect(await response.text()).toBe(files[page]);
        expect(
          r2Reads.filter((read) => read.key === `recent-deployments/${PROJECT}.json`),
        ).toHaveLength(1);
      }
    },
  );

  it.each(FALLBACKS)(
    'reads one shard and no history for an asset the deployment has, with %s',
    async (_fallback, page, _status, routing) => {
      const { env, kvReads, r2Reads, routedId, shardKey } = twoDeployments(page, routing);

      const response = await get(env, NEW_ASSET, { Cookie: 'session=1' });

      expect(await response.text()).toBe(`// ${NEW_ASSET}`);
      expect(kvReads.map((read) => read.key)).toEqual([
        `manifest:${routedId}`,
        shardKey(NEW_ASSET),
      ]);
      expect(r2Reads).toHaveLength(1);
    },
  );

  it('serves a clean URL under the hashed prefix that no deployment has a file for', async () => {
    const store = createAssetStore();
    const id = deploymentId('clean-url');
    const page = '<!doctype html><h1>guide</h1>';
    writeShardedDeployment(
      store,
      PROJECT,
      id,
      { ...deployment(NEW_ASSET), '/assets/guide.html': page, '/assets/docs/index.html': page },
      { shards: 5 },
    );
    const { env } = createAssetStoreEnv(
      store,
      staticRouting(id, { html_handling: 'force-trailing-slash' }),
    );
    const autoRouting = createAssetStoreEnv(store, staticRouting(id));

    const redirect = await get(env, '/assets/docs', { Cookie: 'session=1' });
    expect(redirect.status).toBe(308);
    expect(redirect.headers.get('Location')).toBe('/assets/docs/');
    const response = await get(autoRouting.env, '/assets/guide', { Cookie: 'session=1' });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(page);
  });

  describe('a Cloudflare asset stub in the edge cache', () => {
    const entries = new Map<string, Response>();

    beforeEach(() => {
      entries.clear();
      vi.stubGlobal('caches', {
        default: {
          match: async (key: Request) => entries.get(key.url)?.clone(),
          put: async (key: Request, response: Response) => {
            // Like workerd's cache, which knows the length of what it stored.
            const body = await response.arrayBuffer();
            const headers = new Headers(response.headers);
            headers.set('Content-Length', String(body.byteLength));
            entries.set(key.url, new Response(body, { status: response.status, headers }));
          },
          delete: async (key: Request) => entries.delete(key.url),
        },
      });
    });
    afterEach(() => {
      vi.stubGlobal('caches', NO_EDGE_CACHE);
    });

    /** A stub that cannot be told apart by its length until it has been cached. */
    function assetStubWithoutLength(): Response {
      const response = assetStub();
      response.headers.delete('Content-Length');
      return response;
    }

    it.each(FALLBACKS.slice(1))(
      'is replaced by the asset another deployment has, with %s',
      async (_fallback, page, _status, routing) => {
        const { env } = twoDeployments(page, routing, assetStubWithoutLength);
        await get(env, OLD_ASSET);
        expect(entries.size).toBe(1);

        const response = await get(env, OLD_ASSET);

        expect(response.status).toBe(200);
        expect(await response.text()).toBe(`// ${OLD_ASSET}`);
        const [stored] = entries.values();
        expect(await stored.text()).toBe(`// ${OLD_ASSET}`);
      },
    );

    it('is not replaced by the HTML shell when no deployment has the asset', async () => {
      const [, page, , routing] = FALLBACKS[1];
      const { env, files } = twoDeployments(page, routing, assetStubWithoutLength);
      await get(env, '/assets/gone.js');
      expect(entries.size).toBe(1);

      const response = await get(env, '/assets/gone.js');

      expect(await response.text()).toBe(files[page]);
      expect(response.headers.get('Cache-Control') ?? '').not.toContain('immutable');
      expect(entries.size).toBe(0);
    });
  });

  describe('a fallback page in another shard, on the default budget', () => {
    const shards = 4;
    const files: Record<string, string> = {
      ...deployment(NEW_ASSET),
      '/404.html': '<!doctype html><h1>missing</h1>',
    };
    /** A hashed file this deployment lacks, probed in no shard `page` is in. */
    function missingApartFrom(page: string): string {
      let gone = 0;
      while (
        probesOf(`/assets/gone-${gone}.js`).some(
          (path) => assetIndexShardOf(path, shards) === assetIndexShardOf(page, shards),
        )
      ) {
        gone++;
      }
      return `/assets/gone-${gone}.js`;
    }

    /**
     * Dispatch over a deployment whose reads take `delays(key)` ms each, on fake
     * timers. With `stalledHistory`, the recent-deployments list never arrives,
     * so the history lookup gives up at its own deadline.
     */
    function slowEnv(
      id: string,
      routing: Record<string, unknown>,
      delays: (key: string) => number,
      stalledHistory = false,
    ) {
      const store = createAssetStore();
      writeShardedDeployment(store, PROJECT, id, files, { shards });
      const { env } = createAssetStoreEnv(store, {
        ...staticRouting(id),
        ...routing,
      });
      const after = <T>(key: string, read: () => Promise<T>) =>
        new Promise<T>((resolve, reject) => {
          setTimeout(() => read().then(resolve, reject), delays(key));
        });
      const r2 = env.STATIC_ASSETS_R2.get.bind(env.STATIC_ASSETS_R2);
      return {
        ...env,
        ROUTING: {
          get: (key: string, options?: KVNamespaceGetOptions<'text'>) =>
            after(key, () => env.ROUTING.get(key, options)),
        },
        STATIC_ASSETS_R2: {
          get: (key: string, options?: R2GetOptions) =>
            stalledHistory && key === `recent-deployments/${PROJECT}.json`
              ? new Promise<never>(() => {})
              : after(key, () => r2(key, options)),
        },
      } as Env;
    }

    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it.each(FALLBACKS)(
      'serves it when the history lookup stalls after a slow index read, with %s',
      async (_fallback, page, status, routing) => {
        const id = deploymentId('fallback-slow-index');
        const env = slowEnv(id, routing, (key) => (key === `manifest:${id}` ? 9200 : 0), true);

        const pending = get(env, missingApartFrom(page), { Cookie: 'session=1' });
        await vi.advanceTimersByTimeAsync(11_000);
        const response = await pending;

        expect(response.status).toBe(status);
        expect(await response.text()).toBe(files[page]);
      },
    );

    it.each(FALLBACKS.slice(0, 2))(
      'charges its shard read to the time left for the file, with %s',
      async (_fallback, page, _status, routing) => {
        const id = deploymentId('fallback-slow-shard');
        const fallbackShard = assetIndexShardKey(id, assetIndexShardOf(page, shards));
        const env = slowEnv(id, routing, (key) =>
          key === fallbackShard || key.startsWith('asset-segments/') ? 8000 : 0,
        );

        let settled = false;
        const pending = get(env, missingApartFrom(page), { Cookie: 'session=1' }).finally(() => {
          settled = true;
        });
        await vi.advanceTimersByTimeAsync(10_100);

        expect(settled).toBe(true);
        expect((await pending).status).toBe(503);
      },
    );
  });
});

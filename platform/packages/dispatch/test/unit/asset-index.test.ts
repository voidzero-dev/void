import { assetIndexShardKey, assetIndexShardOf } from '@voidcloud/api/asset-index-records';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { openDeploymentAssetIndex } from '../../src/asset-index.ts';
import type { ResolvedDeploymentAsset } from '../../src/asset-index.ts';
import type { Env } from '../../src/env.ts';
import app from '../../src/index.ts';
import type { AssetConfig } from '../../src/static.ts';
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
vi.stubGlobal('caches', {
  default: { match: async () => undefined, put: async () => {}, delete: async () => false },
});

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
    const legacy = (await openDeploymentAssetIndex(env, legacyId, PROJECT, 0))!;
    const sharded = (await openDeploymentAssetIndex(env, shardedId, PROJECT, 0))!;

    let resolvedCount = 0;
    for (const html_handling of htmlModes) {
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

  describe('a hashed asset of another deployment, when the fallback page is unavailable', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it.each([
      ['fails', () => Promise.reject(new Error('KV unavailable'))],
      ['never answers', () => new Promise<never>(() => {})],
    ] as const)('is served when the fallback page read %s', async (_kind, unavailable) => {
      vi.useFakeTimers();
      const store = createAssetStore();
      // A shard count that keeps the fallback page apart from every path the
      // requested lookup probes, so only the fallback needs the unavailable shard.
      const probes = [OLD_ASSET, `${OLD_ASSET}.html`, `${OLD_ASSET}/index.html`];
      let shards = 2;
      while (
        probes.some(
          (path) => assetIndexShardOf(path, shards) === assetIndexShardOf('/index.html', shards),
        )
      ) {
        shards++;
      }
      const routedId = deploymentId('fallback-unavailable');
      const previousId = deploymentId('fallback-previous');
      writeShardedDeployment(store, PROJECT, routedId, deployment(NEW_ASSET), { shards });
      writeShardedDeployment(store, PROJECT, previousId, deployment(OLD_ASSET), { shards: 2 });
      store.r2.set(
        `recent-deployments/${PROJECT}.json`,
        JSON.stringify({ deployments: [routedId, previousId] }),
      );
      const { env } = createAssetStoreEnv(store, {
        ...staticRouting(routedId),
        fallbackRules: [{ source: '/*', destination: '/index.html', status: 200 }],
      });
      const fallbackShard = assetIndexShardKey(routedId, assetIndexShardOf('/index.html', shards));
      const degraded = {
        ...env,
        ROUTING: {
          get: (key: string, options?: KVNamespaceGetOptions<'text'>) =>
            key === fallbackShard ? unavailable() : env.ROUTING.get(key, options),
        },
      } as Env;

      // A cookie skips the shared cache, whose hashed path never applies
      // fallbacks; a plain request goes through it.
      for (const headers of [{ Cookie: 'session=1' }, undefined]) {
        const pending = get(degraded, OLD_ASSET, headers);
        await vi.advanceTimersByTimeAsync(11_000);
        const response = await pending;

        expect(response.status).toBe(200);
        expect(await response.text()).toBe(`// ${OLD_ASSET}`);
      }
    });
  });

  describe('a fallback page in another shard, on the default budget', () => {
    const shards = 4;
    const files = deployment(NEW_ASSET);
    // A hashed file this deployment lacks, whose shard is not the fallback page's.
    let gone = 0;
    while (
      assetIndexShardOf(`/assets/gone-${gone}.js`, shards) ===
      assetIndexShardOf('/index.html', shards)
    ) {
      gone++;
    }
    const missing = `/assets/gone-${gone}.js`;

    /**
     * Dispatch over a deployment whose reads take `delays(key)` ms each, on fake
     * timers. With `stalledHistory`, the recent-deployments list never arrives,
     * so the history lookup gives up at its own deadline.
     */
    function slowEnv(id: string, delays: (key: string) => number, stalledHistory = false) {
      const store = createAssetStore();
      writeShardedDeployment(store, PROJECT, id, files, { shards });
      const { env } = createAssetStoreEnv(store, {
        ...staticRouting(id),
        fallbackRules: [{ source: '/*', destination: '/index.html', status: 200 }],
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

    it('serves it when the history lookup stalls after a slow index read', async () => {
      const id = deploymentId('fallback-slow-index');
      const env = slowEnv(id, (key) => (key === `manifest:${id}` ? 9200 : 0), true);

      const pending = get(env, missing, { Cookie: 'session=1' });
      await vi.advanceTimersByTimeAsync(11_000);
      const response = await pending;

      expect(response.status).toBe(200);
      expect(await response.text()).toBe(files['/index.html']);
    });

    it('charges its shard read to the time left for the file', async () => {
      const id = deploymentId('fallback-slow-shard');
      const fallbackShard = assetIndexShardKey(id, assetIndexShardOf('/index.html', shards));
      const env = slowEnv(id, (key) =>
        key === fallbackShard || key.startsWith('asset-segments/') ? 8000 : 0,
      );

      let settled = false;
      const pending = get(env, missing, { Cookie: 'session=1' }).finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(10_100);

      expect(settled).toBe(true);
      expect((await pending).status).toBe(503);
    });
  });
});

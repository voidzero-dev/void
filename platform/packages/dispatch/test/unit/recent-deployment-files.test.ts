import { recentAssetDeploymentsKey } from '@voidcloud/api/routing-records';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { Env } from '../../src/env.ts';
import app from '../../src/index.ts';
import { DispatchTimeoutError } from '../../src/with-timeout.ts';
import {
  createMockExecutionContext as createCtx,
  waitForBackgroundTasks,
} from '../execution-context.ts';

const edgeCacheStore = new Map<string, Response>();

vi.stubGlobal('caches', {
  default: {
    match: async (req: Request) => edgeCacheStore.get(req.url)?.clone(),
    put: async (req: Request, res: Response) => {
      edgeCacheStore.set(req.url, res.clone());
    },
    delete: async (req: Request) => edgeCacheStore.delete(req.url),
  },
});

beforeEach(() => {
  edgeCacheStore.clear();
});

const PROJECT = 'proj-1';
const IMMUTABLE = 'public, max-age=31536000, immutable';
const OLD_ASSET = '/assets/main-old111.js';
const NEW_ASSET = '/assets/main-new222.js';
const SHELL = '<!doctype html><div id="app"></div>';

/**
 * Two deployments of one project. `old` has `OLD_ASSET` and `new` has
 * `NEW_ASSET`; the mirrored bytes of both are still in R2.
 */
function createEnv(options: {
  routing: Record<string, unknown>;
  /** The worker for the routed deployment; it has none of the other's files. */
  workerResponse?: () => Response;
  recentDeployments?: Array<string> | null;
  /** The deployment whose cutover is in progress. */
  pending?: { pending: string; pendingUntil: number };
  publishBuildManifest?: boolean;
  /** How long each KV and R2 read takes. */
  storageDelayMs?: number;
}) {
  const manifests: Record<string, Record<string, string>> = {
    old: { [OLD_ASSET]: '!hash-old', '/index.html': '!hash-shell' },
    new: { [NEW_ASSET]: '!hash-new', '/index.html': '!hash-shell' },
  };
  const objects: Record<string, string> = {
    [`assets/${PROJECT}/hash-old`]: 'old asset',
    [`assets/${PROJECT}/hash-new`]: 'new asset',
    [`assets/${PROJECT}/hash-shell`]: SHELL,
  };
  manifests.old['/assets/config.json'] = '!hash-config';
  objects[`assets/${PROJECT}/hash-config`] = '{"release":1}';
  if (options.publishBuildManifest !== false) {
    for (const [id, file] of [
      ['old', OLD_ASSET],
      ['new', NEW_ASSET],
    ] as const) {
      manifests[id]['/.vite/manifest.json'] = '!build-' + id;
      objects[`assets/${PROJECT}/build-${id}`] = JSON.stringify({
        main: { file: file.slice(1), immutableFiles: [file.slice(1)] },
      });
    }
  }
  if (options.recentDeployments !== null) {
    objects[recentAssetDeploymentsKey(PROJECT)] = JSON.stringify({
      deployments: options.recentDeployments ?? ['new', 'old'],
      ...options.pending,
    });
  }
  const manifestReads: Array<{ key: string; cacheTtl?: number }> = [];
  const workerFetch = vi.fn(
    async (_request: Request) =>
      options.workerResponse?.() ?? new Response('Not Found', { status: 404 }),
  );
  const storageRead = async () => {
    if (options.storageDelayMs) {
      await new Promise((resolve) => {
        setTimeout(resolve, options.storageDelayMs);
      });
    }
  };
  const r2Get = vi.fn(async (key: string) => {
    await storageRead();
    const body = objects[key];
    if (body === undefined) {
      return null;
    }
    return {
      body: new Response(body).body,
      size: body.length,
      httpEtag: '"etag"',
      httpMetadata: {},
      text: async () => body,
    };
  });
  const env = {
    ROUTING: {
      get: async (key: string, opts?: { cacheTtl?: number }) => {
        if (key.startsWith('manifest:')) {
          await storageRead();
          manifestReads.push({ key, cacheTtl: opts?.cacheTtl });
          const manifest = manifests[key.slice('manifest:'.length)];
          return manifest ? JSON.stringify(manifest) : null;
        }
        return JSON.stringify({
          projectId: PROJECT,
          filesFirst: true,
          hashedAssetsPrefix: 'assets',
          ...options.routing,
        });
      },
    },
    DISPATCH: { get: () => ({ fetch: workerFetch }) },
    STATIC_ASSETS_R2: { get: r2Get },
    STATIC_ASSETS: { getWithMetadata: async () => ({ value: null, metadata: null }) },
    ANALYTICS: { writeDataPoint: () => {} },
    LOGS: { writeDataPoint: () => {} },
  } as unknown as Env;
  return { env, workerFetch, r2Get, manifestReads, objects };
}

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

const staticRouting = (id: string) => ({ staticDeploymentId: id, type: 'spa', version: id });
const workerRouting = (id: string) => ({
  workerName: `user-app-${id}`,
  assetManifestId: id,
  version: id,
});

describe('files of another recent deployment, for one with `filesFirst`', () => {
  it('serves the previous deployment asset to a page loaded before a static cutover', async () => {
    const { env } = createEnv({ routing: staticRouting('new') });

    const response = await get(env, OLD_ASSET);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('old asset');
    expect(response.headers.get('Cache-Control')).toBe(IMMUTABLE);
  });

  it('serves the new deployment asset while a static routing record is stale', async () => {
    const { env } = createEnv({ routing: staticRouting('old') });

    const response = await get(env, NEW_ASSET);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('new asset');
  });

  it('serves the previous deployment asset without asking the routed worker', async () => {
    const { env, workerFetch } = createEnv({ routing: workerRouting('new') });

    const response = await get(env, OLD_ASSET);

    expect(workerFetch).not.toHaveBeenCalled();
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('old asset');
    expect(response.headers.get('Content-Type')).toContain('javascript');
  });

  it('serves the new deployment asset while a worker routing record is stale', async () => {
    const { env } = createEnv({ routing: workerRouting('old') });

    const response = await get(env, NEW_ASSET);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('new asset');
  });

  it('replaces the not-found HTML shell a worker deployment answers with', async () => {
    const { env } = createEnv({
      routing: workerRouting('new'),
      workerResponse: () => new Response(SHELL, { headers: { 'Content-Type': 'text/html' } }),
    });

    const response = await get(env, OLD_ASSET);

    expect(await response.text()).toBe('old asset');
  });

  // The list, the index, the build manifest and the file are read one after the other.
  it.each([
    { app: 'static', routing: staticRouting('new'), storageDelayMs: 300 },
    { app: 'static', routing: staticRouting('new'), storageDelayMs: 900 },
    { app: 'worker', routing: workerRouting('new'), storageDelayMs: 300 },
    { app: 'worker', routing: workerRouting('new'), storageDelayMs: 900 },
  ])(
    'finds the replaced $app deployment asset when each read takes $storageDelayMs ms',
    async ({ routing, storageDelayMs }) => {
      vi.useFakeTimers();
      try {
        const { env } = createEnv({ routing, storageDelayMs });
        const pending = get(env, OLD_ASSET);
        await vi.advanceTimersByTimeAsync(10_000);
        const response = await pending;
        expect(response.status).toBe(200);
        expect(await response.text()).toBe('old asset');
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    { unread: ['gone'], waitsMs: 1000, answer: [200, 'old asset'] },
    // Two in a row say that storage hangs, so the search doesn't wait for each version.
    { unread: ['gone', 'lost', 'last'], waitsMs: 2000, answer: [404, 'Not Found'] },
    // These aren't in a row: storage answers in between, with an error.
    { unread: ['gone', 'fails', 'lost'], waitsMs: 2000, answer: [200, 'old asset'] },
  ])(
    'answers after $waitsMs ms when the lists of $unread can not be read',
    async ({ unread, waitsMs, answer }) => {
      vi.useFakeTimers();
      try {
        const { env } = createEnv({
          routing: workerRouting('new'),
          recentDeployments: ['new', ...unread, 'old'],
        });
        const read = env.ROUTING.get.bind(env.ROUTING) as (key: string) => Promise<string | null>;
        env.ROUTING.get = (async (key: string) => {
          if (key === 'manifest:fails') {
            throw new Error('KV unavailable');
          }
          return unread.some((id) => key === `manifest:${id}`) ? new Promise(() => {}) : read(key);
        }) as unknown as typeof read & typeof env.ROUTING.get;
        const pending = get(env, OLD_ASSET);
        await vi.advanceTimersByTimeAsync(waitsMs);
        const response = await pending;
        expect([response.status, await response.text()]).toEqual(answer);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each<Record<string, string>>([{}, { Cookie: 'session=1' }])(
    'serves a deployment whose cutover is in progress, until it fails, with %j',
    async (headers) => {
      const { env, objects } = createEnv({
        routing: workerRouting('old'),
        recentDeployments: ['old'],
        pending: { pending: 'new', pendingUntil: Date.now() + 60_000 },
      });
      const response = await get(env, NEW_ASSET, headers);
      expect(await response.text()).toBe('new asset');
      expect(response.headers.get('Cache-Control')).toBe('private, max-age=60');
      // Its bytes can be cached, since they are kept by their hash. Which deployment has them can't.
      expect([...edgeCacheStore.keys()].filter((key) => key.includes('/recent/'))).toEqual([]);

      objects[recentAssetDeploymentsKey(PROJECT)] = JSON.stringify({ deployments: ['old'] });
      expect((await get(env, NEW_ASSET, headers)).status).toBe(404);
    },
  );

  const documentedRule = [
    { pattern: '/assets/*', headers: [['Cache-Control', 'public, max-age=31536000, immutable']] },
    // Caches in front of the platform read these before `Cache-Control`.
    {
      pattern: '/assets/*',
      headers: [
        ['CDN-Cache-Control', 'public, max-age=31536000'],
        ['Cloudflare-CDN-Cache-Control', 'public, max-age=31536000'],
        ['Surrogate-Control', 'max-age=31536000'],
      ],
    },
  ];
  const cachePolicies = ({ headers }: Response) =>
    [
      'Cache-Control',
      'CDN-Cache-Control',
      'Cloudflare-CDN-Cache-Control',
      'Surrogate-Control',
    ].flatMap((name) => headers.get(name) ?? []);
  const visitors: Array<Record<string, string>> = [
    {},
    { Cookie: 'session=1' },
    { Authorization: 'Bearer token' },
    { Range: 'bytes=0-3' },
  ];

  it.each(visitors)(
    'never lets a header rule make a pending file immutable, for %j',
    async (headers) => {
      for (const routing of [workerRouting('old'), staticRouting('old')]) {
        const { env } = createEnv({
          routing: { ...routing, headerRules: documentedRule },
          recentDeployments: ['old'],
          pending: { pending: 'new', pendingUntil: Date.now() + 60_000 },
        });
        const response = await get(env, NEW_ASSET, headers);
        expect(await response.text()).toBe('new asset');
        expect(cachePolicies(response)).toEqual(['private, max-age=60']);
      }
    },
  );

  it.each(visitors)(
    'never lets a browser keep a miss that a Worker app sends after its files, for %j',
    async (headers) => {
      // The app's own answer, Cloudflare's 404 page, and an app that chose a policy for its 404.
      for (const [policy, sent] of [
        [null, 'no-store'],
        ['public, max-age=0, must-revalidate', 'no-store'],
        ['public, max-age=30', 'public, max-age=30'],
      ]) {
        const { env } = createEnv({
          routing: {
            ...workerRouting('new'),
            type: 'framework',
            headerRules: policy === sent ? [] : documentedRule,
          },
          workerResponse: () =>
            new Response('missing', {
              status: 404,
              headers: policy === null ? {} : { 'Cache-Control': policy },
            }),
        });
        const response = await get(env, '/assets/gone-abc123.js', headers);
        expect(response.status).toBe(404);
        expect(cachePolicies(response)).toEqual([sent]);
      }
    },
  );

  it.each(
    [
      ['CDN-Cache-Control', 'public, max-age=30'],
      ['Cloudflare-CDN-Cache-Control', 'public, max-age=30'],
      ['Surrogate-Control', 'max-age=30'],
      ['Expires', 'Thu, 01 Jan 2099 00:00:00 GMT'],
    ].flatMap(([name, value]) => visitors.map((headers) => ({ name, value, headers }))),
  )('keeps $name of a 404 only when a Worker app chose it, for $headers', async (row) => {
    const { name, value, headers } = row;
    const ask = async (chosen: Record<string, string>, ruled: Record<string, string>) => {
      const { env } = createEnv({
        routing: {
          ...workerRouting('new'),
          type: 'framework',
          headerRules: [{ pattern: '/assets/*', headers: Object.entries(ruled) }],
        },
        workerResponse: () => new Response('missing', { status: 404, headers: chosen }),
      });
      const response = await get(env, '/assets/gone-abc123.js', headers);
      expect(response.status).toBe(404);
      return [response.headers.get(name), response.headers.get('Cache-Control')];
    };
    expect(await ask({ [name]: value }, { 'X-Rule': '1' })).toEqual([value, null]);
    expect(await ask({}, { [name]: value })).toEqual([null, 'no-store']);
  });

  it('keeps the policy of a 404 that a fallback rule reached', async () => {
    const { env, workerFetch } = createEnv({
      routing: {
        ...workerRouting('new'),
        type: 'framework',
        fallbackRules: [{ source: '/*', destination: '/api/lookup', status: 200 }],
      },
    });
    workerFetch.mockImplementation(async (request: Request) =>
      new URL(request.url).pathname === '/api/lookup'
        ? new Response('none', { status: 404, headers: { 'Cache-Control': 'public, max-age=30' } })
        : new Response('missing', { status: 404 }),
    );
    const response = await get(env, '/assets/gone-abc123.js', { Cookie: 'session=1' });
    expect(await response.text()).toBe('none');
    expect(response.headers.get('Cache-Control')).toBe('public, max-age=30');
  });

  const script = { 'Sec-Fetch-Dest': 'script' };
  const failReads = (env: Env, fails: (key: string) => boolean, error: () => Promise<never>) => {
    const read = env.ROUTING.get.bind(env.ROUTING) as (key: string) => Promise<string | null>;
    env.ROUTING.get = (async (key: string) => (fails(key) ? error() : read(key))) as never;
  };
  const throws = async (): Promise<never> => {
    throw new Error('KV is down');
  };

  it.each([
    { answer: '404', response: () => new Response('missing', { status: 404 }) },
    {
      answer: 'the shell',
      response: () => new Response(SHELL, { headers: { 'Content-Type': 'text/html' } }),
    },
  ])(
    'finds a replaced script when the list of the current deployment fails and the app sends $answer',
    async ({ response }) => {
      for (const error of [throws, async () => new Promise<never>(() => {})]) {
        vi.useFakeTimers();
        try {
          const { env } = createEnv({
            routing: { ...workerRouting(`new`), type: 'void' },
            workerResponse: response,
          });
          failReads(env, (key) => key === 'manifest:new', error);
          const pending = get(env, OLD_ASSET, script);
          await vi.advanceTimersByTimeAsync(10_000);
          expect(await (await pending).text()).toBe('old asset');
        } finally {
          vi.useRealTimers();
        }
      }
    },
  );

  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])(
    'leaves the answer to a %s for a replaced script to the app',
    async (method) => {
      const { env, workerFetch } = createEnv({
        routing: { ...workerRouting('new'), type: 'void' },
        workerResponse: () => new Response('missing', { status: 404 }),
      });
      failReads(env, (key) => key === 'manifest:new', throws);
      const ctx = createCtx();
      const response = await app.fetch(
        new Request(`https://app.void.app${OLD_ASSET}`, { method }),
        env,
        ctx,
      );
      await waitForBackgroundTasks(ctx);
      expect([response.status, await response.text()]).toEqual([404, 'missing']);
      expect(workerFetch).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ['no rule', undefined, 'public, max-age=0, must-revalidate'],
    ['a shorter rule', 'public, max-age=60', 'public, max-age=60'],
    ['a rule for a year', IMMUTABLE, IMMUTABLE],
  ])(
    'sends an earlier script at a stable URL as the current deployment says: %s',
    async (_name, rule, expected) => {
      const { env } = createEnv({
        routing: {
          ...staticRouting('new'),
          redirectRules: [{ source: '/latest/*', destination: '/assets/:splat', status: 200 }],
          headerRules: rule && [{ pattern: '/assets/*', headers: [['Cache-Control', rule]] }],
        },
      });
      const stable = await get(env, OLD_ASSET.replace('/assets/', '/latest/'));
      expect(await stable.text()).toBe('old asset');
      expect(stable.headers.get('Cache-Control')).toBe(expected);
      const own = await get(env, OLD_ASSET);
      expect(own.headers.get('Cache-Control')).toBe(IMMUTABLE);
    },
  );

  it("leaves middleware's 404 when the list of the current deployment fails", async () => {
    const { env } = createEnv({
      routing: {
        ...workerRouting('new'),
        type: 'void',
        assetConfig: { run_worker_first: ['/assets/**'] },
      },
      workerResponse: () => new Response('refused', { status: 404 }),
    });
    failReads(env, (key) => key === 'manifest:new', throws);
    expect(await (await get(env, OLD_ASSET, script)).text()).toBe('refused');
  });

  it('gives a replaced script its own time to be read, after slow middleware', async () => {
    vi.useFakeTimers();
    try {
      const { env, workerFetch } = createEnv({
        routing: {
          ...workerRouting('new'),
          type: 'void',
          assetConfig: { run_worker_first: ['/**'] },
        },
        storageDelayMs: 150,
      });
      workerFetch.mockImplementation(async () => {
        await new Promise((resolve) => {
          setTimeout(resolve, 2750);
        });
        return new Response('missing', { status: 404, headers: { 'X-Void-Asset-Miss': '1' } });
      });
      const pending = get({ ...env, DISPATCH_TIMEOUT_MS: '3000' }, OLD_ASSET);
      await vi.advanceTimersByTimeAsync(10_000);
      const response = await pending;
      expect([response.status, await response.text()]).toEqual([200, 'old asset']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('finds a replaced script behind deployments whose lists fail now and then', async () => {
    const { env } = createEnv({
      routing: workerRouting('new'),
      recentDeployments: ['new', 'broken-1', 'healthy', 'broken-2', 'old'],
    });
    failReads(env, (key) => key.includes('broken'), throws);
    expect(await (await get(env, OLD_ASSET)).text()).toBe('old asset');
  });

  it('keeps the 404 of a static site when the bytes of a replaced script fail', async () => {
    for (const error of [throws, async () => new Promise<never>(() => {})]) {
      vi.useFakeTimers();
      try {
        const { env, r2Get } = createEnv({ routing: staticRouting('new') });
        const read = r2Get.getMockImplementation()!;
        r2Get.mockImplementation(async (key) => (key.endsWith('/hash-old') ? error() : read(key)));
        const pending = get(env, OLD_ASSET);
        await vi.advanceTimersByTimeAsync(10_000);
        const response = await pending;
        expect([response.status, response.headers.get('Cache-Control')]).toEqual([404, 'no-store']);
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it('ignores a cutover that never ended', async () => {
    const { env } = createEnv({
      routing: workerRouting('old'),
      recentDeployments: ['old'],
      pending: { pending: 'new', pendingUntil: Date.now() - 1 },
    });
    expect((await get(env, NEW_ASSET)).status).toBe(404);
  });

  it('gives every visitor the same cache policy for a file of an older deployment', async () => {
    const headerRules = [{ pattern: '/assets/*', headers: [['Cache-Control', 'no-store']] }];
    for (const routing of [workerRouting('new'), staticRouting('new')]) {
      const { env } = createEnv({ routing: { ...routing, headerRules } });
      for (const headers of [undefined, { Cookie: 'session=1' }]) {
        const response = await get(env, OLD_ASSET, headers);
        expect(await response.text()).toBe('old asset');
        expect(response.headers.get('Cache-Control')).toBe(IMMUTABLE);
      }
    }
  });

  it('still runs a fallback rule after a lookup that used the whole dispatch timeout', async () => {
    vi.useFakeTimers();
    try {
      const { env, r2Get, workerFetch } = createEnv({
        routing: {
          ...workerRouting('new'),
          // The app comes first, so the lookup starts within its time.
          type: 'void',
          assetConfig: { run_worker_first: ['/**'] },
          fallbackRules: [{ source: '/*', destination: '/index.html', status: 200 }],
        },
      });
      workerFetch.mockImplementation(async (request: Request) =>
        new URL(request.url).pathname === '/index.html'
          ? new Response(SHELL, { headers: { 'Content-Type': 'text/html' } })
          : new Response('missing', {
              status: 404,
              headers: { 'X-Void-Asset-Miss': '1', 'X-Void-No-Match': '1' },
            }),
      );
      r2Get.mockReturnValue(new Promise<never>(() => {}));
      const pending = get({ ...env, DISPATCH_TIMEOUT_MS: '3000' }, OLD_ASSET, {
        Cookie: 'session=1',
      });
      await vi.advanceTimersByTimeAsync(10_000);
      const response = await pending;
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(SHELL);
    } finally {
      vi.useRealTimers();
    }
  });

  it('caches the recovered asset so the next request reads no storage', async () => {
    const { env, workerFetch, r2Get } = createEnv({ routing: workerRouting('new') });
    await get(env, OLD_ASSET);
    workerFetch.mockClear();
    r2Get.mockClear();

    const response = await get(env, OLD_ASSET);

    expect(await response.text()).toBe('old asset');
    expect(workerFetch).not.toHaveBeenCalled();
    expect(r2Get).not.toHaveBeenCalled();
  });

  it('reads other deployments manifests with a short KV cache', async () => {
    const { env, manifestReads } = createEnv({ routing: workerRouting('old') });

    await get(env, NEW_ASSET);

    expect(manifestReads).toContainEqual({ key: 'manifest:new', cacheTtl: 60 });
  });

  it('recovers only SDK-marked Worker-first misses, and runs the Worker but not the lookup again', async () => {
    let genuine = true;
    const { env, workerFetch, r2Get } = createEnv({
      routing: {
        ...workerRouting('new'),
        type: 'void',
        ssr: true,
        assetConfig: { run_worker_first: ['/**'] },
      },
      workerResponse: () =>
        new Response('missing', {
          status: 404,
          headers: genuine
            ? {
                'X-Void-Asset-Miss': '1',
                'X-App-Header': 'kept',
                'CDN-Cache-Control': 'public, max-age=600',
              }
            : {},
        }),
    });
    const recovered = await get(env, OLD_ASSET);
    expect(await recovered.text()).toBe('old asset');
    expect(recovered.headers.get('Cache-Control')).toBe('private, no-store');
    expect(recovered.headers.get('X-App-Header')).toBe('kept');
    expect(recovered.headers.get('CDN-Cache-Control')).toBeNull();
    expect(recovered.headers.get('X-Void-Asset-Miss')).toBeNull();

    r2Get.mockClear();
    const again = await get(env, OLD_ASSET);
    expect(await again.text()).toBe('old asset');
    expect(again.headers.get('Cache-Control')).toBe('private, no-store');
    expect(workerFetch).toHaveBeenCalledTimes(2);
    expect(r2Get).not.toHaveBeenCalled();

    genuine = false;
    expect((await get(env, OLD_ASSET)).status).toBe(404);
    expect(workerFetch).toHaveBeenCalledTimes(3);
  });

  it.each<Record<string, string>>([{}, { Cookie: 'session=1' }])(
    'recovers a Worker-first miss when the edge cache fails or stalls, for %j',
    async (headers) => {
      const { env } = createEnv({
        routing: {
          ...workerRouting('new'),
          type: 'void',
          assetConfig: { run_worker_first: ['/**'] },
        },
        workerResponse: () =>
          new Response('missing', { status: 404, headers: { 'X-Void-Asset-Miss': '1' } }),
      });
      const match = vi.spyOn(caches.default, 'match');
      match.mockRejectedValue(new Error('cache unavailable'));
      expect(await (await get(env, OLD_ASSET, headers)).text()).toBe('old asset');

      vi.useFakeTimers();
      try {
        match.mockReturnValue(new Promise<never>(() => {}));
        const stalled = get({ ...env, DISPATCH_TIMEOUT_MS: '3000' }, OLD_ASSET, headers);
        // Two lookups, of half a second each.
        await vi.advanceTimersByTimeAsync(1100);
        expect(await (await stalled).text()).toBe('old asset');
      } finally {
        vi.useRealTimers();
        match.mockRestore();
      }
    },
  );

  it.each<Record<string, string>>([{}, { Cookie: 'session=1' }])(
    'never lets a browser keep a miss, but leaves the app its own 404, for %j',
    async (headers) => {
      let marker: Record<string, string> = { 'X-Void-Asset-Miss': '1' };
      const { env } = createEnv({
        routing: {
          ...workerRouting('new'),
          type: 'void',
          assetConfig: { run_worker_first: ['/**'] },
          headerRules: documentedRule,
        },
        workerResponse: () => new Response('missing', { status: 404, headers: marker }),
      });
      const fixed = createEnv({
        routing: { ...staticRouting('new'), headerRules: documentedRule },
      });
      for (const missing of [env, fixed.env]) {
        const response = await get(missing, '/assets/gone-abc123.js', headers);
        expect(response.status).toBe(404);
        expect(cachePolicies(response)).toEqual(['no-store']);
      }
      // A route in the folder answered this one.
      marker = {};
      const answered = await get(env, '/assets/gone-abc123.js', headers);
      expect(answered.status).toBe(404);
      expect(answered.headers.get('Cache-Control')).toContain('immutable');
    },
  );

  it('recovers a credentialed request', async () => {
    const worker = createEnv({ routing: workerRouting('new') });
    const fromWorker = await get(worker.env, OLD_ASSET, { Cookie: 'session=1' });
    expect(await fromWorker.text()).toBe('old asset');

    const fixed = createEnv({ routing: staticRouting('new') });
    const fromStatic = await get(fixed.env, OLD_ASSET, { Cookie: 'session=1' });
    expect(fromStatic.status).toBe(200);
    expect(await fromStatic.text()).toBe('old asset');
  });

  it('recovers a credentialed request from a static app that answers with its shell', async () => {
    const { env } = createEnv({
      routing: {
        ...staticRouting('new'),
        assetConfig: { not_found_handling: 'single-page-application' },
      },
    });

    const response = await get(env, OLD_ASSET, { Cookie: 'session=1' });

    expect(await response.text()).toBe('old asset');
  });

  it.each([
    { stall: 'get', timeout: '40', historyBudgetMs: 40 },
    { stall: 'body', timeout: '40', historyBudgetMs: 40 },
    { stall: 'body', timeout: undefined, historyBudgetMs: 10_000 },
  ])(
    'answers with a plain 404 when the history $stall stalls (dispatch timeout $timeout)',
    async ({ stall, timeout, historyBudgetMs }) => {
      vi.useFakeTimers();
      try {
        const { env, r2Get } = createEnv({
          routing: {
            ...staticRouting('new'),
            assetConfig: { not_found_handling: 'single-page-application' },
          },
        });
        let cancelled: unknown;
        if (stall === 'get') {
          r2Get.mockReturnValueOnce(new Promise<never>(() => {}));
        } else {
          const history = await r2Get(recentAssetDeploymentsKey(PROJECT));
          const body = new ReadableStream<Uint8Array>({
            cancel(reason) {
              cancelled = reason;
            },
          });
          r2Get.mockResolvedValueOnce({ ...history!, body, text: () => new Response(body).text() });
        }
        const pending = get({ ...env, DISPATCH_TIMEOUT_MS: timeout }, OLD_ASSET, {
          Cookie: 'session=1',
        });
        await vi.advanceTimersByTimeAsync(historyBudgetMs);
        // The stalled body is cancelled, not left holding the connection.
        if (stall === 'body') {
          expect(cancelled).toBeInstanceOf(DispatchTimeoutError);
        }
        const response = await pending;
        // Never the shell, which a browser would run as a script.
        expect(response.status).toBe(404);
        expect(await response.text()).toBe('Not Found');
        expect(response.headers.get('Cache-Control')).toBe('no-store');
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('leaves a deleted public file under the assets prefix deleted', async () => {
    const { env } = createEnv({ routing: staticRouting('new') });
    expect((await get(env, '/assets/config.json')).status).toBe(404);
    expect(edgeCacheStore.size).toBe(0);
  });

  it('requires build provenance even for a hash-looking filename', async () => {
    const { env } = createEnv({ routing: staticRouting('new'), publishBuildManifest: false });
    expect((await get(env, OLD_ASSET)).status).toBe(404);
  });

  it('keeps the 404 for a file no recent deployment has', async () => {
    const worker = createEnv({ routing: workerRouting('new') });
    expect((await get(worker.env, '/assets/missing-000.js')).status).toBe(404);

    const fixed = createEnv({ routing: staticRouting('new') });
    expect((await get(fixed.env, '/assets/missing-000.js')).status).toBe(404);
    expect(edgeCacheStore.size).toBe(0);
  });

  it('keeps the 404 when the project has no recent-deployments list', async () => {
    const { env } = createEnv({ routing: workerRouting('new'), recentDeployments: null });

    expect((await get(env, OLD_ASSET)).status).toBe(404);
  });

  it('does not look outside the hashed-assets prefix', async () => {
    const { env, r2Get } = createEnv({ routing: workerRouting('new') });

    expect((await get(env, '/main-old111.js')).status).toBe(404);
    expect(r2Get).not.toHaveBeenCalledWith(recentAssetDeploymentsKey(PROJECT));
  });
});

describe('hashed asset cache and the not-found HTML shell', () => {
  const shellResponse = () => new Response(SHELL, { headers: { 'Content-Type': 'text/html' } });

  it('does not cache the shell under an asset URL', async () => {
    const { env, workerFetch } = createEnv({
      routing: workerRouting('new'),
      workerResponse: shellResponse,
    });

    const first = await get(env, '/assets/missing-000.js');
    expect(first.headers.get('Cache-Control')).not.toBe(IMMUTABLE);
    await get(env, '/assets/missing-000.js');

    expect(edgeCacheStore.size).toBe(0);
    expect(workerFetch).toHaveBeenCalledTimes(2);
  });

  it.each(['html', 'htm'])(
    'keeps a missing .%s document out of the immutable cache',
    async (ext) => {
      const path = '/assets/frame-abc.' + ext;
      const first = createEnv({ routing: workerRouting('old'), workerResponse: shellResponse });
      const shell = await get(first.env, path);
      expect(await shell.text()).toBe(SHELL);
      expect(shell.headers.get('Cache-Control') ?? '').not.toContain('immutable');

      // Reuse the edge cache through a deployment that actually ships this document.
      const next = createEnv({
        routing: workerRouting('new'),
        workerResponse: () =>
          new Response('real frame', { headers: { 'Content-Type': 'text/html' } }),
      });
      const frame = await get(next.env, path);
      expect(await frame.text()).toBe('real frame');
      expect(frame.headers.get('Cache-Control') ?? '').not.toContain('immutable');
    },
  );
});

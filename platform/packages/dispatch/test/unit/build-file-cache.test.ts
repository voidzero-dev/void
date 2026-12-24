import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { projectAccessVerifier } from '../../src/access.ts';
import type { Env } from '../../src/env.ts';
import app from '../../src/index.ts';
import { SHARED_CACHE_POLICY_HEADER, SHARED_CACHE_POLICY_VERSION } from '../../src/isr.ts';
import { getContentType } from '../../src/static.ts';
import {
  createMockExecutionContext as createCtx,
  waitForBackgroundTasks,
} from '../execution-context.ts';

const edgeCacheStore = new Map<string, Response>();
const IMMUTABLE = 'public, max-age=31536000, immutable';
const REVALIDATE = 'public, max-age=0, must-revalidate';
const SCRIPT = '/assets/app-abc123.js';
const PUBLIC_FILE = '/assets/config.json';
const PAGE = '/assets/frame.html';
const CAPTIONS = '/assets/captions-abc123.vtt';
const SIGNED_IN = { Cookie: 'session=1' };

beforeEach(() => {
  edgeCacheStore.clear();
  vi.stubGlobal('caches', {
    default: {
      match: vi.fn(async (req: Request) => edgeCacheStore.get(req.url)?.clone()),
      put: async (req: Request, res: Response) => {
        edgeCacheStore.set(req.url, res.clone());
      },
      delete: async (req: Request) => edgeCacheStore.delete(req.url),
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** One project whose live deployment has a build script, a public file and an HTML page. */
function createProject(overrides: Record<string, unknown> = {}) {
  const projectId = 'proj-build-files';
  const files: Record<string, string> = {
    [SCRIPT]: 'script from storage',
    [PUBLIC_FILE]: '{"public":true}',
    [PAGE]: '<!doctype html>',
    [CAPTIONS]: 'WEBVTT',
    '/.vite/manifest.json': JSON.stringify({
      main: { file: SCRIPT.slice(1), immutableFiles: [SCRIPT.slice(1), CAPTIONS.slice(1)] },
    }),
  };
  const live: Record<string, unknown> = {
    projectId,
    type: 'void',
    workerName: 'user-app-live',
    version: 'live',
    ssr: true,
    hashedAssetsPrefix: 'assets',
    assetManifestId: 'live',
    assetConfig: {
      not_found_handling: 'none',
      run_worker_first: ['/**', '!/assets/*.js', '!/assets/*.vtt'],
    },
    ...overrides,
  };
  const state: { routing: Record<string, unknown> | null } = { routing: live };
  // The dispatch namespace: Cloudflare's asset layer or the app, whichever answers there.
  const workerFetch = vi.fn(async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (!Object.hasOwn(files, path)) {
      return new Response('missing', { status: 404 });
    }
    const headers = {
      'Cache-Control': REVALIDATE,
      'Content-Type': path === CAPTIONS ? 'text/vtt; charset=utf-8' : getContentType(path),
      ETag: '"asset-layer"',
    };
    return request.headers.get('If-None-Match') === headers.ETag
      ? new Response(null, { status: 304, headers })
      : new Response(files[path], { headers });
  });
  const r2Get = vi.fn(async (key: string) => {
    const path = decodeURIComponent(key.slice(`assets/${projectId}/`.length));
    return Object.hasOwn(files, path)
      ? {
          body: new Response(files[path]).body,
          size: files[path].length,
          httpEtag: '"etag"',
          httpMetadata: {},
        }
      : null;
  });
  const env = {
    ROUTING: {
      get: async (key: string) =>
        key.startsWith('manifest:')
          ? JSON.stringify(
              Object.fromEntries(
                Object.keys(files).map((path) => [path, '!' + encodeURIComponent(path)]),
              ),
            )
          : state.routing && JSON.stringify(state.routing),
    },
    DISPATCH: { get: () => ({ fetch: workerFetch }) },
    STATIC_ASSETS_R2: { get: r2Get },
    STATIC_ASSETS: { getWithMetadata: async () => ({ value: null, metadata: null }) },
    ANALYTICS: { writeDataPoint: () => {} },
    LOGS: { writeDataPoint: () => {} },
  } as unknown as Env;
  const get = async (
    path: string,
    headers: Record<string, string> = {},
    host = 'app.void.app',
    method = 'GET',
  ) => {
    const ctx = createCtx();
    const request = new Request(`https://${host}${path}`, { method, headers });
    const response = await app.fetch(request, env, ctx);
    await waitForBackgroundTasks(ctx);
    return response;
  };
  return { state, workerFetch, r2Get, get };
}

describe('build files for signed-in requests', () => {
  it.each<Record<string, string>>([
    SIGNED_IN,
    { Authorization: 'Bearer token' },
    { 'Cf-Access-Jwt-Assertion': 'token' },
  ])('serves a build file from the edge cache with %j', async (headers) => {
    const { get, workerFetch, r2Get } = createProject();
    const first = await get(SCRIPT, headers);
    expect(await first.text()).toBe('script from storage');
    expect(first.headers.get('Cache-Control')).toBe(IMMUTABLE);
    r2Get.mockClear();
    workerFetch.mockClear();

    const second = await get(SCRIPT, headers);
    expect(await second.text()).toBe('script from storage');
    expect(second.headers.get('Cache-Control')).toBe(IMMUTABLE);
    expect(r2Get).not.toHaveBeenCalled();
    expect(workerFetch).not.toHaveBeenCalled();
  });

  it.each([PUBLIC_FILE, PAGE])('never shares %s, which no build manifest names', async (path) => {
    const { get, workerFetch } = createProject({ assetConfig: { not_found_handling: 'none' } });
    await get(path, SIGNED_IN);
    const second = await get(path, SIGNED_IN);
    expect(second.headers.get('Cache-Control')).toBe(REVALIDATE);
    expect(workerFetch).toHaveBeenCalledTimes(2);
    expect(edgeCacheStore.size).toBe(0);
  });

  it('runs the app every time when its middleware sees the path', async () => {
    const { get, state, workerFetch } = createProject();
    await get(SCRIPT, SIGNED_IN);
    expect(edgeCacheStore.size).toBe(1);
    workerFetch.mockClear();

    // The next deploy adds middleware, so its build sends every path to the Worker.
    state.routing = { ...state.routing, assetConfig: { run_worker_first: ['/**'] } };
    workerFetch.mockImplementation(async () => new Response('denied', { status: 403 }));
    expect((await get(SCRIPT, SIGNED_IN)).status).toBe(403);
    expect((await get(SCRIPT)).status).toBe(403);
    expect(workerFetch).toHaveBeenCalledTimes(2);
  });

  it('checks Access before the cache on every request', async () => {
    const { get, state } = createProject();
    await get(SCRIPT, SIGNED_IN);

    // The project becomes protected while its files are cached.
    state.routing = {
      ...state.routing,
      zeroTrust: {
        teamDomain: 'https://company.cloudflareaccess.com',
        audiences: [{ hostname: '*.void.app', audience: 'aud' }],
      },
    };
    const verify = vi.spyOn(projectAccessVerifier, 'verify').mockResolvedValue(null);
    const denied = await get(SCRIPT, { 'Cf-Access-Jwt-Assertion': 'expired' });
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain('script');

    verify.mockResolvedValue({ email: 'a@company.test', sub: 'a', name: 'A' } as never);
    const allowed = await get(SCRIPT, { 'Cf-Access-Jwt-Assertion': 'valid' });
    expect(await allowed.text()).toBe('script from storage');
    expect(verify).toHaveBeenCalledTimes(2);
  });

  it('stops serving cached files of a suspended or deleted project', async () => {
    const { get, state } = createProject();
    const { routing } = state;
    await get(SCRIPT, SIGNED_IN);

    state.routing = { ...routing, suspended: 'cpu' };
    expect((await get(SCRIPT, SIGNED_IN)).status).toBe(429);
    state.routing = null;
    expect((await get(SCRIPT, SIGNED_IN)).status).toBe(404);
  });

  it('keeps entries apart by project and host', async () => {
    const { get, state, r2Get, workerFetch } = createProject();
    await get(SCRIPT, SIGNED_IN);
    r2Get.mockClear();

    // Another project takes over the hostname. Its storage has no such file.
    state.routing = { ...state.routing, projectId: 'proj-other', assetManifestId: 'other' };
    expect((await get(SCRIPT, SIGNED_IN)).headers.get('Cache-Control')).not.toBe(IMMUTABLE);
    expect(r2Get.mock.calls.flat().some((key) => key.startsWith('assets/proj-other/'))).toBe(true);

    state.routing = { ...state.routing, projectId: 'proj-build-files', assetManifestId: 'live' };
    workerFetch.mockClear();
    await get(SCRIPT, SIGNED_IN, 'alias.void.app');
    expect(workerFetch).toHaveBeenCalledOnce();
  });

  it('applies redirect rules before the cache and header rules after it', async () => {
    const { get, state } = createProject();
    await get(SCRIPT, SIGNED_IN);

    state.routing = {
      ...state.routing,
      headerRules: [{ pattern: '/assets/*', headers: [['Cross-Origin-Embedder-Policy', 'x']] }],
    };
    const ruled = await get(SCRIPT, SIGNED_IN);
    expect(ruled.headers.get('Cross-Origin-Embedder-Policy')).toBe('x');
    expect(ruled.headers.get('Cache-Control')).toBe(IMMUTABLE);

    state.routing = {
      ...state.routing,
      redirectRules: [{ source: SCRIPT, destination: '/moved', status: 302 }],
    };
    expect((await get(SCRIPT, SIGNED_IN)).status).toBe(302);
  });
});

describe('signed-in requests keep what the asset layer does', () => {
  it.each<Record<string, string>>([{}, SIGNED_IN])(
    'answers a conditional request with 304 for %j',
    async (headers) => {
      const { get } = createProject();
      const first = await get(SCRIPT, headers);
      const etag = first.headers.get('ETag');
      expect(etag).not.toBeNull();
      for (let i = 0; i < 2; i++) {
        const again = await get(SCRIPT, { ...headers, 'If-None-Match': `"other", W/${etag}` });
        expect(again.status).toBe(304);
        expect(await again.text()).toBe('');
        expect(again.headers.get('Cache-Control')).toBe(IMMUTABLE);
      }
      const changed = await get(SCRIPT, { ...headers, 'If-None-Match': '"other"' });
      expect(changed.status).toBe(200);
      expect(await changed.text()).toBe('script from storage');
    },
  );

  it('keeps the content type the platform uploaded', async () => {
    const { get } = createProject();
    for (let i = 0; i < 2; i++) {
      const response = await get(CAPTIONS, SIGNED_IN);
      expect(response.headers.get('Content-Type')).toContain('text/vtt');
    }
  });

  it.each<Record<string, string>>([{}, SIGNED_IN])(
    'serves the file when the edge cache fails with %j',
    async (headers) => {
      const { get } = createProject();
      vi.mocked(caches.default.match).mockRejectedValue(new Error('cache unavailable'));
      const response = await get(SCRIPT, headers);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('script from storage');
    },
  );

  it('never shows the app who asked, or a visitor what the app answered', async () => {
    const { get, workerFetch } = createProject();
    // An earlier request for the same path reached the app, which answered it for everyone.
    edgeCacheStore.set(
      `https://app.void.app${SCRIPT}?_p=proj-build-files`,
      new Response('from the app', {
        headers: {
          'Cache-Control': IMMUTABLE,
          [SHARED_CACHE_POLICY_HEADER]: String(SHARED_CACHE_POLICY_VERSION),
        },
      }),
    );
    const response = await get(SCRIPT, { ...SIGNED_IN, Authorization: 'Bearer token' });
    expect(await response.text()).toBe('script from storage');
    for (const [request] of workerFetch.mock.calls) {
      expect(request.headers.has('Cookie')).toBe(false);
      expect(request.headers.has('Authorization')).toBe(false);
    }
  });
});

describe('one cache policy for a build file', () => {
  it.each(['GET', 'HEAD'])(
    "leaves an app's own Cache-Control rule in charge of a %s",
    async (method) => {
      const { get } = createProject({
        headerRules: [{ pattern: '/assets/*', headers: [['Cache-Control', 'no-store']] }],
      });
      const response = await get(SCRIPT, SIGNED_IN, undefined, method);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(edgeCacheStore.size).toBe(0);
    },
  );

  const visitors: Array<Record<string, string>> = [{}, SIGNED_IN];
  const requests: Array<{ method: string; headers: Record<string, string>; status: number }> = [
    { method: 'GET', headers: {}, status: 200 },
    { method: 'HEAD', headers: {}, status: 200 },
    { method: 'GET', headers: { Range: 'bytes=0-3' }, status: 200 },
    { method: 'GET', headers: { 'If-None-Match': '"asset-layer"' }, status: 304 },
    { method: 'HEAD', headers: { 'If-None-Match': '"asset-layer"' }, status: 304 },
    {
      method: 'GET',
      headers: { 'If-None-Match': '"asset-layer"', Range: 'bytes=0-3' },
      status: 304,
    },
  ];
  const cases = visitors.flatMap((visitor) => requests.map((request) => ({ visitor, ...request })));

  it.each(cases)('is immutable for $method $headers from $visitor', async (request) => {
    const { get } = createProject();
    const headers = { ...request.visitor, ...request.headers };
    const response = await get(SCRIPT, headers, undefined, request.method);
    expect(response.status).toBe(request.status);
    expect(response.headers.get('Cache-Control')).toBe(IMMUTABLE);
  });

  it.each(cases)(
    'revalidates a rewritten URL for $method $headers from $visitor',
    async (request) => {
      const { get } = createProject({
        redirectRules: [{ source: '/latest', destination: SCRIPT, status: 200 }],
      });
      const headers = { ...request.visitor, ...request.headers };
      const response = await get('/latest', headers, undefined, request.method);
      expect(response.status).toBe(request.status);
      expect(response.headers.get('Cache-Control')).toBe(REVALIDATE);
    },
  );
});

describe('build files outside the shared caches', () => {
  it('lets browsers keep a build file they asked for in ranges', async () => {
    const { get, workerFetch } = createProject();
    const response = await get(SCRIPT, { Range: 'bytes=0-3' });
    expect(workerFetch).toHaveBeenCalledOnce();
    expect(response.headers.get('Cache-Control')).toBe(IMMUTABLE);
    expect(edgeCacheStore.size).toBe(0);
  });

  it.each([{}, SIGNED_IN])(
    'keeps a stable URL that a rule maps to a build file revalidating with %j',
    async (headers) => {
      const { get } = createProject({
        redirectRules: [{ source: '/app.js', destination: SCRIPT, status: 200 }],
      });
      for (let i = 0; i < 2; i++) {
        const response = await get('/app.js', headers);
        expect(await response.text()).toBe('script from storage');
        expect(response.headers.get('Cache-Control')).toBe(REVALIDATE);
      }
      expect((await get(SCRIPT, headers)).headers.get('Cache-Control')).toBe(IMMUTABLE);
    },
  );
});

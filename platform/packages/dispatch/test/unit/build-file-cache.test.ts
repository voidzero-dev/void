import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { projectAccessVerifier } from '../../src/access.ts';
import type { Env } from '../../src/env.ts';
import app from '../../src/index.ts';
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
const SIGNED_IN = { Cookie: 'session=1' };

beforeEach(() => {
  edgeCacheStore.clear();
  vi.stubGlobal('caches', {
    default: {
      match: async (req: Request) => edgeCacheStore.get(req.url)?.clone(),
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
    '/.vite/manifest.json': JSON.stringify({
      main: { file: SCRIPT.slice(1), immutableFiles: [SCRIPT.slice(1)] },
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
    assetConfig: { not_found_handling: 'none', run_worker_first: ['/**', '!/assets/*.js'] },
    ...overrides,
  };
  const state: { routing: Record<string, unknown> | null } = { routing: live };
  // The dispatch namespace: Cloudflare's asset layer or the app, whichever answers there.
  const workerFetch = vi.fn(
    async (request: Request) =>
      new Response(files[new URL(request.url).pathname] ?? 'missing', {
        status: Object.hasOwn(files, new URL(request.url).pathname) ? 200 : 404,
        headers: { 'Cache-Control': REVALIDATE },
      }),
  );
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
  const get = async (path: string, headers: Record<string, string> = {}, host = 'app.void.app') => {
    const ctx = createCtx();
    const response = await app.fetch(new Request(`https://${host}${path}`, { headers }), env, ctx);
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
    const { get, state, r2Get } = createProject();
    await get(SCRIPT, SIGNED_IN);
    r2Get.mockClear();

    // Another project takes over the hostname. Its storage has no such file.
    state.routing = { ...state.routing, projectId: 'proj-other', assetManifestId: 'other' };
    expect((await get(SCRIPT, SIGNED_IN)).headers.get('Cache-Control')).not.toBe(IMMUTABLE);
    expect(r2Get.mock.calls.flat().some((key) => key.startsWith('assets/proj-other/'))).toBe(true);

    state.routing = { ...state.routing, projectId: 'proj-build-files', assetManifestId: 'live' };
    r2Get.mockClear();
    await get(SCRIPT, SIGNED_IN, 'alias.void.app');
    expect(r2Get).toHaveBeenCalled();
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

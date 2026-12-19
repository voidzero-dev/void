import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { SHARED_CACHE_POLICY_VERSION } from '../../src/isr.ts';
import { bundleFixture, dispatchSource, startRuntime } from './bundle.ts';
import type { LocalRuntime } from './bundle.ts';

/**
 * Dispatch in front of an app reached through a service binding, so workerd decides whether a
 * redirect is followed. `POST /__seed` stores an ISR entry as an earlier dispatch would have.
 */
const dispatchFixture = `
  import dispatch from ${JSON.stringify(dispatchSource('index.ts'))};
  import { projectAccessVerifier } from ${JSON.stringify(dispatchSource('access.ts'))};
  import { isrCacheKey, packIsrValue } from ${JSON.stringify(dispatchSource('isr.ts'))};
  import { createIsrStore } from ${JSON.stringify(dispatchSource('../../api/src/isr-store.ts'))};

  projectAccessVerifier.verify = async () => ({
    audience: 'aud', email: 'person@example.com', sub: 'sub', name: null,
  });

  const routes = {
    public: {},
    protected: {
      zeroTrust: { teamDomain: 'https://team.cloudflareaccess.com', audiences: [] },
    },
    rewrite: {
      redirectRules: [{ source: '/old/*', destination: '/:splat', status: 200 }],
    },
    fallback: {
      fallbackRules: [{ source: '/missing/*', destination: '/:splat', status: 200 }],
    },
  };

  export default {
    async fetch(request, env) {
      const url = new URL(request.url);
      if (url.pathname === '/__seed') {
        const { pathname, body, metadata } = await request.json();
        await createIsrStore(env.STATIC_ASSETS_R2).put(
          isrCacheKey('project', 'release', url.hostname, pathname),
          packIsrValue({ 'content-type': 'text/html' }, new TextEncoder().encode(body).buffer),
          { metadata: { s: 200, ...metadata } },
        );
        return new Response('seeded');
      }
      const routing = {
        workerName: 'user-app', projectId: 'project', type: 'void', ssr: true, version: 'release',
        pages: [{ pattern: '/account', revalidate: 60 }, { pattern: '/moved', revalidate: 60 }],
        ...routes[url.hostname.split('.')[0]],
      };
      const pending = [];
      const response = await dispatch.fetch(request, {
        ROUTING: { get: async (key) => (key in routes ? JSON.stringify(routing) : null) },
        STATIC_ASSETS_R2: env.STATIC_ASSETS_R2,
        ISR_CACHE: env.ISR_CACHE,
        DISPATCH: { get: () => env.APP },
        ANALYTICS: { writeDataPoint() {} },
      }, { waitUntil: (promise) => pending.push(promise) });
      await Promise.all(pending);
      return response;
    },
  };
`;

const app = `
  const redirect = (status, location, headers) =>
    new Response(null, { status, headers: { Location: location, ...headers } });
  export default {
    async fetch(request) {
      const { pathname } = new URL(request.url);
      switch (pathname) {
        case '/session':
          return redirect(302, '/home', { 'Set-Cookie': 'session=1; HttpOnly' });
        case '/authorize':
          return redirect(302, 'https://login.example.com/authorize');
        case '/upload':
          return redirect(307, '/upload/v2');
        case '/account':
          return redirect(302, '/login');
        case '/moved':
          return redirect(301, '/login');
      }
      if (pathname.startsWith('/missing/')) {
        return new Response('missing', { status: 404, headers: { 'X-Void-No-Match': '1' } });
      }
      return new Response(request.method + ' ' + pathname, {
        headers: { 'content-type': 'text/html' },
      });
    },
  };
`;

let runtime: LocalRuntime;

beforeAll(async () => {
  const worker = { modules: true, compatibilityDate: '2026-02-12' };
  runtime = await startRuntime({
    workers: [
      {
        ...worker,
        name: 'dispatch',
        script: await bundleFixture(dispatchFixture),
        serviceBindings: { APP: 'app' },
        kvNamespaces: ['ISR_CACHE'],
        r2Buckets: ['STATIC_ASSETS_R2'],
      },
      { ...worker, name: 'app', script: app },
    ],
  });
}, 60_000);

afterAll(async () => {
  await runtime?.dispose();
});

function visit(url: string, init?: RequestInit): Promise<Response> {
  return runtime.dispatchFetch(url, { ...init, redirect: 'manual' });
}

async function seedIsrEntry(
  host: string,
  pathname: string,
  metadata: { c: number; t: number; p: number },
): Promise<void> {
  const response = await visit(`https://${host}/__seed`, {
    method: 'POST',
    body: JSON.stringify({ pathname, body: 'cached page', metadata }),
  });
  expect(await response.text()).toBe('seeded');
}

describe("an app's redirects through dispatch", () => {
  it.each([
    ['a protected project', 'https://protected.void.app/session'],
    ['a rewritten path', 'https://rewrite.void.app/old/session'],
    ['a fallback path', 'https://fallback.void.app/missing/session'],
  ])('returns a redirect and its cookie from %s', async (_name, url) => {
    const response = await visit(url);

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('/home');
    expect(response.headers.get('Set-Cookie')).toBe('session=1; HttpOnly');
  });

  it('returns a redirect to another origin instead of sending it to the app', async () => {
    const response = await visit('https://protected.void.app/authorize');

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('https://login.example.com/authorize');
  });

  it('returns a 307 to a request with a body', async () => {
    const response = await visit('https://protected.void.app/upload', {
      method: 'POST',
      body: 'file',
    });

    expect(response.status).toBe(307);
    expect(response.headers.get('Location')).toBe('/upload/v2');
  });
});

describe('an ISR page that redirects', () => {
  it('is never stored as the page it redirects to', async () => {
    for (let i = 0; i < 2; i++) {
      const response = await visit('https://rewrite.void.app/old/account');
      expect(response.status).toBe(302);
      expect(response.headers.get('Location')).toBe('/login');
    }
  });

  it('replaces its stored page once a refresh is answered with a redirect', async () => {
    await seedIsrEntry('public.void.app', '/moved', {
      c: Date.now() - 120_000,
      t: 60,
      p: SHARED_CACHE_POLICY_VERSION,
    });

    const stale = await visit('https://public.void.app/moved');
    expect(stale.status).toBe(200);
    expect(await stale.text()).toBe('cached page');

    const refreshed = await visit('https://public.void.app/moved');
    expect(refreshed.status).toBe(301);
    expect(refreshed.headers.get('Location')).toBe('/login');
  });

  it('is not served from an entry stored before redirects were kept', async () => {
    await seedIsrEntry('public.void.app', '/account', { c: Date.now(), t: 31_536_000, p: 4 });

    const response = await visit('https://public.void.app/account');

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('/login');
  });
});

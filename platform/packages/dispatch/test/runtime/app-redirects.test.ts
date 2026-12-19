import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { bundleFixture, dispatchSource, startRuntime } from './bundle.ts';
import type { LocalRuntime } from './bundle.ts';

/**
 * Dispatch in front of an app reached through a service binding, so workerd decides whether a
 * redirect is followed.
 */
const dispatchFixture = `
  import dispatch from ${JSON.stringify(dispatchSource('index.ts'))};
  import { projectAccessVerifier } from ${JSON.stringify(dispatchSource('access.ts'))};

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
      const routing = {
        workerName: 'user-app', projectId: 'project', type: 'void', ssr: true, version: 'release',
        pages: [{ pattern: '/account', revalidate: 60 }],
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
});

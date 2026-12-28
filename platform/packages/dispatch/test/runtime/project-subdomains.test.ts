import { PROJECT_DOMAIN_CHECK_PATH } from '@void/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { createAssetStore, writeShardedDeployment } from '../asset-index-fixture.ts';
import { bundleFixture, dispatchSource, startRuntime } from './bundle.ts';
import type { LocalRuntime } from './bundle.ts';

const ROUTER_POLICY = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
const FILE_POLICY = "default-src 'self'";
const FILES = {
  '/index.html': '<h1>home</h1>',
  '/404.html': '<h1>not found page</h1>',
  '/assets/app-1234.js': 'export {};',
  '/logo.svg': '<svg/>',
};

const app = {
  workerName: 'user-app',
  projectId: 'app',
  type: 'void',
  ssr: true,
  version: 'release',
  subdomains: true,
  hashedAssetsPrefix: 'assets',
  pages: [{ pattern: '/page', revalidate: 60 }],
  revalidate: 60,
};
const headerRules = [{ pattern: '/*', headers: [['Content-Security-Policy', FILE_POLICY]] }];
const site = {
  staticDeploymentId: 'site-release',
  projectId: 'site',
  type: 'static',
  version: 'site-release',
  subdomains: true,
  hashedAssetsPrefix: 'assets',
  assetConfig: { not_found_handling: '404-page' },
};
/** The same record is stored for the project's address and for every domain it has. */
const owned = {
  ...app,
  subdomains: undefined,
  assetManifestId: 'app-release',
  projectDomain: {
    hostname: 'example-previews.dev',
    subdomains: true,
    redirectsOldSubdomains: true,
  },
};
const quiet = {
  ...owned,
  projectDomain: { hostname: 'example-quiet.dev', subdomains: false, redirectsOldSubdomains: true },
};
/** The domain is set up, but nobody has seen it answer yet. */
const waiting = {
  ...owned,
  subdomains: true,
  projectDomain: {
    hostname: 'example-waiting.dev',
    subdomains: true,
    redirectsOldSubdomains: false,
  },
};
const redirectRules = [
  { source: '/*', destination: 'https://example-previews.dev/app', status: 302 },
];
const routes: Record<string, object | string> = {
  owned,
  'domain:example-previews.dev': owned,
  'domain:www.example.com': owned,
  quiet,
  'domain:example-quiet.dev': quiet,
  waiting,
  'domain:example-waiting.dev': waiting,
  'waiting-closed': { ...waiting, subdomains: undefined },
  'owned-ruled': { ...owned, redirectRules, headerRules },
  'owned-suspended': { ...owned, suspended: 'admin_suspended' },
  'owned-guarded': { ...owned, zeroTrust: { teamDomain: '', audiences: [] } },
  'domain:example-guarded.dev': {
    ...owned,
    projectDomain: {
      hostname: 'example-guarded.dev',
      subdomains: true,
      redirectsOldSubdomains: true,
    },
    zeroTrust: { teamDomain: '', audiences: [] },
  },
  previews: app,
  images: { ...app, assetManifestId: 'app-release' },
  ruled: { ...app, headerRules },
  plain: { ...app, subdomains: undefined },
  guarded: { ...app, zeroTrust: { teamDomain: '', audiences: [] } },
  suspended: { ...app, suspended: 'admin_suspended' },
  limited: { ...app, suspended: 'requests_exceeded' },
  broken: '{',
  site,
  'ruled-site': { ...site, headerRules },
  'missing-files': { ...site, staticDeploymentId: 'gone', version: 'gone' },
  'preview:preview-abc': { ...app, privatePreview: true },
};

/** Dispatch on `example.app` with real KV, R2 and Cache API; the wrapper only records what it uses. */
const dispatchFixture = `
  import dispatch from ${JSON.stringify(dispatchSource('index.ts'))};

  export default {
    async fetch(request, env) {
      const { searchParams } = new URL(request.url);
      const test = searchParams.get('test');
      const keys = [], writes = [], pending = [];
      const prototype = Object.getPrototypeOf(caches.default);
      const { put, match } = prototype;
      prototype.put = function (key, response) { writes.push('put'); return put.call(this, key, response); };
      prototype.match = function (key, options) { writes.push('match'); return match.call(this, key, options); };
      try {
        const response = await dispatch.fetch(request, {
          BASE_HOSTNAME: 'example.app',
          ...(test === 'maintenance' ? { PLATFORM_TRAFFIC_STATE: 'staging' } : {}),
          ...(test === 'timeout' || test === 'stalled-text' ? { DISPATCH_TIMEOUT_MS: '100' } : {}),
          ROUTING: {
            get: async (key, options) => {
              if (!key.startsWith('manifest:') && !key.startsWith('__void') && !key.includes('analytics')) keys.push(key);
              if (test === 'routing-error') throw new Error('KV is down');
              return env.ROUTING.get(key, options);
            },
          },
          STATIC_ASSETS: env.STATIC_ASSETS,
          STATIC_ASSETS_R2: {
            get: (key, options) => {
              if (key.includes('/isr/')) writes.push('isr get');
              if (test === 'file-error') throw new Error('R2 is down');
              return env.R2.get(key, options);
            },
            put: (key, value, options) => { writes.push('isr put'); return env.R2.put(key, value, options); },
            delete: (key) => env.R2.delete(key),
            list: (options) => env.R2.list(options),
          },
          ISR_CACHE: env.ISR_CACHE,
          DISPATCH: { get: () => env.APP },
          ANALYTICS: {
            writeDataPoint: ({ doubles, blobs }) => writes.push(doubles[4] ? 'row view' : 'row plain', blobs[1]),
          },
        }, { waitUntil: (promise) => pending.push(promise) });
        await Promise.all(pending);
        const headers = new Headers(response.headers);
        headers.set('X-Test-Keys', keys.join(' '));
        headers.set('X-Test-Writes', writes.join(','));
        return new Response(response.body, { status: response.status, headers });
      } catch (error) {
        return new Response('uncaught: ' + error, { status: 599 });
      } finally {
        Object.assign(prototype, { put, match });
      }
    },
  };
`;

const appWorker = `
  let renders = 0;
  export default {
    async fetch(request, env, ctx) {
      const url = new URL(request.url);
      const test = url.searchParams.get('test');
      if (test === 'throw') throw new Error('app failed');
      if (test === 'timeout') await new Promise((resolve) => setTimeout(resolve, 2_000));
      if (test === 'not-modified') return new Response(null, { status: 304, headers: { ETag: '"1"' } });
      if (test === 'timeout-header') return new Response('app', { headers: { 'X-Void-Timeout': 'mine' } });
      if (test === 'stalled-text') {
        const { readable, writable } = new FixedLengthStream(100);
        const writer = writable.getWriter();
        // Slow, not dead: the runtime itself cancels a response that can never finish.
        const text = new TextEncoder().encode('x'.repeat(50));
        ctx.waitUntil((async () => {
          await writer.write(text);
          await new Promise((resolve) => setTimeout(resolve, 1_000));
          await writer.write(text);
          await writer.close();
        })().catch(() => {}));
        return new Response(readable, {
          headers: { 'Content-Type': 'text/plain', 'Content-Length': '100' },
        });
      }
      if (test === 'app-500') return new Response('Internal Server Error', { status: 500 });
      if (test === 'app-redirect') return new Response(null, { status: 302, headers: { Location: '/login' } });
      if (test === 'app-404') return new Response('missing', { status: 404 });
      const headers = {
        'Content-Type': url.pathname.endsWith('.js') ? 'text/javascript' : 'text/html',
        'X-Url': request.url,
        'X-Render': String(++renders),
        'X-Email-Received': request.headers.get('Void-Access-Email') ?? 'none',
      };
      if (test === 'own-policy') headers['Content-Security-Policy'] = "default-src 'nonce-app'";
      return new Response('<h1>app</h1>', { headers });
    },
  };
`;

let runtime: LocalRuntime & {
  getKVNamespace(
    name: string,
    worker: string,
  ): Promise<{ put(key: string, value: string): Promise<void> }>;
  getR2Bucket(
    name: string,
    worker: string,
  ): Promise<{ put(key: string, value: string): Promise<object | null> }>;
};

beforeAll(async () => {
  const worker = { modules: true, compatibilityDate: '2026-02-12' };
  runtime = (await startRuntime({
    workers: [
      {
        ...worker,
        name: 'dispatch',
        script: await bundleFixture(dispatchFixture),
        serviceBindings: { APP: 'app' },
        kvNamespaces: ['ROUTING', 'STATIC_ASSETS', 'ISR_CACHE'],
        r2Buckets: ['R2'],
      },
      { ...worker, name: 'app', script: appWorker },
    ],
  })) as typeof runtime;
  const routing = await runtime.getKVNamespace('ROUTING', 'dispatch');
  const bucket = await runtime.getR2Bucket('R2', 'dispatch');
  for (const [key, route] of Object.entries(routes)) {
    await routing.put(key, typeof route === 'string' ? route : JSON.stringify(route));
  }
  const store = createAssetStore();
  writeShardedDeployment(store, 'site', 'site-release', FILES);
  writeShardedDeployment(store, 'app', 'app-release', FILES);
  for (const [key, value] of store.kv) {
    await routing.put(key, value);
  }
  for (const [key, value] of store.r2) {
    await bucket.put(key, value);
  }
}, 60_000);

afterAll(async () => {
  await runtime?.dispose();
});

function visit(url: string, headers: Record<string, string> = {}): Promise<Response> {
  return runtime.dispatchFetch(url, { headers, redirect: 'manual' });
}

const policy = (response: Response) => response.headers.get('Content-Security-Policy');

describe('names one level below a project', () => {
  it.each([
    ['a name', 'https://x7k2.previews.example.app/page?a=1', 'x7k2.previews.example.app'],
    ['capitals', 'https://X7K2.Previews.Example.App/', 'x7k2.previews.example.app'],
    ['a port', 'https://x7k2.previews.example.app:8443/', 'x7k2.previews.example.app:8443'],
    [
      'punycode',
      'https://xn--bcher-kva.previews.example.app/',
      'xn--bcher-kva.previews.example.app',
    ],
    ['a reserved word', 'https://api.previews.example.app/', 'api.previews.example.app'],
    ['another project', 'https://plain.previews.example.app/', 'plain.previews.example.app'],
  ])('answers %s with the app and one routing read', async (_name, url, host) => {
    const response = await visit(url);

    expect(response.status).toBe(200);
    expect(new URL(response.headers.get('X-Url')!).host).toBe(host);
    expect(response.headers.get('X-Test-Keys')).toBe('previews');
    expect(policy(response)).toBeNull();
  });

  it.each([
    ['a project without the setting', 'x.plain.example.app'],
    ['an unknown project', 'x.nobody.example.app'],
    ['a reserved platform label', 'x.api.example.app'],
    ['a private preview', 'x.preview-abc.example.app'],
  ])('answers 404 for %s, like a project that does not exist', async (_name, host) => {
    const [response, missing] = await Promise.all([
      visit(`https://${host}/`),
      visit('https://nobody.example.app/'),
    ]);

    expect(response.status).toBe(404);
    expect(await response.text()).toBe(await missing.text());
    expect(response.headers.get('Cache-Control')).toBe(missing.headers.get('Cache-Control'));
    expect(response.headers.get('X-Test-Keys')?.split(' ')).toHaveLength(1);
    expect(policy(response)).toBe(ROUTER_POLICY);
    expect(policy(missing)).toBeNull();
  });

  it.each([
    'a.b.previews.example.app',
    'x.previews.example.app.',
    '-x.previews.example.app',
    'x_y.previews.example.app',
    'x..previews.example.app',
  ])('never reaches the app for %s', async (host) => {
    const response = await visit(`https://${host}/`);

    expect(response.status).toBe(404);
    expect(response.headers.get('X-Url')).toBeNull();
  });

  // A project can have the setting without a certificate, so its names must not work over HTTP.
  it.each([
    ['public', 'previews'],
    ['protected', 'guarded'],
    ['static', 'site'],
  ])('redirects HTTP to HTTPS on a %s project', async (_name, slug) => {
    const response = await visit(`http://x.${slug}.example.app/page?a=1`);

    expect(response.status).toBe(308);
    expect(response.headers.get('Location')).toBe(`https://x.${slug}.example.app/page?a=1`);
    expect(await response.text()).toBe('');
  });

  it("drops an identity a visitor sends, and doesn't count page views", async () => {
    const page = {
      'Void-Access-Email': 'admin@example.com',
      Accept: 'text/html',
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
    };
    const own = await visit('https://previews.example.app/home', page);
    const response = await visit('https://x.previews.example.app/home', page);

    expect(own.headers.get('X-Test-Writes')).toContain('row view');
    expect(response.headers.get('X-Test-Writes')).toContain('row plain');
    expect(response.headers.get('X-Email-Received')).toBe('none');
  });

  it('meters dynamic images on subdomains without sharing cached assets', async () => {
    for (const host of ['images.example.app', 'one.images.example.app', 'two.images.example.app']) {
      for (const [path, type] of [
        ['/og.png', 'ssr'],
        ['/logo.svg', 'static'],
      ]) {
        const response = await visit('https://' + host + path);
        expect(response.status).toBe(200);
        const writes = response.headers.get('X-Test-Writes');
        expect(writes?.split(',')).toContain(type);
        if (host !== 'images.example.app') {
          expect(writes).not.toMatch(/put|match|isr/);
        }
      }
    }
  });

  it.each([
    ['pages', 'previews', '/page'],
    ['fingerprinted files', 'previews', '/assets/app-1234.js'],
    ['files of a static site', 'site', '/logo.svg'],
    ['fingerprinted files of a static site', 'site', '/assets/app-1234.js'],
  ])(
    "don't use a shared cache for %s, which the project's own name does",
    async (_n, slug, path) => {
      const own = [
        await visit(`https://${slug}.example.app${path}`),
        await visit(`https://${slug}.example.app${path}`),
      ];
      expect(own.map((response) => response.headers.get('X-Test-Writes')).join()).toMatch(/put/);

      for (let visits = 0; visits < 2; visits += 1) {
        const response = await visit(`https://x.${slug}.example.app${path}`);
        expect(response.status).toBe(200);
        expect(response.headers.get('X-Test-Writes')).not.toMatch(/put|match|isr/);
      }
    },
  );
});

describe('content policy on those names', () => {
  it.each([
    ['a reserved path', 'x.previews.example.app/__void/x', 404],
    ['an encoded reserved path', 'x.previews.example.app/%5F%5Fvoid/x', 404],
    ['an app that throws', 'x.previews.example.app/unknown?test=throw', 500],
    ['an app that never answers', 'x.previews.example.app/?test=timeout', 503],
    ['a short text answer that stalls', 'x.previews.example.app/?test=stalled-text', 503],
    ['maintenance', 'x.previews.example.app/?test=maintenance', 503],
    ['a failed routing read', 'x.previews.example.app/?test=routing-error', 500],
    ['a broken routing record', 'x.broken.example.app/', 503],
    ['a protected project without a sign-in', 'x.guarded.example.app/', 403],
    ['a suspended project', 'x.suspended.example.app/', 429],
    ['a project over its limit', 'x.limited.example.app/', 429],
    ['a failed file read', 'x.ruled-site.example.app/logo.svg?test=file-error', 503],
    ['a deployment whose files are gone', 'x.missing-files.example.app/', 503],
  ])('comes from the router for %s', async (_name, url, status) => {
    const response = await visit(`https://${url}`);

    expect(response.status).toBe(status);
    expect(policy(response)).toBe(ROUTER_POLICY);
  });

  it("isn't added to what the app answers", async () => {
    expect(policy(await visit('https://x.previews.example.app/'))).toBeNull();
    expect(policy(await visit('https://x.previews.example.app/?test=own-policy'))).toBe(
      "default-src 'nonce-app'",
    );
    expect(policy(await visit('https://x.previews.example.app/?test=app-404'))).toBeNull();
    expect(policy(await visit('https://x.previews.example.app/?test=timeout-header'))).toBeNull();
    expect(policy(await visit('https://x.site.example.app/'))).toBeNull();
  });

  it("isn't added on the project's own name", async () => {
    for (const path of ['/__void/x', '/?test=maintenance', '/?test=timeout']) {
      const response = await visit(`https://previews.example.app${path}`);
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(policy(response)).toBeNull();
    }
    expect((await visit('https://previews.example.app/x?test=throw')).status).toBe(599);
  });

  // The guide tells authors that one rule covers every answer of the app, so none may be missing.
  it.each([
    ['a preview', 'ruled', '/', 200],
    ['a preview with a policy of its own', 'ruled', '/?test=own-policy', 200],
    ['an error page of the app', 'ruled', '/?test=app-500', 500],
    ['a redirect of the app', 'ruled', '/?test=app-redirect', 302],
    ['a file', 'ruled-site', '/logo.svg', 200],
    ['the home page', 'ruled-site', '/', 200],
    ['a fingerprinted file', 'ruled-site', '/assets/app-1234.js', 200],
    ['the 404 page', 'ruled-site', '/missing', 404],
    ['a Worker app file', 'ruled', '/assets/app-1234.js', 200],
    ['a 304', 'ruled', '/logo.svg?test=not-modified', 304],
    ['a 404', 'ruled', '/logo.svg?test=app-404', 404],
  ])('comes from a `/*` header rule for %s', async (_name, slug, path, status) => {
    const requests: Array<Record<string, string>> = [{}, { Cookie: 'a=1' }, { Range: 'bytes=0-1' }];
    for (const headers of requests) {
      const response = await visit(`https://x.${slug}.example.app${path}`, headers);
      expect(response.status).toBe(status);
      expect(policy(response)).toBe(FILE_POLICY);
    }
  });
});

describe('a project domain', () => {
  it.each([
    ['the domain', 'https://example-previews.dev/x?a=1', 'domain:example-previews.dev'],
    [
      'a name below it',
      'https://x7k2.example-previews.dev/x?a=1',
      'domain:x7k2.example-previews.dev domain:example-previews.dev',
    ],
    [
      'www',
      'https://www.example-previews.dev/',
      'domain:www.example-previews.dev domain:example-previews.dev',
    ],
  ])('serves the app on %s', async (_name, url, keys) => {
    const response = await visit(url);

    expect(response.status).toBe(200);
    expect(response.headers.get('X-Url')).toBe(url);
    expect(response.headers.get('X-Test-Keys')).toBe(keys);
    expect(policy(response)).toBeNull();
  });

  it.each([
    ['two levels below it', 'a.b.example-previews.dev'],
    ["a name below the project's other custom domain", 'x.www.example.com'],
    ['a name without the setting', 'x.example-quiet.dev'],
    ['an unknown domain', 'x.example.org'],
  ])('returns 404 for %s', async (_name, host) => {
    const response = await visit(`https://${host}/`);

    expect(response.status).toBe(404);
    expect(response.headers.get('X-Url')).toBeNull();
  });

  it('serves the domain itself without the setting', async () => {
    expect((await visit('https://example-quiet.dev/')).status).toBe(200);
  });

  it.each(['example-previews.dev', 'x7k2.example-previews.dev'])(
    'redirects HTTP to HTTPS on %s',
    async (host) => {
      const response = await visit(`http://${host}/page`);

      expect(response.status).toBe(308);
      expect(response.headers.get('Location')).toBe(`https://${host}/page`);
    },
  );

  it.each(['example-guarded.dev', 'x7k2.example-guarded.dev'])(
    'asks for a sign-in on %s of a protected project',
    async (host) => {
      const response = await visit(`https://${host}/`);

      expect(response.status).toBe(403);
      expect(response.headers.get('X-Url')).toBeNull();
    },
  );

  it.each(['/page', '/assets/app-1234.js', '/logo.svg'])(
    'keeps %s out of the edge cache, which the platform could not purge there',
    async (path) => {
      for (const host of ['example-previews.dev', 'x7k2.example-previews.dev']) {
        for (let visits = 0; visits < 2; visits += 1) {
          const response = await visit(`https://${host}${path}`);
          expect(response.status).toBe(200);
          const writes = response.headers.get('X-Test-Writes')?.split(',');
          expect(writes).not.toContain('put');
          expect(writes).not.toContain('match');
          if (host !== 'example-previews.dev') {
            expect(writes?.join()).not.toMatch(/isr/);
          }
        }
      }
    },
  );

  it.each([
    ['a reserved path', '/__void/x', 404],
    ['maintenance', '/?test=maintenance', 503],
    ['a failed routing read', '/?test=routing-error', 500],
    ['an app that throws', '/unknown?test=throw', 500],
  ])(
    "adds the router's policy to its own response on a subdomain: %s",
    async (_name, path, status) => {
      const response = await visit(`https://x7k2.example-previews.dev${path}`);

      expect(response.status).toBe(status);
      expect(policy(response)).toBe(ROUTER_POLICY);
    },
  );

  it.each(['example-waiting.dev', 'x7k2.example-waiting.dev'])(
    'returns the ID of this installation on %s, for any page to read',
    async (host) => {
      const response = await visit(`https://${host}${PROJECT_DOMAIN_CHECK_PATH}`);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        installationId: 'installation',
        hostname: 'example-waiting.dev',
      });
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
      expect(response.headers.get('Cache-Control')).toBe('no-store');
    },
  );

  it.each([
    'http://example-waiting.dev',
    'https://waiting.example.app',
    'https://x7k2.waiting.example.app',
    'https://www.example.com',
    'https://x.example.org',
  ])('says nothing of that kind on %s', async (origin) => {
    const response = await visit(`${origin}${PROJECT_DOMAIN_CHECK_PATH}`);

    expect(response.status).toBe(404);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it("doesn't change the router's responses on a custom domain", async () => {
    const response = await visit('https://www.example.com/__void/x');

    expect(response.status).toBe(404);
    expect(policy(response)).toBeNull();
  });
});

describe('the old subdomains of a project with a project domain', () => {
  it.each([
    ['a path and a query', 'https://x7k2.owned.example.app/cart?step=2', '/cart?step=2'],
    [
      'a path that looks like a host',
      'https://x7k2.owned.example.app//other.example/',
      '//other.example/',
    ],
    ['a port', 'https://x7k2.owned.example.app:8443/a', '/a'],
    ['a file', 'https://x7k2.owned.example.app/logo.svg', '/logo.svg'],
    ['a prerendered page', 'https://x7k2.owned.example.app/page', '/page'],
    ['an encoded path', 'https://x7k2.owned.example.app/a%2Fb%20c', '/a%2Fb%20c'],
  ])('redirect %s to the same subdomain of the project domain', async (_name, url, target) => {
    const response = await visit(url);

    expect(response.status).toBe(307);
    expect(response.headers.get('Location')).toBe(`https://x7k2.example-previews.dev${target}`);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('X-Url')).toBeNull();
    expect(policy(response)).toBe(ROUTER_POLICY);
    expect(response.headers.get('X-Test-Writes')).toContain('row plain');
  });

  it('redirect a POST and a WebSocket without the app', async () => {
    const post = await runtime.dispatchFetch('https://x7k2.owned.example.app/form', {
      method: 'POST',
      body: 'a=1',
      redirect: 'manual',
    });
    const socket = await visit('https://x7k2.owned.example.app/live', { Upgrade: 'websocket' });

    for (const response of [post, socket]) {
      expect(response.status).toBe(307);
      expect(response.headers.get('X-Url')).toBeNull();
    }
  });

  it("redirect before the app's own rules and headers", async () => {
    const response = await visit('https://x7k2.owned-ruled.example.app/');

    expect(response.headers.get('Location')).toBe('https://x7k2.example-previews.dev/');
    expect(policy(response)).toBe(ROUTER_POLICY);
  });

  it.each([
    ['without the setting', 'x7k2.quiet.example.app', 404],
    ['of a suspended project', 'x7k2.owned-suspended.example.app', 429],
    ['of a protected project without a sign-in', 'x7k2.owned-guarded.example.app', 403],
  ])('do not redirect %s', async (_name, host, status) => {
    const response = await visit(`https://${host}/`);

    expect(response.status).toBe(status);
    expect(response.headers.get('Location')).toBeNull();
  });

  it('serve the app until the domain passed the HTTPS check', async () => {
    for (const host of ['x7k2.waiting.example.app', 'x7k2.example-waiting.dev']) {
      const response = await visit(`https://${host}/cart`);

      expect(response.status).toBe(200);
      expect(response.headers.get('X-Url')).toBe(`https://${host}/cart`);
    }
    // They weren't served before the domain was assigned.
    const closed = await visit('https://x7k2.waiting-closed.example.app/cart');
    expect(closed.status).toBe(404);
    expect(closed.headers.get('Location')).toBeNull();
  });

  it("serve the app on the project's platform hostname", async () => {
    expect((await visit('https://owned.example.app/')).status).toBe(200);
  });
});

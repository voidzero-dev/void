import { Hono } from 'hono';
import type { MiddlewareHandler } from 'hono';
import { secureHeaders, NONCE } from 'hono/secure-headers';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vite-plus/test';
import { compileRouteTable } from '../../src/router/compile.ts';
import type { CompileOptions } from '../../src/router/compile.ts';
import type { ScanResult } from '../../src/router/scan.ts';
import { createCspMiddleware } from '../../src/runtime/csp/middleware.ts';
import type { CspMiddlewareOptions } from '../../src/runtime/csp/middleware.ts';
import type { CloudEnv } from '../../src/runtime/handler/index.ts';
import { requestLocal } from '../../src/runtime/request-local.ts';
import type { RequestLocal } from '../../src/runtime/request-local.ts';
import { openRequest } from '../../src/runtime/request-scope.ts';
import { createRoutingRuntime } from '../../src/runtime/routing/index.ts';
import type { RoutingContext } from '../../src/runtime/routing/index.ts';
import { markStaticAsset } from '../../src/runtime/routing/static-asset-marker.ts';

const HTML = '<!doctype html><title>page</title>';

/** The state an older Void keeps under the same key. */
type OlderCspState = { nonce: RequestLocal<string>; sent: RequestLocal<Set<string>> };

/** An app in the generated order: context and request middleware, the CSP step, then the app's. */
function createApp(
  options: Partial<CspMiddlewareOptions> = {},
  createStep: typeof createCspMiddleware = createCspMiddleware,
) {
  const app = new Hono<CloudEnv>();
  const routing = createRoutingRuntime(app as unknown as Hono, { nodeTarget: true });
  app.use(routing.contextMiddleware);
  app.use(routing.requestMiddleware);
  app.use(createStep({ config: true, ...options }));
  return app;
}

function request(app: Hono<CloudEnv>, path: string, init?: RequestInit): Promise<Response> {
  // Entry points open the request scope; withRuntimeEnv does it in a real app.
  return openRequest(
    () => Promise.resolve(app.fetch(new Request(`https://app.test${path}`, init))),
    true,
  );
}

function nonceOf(policy: string | null): string | undefined {
  return /'nonce-([^']+)'/.exec(policy ?? '')?.[1];
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('CSP step', () => {
  it('gives the page, secureHeadersNonce and the header one nonce per request', async () => {
    const app = createApp();
    app.get('/', (c) => c.html(`${HTML}<p>${c.get('secureHeadersNonce') as string}</p>`));
    const first = await request(app, '/');
    const policy = first.headers.get('content-security-policy');
    expect(await first.text()).toContain(`<p>${nonceOf(policy)}</p>`);
    const second = await request(app, '/');
    expect(nonceOf(second.headers.get('content-security-policy'))).not.toBe(nonceOf(policy));
  });

  it('keeps the nonce through a rewrite and sends the header once', async () => {
    const app = createApp();
    app.get('/old', (c) => (c as unknown as RoutingContext).rewrite('/new'));
    app.get('/new', (c) => c.html(`${HTML}<p>${c.get('secureHeadersNonce') as string}</p>`));
    const response = await request(app, '/old');
    const policy = response.headers.get('content-security-policy');
    expect(policy?.split(', ')).toHaveLength(1);
    expect(await response.text()).toContain(`<p>${nonceOf(policy)}</p>`);
  });

  // A dependency can bring an older Void, whose copy of this module has no `withoutPolicy`.
  it.each(['before', 'after'])(
    'shares the nonce with an older copy that loads %s this one',
    async (order) => {
      const key = Symbol.for('void.cspRequestState.v1');
      const shared = globalThis as unknown as Record<symbol, OlderCspState | undefined>;
      const loadOlderCopy = () =>
        (shared[key] ??= {
          nonce: requestLocal(() => 'older-copy'),
          sent: requestLocal(() => new Set<string>()),
        });
      const current = shared[key];
      onTestFinished(() => {
        shared[key] = current;
      });
      shared[key] = undefined;
      let older = order === 'before' ? loadOlderCopy() : undefined;
      vi.resetModules();
      const { createCspMiddleware: createStep } =
        await import('../../src/runtime/csp/middleware.ts');
      older ??= loadOlderCopy();

      const app = createApp({}, createStep);
      app.get('/', (c) => c.html(older.nonce.get()));
      app.get('/old', (c) => (c as unknown as RoutingContext).rewrite('/plain'));
      app.get('/plain', (c) => {
        c.set('csp', false);
        return c.html(HTML);
      });
      const page = await request(app, '/');
      const policy = page.headers.get('content-security-policy');
      expect(await page.text()).toBe(nonceOf(policy));
      for (const path of ['/plain', '/old']) {
        const plain = await request(app, path);
        expect(plain.headers.get('content-security-policy'), path).toBeNull();
      }
    },
  );

  it('sends the policy only on HTML', async () => {
    const app = createApp();
    app.get('/data', (c) => c.json({ ok: true }));
    const response = await request(app, '/data');
    expect(response.headers.get('content-security-policy')).toBeNull();
  });

  it("lets middleware read and replace this request's policy, or drop it", async () => {
    const app = createApp({ config: { reportOnly: true } });
    app.use('/embed/*', async (c, next) => {
      const csp = c.get('csp');
      if (csp) {
        c.set('csp', {
          ...csp,
          directives: { ...csp.directives, frameAncestors: ['https://partner.example'] },
        });
      }
      await next();
    });
    app.use('/plain', async (c, next) => {
      c.set('csp', false);
      await next();
    });
    app.get('*', (c) => c.html(HTML));

    const embed = await request(app, '/embed/video');
    expect(embed.headers.get('content-security-policy-report-only')).toContain(
      'frame-ancestors https://partner.example; report-uri',
    );
    // Middleware gets a copy: the next request starts from the config again.
    const page = await request(app, '/page');
    expect(page.headers.get('content-security-policy-report-only')).toContain(
      "frame-ancestors 'self'",
    );
    const plain = await request(app, '/plain');
    expect(plain.headers.get('content-security-policy-report-only')).toBeNull();
  });

  it('drops a source read at request time that would start another directive, with a warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const app = createApp();
    app.use(async (c, next) => {
      const csp = c.get('csp');
      if (csp) {
        c.set('csp', {
          ...csp,
          directives: { ...csp.directives, frameSrc: ['evil.example; script-src *'] },
        });
      }
      await next();
    });
    app.get('/', (c) => c.html(HTML));
    const policy = (await request(app, '/')).headers.get('content-security-policy');
    expect(policy).not.toContain('evil.example');
    expect(policy?.match(/script-src/g)).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Dropped "evil.example; script-src *"'),
    );
  });

  it('drops a report destination set at request time that would start another directive', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const app = createApp();
    app.use(async (c, next) => {
      const csp = c.get('csp');
      if (csp) {
        c.set('csp', { ...csp, report: '/r; script-src *' });
      }
      await next();
    });
    app.get('/', (c) => c.html(HTML));
    const policy = (await request(app, '/')).headers.get('content-security-policy');
    expect(policy).not.toContain('report-uri');
    expect(policy?.match(/script-src/g)).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Dropped "/r; script-src *"'));
  });

  it('appends to a policy the app sends itself, so browsers apply both', async () => {
    const app = createApp();
    app.use(async (c, next) => {
      await next();
      c.header('Content-Security-Policy', "frame-src 'none'");
    });
    app.get('/', (c) => c.html(HTML));
    const policy = (await request(app, '/')).headers.get('content-security-policy');
    expect(policy).toMatch(/^frame-src 'none', default-src 'self';/);
  });

  it("is an error in dev, and a warning in production, beside secureHeaders' own nonce policy", async () => {
    const secure = secureHeaders({ contentSecurityPolicy: { scriptSrc: ["'self'", NONCE] } });
    const dev = createApp({ dev: true });
    dev.use(secure);
    dev.get('/', (c) => c.html(HTML));
    dev.onError((error) => new Response(error.message, { status: 500 }));
    const failed = await request(dev, '/');
    expect(failed.status).toBe(500);
    expect(await failed.text()).toContain(
      "a second Content Security Policy built with the request's nonce",
    );

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const production = createApp();
    production.use(secure);
    production.get('/', (c) => c.html(`${HTML}<p>${c.get('secureHeadersNonce') as string}</p>`));
    const response = await request(production, '/');
    // secureHeaders' NONCE reuses Void's nonce, so both policies let the page run.
    const [own, voids] = response.headers.get('content-security-policy')?.split(', ') ?? [];
    expect(nonceOf(own ?? null)).toBe(nonceOf(voids ?? null));
    expect(await response.text()).toContain(`<p>${nonceOf(voids ?? null)}</p>`);
    await request(production, '/');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('is an error in dev, and a warning in production, when middleware sets its own nonce', async () => {
    // The guide's write-the-header-yourself middleware, left in place after turning on csp.
    const ownNonce: MiddlewareHandler<CloudEnv> = async (c, next) => {
      c.set('secureHeadersNonce', 'YXBwLW5vbmNl');
      c.header('Content-Security-Policy', "script-src 'nonce-YXBwLW5vbmNl'");
      await next();
    };
    const dev = createApp({ dev: true });
    dev.use(ownNonce);
    dev.get('/', (c) => c.html(HTML));
    dev.onError((error) => new Response(error.message, { status: 500 }));
    const failed = await request(dev, '/');
    expect(failed.status).toBe(500);
    expect(await failed.text()).toContain('Middleware replaced secureHeadersNonce');

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const production = createApp();
    production.use(ownNonce);
    production.get('/', (c) => c.html(HTML));
    expect((await request(production, '/')).status).toBe(200);
    await request(production, '/');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('Middleware replaced secureHeadersNonce');
  });

  it('sends no policy with a static file, even after later steps change its headers', async () => {
    const app = createApp();
    // As auth does for a request with any cookie, and a Set-Cookie rule or middleware may.
    app.use(async (c, next) => {
      await next();
      c.header('Cache-Control', 'private, no-store');
      c.header('Set-Cookie', 'seen=1', { append: true });
    });
    app.get('/static.html', (c) =>
      markStaticAsset(
        c,
        new Response('<!doctype html><script>document.title = "ran"</script>', {
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'public, max-age=60',
          },
        }),
      ),
    );
    const response = await request(app, '/static.html');
    expect(response.headers.get('set-cookie')).toBe('seen=1');
    expect(response.headers.get('content-security-policy')).toBeNull();
  });

  it.each([
    ['GET', 200],
    ['HEAD', 200],
    ['GET', 304],
  ])(
    'sends no policy when a rewrite answers with a static file (%s, %i)',
    async (method, status) => {
      const app = createApp();
      app.get('/dashboard', (c) => (c as unknown as RoutingContext).rewrite('/app'));
      app.get('/app', (c) => (c as unknown as RoutingContext).rewrite('/index.html'));
      app.get('/index.html', (c) =>
        markStaticAsset(
          c,
          new Response(method === 'GET' && status === 200 ? HTML : null, {
            status,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
        ),
      );
      const response = await request(app, '/dashboard', { method });
      expect(response.status).toBe(status);
      expect(response.headers.get('content-security-policy')).toBeNull();
    },
  );

  it('sends the policy when middleware answers a rewritten file with its own page', async () => {
    const app = createApp();
    app.use(async (c, next) => {
      await next();
      c.res = c.html(HTML);
    });
    app.get('/dashboard', (c) => (c as unknown as RoutingContext).rewrite('/index.html'));
    app.get('/index.html', (c) => markStaticAsset(c, new Response(HTML)));
    const response = await request(app, '/dashboard');
    expect(nonceOf(response.headers.get('content-security-policy'))).toBeDefined();
  });

  it('allows an app nonce on a path that sends csp: false', async () => {
    const app = createApp({ dev: true });
    app.use(async (c, next) => {
      if (c.req.path.startsWith('/legacy')) {
        c.set('csp', false);
        c.set('secureHeadersNonce', 'YXBwLW5vbmNl');
        c.header('Content-Security-Policy', "script-src 'nonce-YXBwLW5vbmNl'");
      }
      await next();
    });
    app.get('/legacy', (c) => c.html(HTML));
    app.onError((error) => new Response(error.message, { status: 500 }));
    const response = await request(app, '/legacy');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toBe("script-src 'nonce-YXBwLW5vbmNl'");
  });

  it('answers reports before app middleware, and only when report is true', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const body = JSON.stringify({
      'csp-report': { 'effective-directive': 'img-src', 'blocked-uri': 'https://i.example/a.png' },
    });
    const app = createApp();
    app.use(async () => new Response('signed out', { status: 401 }));
    const response = await request(app, '/_void/csp-report', { method: 'POST', body });
    expect(response.status).toBe(204);
    expect(warn).toHaveBeenCalledWith(
      'CSP report: img-src blocked https://i.example on an unknown page',
    );

    const own = createApp({ config: { report: '/collector' } });
    own.post('*', (c) => c.text('app route', 404));
    expect((await request(own, '/_void/csp-report', { method: 'POST', body })).status).toBe(404);
  });
});

describe('generated app', () => {
  const scan: ScanResult = {
    routes: [],
    middleware: [{ order: 1, filePath: '01.app.ts' }],
    jobs: [],
    queues: [],
    pages: { pages: [], layouts: [], namedLayouts: [] },
  };
  const options: CompileOptions = {
    runtimeEnvPath: '/void/_env',
    projectRoot: '/app',
    homeDir: '/home',
    reactRefresh: false,
    auth: null,
  };
  const compile = (extra: Partial<CompileOptions>) =>
    compileRouteTable(scan, '/routes', '/middleware', '/crons', '/queues', null, {
      ...options,
      ...extra,
    });

  it('mounts no CSP step, nonce or report route without csp', () => {
    expect(compile({})).not.toContain('Csp');
  });

  it('mounts the CSP step before routing rules and app middleware', () => {
    const code = compile({
      csp: { reportOnly: true },
      cspScriptHashes: ["'sha256-abc='"],
      redirectRules: [{ source: '/a', destination: '/b', status: 301 }],
    });
    expect(code).toContain(
      `app.use(__createCspMiddleware({"config":{"reportOnly":true},"dev":false,"pages":false,"scriptHashes":["'sha256-abc='"]}));`,
    );
    const step = code.indexOf('app.use(__createCspMiddleware(');
    expect(step).toBeGreaterThan(code.indexOf('app.use(__routingRuntime.requestMiddleware);'));
    expect(step).toBeLessThan(code.indexOf('app.use(middleware0);'));
  });
});

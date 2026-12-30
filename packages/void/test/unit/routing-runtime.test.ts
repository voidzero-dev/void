import { Hono } from 'hono';
import type { Context, MiddlewareHandler } from 'hono';
import { compress } from 'hono/compress';
import { setCookie } from 'hono/cookie';
import { etag } from 'hono/etag';
import { HTTPException } from 'hono/http-exception';
import { prettyJSON } from 'hono/pretty-json';
import { matchedRoutes } from 'hono/route';
import { appendTrailingSlash, trimTrailingSlash } from 'hono/trailing-slash';
import { describe, expect, it, vi } from 'vite-plus/test';
import { routeUrl } from 'void/routes';
import { PAGES_PROTOCOL_VERSION } from '../../../edge/src/pages-protocol.ts';
import { defer } from '../../src/pages/defer.ts';
import { ValidationError } from '../../src/pages/protocol.ts';
import { PAGES_PRERENDER_HEADER } from '../../src/pages/request-kind.ts';
import { decodePageData, serializePageData } from '../../src/pages/serialize.ts';
import { _validateEnvOnce, defineEnv, env } from '../../src/runtime/env/public.ts';
import { withRuntimeEnv } from '../../src/runtime/env/runtime.ts';
import {
  defineHandler,
  definePageAction,
  defineHead,
  defineMiddleware,
} from '../../src/runtime/handler/index.ts';
import type { CloudContext } from '../../src/runtime/handler/index.ts';
import { convertReturnValue } from '../../src/runtime/handler/response.ts';
import { createClientAssetTags, createManifestLoader } from '../../src/runtime/routing/assets.ts';
import type { ClientManifest, ManifestLoader } from '../../src/runtime/routing/assets.ts';
import { createErrorRenderer } from '../../src/runtime/routing/errors.ts';
import {
  createHttpRouteHandler,
  createModuleLoader,
  createRoutingRuntime,
  hasRuntimeCredential,
  isDirectoryDenial,
  isIntentionalNotFound,
  serveNodeRequest,
} from '../../src/runtime/routing/index.ts';
import type {
  RoutingContext,
  RoutingHeaderRule,
  RoutingRule,
  RoutingRuntime,
} from '../../src/runtime/routing/index.ts';
import {
  createAssetNotFound,
  createPageGetHandler,
  createPageMutationHandler,
  createPagesFallback,
  createPageRouteMarker,
  createSsrFallback,
  markRouteHandler,
} from '../../src/runtime/routing/pages.ts';
import { isPrerender } from '../../src/runtime/routing/prerender-context.ts';
import { markStaticAsset } from '../../src/runtime/routing/static-asset-marker.ts';
import {
  applyAssetCachePolicy,
  createAssetCachePolicy,
  createAssetFallback,
  createBindingFilter,
  createServerEnvLoader,
  createWorkerFetch,
  intentionalNotFoundRequests,
  loadServerEnvFirst,
  withForwardedProto,
} from '../../src/runtime/routing/worker.ts';
import type { RuntimeEnvironment } from '../../src/runtime/routing/worker.ts';
import type { StandardSchemaV1 } from '../../src/standard-schema.ts';

const context = { waitUntil() {}, passThroughOnException() {}, props: {} };
const wrap = <T>(_env: RuntimeEnvironment, callback: () => T): T => callback();

declare module 'void/routes' {
  interface RoutePathMap {
    '/typed-rewrite/:id': 'id';
  }
}

describe('typed HTTP execution', () => {
  it("keeps a raw Response's headers over ones middleware set before the handler", async () => {
    const app = new Hono();
    app.use(async (c, next) => {
      c.header('X-A', 'mw');
      await next();
    });
    app.get(
      '/raw',
      createHttpRouteHandler(
        async () => ({ GET: () => new Response('ok', { headers: { 'x-a': 'handler' } }) }),
        'GET',
      ),
    );
    const response = await app.request('/raw');
    expect(response.headers.get('x-a')).toBe('handler');
    await expect(response.text()).resolves.toBe('ok');
  });

  it('calls a handler on its route module', async () => {
    const app = new Hono();
    const routes = {
      GET: () => ({ ok: true }),
      POST(this: { GET: () => unknown }) {
        return this.GET();
      },
    };
    app.post(
      '/self',
      createHttpRouteHandler(async () => routes, 'POST'),
    );
    const response = await app.request('/self', { method: 'POST' });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
  });

  it.each([
    ['with its own `call` property', Object.assign(() => ({ ok: true }), { call: 'x' })],
    ['without `Function.prototype`', Object.setPrototypeOf(() => ({ ok: true }), null)],
    [
      'with its own `call` property after middleware',
      defineHandler(
        async (_c, next) => {
          await next();
        },
        Object.assign(() => ({ ok: true }), { call: 'x' }),
      ),
    ],
  ])('calls a handler %s', async (_name, handler) => {
    const app = new Hono();
    app.get(
      '/call',
      createHttpRouteHandler(async () => ({ GET: handler }), 'GET'),
    );
    const response = await app.request('/call');
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
  });

  it('calls a wrapper around an exported composed handler', async () => {
    const app = new Hono();
    const composed = defineHandler(
      async (_c, next) => {
        await next();
      },
      (c) => c.text('traced'),
    );
    const traced = new Proxy(composed, {
      apply(target, _thisArg, [c]: [CloudContext]) {
        c.header('Server-Timing', 'app;dur=1');
        return target(c);
      },
    });
    app.get(
      '/traced',
      createHttpRouteHandler(async () => ({ GET: traced }), 'GET'),
    );
    const response = await app.request('/traced');
    expect(response.headers.get('server-timing')).toBe('app;dur=1');
    await expect(response.text()).resolves.toBe('traced');
  });

  describe('applies c.status() and c.header() to a returned value', () => {
    const maintenance = (c: CloudContext) => {
      c.status(503);
      c.header('Retry-After', '120');
      return { message: 'Down for maintenance' };
    };
    it.each([
      ['a handler', defineHandler(maintenance)],
      [
        'a handler after middleware',
        defineHandler(async (_c, next) => {
          await next();
        }, maintenance),
      ],
      ['a validated handler', defineHandler.withValidator({})(maintenance)],
    ])('%s', async (_name, handler) => {
      const app = new Hono();
      app.get(
        '/maintenance',
        createHttpRouteHandler(async () => ({ GET: handler }), 'GET'),
      );
      const response = await app.request('/maintenance');
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('120');
      expect(response.headers.get('content-type')).toBe('application/json');
      await expect(response.json()).resolves.toEqual({ message: 'Down for maintenance' });
    });

    describe('a handler that calls another handler as a function', () => {
      const lookup = defineHandler.withValidator({})(() => ({ user: 1 }));
      const get = (GET: (c: CloudContext) => unknown, use?: MiddlewareHandler) => {
        const app = new Hono();
        if (use) {
          app.use(use);
        }
        app.get(
          '/',
          createHttpRouteHandler(async () => ({ GET }), 'GET'),
        );
        return app.request('/');
      };

      it('answers 204 after it drops the result', async () => {
        const response = await get(async (c) => {
          c.status(204);
          await lookup(c);
          return null;
        });
        expect(response.status).toBe(204);
      });

      it('sees the result without the status on c', async () => {
        const response = await get(async (c) => {
          c.status(404);
          const found = (await lookup(c)) as Response;
          return c.json({ ok: found.ok, status: found.status });
        });
        await expect(response.json()).resolves.toEqual({ ok: true, status: 200 });
      });

      it('sends a cookie once when it wraps the result again', async () => {
        const response = await get(
          async (c) => {
            const found = (await lookup(c)) as Response;
            return c.newResponse(found.body, found);
          },
          async (c, next) => {
            setCookie(c, 'sid', '1');
            await next();
          },
        );
        expect(response.headers.getSetCookie()).toEqual(['sid=1; Path=/']);
      });
    });

    const withPendingStatus = (value: null | undefined) => (c: CloudContext) => {
      // Hono's types reject an informational status, but plain JavaScript can set one.
      c.status(103);
      c.header('X-A', 'handler');
      return value;
    };
    it.each([null, undefined])('answers 204 for %s whatever the status on c', async (value) => {
      const handler = withPendingStatus(value);
      for (const GET of [
        defineHandler(handler),
        defineHandler(async (_c, next) => {
          await next();
        }, handler),
        defineHandler.withValidator({})(handler),
      ]) {
        const app = new Hono();
        app.get(
          '/empty',
          createHttpRouteHandler(async () => ({ GET }), 'GET'),
        );
        const response = await app.request('/empty');
        expect(response.status).toBe(204);
        expect(response.headers.get('x-a')).toBe('handler');
      }
    });

    it("answers with the value's Content-Type over one set on c", async () => {
      const app = new Hono();
      app.get(
        '/value',
        createHttpRouteHandler(
          async () => ({
            GET: defineHandler((c) => {
              c.header('Content-Type', 'text/plain');
              return { ok: true };
            }),
          }),
          'GET',
        ),
      );
      const response = await app.request('/value');
      expect(response.headers.get('content-type')).toBe('application/json');
    });

    it('answers 204 without the Content-Type of a handler called before', async () => {
      const app = new Hono();
      const lookup = defineHandler(
        async (_c, next) => {
          await next();
        },
        () => ({ ok: true }),
      );
      app.get(
        '/empty',
        createHttpRouteHandler(
          async () => ({
            GET: defineHandler(async (c) => {
              await lookup(c);
              return null;
            }),
          }),
          'GET',
        ),
      );
      const response = await app.request('/empty');
      expect(response.status).toBe(204);
      expect(response.headers.get('content-type')).toBeNull();
    });

    it('keeps 204 for null and text/html for a string', async () => {
      const app = new Hono();
      const respond = (value: string | null) =>
        createHttpRouteHandler(
          async () => ({
            GET: defineHandler((c) => {
              c.header('X-A', 'handler');
              return value;
            }),
          }),
          'GET',
        );
      app.get('/empty', respond(null));
      app.get('/html', respond('<p>hi</p>'));
      const empty = await app.request('/empty');
      expect(empty.status).toBe(204);
      expect(empty.headers.get('x-a')).toBe('handler');
      const html = await app.request('/html');
      expect(html.headers.get('content-type')).toBe('text/html; charset=utf-8');
      expect(html.headers.get('x-a')).toBe('handler');
      await expect(html.text()).resolves.toBe('<p>hi</p>');
    });

    it('keeps headers and cookies that middleware sets before next()', async () => {
      const app = new Hono();
      app.use(async (c, next) => {
        c.header('X-A', 'middleware');
        setCookie(c, 'session', 'abc');
        await next();
      });
      app.get(
        '/value',
        createHttpRouteHandler(async () => ({ GET: defineHandler(() => ({ ok: true })) }), 'GET'),
      );
      const response = await app.request('/value');
      expect(response.headers.get('x-a')).toBe('middleware');
      expect(response.headers.get('set-cookie')).toBe('session=abc; Path=/');
    });

    it.each([204, 304] as const)(
      'answers a body after c.status(%i) as c.json() does',
      async (status) => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
          const app = new Hono();
          app.get(
            '/value',
            createHttpRouteHandler(
              async () => ({
                GET: defineHandler((c) => {
                  c.status(status);
                  return { ok: true };
                }),
              }),
              'GET',
            ),
          );
          const lookup = defineHandler.withValidator({})(() => ({ ok: true }));
          const validated = defineHandler(async (c, next) => {
            c.status(status);
            await next();
          }, lookup);
          app.get(
            '/validated',
            createHttpRouteHandler(async () => ({ GET: validated as never }), 'GET'),
          );
          app.get('/json', (c) => {
            c.status(status);
            return c.json({ ok: true });
          });
          const value = await app.request('/value');
          expect(value.status).toBe(500);
          expect(value.status).toBe((await app.request('/json')).status);
          expect((await app.request('/validated')).status).toBe(500);
        } finally {
          log.mockRestore();
        }
      },
    );

    const answer = (GET: unknown, use?: MiddlewareHandler) => {
      const app = new Hono();
      if (use) {
        app.use(use);
      }
      app.get(
        '/',
        createHttpRouteHandler(async () => ({ GET: GET as (c: CloudContext) => unknown }), 'GET'),
      );
      return app.request('/');
    };

    it('keeps the status when handler middleware sets a header after next()', async () => {
      const response = await answer(
        defineHandler(
          async (c, next) => {
            await next();
            c.header('X-After', String(c.res.status));
          },
          defineHandler.withValidator({})(maintenance) as never,
        ),
      );
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('120');
      expect(response.headers.get('x-after')).toBe('503');
    });

    it('applies a status and one cookie that middleware sets before next()', async () => {
      const before: MiddlewareHandler = async (c, next) => {
        c.status(202);
        setCookie(c, 'sid', '1');
        await next();
      };
      for (const response of [
        await answer(() => ({ ok: true }), before),
        await answer(defineHandler(before, () => ({ ok: true }))),
      ]) {
        expect(response.status).toBe(202);
        expect(response.headers.getSetCookie()).toEqual(['sid=1; Path=/']);
      }
    });

    it('leaves the result of another handler as it is', async () => {
      const inner = defineHandler.withValidator({})(maintenance);
      const response = await answer((c: CloudContext) => inner(c));
      expect(response.status).toBe(200);
      expect(response.headers.get('retry-after')).toBeNull();
    });

    it.each([
      ['a validated handler', defineHandler.withValidator({})(maintenance)],
      ['a handler with middleware', defineHandler(async (_c, next) => next(), maintenance)],
    ])('calls a wrapper around %s that other middleware wraps', async (_name, inner) => {
      const guarded = new Proxy(inner, {
        apply: (_target, _thisArg, [c]: [CloudContext]) => c.text('denied', 403),
      });
      for (const GET of [
        defineHandler(async (_c, next) => next(), guarded as never),
        definePageAction(guarded, { reload: false }),
      ]) {
        const response = await answer(GET);
        expect(response.status).toBe(403);
      }
    });

    it('runs inner middleware again when outer middleware calls next() again', async () => {
      const response = await answer(
        defineHandler(
          async (_c, next) => {
            await next();
            await next();
          },
          defineHandler(async (c) => c.text('no', 401), maintenance) as never,
        ),
      );
      expect(response.status).toBe(401);
    });

    it.each([
      ['a value', () => ({ ok: true })],
      ['a Response', (c: CloudContext) => c.json({ ok: true })],
    ])('answers with %s when middleware does not await next()', async (_name, handler) => {
      const response = await answer(
        defineHandler(
          ((_c: CloudContext, next: () => Promise<void>) => {
            void next();
          }) as never,
          handler as () => unknown,
        ),
      );
      expect(response.headers.get('content-type')).toBe('application/json');
      await expect(response.json()).resolves.toEqual({ ok: true });
    });

    describe('waits as often as calling the handler does', () => {
      const wait: MiddlewareHandler = async (_c, next) => {
        await next();
      };
      const pass: MiddlewareHandler = (_c, next) => next();
      const drop = ((_c: CloudContext, next: () => Promise<void>) => {
        void next();
      }) as never;
      const validated = defineHandler.withValidator({})((c) => c.json({ ok: true })) as never;
      it.each([
        ['nested middleware', defineHandler(wait, drop, defineHandler(drop, validated) as never)],
        [
          'a page action',
          defineHandler(wait, drop, definePageAction(validated, { reload: false }) as never),
        ],
        [
          'a validated handler',
          defineHandler(
            wait,
            defineHandler(drop, defineHandler(pass, validated) as never) as never,
          ),
        ],
      ])('%s', async (_name, handler) => {
        const app = new Hono();
        app.get('/', async (c) => convertReturnValue(await handler(c as unknown as CloudContext)));
        const called = await app.request('/');
        const routed = await answer(handler);
        expect(await routed.text()).toBe(await called.text());
        expect([...routed.headers]).toEqual([...called.headers]);
      });
    });

    it('runs each level once per next() call, in order', async () => {
      const calls: Array<string> = [];
      const trace =
        (name: string, times = 1): MiddlewareHandler =>
        async (_c, next) => {
          calls.push(name);
          for (let i = 0; i < times; i++) {
            await next();
          }
          calls.push(`/${name}`);
        };
      const inner = defineHandler(trace('inner'), () => {
        calls.push('handler');
        return { ok: true };
      });
      await answer(defineHandler(trace('outer', 2), inner as never));
      const once = ['inner', 'handler', '/inner'];
      expect(calls).toEqual(['outer', ...once, ...once, '/outer']);
    });

    it("keeps a returned Response's headers over ones set on c in a composed handler", async () => {
      const response = await answer(
        defineHandler(
          async (_c, next) => next(),
          (c) => {
            c.header('X-A', 'context');
            return new Response('ok', { headers: { 'X-A': 'response' } });
          },
        ),
      );
      expect(response.headers.get('x-a')).toBe('response');
    });

    it('leaves the response of a handler that a validated handler calls before it returns null', async () => {
      const called = defineHandler(
        async (_c, next) => next(),
        () => ({ called: true }),
      );
      const response = await answer(
        defineHandler.withValidator({})(async (c) => {
          await called(c);
          return null;
        }),
        async (_c, next) => next(),
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ called: true });
    });

    it('answers 500 for a value that JSON cannot represent', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        expect((await answer(() => () => {})).status).toBe(500);
      } finally {
        log.mockRestore();
      }
    });

    it('serializes a value once', async () => {
      const toJSON = vi.fn(() => ({ ok: true }));
      await answer(() => ({ toJSON }));
      expect(toJSON).toHaveBeenCalledTimes(1);
    });

    it('leaves the answer of middleware that does not call next()', async () => {
      const response = await answer(defineHandler(async (c) => c.text('no', 401), maintenance));
      expect(response.status).toBe(401);
      expect(response.headers.get('retry-after')).toBeNull();
    });
  });

  it('keeps directory denials out of the native asset fallback', async () => {
    const app = new Hono();
    const routing = createRoutingRuntime(app);
    app.use(routing.contextMiddleware);
    app.notFound(routing.trackNotFound());
    app.get(
      '/private',
      routing.directoryMiddleware(
        [['_middleware.ts', (c) => c.text('hidden', 404)]],
        (c) => c.text('private'),
        (c) => c.text('not found', 404),
      ),
    );
    const files = vi.fn(async () => new Response('same-path asset'));
    const env = { ASSETS: { fetch: files } };
    const assets = createAssetFallback();
    const read = async (path: string, method: string) => {
      const request = new Request(`https://app.test${path}`, { method });
      return assets(request, env, await app.fetch(request, env));
    };
    const denial = await read('/private', 'GET');
    expect(denial.status).toBe(404);
    expect(await denial.text()).toBe('hidden');
    expect((await read('/private', 'HEAD')).status).toBe(404);
    expect(files).not.toHaveBeenCalled();
    expect(await (await read('/missing', 'GET')).text()).toBe('same-path asset');
  });

  it.each([
    ['a managed SPA', { managedDispatch: true }],
    ['the Node dev server', { nodeTarget: true }],
    ['a native Worker', {}],
  ])('keeps the 404 of a returned value out of the file fallback of %s', async (_name, options) => {
    const app = new Hono();
    const routing = createRoutingRuntime(app, options);
    app.use(routing.contextMiddleware);
    if (!('managedDispatch' in options || 'nodeTarget' in options)) {
      app.notFound(routing.trackNotFound());
    }
    app.use('/compressed', compress({ threshold: 0 }));
    app.use('/cloned', async (c, next) => {
      await next();
      c.res = c.res.clone();
      c.header('x-after', 'yes');
    });
    app.use('/wrapped', async (c, next) => {
      await next();
      c.res = c.json({ data: await c.res.json() }, c.res.status as 404);
      c.header('x-route', 'yes');
    });
    app.use('/retried', async (c, next) => {
      await next();
      c.res = undefined;
      c.res = await (c as unknown as CloudContext).rewrite('/unknown');
    });
    app.use('/retried-rebuilt', async (c, next) => {
      await next();
      c.res = undefined;
      c.res = await (c as unknown as CloudContext).rewrite('/unknown');
      c.res = new Response(c.res.body, c.res);
    });
    app.use('/new-request', async (c, next) => {
      c.req.raw = new Request(c.req.raw);
      await next();
    });
    app.use('/rewritten', (c) => (c as unknown as CloudContext).rewrite('/plain'));
    app.use('/rebuilt', async (c, next) => {
      await next();
      c.res = new Response(c.res.body, c.res);
    });
    app.use('/rewritten-new-request', async (c, next) => {
      c.req.raw = new Request(c.req.raw);
      await next();
    });
    for (const path of ['/rebuilt', '/rewritten-new-request']) {
      app.get(path, (c) => (c as unknown as CloudContext).rewrite('/plain'));
    }
    app.use('/dropped', async (c, next) => {
      await (c as unknown as CloudContext).rewrite('/plain');
      await next();
    });
    const missing = createHttpRouteHandler(
      async () => ({
        GET: (c: CloudContext) => {
          c.status(404);
          c.header('x-route', 'yes');
          return { missing: true };
        },
      }),
      'GET',
    );
    for (const path of [
      '/plain',
      '/compressed',
      '/cloned',
      '/wrapped',
      '/new-request',
      '/retried',
      '/retried-rebuilt',
    ]) {
      app.get(path, missing);
    }
    app.get(
      '/guarded',
      routing.directoryMiddleware([['_middleware.ts', (_c, next) => next()]], missing, (c) =>
        c.text('not found', 404),
      ),
    );
    const files = vi.fn(async () => new Response('file'));
    const assets = createAssetFallback({ serveSpaFallback: true });
    const read = async (path: string, method = 'GET') => {
      const request = new Request(`https://app.test${path}`, {
        method,
        headers: { 'Accept-Encoding': 'gzip' },
      });
      const env = { ASSETS: { fetch: files } };
      const response = await assets(request, env, await app.fetch(request, env, {} as never));
      return { response, kept: isIntentionalNotFound(request) };
    };
    for (const path of [
      '/plain',
      '/compressed',
      '/cloned',
      '/wrapped',
      '/new-request',
      '/rewritten',
      '/rebuilt',
      '/rewritten-new-request',
      '/guarded',
    ]) {
      for (const method of ['GET', 'HEAD']) {
        const { response, kept } = await read(path, method);
        expect(response.status, `${method} ${path}`).toBe(404);
        expect(response.headers.get('x-route'), `${method} ${path}`).toBe('yes');
        expect(kept, `${method} ${path}`).toBe(true);
      }
    }
    expect(await (await read('/plain')).response.json()).toEqual({ missing: true });
    expect(files).not.toHaveBeenCalled();
    for (const path of ['/dropped', '/retried', '/unknown']) {
      const { response, kept } = await read(path);
      expect(await response.text(), path).toBe('file');
      expect(kept, path).toBe(false);
    }
    // A native Worker keeps any 404 without a body that middleware rebuilds.
    if ('managedDispatch' in options || 'nodeTarget' in options) {
      expect((await read('/retried-rebuilt', 'HEAD')).kept).toBe(false);
    }
  });

  describe.each([
    ['a managed SPA', { managedDispatch: true }],
    ['the Node dev server', { nodeTarget: true }],
    ['a native Worker', {}],
  ])('a returned 404 and c.rewrite() in %s', (_name, options) => {
    const setup = () => {
      const app = new Hono();
      const routing = createRoutingRuntime(app, options);
      app.use(routing.contextMiddleware);
      if (!('managedDispatch' in options || 'nodeTarget' in options)) {
        app.notFound(routing.trackNotFound());
      }
      const read = async (path: string) => {
        const request = new Request(`https://app.test${path}`);
        const env = { ASSETS: { fetch: async () => new Response('file') } };
        const response = await createAssetFallback({ serveSpaFallback: true })(
          request,
          env,
          await app.fetch(request, env, {} as never),
        );
        return {
          status: response.status,
          body: await response.text(),
          kept: isIntentionalNotFound(request),
        };
      };
      return { app, routing, read };
    };
    const missing = createHttpRouteHandler(
      async () => ({
        GET: (c: CloudContext) => {
          c.status(404);
          return { missing: true };
        },
      }),
      'GET',
    );

    it('keeps the 404 when middleware on both sides of the rewrite replaces it', async () => {
      const { app, routing, read } = setup();
      app.use('/alias', prettyJSON());
      app.get('/alias', (c) => (c as unknown as CloudContext).rewrite('/dir/missing'));
      app.get(
        '/dir/missing',
        routing.directoryMiddleware([['dir/_middleware.ts', prettyJSON()]], missing, (c) =>
          c.text('not found', 404),
        ),
      );
      expect(await read('/alias?pretty')).toEqual({
        status: 404,
        body: JSON.stringify({ missing: true }, null, 2),
        kept: true,
      });
    });

    it.each(['direct', 'clone', 'body', 'pretty'])(
      'keeps a saved %s response after a fallback rewrite misses',
      async (kind) => {
        const { app, read } = setup();
        app.use('/saved', async (c, next) => {
          await next();
          const original =
            kind === 'clone'
              ? c.res.clone()
              : kind === 'body'
                ? new Response(c.res.body, c.res)
                : c.res;
          c.res = await (c as unknown as CloudContext).rewrite('/none');
          if (c.res.status === 404) {
            c.res = original;
          }
        });
        if (kind === 'pretty') {
          app.use('/saved', prettyJSON());
        }
        app.get('/saved', missing);
        const { status, body, kept } = await read('/saved?pretty');
        expect({ status, kept }).toEqual({ status: 404, kept: true });
        expect(JSON.parse(body)).toEqual({ missing: true });
      },
    );

    // No directory middleware here, because it makes the runtime track every rewritten 404.
    it('serves the file for a miss that middleware saved before the route ran', async () => {
      const { app, read } = setup();
      app.use('/saved', async (c, next) => {
        const fallback = await (c as unknown as CloudContext).rewrite('/none');
        await next();
        c.res = fallback;
      });
      app.get('/saved', missing);
      expect(await read('/saved')).toEqual({ status: 200, body: 'file', kept: false });
    });
  });

  it('keeps a reused bodyless denial from accumulating clone wrappers', async () => {
    const app = new Hono();
    const routing = createRoutingRuntime(app);
    const denial = new Response(null, { status: 404 });
    app.use(routing.contextMiddleware);
    app.use(async (c, next) => {
      await next();
      c.res = c.res.clone();
    });
    app.get(
      '/private',
      routing.directoryMiddleware(
        [['_middleware.ts', () => denial]],
        (c) => c.text('private'),
        (c) => c.text('not found', 404),
      ),
    );
    const request = async () => {
      const req = new Request('https://app.test/private');
      const response = await app.fetch(req);
      expect(response.status).toBe(404);
      expect(response.body).toBeNull();
      expect(isDirectoryDenial(req)).toBe(true);
    };
    await request();
    const clone = Object.getOwnPropertyDescriptor(denial, 'clone');
    await Promise.all(Array.from({ length: 4 }, request));
    expect(Object.getOwnPropertyDescriptor(denial, 'clone')).toEqual(clone);
  });

  it.each([undefined, 301, 303, 307, 308] as const)(
    'redirects typed destinations with status %s',
    async (status) => {
      const app = new Hono();
      const runtime = createRoutingRuntime(app, { nodeTarget: true });
      app.use(runtime.contextMiddleware);
      const destination = routeUrl('/typed-rewrite/:id', {
        params: { id: 'a/b' },
        query: { tab: 'activity' },
        hash: 'details',
      });
      app.get(
        '/redirect',
        createHttpRouteHandler(
          async () => ({
            GET: defineHandler((c) => c.redirect(destination, status)),
          }),
          'GET',
        ),
      );
      const response = await app.fetch(new Request('https://app.test/redirect'));
      expect(response.status).toBe(status ?? 302);
      expect(response.headers.get('Location')).toBe('/typed-rewrite/a%2Fb?tab=activity#details');
    },
  );

  it('rewrites typed destinations with encoded params and a query string', async () => {
    const app = new Hono();
    const runtime = createRoutingRuntime(app, { nodeTarget: true });
    app.use(runtime.contextMiddleware);
    app.get('/old', (c) =>
      c.rewrite({
        pathname: '/typed-rewrite/:id',
        params: { id: 'a/b' },
        query: { tab: 'activity' },
      }),
    );
    app.get('/typed-rewrite/:id', (c) =>
      c.json({
        id: c.req.param('id'),
        tab: c.req.query('tab'),
        original: c.originalUrl()?.pathname,
      }),
    );
    const response = await app.fetch(new Request('https://app.test/old'));
    expect(await response.json()).toEqual({ id: 'a/b', tab: 'activity', original: '/old' });
  });

  it('answers request-kind checks only in page loaders', async () => {
    const app = new Hono();
    const runtime = createRoutingRuntime(app, { nodeTarget: true });
    app.use(runtime.contextMiddleware);
    app.get('/api/kind', (c) => c.json({ nav: c.isClientNavigation(), pre: c.isPrefetch() }));
    const response = await app.fetch(
      new Request('https://app.test/api/kind', {
        headers: { 'X-VoidPages': 'true', Purpose: 'prefetch' },
      }),
    );
    expect(await response.json()).toEqual({ nav: false, pre: false });
    expect(response.headers.has('Vary')).toBe(false);
  });

  it('caches successful production loads, retries rejected loads and refreshes dev loads', async () => {
    let count = 0;
    const load = createModuleLoader(async () => {
      if (++count === 1) {
        throw new Error('load failed');
      }
      return { count };
    });
    await expect(load()).rejects.toThrow('load failed');
    expect(await load()).toEqual({ count: 2 });
    expect(await load()).toEqual({ count: 2 });
    const devLoad = createModuleLoader(async () => ++count, false);
    expect(await devLoad()).toBe(3);
    expect(await devLoad()).toBe(4);
  });
  it('invokes the selected lazy export and converts its real return value', async () => {
    const app = new Hono();
    app.get(
      '/route',
      createHttpRouteHandler(async () => ({ GET: (c) => ({ url: c.req.path }) }), 'GET'),
    );
    app.post(
      '/route',
      createHttpRouteHandler(async () => ({ POST: () => undefined }), 'POST'),
    );
    expect(await (await app.fetch(new Request('https://app.test/route'))).json()).toEqual({
      url: '/route',
    });
    expect(
      (await app.fetch(new Request('https://app.test/route', { method: 'POST' }))).status,
    ).toBe(204);
  });
  it('isolates request context for overlapping asynchronous requests', async () => {
    const app = new Hono();
    const runtime = createRoutingRuntime(app, { nodeTarget: true });
    app.use(runtime.requestMiddleware);
    app.get('/:id', async (c) => {
      await Promise.resolve();
      return c.text(runtime.requestContext.getStore()!.request.url);
    });
    const responses = await Promise.all(
      ['/one', '/two'].map((path) => app.fetch(new Request('https://app.test' + path))),
    );
    expect(await Promise.all(responses.map((response) => response.text()))).toEqual([
      'https://app.test/one',
      'https://app.test/two',
    ]);
    expect(runtime.requestContext.getStore()).toBeUndefined();
  });
  it('applies the first matching host rule, capture substitution, query merge and dev traces', async () => {
    const app = new Hono();
    const runtime = createRoutingRuntime(app, { nodeTarget: true, dev: true });
    app.use(runtime.contextMiddleware);
    app.use(
      runtime.routingMiddleware([
        { source: '/old/:id', destination: '/wrong', status: 301, host: 'other.test' },
        { source: '/old/:id', destination: '/new/:id?set=1', status: 301, origin: 'config' },
        { source: '/old/:id', destination: '/last', status: 302 },
      ]),
    );
    const response = await app.fetch(new Request('https://app.test/old/42?set=override&keep=1'));
    expect(response.headers.get('location')).toBe('/new/42?set=1&keep=1');
    expect(response.headers.get('X-Void-Routing')).toBe(
      'redirect[/old/:id] -> /new/42?set=1 301 (config)',
    );
  });
  it('keeps catch-all redirects on the same site when the capture starts with a slash', async () => {
    const app = new Hono();
    const runtime = createRoutingRuntime(app, { nodeTarget: true });
    app.use(runtime.contextMiddleware);
    app.use(runtime.routingMiddleware([{ source: '/en/*', destination: '/:splat', status: 301 }]));
    const response = await app.fetch(new Request('https://app.test/en//evil.com'));
    expect(response.status).toBe(301);
    expect(response.headers.get('location')).toBe('/evil.com');
  });
  describe('code redirects and routing.redirects', () => {
    function redirectApp(setup: (app: Hono, runtime: RoutingRuntime) => void): Hono {
      const app = new Hono();
      const runtime = createRoutingRuntime(app, { nodeTarget: true });
      app.use(runtime.contextMiddleware);
      setup(app, runtime);
      return app;
    }

    it.each([
      ['/sign-in?redirectTo=/notes', '/notes', '/notes'],
      ['/notes?x=1', '/sign-in?redirectTo=%2Fnotes', '/sign-in?redirectTo=%2Fnotes'],
      ['/notes?x=1&y=2', '/notes#saved', '/notes#saved'],
      ['/old?x=1&y=2', 'https://example.com/next?ok=1', 'https://example.com/next?ok=1'],
      ['/old?x=1&y=2', '//partner.example.com/landing', '//partner.example.com/landing'],
    ])('c.redirect from %s to %s sends %s', async (requestPath, destination, location) => {
      const app = redirectApp((app) => {
        app.get('/*', (c) => c.redirect(destination));
      });
      const response = await app.fetch(new Request('https://app.test' + requestPath));
      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe(location);
    });

    it('does not carry redirectTo out of a page loader', async () => {
      const app = redirectApp((app) => {
        app.get(
          '/sign-in',
          createPageGetHandler({
            componentId: 'sign-in',
            render: async () => '<html></html>',
            assets: async () => ({ css: '', body: '', preloads: '' }),
            headConfig: undefined,
            renderOptions: { renderMode: 'server' },
            load: async () => ({ loader: (c: CloudContext) => c.redirect('/notes') }),
          }),
        );
      });
      const response = await app.fetch(new Request('https://app.test/sign-in?redirectTo=/notes'));
      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe('/notes');
    });

    it('does not carry a single action query into c.redirect()', async () => {
      const app = redirectApp((app) => {
        app.post(
          '/single',
          createPageMutationHandler({
            componentId: 'page',
            render: async () => '<html></html>',
            assets: async () => ({ css: '', body: '', preloads: '' }),
            headConfig: undefined,
            renderOptions: { renderMode: 'server' },
            load: async () => ({ action: (c: CloudContext) => c.redirect('/done') }),
          }),
        );
      });
      const response = await app.fetch(
        new Request('https://app.test/single?page=2', { method: 'POST' }),
      );
      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe('/done');
    });

    it('does not leak a request token through middleware', async () => {
      const app = redirectApp((app) => {
        app.use('/any', async (c) => c.redirect('/banned'));
        app.get('/any', (c) => c.text('ok'));
      });
      const response = await app.fetch(new Request('https://app.test/any?token=abc'));
      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe('/banned');
    });

    it('does not append the request query to a routeUrl redirect', async () => {
      const destination = routeUrl('/typed-rewrite/:id', {
        params: { id: 'a/b' },
        query: { tab: 'activity' },
        hash: 'details',
      });
      const app = redirectApp((app) => {
        app.get('/redirect', (c) => c.redirect(destination));
      });
      const response = await app.fetch(new Request('https://app.test/redirect?extra=1'));
      expect(response.headers.get('location')).toBe('/typed-rewrite/a%2Fb?tab=activity#details');
    });

    it.each([
      ['/old?redirectTo=/notes', '/new', '/new?redirectTo=/notes'],
      ['/old?token=abc&keep=1', '/new?ref=1', '/new?ref=1&token=abc&keep=1'],
      ['/old?token=abc', '/new?', '/new'],
      ['/old?utm=x', '/new#faq', '/new?utm=x#faq'],
    ])('a routing redirect from %s to %s sends %s', async (requestPath, destination, location) => {
      const app = redirectApp((app, runtime) => {
        app.use(runtime.routingMiddleware([{ source: '/old', destination, status: 302 }]));
      });
      const response = await app.fetch(new Request('https://app.test' + requestPath));
      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe(location);
    });
  });
  it.each([true, false])('gates dynamic rewrite tracing on dev=%s', async (dev) => {
    const app = new Hono();
    const runtime = createRoutingRuntime(app, { nodeTarget: true, dev });
    app.use(runtime.contextMiddleware);
    app.use(runtime.routingMiddleware([]));
    app.get('/old', (c) => (c as RoutingContext).rewrite('/new'));
    app.get('/new', (c) => c.text('rewritten'));
    const response = await app.fetch(new Request('https://app.test/old'));
    expect(await response.text()).toBe('rewritten');
    expect(response.headers.get('X-Void-Routing')).toBe(
      dev ? 'c.rewrite -> /new (middleware)' : null,
    );
  });
  it('preserves a plain SVG route’s cache header in dev', async () => {
    const app = new Hono();
    const runtime = createRoutingRuntime(app, { nodeTarget: true, dev: true });
    app.use(runtime.headerMiddleware([]));
    app.get(
      '/logo.svg',
      () =>
        new Response('<svg/>', {
          headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=60' },
        }),
    );
    expect((await app.request('/logo.svg')).headers.get('cache-control')).toBe(
      'public, max-age=60',
    );
  });

  it('applies explicit cache header rules to images in dev', async () => {
    const app = new Hono();
    const runtime = createRoutingRuntime(app, { nodeTarget: true, dev: true });
    app.use(
      runtime.headerMiddleware([
        { pattern: '/*', headers: [['Cache-Control', 'public, max-age=60']] },
      ]),
    );
    app.get('/image', () => new Response('image', { headers: { 'Content-Type': 'image/png' } }));
    expect((await app.request('/image')).headers.get('cache-control')).toBe('public, max-age=60');
  });

  it('preserves static image and non-image cache policies in dev', async () => {
    const app = new Hono();
    const runtime = createRoutingRuntime(app, { nodeTarget: true, dev: true });
    app.use(runtime.headerMiddleware([]));
    const policy = 'public, max-age=31536000, immutable';
    app.get('/static.png', (c) =>
      markStaticAsset(
        c,
        new Response('image', {
          headers: { 'Content-Type': 'image/png', 'Cache-Control': policy },
        }),
      ),
    );
    app.get(
      '/text',
      () =>
        new Response('text', {
          headers: { 'Content-Type': 'text/plain', 'Cache-Control': policy },
        }),
    );
    expect((await app.request('/static.png')).headers.get('cache-control')).toBe(policy);
    expect((await app.request('/text')).headers.get('cache-control')).toBe(policy);
  });

  it.each([200, 404])(
    'overrides an existing response header with the last matching rule on %s',
    async (status) => {
      const app = new Hono();
      const runtime = createRoutingRuntime(app, { nodeTarget: true });
      app.use(
        runtime.headerMiddleware([
          { pattern: '/assets/*', headers: [['Cache-Control', 'no-cache']] },
          {
            pattern: '/assets/*',
            headers: [['Cache-Control', 'public, max-age=31536000, immutable']],
          },
        ]),
      );
      app.get(
        '/assets/app.css',
        () =>
          new Response('body{}', {
            status,
            headers: {
              'Content-Type': 'text/css',
              'Cache-Control': 'public, max-age=0, must-revalidate',
            },
          }),
      );
      const response = await app.request('https://app.test/assets/app.css');
      expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      expect(response.status).toBe(status);
      expect(response.headers.get('content-type')).toBe('text/css');
      expect(await response.text()).toBe('body{}');
    },
  );
  it('updates immutable response headers and preserves unrelated cookies and metadata', async () => {
    const app = new Hono();
    const runtime = createRoutingRuntime(app, { nodeTarget: true });
    app.use(
      runtime.headerMiddleware([
        {
          pattern: '/assets/*',
          headers: [
            ['Location', '/new'],
            ['X-Robots-Tag', 'noindex'],
          ],
        },
      ]),
    );
    app.get('/assets/redirect', () => Response.redirect('https://old.test/', 302));
    app.get('/assets/cookies', () => {
      const headers = new Headers({ 'Content-Type': 'text/css' });
      headers.append('Set-Cookie', 'one=1; Path=/');
      headers.append('Set-Cookie', 'two=2; Path=/');
      return new Response('body{}', { status: 202, statusText: 'Queued', headers });
    });
    app.get(
      '/other',
      () => new Response('other', { headers: { 'Cache-Control': 'private, no-store' } }),
    );
    const redirect = await app.request('https://app.test/assets/redirect');
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get('location')).toBe('/new');
    const response = await app.request('https://app.test/assets/cookies');
    expect(response.status).toBe(202);
    expect(response.statusText).toBe('Queued');
    expect(response.headers.get('content-type')).toBe('text/css');
    expect(response.headers.get('x-robots-tag')).toBe('noindex');
    expect(response.headers.getSetCookie()).toEqual(['one=1; Path=/', 'two=2; Path=/']);
    expect(await response.text()).toBe('body{}');
    const other = await app.request('https://app.test/other');
    expect(other.headers.get('cache-control')).toBe('private, no-store');
    expect(other.headers.has('x-robots-tag')).toBe(false);
  });
  it('adds a Set-Cookie rule next to the response cookies', async () => {
    const app = new Hono();
    const runtime = createRoutingRuntime(app, { nodeTarget: true });
    app.use(
      runtime.headerMiddleware([{ pattern: '/*', headers: [['Set-Cookie', 'consent=1; Path=/']] }]),
    );
    app.get('/sign-in', (c) => {
      c.header('Set-Cookie', 'session=abc; Path=/; HttpOnly', { append: true });
      return c.text('ok');
    });
    const response = await app.request('https://app.test/sign-in');
    expect(response.headers.getSetCookie()).toEqual([
      'session=abc; Path=/; HttpOnly',
      'consent=1; Path=/',
    ]);
  });
  it('uses the last matching Set-Cookie rule value', async () => {
    const app = new Hono();
    const runtime = createRoutingRuntime(app, { nodeTarget: true });
    app.use(runtime.contextMiddleware);
    app.use(
      runtime.headerMiddleware(
        ['theme=light; Path=/', 'theme=dark; Path=/', 'theme=light; Path=/'].map(
          (cookie): RoutingHeaderRule => ({ pattern: '/*', headers: [['Set-Cookie', cookie]] }),
        ),
      ),
    );
    app.get('/old', (c) => (c as RoutingContext).rewrite('/new'));
    app.get('/new', (c) => c.text('new'));
    for (const path of ['/new', '/old']) {
      const response = await app.request(`https://app.test${path}`);
      expect(response.headers.getSetCookie()).toEqual(['theme=light; Path=/']);
    }
  });
  it('ends with the source rule cookie after a rewrite', async () => {
    const app = new Hono();
    const runtime = createRoutingRuntime(app, { nodeTarget: true });
    app.use(runtime.contextMiddleware);
    app.use(
      runtime.headerMiddleware([
        { pattern: '/new', headers: [['Set-Cookie', 'theme=dark; Path=/']] },
        { pattern: '/old', headers: [['Set-Cookie', 'theme=light; Path=/']] },
      ]),
    );
    app.get('/old', (c) => (c as RoutingContext).rewrite('/new'));
    app.get('/new', (c) => c.text('new', 200, { 'set-cookie': 'theme=light; Path=/' }));
    const response = await app.request('https://app.test/old');
    expect(response.headers.getSetCookie().at(-1)).toBe('theme=light; Path=/');
  });
  it('adds a Set-Cookie rule once when a rewrite source and destination both match', async () => {
    const app = new Hono();
    const runtime = createRoutingRuntime(app, { nodeTarget: true });
    app.use(runtime.contextMiddleware);
    app.use(
      runtime.headerMiddleware([{ pattern: '/*', headers: [['Set-Cookie', 'consent=1; Path=/']] }]),
    );
    app.get('/old', (c) => (c as RoutingContext).rewrite('/new'));
    app.get('/new', (c) => c.text('new'));
    const response = await app.request('https://app.test/old');
    expect(response.headers.getSetCookie()).toEqual(['consent=1; Path=/']);
  });
  it('does not give a fallback page the rules of the missing path', async () => {
    const app = new Hono();
    const runtime = createRoutingRuntime(app, { nodeTarget: true });
    app.use(runtime.contextMiddleware);
    app.use(
      runtime.headerMiddleware([
        {
          pattern: '/assets/*',
          headers: [['Cache-Control', 'public, max-age=31536000, immutable']],
        },
      ]),
    );
    app.get(
      '/index.html',
      (c) => new Response('<html></html>', { headers: { 'Cache-Control': 'no-cache' } }),
    );
    app.notFound(
      async (c) =>
        (await runtime.applyFallback(c, [
          { source: '/*', destination: '/index.html', status: 200 },
        ])) ?? c.text('missing', 404),
    );
    const response = await app.fetch(new Request('https://app.test/assets/old-chunk.js'));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-cache');
  });
  it('merges header rules in order after recursive fallback and stops fallback cycles', async () => {
    const app = new Hono();
    const runtime = createRoutingRuntime(app, { nodeTarget: true, dev: true });
    app.use(runtime.contextMiddleware);
    app.use(
      runtime.headerMiddleware([
        { pattern: '/*', headers: [['x-rule', 'one']] },
        { pattern: '/a', headers: [['x-rule', 'two']] },
      ]),
    );
    app.notFound(
      async (c) =>
        (await runtime.applyFallback(c, [
          { source: '/a', destination: '/b', status: 200 },
          { source: '/b', destination: '/a', status: 200 },
        ])) ?? runtime.markNoMatch(c.req.raw, new Response('missing', { status: 404 })),
    );
    const response = await app.fetch(new Request('https://app.test/a'));
    expect(response.status).toBe(404);
    // Only the destination's rules apply, as in edge routing and platform dispatch.
    expect(response.headers.get('x-rule')).toBe('one');
    expect(response.headers.get('X-Void-Routing')).toBe('fallback[/a] -> /b (unknown)');
    expect(response.headers.get('X-Void-No-Match')).toBe('1');
  });
});

function worker(overrides: Partial<Parameters<typeof createWorkerFetch>[0]> = {}) {
  const app = new Hono<{ Bindings: RuntimeEnvironment }>();
  app.get('/app', (c) =>
    c.json({ public: c.env.PUBLIC, hidden: c.env.__VOID_PROXY_TOKEN, keys: Object.keys(c.env) }),
  );
  return createWorkerFetch({
    app,
    assets: createAssetFallback(),
    withRawEnv: wrap,
    withRuntimeEnv: wrap,
    filterBindings: createBindingFilter(['__VOID_']),
    internalRoute: async () => new Response(null, { status: 404 }),
    collectPrerenderPaths: async () => ['/page'],
    ...overrides,
  });
}
describe('static page at a redirected path', () => {
  // Like Cloudflare's asset binding: a page has one URL, and other spellings of it redirect there.
  const ASSETS = {
    fetch: async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      const clean = url.pathname.replace(/^\/\/+/, '/').replace(/(?:\.html|\/)$/, '');
      const path = {
        '/about': '/about',
        '/admin': '/admin',
        '/docs': '/docs/',
        '/docs/index': '/docs/',
        '/login': '/login/',
      }[clean];
      if (path === undefined) {
        return new Response(null, { status: 404 });
      }
      if (request.redirect === 'manual' && path !== url.pathname) {
        return new Response(null, { status: 307, headers: { Location: path } });
      }
      const response = new Response(`page at ${path}`);
      Object.defineProperty(response, 'redirected', { value: path !== url.pathname });
      Object.defineProperty(response, 'url', { value: new URL(path + url.search, url).href });
      return response;
    },
  };
  const get = async (
    middleware: MiddlewareHandler,
    url: string,
    headers?: Record<string, string>,
    env: RuntimeEnvironment = {},
  ): Promise<string> => {
    const app = new Hono();
    const managedDispatch = env.__VOID_ACCESS_IDENTITY !== undefined;
    app.use(createRoutingRuntime(app, { managedDispatch }).contextMiddleware);
    app.use(middleware);
    const response = await worker({ app })(
      new Request(url, { headers }),
      { ...env, ASSETS },
      context,
    );
    return `${response.status} ${response.headers.get('location') ?? (await response.text())}`;
  };

  it.each(['/admin', '/admin/', '/admin.html', '/admin.html?a=1', '//admin'])(
    'runs middleware for the page at %s',
    async (path) => {
      const seen: Array<string> = [];
      const guard: MiddlewareHandler = async (c, next) => {
        seen.push(c.req.path);
        return c.req.path === '/admin' ? c.redirect('/login') : next();
      };
      expect(await get(guard, `https://app.test${path}`)).toBe('302 /login');
      expect(seen.at(-1)).toBe('/admin');
      expect(await get((_, next) => next(), `https://app.test${path}`)).toBe('200 page at /admin');
    },
  );

  it('serves the page when middleware only redirects back', async () => {
    expect(await get(trimTrailingSlash(), 'https://app.test/docs?a=1')).toBe('200 page at /docs/');
    expect(await get(appendTrailingSlash(), 'https://app.test/admin/')).toBe('200 page at /admin');
    const login: MiddlewareHandler = async (c, next) =>
      c.req.path === '/login' ? next() : c.redirect(`/login?next=${encodeURIComponent(c.req.url)}`);
    expect(await get(login, 'https://app.test/login')).toBe('200 page at /login/');
  });

  it.each([
    ['/admin/', './', '302 https://app.test/'],
    ['/docs', 'welcome', '302 https://app.test/docs/welcome'],
    ['/admin/', 'admin/', '200 page at /admin'],
  ])('resolves a relative redirect from the page: %s to %s', async (path, location, expected) => {
    const redirect: MiddlewareHandler = async (c, next) =>
      ['/admin', '/docs/'].includes(c.req.path) ? c.redirect(location) : next();
    expect(await get(redirect, `https://app.test${path}`)).toBe(expected);
    // The Pages client gets the same redirect as a 200.
    expect(
      await get(redirect, `https://app.test${path}`, { 'X-VoidPages-Redirect': 'manual' }),
    ).toBe(expected.replace('302', '200'));
  });

  it('serves the file when trimming the slash would redirect back to the pre-rewrite URL', async () => {
    const response = await get(
      trimTrailingSlash(),
      'https://app.test/docs/index.html',
      { 'X-Void-Original-URL': 'https://app.test/docs' },
      { __VOID_ACCESS_IDENTITY: '2' },
    );
    expect(response).toBe('200 page at /docs/');
  });

  it('keeps a relative redirect at the canonical page after a platform rewrite', async () => {
    const redirect: MiddlewareHandler = async (c, next) =>
      c.req.path === '/about' ? c.redirect('welcome') : next();
    const url = 'https://app.test/about.html';
    const headers = { 'X-Void-Original-URL': 'https://app.test/legacy/about' };
    const env = { __VOID_ACCESS_IDENTITY: '2' };
    expect(await get(redirect, url, headers, env)).toBe('302 https://app.test/welcome');
    expect(await get(redirect, url, { ...headers, 'X-VoidPages-Redirect': 'manual' }, env)).toBe(
      '200 https://app.test/welcome',
    );
  });

  it('ignores a client-supplied original URL in a native framework Worker', async () => {
    // Framework wrappers call the fallback directly, without createWorkerFetch.
    const request = new Request('https://app.test/admin.html', {
      headers: { 'X-Void-Original-URL': 'https://app.test/login' },
    });
    const response = await createAssetFallback()(
      request,
      { ASSETS },
      new Response(null, { status: 404 }),
      () => Response.redirect('https://app.test/login'),
    );
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('https://app.test/login');
  });

  it('keeps a response with a location that is not a redirect', async () => {
    const report: MiddlewareHandler = async (c, next) =>
      c.req.path === '/admin' ? c.text('pending', 202, { Location: '/admin.html' }) : next();
    expect(await get(report, 'https://app.test/admin.html')).toBe('202 /admin.html');
  });

  const errors = createErrorRenderer({ projectRoot: '/project', homeDir: '/home' });
  it.each<[string, (routing: RoutingRuntime) => (c: Context) => Promise<Response>]>([
    ['Pages', (routing) => createPagesFallback({ routing, errors })],
    [
      'SSR',
      (routing) =>
        createSsrFallback({
          routing,
          load: async () => ({}),
          assets: async () => ({ css: '', body: '', preloads: '' }),
        }),
    ],
    ['asset-only', (routing) => createAssetNotFound({ routing })],
  ])('serves a rewritten page in place only when a rule names it (%s)', async (_, fallback) => {
    const app = new Hono();
    const routing = createRoutingRuntime(app);
    app.use(routing.contextMiddleware);
    app.use(
      routing.routingMiddleware([
        { source: '/named', destination: '/admin.html', status: 200, force: true },
        { source: '/files/*', destination: '/:splat', status: 200, force: true },
      ]),
    );
    app.get('/code/*', (c) => (c as unknown as RoutingContext).rewrite(c.req.path.slice(5)));
    app.notFound(fallback(routing));
    const answers = ['/named', '/files/admin.html', '/code/admin.html'].map(async (path) => {
      const request = new Request(`https://app.test${path}`, { redirect: 'manual' });
      const response = await app.fetch(request, { ASSETS }, context);
      return `${response.status} ${response.headers.get('location') ?? (await response.text())}`;
    });
    expect(await Promise.all(answers)).toEqual(['200 page at /admin', '307 /admin', '307 /admin']);
  });

  it('keeps an intentional 404 for the page', async () => {
    const hide: MiddlewareHandler = async (c, next) => {
      if (c.req.path !== '/admin') {
        return next();
      }
      intentionalNotFoundRequests.add(c.req.raw);
      return c.text('hidden', 404);
    };
    expect(await get(hide, 'https://app.test/admin.html')).toBe('404 hidden');
  });
});

describe('Void header boundary', () => {
  const seen = (names: ReadonlyArray<string>) => {
    const app = new Hono<{ Bindings: RuntimeEnvironment }>();
    app.get('/app', (c) =>
      c.json(Object.fromEntries(names.map((n) => [n, c.req.header(n) ?? null]))),
    );
    return worker({ app });
  };
  const forged = {
    'Void-Access-Email': 'ceo@example.com',
    'Void-Future': 'forged',
    'X-Void-Original-URL': 'https://app.test/admin',
    'X-Void-Auth-Session': 'stolen',
    'X-Void-Auth-Project': 'secret',
    'X-VoidPages': '1',
  };
  const names = Object.keys(forged);
  const request = () => new Request('https://app.test/app', { headers: forged });

  it('deletes client asserted headers before app code when no platform dispatch stripped them', async () => {
    const response = await seen(names)(request(), {}, context);
    expect(await response.json()).toEqual({
      'Void-Access-Email': null,
      'Void-Future': null,
      'X-Void-Original-URL': null,
      'X-Void-Auth-Session': null,
      'X-Void-Auth-Project': null,
      'X-VoidPages': '1',
    });
  });

  it('trusts the asserted headers a dispatch that strips them forwards, but never a credential', async () => {
    const response = await seen(names)(request(), { __VOID_ACCESS_IDENTITY: '2' }, context);
    expect(await response.json()).toEqual({
      ...forged,
      'X-Void-Auth-Session': null,
      'X-Void-Auth-Project': null,
    });
  });

  it('keeps what an older dispatch strips and sets itself', async () => {
    const response = await seen(names)(request(), { __VOID_ACCESS_IDENTITY: '1' }, context);
    expect(await response.json()).toEqual({
      'Void-Access-Email': 'ceo@example.com',
      'Void-Future': null,
      'X-Void-Original-URL': 'https://app.test/admin',
      'X-Void-Auth-Session': null,
      'X-Void-Auth-Project': null,
      'X-VoidPages': '1',
    });
  });

  const answering = () => {
    const app = new Hono<{ Bindings: RuntimeEnvironment }>();
    app.get('/app', (c) =>
      c.text('ok', 200, { 'Void-Future': 'app', 'X-Void-No-Match': '1', 'X-Void-Routing': 'kept' }),
    );
    return worker({ app });
  };

  it('deletes asserted response headers when no dispatch reads them', async () => {
    const response = await answering()(new Request('https://app.test/app'), {}, context);
    expect(response.headers.has('Void-Future')).toBe(false);
    expect(response.headers.has('X-Void-No-Match')).toBe(false);
    expect(response.headers.get('X-Void-Routing')).toBe('kept');
  });

  it.each(['1', '2'])('leaves response signals for dispatch under binding %s', async (value) => {
    const response = await answering()(
      new Request('https://app.test/app'),
      { __VOID_ACCESS_IDENTITY: value },
      context,
    );
    expect(response.headers.get('X-Void-No-Match')).toBe('1');
  });

  it('takes the dev token on the Node server and hides every credential from app code', async () => {
    const app = new Hono();
    app.get('/app', (c) =>
      c.json({
        headers: [...c.req.raw.headers.keys()].filter((name) => name in lowercased),
        dev: hasRuntimeCredential('dev'),
        project: hasRuntimeCredential('project'),
      }),
    );
    const credentials = {
      'x-void-internal': 'project',
      'x-void-dev-trigger': 'dev',
      'X-Void-Auth-Project': 'project',
      'X-Void-Platform-Probe': 'probe',
    };
    const lowercased = Object.fromEntries(
      Object.keys(credentials).map((name) => [name.toLowerCase(), true]),
    );
    const response = await serveNodeRequest(
      app,
      new Request('http://localhost/app', { headers: credentials }),
      { __VOID_PROXY_TOKEN: 'project' },
      'dev',
    );
    expect(await response.json()).toEqual({ headers: [], dev: true, project: true });
  });
});

describe('typed Worker fetch execution', () => {
  it('proves the actual named metadata version and never echoes requested override or private metadata', async () => {
    const fetch = worker({ versionMetadataBinding: '__VOID_VERSION_METADATA' });
    const request = new Request('https://app.test/__void/ready', {
      headers: { 'Cloudflare-Workers-Version-Overrides': 'app="candidate-version"' },
    });
    const response = await fetch(
      request,
      {
        __VOID_VERSION_METADATA: {
          id: 'served-version',
          tag: 'private-tag',
          timestamp: 'private-time',
        },
      },
      context,
    );
    expect(await response.json()).toEqual({ ready: true, versionId: 'served-version' });
    expect(response.headers.get('cache-control')).toBe('no-store');
    const missing = await fetch(request, {}, context);
    expect(await missing.json()).toEqual({ ready: true });
    expect(missing.headers.get('cache-control')).toBe('no-store');
  });
  it('validates readiness and app requests and answers discovery only for the prerender runner', async () => {
    const validateEnv = vi.fn(async () => {});
    const collectPrerenderPaths = vi.fn(async () => ['/page']);
    const fetch = worker({ validateEnv, collectPrerenderPaths });
    const env = { PUBLIC: 'yes', __VOID_PROXY_TOKEN: 'secret' };
    expect(
      await (await fetch(new Request('https://app.test/__void/ready'), env, context)).json(),
    ).toEqual({ ready: true });
    expect(await (await fetch(new Request('https://app.test/app'), env, context)).json()).toEqual({
      public: 'yes',
      keys: ['PUBLIC'],
    });
    expect(validateEnv).toHaveBeenCalledTimes(2);
    const url = 'https://app.test/__void/prerender-paths';
    for (const headers of [{}, { 'x-void-internal': 'secret' }] as Array<Record<string, string>>) {
      const response = await fetch(new Request(url, { method: 'POST', headers }), env, context);
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain('/page');
    }
    expect(collectPrerenderPaths).not.toHaveBeenCalled();
    expect(validateEnv).toHaveBeenCalledTimes(4);
    const runner = await fetch(
      new Request(url, { method: 'POST' }),
      { PUBLIC: 'yes', __VOID_PRERENDER: '1' },
      context,
    );
    expect(await runner.json()).toEqual({ paths: ['/page'] });
    expect(validateEnv).toHaveBeenCalledTimes(4);
  });
  it('enters the prerender scope only for the runner binding, which c.env hides', async () => {
    const app = new Hono<{ Bindings: RuntimeEnvironment }>();
    app.get('/page', (c) => c.json({ prerender: isPrerender(), marker: c.env.__VOID_PRERENDER }));
    const fetch = worker({ app });
    const request = () => new Request('http://localhost/page');
    expect(await (await fetch(request(), {}, context)).json()).toEqual({ prerender: false });
    expect(await (await fetch(request(), { __VOID_PRERENDER: '1' }, context)).json()).toEqual({
      prerender: true,
    });
    expect(isPrerender()).toBe(false);
  });
  it('renders a build-only 404 only for the trusted prerender environment', async () => {
    const staticNotFound = vi.fn(
      async () =>
        new Response('<h1>Missing</h1>', { status: 404, headers: { 'Content-Type': 'text/html' } }),
    );
    const validateEnv = vi.fn(async () => {});
    const fetch = worker({ staticNotFound, validateEnv });
    const request = new Request('http://localhost/__void/static-not-found', {
      headers: { 'x-void-internal': '1' },
    });
    await fetch(request, {}, context);
    expect(staticNotFound).not.toHaveBeenCalled();
    expect(validateEnv).toHaveBeenCalledTimes(1);
    const response = await fetch(request, { __VOID_PRERENDER: '1' }, context);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('<h1>Missing</h1>');
    expect(staticNotFound).toHaveBeenCalledTimes(1);
    expect(validateEnv).toHaveBeenCalledTimes(1);
  });
  // An async Standard Schema validator, like zod's async refine.
  const upper = {
    '~standard': {
      version: 1 as const,
      vendor: 'test',
      validate: async (value: unknown) => ({ value: String(value).toUpperCase() }),
    },
  };
  // The entry validates before it opens the request scope that the app's reads run in.
  it('serves an env.ts value with an async validator to app requests', async () => {
    defineEnv({ TOKEN: upper });
    try {
      const app = new Hono();
      app.get('/token', (c) => c.json({ token: env.TOKEN }));
      const fetch = worker({ app, validateEnv: _validateEnvOnce, withRuntimeEnv });
      for (const rawEnv of [{ TOKEN: 'sk_test' }, { TOKEN: 'sk_test' }]) {
        const response = await fetch(new Request('https://app.test/token'), rawEnv, context);
        expect(await response.json()).toEqual({ token: 'SK_TEST' });
      }
    } finally {
      defineEnv({});
    }
  });
  // Remote dev mode replaces the env with a copy before it opens the request scope.
  it('serves an env.ts value with an async validator to remote dev requests', async () => {
    defineEnv({ TOKEN: upper });
    try {
      const app = new Hono();
      app.get('/token', (c) => c.json({ token: env.TOKEN }));
      const fetch = worker({
        app,
        validateEnv: _validateEnvOnce,
        withRuntimeEnv,
        remoteEnv: (original) => ({ ...original }),
      });
      const response = await fetch(
        new Request('https://app.test/token'),
        { TOKEN: 'sk_test', __VOID_REMOTE: '1' },
        context,
      );
      expect(await response.json()).toEqual({ token: 'SK_TEST' });
    } finally {
      defineEnv({});
    }
  });
  // Cloudflare can keep an isolate running when only its bindings change, so a request that
  // holds the old values can overlap one that holds the new values.
  it('serves each of two overlapping requests the async value of its own env', async () => {
    defineEnv({ TOKEN: upper });
    try {
      // Both requests validate before either reads.
      let waiting = 0;
      let release = () => {};
      const bothValidated = new Promise<void>((resolve) => {
        release = resolve;
      });
      const app = new Hono();
      app.get('/token', async (c) => {
        if (++waiting === 2) {
          release();
        }
        await bothValidated;
        return c.json({ token: env.TOKEN });
      });
      const fetch = worker({ app, validateEnv: _validateEnvOnce, withRuntimeEnv });
      const responses = await Promise.all(
        ['a', 'b'].map((value) =>
          fetch(new Request('https://app.test/token'), { TOKEN: value }, context),
        ),
      );
      expect(
        await Promise.all(
          responses.map(async (response) => [response.status, await response.text()]),
        ),
      ).toEqual([
        [200, '{"token":"A"}'],
        [200, '{"token":"B"}'],
      ]);
    } finally {
      defineEnv({});
    }
  });
  it('returns a getPrerenderPaths() error to the prerender runner', async () => {
    const fetch = worker({
      collectPrerenderPaths: async () => {
        throw new TypeError('pages/a.server.ts getPrerenderPaths()[0]: bad');
      },
    });
    const response = await fetch(
      new Request('https://app.test/__void/prerender-paths', { method: 'POST' }),
      { __VOID_PRERENDER: '1' },
      context,
    );
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: 'pages/a.server.ts getPrerenderPaths()[0]: bad',
    });
  });
  it('resolves remote env after validating original bindings and enters scopes before internal routes', async () => {
    const original = { __VOID_REMOTE: '1' };
    const resolved = { PUBLIC: 'remote' };
    const calls: Array<string> = [];
    const fetch = worker({
      validateEnv: async (env) => {
        expect(env).toBe(original);
        calls.push('validate');
      },
      remoteEnv: () => {
        calls.push('remote');
        return resolved;
      },
      withRawEnv: (env, callback) => {
        expect(env).toBe(resolved);
        calls.push('raw');
        return callback();
      },
      withRuntimeEnv: (env, callback) => {
        expect(env).toBe(resolved);
        calls.push('runtime');
        return callback();
      },
      internalRoute: async () => {
        calls.push('internal');
        return new Response('internal');
      },
    });
    expect(
      await (
        await fetch(new Request('https://app.test/__void/internal'), original, context)
      ).text(),
    ).toBe('internal');
    expect(calls).toEqual(['validate', 'remote', 'raw', 'runtime', 'internal']);
  });
  it('routes email receipts through the scoped callback before app middleware and preserves its response', async () => {
    const emailReceipt = vi.fn(async () => new Response('receipt', { status: 202 }));
    const internalRoute = vi.fn(async () => new Response(null, { status: 404 }));
    const response = await worker({ emailReceipt, internalRoute })(
      new Request('https://app.test/__void/email/receipt/v1', { method: 'POST' }),
      {},
      context,
    );
    expect(response.status).toBe(202);
    expect(await response.text()).toBe('receipt');
    expect(emailReceipt).toHaveBeenCalledTimes(1);
    expect(internalRoute).not.toHaveBeenCalled();
  });
  it('stamps ISR deployment once, refreshes host and bypasses the cache for WebSocket upgrades', async () => {
    const handle = vi.fn(async () => new Response('cache'));
    const env: RuntimeEnvironment = { ISR_CACHE: {}, PUBLIC: 'yes' };
    const fetch = worker({ isr: { deploymentId: () => 'deploy-one', handle } });
    expect(await (await fetch(new Request('https://one.test/app'), env, context)).text()).toBe(
      'cache',
    );
    expect(env.__VOID_ISR_HOST).toBe('one.test');
    expect(env.__VOID_ISR_DEPLOYMENT_ID).toBe('deploy-one');
    env.__VOID_ISR_DEPLOYMENT_ID = 'existing';
    await fetch(
      new Request('https://two.test/app', { headers: { upgrade: 'websocket' } }),
      env,
      context,
    );
    expect(env.__VOID_ISR_HOST).toBe('two.test');
    expect(env.__VOID_ISR_DEPLOYMENT_ID).toBe('existing');
    expect(handle).toHaveBeenCalledTimes(1);
  });
  it('hides capabilities through property lookup, membership, enumeration and descriptors only when selected', () => {
    const env = { __VOID_TOKEN: 'private', VOID_NORMAL: 'public', ISR_CACHE: 'user-cache' };
    const publicEnv = createBindingFilter(['__VOID_'])(env);
    expect(publicEnv.ISR_CACHE).toBe('user-cache');
    const hidden = createBindingFilter(['__VOID_'], ['ISR_CACHE'])(env);
    expect(hidden.__VOID_TOKEN).toBeUndefined();
    expect('ISR_CACHE' in hidden).toBe(false);
    expect(Object.keys(hidden)).toEqual(['VOID_NORMAL']);
    expect(Object.getOwnPropertyDescriptor(hidden, '__VOID_TOKEN')).toBeUndefined();
  });
  it('gives each env one filtered env, so what is kept for it lasts across requests', () => {
    const filter = createBindingFilter(['__VOID_']);
    const env: RuntimeEnvironment = { PUBLIC: 'one' };
    const filtered = filter(env);
    env.PUBLIC = 'two';
    expect(filter(env)).toBe(filtered);
    expect(filtered.PUBLIC).toBe('two');
    expect(filter({ ...env })).not.toBe(filtered);
  });
});

/**
 * A Secrets Store binding of standalone workerd for the secret `name`: `get()` rejects for a
 * variable that is not set. A workerd build names each secret after its server env value.
 */
function secret(value: string | undefined, name: string) {
  return {
    get: vi.fn(async () => {
      if (value === undefined) {
        // What workerd 1.20261127.1 throws, across the RPC call that `get()` is.
        throw Object.assign(new Error(`Secret "${name}" not found`), { remote: true });
      }
      return value;
    }),
  };
}

/** The server env values `keys`, none of them required. */
function optional(...keys: Array<string>): Array<{ key: string }> {
  return keys.map((key) => ({ key }));
}

describe('server env values of standalone workerd', () => {
  it('puts each value in the place of its binding and removes a key without a value', async () => {
    const kv = { get: vi.fn(async () => 'stored') };
    const env: RuntimeEnvironment = {
      API_TOKEN: secret('s3cret', 'API_TOKEN'),
      EMPTY: secret('', 'EMPTY'),
      REGION: secret(undefined, 'REGION'),
      // The error for a variable that is not set counts by its message, whatever its class.
      LEVEL: {
        get: async () => {
          throw new TypeError('Secret "LEVEL" not found');
        },
      },
      PUBLIC: 'plain',
      KV: kv,
    };
    await createServerEnvLoader(optional('API_TOKEN', 'EMPTY', 'REGION', 'LEVEL', 'ABSENT'))(env);

    expect(env).toEqual({ API_TOKEN: 's3cret', EMPTY: '', PUBLIC: 'plain', KV: kv });
    expect('REGION' in env || 'LEVEL' in env).toBe(false);
    // A binding of the app with a `get` of its own is not a server env value.
    expect(kv.get).not.toHaveBeenCalled();
  });

  it('reads each value once for the env object that every request shares', async () => {
    const token = secret('s3cret', 'API_TOKEN');
    const region = secret(undefined, 'REGION');
    const env: RuntimeEnvironment = { API_TOKEN: token, REGION: region };
    const load = createServerEnvLoader(optional('API_TOKEN', 'REGION'));
    await load(env);
    await load(env);
    await Promise.all([load(env), load(env)]);

    expect(token.get).toHaveBeenCalledTimes(1);
    expect(region.get).toHaveBeenCalledTimes(1);
    expect(env).toEqual({ API_TOKEN: 's3cret' });
  });

  it('leaves the values that the dev server and Cloudflare put in env themselves', async () => {
    const env: RuntimeEnvironment = { API_TOKEN: 'from-dotenv', COUNT: 3, NOTHING: null };
    await createServerEnvLoader([
      { key: 'API_TOKEN', required: true },
      { key: 'COUNT' },
      { key: 'NOTHING' },
      // Required, and no binding says that it has no variable: the build-time prerender runs
      // the Worker without the values, and whether one is missing is not for this loader to say.
      { key: 'ABSENT', required: true },
    ])(env);
    expect(env).toEqual({ API_TOKEN: 'from-dotenv', COUNT: 3, NOTHING: null });
  });

  it('keeps the value when a concurrent read of the same binding fails later', async () => {
    let fail: (error: Error) => void = () => {};
    let calls = 0;
    const binding = {
      get: () =>
        ++calls === 1
          ? Promise.resolve('s3cret')
          : new Promise<string>((_resolve, reject) => {
              fail = reject;
            }),
    };
    const env: RuntimeEnvironment = { API_TOKEN: binding };
    const load = createServerEnvLoader(optional('API_TOKEN'));
    const first = load(env);
    const second = load(env);
    await first;
    expect(env.API_TOKEN).toBe('s3cret');
    fail(new Error('interrupted'));
    await second;
    expect(env.API_TOKEN).toBe('s3cret');
  });

  it('keeps the value when a concurrent read of the same binding failed first', async () => {
    let succeed: (value: string) => void = () => {};
    let calls = 0;
    const binding = {
      get: () =>
        ++calls === 1
          ? Promise.reject(new Error('interrupted'))
          : new Promise<string>((resolve) => {
              succeed = resolve;
            }),
    };
    const env: RuntimeEnvironment = { API_TOKEN: binding };
    const load = createServerEnvLoader(optional('API_TOKEN'));
    const first = load(env);
    const second = load(env);
    // The call whose read failed fails, and leaves the binding to the other call.
    await expect(first).rejects.toThrow('interrupted');
    expect(env.API_TOKEN).toBe(binding);
    succeed('s3cret');
    await second;
    expect(env.API_TOKEN).toBe('s3cret');
  });

  // Only the error of workerd for a variable that is not set says that the value has none.
  it.each([
    'Network connection lost.',
    'RPC endpoint not found',
    'Secret "OTHER" not found',
    'secret "API_TOKEN" not found',
    'Secret "API_TOKEN" not found in the store',
    'Error: Secret "API_TOKEN" not found',
  ])('takes the error %j for a failed read, and reads the value again', async (message) => {
    let calls = 0;
    const binding = {
      get: vi.fn(async () => {
        if (++calls === 1) {
          throw new Error(message);
        }
        return 's3cret';
      }),
    };
    const validate = vi.fn(async () => {});
    const env: RuntimeEnvironment = {};
    for (const required of [true, false]) {
      calls = 0;
      binding.get.mockClear();
      validate.mockClear();
      env.API_TOKEN = binding;
      env.REGION = secret('tokyo', 'REGION');
      const load = createServerEnvLoader([{ key: 'API_TOKEN', required }, { key: 'REGION' }]);

      await expect(load(env, validate)).rejects.toThrow(message);
      // Not removed: the app would run without the value, or never run, until a restart. No
      // schema validates an env that still has a binding where a value belongs.
      expect(env.API_TOKEN).toBe(binding);
      expect(validate).not.toHaveBeenCalled();

      await load(env, validate);
      expect(env).toEqual({ API_TOKEN: 's3cret', REGION: 'tokyo' });
      expect(binding.get).toHaveBeenCalledTimes(2);
      expect(validate).toHaveBeenCalledExactlyOnceWith(env);
    }
  });

  describe('a required value', () => {
    const values = [
      { key: 'API_TOKEN', required: true },
      { key: 'SIGNING_KEY', required: true },
      { key: 'REGION', required: false },
    ];
    const message = [
      'Env validation failed at worker boot:',
      '  • API_TOKEN is required but missing',
      '  • SIGNING_KEY is required but missing',
    ].join('\n');

    it('fails every call while its variable is not set, and is read once', async () => {
      const token = secret(undefined, 'API_TOKEN');
      const env: RuntimeEnvironment = {
        // Read last, and named first: the error lists the values in their own order.
        API_TOKEN: {
          get: async () => {
            await new Promise((resolve) => {
              setTimeout(resolve, 5);
            });
            return token.get();
          },
        },
        SIGNING_KEY: secret(undefined, 'SIGNING_KEY'),
        REGION: secret(undefined, 'REGION'),
      };
      const load = createServerEnvLoader(values);

      await expect(load(env)).rejects.toThrow(new Error(message));
      // No key keeps a binding, which an app would read as a value.
      expect(env).toEqual({});
      // Every later call fails too, for a request, an event or a Durable Object.
      await expect(load(env)).rejects.toThrow(new Error(message));
      await expect(Promise.all([load(env), load(env)])).rejects.toThrow(new Error(message));
      expect(token.get).toHaveBeenCalledTimes(1);
    });

    it('passes with a value, also an empty one', async () => {
      const env: RuntimeEnvironment = {
        API_TOKEN: secret('s3cret', 'API_TOKEN'),
        SIGNING_KEY: secret('', 'SIGNING_KEY'),
        REGION: secret(undefined, 'REGION'),
      };
      await createServerEnvLoader(values)(env);
      expect(env).toEqual({ API_TOKEN: 's3cret', SIGNING_KEY: '' });
    });

    it('lets the env schema report first, which names what is missing and what is invalid', async () => {
      const env: RuntimeEnvironment = {
        API_TOKEN: secret(undefined, 'API_TOKEN'),
        SIGNING_KEY: secret('k', 'SIGNING_KEY'),
        REGION: secret('nowhere', 'REGION'),
      };
      const seen: Array<RuntimeEnvironment> = [];
      const validate = async (loaded: RuntimeEnvironment) => {
        // The schema validates the values, never the bindings.
        seen.push({ ...loaded });
        throw new Error('Env validation failed at worker boot:\n  • API_TOKEN …\n  • REGION …');
      };
      await expect(createServerEnvLoader(values)(env, validate)).rejects.toThrow('• REGION …');
      expect(seen).toEqual([{ SIGNING_KEY: 'k', REGION: 'nowhere' }]);
    });

    it('fails after a schema that accepts the env, for a value that only the Worker config requires', async () => {
      const env: RuntimeEnvironment = {
        API_TOKEN: secret('s3cret', 'API_TOKEN'),
        SIGNING_KEY: secret(undefined, 'SIGNING_KEY'),
      };
      const validate = vi.fn(async () => {});
      const load = createServerEnvLoader(values);
      const expected = new Error(
        'Env validation failed at worker boot:\n  • SIGNING_KEY is required but missing',
      );
      await expect(load(env, validate)).rejects.toThrow(expected);
      await expect(load(env, validate)).rejects.toThrow(expected);
      expect(validate).toHaveBeenCalledTimes(2);
    });
  });

  it('lets the app read validated values and defaults, from void/env and from c.env', async () => {
    defineEnv({
      SECRET_TOKEN: {
        '~standard': {
          version: 1,
          vendor: 'test',
          // What the built-in `string()` does with any value: a binding would pass as text.
          validate: (value) =>
            value === undefined ? { issues: [{ message: 'Required' }] } : { value: String(value) },
        },
      } satisfies StandardSchemaV1<unknown, string>,
      SECRET_LEVEL: {
        '~standard': {
          version: 1,
          vendor: 'test',
          validate: (value) => ({ value: value === undefined ? 'info' : String(value) }),
        },
      } satisfies StandardSchemaV1<unknown, string>,
    });
    const app = new Hono<{ Bindings: RuntimeEnvironment }>();
    app.get('/app', (c) =>
      c.json({
        validated: { token: env.SECRET_TOKEN, level: env.SECRET_LEVEL },
        raw: { token: c.env.SECRET_TOKEN, hasLevel: 'SECRET_LEVEL' in c.env },
      }),
    );
    const load = createServerEnvLoader([
      { key: 'SECRET_TOKEN', required: true },
      { key: 'SECRET_LEVEL', required: false },
    ]);
    const fetch = worker({
      app,
      withRuntimeEnv,
      // As the entry of a workerd build composes them.
      validateEnv: (bindings) => load(bindings, _validateEnvOnce),
    });
    const bindings = {
      SECRET_TOKEN: secret('s3cret', 'SECRET_TOKEN'),
      SECRET_LEVEL: secret(undefined, 'SECRET_LEVEL'),
    };

    const response = await fetch(new Request('https://app.test/app'), bindings, context);
    expect(await response.json()).toEqual({
      validated: { token: 's3cret', level: 'info' },
      raw: { token: 's3cret', hasLevel: false },
    });
    defineEnv({});
  });

  describe('loadServerEnvFirst', () => {
    /** A Durable Object state whose `blockConcurrencyWhile` callbacks run in order, as in workerd. */
    function createState() {
      let queue = Promise.resolve();
      return {
        blockConcurrencyWhile(callback: () => Promise<void>): Promise<void> {
          queue = queue.then(callback);
          return queue;
        },
        settled: () => queue,
      };
    }

    it('loads the values before the critical section and the events of the class', async () => {
      const seen: Array<string> = [];
      class Counter {
        readonly env: RuntimeEnvironment;
        constructor(
          state: Pick<ReturnType<typeof createState>, 'blockConcurrencyWhile'>,
          env: RuntimeEnvironment,
        ) {
          this.env = env;
          seen.push(`constructor: ${typeof env.API_TOKEN}`);
          void state.blockConcurrencyWhile(async () => {
            seen.push(`critical section: ${typeof env.API_TOKEN}`);
          });
        }
        read(): unknown {
          return this.env.API_TOKEN;
        }
      }
      const Loaded = loadServerEnvFirst(Counter, createServerEnvLoader(optional('API_TOKEN')));
      const state = createState();
      const env: RuntimeEnvironment = { API_TOKEN: secret('s3cret', 'API_TOKEN') };
      const instance = new Loaded(state, env) as Counter;
      await state.settled();

      // Only the constructor body runs before the values are loaded.
      expect(seen).toEqual(['constructor: object', 'critical section: string']);
      expect(instance).toBeInstanceOf(Counter);
      expect(instance.read()).toBe('s3cret');
      expect(Loaded.name).toBe('Counter');
    });

    it('rejects the first critical section while a required value is not set, which ends the object', async () => {
      class Counter {}
      const Loaded = loadServerEnvFirst(
        Counter,
        createServerEnvLoader([{ key: 'API_TOKEN', required: true }]),
      );
      const state = createState();
      void new Loaded(state, { API_TOKEN: secret(undefined, 'API_TOKEN') });
      await expect(state.settled()).rejects.toThrow('API_TOKEN is required but missing');
    });
  });
});

describe('the scheme of a request to standalone workerd', () => {
  function forwarded(url: string, proto?: string, init: RequestInit = {}): Request {
    const headers = new Headers(init.headers);
    if (proto !== undefined) {
      headers.set('x-forwarded-proto', proto);
    }
    return new Request(url, { ...init, headers });
  }

  it.each([
    ['https', 'http://app.test/docs?q=1', 'https://app.test/docs?q=1'],
    // The first value is the scheme of the client, the others those of proxies behind it.
    ['https, http', 'http://app.test/docs', 'https://app.test/docs'],
    [' HTTPS ', 'http://app.test/docs', 'https://app.test/docs'],
    ['https', 'http://app.test:8080/docs', 'https://app.test:8080/docs'],
    ['http', 'https://app.test/docs', 'http://app.test/docs'],
  ])('takes %j from X-Forwarded-Proto for %s', async (proto, url, expected) => {
    const request = withForwardedProto(
      forwarded(url, proto, { method: 'POST', body: 'kept', headers: { 'x-test': 'kept' } }),
    );
    expect(request.url).toBe(expected);
    // The rest of the request stays as it came.
    expect(request.method).toBe('POST');
    expect(request.headers.get('x-test')).toBe('kept');
    expect(request.headers.get('x-forwarded-proto')).toBe(proto.trim());
    expect(await request.text()).toBe('kept');
  });

  it.each([
    ['no header', undefined],
    ['the scheme it has', 'http'],
    ['a scheme that is not of HTTP', 'wss'],
    ['an empty header', ''],
    ['a first value that is empty', ', https'],
  ])('returns the request itself for %s', (_title, proto) => {
    const request = forwarded('http://app.test/docs', proto);
    expect(withForwardedProto(request)).toBe(request);
  });

  /** A Worker whose app answers with the URL that it was given. */
  function echo(overrides: Parameters<typeof worker>[0] = {}) {
    const app = new Hono<{ Bindings: RuntimeEnvironment }>();
    app.all('*', async (c) => c.json({ url: c.req.url, body: await c.req.text() }));
    return worker({ app, ...overrides });
  }

  it('gives the app the scheme that the proxy names, with the option on', async () => {
    const fetch = echo({ forwardedProto: true });
    const response = await fetch(
      forwarded('http://app.test/docs?q=1', 'https', { method: 'POST', body: 'kept' }),
      {},
      context,
    );
    expect(await response.json()).toEqual({ url: 'https://app.test/docs?q=1', body: 'kept' });
    const direct = await fetch(forwarded('http://app.test/docs'), {}, context);
    expect(await direct.json()).toMatchObject({ url: 'http://app.test/docs' });
  });

  it('leaves the scheme alone without the option, as on Cloudflare', async () => {
    const response = await echo()(forwarded('http://app.test/docs', 'https'), {}, context);
    expect(await response.json()).toMatchObject({ url: 'http://app.test/docs' });
  });

  it('does not redirect a request to HTTPS that the proxy already got over HTTPS', async () => {
    const fetch = echo({ forwardedProto: true, alwaysUseHttps: true });
    // Without the scheme of the client, this redirect would lead back to itself.
    const secure = await fetch(forwarded('http://app.test/docs', 'https'), {}, context);
    expect(secure.status).toBe(200);
    expect(await secure.json()).toMatchObject({ url: 'https://app.test/docs' });

    for (const proto of ['http', undefined]) {
      const plain = await fetch(forwarded('http://app.test/docs', proto), {}, context);
      expect(plain.status).toBe(308);
      expect(plain.headers.get('Location')).toBe('https://app.test/docs');
    }
  });
});

describe('typed asset fallthrough', () => {
  it('defaults missing JSON types without adding a charset', () => {
    const request = new Request('https://app.test/assets/app-settings.json');
    const response = applyAssetCachePolicy(request, new Response(null));
    expect(response.headers.get('content-type')).toBe('application/json');
  });

  it.each([['private, max-age=60'], ['no-store'], ['no-cache'], ['public, max-age=120']])(
    'preserves the authored %s policy for hashed assets',
    (policy) => {
      const source = new Response('asset', { headers: { 'cache-control': policy } });
      const response = applyAssetCachePolicy(
        new Request('https://app.test/assets/client-abcdefgh.js'),
        source,
        'assets',
        true,
      );
      expect(response.headers.get('cache-control')).toBe(policy);
      expect(source.headers.get('content-type')).toBe('text/plain;charset=UTF-8');
    },
  );
  it.each([
    ['/assets/app-settings.json', 'application/json'],
    ['/assets/client.js', 'text/javascript'],
    ['/assets/page-abcdefgh.html', 'text/html'],
    ['/assets/client-abcdefgh.js', 'text/html'],
    ['/public/client-abcdefgh.js', 'text/javascript'],
  ])('does not make %s (%s) immutable', (path, contentType) => {
    const source = new Response('asset', {
      headers: {
        'cache-control': 'public, max-age=0, must-revalidate',
        'content-type': contentType,
      },
    });
    expect(
      applyAssetCachePolicy(new Request('https://app.test' + path), source).headers.get(
        'cache-control',
      ),
    ).toBe('public, max-age=0, must-revalidate');
  });
  it('recognizes the configured directory, hash, query and HEAD without overriding cookies', () => {
    const request = new Request('https://app.test/static/chunks/client-EmOhWjz4.js?cache=1', {
      method: 'HEAD',
    });
    const source = new Response(null, {
      headers: { 'cache-control': 'must-revalidate, PUBLIC, max-age=0' },
    });
    expect(
      applyAssetCachePolicy(request, source, '/static/', true).headers.get('cache-control'),
    ).toBe('public, max-age=31536000, immutable');
    expect(source.headers.get('cache-control')).toBe('must-revalidate, PUBLIC, max-age=0');
    const cookie = new Response('asset', { headers: { 'set-cookie': 'local=value; Path=/' } });
    expect(
      applyAssetCachePolicy(request, cookie, 'static', true).headers.get('cache-control'),
    ).toBe('no-store');
  });
  it.each<ClientManifest>([{}, { client: { file: 'assets/client-abcdefgh.js' } }])(
    'uses conservative cache policy without build provenance: %j',
    async (manifest) => {
      const load = vi.fn(async () => manifest);
      const policy = createAssetCachePolicy('assets', load);
      const response = await policy(
        new Request('https://app.test/assets/client-abcdefgh.js'),
        {},
        new Response('asset', {
          headers: { 'cache-control': 'public, max-age=0, must-revalidate' },
        }),
      );
      expect(response.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
      await policy(
        new Request('https://app.test/assets/app-settings.json'),
        {},
        new Response('asset'),
      );
      expect(load).toHaveBeenCalledTimes(1);
    },
  );
  it.each(['missing', 'rejected'])(
    'serves assets and retries after a %s manifest lookup',
    async (failure) => {
      const path = 'assets/client-abcdefgh.js';
      const load = vi
        .fn<ManifestLoader>()
        .mockImplementationOnce(async () => {
          if (failure === 'rejected') {
            throw new Error('unavailable');
          }
          return null;
        })
        .mockResolvedValue({ client: { file: path, immutableFiles: [path] } });
      const policy = createAssetCachePolicy('assets', load);
      const request = () => new Request(`https://app.test/${path}`);
      const response = await policy(request(), {}, new Response('asset'));
      expect(response.headers.get('cache-control')).toBe('no-store');
      await expect(response.text()).resolves.toBe('asset');
      const recovered = await policy(request(), {}, new Response('asset'));
      expect(recovered.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      await policy(request(), {}, new Response('asset'));
      expect(load).toHaveBeenCalledTimes(2);
    },
  );
  it('keeps a stalled manifest lookup from blocking later asset requests', async () => {
    const load = vi
      .fn<ManifestLoader>()
      .mockImplementationOnce(() => new Promise<ClientManifest | null>(() => {}))
      .mockImplementation(async () => ({
        client: {
          file: 'assets/client-abcdefgh.js',
          immutableFiles: ['assets/client-abcdefgh.js'],
        },
      }));
    const policy = createAssetCachePolicy('assets', load);
    // The first request's lookup never settles, as a canceled request's fetch may not.
    void policy(
      new Request('https://app.test/assets/stalled-11111111.js'),
      {},
      new Response('asset'),
    );
    const response = await policy(
      new Request('https://app.test/assets/client-abcdefgh.js'),
      {},
      new Response('asset', {
        headers: { 'cache-control': 'public, max-age=0, must-revalidate' },
      }),
    );
    expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(load).toHaveBeenCalledTimes(2);
  });
  it.each(['success', 'miss'])(
    'caches the successful manifest when %s resolves first',
    async (first) => {
      let resolveHit!: (manifest: ClientManifest | null) => void;
      let resolveMiss!: (manifest: ClientManifest | null) => void;
      const hit = new Promise<ClientManifest | null>((resolve) => {
        resolveHit = resolve;
      });
      const miss = new Promise<ClientManifest | null>((resolve) => {
        resolveMiss = resolve;
      });
      const load = vi.fn<ManifestLoader>((request) =>
        new URL(request.url).pathname.includes('/hit-') ? hit : miss,
      );
      const policy = createAssetCachePolicy('assets', load);
      const asset = () =>
        new Response('asset', {
          headers: { 'cache-control': 'public, max-age=0, must-revalidate' },
        });
      const ranHit = policy(new Request('https://app.test/assets/hit-11111111.js'), {}, asset());
      const ranMiss = policy(new Request('https://app.test/assets/miss-22222222.js'), {}, asset());
      const finishHit = () =>
        resolveHit({
          client: {
            file: 'assets/client-abcdefgh.js',
            immutableFiles: ['assets/client-abcdefgh.js'],
          },
        });
      if (first === 'success') {
        finishHit();
        await ranHit;
        resolveMiss(null);
      } else {
        resolveMiss(null);
        await ranMiss;
        finishHit();
      }
      await Promise.all([ranHit, ranMiss]);
      const response = await policy(
        new Request('https://app.test/assets/client-abcdefgh.js'),
        {},
        asset(),
      );
      expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      expect(load).toHaveBeenCalledTimes(2);
    },
  );
  it('preserves non-success, redirects and mutation responses', () => {
    for (const source of [
      new Response('missing', { status: 404 }),
      Response.redirect('https://app.test/new', 302),
    ]) {
      expect(
        applyAssetCachePolicy(new Request('https://app.test/assets/client-abcdefgh.js'), source),
      ).toBe(source);
    }
    const source = new Response('post');
    expect(
      applyAssetCachePolicy(
        new Request('https://app.test/assets/client-abcdefgh.js', { method: 'POST' }),
        source,
      ),
    ).toBe(source);
  });
  it('uses fresh requests, skips mutations and preserves intentional responses', async () => {
    const binding = vi.fn(async (request: Request) => {
      const path = new URL(request.url).pathname;
      return path === '/.vite/manifest.json'
        ? Response.json({
            client: {
              file: 'assets/file-abcdefgh.js',
              immutableFiles: ['assets/file-abcdefgh.js'],
            },
          })
        : new Response(path);
    });
    const serve = createAssetFallback();
    const post = new Request('https://app.test/mutate', { method: 'POST', body: 'body' });
    await post.text();
    const intentional = new Response('missing', { status: 404 });
    expect(await serve(post, { ASSETS: { fetch: binding } }, intentional)).toBe(intentional);
    const success = new Response('application');
    expect(
      await serve(new Request('https://app.test/page'), { ASSETS: { fetch: binding } }, success),
    ).toBe(success);
    expect(binding).not.toHaveBeenCalled();
    const request = new Request('https://app.test/assets/file-abcdefgh.js');
    const asset = await serve(request, { ASSETS: { fetch: binding } }, intentional);
    expect(binding.mock.calls[0][0]).not.toBe(request);
    expect(asset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    const plain = await serve(
      new Request('https://app.test/file.js'),
      { ASSETS: { fetch: binding } },
      intentional,
    );
    expect(plain.headers.get('cache-control')).toBe('no-store');
  });
});

describe('typed Pages and SSR execution', () => {
  const pageOptions = {
    componentId: 'page',
    render: async () => '<html>rendered</html>',
    assets: async () => ({ css: '', body: '', preloads: '' }),
    headConfig: undefined,
    renderOptions: { renderMode: 'server' as const },
  };
  it('selects default/named actions and preserves single actions and unknown-action responses', async () => {
    const app = new Hono();
    const load = async () => ({
      actions: { default: () => new Response('default'), save: () => new Response('save') },
    });
    app.post('/named', createPageMutationHandler({ ...pageOptions, load, namedActions: true }));
    app.post(
      '/single',
      createPageMutationHandler({
        ...pageOptions,
        load: async () => ({ action: () => new Response('single') }),
      }),
    );
    for (const [path, text, status] of [
      ['/named', 'default', 200],
      ['/named?save', 'save', 200],
      ['/named?missing', 'Unknown action: missing', 404],
      ['/named?constructor', 'Unknown action: constructor', 404],
      ['/named?__proto__', 'Unknown action: __proto__', 404],
      ['/named?valueOf', 'Unknown action: valueOf', 404],
      ['/named?toString', 'Unknown action: toString', 404],
      ['/single', 'single', 200],
    ] as const) {
      const response = await app.fetch(new Request('https://app.test' + path, { method: 'POST' }));
      expect(await response.text()).toBe(text);
      expect(response.status).toBe(status);
    }
  });
  it.each([
    ['/named?delete', '/named'],
    ['/named?delete&page=2', '/named?page=2'],
    ['/named?delete=1&page=2', '/named?page=2'],
    ['/named?&delete&page=2', '/named?page=2'],
    ['/named?delete&delete=x&page=2', '/named?delete=x&page=2'],
    ['/named?delete&q=a%20b&flag', '/named?q=a%20b&flag'],
  ])('drops only the named action key when c.redirect() carries %s', async (path, location) => {
    const app = new Hono();
    const runtime = createRoutingRuntime(app, { nodeTarget: true });
    app.use(runtime.contextMiddleware);
    const redirectTo = (location: string) => (c: CloudContext) => c.redirect(location);
    app.post(
      '/named',
      createPageMutationHandler({
        ...pageOptions,
        load: async () => ({ actions: { delete: redirectTo('/named') } }),
        namedActions: true,
      }),
    );
    const response = await app.fetch(new Request('https://app.test' + path, { method: 'POST' }));
    expect(response.headers.get('location')).toBe(location);
  });
  describe('the named action key around the action', () => {
    function createNamedActionApp(pagePattern = '/named') {
      const app = new Hono();
      const runtime = createRoutingRuntime(app, { nodeTarget: true });
      app.use(runtime.contextMiddleware);
      app.use(createPageRouteMarker(matchedRoutes, { notFoundPage: false }));
      app.use(async (c, next) => (c.req.header('x-anon') ? c.redirect('/login') : next()));
      app.post(
        '/api/x',
        createHttpRouteHandler(
          async () => ({ POST: (c: CloudContext) => c.redirect('/done') }),
          'POST',
        ),
      );
      app.on(
        ['POST', 'PUT'],
        pagePattern,
        createPageMutationHandler({
          ...pageOptions,
          load: async () => ({
            actions: {
              delete: (c: CloudContext) => c.redirect('/named'),
              update: (c: CloudContext) => c.redirect('/named', 303),
              move: (c: CloudContext) => c.redirect('/named-v2', 307),
              moveTab: (c: CloudContext) => c.redirect('/named-v2?tab=details', 307),
              moveHash: (c: CloudContext) => c.redirect('/named-v2?tab=details#top', 307),
              moveReset: (c: CloudContext) => c.redirect('/named-v2?', 307),
              replace: (c: CloudContext) => c.redirect('/named-v2?tab=details', 302),
              moveKey: (c: CloudContext) => c.redirect('/named-v2?tab=1&moveKey=x', 307),
              moveSame: (c: CloudContext) => c.redirect('/named-v2?moveSame', 307),
              toArchive: (c: CloudContext) => c.redirect('/named?archive', 307),
              toArchiveHere: (c: CloudContext) => c.redirect('/named?', 307),
              go: (c: CloudContext) => c.rewrite('/api/x'),
              goWithQuery: (c: CloudContext) => c.rewrite('/api/x?q=1'),
              save: () => undefined,
            },
          }),
          namedActions: true,
        }),
      );
      return app;
    }

    it.each([
      ['POST', '/named?delete&page=2', 'middleware', '/login?page=2'],
      ['POST', '/named?move&page=2', 'a 307 redirect', '/named-v2?move&page=2'],
      ['POST', '/named?moveTab&page=2', 'a 307 redirect', '/named-v2?moveTab&tab=details&page=2'],
      [
        'POST',
        '/named?moveTab&moveTab=secondary&page=2',
        'a 307 redirect',
        '/named-v2?moveTab&tab=details&moveTab=secondary&page=2',
      ],
      ['PUT', '/named?replace&page=2', 'a 302 redirect', '/named-v2?replace&tab=details&page=2'],
      [
        'PUT',
        '/named?&replace=1&page=2',
        'a 302 redirect',
        '/named-v2?replace=1&tab=details&page=2',
      ],
      ['POST', '/named?replace&page=2', 'a 302 redirect', '/named-v2?tab=details&page=2'],
      [
        'POST',
        '/named?moveHash&page=2',
        'a 307 redirect',
        '/named-v2?moveHash&tab=details&page=2#top',
      ],
      ['POST', '/named?moveReset&page=2', 'a 307 redirect', '/named-v2?moveReset'],
      ['POST', '/named?moveKey&page=2', 'a 307 redirect', '/named-v2?moveKey=x&tab=1&page=2'],
      ['POST', '/named?moveSame', 'a 307 redirect', '/named-v2?moveSame'],
      ['PUT', '/named?toArchive&page=2', 'a 307 redirect', '/named?archive=&page=2'],
      ['PUT', '/named?toArchiveHere&page=2', 'a 307 redirect', '/named?toArchiveHere'],
      ['PUT', '/named?delete&page=2', 'a 302 redirect', '/named?delete&page=2'],
      ['PUT', '/named?update&page=2', 'a 303 redirect', '/named?page=2'],
      ['POST', '/named?go&page=2', 'a rewrite', '/done?page=2'],
      ['POST', '/named?goWithQuery&page=2', 'a rewrite with its own query', '/done'],
    ])('%s %s through %s redirects to %s', async (method, path, through, location) => {
      const response = await createNamedActionApp().fetch(
        new Request('https://app.test' + path, {
          method,
          headers: through === 'middleware' ? { 'x-anon': '1' } : {},
        }),
      );
      expect(response.headers.get('location')).toBe(location);
    });

    it.each([
      ['/named?delete&page=2', 'page=2', 'a redirect', '/named'],
      ['/named?update&tab=a&page=2&q=x', 'page=2&q=x', 'a 303 redirect', '/named?tab=a'],
      ['/named?move&page=2', 'page=2', 'a 307 redirect', '/named-v2?move'],
      ['/named?moveTab&page=2', 'page=2', 'a 307 redirect', '/named-v2?moveTab&tab=details'],
      ['/named?delete&page=2', 'page=2', 'middleware', '/login'],
      ['/named?go&page=2', 'page=2', 'a rewrite', '/done'],
      ['/named?delete&page=2', 'page=3', 'a redirect', '/named?page=2'],
    ])(
      'POST %s that preserves %s through %s redirects to %s',
      async (path, preserved, through, location) => {
        const response = await createNamedActionApp().fetch(
          new Request('https://app.test' + path, {
            method: path.includes('update') ? 'PUT' : 'POST',
            headers: {
              'X-VoidPages-Preserved-Query': preserved,
              ...(through === 'middleware' ? { 'x-anon': '1' } : {}),
            },
          }),
        );
        expect(response.headers.get('location')).toBe(location);
      },
    );

    it('keeps the preserved query in the page URL when the action renders the page again', async () => {
      const response = await createNamedActionApp().fetch(
        new Request('https://app.test/named?save&page=2', {
          method: 'POST',
          headers: {
            'x-voidpages': 'true',
            'X-VoidPages-Version': PAGES_PROTOCOL_VERSION,
            'X-VoidPages-Preserved-Query': 'page=2',
          },
        }),
      );
      expect(decodePageData<{ url: string }>(await response.json()).url).toBe('/named?page=2');
    });

    it('marks the request for a one-argument middleware that answers first', async () => {
      const app = new Hono();
      const runtime = createRoutingRuntime(app, { nodeTarget: true });
      app.use(runtime.contextMiddleware);
      app.use(createPageRouteMarker(matchedRoutes, { notFoundPage: false }));
      app.use('/named', async (c) => c.redirect('/maintenance'));
      app.post('/named', createPageMutationHandler({ ...pageOptions, namedActions: true }));
      const response = await app.fetch(
        new Request('https://app.test/named?delete&page=2', { method: 'POST' }),
      );
      expect(response.headers.get('location')).toBe('/maintenance?page=2');
    });

    it('does not mark preserved page parameters as an action before a middleware redirect', async () => {
      const app = new Hono();
      const runtime = createRoutingRuntime(app, { nodeTarget: true });
      app.use(runtime.contextMiddleware);
      app.use(createPageRouteMarker(matchedRoutes, { notFoundPage: false }));
      app.use('/named', async (c) => c.redirect('/login?tab=profile', 307));
      app.post('/named', createPageMutationHandler({ ...pageOptions, namedActions: true }));

      const response = await app.fetch(
        new Request('https://app.test/named?delete=confirm&page=2', {
          method: 'POST',
          headers: { 'X-VoidPages-Preserved-Query': 'delete=confirm&page=2' },
        }),
      );

      expect(response.status).toBe(307);
      expect(response.headers.get('location')).toBe('/login?tab=profile');
    });

    it.each([
      ['middleware', '/named', 'default'],
      ['middleware', '/named?delete=confirm', 'delete'],
      ['rule', '/named', 'default'],
      ['rule', '/named?delete=confirm', 'delete'],
    ])(
      'a %s rewrite to %s selects %s with a preserved page query',
      async (kind, destination, action) => {
        const app = new Hono();
        const runtime = createRoutingRuntime(app, { nodeTarget: true });
        app.use(runtime.contextMiddleware);
        app.use(createPageRouteMarker(matchedRoutes, { notFoundPage: false }));
        if (kind === 'middleware') {
          app.use('/source', (c) => (c as RoutingContext).rewrite(destination));
        } else {
          app.use(
            runtime.routingMiddleware([
              { source: '/source', destination, status: 200, force: true },
            ]),
          );
        }
        app.post(
          '/named',
          createPageMutationHandler({
            ...pageOptions,
            namedActions: true,
            load: async () => ({
              actions: {
                default: () => new Response('default'),
                delete: () => new Response('delete'),
              },
            }),
          }),
        );

        const response = await app.fetch(
          new Request('https://app.test/source?delete=confirm', {
            method: 'POST',
            headers: { 'X-VoidPages-Preserved-Query': 'delete=confirm' },
          }),
        );

        expect(response.status).toBe(200);
        expect(await response.text()).toBe(action);
      },
    );

    it('sends the given location when another route answers a catch-all page pattern', async () => {
      const response = await createNamedActionApp('/*').fetch(
        new Request('https://app.test/api/x?return=/a&page=2', { method: 'POST' }),
      );
      expect(response.headers.get('location')).toBe('/done');
    });

    it('sends the given location when a tagged Void route answers before a catch-all page', async () => {
      const app = new Hono();
      const runtime = createRoutingRuntime(app, { nodeTarget: true });
      app.use(runtime.contextMiddleware);
      app.use(createPageRouteMarker(matchedRoutes, { notFoundPage: false }));
      app.use(async (c, next) => (c.req.header('x-anon') ? c.redirect('/login') : next()));
      app.all(
        '/api/auth/*',
        markRouteHandler(async () => new Response('auth')),
      );
      app.post('/*', createPageMutationHandler({ ...pageOptions, namedActions: true }));
      const response = await app.fetch(
        new Request('https://app.test/api/auth/callback?code=1&state=2', {
          method: 'POST',
          headers: { 'x-anon': '1' },
        }),
      );
      expect(response.headers.get('location')).toBe('/login');
    });

    it('sends the given location when a catch-all page passes its no-slash URL to the fallback', async () => {
      const app = new Hono();
      const runtime = createRoutingRuntime(app, { nodeTarget: true });
      app.use(runtime.contextMiddleware);
      app.use(createPageRouteMarker(matchedRoutes, { notFoundPage: false }));
      app.use(async (c, next) => (c.req.header('x-anon') ? c.redirect('/login') : next()));
      // As the routing compiler registers pages/parts/[...slug] with trailingSlash:
      // without the slash, so the route also matches the URL without one.
      app.post(
        '/parts/:slug{.+}',
        createPageMutationHandler({
          ...pageOptions,
          load: async () => ({ actions: { delete: () => undefined } }),
          namedActions: true,
          trailingSlash: true,
          catchAllParam: 'slug',
        }),
      );
      const headers = { 'x-anon': '1' };
      const passed = await app.fetch(
        new Request('https://app.test/parts/a?delete&page=2', { method: 'POST', headers }),
      );
      expect(passed.headers.get('location')).toBe('/login');
      // The URL with the slash renders the page, so its action key still counts.
      const rendered = await app.fetch(
        new Request('https://app.test/parts/a/?delete&page=2', { method: 'POST', headers }),
      );
      expect(rendered.headers.get('location')).toBe('/login?page=2');
    });

    it('leaves the key out of the page URL when the action renders the page again', async () => {
      const response = await createNamedActionApp().fetch(
        new Request('https://app.test/named?save&page=2', {
          method: 'POST',
          headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
        }),
      );
      expect(decodePageData<{ url: string }>(await response.json()).url).toBe('/named?page=2');
    });
  });
  it.each([
    ['middleware', 'GET', '/app/account?tab=1', '/maintenance', '/app/account?tab=1'],
    ['rule', 'GET', '/app/account?tab=1', '/maintenance', '/app/account?tab=1'],
    ['middleware', 'GET', '/app/caf%C3%A9', '/maintenance', '/app/café'],
    ['middleware', 'GET', '/app/account?tab=1', '/maintenance?mode=read', '/app/account?tab=1'],
    ['middleware', 'POST', '/app/account?save&tab=1', '/maintenance', '/app/account?tab=1'],
    ['rule', 'POST', '/app/account?save&tab=1', '/maintenance', '/app/account?tab=1'],
    // The destination's query selects the action; the original query has no key.
    ['middleware', 'POST', '/app/account?tab=1', '/maintenance?save&tab=1', '/app/account?tab=1'],
    ['rule', 'POST', '/app/account?tab=1', '/maintenance?save&tab=1', '/app/account?tab=1'],
  ])(
    'preserves public page and head URLs after a %s rewrite of %s %s to %s',
    async (kind, method, path, destination, url) => {
      const app = new Hono();
      const runtime = createRoutingRuntime(app, { nodeTarget: true });
      app.use(runtime.contextMiddleware);
      app.use(createPageRouteMarker(matchedRoutes, { notFoundPage: false }));
      if (kind === 'middleware') {
        app.use('/app/*', (c) => (c as RoutingContext).rewrite(destination));
      } else {
        app.use(
          runtime.routingMiddleware([{ source: '/app/*', destination, status: 200, force: true }]),
        );
      }
      const options = {
        ...pageOptions,
        headConfig: { meta: [{ property: 'og:image', content: 'preview.png' }] },
      };
      app.get('/maintenance', createPageGetHandler(options));
      app.post(
        '/maintenance',
        createPageMutationHandler({
          ...options,
          load: async () => ({ actions: { save: () => undefined } }),
          namedActions: true,
        }),
      );
      const response = await app.fetch(
        new Request('https://app.test' + path, {
          method,
          headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
        }),
      );
      const page = decodePageData(await response.json());
      expect(page).toMatchObject({
        url,
        head: {
          meta: [{ property: 'og:image', content: 'https://app.test/app/preview.png' }],
        },
      });
      expect(page).not.toHaveProperty('query');
    },
  );
  describe('c.isPageRequest() and the request kind in global middleware', () => {
    type KindProbe = { at: string; page: boolean; nav: boolean; pre: boolean };
    const pageData = {
      'x-voidpages': 'true',
      'X-VoidPages-Version': PAGES_PROTOCOL_VERSION,
    };
    // Mirrors a compiled Pages app: routing context, the page route marker,
    // then app middleware ahead of the page, server and not-found routes.
    function createKindApp({
      notFoundPage = true,
      trailingSlash = false,
      fallbackRules = undefined as Array<RoutingRule> | undefined,
      loaderReadsKind = true,
      middleware = (c: Context, at: string, probes: Array<KindProbe>) => {
        probes.push({
          at,
          page: c.isPageRequest(),
          nav: c.isClientNavigation(),
          pre: c.isPrefetch(),
        });
      },
    } = {}) {
      const app = new Hono();
      const routing = createRoutingRuntime(app, { nodeTarget: true });
      const probes: Array<KindProbe> = [];
      app.use(routing.contextMiddleware);
      // As a compiled app does: the marker and the fallback share this routing.
      const fallbackRouting = {
        routing,
        fallbackRules,
        trailingSlash,
        pagePatterns: trailingSlash ? [/^\/page\/$/] : undefined,
      };
      app.use(
        createPageRouteMarker(matchedRoutes, {
          notFoundPage: notFoundPage ? fallbackRouting : false,
        }),
      );
      app.use(async (c, next) => {
        middleware(c, 'before', probes);
        await next();
        middleware(c, 'after', probes);
      });
      app.get(
        '/page',
        createPageGetHandler({
          ...pageOptions,
          render: async (page: { documentProps?: true }) =>
            `<html>${page.documentProps ? 'document props' : 'shared props'}</html>`,
          load: async () => ({
            loader: defineHandler((c) => {
              if (!loaderReadsKind) {
                return {};
              }
              probes.push({
                at: 'loader',
                page: c.isPageRequest(),
                nav: c.isClientNavigation(),
                pre: c.isPrefetch(),
              });
              return {};
            }),
          }),
        }),
      );
      app.post(
        '/page',
        createPageMutationHandler({
          ...pageOptions,
          load: async () => ({
            action: defineHandler((c) => {
              probes.push({
                at: 'action',
                page: c.isPageRequest(),
                nav: c.isClientNavigation(),
                pre: c.isPrefetch(),
              });
              return c.redirect('/page', 303);
            }),
          }),
        }),
      );
      app.get(
        '/api/items',
        createHttpRouteHandler(async () => ({ GET: (c: CloudContext) => c.json([]) }), 'GET'),
      );
      app.notFound(
        createPagesFallback({
          ...fallbackRouting,
          errors: createErrorRenderer({ projectRoot: '/project', homeDir: '/home' }),
          pageNotFound: async (c) => c.html('<p>Not found</p>', 404),
        }),
      );
      return { app, probes };
    }
    const at = (probes: Array<KindProbe>, where: string) =>
      probes.find((probe) => probe.at === where);

    it.each([
      ['a full page load', { Accept: 'text/html' }, { page: true, nav: false, pre: false }],
      ['a client navigation', pageData, { page: true, nav: true, pre: false }],
      ['a prefetch', { ...pageData, Purpose: 'prefetch' }, { page: true, nav: true, pre: true }],
    ])('answers for %s, the same before and after next()', async (_, headers, kind) => {
      const { app, probes } = createKindApp();
      const response = await app.fetch(new Request('https://app.test/page', { headers }));
      expect(response.status).toBe(200);
      expect(probes).toEqual([
        { at: 'before', ...kind },
        { at: 'loader', ...kind },
        { at: 'after', ...kind },
      ]);
    });

    it('answers in a page action and in the middleware around it', async () => {
      const { app, probes } = createKindApp();
      await app.fetch(new Request('https://app.test/page', { method: 'POST', headers: pageData }));
      const kind = { page: true, nav: true, pre: false };
      expect(probes).toEqual([
        { at: 'before', ...kind },
        { at: 'action', ...kind },
        { at: 'after', ...kind },
      ]);
    });

    it('answers false for a server route, and changes nothing about its response', async () => {
      const { app, probes } = createKindApp();
      const response = await app.fetch(
        new Request('https://app.test/api/items', {
          headers: { ...pageData, Purpose: 'prefetch' },
        }),
      );
      expect(await response.json()).toEqual([]);
      expect(at(probes, 'before')).toEqual({ at: 'before', page: false, nav: false, pre: false });
      expect(response.headers.has('Vary')).toBe(false);
    });

    it('answers again for the destination of a c.rewrite()', async () => {
      const { app, probes } = createKindApp();
      app.get(
        '/api/alias',
        createHttpRouteHandler(
          async () => ({ GET: (c: CloudContext) => c.rewrite('/page') }),
          'GET',
        ),
      );
      await app.fetch(new Request('https://app.test/api/alias', { headers: pageData }));
      const none = { page: false, nav: false, pre: false };
      const kind = { page: true, nav: true, pre: false };
      expect(probes).toEqual([
        { at: 'before', ...none },
        { at: 'before', ...kind },
        { at: 'loader', ...kind },
        { at: 'after', ...kind },
        { at: 'after', ...none },
      ]);
    });

    it.each([
      ['an unmatched URL with a not-found page', '/missing', true, true],
      ['an unmatched URL without a not-found page', '/missing', false, false],
      ['an unmatched file path', '/missing.png', true, false],
      ['an unmatched API path', '/api/missing', true, false],
    ])('answers for %s', async (_, path, notFoundPage, page) => {
      const { app, probes } = createKindApp({ notFoundPage });
      await app.fetch(new Request('https://app.test' + path, { headers: { Accept: 'text/html' } }));
      expect(at(probes, 'before')).toEqual({ at: 'before', page, nav: false, pre: false });
    });

    it.each([
      ['drops a trailing slash', '/missing/', false, 301, false],
      ['adds a trailing slash', '/missing', true, 301, false],
      ['renders the not-found page with the slash', '/missing/', true, 404, true],
    ])('answers as the fallback does when it %s', async (_, path, trailingSlash, status, page) => {
      const { app, probes } = createKindApp({ trailingSlash });
      const response = await app.fetch(
        new Request('https://app.test' + path, { headers: { Accept: 'text/html' } }),
      );
      expect(response.status).toBe(status);
      expect(at(probes, 'before')).toEqual({ at: 'before', page, nav: false, pre: false });
    });

    it('answers false for an unmatched URL that a fallback rule rewrites or redirects', async () => {
      const { app, probes } = createKindApp({
        fallbackRules: [
          { source: '/old/*', destination: '/api/items', status: 200 },
          { source: '/moved', destination: '/elsewhere', status: 301 },
        ],
      });
      const html = { headers: { Accept: 'text/html' } };
      const rewritten = await app.fetch(new Request('https://app.test/old/a', html));
      expect(await rewritten.json()).toEqual([]);
      const moved = await app.fetch(new Request('https://app.test/moved', html));
      expect(moved.status).toBe(301);
      const none = { page: false, nav: false, pre: false };
      expect(probes.filter((probe) => probe.at === 'before')).toEqual([
        { at: 'before', ...none },
        { at: 'before', ...none },
        { at: 'before', ...none },
      ]);
    });

    it('answers for the page a fallback rule rewrites to', async () => {
      const { app, probes } = createKindApp({
        fallbackRules: [{ source: '/legacy', destination: '/page', status: 200 }],
      });
      const response = await app.fetch(
        new Request('https://app.test/legacy', { headers: { Accept: 'text/html' } }),
      );
      expect(response.status).toBe(200);
      const page = { page: true, nav: false, pre: false };
      expect(probes.filter((probe) => probe.at === 'before')).toEqual([
        { at: 'before', page: false, nav: false, pre: false },
        { at: 'before', ...page },
      ]);
    });

    it('answers the prerender runner as it would a document load and a navigation', async () => {
      const { app, probes } = createKindApp();
      const fetch = worker({ app });
      const runner = { __VOID_PRERENDER: '1' };
      // The page's HTML file, then its page data file, as the runner fetches them.
      await fetch(new Request('http://localhost/page'), runner, context);
      await fetch(
        new Request('http://localhost/page', {
          headers: { Accept: 'application/json', [PAGES_PRERENDER_HEADER]: 'true', ...pageData },
        }),
        runner,
        context,
      );
      const document = { page: true, nav: false, pre: false };
      // The file serves prefetches too, so it never answers as one.
      const navigation = { page: true, nav: true, pre: false };
      expect(probes).toEqual([
        { at: 'before', ...document },
        { at: 'loader', ...document },
        { at: 'after', ...document },
        { at: 'before', ...navigation },
        { at: 'loader', ...navigation },
        { at: 'after', ...navigation },
      ]);
    });

    it('keeps a full page load out of navigations once middleware asks how it was requested', async () => {
      const asked = createKindApp({
        loaderReadsKind: false,
        middleware: (c, where) => {
          if (where === 'before' && c.isPageRequest()) {
            c.isClientNavigation();
          }
        },
      });
      const response = await asked.app.fetch(
        new Request('https://app.test/page', { headers: { Accept: 'text/html' } }),
      );
      expect(await response.text()).toBe('<html>document props</html>');

      // Asking only whether the request renders a page leaves the props shared.
      const pageOnly = createKindApp({
        loaderReadsKind: false,
        middleware: (c) => {
          c.isPageRequest();
        },
      });
      const shared = await pageOnly.app.fetch(
        new Request('https://app.test/page', { headers: { Accept: 'text/html' } }),
      );
      expect(await shared.text()).toBe('<html>shared props</html>');
    });

    it('makes a page response vary on Purpose when middleware asks c.isPrefetch()', async () => {
      const { app } = createKindApp({
        loaderReadsKind: false,
        middleware: (c, where) => {
          if (where === 'before') {
            c.isPrefetch();
          }
        },
      });
      const response = await app.fetch(
        new Request('https://app.test/page', { headers: { ...pageData, Purpose: 'prefetch' } }),
      );
      expect(response.headers.get('Vary')).toMatch(/purpose/i);
    });
  });
  it('executes the real page loader and protocol', async () => {
    const app = new Hono();
    app.get(
      '/page',
      createPageGetHandler({
        ...pageOptions,
        load: async () => ({ loader: () => ({ title: 'loaded' }) }),
      }),
    );
    const response = await app.fetch(
      new Request('https://app.test/page', {
        headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
      }),
    );
    expect(decodePageData<{ props: unknown }>(await response.json()).props).toEqual({
      title: 'loaded',
    });
  });
  it('publishes a validated query only when the page exports its loader schema', async () => {
    const app = new Hono();
    const query = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: () => ({ value: { page: 2 } }),
      },
    } satisfies StandardSchemaV1;
    const loader = defineHandler.withValidator({ query })(() => ({}));
    app.get(
      '/raw',
      createPageGetHandler({
        ...pageOptions,
        load: async () => ({ exposeQuery: true, loader }),
      }),
    );
    app.get(
      '/parsed',
      createPageGetHandler({
        ...pageOptions,
        load: async () => ({ exposeQuery: true, query, loader }),
      }),
    );
    const read = async (path: string) => {
      const response = await app.request(path + '?page=2', {
        headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
      });
      return decodePageData(await response.json());
    };
    const raw = await read('/raw');
    expect(raw).toMatchObject({ url: '/raw?page=2' });
    expect(raw).not.toHaveProperty('query');
    expect(await read('/parsed')).toMatchObject({
      url: '/parsed?page=2',
      query: { page: 2 },
    });
  });
  it('wraps the page title with a titleTemplate from middleware headDefaults', async () => {
    const app = new Hono();
    app.use(
      '/admin/*',
      defineMiddleware(async (c, next) => {
        c.set('headDefaults', { ...c.get('headDefaults'), titleTemplate: '%s | Admin' });
        await next();
      }),
    );
    const options = {
      ...pageOptions,
      headConfig: { titleTemplate: '%s | My Site' },
      load: async () => ({ loader: () => ({}), head: () => ({ title: 'Users' }) }),
    };
    app.get('/admin/users', createPageGetHandler(options));
    app.get('/users', createPageGetHandler(options));
    const title = async (path: string) => {
      const response = await app.fetch(
        new Request('https://app.test' + path, {
          headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
        }),
      );
      return decodePageData<{ head?: { title?: string } }>(await response.json()).head?.title;
    };
    expect(await title('/admin/users')).toBe('Users | Admin');
    expect(await title('/users')).toBe('Users | My Site');
  });
  it('lets a page head replace or skip the titleTemplate', async () => {
    const app = new Hono();
    app.use(
      '/admin/*',
      defineMiddleware(async (c, next) => {
        c.set('headDefaults', { ...c.get('headDefaults'), titleTemplate: '%s | Admin' });
        await next();
      }),
    );
    const own = defineHead(() => ({ title: 'Reports', titleTemplate: '%s - Team' }));
    const skip = defineHead(() => ({ title: 'My App | Q&A', titleTemplate: '' }));
    const page = (head: typeof own) =>
      createPageGetHandler({
        ...pageOptions,
        headConfig: { titleTemplate: '%s | My App' },
        load: async () => ({ loader: () => ({}), head }),
      });
    app.get('/admin/reports', page(own));
    app.get('/reports', page(own));
    app.get('/admin/home', page(skip));
    app.get('/', page(skip));
    const title = async (path: string) => {
      const response = await app.fetch(
        new Request('https://app.test' + path, {
          headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
        }),
      );
      return decodePageData<{ head?: { title?: string } }>(await response.json()).head?.title;
    };
    expect(await title('/admin/reports')).toBe('Reports - Team');
    expect(await title('/reports')).toBe('Reports - Team');
    expect(await title('/admin/home')).toBe('My App | Q&A');
    expect(await title('/')).toBe('My App | Q&A');
  });
  it('sends the title template that applied with the page head, for client-side titles', async () => {
    const app = new Hono();
    const page = (head?: ReturnType<typeof defineHead>) =>
      createPageGetHandler({
        ...pageOptions,
        headConfig: { titleTemplate: '%s | My App' },
        load: async () => ({ loader: () => ({}), ...(head && { head }) }),
      });
    app.get('/reports', page(defineHead(() => ({ title: 'Reports', titleTemplate: '%s - Team' }))));
    app.get('/home', page(defineHead(() => ({ title: 'My App', titleTemplate: '' }))));
    app.get('/plain', page());
    const head = async (path: string) => {
      const response = await app.fetch(
        new Request('https://app.test' + path, {
          headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
        }),
      );
      return decodePageData<{ head?: Record<string, unknown> }>(await response.json()).head;
    };
    expect(await head('/reports')).toEqual({ title: 'Reports - Team', titleTemplate: '%s - Team' });
    expect(await head('/home')).toEqual({ title: 'My App' });
    expect(await head('/plain')).toEqual({ titleTemplate: '%s | My App' });
  });
  it('redirects extensionless Pages requests to trailing slashes without changing APIs or files', async () => {
    const app = new Hono();
    const routing = createRoutingRuntime(app, { nodeTarget: true });
    app.notFound(
      createPagesFallback({
        routing,
        errors: createErrorRenderer({ projectRoot: '/project', homeDir: '/home' }),
        trailingSlash: true,
      }),
    );
    app.get('/posts/', (c) => c.text('posts'));
    const response = await app.request('https://app.test/posts?sort=new');
    expect(response.status).toBe(301);
    expect(response.headers.get('location')).toBe('https://app.test/posts/?sort=new');
    expect((await app.request('https://app.test/posts/')).status).toBe(200);
    for (const path of ['/api/missing', '/file.css', '/unknown/']) {
      const missing = await app.request('https://app.test' + path);
      expect(missing.status).toBe(404);
      expect(missing.headers.has('location')).toBe(false);
    }
  });
  it.each([
    [{ Accept: 'text/html' }, true],
    [{}, true],
    [{ Accept: 'application/json' }, false],
    [{ Accept: '*/*', 'Sec-Fetch-Dest': 'image' }, false],
    [{ Accept: 'application/json', 'X-VoidPages': 'true' }, true],
  ] as const)(
    'uses the app not-found component only for page requests: %j',
    async (headers, page) => {
      const app = new Hono();
      const routing = createRoutingRuntime(app, { nodeTarget: true });
      app.notFound(
        createPagesFallback({
          routing,
          errors: createErrorRenderer({ projectRoot: '/project', homeDir: '/home' }),
          pageNotFound: async (c) => c.html('<h1>App not found</h1>', 404),
        }),
      );
      const response = await app.request('https://app.test/missing', { headers });
      expect(response.status).toBe(404);
      expect((await response.text()).includes('App not found')).toBe(page);
    },
  );
  it('serves static files before canonicalizing dynamic trailing-slash Pages URLs', async () => {
    const app = new Hono();
    const routing = createRoutingRuntime(app, { nodeTarget: true });
    app.notFound(
      createPagesFallback({
        routing,
        errors: createErrorRenderer({ projectRoot: '/project', homeDir: '/home' }),
        trailingSlash: true,
        pagePatterns: [/^\/(.+)\/$/],
      }),
    );
    const files = new Map([
      ['/assets/app.js', 'text/javascript'],
      ['/favicon.ico', 'image/x-icon'],
      ['/terms.html', 'text/html'],
      ['/terms', 'text/html'],
      ['/LICENSE', 'text/plain'],
      ['/about', 'text/html'],
      ['/about/', 'text/html'],
    ]);
    const env = {
      ASSETS: {
        fetch: async (request: Request) => {
          const path = new URL(request.url).pathname;
          if (path === '/terms/') {
            return Response.redirect('https://app.test/terms', 307);
          }
          const type = files.get(path);
          return type
            ? new Response('file', { headers: { 'Content-Type': type } })
            : new Response('missing', { status: 404 });
        },
      },
    };
    for (const path of ['/assets/app.js', '/favicon.ico', '/terms.html', '/terms', '/LICENSE']) {
      const response = await app.fetch(new Request('https://app.test' + path), env);
      expect(response.status, path).toBe(200);
      expect(await response.text(), path).toBe('file');
    }
    for (const path of ['/about', '/users/alice.smith']) {
      const response = await app.fetch(new Request('https://app.test' + path + '?q=1'), env);
      expect(response.status, path).toBe(301);
      expect(response.headers.get('location')).toBe('https://app.test' + path + '/?q=1');
    }
  });

  it('tries Pages assets before fallbacks and distinguishes files, API requests and unknown documents', async () => {
    const app = new Hono();
    const routing = createRoutingRuntime(app, { nodeTarget: true });
    app.use(routing.contextMiddleware);
    app.notFound(
      createPagesFallback({
        routing,
        errors: createErrorRenderer({ projectRoot: '/project', homeDir: '/home' }),
        fallbackRules: [{ source: '/old', destination: '/new', status: 200 }],
      }),
    );
    app.get('/new', (c) => c.text('fallback'));
    const env = {
      ASSETS: {
        fetch: async (request: Request) =>
          new URL(request.url).pathname === '/old'
            ? new Response('asset')
            : new Response('missing', { status: 404 }),
      },
    };
    expect(await (await app.fetch(new Request('https://app.test/old'), env)).text()).toBe('asset');
    const doc = await app.fetch(new Request('https://app.test/missing'), env);
    expect(doc.headers.get('X-Void-No-Match')).toBe('1');
    const file = await app.fetch(new Request('https://app.test/file.css'), env);
    expect(file.headers.has('X-Void-No-Match')).toBe(false);
    const api = await app.fetch(new Request('https://app.test/api/missing'), env);
    expect(await api.text()).toBe('Not Found');
    expect(api.headers.has('X-Void-No-Match')).toBe(false);
  });
  it('renders SSR documents, fetches files and applies Node fallback before rendering', async () => {
    const app = new Hono();
    const routing = createRoutingRuntime(app, { nodeTarget: true });
    app.use(routing.contextMiddleware);
    app.get('/new', (c) => c.text('fallback'));
    app.notFound(
      createSsrFallback({
        routing,
        nodeTarget: true,
        fallbackRules: [{ source: '/old', destination: '/new', status: 200 }],
        load: async () => ({ render: async () => new Response('rendered') }),
        assets: async () => ({ css: '', body: '', preloads: '' }),
      }),
    );
    expect(await (await app.fetch(new Request('https://app.test/old'))).text()).toBe('fallback');
    expect(await (await app.fetch(new Request('https://app.test/document'))).text()).toBe(
      'rendered',
    );
    expect((await app.fetch(new Request('https://app.test/file.css'))).status).toBe(404);
  });
});

describe('typed error rendering', () => {
  it.each([
    [404, 'Not Found'],
    [500, 'Internal Server Error'],
  ] as const)(
    'serves an HTML %s page when custom assets are unavailable',
    async (status, title) => {
      const app = new Hono();
      const errors = createErrorRenderer({ projectRoot: '/project', homeDir: '/home' });
      app.get('/page', (c) => errors.serveCustomPage(c, status, title));
      const response = await app.fetch(new Request('https://app.test/page'), {
        ASSETS: {
          fetch: async () => {
            throw new Error('assets unavailable');
          },
        },
      });
      expect(response.status).toBe(status);
      expect(response.headers.get('content-type')).toContain('text/html');
      expect(await response.text()).toContain(String(status));
    },
  );
  it.each([404, 500] as const)('serves a custom %s page unchanged', async (status) => {
    const app = new Hono();
    const errors = createErrorRenderer({ projectRoot: '/project', homeDir: '/home' });
    app.get('/page', (c) => errors.serveCustomPage(c, status, 'Custom error'));
    const body = '<html><body>Custom error page</body></html>';
    const fetch = async (request: Request) =>
      new URL(request.url).pathname === `/${status}.html`
        ? new Response(body)
        : new Response('Not Found', { status: 404 });
    const response = await app.fetch(new Request('https://app.test/page'), { ASSETS: { fetch } });
    expect(response.status).toBe(status);
    expect(await response.text()).toBe(body);
  });
  it('escapes exceptions and shows causes on the fallback in development and suppresses details in production', async () => {
    const cause = new Error('nested failure');
    cause.stack = 'Error: nested failure\n    at render (/project/pages/index.ts:12:3)';
    const error = new Error('<script>private</script>', { cause });
    const request = new Request('https://app.test/page');
    const dev = createErrorRenderer({ dev: true, projectRoot: '/project', homeDir: '/home' });
    const html = await dev.createResponse(request, 500, 'Internal Server Error', error).text();
    expect(html).toContain('data-void-page-error');
    expect(html).toContain(
      'Error: &lt;script&gt;private&lt;/script&gt;\nCaused by: Error: nested failure',
    );
    expect(html).toContain('pages/index.ts threw');
    expect(html).toContain('at render (/project/pages/index.ts:12:3)');
    // The dev client reloads the screen when a fix is saved.
    expect(html).toContain('src="/@id/virtual:void/binding-hint"');
    expect(html).not.toContain('data-void-error-overlay');
    const production = await createErrorRenderer({ projectRoot: '/project', homeDir: '/home' })
      .createResponse(request, 500, 'Internal Server Error', error)
      .text();
    expect(production).not.toContain('private');
    expect(production).not.toContain('nested failure');
    expect(production).not.toContain('dev only');
    expect(production).not.toContain('@vite/client');
  });
  it('keeps API/file errors plain and HEAD bodies empty', async () => {
    const errors = createErrorRenderer({ dev: true, projectRoot: '/project', homeDir: '/home' });
    for (const path of ['/api/error', '/file.css']) {
      expect(
        await errors
          .createResponse(
            new Request('https://app.test' + path),
            500,
            'Internal Server Error',
            new Error('private'),
          )
          .text(),
      ).toBe('Internal Server Error');
    }
    expect(
      await errors
        .createResponse(new Request('https://app.test/page', { method: 'HEAD' }), 404, 'Not Found')
        .text(),
    ).toBe('');
  });
  it.each(['custom'] as const)(
    'preserves replacement tokens in the %s error page overlay and captured CSS',
    async (page) => {
      const errors = createErrorRenderer({ dev: true, projectRoot: '/project', homeDir: '/home' });
      const message = "replacement tokens: $& $$ $` $'";
      const escapedMessage = "replacement tokens: $&amp; $$ $` $'";
      const css = '<style data-error-css>body::before { content: "$& $$ $`"; }</style>';
      const error = Object.assign(new Error(message, { cause: new Error(message) }), {
        __voidPageAssetTags: { css },
      });
      error.stack = `Error: ${message}`;
      const app = new Hono();
      app.get('/error', (c) => errors.serveCustomPage(c, 500, 'Internal Server Error', error));
      const response = await app.fetch(new Request('https://app.test/error'), {
        ASSETS: {
          fetch: async () =>
            page === 'custom'
              ? new Response('<!doctype html><html><head></head><body>Custom error</body></html>')
              : new Response('Not Found', { status: 404 }),
        },
      });
      const html = await response.text();
      expect(response.status).toBe(500);
      expect(html).toContain(css);
      expect(html).toContain(`<p class="__void-error-message">${escapedMessage}</p>`);
      expect(html).toContain(`<pre>Error: ${escapedMessage}</pre>`);
      expect(html.match(/<!doctype html>/g)).toHaveLength(1);
      expect(html.match(/data-void-error-overlay role=/g)).toHaveLength(1);
    },
  );
  it('preserves HTTP exceptions and adds captured page CSS and dev overlay to custom 500 pages', async () => {
    const app = new Hono();
    const errors = createErrorRenderer({ dev: true, projectRoot: '/project', homeDir: '/home' });
    app.onError(errors.onError);
    app.get('/unauthorized', () => {
      throw new HTTPException(401, { message: 'Unauthorized' });
    });
    app.get('/error', () => {
      throw Object.assign(new Error('render failure'), {
        __voidPageAssetTags: { css: '<link rel="stylesheet" href="/page.css">' },
      });
    });
    expect((await app.fetch(new Request('https://app.test/unauthorized'))).status).toBe(401);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await app.fetch(new Request('https://app.test/error'), {
        ASSETS: {
          fetch: async () => new Response('<html><head></head><body>Custom error</body></html>'),
        },
      });
      expect(response.status).toBe(500);
      const body = await response.text();
      expect(body).toContain('Custom error');
      expect(body).toContain('/page.css');
      expect(body).toContain('render failure');
    } finally {
      log.mockRestore();
    }
  });
});

describe('typed client asset tags', () => {
  it('shares manifest cache and preserves route CSS cascade, imported preloads and island markdown entries', async () => {
    const manifest = {
      page: { file: 'page.js', imports: ['shared'], css: ['base.css'] },
      shared: { file: 'shared.js', css: ['shared.css'] },
      layout: { css: ['layout.css'] },
      component: { css: ['component.css'] },
      islands: { file: 'islands.js', imports: ['shared'] },
      md: { file: 'md.js', css: ['markdown.css'] },
    };
    const binding = vi.fn(async () => Response.json(manifest));
    const loader = createManifestLoader();
    const env = { ASSETS: { fetch: binding } };
    const request = new Request('https://app.test/page');
    const pages = createClientAssetTags(
      {
        entryId: 'page',
        entryUrl: '/page',
        kind: 'pages',
        pageCssKeys: { example: ['layout', 'component'] },
      },
      loader,
    );
    const tags = await pages(request, env, 'example');
    expect(tags.css).toBe(
      ['shared.css', 'base.css', 'layout.css', 'component.css']
        .map((file) => `<link rel="stylesheet" href="/${file}">`)
        .join('\n'),
    );
    expect(tags.preloads).toBe('<link rel="modulepreload" href="/shared.js">');
    const islands = createClientAssetTags(
      {
        entryId: 'islands',
        entryUrl: '/islands',
        kind: 'islands',
        extraEntryId: 'md',
        extraEntryUrl: '/md',
      },
      loader,
    );
    const islandTags = await islands(request, env);
    expect(islandTags.body).toBe(
      '<script type="module" src="/islands.js"></script>\n<script type="module" src="/md.js"></script>',
    );
    expect(islandTags.css).toContain('/markdown.css');
    expect(islandTags.preloads).not.toContain('/md.js');
    expect(binding).toHaveBeenCalledTimes(1);
  });

  it('preloads the active route chunks and their static imports with the entry graph', async () => {
    const manifest = {
      entry: { file: 'entry.js', imports: ['shared'], dynamicImports: ['layout', 'page', 'other'] },
      shared: { file: 'shared.js' },
      layout: { file: 'layout.js', imports: ['entry', 'shared', 'ui'] },
      page: { file: 'page.js', imports: ['ui', 'chart'], dynamicImports: ['lazy'] },
      ui: { file: 'ui.js' },
      chart: { file: 'chart.js', css: ['chart.css'] },
      lazy: { file: 'lazy.js' },
      other: { file: 'other.js', imports: ['other-dep'] },
      'other-dep': { file: 'other-dep.js' },
    };
    const loadManifest = async () => manifest;
    const options = {
      entryId: 'entry',
      entryUrl: '/entry',
      pageCssKeys: { example: ['layout', 'page'] },
    };
    const request = new Request('https://app.test/page');
    const pages = await createClientAssetTags({ ...options, kind: 'pages' }, loadManifest)(
      request,
      {},
      'example',
    );
    expect(pages.preloads).toBe(
      ['layout.js', 'page.js', 'shared.js', 'ui.js', 'chart.js']
        .map((file) => `<link rel="modulepreload" href="/${file}">`)
        .join('\n'),
    );
    expect(pages.css).toBe('<link rel="stylesheet" href="/chart.css">');
    // Island pages and layouts never run on the client.
    const islands = await createClientAssetTags({ ...options, kind: 'islands' }, loadManifest)(
      request,
      {},
      'example',
    );
    expect(islands.preloads).toBe('<link rel="modulepreload" href="/shared.js">');
  });

  it("links a chunk's stylesheets after those of its imports for every kind of page", async () => {
    const manifest = {
      entry: { file: 'entry.js', imports: ['reset', 'ui'], css: ['entry.css'] },
      reset: { file: 'reset.js', css: ['reset.css'] },
      ui: { file: 'ui.js', imports: ['reset'], css: ['ui.css'] },
      extra: { file: 'extra.js', imports: ['prose'], css: ['extra.css'] },
      prose: { file: 'prose.js', css: ['prose.css'] },
    };
    const styles = async (kind: 'ssr' | 'pages' | 'islands', extraEntryId?: string) => {
      const tags = await createClientAssetTags(
        { entryId: 'entry', entryUrl: '/entry', kind, extraEntryId },
        async () => manifest,
      )(new Request('https://app.test/'), {});
      return [...tags.css.matchAll(/href="\/([^"]+)"/g)].map((match) => match[1]);
    };
    const entryStyles = ['reset.css', 'ui.css', 'entry.css'];
    expect(await styles('ssr')).toEqual(entryStyles);
    expect(await styles('pages')).toEqual(entryStyles);
    expect(await styles('islands', 'extra')).toEqual([...entryStyles, 'prose.css', 'extra.css']);
  });

  it('links the CSS of the lazy chunks a render imported, once each', async () => {
    const manifest = {
      entry: { file: 'entry.js', dynamicImports: ['page'] },
      page: { file: 'page.js', imports: ['shared'], dynamicImports: ['chart', 'map'] },
      shared: { file: 'shared.js', css: ['shared.css'] },
      chart: { file: 'chart.js', imports: ['shared', 'axis'], css: ['chart.css'] },
      axis: { file: 'axis.js', css: ['axis.css'] },
      map: { file: 'map.js', css: ['map.css'] },
    };
    const tags = await createClientAssetTags(
      { entryId: 'entry', entryUrl: '/entry', kind: 'pages', pageCssKeys: { example: ['page'] } },
      async () => manifest,
    )(new Request('https://app.test/page'), {}, 'example');
    expect(tags.css).toBe('<link rel="stylesheet" href="/shared.css">');
    // The page can import `map` too, but the render only imported `chart`.
    expect(await tags.importedCss?.(['chart'])).toEqual({
      css: ['axis.css', 'chart.css']
        .map((file) => `<link rel="stylesheet" href="/${file}">`)
        .join('\n'),
    });
    expect(await tags.importedCss?.(['chart'])).toEqual({ css: '' });
  });

  it('keeps a stalled manifest fetch from blocking later requests', async () => {
    const binding = vi
      .fn<() => Promise<Response>>()
      .mockImplementationOnce(() => new Promise<Response>(() => {}))
      .mockImplementation(async () => Response.json({ page: { file: 'page.js' } }));
    const loader = createManifestLoader();
    const env = { ASSETS: { fetch: binding } };
    // The first request's fetch never settles, as a canceled request's fetch may not.
    void loader(new Request('https://app.test/first'), env);
    await expect(loader(new Request('https://app.test/second'), env)).resolves.toEqual({
      page: { file: 'page.js' },
    });
    expect(binding).toHaveBeenCalledTimes(2);
  });

  it('caches the parsed manifest instead of the fetch', async () => {
    const binding = vi.fn(async () => Response.json({ page: { file: 'page.js' } }));
    const loader = createManifestLoader();
    const env = { ASSETS: { fetch: binding } };
    const first = await loader(new Request('https://app.test/page'), env);
    await expect(loader(new Request('https://app.test/other'), env)).resolves.toBe(first);
    expect(binding).toHaveBeenCalledTimes(1);
  });

  it('falls back from an invalid injected manifest and retries malformed asset responses', async () => {
    const manifest = { page: { file: 'page.js' } };
    const binding = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(new Response('invalid JSON'))
      .mockResolvedValueOnce(Response.json({ page: { imports: [false] } }))
      .mockImplementation(async () => Response.json(manifest));
    const loader = createManifestLoader();
    const env = { ASSETS: { fetch: binding } };
    const request = new Request('https://app.test/page');
    vi.stubGlobal('__VITE_MANIFEST__', { page: null });
    try {
      expect(await loader(request, env)).toBeNull();
      expect(await loader(request, env)).toBeNull();
      expect(await loader(request, env)).toEqual(manifest);
      expect(await loader(request, env)).toEqual(manifest);
      expect(binding).toHaveBeenCalledTimes(3);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('retries the manifest after a missing response or a rejected fetch', async () => {
    const manifest = { page: { file: 'page.js' } };
    const binding = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(new Response('missing', { status: 404 }))
      .mockRejectedValueOnce(new Error('assets unavailable'))
      .mockImplementation(async () => Response.json(manifest));
    const loader = createManifestLoader();
    const env = { ASSETS: { fetch: binding } };
    const request = new Request('https://app.test/page');
    expect(await loader(request, env)).toBeNull();
    expect(binding).toHaveBeenCalledTimes(1);
    await expect(loader(request, env)).rejects.toThrow('assets unavailable');
    expect(binding).toHaveBeenCalledTimes(2);
    expect(await loader(request, env)).toEqual(manifest);
    expect(binding).toHaveBeenCalledTimes(3);
    await loader(request, env);
    expect(binding).toHaveBeenCalledTimes(3);
  });

  it('loads development CSS with active roots and omits client tags when production has no manifest', async () => {
    const devCss = vi.fn(
      async (
        _request: Request,
        _env: RuntimeEnvironment,
        _options: {
          kind: 'pages' | 'islands';
          componentId: string;
          rootPhases: Array<Array<string>>;
        },
      ) => [{ url: '/page.css', css: 'body{}' }],
    );
    const options = {
      entryId: 'page',
      entryUrl: '/page',
      kind: 'pages' as const,
      devRootPhases: { example: [['/entry'], ['/layout'], ['/page']] },
    };
    const dev = await createClientAssetTags({ ...options, dev: true, devCss })(
      new Request('https://app.test/page'),
      {},
      'example',
    );
    expect(dev.body).toContain('/page');
    expect(dev.preloads).toContain('/@vite/client');
    expect(devCss.mock.calls[0][2].rootPhases).toEqual([['/entry'], ['/layout'], ['/page']]);
    expect(dev.devCss).toHaveLength(1);
    expect(await createClientAssetTags(options)(new Request('https://app.test/page'), {})).toEqual({
      css: '',
      preloads: '',
      body: '',
    });
  });
});

describe('static asset marker', () => {
  const policy = 'public, max-age=0, must-revalidate';
  const env = {
    ASSETS: {
      fetch: async (request: Request) =>
        ['/favicon.ico', '/assets/client-abcdefgh.js'].includes(new URL(request.url).pathname)
          ? new Response('file', { headers: { 'cache-control': policy } })
          : new Response('missing', { status: 404 }),
    },
  };

  function markerApp(
    fallback: (
      routing: ReturnType<typeof createRoutingRuntime>,
    ) => (c: Context) => Promise<Response>,
    nodeTarget = false,
  ) {
    const app = new Hono();
    const routing = createRoutingRuntime(app, { nodeTarget });
    const seen: Array<unknown> = [];
    app.use(routing.contextMiddleware);
    app.use(async (c, next) => {
      await next();
      seen.push((c as Context).get('__voidStaticAsset'));
    });
    app.get('/new', (c) => c.text('fallback rule'));
    app.notFound(fallback(routing));
    return { app, seen };
  }
  const fallbackRules = [{ source: '/old', destination: '/new', status: 200 }];
  const errors = createErrorRenderer({ projectRoot: '/project', homeDir: '/home' });

  it.each([
    [
      'Pages',
      (routing: ReturnType<typeof createRoutingRuntime>) =>
        createPagesFallback({ routing, errors, fallbackRules }),
      ['/missing', '/missing.css', '/old', '/missing/'],
    ],
    [
      'SSR',
      (routing: ReturnType<typeof createRoutingRuntime>) =>
        createSsrFallback({
          routing,
          fallbackRules,
          load: async () => ({ render: async () => new Response('rendered') }),
          assets: async () => ({ css: '', body: '', preloads: '' }),
        }),
      ['/document', '/missing.css', '/old.css'],
    ],
    [
      'asset-only',
      (routing: ReturnType<typeof createRoutingRuntime>) =>
        createAssetNotFound({ routing, fallbackRules }),
      ['/missing', '/old'],
    ],
  ])('marks only ASSETS hits from the %s fallback', async (_label, fallback, unmarked) => {
    const { app, seen } = markerApp(fallback);
    for (const path of ['/favicon.ico', '/assets/client-abcdefgh.js']) {
      const response = await app.fetch(new Request('https://app.test' + path), env);
      expect(response.status).toBe(200);
      expect(seen.pop()).toMatchObject({ policy: response.headers.get('cache-control') });
    }
    for (const path of unmarked) {
      await app.fetch(new Request('https://app.test' + path), env);
      expect(seen.pop(), path).toBeUndefined();
    }
  });

  it('does not mark responses without an ASSETS binding', async () => {
    const { app, seen } = markerApp((routing) => createPagesFallback({ routing, errors }));
    await app.fetch(new Request('https://app.test/favicon.ico'));
    expect(seen.pop()).toBeUndefined();
  });
});

describe('native HTTPS policy', () => {
  it('redirects HTTP before ISR and the app, keeping path, query and method', async () => {
    const handle = vi.fn(async () => new Response('cache'));
    const app = { fetch: vi.fn(async () => new Response('app')) };
    const fetch = worker({ alwaysUseHttps: true, app, isr: { deploymentId: () => 'd', handle } });
    const response = await fetch(
      new Request('http://oxc.rs/docs?q=1', { method: 'POST' }),
      { ISR_CACHE: {} },
      context,
    );
    expect(response.status).toBe(308);
    expect(response.headers.get('Location')).toBe('https://oxc.rs/docs?q=1');
    expect(handle).not.toHaveBeenCalled();
    expect(app.fetch).not.toHaveBeenCalled();
    const upgrade = await fetch(
      new Request('http://oxc.rs/chat', { headers: { upgrade: 'websocket' } }),
      {},
      context,
    );
    expect(upgrade.status).toBe(308);
  });

  it.each([
    { name: 'HTTPS', url: 'https://oxc.rs/docs', alwaysUseHttps: true },
    { name: 'the option off', url: 'http://oxc.rs/docs', alwaysUseHttps: false },
    { name: 'the option unset', url: 'http://oxc.rs/docs', alwaysUseHttps: undefined },
    {
      name: 'the prerender runner on localhost',
      url: 'http://localhost/docs',
      alwaysUseHttps: true,
    },
  ])('serves the cached page for $name', async ({ url, alwaysUseHttps }) => {
    const handle = vi.fn(async () => new Response('cache'));
    const fetch = worker({ alwaysUseHttps, isr: { deploymentId: () => 'd', handle } });
    const response = await fetch(new Request(url), { ISR_CACHE: {} }, context);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('cache');
  });

  it('answers Void endpoints for tools and the platform over HTTP', async () => {
    const fetch = worker({
      alwaysUseHttps: true,
      emailReceipt: async () => new Response('receipt', { status: 202 }),
      internalRoute: async (_request, pathname) => new Response('internal ' + pathname),
    });
    const ready = await fetch(new Request('http://oxc.rs/__void/ready'), {}, context);
    expect(await ready.json()).toEqual({ ready: true });
    const receipt = await fetch(
      new Request('http://oxc.rs/__void/email/receipt/v1', { method: 'POST' }),
      {},
      context,
    );
    expect(receipt.status).toBe(202);
    const migrate = await fetch(
      new Request('http://oxc.rs/__void/migrate', { method: 'POST' }),
      {},
      context,
    );
    expect(await migrate.text()).toBe('internal /__void/migrate');
    const discovery = await fetch(
      new Request('http://oxc.rs/__void/prerender-paths', { method: 'POST' }),
      { __VOID_PRERENDER: '1' },
      context,
    );
    expect(await discovery.json()).toEqual({ paths: ['/page'] });
  });
});

describe('page loaders and actions composed with defineHandler middleware', () => {
  const pageOptions = {
    componentId: 'page',
    render: async (page: { props: unknown; errors: unknown }) =>
      '<html>' + JSON.stringify({ props: page.props, errors: page.errors }) + '</html>',
    assets: async () => ({ css: '', body: '', preloads: '' }),
    headConfig: undefined,
    renderOptions: { renderMode: 'server' as const },
  };
  const schema = (message?: string): StandardSchemaV1 => ({
    '~standard': {
      version: 1,
      vendor: 'test',
      validate: (value: unknown) =>
        message ? { issues: [{ message, path: ['title'] }] } : { value },
    },
  });
  const passThrough = defineMiddleware(async (_c, next) => {
    await next();
  });
  type PageJson = { props: Record<string, unknown>; errors: unknown; shared: unknown };

  function createPageApp(mod: Record<string, unknown>, appMiddleware?: MiddlewareHandler) {
    const app = new Hono();
    const runtime = createRoutingRuntime(app, { nodeTarget: true });
    app.use(runtime.contextMiddleware);
    if (appMiddleware) {
      app.use(appMiddleware);
    }
    const load = async () => mod;
    app.get('/db', createPageGetHandler({ ...pageOptions, load }));
    app.post('/db', createPageMutationHandler({ ...pageOptions, load, namedActions: true }));
    return app;
  }
  const get = (
    app: Hono,
    headers: Record<string, string> = {
      'X-VoidPages': 'true',
      'X-VoidPages-Version': PAGES_PROTOCOL_VERSION,
    },
  ) => app.fetch(new Request('https://app.test/db', { headers }));
  const post = (app: Hono, body: unknown, pages = true) =>
    app.fetch(
      new Request('https://app.test/db?create', {
        method: 'POST',
        headers: {
          ...(pages && { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION }),
          Origin: 'https://app.test',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      }),
    );

  it('renders the page from a loader with middleware', async () => {
    const app = createPageApp({ loader: defineHandler(passThrough, () => ({ notes: ['a'] })) });
    const json = await get(app);
    expect(json.status).toBe(200);
    expect(decodePageData<PageJson>(await json.json()).props).toEqual({ notes: ['a'] });
    const html = await get(app, {});
    expect(html.status).toBe(200);
    expect(await html.text()).toContain('{"notes":["a"]}');
  });

  describe.each(['HTML', 'Pages JSON'] as const)(
    'Application-defined page status codes (%s)',
    (format) => {
      it.each(
        ([403, 503] as const).flatMap((status) =>
          (['loader', 'validated loader', 'app middleware', 'handler middleware'] as const).map(
            (source) => ({
              status,
              source,
            }),
          ),
        ),
      )('renders the page with HTTP $status set by $source', async ({ status, source }) => {
        const message = status === 403 ? 'Your account is banned' : 'Down for maintenance';
        const setStatus = defineMiddleware(async (c, next) => {
          c.status(status);
          c.header('Retry-After', '120');
          await next();
        });
        const loader = vi.fn((c: CloudContext) => {
          if (source === 'loader' || source === 'validated loader') {
            c.status(status);
            c.header('Retry-After', '120');
          }
          return { message };
        });
        const app = createPageApp(
          {
            loader:
              source === 'handler middleware'
                ? defineHandler(setStatus, loader)
                : source === 'validated loader'
                  ? defineHandler.withValidator({})(loader)
                  : defineHandler(loader),
          },
          async (c, next) => {
            c.header('Set-Cookie', 'session=renewed; HttpOnly', { append: true });
            c.header('Set-Cookie', 'locale=en', { append: true });
            if (source === 'app middleware') {
              return setStatus(c, next);
            }
            await next();
          },
        );
        const response = await get(app, format === 'HTML' ? {} : undefined);
        const body = await response.text();

        expect(loader).toHaveBeenCalledTimes(1);
        expect(response.headers.get('Retry-After')).toBe('120');
        expect(response.headers.getSetCookie()).toEqual(['session=renewed; HttpOnly', 'locale=en']);
        if (format === 'Pages JSON') {
          expect(response.headers.get('X-VoidPages')).toBe('true');
          expect(decodePageData(JSON.parse(body))).toMatchObject({
            component: 'page',
            props: { message },
          });
        } else {
          expect(response.headers.get('Content-Type')).toContain('text/html');
          expect(body).toContain(message);
        }
        expect(response.status).toBe(status);
      });

      it('preserves the loader status while streaming deferred props', async () => {
        const app = createPageApp({
          loader: defineHandler((c) => {
            c.status(429);
            return { slow: defer(async () => 'Try again later') };
          }),
        });
        const response = await get(app, format === 'HTML' ? {} : undefined);
        const body = await response.text();
        expect(response.status).toBe(429);
        if (format === 'Pages JSON') {
          expect(response.headers.get('Content-Type')).toBe('application/x-ndjson');
          expect(response.headers.get('X-VoidPages')).toBe('true');
          expect(body).toContain(
            serializePageData({ __deferred: 'slow', data: 'Try again later' }),
          );
        } else {
          expect(body).toContain('__resolveDeferred');
          expect(body).toContain('Try again later');
        }
      });
    },
  );

  it('preserves the loader status when prefetching deferred page data', async () => {
    const app = createPageApp({
      loader: defineHandler((c) => {
        c.status(503);
        return { slow: defer(async () => 'Try again later') };
      }),
    });
    const response = await get(app, {
      'X-VoidPages': 'true',
      'X-VoidPages-Version': PAGES_PROTOCOL_VERSION,
      Purpose: 'prefetch',
    });
    expect(response.status).toBe(503);
    expect(response.headers.get('Content-Type')).toBe('application/json');
    expect(decodePageData(await response.json())).toMatchObject({
      props: { slow: 'Try again later' },
    });
  });

  it('re-renders the page after an action with middleware, or shows its field errors', async () => {
    const action = (message?: string) =>
      defineHandler(
        passThrough,
        defineHandler.withValidator({ body: schema(message) })(async () => {}),
      );
    const loader = defineHandler(passThrough, () => ({ notes: ['fresh'] }));
    const valid = await post(createPageApp({ loader, actions: { create: action() } }), {
      title: 'a',
    });
    expect(valid.status).toBe(200);
    expect(decodePageData(await valid.json())).toMatchObject({
      props: { notes: ['fresh'] },
      errors: null,
    });
    const invalid = await post(createPageApp({ loader, actions: { create: action('Required') } }), {
      title: '',
    });
    expect(invalid.status).toBe(200);
    expect(decodePageData(await invalid.json())).toMatchObject({
      props: { notes: ['fresh'] },
      errors: { title: 'Required' },
    });
    // A form posted without JavaScript gets the rendered page too.
    const form = await post(
      createPageApp({ loader, actions: { create: action('Required') } }),
      {},
      false,
    );
    expect(form.headers.get('Content-Type')).toContain('text/html');
    expect(await form.text()).toContain('"errors":{"title":"Required"}');
  });

  it('streams deferred props through loader middleware', async () => {
    const after = defineMiddleware(async (c, next) => {
      await next();
      c.res.headers.set('X-After', '1');
    });
    const app = createPageApp({
      loader: defineHandler(after, () => ({ a: 1, slow: defer(async () => 2) })),
    });
    const json = await get(app);
    expect(json.headers.get('X-After')).toBe('1');
    expect(await json.text()).toContain(serializePageData({ __deferred: 'slow', data: 2 }));
    const html = await get(app, {});
    expect(html.headers.get('X-After')).toBe('1');
    expect(await html.text()).toContain('__resolveDeferred');
  });

  it('lets etag() middleware tag each rendered page form', async () => {
    const app = createPageApp({ loader: defineHandler(etag(), () => ({ v: 'stable' })) });
    const json = (await get(app)).headers.get('ETag')!;
    const html = (await get(app, {})).headers.get('ETag')!;
    expect(json).not.toBe(html);
    expect(
      (
        await get(app, {
          'X-VoidPages': 'true',
          'X-VoidPages-Version': PAGES_PROTOCOL_VERSION,
          'If-None-Match': json,
        })
      ).status,
    ).toBe(304);
    expect((await get(app, { 'If-None-Match': html })).status).toBe(304);
  });

  it('runs middleware around the rendered page response', async () => {
    const shared = defineMiddleware(async (c, next) => {
      c.header('X-Before', '1');
      c.set('shared', { user: 'u1' });
      await next();
      c.res.headers.set('X-After', '1');
    });
    const app = createPageApp({
      loader: defineHandler(shared, () => ({ ok: true })),
      actions: { create: defineHandler(shared, async () => {}) },
    });
    for (const response of [await get(app), await post(app, {})]) {
      expect(response.status).toBe(200);
      expect(response.headers.get('X-Before')).toBe('1');
      expect(response.headers.get('X-After')).toBe('1');
      expect(decodePageData<PageJson>(await response.json()).shared).toEqual({ user: 'u1' });
    }
  });

  it('lets a loader or action update shared data set by app middleware', async () => {
    // Like middleware/01.shared.ts: app middleware runs before the page handler.
    const count = (n: number) => ({ count: n });
    const appShared: MiddlewareHandler = async (c, next) => {
      c.set('shared', count(2));
      await next();
    };
    const sharedOf = async (response: Response) =>
      decodePageData<PageJson>(await response.json()).shared;
    const setCount = (n: number) => (c: CloudContext) => {
      c.set('shared', { ...(c.get('shared') as object), ...count(n) });
    };
    const assignCount = (n: number) => (c: CloudContext) => {
      Object.assign(c.get('shared') as object, count(n));
    };
    const loader = () => ({});

    // The loader runs last, so its update is what the page gets.
    for (const update of [setCount(77), assignCount(77)]) {
      const app = createPageApp(
        {
          loader: defineHandler(passThrough, (c) => (update(c), {})),
          actions: { create: defineHandler(async () => {}) },
        },
        appShared,
      );
      expect(await sharedOf(await get(app))).toEqual(count(77));
      expect(await sharedOf(await post(app, {}))).toEqual(count(77));
    }

    // The action's update reaches the page and the loader that runs after it.
    for (const update of [setCount(99), assignCount(99)]) {
      let loaderSaw: unknown;
      const app = createPageApp(
        {
          loader: (c: CloudContext) => ((loaderSaw = c.get('shared')), {}),
          actions: { create: defineHandler(passThrough, async (c) => update(c)) },
        },
        appShared,
      );
      expect(await sharedOf(await post(app, {}))).toEqual(count(99));
      expect(loaderSaw).toEqual(count(99));
    }

    // Middleware ran before the action, so an action that leaves shared alone keeps its value.
    const untouched = createPageApp(
      { loader, actions: { create: defineHandler(async () => {}) } },
      appShared,
    );
    expect(await sharedOf(await post(untouched, {}))).toEqual(count(2));
  });

  it('keeps edits outer middleware makes after an inner middleware answers', async () => {
    const outer = defineMiddleware(async (c, next) => {
      await next();
      c.res = new Response('outer:' + (await c.res.text()), c.res);
    });
    const deny = defineMiddleware(async () => new Response('denied', { status: 401 }));
    const app = createPageApp({
      loader: defineHandler(outer, deny, () => ({})),
      actions: { create: defineHandler(passThrough, async () => {}) },
    });
    for (const response of [await get(app), await post(app, {})]) {
      expect(response.status).toBe(401);
      expect(await response.text()).toBe('outer:denied');
    }
  });

  it('turns a ValidationError from action middleware into field errors, once', async () => {
    const check = defineMiddleware(async () => {
      throw new ValidationError({ title: 'Taken' });
    });
    const loader = vi.fn(() => ({ ok: true }));
    const errors = await post(
      createPageApp({ loader, actions: { create: defineHandler(check, async () => {}) } }),
      {},
    );
    expect(errors.status).toBe(200);
    expect(decodePageData(await errors.json())).toMatchObject({ errors: { title: 'Taken' } });

    // A ValidationError from the loader while re-rendering is not the action's.
    const failing = vi.fn(() => {
      throw new ValidationError({ title: 'loader' });
    });
    const app = createPageApp({
      loader: failing,
      actions: { create: defineHandler(passThrough, async () => {}) },
    });
    app.onError(() => new Response('failed', { status: 500 }));
    expect((await post(app, {})).status).toBe(500);
    expect(failing).toHaveBeenCalledTimes(1);

    // Once the action's response exists, a later ValidationError is an error.
    const late = defineMiddleware(async (_c, next) => {
      await next();
      throw new ValidationError({ title: 'late' });
    });
    const lateApp = createPageApp({
      loader,
      actions: { create: defineHandler(late, async () => {}) },
    });
    lateApp.onError(() => new Response('failed', { status: 500 }));
    expect((await post(lateApp, {})).status).toBe(500);
  });
});

import { parse } from 'devalue';
import { Hono } from 'hono';
import type { Context, MiddlewareHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { matchedRoutes } from 'hono/route';
import { describe, expect, it, vi, afterEach } from 'vite-plus/test';
import { applyHeaderRules } from '../../../edge/src/headers.ts';
import {
  PAGE_ACTION_RESULT_HEADER,
  PAGES_PROTOCOL_VERSION,
} from '../../../edge/src/pages-protocol.ts';
import { markActionKey, pageActionTargetId } from '../../src/pages/action-key.ts';
import { createActionErrorFromResponse } from '../../src/pages/action-result.ts';
import { defer } from '../../src/pages/defer.ts';
import {
  handlePageGet,
  handlePageMutation,
  flattenValidationErrors,
  ValidationError,
} from '../../src/pages/protocol.ts';
import { fetchPages } from '../../src/pages/redirect.ts';
import {
  deserializePageData,
  decodePageData,
  requestAppSetup,
  serializePageData,
} from '../../src/pages/serialize.ts';
import { defineHandler, definePageAction } from '../../src/runtime/handler/index.ts';
import type { CloudContext, CloudEnv } from '../../src/runtime/handler/index.ts';
import { createRoutingRuntime } from '../../src/runtime/routing/index.ts';
import {
  createPageGetHandler,
  createPageMutationHandler,
  createPageRouteMarker,
  createStaticNotFound,
} from '../../src/runtime/routing/pages.ts';
import type { StandardSchemaV1 } from '../../src/standard-schema.ts';

function actionTargetId(target: string): string {
  return pageActionTargetId(new URL(target, 'http://localhost'));
}

type RenderPage = { component: string };
type PageResponse = {
  component: string;
  props: Record<string, unknown>;
  params?: Record<string, string>;
  query?: Record<string, unknown>;
  url: string;
  errors: Record<string, string> | null;
  shared?: Record<string, unknown>;
  deferred?: Array<string>;
  deferredKeys?: Record<string, string>;
  head?: Record<string, unknown>;
  defaultHead?: Record<string, unknown>;
};

async function json<T>(response: Response): Promise<T> {
  return decodePageData<T>(await response.json());
}

/** Create a minimal Hono context for testing */
function createTestContext(
  method: string,
  path: string,
  options: {
    headers?: Record<string, string>;
    routePattern?: string;
    shared?: Record<string, unknown>;
  } = {},
): Promise<CloudContext> {
  const app = new Hono<CloudEnv>();
  app.use(createRoutingRuntime(app as unknown as Hono, { nodeTarget: true }).contextMiddleware);
  let resolveContext!: (c: CloudContext) => void;
  const contextPromise = new Promise<CloudContext>((resolve) => {
    resolveContext = resolve;
  });

  app.use(async (c, next) => {
    if (options.shared) {
      c.set('shared', options.shared);
    }
    await next();
  });

  app.all(options.routePattern ?? '*', (c) => {
    resolveContext(c);
    return c.text('ok');
  });

  const url = `http://localhost${path}`;
  const req = new Request(url, { method, headers: options.headers });
  void app.fetch(req);

  return contextPromise;
}

const mockRenderFn = vi.fn(async (pageObj: RenderPage) => `<html>${pageObj.component}</html>`);
const mockGetAssetTags = vi.fn(async () => ({ css: '', preloads: '', body: '' }));

it('keeps the same setup request when the static 404 tries an error boundary', async () => {
  const setup = vi.fn(() => ({ touched: false }));
  const render = createStaticNotFound({
    componentId: 'missing',
    headConfig: null,
    renderOptions: {
      boundaries: { notFound: 'missing', notFoundErrors: ['error'], errors: ['error'] },
    },
    load: async () => ({ loader: () => new Response(null, { status: 404 }) }),
    assets: mockGetAssetTags,
    render: async (page, _assets, _url, request) => {
      const state = await requestAppSetup(setup, request);
      if (page.component === 'missing') {
        state.touched = true;
        throw new Error('404 component threw');
      }
      expect(page.documentOnly).toBe(true);
      return `<p>touched ${state.touched}</p>`;
    },
  });
  const response = await render(new Request('http://localhost/'), {});
  expect(await response.text()).toContain('touched true');
  expect(setup).toHaveBeenCalledTimes(1);
});

describe('handlePageGet', () => {
  it.each(['plain', 'validated', 'middleware'] as const)(
    'preserves rich loader and shared data for %s handlers and action reloads',
    async (kind) => {
      const values = { date: new Date('2026-11-08'), count: 42n, map: new Map([['x', 1]]) };
      const leaf = () => values;
      const validated = defineHandler.withValidator({})(leaf);
      const handler =
        kind === 'plain'
          ? defineHandler(leaf)
          : kind === 'validated'
            ? validated
            : defineHandler(async (c, next) => {
                await next();
                c.header('X-Middleware', 'ran');
              }, validated);
      const render = vi.fn(
        async (page: { props: Record<string, unknown>; shared: Record<string, unknown> }) => {
          expect(page.props).toEqual(values);
          expect(page.shared).toEqual(values);
          return 'rendered';
        },
      );
      const htmlContext = await createTestContext('GET', '/rich', { shared: values });
      expect(
        await (
          await handlePageGet(handler, undefined, htmlContext, 'rich', render, mockGetAssetTags)
        ).text(),
      ).toBe('rendered');
      expect(render).toHaveBeenCalledOnce();
      const c = await createTestContext('POST', '/rich', {
        shared: values,
        headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
      });
      const response = await handlePageMutation(
        () => undefined,
        handler,
        undefined,
        c,
        'rich',
        render,
        mockGetAssetTags,
      );
      expect(deserializePageData(await response.text())).toMatchObject({
        props: values,
        shared: values,
      });
      if (kind === 'middleware') {
        expect(response.headers.get('X-Middleware')).toBe('ran');
      }
    },
  );

  it.each([null, undefined])(
    'renders empty props when a loader sets a JSON type and forwards a handler returning %s',
    async (value) => {
      for (const lookup of [
        defineHandler(() => value),
        defineHandler.withValidator({})(() => value),
      ]) {
        const app = new Hono<CloudEnv>();
        app.get('/users', (c) =>
          handlePageGet(
            (ctx) => {
              ctx.header('Content-Type', 'application/json');
              return lookup(ctx);
            },
            undefined,
            c,
            'users',
            mockRenderFn,
            mockGetAssetTags,
          ),
        );
        const response = await app.request('/users', {
          headers: { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
        });
        expect(response.status).toBe(200);
        expect((await json<PageResponse>(response)).props).toEqual({});
      }
    },
  );

  describe('a loader forwards a handler whose middleware copies the response', () => {
    const copies: Array<[string, MiddlewareHandler]> = [
      [
        'c.header() after next()',
        async (c, next) => {
          await next();
          c.header('X-A', 'middleware');
        },
      ],
      [
        'c.res rebuilt after next()',
        async (c, next) => {
          await next();
          c.res = new Response(c.res.body, c.res);
        },
      ],
      [
        'c.res read before next()',
        async (c, next) => {
          c.res.headers.set('X-A', 'middleware');
          await next();
        },
      ],
    ];
    const request = async (
      kind: 'document' | 'navigation' | 'action reload',
      loader: Parameters<typeof handlePageGet>[0],
    ) => {
      const app = new Hono<CloudEnv>();
      const render = async (page: { props: unknown }) => JSON.stringify(page.props);
      app.get('/users', (c) =>
        handlePageGet(loader, undefined, c, 'users', render, mockGetAssetTags),
      );
      app.post('/users', (c) =>
        handlePageMutation(
          () => undefined,
          loader,
          undefined,
          c,
          'users',
          render,
          mockGetAssetTags,
        ),
      );
      return app.request('/users', {
        method: kind === 'action reload' ? 'POST' : 'GET',
        headers:
          kind === 'document'
            ? {}
            : { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
      });
    };

    describe.each(copies)('%s', (_name, middleware) => {
      it.each(['document', 'navigation', 'action reload'] as const)(
        'renders the page with the status on c for a %s',
        async (kind) => {
          const lookup = defineHandler(middleware, () => ({ down: true }));
          const response = await request(
            kind,
            defineHandler.withValidator({})((c) => {
              c.status(503);
              return lookup(c);
            }),
          );
          expect(response.status).toBe(503);
          if (kind === 'document') {
            expect(response.headers.get('content-type')).toContain('text/html');
            await expect(response.text()).resolves.toContain('{"down":true}');
          } else {
            expect(response.headers.get('X-VoidPages')).toBe('true');
            expect((await json<PageResponse>(response)).props).toEqual({ down: true });
          }
        },
      );

      it.each([null, undefined])('keeps 204 for %s with a JSON type on c', async (value) => {
        const lookup = defineHandler(middleware, () => value);
        const response = await request(
          'navigation',
          defineHandler.withValidator({})((c) => {
            c.header('Content-Type', 'application/json');
            return lookup(c);
          }),
        );
        expect(response.status).toBe(204);
      });
    });

    it('passes through a response the middleware returns instead', async () => {
      const lookup = defineHandler(
        async (_c, next) => {
          await next();
          return Response.json({ replaced: true }, { status: 503 });
        },
        () => ({ down: true }),
      );
      const response = await request(
        'navigation',
        defineHandler.withValidator({})((c) => lookup(c)),
      );
      expect(response.status).toBe(503);
      expect(response.headers.get('X-VoidPages')).toBeNull();
      await expect(response.json()).resolves.toEqual({ replaced: true });
    });
  });

  describe.each(['app middleware', 'loader middleware', 'the loader'] as const)(
    '%s calls the handler whose result the loader returns',
    (place) => {
      const request = (
        method: 'GET' | 'POST',
        lookup: (c: CloudContext) => unknown,
        setup: (c: CloudContext) => void,
      ) => {
        const call = (c: CloudContext) => {
          setup(c);
          return lookup(c);
        };
        const store = async (c: CloudContext, next: () => Promise<void>) => {
          c.set('stored' as never, (await call(c)) as never);
          await next();
        };
        const stored = defineHandler.withValidator({})((c) => c.get('stored' as never));
        const loader = {
          'app middleware': stored,
          'loader middleware': defineHandler(store, stored),
          'the loader': defineHandler.withValidator({})(call),
        }[place];
        const app = new Hono<CloudEnv>();
        app.use(createPageRouteMarker(matchedRoutes, { notFoundPage: false }));
        if (place === 'app middleware') {
          app.use((c, next) => store(c as CloudContext, next));
        }
        const route = {
          componentId: 'users',
          load: async () => ({ loader, action: () => undefined }),
          render: mockRenderFn,
          assets: mockGetAssetTags,
          headConfig: null,
          renderOptions: {},
        };
        app.get('/users', createPageGetHandler(route));
        app.post('/users', createPageMutationHandler(route));
        return app.request('/users', {
          method,
          headers: { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
        });
      };

      it.each(['GET', 'POST'] as const)(
        'renders the page on %s when the handler edits headers after next()',
        async (method) => {
          const lookup = defineHandler(
            async (c, next) => {
              await next();
              c.header('X-A', 'middleware');
            },
            () => ({ down: true }),
          );
          const response = await request(method, lookup, (c) => c.status(503));
          expect(response.status).toBe(503);
          expect(response.headers.get('X-VoidPages')).toBe('true');
          expect((await json<PageResponse>(response)).props).toEqual({ down: true });
        },
      );

      it('renders empty props for null with a JSON type on c', async () => {
        const lookup = defineHandler.withValidator({})(() => null);
        const response = await request('GET', lookup, (c) =>
          c.header('Content-Type', 'application/json'),
        );
        expect(response.status).toBe(200);
        expect((await json<PageResponse>(response)).props).toEqual({});
      });
    },
  );

  describe('a page action forwards to another handler', () => {
    const post = (action: (c: CloudContext) => unknown, loader: (c: CloudContext) => unknown) => {
      const app = new Hono<CloudEnv>();
      app.use(createPageRouteMarker(matchedRoutes, { notFoundPage: false }));
      app.post(
        '/users',
        createPageMutationHandler({
          componentId: 'users',
          load: async () => ({ loader, action }),
          render: mockRenderFn,
          assets: mockGetAssetTags,
          headConfig: null,
          renderOptions: {},
        }),
      );
      return app.request('/users', {
        method: 'POST',
        headers: { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
      });
    };

    const slotIssue = { slot: 'body', issues: [{ message: 'Required', path: 'name' }] };
    it.each([
      ['zod issues', [{ code: 'custom', path: ['name'], message: 'Taken' }]],
      ['no issues', []],
      ['nested issues without a slot', [{ issues: slotIssue.issues }]],
      ['a slot without nested issues', [{ slot: 'body' }]],
      ['one other issue', [slotIssue, { message: 'Taken' }]],
      ['a null issue', [null]],
      ['strings under a slot', [{ slot: 'morning', issues: ['Already booked'] }]],
      ['null under a slot', [{ slot: 'body', issues: [null] }]],
    ])('keeps a custom 400 body with %s', async (_name, issues) => {
      const save = defineHandler.withValidator({})((c) => {
        c.status(400);
        return { issues };
      });
      const loader = vi.fn(() => ({}));
      const response = await post((c) => save(c), loader);
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ issues });
      expect(loader).not.toHaveBeenCalled();
    });

    it.each([409, 303, 400])(
      'keeps the %s of a response that reuses a converted body',
      async (status) => {
        const save = defineHandler.withValidator({})(() => ({
          issues: [slotIssue],
          toJSON: () => ({ error: 'invalid' }),
        }));
        const loader = vi.fn(() => ({}));
        const response = await post(async (c) => {
          c.header('X-A', 'action');
          const saved = (await save(c)) as Response;
          return new Response(saved.body, { status, headers: saved.headers });
        }, loader);
        expect(response.status).toBe(status);
        expect(response.headers.has('X-A')).toBe(false);
        await expect(response.json()).resolves.toEqual({ error: 'invalid' });
        expect(loader).not.toHaveBeenCalled();
      },
    );

    it.each([204, 304, 103])('leaves the result as it is after c.status(%s)', async (status) => {
      const save = defineHandler.withValidator({})(() => ({ saved: true }));
      const response = await post(
        (c) => {
          c.status(status as 204);
          c.header('X-A', 'action');
          return save(c);
        },
        () => ({}),
      );
      expect(response.status).toBe(200);
      expect(response.headers.has('X-A')).toBe(false);
      await expect(response.json()).resolves.toEqual({ saved: true });
    });

    it('answers what main answers when a handler it called and dropped set 204', async () => {
      const dropped = defineHandler(
        async (_c, next) => {
          await next();
        },
        (c) => {
          c.status(204);
          return null;
        },
      );
      const save = defineHandler.withValidator({})(() => ({ saved: true }));
      const response = await post(
        async (c) => {
          await dropped(c);
          return save(c);
        },
        () => ({}),
      );
      expect(response.status).toBe(204);
    });

    it('answers with the status on c from a handler with middleware', async () => {
      const save = defineHandler(
        async (_c, next) => {
          await next();
        },
        () => ({ saved: true }),
      );
      const response = await post(
        (c) => {
          c.status(201);
          return save(c);
        },
        () => ({}),
      );
      expect(response.status).toBe(201);
      await expect(response.json()).resolves.toEqual({ saved: true });
    });

    // Hono copies the response for `c.header()`, and a copy answers as on main.
    it('leaves the result of a handler whose middleware edits headers as it is', async () => {
      const save = defineHandler(
        async (c, next) => {
          await next();
          c.header('X-A', 'middleware');
          c.header('Set-Cookie', 'a=1', { append: true });
          c.header('Set-Cookie', 'b=2', { append: true });
        },
        (c) => {
          c.status(400);
          return { issues: [] };
        },
      );
      const response = await post(
        (c) => save(c),
        () => ({}),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toBe('application/json');
      expect(response.headers.get('X-A')).toBe('middleware');
      expect(response.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
      await expect(response.json()).resolves.toEqual({ issues: [] });
    });

    it.each([201, undefined] as const)(
      'answers with the headers on c and status %s',
      async (status) => {
        const save = defineHandler.withValidator({})(() => ({ saved: true }));
        const response = await post(
          (c) => {
            c.header('X-A', 'action');
            c.header('Set-Cookie', 'a=1', { append: true });
            c.header('Set-Cookie', 'b=2', { append: true });
            if (status) {
              c.status(status);
            }
            return save(c);
          },
          () => ({}),
        );
        expect(response.status).toBe(status ?? 200);
        expect(response.headers.get('X-A')).toBe('action');
        expect(response.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
        await expect(response.json()).resolves.toEqual({ saved: true });
      },
    );

    it.each([
      ['read', (response: Response) => response.text()],
      ['locked', (response: Response) => response.body?.getReader()],
    ])('leaves a result whose body is %s as it is', async (_name, use) => {
      const save = defineHandler.withValidator({})(() => ({ saved: true }));
      const response = await post(
        async (c) => {
          c.status(503);
          const saved = (await save(c)) as Response;
          await use(saved);
          return saved;
        },
        () => ({}),
      );
      expect(response.status).toBe(200);
    });

    it('answers 400 with a result that its middleware stored for the loader', async () => {
      const save = defineHandler.withValidator({})(() => ({ issues: [slotIssue] }));
      const response = await post(
        defineHandler(
          async (c, next) => {
            c.set('stored' as never, (await save(c)) as never);
            await next();
          },
          (c) => {
            c.status(400);
            return c.get('stored' as never);
          },
        ),
        (c) => c.get('stored' as never),
      );
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ issues: [slotIssue] });
    });

    it('leaves the response of another handler that Hono sends as it is', async () => {
      const other = defineHandler(
        async (_c, next) => {
          await next();
        },
        () => ({ other: true }),
      );
      const save = defineHandler.withValidator({})(() => ({ saved: true }));
      const response = await post(
        async (c) => {
          await other(c);
          c.status(503);
          return save(c);
        },
        () => ({}),
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ other: true });
    });

    it.each([
      ['a validated handler', defineHandler.withValidator({})(() => ({ down: true }))],
      [
        'a handler whose middleware edits headers',
        defineHandler(
          async (c, next) => {
            await next();
            c.header('X-A', 'middleware');
          },
          () => ({ down: true }),
        ),
      ],
      [
        'a handler whose middleware edits headers and clones the response',
        defineHandler(
          async (c, next) => {
            await next();
            c.header('X-A', 'middleware');
            c.res.clone();
          },
          () => ({ down: true }),
        ),
      ],
    ])('renders the page when its middleware stores the result of %s', async (_name, lookup) => {
      const response = await post(
        defineHandler(
          async (c, next) => {
            c.status(503);
            c.set('stored' as never, (await lookup(c)) as never);
            await next();
          },
          () => undefined,
        ),
        (c) => c.get('stored' as never),
      );
      expect(response.status).toBe(503);
      expect((await json<PageResponse>(response)).props).toEqual({ down: true });
    });
  });

  it('keeps validated API handlers on ordinary JSON', async () => {
    const handler = defineHandler.withValidator({})(() => ({ date: new Date('2026-11-08') }));
    const response = (await handler(await createTestContext('GET', '/api'))) as Response;
    expect(await response.json()).toEqual({ date: '2026-11-08T00:00:00.000Z' });
  });

  describe.each([
    { name: 'HTML', spa: false, deferred: false, contentType: 'text/html; charset=utf-8' },
    { name: 'JSON', spa: true, deferred: false, contentType: 'application/json' },
    { name: 'streamed HTML', spa: false, deferred: true, contentType: 'text/html; charset=utf-8' },
    { name: 'streamed NDJSON', spa: true, deferred: true, contentType: 'application/x-ndjson' },
  ])('$name cache negotiation', ({ spa, deferred, contentType }) => {
    it('preserves negotiation when head varies metadata by language', async () => {
      const app = new Hono<CloudEnv>();
      app.get('/users', (c) =>
        handlePageGet(
          () => (deferred ? { users: defer(async () => []) } : { users: [] }),
          (ctx) => {
            ctx.header('Vary', 'Accept-Language');
            return { title: ctx.req.header('Accept-Language') ?? 'en' };
          },
          c,
          'users',
          mockRenderFn,
          mockGetAssetTags,
        ),
      );
      const response = await app.request('/users', {
        headers: {
          'Accept-Language': 'de',
          ...(spa ? { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION } : {}),
        },
      });
      await response.text();
      expect(response.headers.get('Content-Type')).toBe(contentType);
      expect(response.headers.get('Vary')).toBe(
        'Accept-Language, X-VoidPages, X-VoidPages-Version',
      );
    });

    it.each([
      { existing: undefined, expected: 'X-VoidPages, X-VoidPages-Version' },
      {
        existing: 'Accept-Language',
        expected: 'Accept-Language, X-VoidPages, X-VoidPages-Version',
      },
      {
        existing: 'Accept-Language, x-voidpages',
        expected: 'Accept-Language, x-voidpages, X-VoidPages-Version',
      },
      { existing: '*', expected: '*' },
    ])(
      'sets Vary without losing or duplicating existing values ($existing)',
      async ({ existing, expected }) => {
        const app = new Hono<CloudEnv>();
        app.get('/users', (c) =>
          handlePageGet(
            (ctx) => {
              if (existing) {
                ctx.header('Vary', existing);
              }
              return deferred ? { users: defer(async () => []) } : { users: [] };
            },
            undefined,
            c,
            'users',
            mockRenderFn,
            mockGetAssetTags,
          ),
        );
        const response = await app.request('/users', {
          headers: spa
            ? { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION }
            : {},
        });
        // Consume streams even if a header assertion fails.
        await response.text();
        expect(response.headers.get('Content-Type')).toBe(contentType);
        expect(response.headers.get('X-VoidPages')).toBe(spa ? 'true' : null);
        expect(response.headers.get('Vary')).toBe(expected);
      },
    );
  });

  it.each([false, true])('does not vary HTML-only island pages (deferred=%s)', async (deferred) => {
    const c = await createTestContext('GET', '/users', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });
    const response = await handlePageGet(
      () => (deferred ? { users: defer(async () => []) } : { users: [] }),
      undefined,
      c,
      'users',
      mockRenderFn,
      mockGetAssetTags,
      undefined,
      { renderMode: 'island' },
    );
    await response.text();
    expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('Vary')).toBeNull();
  });

  it('returns JSON page object when X-VoidPages header present', async () => {
    const c = await createTestContext('GET', '/users', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });

    const handler = vi.fn(() => ({ users: [1, 2, 3] }));
    const response = await handlePageGet(
      handler,
      undefined,
      c,
      'users',
      mockRenderFn,
      mockGetAssetTags,
    );

    expect(response.headers.get('X-VoidPages')).toBe('true');
    expect(response.headers.get('Vary')).toBe('X-VoidPages, X-VoidPages-Version');
    const body = await json<PageResponse>(response);
    expect(body.component).toBe('users');
    expect(body.props).toEqual({ users: [1, 2, 3] });
    expect(body.url).toBe('/users');
    expect(body.errors).toBeNull();
    expect(body.deferred).toBeUndefined();
  });

  it('preserves headers set by loaders on X-VoidPages JSON responses', async () => {
    const c = await createTestContext('GET', '/users', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });

    const handler = vi.fn((ctx: CloudContext) => {
      ctx.header('Set-Cookie', 'void_auth_nonce=abc; Path=/auth; HttpOnly');
      return { users: [] };
    });
    const response = await handlePageGet(
      handler,
      undefined,
      c,
      'users',
      mockRenderFn,
      mockGetAssetTags,
    );

    expect(response.headers.get('Set-Cookie')).toContain('void_auth_nonce=abc');
    expect(response.headers.get('X-VoidPages')).toBe('true');
  });

  it('includes route params in page objects without requiring loader props', async () => {
    const c = await createTestContext('GET', '/posts/abc-123?preview=true', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
      routePattern: '/posts/:id',
    });

    const response = await handlePageGet(
      undefined,
      undefined,
      c,
      'posts/[id]',
      mockRenderFn,
      mockGetAssetTags,
    );

    const body = await json<PageResponse>(response);
    expect(body.props).toEqual({});
    expect(body.params).toEqual({ id: 'abc-123' });
    expect(body.url).toBe('/posts/abc-123?preview=true');
  });

  it('passes route params to rendered page objects', async () => {
    const c = await createTestContext('GET', '/posts/abc-123', {
      routePattern: '/posts/:id',
    });
    const renderFn = vi.fn(async () => '<html>post</html>');

    await handlePageGet(undefined, undefined, c, 'posts/[id]', renderFn, mockGetAssetTags);

    expect(renderFn).toHaveBeenCalledWith(
      expect.objectContaining({
        component: 'posts/[id]',
        params: { id: 'abc-123' },
        props: {},
        url: '/posts/abc-123',
      }),
      expect.anything(),
      'http://localhost/posts/abc-123',
      c.req,
    );
  });

  it('calls renderFn and returns HTML when no X-VoidPages header', async () => {
    const c = await createTestContext('GET', '/users');

    const handler = vi.fn(() => ({ users: [] }));
    const response = await handlePageGet(
      handler,
      undefined,
      c,
      'users',
      mockRenderFn,
      mockGetAssetTags,
    );

    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    const html = await response.text();
    expect(html).toContain('users');
  });

  it('preserves headers set by loaders on rendered HTML responses', async () => {
    const c = await createTestContext('GET', '/login');

    const handler = vi.fn((ctx: CloudContext) => {
      ctx.header('Set-Cookie', 'void_auth_nonce=abc; Path=/auth; HttpOnly');
      return { githubUrl: '/auth/github' };
    });
    const response = await handlePageGet(
      handler,
      undefined,
      c,
      'login',
      mockRenderFn,
      mockGetAssetTags,
    );

    expect(response.headers.get('Set-Cookie')).toContain('void_auth_nonce=abc');
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
  });

  it('passes through redirect Response from loader', async () => {
    const c = await createTestContext('GET', '/auth/callback');

    const redirect = new Response(null, {
      status: 302,
      headers: { Location: '/' },
    });
    const handler = vi.fn(() => redirect);
    const renderFn = vi.fn(async (pageObj: RenderPage) => `<html>${pageObj.component}</html>`);
    const response = await handlePageGet(
      handler,
      undefined,
      c,
      'callback',
      renderFn,
      mockGetAssetTags,
    );

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('/');
    expect(renderFn).not.toHaveBeenCalled();
  });

  it('island=true always renders HTML even with X-VoidPages header', async () => {
    const c = await createTestContext('GET', '/', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });

    const renderFn = vi.fn(async () => '<html>island</html>');
    const response = await handlePageGet(
      undefined,
      undefined,
      c,
      'index',
      renderFn,
      mockGetAssetTags,
      undefined,
      { renderMode: 'island' },
    );

    expect(response.headers.get('content-type')).toContain('text/html');
    expect(renderFn).toHaveBeenCalled();
  });

  it('serializes dev CSS records with a nonce before rendering HTML', async () => {
    const c = await createTestContext('GET', '/styled');
    const renderFn = vi.fn(
      async (_pageObj: RenderPage, assetTags) => `<html><head>${assetTags.css}</head></html>`,
    );
    const response = await handlePageGet(undefined, undefined, c, 'styled', renderFn, async () => ({
      css: '',
      preloads: '',
      body: '',
      devCss: [{ url: '/pages/styled.tsx?x=1', css: '.x:before{content:"</STYLE>"}' }],
    }));

    const html = await response.text();
    expect(html).toContain('data-vite-dev-id="/pages/styled.tsx?x=1"');
    expect(html).toContain('nonce="');
    expect(html).toContain(String.raw`<\/style>`);
    expect(html).not.toContain('</STYLE>');
  });

  it('adds a quoted dev CSS nonce source to strict style CSP responses', async () => {
    const c = await createTestContext('GET', '/styled');
    const response = await handlePageGet(
      (ctx: CloudContext) => {
        ctx.header('Content-Security-Policy', "default-src 'self'; style-src 'self'");
        return {};
      },
      undefined,
      c,
      'styled',
      vi.fn(async (_pageObj: RenderPage, assetTags) => `<html>${assetTags.css}</html>`),
      async () => ({
        css: '',
        preloads: '',
        body: '',
        devCss: [{ url: '/pages/styled.css', css: '.x{color:red}' }],
      }),
    );

    const csp = response.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("style-src 'self' 'nonce-");
    expect(csp).not.toContain("style-src 'self' nonce-");
  });

  it('adds style-src with a quoted nonce when only default-src is present', async () => {
    const c = await createTestContext('GET', '/styled');
    const response = await handlePageGet(
      (ctx: CloudContext) => {
        ctx.header('Content-Security-Policy', "default-src 'self'");
        return {};
      },
      undefined,
      c,
      'styled',
      vi.fn(async (_pageObj: RenderPage, assetTags) => `<html>${assetTags.css}</html>`),
      async () => ({
        css: '',
        preloads: '',
        body: '',
        devCss: [{ url: '/pages/styled.css', css: '.x{color:red}' }],
      }),
    );

    const csp = response.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("style-src 'self' 'nonce-");
  });

  it('adds the generated dev CSS nonce when CSP already has another nonce', async () => {
    const c = await createTestContext('GET', '/styled');
    const response = await handlePageGet(
      (ctx: CloudContext) => {
        ctx.header('Content-Security-Policy', "style-src 'self' 'nonce-existing'");
        return {};
      },
      undefined,
      c,
      'styled',
      vi.fn(async (_pageObj: RenderPage, assetTags) => `<html>${assetTags.css}</html>`),
      async () => ({
        css: '',
        preloads: '',
        body: '',
        devCss: [{ url: '/pages/styled.css', css: '.x{color:red}' }],
      }),
    );

    const html = await response.text();
    const nonce = html.match(/nonce="([^"]+)"/)?.[1];
    expect(nonce).toBeTruthy();
    const csp = response.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("'nonce-existing'");
    expect(csp).toContain(`'nonce-${nonce}'`);
  });

  describe('dev CSS CSP in the app response', () => {
    // The app the routing compiler generates: Hono copies headers set on the
    // context over the page's returned Response when it finalizes it.
    async function requestStyled(policy: string, setBy: 'middleware' | 'loader') {
      const app = new Hono<CloudEnv>();
      app.use(createRoutingRuntime(app as unknown as Hono, { nodeTarget: true }).contextMiddleware);
      const setCsp = (c: Context) => {
        c.header('Content-Security-Policy', policy);
        c.header('Content-Security-Policy-Report-Only', policy);
      };
      app.use(async (c, next) => {
        if (setBy === 'middleware') {
          setCsp(c);
        }
        await next();
      });
      app.get(
        '/styled',
        createPageGetHandler({
          componentId: 'styled',
          load: async () => ({
            loader: (c: CloudContext) => {
              if (setBy === 'loader') {
                setCsp(c);
              }
              return {};
            },
          }),
          render: async (_page: RenderPage, assetTags) => `<html>${assetTags.css}</html>`,
          assets: async () => ({
            css: '',
            preloads: '',
            body: '',
            devCss: [{ url: '/pages/styled.css', css: '.x{color:red}' }],
          }),
          headConfig: null,
          renderOptions: {},
        }),
      );
      const response = await app.request('/styled');
      const nonce = (await response.text()).match(/nonce="([^"]+)"/)?.[1];
      expect(nonce).toBeTruthy();
      const csp = response.headers.get('content-security-policy');
      expect(response.headers.get('content-security-policy-report-only')).toBe(csp);
      return { csp, nonceSource: `'nonce-${nonce}'` };
    }

    it.each([
      ['no style or default directive', "frame-ancestors 'none'", 'middleware'],
      ["style-src with 'unsafe-inline'", "style-src 'self' 'unsafe-inline'", 'loader'],
      ["default-src with 'unsafe-inline'", "default-src 'self' 'unsafe-inline'", 'loader'],
      [
        "'unsafe-inline' with an empty nonce",
        "style-src 'self' 'unsafe-inline' 'nonce-'",
        'loader',
      ],
    ] as const)('leaves it unchanged with %s', async (_name, policy, setBy) => {
      expect((await requestStyled(policy, setBy)).csp).toBe(policy);
    });

    it.each([
      ['a strict style-src', "style-src 'self'", 'middleware', ''],
      [
        "'unsafe-inline' with a nonce",
        "style-src 'self' 'unsafe-inline' 'nonce-YXBw'",
        'loader',
        '',
      ],
      ['only default-src', "default-src 'self'", 'loader', "; style-src 'self'"],
      [
        'several policies',
        "frame-ancestors 'none', default-src 'self'",
        'loader',
        "; style-src 'self'",
      ],
    ] as const)('adds the nonce with %s', async (_name, policy, setBy, added) => {
      const { csp, nonceSource } = await requestStyled(policy, setBy);
      expect(csp).toBe(`${policy}${added} ${nonceSource}`);
    });
  });

  it('attaches prepared asset tags to render errors for styled 500 pages', async () => {
    const c = await createTestContext('GET', '/styled');
    const error = new Error('render failed');

    await expect(
      handlePageGet(
        undefined,
        undefined,
        c,
        'styled',
        vi.fn(async () => {
          throw error;
        }),
        async () => ({
          css: '',
          preloads: '',
          body: '',
          devCss: [{ url: '/pages/styled.css', id: '/root/pages/styled.css', css: '.x{}' }],
        }),
      ),
    ).rejects.toThrow(error);

    expect(
      (error as Error & { __voidPageAssetTags?: { css: string } }).__voidPageAssetTags?.css,
    ).toContain('data-vite-dev-id="/root/pages/styled.css"');
  });

  it('includes shared data from context', async () => {
    const c = await createTestContext('GET', '/', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
      shared: { auth: { user: { name: 'Test' } } },
    });

    const response = await handlePageGet(
      undefined,
      undefined,
      c,
      'index',
      mockRenderFn,
      mockGetAssetTags,
    );

    const body = await json<PageResponse>(response);
    expect(body.shared).toEqual({ auth: { user: { name: 'Test' } } });
  });

  it.each([
    [{ defaultHead: true }, { title: 'Site', titleTemplate: '%s | Site' }],
    [{}, undefined],
  ])('sends the head without the page head() when asked (%o)', async (options, defaultHead) => {
    const request = async (head?: () => { title: string }) =>
      json<PageResponse>(
        await handlePageGet(
          () => ({}),
          head,
          await createTestContext('GET', '/', {
            headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
          }),
          'index',
          mockRenderFn,
          mockGetAssetTags,
          { title: 'Site', titleTemplate: '%s | Site' },
          options,
        ),
      );

    const page = await request(() => ({ title: 'Post' }));
    expect(page.head).toEqual({ title: 'Post | Site', titleTemplate: '%s | Site' });
    expect(page.defaultHead).toEqual(defaultHead);
    // Without a page head(), the head is already the default.
    expect((await request()).defaultHead).toBeUndefined();
  });

  it('uses shared data the loader updates', async () => {
    const c = await createTestContext('GET', '/', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
      shared: { count: 2 },
    });

    const response = await handlePageGet(
      (ctx: CloudContext) => {
        ctx.set('shared', { ...(ctx.get('shared') as object), count: 77 });
        return {};
      },
      undefined,
      c,
      'index',
      mockRenderFn,
      mockGetAssetTags,
    );

    expect((await json<PageResponse>(response)).shared).toEqual({ count: 77 });
  });

  it('prefetch request — resolves deferred props inline as plain JSON', async () => {
    const c = await createTestContext('GET', '/dashboard', {
      headers: {
        'x-voidpages': 'true',
        'X-VoidPages-Version': PAGES_PROTOCOL_VERSION,
        purpose: 'prefetch',
      },
    });

    const handler = vi.fn(() => ({
      stats: { count: 42 },
      usage: defer(async () => ({ requests: 1200 })),
    }));

    const response = await handlePageGet(
      handler,
      undefined,
      c,
      'dashboard',
      mockRenderFn,
      mockGetAssetTags,
    );

    expect(response.headers.get('content-type')).not.toContain('ndjson');
    expect(response.headers.get('X-VoidPages')).toBe('true');

    const body = await json<PageResponse & { props: { usage: { requests: number } } }>(response);
    expect(body.props.usage).toEqual({ requests: 1200 });
    expect(body.deferred).toBeUndefined();
    // deferredKeys is preserved so clients can wrap resolved values
    expect(body.deferredKeys).toEqual({ usage: 'usage' });
  });

  it.each([
    { dev: false, message: 'Internal Server Error' },
    { dev: true, message: 'db down' },
  ])(
    'prefetch request — sends a failed deferred group as an inline error (dev=$dev)',
    async ({ dev, message }) => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const c = await createTestContext('GET', '/dashboard', {
        headers: {
          'x-voidpages': 'true',
          'X-VoidPages-Version': PAGES_PROTOCOL_VERSION,
          purpose: 'prefetch',
        },
      });
      const error = new Error('db down');

      try {
        const response = await handlePageGet(
          () => ({
            stats: { count: 1 },
            usage: defer(async () => {
              throw error;
            }),
            ok: defer(async () => 1),
          }),
          undefined,
          c,
          'dashboard',
          mockRenderFn,
          mockGetAssetTags,
          undefined,
          { dev },
        );

        const body = await json<PageResponse & { deferredErrors?: Record<string, string> }>(
          response,
        );
        expect(body.deferredErrors).toEqual({ usage: message });
        expect(body.props).toEqual({ stats: { count: 1 }, ok: 1 });
        expect(body.deferredKeys).toEqual({ usage: 'usage', ok: 'ok' });
        expect(consoleError).toHaveBeenCalledOnce();
        expect(JSON.parse(consoleError.mock.calls[0][0] as string)).toMatchObject({
          msg: 'deferred prop failed',
          id: expect.stringMatching(/^[0-9a-f]{16}$/),
          origin: 'server',
          status: 500,
          path: '/dashboard',
          error: { message: error.message },
        });
      } finally {
        consoleError.mockRestore();
      }
    },
  );

  it('prefetch request — resolves empty deferred results like the stream does', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const c = await createTestContext('GET', '/dashboard', {
      headers: {
        'x-voidpages': 'true',
        'X-VoidPages-Version': PAGES_PROTOCOL_VERSION,
        purpose: 'prefetch',
      },
    });

    try {
      const response = await handlePageGet(
        () => ({
          post: defer(async () => undefined),
          a: defer('g', async () => null),
          b: defer('g', async () => null),
        }),
        undefined,
        c,
        'dashboard',
        mockRenderFn,
        mockGetAssetTags,
      );

      const body = await json<PageResponse & { deferredErrors?: Record<string, string> }>(response);
      expect(body.props).toEqual({ post: null });
      expect(body.deferredErrors).toBeUndefined();
      expect(body.deferredKeys).toEqual({ post: 'post', a: 'g', b: 'g' });
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });
});

describe('handlePageMutation', () => {
  it.each([false, true])(
    'preserves negotiation when action page head varies metadata (spa=%s)',
    async (spa) => {
      const app = new Hono<CloudEnv>();
      app.post('/users', (c) =>
        handlePageMutation(
          () => undefined,
          () => ({ users: [] }),
          (ctx) => {
            ctx.header('Vary', 'Accept-Language');
            return { title: ctx.req.header('Accept-Language') ?? 'en' };
          },
          c,
          'users',
          mockRenderFn,
          mockGetAssetTags,
        ),
      );
      const response = await app.request('/users', {
        method: 'POST',
        headers: {
          'Accept-Language': 'de',
          ...(spa ? { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION } : {}),
        },
      });
      await response.text();
      expect(response.headers.get('Vary')).toBe(
        'Accept-Language, X-VoidPages, X-VoidPages-Version',
      );
    },
  );

  it.each([false, true])('varies re-rendered action pages by X-VoidPages (spa=%s)', async (spa) => {
    const c = await createTestContext('POST', '/users', {
      headers: spa ? { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION } : {},
    });
    const response = await handlePageMutation(
      () => undefined,
      (ctx) => {
        ctx.header('Vary', 'Accept-Language');
        return { users: [] };
      },
      undefined,
      c,
      'users',
      mockRenderFn,
      mockGetAssetTags,
    );
    await response.text();
    expect(response.headers.get('Vary')).toBe('Accept-Language, X-VoidPages, X-VoidPages-Version');
  });

  it.each<Record<string, string>>([
    { origin: 'https://attacker.test' },
    { origin: 'http://sibling.localhost', 'sec-fetch-site': 'same-site' },
    { origin: 'null' },
    { origin: 'http://localhost:3000' },
    { origin: 'https://localhost' },
    { 'sec-fetch-site': 'cross-site' },
    { 'sec-fetch-site': 'same-site' },
    { referer: 'https://attacker.test/form' },
  ])('rejects cross-origin page actions before invoking application code: %j', async (headers) => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const c = await createTestContext(method, '/settings', {
        headers: { ...headers, cookie: 'session=victim' },
      });
      const action = vi.fn(() => new Response(null, { status: 204 }));
      const loader = vi.fn(() => ({}));
      const render = vi.fn(async () => '');
      const assets = vi.fn(async () => ({ css: '', preloads: '', body: '' }));
      const response = await handlePageMutation(
        action,
        loader,
        undefined,
        c,
        'settings',
        render,
        assets,
      );
      expect(response.status).toBe(403);
      expect(action).not.toHaveBeenCalled();
      expect(loader).not.toHaveBeenCalled();
      expect(render).not.toHaveBeenCalled();
      expect(assets).not.toHaveBeenCalled();
    }
  });

  it.each<Record<string, string>>([
    { origin: 'http://localhost', 'sec-fetch-site': 'same-origin' },
    { 'sec-fetch-site': 'same-origin' },
    { referer: 'http://localhost/form' },
    {},
  ])(
    'allows same-origin browser actions and requests without browser metadata: %j',
    async (headers) => {
      const c = await createTestContext('POST', '/settings', {
        headers,
      });
      const action = vi.fn(() => Response.redirect('http://localhost/settings', 303));
      const response = await handlePageMutation(
        action,
        undefined,
        undefined,
        c,
        'settings',
        mockRenderFn,
        mockGetAssetTags,
      );
      expect(response.status).toBe(303);
      expect(action).toHaveBeenCalledOnce();
    },
  );

  it('void return — re-runs GET, returns fresh props', async () => {
    const c = await createTestContext('POST', '/users', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });

    const mutationHandler = vi.fn(() => undefined);
    const getHandler = vi.fn(() => ({ users: ['new'] }));

    const response = await handlePageMutation(
      mutationHandler,
      getHandler,
      undefined,
      c,
      'users',
      mockRenderFn,
      mockGetAssetTags,
    );

    const body = await json<PageResponse>(response);
    expect(body.props).toEqual({ users: ['new'] });
    expect(body.errors).toBeNull();
  });

  it('includes the request query string in mutation page object URLs', async () => {
    const c = await createTestContext('POST', '/users?page=2', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });

    const response = await handlePageMutation(
      () => undefined,
      () => ({ users: [] }),
      undefined,
      c,
      'users',
      mockRenderFn,
      mockGetAssetTags,
    );

    const body = await json<PageResponse>(response);
    expect(body.url).toBe('/users?page=2');
  });

  it('preserves default parameters on a composed loader', async () => {
    const c = await createTestContext('GET', '/users', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });
    const loader = defineHandler(
      async (_c, next) => next(),
      (_c: CloudContext, readUsers = () => ['Ada']) => ({ users: readUsers() }),
    );
    const response = await handlePageGet(
      loader,
      undefined,
      c,
      'users',
      mockRenderFn,
      mockGetAssetTags,
    );
    expect((await json<PageResponse>(response)).props).toEqual({ users: ['Ada'] });
  });

  it("carries the loader's validated query when the page exposes it", async () => {
    const query = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate(value: unknown) {
          const raw = value as Record<string, string>;
          const page = Number(raw.page ?? '1');
          if (Number.isNaN(page)) {
            return { issues: [{ message: 'page must be a number' }] };
          }
          return { value: { page, q: raw.q } };
        },
      },
    } satisfies StandardSchemaV1;
    const c = await createTestContext('GET', '/users?page=2&q=ada', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });

    const response = await handlePageGet(
      defineHandler.withValidator({ query })(() => ({ users: [] })),
      undefined,
      c,
      'users',
      mockRenderFn,
      mockGetAssetTags,
      undefined,
      { exposeQuery: true },
    );

    const body = await json<PageResponse>(response);
    // The raw search is `page=2`, so a string here means the page read the URL instead.
    expect(body.query).toEqual({ page: 2, q: 'ada' });
  });

  it('keeps a successfully validated query when the loader renders a not-found boundary', async () => {
    const query = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate(value: unknown) {
          return { value: { page: Number((value as Record<string, string>).page) } };
        },
      },
    } satisfies StandardSchemaV1;
    const c = await createTestContext('GET', '/users?page=2', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });
    const response = await handlePageGet(
      defineHandler.withValidator({ query })(() => new Response(null, { status: 404 })),
      undefined,
      c,
      'users',
      mockRenderFn,
      mockGetAssetTags,
      undefined,
      { exposeQuery: true, querySchema: query, boundaries: { notFound: 'missing', errors: [] } },
    );
    expect(response.status).toBe(404);
    expect(await json<PageResponse>(response)).toMatchObject({
      component: 'missing',
      query: { page: 2 },
    });
  });

  it('keeps the validated query on the server until the page exposes it', async () => {
    const query = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate(value: unknown) {
          return { value: { page: Number((value as Record<string, string>).page) } };
        },
      },
    } satisfies StandardSchemaV1;
    const loader = defineHandler.withValidator({ query })(() => ({ users: [] }));
    const read = async (options?: { exposeQuery?: boolean }) => {
      const c = await createTestContext('GET', '/users?page=2', {
        headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
      });
      const response = await handlePageGet(
        loader,
        undefined,
        c,
        'users',
        mockRenderFn,
        mockGetAssetTags,
        undefined,
        options,
      );
      return (await json<PageResponse>(response)).query;
    };

    expect(await read()).toBeUndefined();
    expect(await read({ exposeQuery: true })).toEqual({ page: 2 });
  });

  it('uses the composed loader query even when the loader calls another validated handler', async () => {
    const query = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: () => ({ value: { page: 2 } }),
      },
    } satisfies StandardSchemaV1;
    const lookup = defineHandler.withValidator({
      query: {
        '~standard': {
          version: 1,
          vendor: 'test',
          validate: () => ({ value: { lookup: 'separate query' } }),
        },
      },
    })(() => ({}));
    const loader = defineHandler.withValidator({ query })(async (c) => {
      await lookup(c);
      return { users: [] };
    });
    const c = await createTestContext('GET', '/users?page=2', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });
    const response = await handlePageGet(
      defineHandler(async (_c, next) => next(), loader),
      undefined,
      c,
      'users',
      mockRenderFn,
      mockGetAssetTags,
      undefined,
      { exposeQuery: true },
    );
    expect((await json<PageResponse>(response)).query).toEqual({ page: 2 });
  });

  it('names exposeQuery when a published query cannot be serialized', async () => {
    class Money {
      constructor(readonly cents: number) {}
    }
    const query = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate() {
          return { value: { price: new Money(100) } };
        },
      },
    } satisfies StandardSchemaV1;
    const c = await createTestContext('GET', '/users', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });

    await expect(
      handlePageGet(
        defineHandler.withValidator({ query })(() => ({ users: [] })),
        undefined,
        c,
        'users',
        mockRenderFn,
        mockGetAssetTags,
        undefined,
        { exposeQuery: true, dev: true },
      ),
    ).rejects.toThrow(/exposeQuery/);
  });

  it.each([{ value: false }, { value: ['ADA', 'BEA'] }])(
    'omits the query field for a non-record result $value',
    async ({ value }) => {
      const query = {
        '~standard': {
          version: 1,
          vendor: 'test',
          validate: () => ({ value }),
        },
      } satisfies StandardSchemaV1;
      const c = await createTestContext('GET', '/users?tag=ada&tag=bea', {
        headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
      });

      const response = await handlePageGet(
        defineHandler.withValidator({ query })(() => ({ users: [] })),
        undefined,
        c,
        'users',
        mockRenderFn,
        mockGetAssetTags,
        undefined,
        { exposeQuery: true },
      );

      const body = await json<PageResponse>(response);
      expect(body).not.toHaveProperty('query');
      expect(body.url).toBe('/users?tag=ada&tag=bea');
    },
  );

  it('keeps the raw query in the URL when the loader has no schema', async () => {
    const c = await createTestContext('GET', '/users?tag=a&tag=b&q=ada', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });

    const response = await handlePageGet(
      () => ({ users: [] }),
      undefined,
      c,
      'users',
      mockRenderFn,
      mockGetAssetTags,
    );

    const body = await json<PageResponse>(response);
    expect(body).not.toHaveProperty('query');
    expect(body.url).toBe('/users?tag=a&tag=b&q=ada');
  });

  it('leaves inherited-name query keys in the URL', async () => {
    const c = await createTestContext('GET', '/users?toString=x&constructor=y&__proto__=z', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });

    const response = await handlePageGet(
      () => ({ users: [] }),
      undefined,
      c,
      'users',
      mockRenderFn,
      mockGetAssetTags,
    );

    expect(response.status).toBe(200);
    const body = await json<PageResponse>(response);
    expect(body).not.toHaveProperty('query');
    expect(body.url).toBe('/users?toString=x&constructor=y&__proto__=z');
  });

  it('drops the action key from the page query on a mutation re-render', async () => {
    const c = await createTestContext('POST', '/books?delete&page=2', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });
    markActionKey(c.req.raw);

    const response = await handlePageMutation(
      () => undefined,
      () => ({ books: [] }),
      undefined,
      c,
      'books',
      mockRenderFn,
      mockGetAssetTags,
    );

    const body = await json<PageResponse>(response);
    // The page URL leaves the action key out, so the page query must too.
    expect(body.url).toBe('/books?page=2');
    expect(body).not.toHaveProperty('query');
  });

  it('validates the page query without the named action selector on re-render', async () => {
    const query = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate(value: unknown) {
          const params = value as Record<string, string>;
          return Object.keys(params).length === 2 && params.page === '2' && params.term === '%FF'
            ? { value: { page: 2, term: params.term } }
            : { issues: [{ message: 'Expected the same page and term parameters as on GET' }] };
        },
      },
    } satisfies StandardSchemaV1;
    const c = await createTestContext('POST', '/books?delete&page=2&term=%FF', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });
    markActionKey(c.req.raw);
    const response = await handlePageMutation(
      () => undefined,
      defineHandler.withValidator({ query })(() => ({ books: [] })),
      undefined,
      c,
      'books',
      mockRenderFn,
      mockGetAssetTags,
      undefined,
      { exposeQuery: true },
    );
    expect(response.status).toBe(200);
    expect((await json<PageResponse>(response)).query).toEqual({ page: 2, term: '%FF' });
  });

  it('keeps named action inputs for loaders that do not expose their validated query', async () => {
    const query = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate(value: unknown) {
          return { value };
        },
      },
    } satisfies StandardSchemaV1;
    const c = await createTestContext('POST', '/books?delete&page=2', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });
    markActionKey(c.req.raw);
    const response = await handlePageMutation(
      () => undefined,
      defineHandler.withValidator({ query })((_c, { query }) => ({ loaderQuery: query })),
      undefined,
      c,
      'books',
      mockRenderFn,
      mockGetAssetTags,
    );
    const body = await json<PageResponse>(response);
    expect(body).toMatchObject({
      props: { loaderQuery: { delete: '', page: '2' } },
      url: '/books?page=2',
    });
    expect(body).not.toHaveProperty('query');
  });

  it("never hands the page the action's validated query", async () => {
    const coupon = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate(value: unknown) {
          return { value: { coupon: `looked-up:${(value as Record<string, string>).coupon}` } };
        },
      },
    } satisfies StandardSchemaV1;
    const c = await createTestContext('POST', '/books?coupon=SPRING', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });

    const response = await handlePageMutation(
      defineHandler.withValidator({ query: coupon })(() => undefined),
      // The page loader validates nothing, so the action is the last writer.
      () => ({ books: [] }),
      undefined,
      c,
      'books',
      mockRenderFn,
      mockGetAssetTags,
      undefined,
      // The page publishes its query, so a stale action slot would leak it.
      { exposeQuery: true },
    );

    const body = await json<PageResponse>(response);
    expect(body).not.toHaveProperty('query');
    expect(body.url).toBe('/books?coupon=SPRING');
  });

  it('Response redirect — passes through', async () => {
    const c = await createTestContext('POST', '/users', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });

    const redirect = new Response(null, {
      status: 302,
      headers: { Location: '/users/1' },
    });
    const mutationHandler = vi.fn(() => redirect);

    const response = await handlePageMutation(
      mutationHandler,
      undefined,
      undefined,
      c,
      'users',
      mockRenderFn,
      mockGetAssetTags,
    );

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('/users/1');
  });

  it('ValidationError thrown — re-runs GET with errors', async () => {
    const c = await createTestContext('POST', '/users', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });

    const mutationHandler = vi.fn(() => {
      throw new ValidationError({ name: 'required' });
    });
    const getHandler = vi.fn(() => ({ users: [] }));

    const response = await handlePageMutation(
      mutationHandler,
      getHandler,
      undefined,
      c,
      'users',
      mockRenderFn,
      mockGetAssetTags,
    );

    const body = await json<PageResponse>(response);
    expect(body.errors).toEqual({ name: 'required' });
    expect(body.props).toEqual({ users: [] });
  });

  it.each([true, false])(
    'sends shared data the action updates (page JSON: %s)',
    async (pagesRequest) => {
      const c = await createTestContext('POST', '/users', {
        headers: pagesRequest
          ? { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION }
          : {},
        shared: { count: 2 },
      });
      const render = vi.fn(async (_page: { shared: unknown }) => '<html></html>');

      const response = await handlePageMutation(
        (ctx: CloudContext) => {
          ctx.set('shared', { ...(ctx.get('shared') as object), count: 99 });
        },
        () => ({}),
        undefined,
        c,
        'users',
        render,
        mockGetAssetTags,
      );

      const shared = pagesRequest
        ? (await json<PageResponse>(response)).shared
        : render.mock.lastCall?.[0].shared;
      expect(shared).toEqual({ count: 99 });
    },
  );

  it('keeps the shared data an action updated before a ValidationError', async () => {
    const c = await createTestContext('POST', '/users', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
      shared: { count: 2 },
    });

    const response = await handlePageMutation(
      (ctx: CloudContext) => {
        ctx.set('shared', { ...(ctx.get('shared') as object), count: 99 });
        throw new ValidationError({ name: 'required' });
      },
      () => ({}),
      undefined,
      c,
      'users',
      mockRenderFn,
      mockGetAssetTags,
    );

    const body = await json<PageResponse>(response);
    expect(body.errors).toEqual({ name: 'required' });
    expect(body.shared).toEqual({ count: 99 });
  });

  it('keeps the middleware shared data when the action leaves it alone', async () => {
    const c = await createTestContext('POST', '/users', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
      shared: { count: 2 },
    });

    const response = await handlePageMutation(
      () => undefined,
      () => ({}),
      undefined,
      c,
      'users',
      mockRenderFn,
      mockGetAssetTags,
    );

    expect((await json<PageResponse>(response)).shared).toEqual({ count: 2 });
  });

  it('ValidationError HTML responses include collected dev CSS', async () => {
    const c = await createTestContext('POST', '/users');
    const mutationHandler = vi.fn(() => {
      throw new ValidationError({ name: 'required' });
    });
    const getHandler = vi.fn(() => ({ users: [] }));
    const renderFn = vi.fn(
      async (_pageObj: RenderPage, assetTags) => `<html><head>${assetTags.css}</head></html>`,
    );

    const response = await handlePageMutation(
      mutationHandler,
      getHandler,
      undefined,
      c,
      'users',
      renderFn,
      async () => ({
        css: '',
        preloads: '',
        body: '',
        devCss: [{ url: '/pages/users.css', css: '.error{color:red}' }],
      }),
    );

    const html = await response.text();
    expect(html).toContain('data-vite-dev-id="/pages/users.css"');
    expect(html).toContain('.error{color:red}');
  });

  it('Response 400 (withValidator) — extracts errors, re-runs GET', async () => {
    const c = await createTestContext('POST', '/users', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });

    const validationResponse = Response.json(
      {
        issues: [
          {
            slot: 'body',
            issues: [{ message: 'required', path: 'name' }],
          },
        ],
      },
      { status: 400 },
    );
    const mutationHandler = vi.fn(() => validationResponse);
    const getHandler = vi.fn(() => ({ users: [] }));

    const response = await handlePageMutation(
      mutationHandler,
      getHandler,
      undefined,
      c,
      'users',
      mockRenderFn,
      mockGetAssetTags,
    );

    const body = await json<PageResponse>(response);
    expect(body.errors).toEqual({ name: 'required' });
  });

  it.each([
    {
      name: 'JSON without withValidator issues',
      response: () => Response.json({ error: 'Slug taken' }, { status: 400 }),
      body: '{"error":"Slug taken"}',
    },
    {
      name: 'text',
      response: () => new Response('Missing title', { status: 400 }),
      body: 'Missing title',
    },
  ])('Response 400 with $name passes through unchanged', async ({ response, body }) => {
    const c = await createTestContext('POST', '/users', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });
    const getHandler = vi.fn(() => ({ users: [] }));

    const result = await handlePageMutation(
      () => response(),
      getHandler,
      undefined,
      c,
      'users',
      mockRenderFn,
      mockGetAssetTags,
    );

    expect(result.status).toBe(400);
    expect(await result.text()).toBe(body);
    expect(getHandler).not.toHaveBeenCalled();
  });

  it.each<{
    name: string;
    headers: Record<string, string>;
    action: () => undefined;
    loader: (c: CloudContext) => Response | Promise<Response>;
    status: number;
  }>([
    {
      name: 'void action passes through a loader redirect',
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
      action: () => undefined,
      loader: (c: CloudContext) => c.redirect('/posts'),
      status: 302,
    },
    {
      name: 'void action passes through a loader 404',
      headers: {},
      action: () => undefined,
      loader: (c: CloudContext) => c.notFound(),
      status: 404,
    },
    {
      name: 'ValidationError passes through a loader redirect',
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
      action: () => {
        throw new ValidationError({ title: 'required' });
      },
      loader: (c: CloudContext) => c.redirect('/posts'),
      status: 302,
    },
  ])('$name', async ({ headers, action, loader, status }) => {
    const c = await createTestContext('POST', '/posts/1', { headers });
    const render = vi.fn(async () => '<html></html>');

    const response = await handlePageMutation(
      action,
      loader,
      undefined,
      c,
      'post',
      render,
      mockGetAssetTags,
    );

    expect(response.status).toBe(status);
    expect(response.headers.get('Location')).toBe(status === 302 ? '/posts' : null);
    expect(render).not.toHaveBeenCalled();
  });

  it('Response 204 (void from withValidator) — re-runs GET', async () => {
    const c = await createTestContext('POST', '/users', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });

    const voidResponse = new Response(null, { status: 204 });
    const mutationHandler = vi.fn(() => voidResponse);
    const getHandler = vi.fn(() => ({ users: ['created'] }));

    const response = await handlePageMutation(
      mutationHandler,
      getHandler,
      undefined,
      c,
      'users',
      mockRenderFn,
      mockGetAssetTags,
    );

    const body = await json<PageResponse>(response);
    expect(body.props).toEqual({ users: ['created'] });
    expect(body.errors).toBeNull();
  });

  it('post-mutation HTML rerenders include collected dev CSS', async () => {
    const c = await createTestContext('POST', '/users');
    const renderFn = vi.fn(
      async (_pageObj: RenderPage, assetTags) => `<html><head>${assetTags.css}</head></html>`,
    );

    const response = await handlePageMutation(
      () => undefined,
      () => ({ users: ['created'] }),
      undefined,
      c,
      'users',
      renderFn,
      async () => ({
        css: '',
        preloads: '',
        body: '',
        devCss: [{ url: '/pages/users.css', css: '.created{color:green}' }],
      }),
    );

    const html = await response.text();
    expect(html).toContain('data-vite-dev-id="/pages/users.css"');
    expect(html).toContain('.created{color:green}');
  });

  it('re-throws non-ValidationError errors', async () => {
    const c = await createTestContext('POST', '/users', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });

    const mutationHandler = vi.fn(() => {
      throw new Error('boom');
    });

    await expect(
      handlePageMutation(
        mutationHandler,
        undefined,
        undefined,
        c,
        'users',
        mockRenderFn,
        mockGetAssetTags,
      ),
    ).rejects.toThrow('boom');
  });

  it('island mutation — ValidationError returns JSON 422', async () => {
    const c = await createTestContext('POST', '/contact');

    const mutationHandler = vi.fn(() => {
      throw new ValidationError({ email: 'required' });
    });

    const response = await handlePageMutation(
      mutationHandler,
      undefined,
      undefined,
      c,
      'contact',
      mockRenderFn,
      mockGetAssetTags,
      undefined,
      { renderMode: 'island' },
    );

    expect(response.status).toBe(422);
    const body = await json<{ errors: Record<string, string> }>(response);
    expect(body.errors).toEqual({ email: 'required' });
  });

  it('island mutation — withValidator 400 returns JSON 422', async () => {
    const c = await createTestContext('POST', '/contact');

    const validationResponse = Response.json(
      {
        issues: [
          {
            slot: 'body',
            issues: [{ message: 'required', path: 'email' }],
          },
        ],
      },
      { status: 400 },
    );
    const mutationHandler = vi.fn(() => validationResponse);

    const response = await handlePageMutation(
      mutationHandler,
      undefined,
      undefined,
      c,
      'contact',
      mockRenderFn,
      mockGetAssetTags,
      undefined,
      { renderMode: 'island' },
    );

    expect(response.status).toBe(422);
    const body = await json<{ errors: Record<string, string> }>(response);
    expect(body.errors).toEqual({ email: 'required' });
  });

  it('island mutation — success returns JSON 200', async () => {
    const c = await createTestContext('POST', '/contact');

    const mutationHandler = vi.fn(() => undefined);

    const response = await handlePageMutation(
      mutationHandler,
      undefined,
      undefined,
      c,
      'contact',
      mockRenderFn,
      mockGetAssetTags,
      undefined,
      { renderMode: 'island' },
    );

    expect(response.status).toBe(200);
    const body = await json<{ success: boolean }>(response);
    expect(body.success).toBe(true);
  });

  it('island mutation — redirect passes through', async () => {
    const c = await createTestContext('POST', '/contact');

    const redirect = new Response(null, {
      status: 302,
      headers: { Location: '/dashboard' },
    });
    const mutationHandler = vi.fn(() => redirect);

    const response = await handlePageMutation(
      mutationHandler,
      undefined,
      undefined,
      c,
      'contact',
      mockRenderFn,
      mockGetAssetTags,
      undefined,
      { renderMode: 'island' },
    );

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('/dashboard');
  });
});

describe('handlePageGet with deferred props', () => {
  it('SPA — streams NDJSON with immediate props first, then deferred', async () => {
    const c = await createTestContext('GET', '/dashboard', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });

    const handler = vi.fn(() => ({
      projects: [1, 2],
      usage: defer(() => Promise.resolve({ requests: 100 })),
    }));

    const response = await handlePageGet(
      handler,
      undefined,
      c,
      'dashboard',
      mockRenderFn,
      mockGetAssetTags,
    );

    expect(response.headers.get('content-type')).toBe('application/x-ndjson');
    const text = await response.text();
    const lines = text.trim().split('\n');
    expect(lines.length).toBe(2);

    const pageObj = deserializePageData<
      PageResponse & { __deferred: string; data: unknown; error: string }
    >(lines[0]);
    expect(pageObj.props).toEqual({
      projects: [1, 2],
      usage: { value: null, loading: true, error: null },
    });
    expect(pageObj.deferred).toEqual(['usage']);
    expect(pageObj.deferredKeys).toEqual({ usage: 'usage' });

    const deferredLine = deserializePageData<
      PageResponse & { __deferred: string; data: unknown; error: string }
    >(lines[1]);
    expect(deferredLine.__deferred).toBe('usage');
    expect(deferredLine.data).toEqual({ requests: 100 });
  });

  it('SPA — streams null for a deferred resolver that returns undefined', async () => {
    const c = await createTestContext('GET', '/post', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });

    const response = await handlePageGet(
      () => ({ title: 'x', post: defer(() => Promise.resolve(undefined)) }),
      undefined,
      c,
      'post',
      mockRenderFn,
      mockGetAssetTags,
    );

    const lines = (await response.text()).trim().split('\n');
    expect(
      deserializePageData<PageResponse & { __deferred: string; data: unknown; error: string }>(
        lines[1],
      ),
    ).toEqual({ __deferred: 'post', data: undefined });
  });

  it('SPA — dev streams the raw error for a failed deferred resolver', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const c = await createTestContext('GET', '/dashboard', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });

    const handler = vi.fn(() => ({
      projects: [],
      usage: defer(() => Promise.reject(new Error('timeout'))),
    }));

    try {
      const response = await handlePageGet(
        handler,
        undefined,
        c,
        'dashboard',
        mockRenderFn,
        mockGetAssetTags,
        undefined,
        { dev: true },
      );

      const text = await response.text();
      const lines = text.trim().split('\n');
      expect(lines.length).toBe(2);

      const deferredLine = deserializePageData<
        PageResponse & { __deferred: string; data: unknown; error: string }
      >(lines[1]);
      expect(deferredLine.__deferred).toBe('usage');
      expect(deferredLine.error).toBe('timeout');
    } finally {
      consoleError.mockRestore();
    }
  });

  it('SPA — production streams a generic error and logs the original', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const c = await createTestContext('GET', '/dashboard', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });
    const error = new Error('db 10.0.0.5 refused');

    try {
      const response = await handlePageGet(
        () => ({ usage: defer(() => Promise.reject(error)) }),
        undefined,
        c,
        'dashboard',
        mockRenderFn,
        mockGetAssetTags,
      );

      const text = await response.text();
      expect(text).not.toContain('10.0.0.5');
      expect(
        deserializePageData<PageResponse & { __deferred: string; data: unknown; error: string }>(
          text.trim().split('\n')[1],
        ),
      ).toEqual({
        __deferred: 'usage',
        error: 'Internal Server Error',
      });
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining('"msg":"deferred prop failed"'),
      );
      expect(JSON.parse(consoleError.mock.calls[0][0] as string)).toMatchObject({
        error: { message: error.message },
      });
    } finally {
      consoleError.mockRestore();
    }
  });

  it('SSR — production rejects deferred props with a generic error', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const c = await createTestContext('GET', '/dashboard');
    const error = new Error('db 10.0.0.5 refused');

    try {
      const response = await handlePageGet(
        () => ({ usage: defer(() => Promise.reject(error)) }),
        undefined,
        c,
        'dashboard',
        mockRenderFn,
        mockGetAssetTags,
      );

      const text = await response.text();
      expect(text).not.toContain('10.0.0.5');
      expect(text).toContain('window.__rejectDeferred("usage",');
      expect(text).toContain('"Internal Server Error"');
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining('"msg":"deferred prop failed"'),
      );
      expect(JSON.parse(consoleError.mock.calls[0][0] as string)).toMatchObject({
        error: { message: error.message },
      });
    } finally {
      consoleError.mockRestore();
    }
  });

  it('SPA — production keeps HTTPException messages for deferred props', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const c = await createTestContext('GET', '/dashboard', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });

    try {
      const response = await handlePageGet(
        () => ({
          usage: defer(() =>
            Promise.reject(new HTTPException(403, { message: 'Upgrade required' })),
          ),
        }),
        undefined,
        c,
        'dashboard',
        mockRenderFn,
        mockGetAssetTags,
      );

      const text = await response.text();
      expect(
        deserializePageData<PageResponse & { __deferred: string; data: unknown; error: string }>(
          text.trim().split('\n')[1],
        ),
      ).toEqual({
        __deferred: 'usage',
        error: 'Upgrade required',
        status: 403,
      });
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it('SSR — streams HTML then deferred script tags', async () => {
    const c = await createTestContext('GET', '/dashboard');

    const handler = vi.fn(() => ({
      projects: [1],
      usage: defer(() => Promise.resolve({ requests: 100 })),
    }));

    const renderFn = vi.fn(
      async (pageObj: RenderPage) =>
        `<script id="__VOID_PAGE_DATA__" type="application/json">${JSON.stringify(pageObj)}</script><div id="app"></div>`,
    );

    const response = await handlePageGet(
      handler,
      undefined,
      c,
      'dashboard',
      renderFn,
      mockGetAssetTags,
    );

    const text = await response.text();
    expect(text).toContain('__VOID_PAGE_DATA__');
    expect(text).toContain('"deferred":["usage"]');
    expect(text).toContain('window.__resolveDeferred("usage",');
    expect(text).toContain(serializePageData({ requests: 100 }));
  });

  it('client-only page — returns an empty app shell with initial page data', async () => {
    const c = await createTestContext('GET', '/analytics');

    const handler = vi.fn(() => ({ title: 'Analytics' }));
    const renderFn = Object.assign(
      vi.fn(async () => '<html>server rendered</html>'),
      {
        preamble: () => '<script type="module">window.__reactPreamble = true</script>',
      },
    );
    const response = await handlePageGet(
      handler,
      () => ({ title: 'Analytics | App' }),
      c,
      'analytics',
      renderFn,
      mockGetAssetTags,
      undefined,
      { renderMode: 'client' },
    );

    const html = await response.text();
    expect(renderFn).not.toHaveBeenCalled();
    expect(html).toContain('<title>Analytics | App</title>');
    expect(html).toContain('window.__reactPreamble = true');
    expect(html).toContain('<div id="app" data-void-ssr="false"></div>');
    expect(html).toContain('__VOID_PAGE_DATA__');
    expect(
      deserializePageData(
        html.match(/<script id="__VOID_PAGE_DATA__"[^>]*>([\s\S]*?)<\/script>/)![1],
      ),
    ).toMatchObject({ component: 'analytics', props: { title: 'Analytics' } });
    expect(html).not.toContain('server rendered');
  });

  it('client-only page — streams deferred script tags after the shell', async () => {
    const c = await createTestContext('GET', '/analytics');

    const response = await handlePageGet(
      () => ({
        title: 'Analytics',
        stats: defer(() => Promise.resolve({ visits: 12 })),
      }),
      undefined,
      c,
      'analytics',
      mockRenderFn,
      mockGetAssetTags,
      undefined,
      { renderMode: 'client' },
    );

    const html = await response.text();
    expect(html).toContain('<div id="app" data-void-ssr="false"></div>');
    expect(
      deserializePageData<{ deferred: Array<string> }>(
        html.match(/<script id="__VOID_PAGE_DATA__"[^>]*>([\s\S]*?)<\/script>/)![1],
      ).deferred,
    ).toEqual(['stats']);
    expect(html).toContain('window.__resolveDeferred("stats",');
    expect(html).toContain(serializePageData({ visits: 12 }));
  });

  it('deferred named group — resolves all keys together', async () => {
    const c = await createTestContext('GET', '/dashboard', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });

    const analyticsResolver = () =>
      Promise.resolve({ metrics: { count: 5 }, chart: { data: [1] } });

    const analytics = defer('analytics', analyticsResolver);
    const handler = vi.fn(() => ({
      projects: [1],
      metrics: analytics,
      chart: analytics,
    }));

    const response = await handlePageGet(
      handler,
      undefined,
      c,
      'dashboard',
      mockRenderFn,
      mockGetAssetTags,
    );

    const text = await response.text();
    const lines = text.trim().split('\n');
    expect(lines.length).toBe(2);

    const pageObj = deserializePageData<
      PageResponse & { __deferred: string; data: unknown; error: string }
    >(lines[0]);
    expect(pageObj.deferred).toEqual(['analytics']);
    expect(pageObj.deferredKeys).toEqual({ metrics: 'analytics', chart: 'analytics' });

    const deferredLine = deserializePageData<
      PageResponse & { __deferred: string; data: unknown; error: string }
    >(lines[1]);
    expect(deferredLine.__deferred).toBe('analytics');
    expect(deferredLine.data).toHaveProperty('metrics');
    expect(deferredLine.data).toHaveProperty('chart');
  });
});

describe('Pages build recovery', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  function pagesContext(method: 'GET' | 'POST', build: string | null) {
    return createTestContext(method, '/blog/post', {
      headers: {
        'x-voidpages': 'true',
        'X-VoidPages-Version': PAGES_PROTOCOL_VERSION,
        ...(build === null ? {} : { 'X-VoidPages-Build': build }),
      },
    });
  }

  it('answers a tab from another build with a reload instead of page props', async () => {
    vi.stubGlobal('__VOID_PAGES_BUILD_ID__', 'build-2');
    const handler = vi.fn(() => ({ title: 'post' }));
    const render = vi.fn(async () => 'rendered');

    const response = await handlePageGet(
      handler,
      undefined,
      await pagesContext('GET', 'build-1'),
      'blog/post',
      render,
      mockGetAssetTags,
    );

    // Nothing from this build may reach a client that cannot import it.
    expect(handler).not.toHaveBeenCalled();
    expect(render).not.toHaveBeenCalled();
    expect(response.headers.get('X-VoidPages')).toBeNull();
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    // The client reloads because this build differs from its own.
    expect(response.headers.get('X-VoidPages-Build')).toBe('build-2');
  });

  it('serves the payload to the build that rendered it', async () => {
    vi.stubGlobal('__VOID_PAGES_BUILD_ID__', 'build-2');

    const response = await handlePageGet(
      () => ({ title: 'post' }),
      undefined,
      await pagesContext('GET', 'build-2'),
      'blog/post',
      mockRenderFn,
      mockGetAssetTags,
    );

    expect(response.headers.get('X-VoidPages')).toBe('true');
    expect(response.headers.get('X-VoidPages-Build')).toBe('build-2');
  });

  it('names its build on the HTML document, which ISR copies into its JSON cache', async () => {
    vi.stubGlobal('__VOID_PAGES_BUILD_ID__', 'build-2');

    const response = await handlePageGet(
      () => ({ title: 'post' }),
      undefined,
      await createTestContext('GET', '/blog/post'),
      'blog/post',
      mockRenderFn,
      mockGetAssetTags,
    );

    expect(response.headers.get('content-type')).toContain('text/html');
    expect(response.headers.get('X-VoidPages-Build')).toBe('build-2');
  });

  it('keeps its response for a stale mutation, so the action never replays', async () => {
    vi.stubGlobal('__VOID_PAGES_BUILD_ID__', 'build-2');
    const action = vi.fn();

    const response = await handlePageMutation(
      action,
      () => ({ title: 'post' }),
      undefined,
      await pagesContext('POST', 'build-1'),
      'blog/post',
      mockRenderFn,
      mockGetAssetTags,
    );

    expect(action).toHaveBeenCalledOnce();
    expect(response.headers.get('X-VoidPages')).toBe('true');
    expect(response.headers.get('X-VoidPages-Build')).toBe('build-2');
  });
});

describe('flattenValidationErrors', () => {
  it('flattens nested issues format into flat map', () => {
    const body = {
      issues: [
        {
          slot: 'body',
          issues: [
            { message: 'required', path: 'name' },
            { message: 'invalid', path: 'email' },
          ],
        },
      ],
    };

    expect(flattenValidationErrors(body)).toEqual({
      name: 'required',
      email: 'invalid',
    });
  });

  it('uses slot as key fallback when no path', () => {
    const body = {
      issues: [
        {
          slot: 'body',
          issues: [{ message: 'invalid body' }],
        },
      ],
    };

    expect(flattenValidationErrors(body)).toEqual({
      body: 'invalid body',
    });
  });

  it('returns empty object for null/undefined input', () => {
    expect(flattenValidationErrors(null)).toEqual({});
    expect(flattenValidationErrors(undefined)).toEqual({});
  });
});

it('negotiates result-only page actions on the resolved target', async () => {
  const app = new Hono<CloudEnv>();
  const runtime = createRoutingRuntime(app as unknown as Hono, { nodeTarget: true });
  const resultHeader = 'X-VoidPages-Action-Result';
  const resultType = 'application/vnd.void.action-result+json';
  const headers = { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION };
  const result = { date: new Date('2026-11-08'), count: 42n, map: new Map([['x', 1]]) };
  const mutate = vi.fn((c: CloudContext) => {
    c.header('Set-Cookie', 'action=ran; Path=/');
    return result;
  });
  const loader = vi.fn(() => ({ fresh: true }));
  const target = '/items/2?save&tab=profile';
  const cacheRules: Array<[string, string]> = [
    ['Cache-Control', 'public, max-age=600'],
    ['CDN-Cache-Control', 'public'],
    ['Cloudflare-CDN-Cache-Control', 'public'],
    ['Surrogate-Control', 'max-age=600'],
  ];
  app.onError((_error, c) => c.text('Unhandled', 500));
  app.use(runtime.contextMiddleware);
  app.use(runtime.headerMiddleware([{ pattern: '/items/**', headers: cacheRules }]));
  app.use('/items/:id', async (c, next) => {
    if (c.req.header('app-error')) {
      throw new ValidationError({ name: 'app' });
    }
    await next();
    if (c.req.header('replace') === 'app') {
      c.res = c.json({ replaced: 'app' });
    }
  });
  app.post('/rewrite', (c) => (c as CloudContext).rewrite(target));
  for (const status of [303, 307, 308] as const) {
    app.post('/redirect/' + status, (c) => c.redirect(target, status));
  }
  const wrap = (handler: ReturnType<typeof defineHandler>) =>
    definePageAction(handler, { reload: false });
  const save = wrap(
    defineHandler(async (c, next) => {
      if (!c.req.header('Authorization')) {
        return c.text('Sign in', 401);
      }
      if (c.req.header('route-error')) {
        throw new ValidationError({ name: 'route' });
      }
      await next();
      if (c.req.header('replace') === 'route') {
        return c.json({ replaced: 'route' });
      }
    }, mutate),
  );
  const actions = {
    save,
    legacy: defineHandler(mutate),
    empty: wrap(defineHandler(() => undefined)),
    explicit: wrap(defineHandler(() => new Response(null, { status: 204 }))),
    json: wrap(defineHandler((c) => c.json({ explicit: true }))),
    invalid: wrap(
      defineHandler.withValidator({
        body: {
          '~standard': {
            version: 1,
            vendor: 'test',
            validate: () => ({ issues: [{ message: 'Required', path: ['name'] }] }),
          },
        },
      })(mutate),
    ),
    throws: wrap(
      defineHandler(() => {
        throw new ValidationError({ name: 'action' });
      }),
    ),
    unserializable: wrap(defineHandler(() => () => {})),
  };
  const route = {
    componentId: 'items',
    load: async () => ({ actions, loader }),
    namedActions: true,
    render: mockRenderFn,
    assets: mockGetAssetTags,
    headConfig: null,
    renderOptions: {},
  };
  app.get('/items/:id', createPageGetHandler(route));
  app.post('/items/:id', createPageMutationHandler(route));
  app.post(
    '/island',
    createPageMutationHandler({ ...route, renderOptions: { renderMode: 'island' } }),
  );
  const post = (url: string, capability: string | null = url, extra: Record<string, string> = {}) =>
    app.request(url, {
      method: 'POST',
      body: '{}',
      headers: {
        'Content-Type': 'application/json',
        ...headers,
        Authorization: 'test',
        ...(capability && { [resultHeader]: actionTargetId(capability) }),
        ...extra,
      },
    });

  const reply = await post(target);
  expect(reply.headers.get('Content-Type')).toBe(resultType);
  expect(reply.headers.get(resultHeader)).toBe(actionTargetId(target));
  expect(reply.headers.get('X-VoidPages')).toBeNull();
  expect(reply.headers.getSetCookie()).toEqual(['action=ran; Path=/']);
  expect(reply.headers.get('Cache-Control')).toBe('no-store');
  for (const [name] of cacheRules.slice(1)) {
    expect(reply.headers.get(name)).toBeNull();
  }
  const hosted = applyHeaderRules(reply, '/items/2', [
    { pattern: '/items/*', headers: [...cacheRules, ['X-Hosted-Rule', 'applied']] },
  ]);
  expect(hosted.headers.get('X-Hosted-Rule')).toBe('applied');
  expect(hosted.headers.get('Cache-Control')).toBe('no-store');
  for (const [name] of cacheRules.slice(1)) {
    expect(hosted.headers.get(name)).toBeNull();
  }
  expect(parse(await hosted.text())).toEqual({ result });
  expect(mutate).toHaveBeenCalledTimes(1);
  expect(loader).not.toHaveBeenCalled();

  for (const [url, capability] of [
    [target, null],
    [target, '/items/1?save&tab=profile'],
    [target, '/items/2?empty'],
    ['/rewrite', '/rewrite'],
    ['/items/2?explicit', '/items/2?explicit'],
  ] as const) {
    expect(await json(await post(url, capability))).toMatchObject({ props: { fresh: true } });
  }
  expect(loader).toHaveBeenCalledTimes(5);
  expect(mutate).toHaveBeenCalledTimes(5);
  const legacy = await post('/items/2?legacy', null);
  const advertised = await post('/items/2?legacy');
  expect([...advertised.headers]).toEqual([...legacy.headers]);
  expect(advertised.headers.get('Cache-Control')).toBe('public, max-age=600');
  expect(await advertised.text()).toBe(await legacy.text());
  expect(mutate).toHaveBeenCalledTimes(7);
  expect(loader).toHaveBeenCalledTimes(7);

  expect(await (await post('/island?empty')).json()).toEqual({ success: true });
  expect(parse(await (await post('/items/2?empty')).text())).toStrictEqual({ result: undefined });
  for (const source of ['app', 'route']) {
    const replaced = await post(target, target, { replace: source });
    expect(replaced.headers.get('X-VoidPages')).toBeNull();
    expect(await replaced.json()).toEqual({ replaced: source });
  }
  expect(await (await post('/items/2?json')).json()).toEqual({ explicit: true });
  expect((await post('/items/2?unserializable')).status).toBe(500);
  expect((await post(target, target, { Authorization: '' })).status).toBe(401);
  expect((await post(target, target, { Origin: 'https://elsewhere.test' })).status).toBe(403);
  expect((await post(target, target, { 'app-error': '1' })).status).toBe(500);
  const skew = { 'X-VoidPages-Version': 'unsupported' };
  for (const [url, expected, extra] of [
    ['/items/2?throws', 'action', {}],
    ['/items/2?invalid', 'Required', {}],
    [target, 'route', { 'route-error': '1' }],
    ['/items/2?invalid', 'Required', skew],
  ] as const) {
    const response = await post(url, url, extra);
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ errors: { name: expected } });
  }
  const unsupported = await post(target, target, skew);
  expect(await unsupported.text()).toBe('');
  expect(unsupported.headers.get('X-VoidPages')).toBeNull();
  expect(mutate).toHaveBeenCalledTimes(10);
  expect(loader).toHaveBeenCalledTimes(7);
  expect(await json(await app.request(target, { headers }))).toMatchObject({
    props: { fresh: true },
  });

  try {
    vi.stubGlobal('window', { location: new URL('http://localhost/') });
    const fetch = vi.fn((url: string, init: RequestInit) => app.request(url, init));
    vi.stubGlobal('fetch', fetch);
    for (const status of [303, 307, 308] as const) {
      fetch.mockClear();
      const url = '/redirect/' + status;
      const { response, method } = await fetchPages(url, {
        method: 'POST',
        headers: { ...headers, Authorization: 'test', [resultHeader]: actionTargetId(url) },
      });
      expect(method).toBe(status === 303 ? 'GET' : 'POST');
      expect(new Headers(fetch.mock.calls[1][1].headers).has(resultHeader)).toBe(false);
      expect(await json(response)).toMatchObject({ props: { fresh: true } });
    }
    expect(mutate).toHaveBeenCalledTimes(12);
    expect(loader).toHaveBeenCalledTimes(11);
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each(['native', 'hosted'])(
  'preserves JSON and no-store for result-mode validation errors through %s rules',
  async (mode) => {
    const app = new Hono();
    const runtime = createRoutingRuntime(app, { nodeTarget: true });
    const path = '/items/1';
    const rules = [
      {
        pattern: '/items/*',
        headers: [
          ['Content-Type', 'text/html; charset=utf-8'],
          ['Cache-Control', 'public, max-age=60'],
          ['CDN-Cache-Control', 'public, max-age=600'],
          ['Cloudflare-CDN-Cache-Control', 'public, max-age=600'],
          ['Surrogate-Control', 'max-age=600'],
          ['X-Test-Rule', 'applied'],
        ] as Array<[string, string]>,
      },
    ];
    const loader = vi.fn();
    const action = definePageAction(
      defineHandler((c) => {
        if (c.req.header('X-Test-Explicit')) {
          return c.json({ explicit: true }, 422);
        }
        throw new ValidationError({ name: 'Required' });
      }),
      { reload: false },
    );
    app.use(runtime.contextMiddleware);
    if (mode === 'native') {
      app.use(runtime.headerMiddleware(rules));
    }
    app.post(
      '/items/:id',
      createPageMutationHandler({
        load: async () => ({ action, loader }),
        componentId: 'items',
        render: mockRenderFn,
        assets: mockGetAssetTags,
        headConfig: null,
        renderOptions: {},
      }),
    );

    const post = async (extra?: Record<string, string>) => {
      const response = await app.request(path, {
        method: 'POST',
        headers: {
          'X-VoidPages': 'true',
          'X-VoidPages-Version': PAGES_PROTOCOL_VERSION,
          [PAGE_ACTION_RESULT_HEADER]: actionTargetId(path),
          ...extra,
        },
      });
      return mode === 'hosted' ? applyHeaderRules(response, path, rules) : response;
    };

    const response = await post();
    expect(response.status).toBe(422);
    expect(response.headers.get('X-Test-Rule')).toBe('applied');
    expect(response.headers.get('Content-Type')).toBe('application/json');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('CDN-Cache-Control')).toBeNull();
    expect(response.headers.get('Cloudflare-CDN-Cache-Control')).toBeNull();
    expect(response.headers.get('Surrogate-Control')).toBeNull();
    expect((await createActionErrorFromResponse(response, path)).body).toEqual({
      errors: { name: 'Required' },
    });
    expect(loader).not.toHaveBeenCalled();

    const explicit = await post({ 'X-Test-Explicit': '1' });
    expect(explicit.status).toBe(422);
    expect(explicit.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(explicit.headers.get('Cache-Control')).toBe('public, max-age=60');
    expect(explicit.headers.get('CDN-Cache-Control')).toBe('public, max-age=600');
  },
);

it('keeps the unwrapped action wire bytes with the new capability header', async () => {
  const loader = vi.fn(() => ({ fresh: true }));
  const action = vi.fn(() => ({ discarded: true }));
  const request = async (capability: Record<string, string>) => {
    const c = await createTestContext('POST', '/legacy', {
      headers: {
        'X-VoidPages': 'true',
        'X-VoidPages-Version': PAGES_PROTOCOL_VERSION,
        ...capability,
      },
    });
    const response = await handlePageMutation(
      action,
      loader,
      undefined,
      c,
      'legacy',
      mockRenderFn,
      mockGetAssetTags,
    );
    return { status: response.status, headers: [...response.headers], body: await response.text() };
  };
  const legacy = await request({});
  const advertised = await request({ 'X-VoidPages-Action-Result': actionTargetId('/legacy') });
  expect(advertised).toEqual(legacy);
  expect(advertised.status).toBe(200);
  expect(advertised.headers).toEqual([
    ['content-type', 'application/json'],
    ['vary', 'X-VoidPages, X-VoidPages-Version'],
    ['x-powered-by', 'Void'],
    ['x-voidpages', 'true'],
    ['x-voidpages-version', PAGES_PROTOCOL_VERSION],
  ]);
  expect(advertised.body).toBe(
    serializePageData({
      component: 'legacy',
      props: { fresh: true },
      params: {},
      shared: {},
      url: '/legacy',
      errors: null,
    }),
  );
  expect(action).toHaveBeenCalledTimes(2);
  expect(loader).toHaveBeenCalledTimes(2);
});

import { once } from 'node:events';
import { createServer } from 'node:http';
import { setImmediate } from 'node:timers/promises';
import { Hono } from 'hono';
import { matchedRoutes } from 'hono/route';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { Mock } from 'vite-plus/test';
import type { PageQuery, RouteDestination } from 'void/routes';
import { applyHeaderRules } from '../../../edge/src/headers.ts';
import { PAGES_PROTOCOL_VERSION } from '../../../edge/src/pages-protocol.ts';
import { mergeRoutingRules } from '../../src/cli/headers.ts';
import { pageActionTargetId } from '../../src/pages/action-key.ts';
import {
  createActionClient,
  createLeaveGuard,
  createRouterFacade,
  createSsrRouter,
  createVoidRouter,
  currentRouterUrl,
  initIslands,
  mergeDataIntoHref,
  prefetchLink,
  readPageQuery,
  registerPageMatcher,
  ssrProxy,
  submitIslandAction,
  submitAction,
} from '../../src/pages/client.ts';
import type { PageUpdateOptions, VoidRouterConfig } from '../../src/pages/client.ts';
import { generateComponentManifest } from '../../src/pages/manifest.ts';
import { createPageNavigationEngine } from '../../src/pages/navigation-engine.ts';
import { clientRoutingRules } from '../../src/pages/plugin.ts';
import { parseCacheFor } from '../../src/pages/prefetch.ts';
import { ValidationError } from '../../src/pages/protocol.ts';
import { resolveRoutingRules } from '../../src/pages/routing-rules.ts';
import { decodePageData, serializePageData } from '../../src/pages/serialize.ts';
import type { PageDefinition } from '../../src/pages/types.ts';
import { defineHandler, definePageAction } from '../../src/runtime/handler/index.ts';
import type { CloudContext } from '../../src/runtime/handler/index.ts';
import {
  createPageGetHandler,
  createPageMutationHandler,
  createPageRouteMarker,
  createRoutingRuntime,
} from '../../src/runtime/routing/index.ts';
import type { RoutingContext } from '../../src/runtime/routing/index.ts';

type DeferredTestWindow = Window & {
  __resolveDeferred(group: string, data: unknown): void;
};

declare module 'void/routes' {
  interface PageActionMap {
    '/preview/[id]': {
      params: { id: string };
      actions: { save: { body: Record<string, unknown>; result: number } };
    };
  }
  interface PageQueryMap {
    '/typed-query-orders': {
      input: { status: 'all' | 'open' | 'shipped'; sort?: 'newest' | 'oldest'; page?: number };
      output: { status: 'all' | 'open' | 'shipped'; sort: 'newest' | 'oldest'; page: number };
    };
  }
  interface RoutePathMap {
    '/typed-router/:id': 'id';
    '/typed-query-orders': never;
  }
}

type TestRouterConfig = Partial<Omit<VoidRouterConfig, 'adapter'>> & {
  adapter?: Partial<VoidRouterConfig['adapter']>;
};

/** The build the stubbed document names in its `<meta>`, as a server-rendered page does. */
let stubbedPageBuild: string | null = null;

function stubPageBuild(build: string): void {
  stubbedPageBuild = build;
}

function stubPageBuildMeta(selector: string): { getAttribute(name: string): string | null } | null {
  const build = stubbedPageBuild;
  return selector === 'meta[name="void-pages-build"]' && build !== null
    ? { getAttribute: (name) => (name === 'content' ? build : null) }
    : null;
}

function stubClientGlobals(origin = 'http://localhost') {
  const documentStub = {
    createElement: vi.fn((tagName: string) => ({
      tagName,
      appendChild: vi.fn(),
      setAttribute: vi.fn(),
      style: {},
      innerHTML: '',
      content: { querySelectorAll: () => [] },
    })),
    getElementById: vi.fn((id: string) => {
      if (id === '__VOID_PAGE_DATA__') {
        return {
          textContent: JSON.stringify({
            component: 'home',
            props: {},
          }),
        };
      }
      if (id === 'app') {
        return {
          getAttribute: vi.fn((): string | null => null),
        };
      }
      return null;
    }),
    head: {
      appendChild: vi.fn(),
      querySelector: vi.fn(() => null),
      querySelectorAll: vi.fn(() => []),
    },
    body: { replaceChildren: vi.fn() },
    querySelector: vi.fn(stubPageBuildMeta),
    querySelectorAll: vi.fn((): Array<HTMLLinkElement> => []),
  };

  vi.stubGlobal('document', documentStub);
  vi.stubGlobal('window', {
    addEventListener: vi.fn(),
    location: {
      origin,
      pathname: '/',
      search: '',
      hash: '',
    },
    scrollX: 0,
    scrollY: 0,
    scrollTo: vi.fn(),
  });
  vi.stubGlobal('history', {
    pushState: vi.fn(),
    replaceState: vi.fn(),
    scrollRestoration: 'auto',
  });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0);
    return 0;
  });
  vi.stubGlobal('reportError', vi.fn());

  return documentStub;
}

/** Keeps the one document reload a tab may spend per URL across visits. */
function stubReloadGuard(): void {
  const stored = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  });
}

function pageJson(body: unknown): Response {
  return Response.json(body, { headers: { 'X-VoidPages': 'true' } });
}

const loadComponent = async () => ({ default: {} });

function controlledPromise<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createTestRouter({ adapter, ...config }: TestRouterConfig = {}) {
  return createVoidRouter({
    components: { home: loadComponent },
    layoutTree: {},
    routeMeta: {},
    matchRoute: () => 'home',
    viewTransitions: false,
    prefetchHoverDelay: 75,
    prefetchDefaultCacheFor: parseCacheFor('30s'),
    ...config,
    adapter: {
      applyUpdate: vi.fn(),
      createDeferred: () => ({}),
      isLoading: () => false,
      resolveDeferred: (_ref, value) => value,
      rejectDeferred: (_ref, error) => error,
      ...adapter,
    },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  stubbedPageBuild = null;
});

describe('automatic Pages prefetch', () => {
  async function setup(config?: TestRouterConfig) {
    const dom = stubClientGlobals();
    window.location.href = window.location.origin + '/';
    const requests: Array<string> = [];
    const responses = new Map<string, ReturnType<typeof controlledPromise<Response>>>();
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      requests.push(url);
      const response = controlledPromise<Response>();
      responses.set(url, response);
      const signal = init?.signal;
      const abort = () => response.reject(signal?.reason);
      signal?.addEventListener('abort', abort, { once: true });
      return response.promise.finally(() => signal?.removeEventListener('abort', abort));
    });
    const { router } = await createTestRouter(config);
    const facade = createRouterFacade(router, () => '/');
    return {
      dom,
      router,
      requests,
      prefetch: (url: string, priority: 'background' | 'intent' = 'background') =>
        prefetchLink(facade, url, undefined, priority),
      reply(url: string, response = pageJson({ component: 'home', props: {}, url })) {
        responses.get(url)!.resolve(response);
      },
    };
  }

  it('waits for pending layouts when a page import fails during automatic prefetch', async () => {
    const layout = controlledPromise<Awaited<ReturnType<typeof loadComponent>>>();
    const { requests, prefetch, reply } = await setup({
      components: {
        home: loadComponent,
        product: async () => {
          throw new Error('offline');
        },
        layout: () => layout.promise,
      },
      layoutTree: { product: ['layout'] },
      matchRoute: (path) => (path === '/product' ? 'product' : 'home'),
    });
    prefetch('/product');
    prefetch('/next');
    await setImmediate();
    reply('/product');
    await setImmediate();
    expect(requests).toEqual(['/product']);
    layout.resolve({ default: {} });
    await setImmediate();
    expect(requests).toEqual(['/product', '/next']);
    reply('/next');
  });

  it('reserves a slot for intent and resumes prefetching after the new page renders', async () => {
    const render = controlledPromise<void>();
    const applyUpdate = vi.fn(() => render.promise);
    const { router, requests, prefetch, reply } = await setup({ adapter: { applyUpdate } });
    const products = Array.from({ length: 24 }, (_, index) => '/products/' + index);
    const cancel = products.map((url) => prefetch(url));
    await setImmediate();
    expect(requests).toEqual([products[0]]);
    prefetch(products[0], 'intent');
    prefetch('/hovered', 'intent');
    const stopQueuedIntent = prefetch('/queued-intent', 'intent');
    const started = [products[0], '/hovered'];
    await setImmediate();
    expect(requests).toEqual(started);
    stopQueuedIntent?.();

    const visit = router.visit('/dashboard');
    await vi.waitFor(() => expect(requests).toEqual([...started, '/dashboard']));
    reply(products[0]);
    // A completed product must not refill its slot while Dashboard is loading.
    await setImmediate();
    expect(requests).toEqual([...started, '/dashboard']);

    reply('/dashboard');
    try {
      await vi.waitFor(() => expect(applyUpdate).toHaveBeenCalledOnce());
      expect(requests).toEqual([...started, '/dashboard']);
      // The outgoing page unmounts its queued link before the render completes.
      cancel[1]?.();
    } finally {
      render.resolve();
    }
    await visit;
    await vi.waitFor(() => expect(requests).toEqual([...started, '/dashboard', products[2]]));
    cancel.forEach((stop) => stop?.());
    reply('/hovered');
    reply(products[2]);
  });

  it('promotes intent and removes only the queued work with no remaining links', async () => {
    const { requests, prefetch, reply } = await setup();
    prefetch('/first', 'intent');
    prefetch('/second', 'intent');
    prefetch('/duplicate#one')?.();
    prefetch('/duplicate#two');
    const duplicate = prefetch('/duplicate#three');
    duplicate?.();
    prefetch('/offscreen')?.();
    const visible = prefetch('/promoted');
    const hover = prefetch('/promoted#details', 'intent');
    prefetch('/promoted#focus', 'intent');
    visible?.();
    hover?.();
    await vi.waitFor(() => expect(requests).toEqual(['/first', '/second']));

    reply('/first', new Response('Invalid JSON', { headers: { 'X-VoidPages': 'true' } }));
    await vi.waitFor(() => expect(requests).toEqual(['/first', '/second', '/promoted']));
    reply('/second');
    await vi.waitFor(() =>
      expect(requests).toEqual(['/first', '/second', '/promoted', '/duplicate']),
    );
    reply('/promoted');
    reply('/duplicate');
    prefetch('/first', 'intent');
    await vi.waitFor(() =>
      expect(requests).toEqual(['/first', '/second', '/promoted', '/duplicate', '/first']),
    );
    reply('/first');
  });

  it('keeps prefetch paused through an earlier render and rollback when a newer visit fails', async () => {
    const historyError = new DOMException('History blocked', 'SecurityError');
    const render = controlledPromise<void>();
    const rollback = controlledPromise<void>();
    const applyUpdate = vi.fn();
    const { router, requests, prefetch, reply } = await setup({ adapter: { applyUpdate } });
    vi.mocked(history.pushState).mockImplementationOnce(() => {
      throw historyError;
    });
    let removeLink: (() => void) | undefined;
    applyUpdate
      .mockImplementationOnce(() => {
        removeLink = prefetch('/discarded');
        prefetch('/persistent');
        return render.promise;
      })
      .mockImplementationOnce(async () => {
        // A restored page resolves relative links against the unchanged address bar.
        prefetch('?restored');
        await rollback.promise;
        removeLink?.();
      });

    const earlier = router.visit('/dashboard').catch((error: unknown) => error);
    reply('/dashboard');
    try {
      await vi.waitFor(() => expect(applyUpdate).toHaveBeenCalledOnce());
      const newer = router.visit('/broken');
      reply('/broken', new Response('Invalid JSON', { headers: { 'X-VoidPages': 'true' } }));
      await expect(newer).rejects.toBeInstanceOf(SyntaxError);
      await setImmediate();
      expect(requests).toEqual(['/dashboard', '/broken']);

      render.resolve();
      await vi.waitFor(() => expect(applyUpdate).toHaveBeenCalledTimes(2));
      expect(requests).toEqual(['/dashboard', '/broken']);
    } finally {
      render.resolve();
      rollback.resolve();
      await expect(earlier).resolves.toBe(historyError);
      if (requests.includes('/discarded')) {
        reply('/discarded');
      }
      await vi.waitFor(() => expect(requests).toContain('/persistent'));
      reply('/persistent');
    }
    await setImmediate();
    expect(requests).toEqual(['/dashboard', '/broken', '/persistent', '/?restored']);
    reply('/?restored');
  });

  it('aborts stalled automatic page data and lets queued links and retries run', async () => {
    vi.useFakeTimers();
    try {
      const { requests, prefetch, reply } = await setup();
      prefetch('/stalled');
      prefetch('/next');
      await vi.advanceTimersByTimeAsync(4999);
      expect(requests).toEqual(['/stalled']);

      await vi.advanceTimersByTimeAsync(1);
      expect(requests).toEqual(['/stalled', '/next']);
      reply('/next');
      prefetch('/stalled', 'intent');
      await vi.advanceTimersByTimeAsync(0);
      expect(requests).toEqual(['/stalled', '/next', '/stalled']);
      reply('/stalled');
    } finally {
      vi.useRealTimers();
    }
  });

  it('checks data saver again before a queued link starts', async () => {
    const connection = { saveData: false };
    vi.stubGlobal('navigator', { connection });
    const { router, requests, prefetch, reply } = await setup();
    prefetch('/first');
    const started = vi.fn();
    prefetchLink(router, '/queued', undefined, 'background', started);
    await setImmediate();
    expect(requests).toEqual(['/first']);

    connection.saveData = true;
    reply('/first');
    await setImmediate();
    expect(requests).toEqual(['/first']);
    expect(started).toHaveBeenCalledExactlyOnceWith(false);

    const explicit = router.prefetch('/queued');
    await setImmediate();
    expect(requests).toEqual(['/first', '/queued']);
    reply('/queued');
    await expect(explicit).resolves.toMatchObject({ url: '/queued' });
  });

  it.each([false, true])(
    'holds the slot until the page hook settles (clientProps=%s)',
    async (clientProps) => {
      const held = controlledPromise<void>();
      const hook = vi.fn(() => held.promise);
      const { router, prefetch, requests, reply } = await setup({
        components: {
          home: async () => ({ default: {}, prefetch: hook, clientProps: () => ({}) }),
        },
        routeMeta: { home: { clientProps } },
      });
      prefetch('/products?id=1');
      prefetch('/products?id=2');
      await setImmediate();
      if (!clientProps) {
        reply('/products?id=1');
        await setImmediate();
      }
      expect(hook).toHaveBeenCalledOnce();
      held.reject(new Error('offline'));
      await setImmediate();
      expect(hook).toHaveBeenCalledTimes(2);
      if (clientProps) {
        expect(requests).toEqual([]);
      } else {
        reply('/products?id=2');
      }
      router.flushAll();
    },
  );

  it('retries a failed page import on hover without restarting its pending loader', async () => {
    const hook = vi.fn();
    const product = vi
      .fn(async () => ({ default: {}, prefetch: hook }))
      .mockRejectedValueOnce(new Error('offline'));
    const { router, requests, prefetch, reply } = await setup({
      components: { home: loadComponent, product },
      matchRoute: (path) => (path === '/' ? 'home' : 'product'),
    });
    prefetch('/product');
    await setImmediate();
    prefetch('/product', 'intent');
    await setImmediate();
    reply('/product');
    expect(hook).toHaveBeenCalledOnce();
    expect(requests).toEqual(['/product']);
    router.flushAll();
  });

  it('retries a flushed clientProps page while its original import is pending', async () => {
    const page = { default: {}, prefetch: vi.fn(), clientProps: () => ({}) };
    const held = controlledPromise<typeof page>();
    const product = vi.fn(async () => page).mockReturnValueOnce(held.promise);
    const { router, requests, prefetch } = await setup({
      components: { home: loadComponent, product },
      matchRoute: (path) => (path === '/' ? 'home' : 'product'),
      routeMeta: { product: { clientProps: true } },
    });
    prefetch('/product');
    router.flush('/product');
    prefetch('/product', 'intent');
    await setImmediate();
    held.resolve(page);
    expect(page.prefetch).toHaveBeenCalledOnce();
    await setImmediate();
    expect(page.prefetch).toHaveBeenCalledOnce();
    expect(requests).toEqual([]);
    router.flushAll();
  });

  it.each(['rejection', 'flush'] as const)(
    'retries a client hook on hover after %s while its loader is pending',
    async (reason) => {
      const hook = vi.fn(async () => {});
      const { router, prefetch, requests } = await setup({
        components: { home: async () => ({ default: {}, prefetch: hook }) },
      });
      const url = '/products?id=5';
      const loader = controlledPromise<void>();
      vi.stubGlobal('fetch', async (path: string) => {
        requests.push(path);
        await loader.promise;
        return pageJson({ component: 'home', props: {}, url: path });
      });
      if (reason === 'rejection') {
        hook.mockRejectedValueOnce(new Error('offline'));
      }
      try {
        prefetch(url);
        await setImmediate();
        if (reason === 'flush') {
          router.flush(url);
        }
        prefetch(url, 'intent');
        await setImmediate();
        expect(hook).toHaveBeenCalledTimes(2);
        expect(requests).toEqual(reason === 'flush' ? [url, url] : [url]);
        prefetch('/other', 'intent');
        await setImmediate();
        // A shared loader occupies one slot. Two independent loaders occupy both.
        expect(requests).toEqual(reason === 'flush' ? [url, url] : [url, '/other']);
      } finally {
        loader.resolve();
        await setImmediate();
        router.flushAll();
      }
    },
  );

  it('retries failed page data without occupying two slots for the pending hook', async () => {
    const held = controlledPromise<void>();
    const hook = vi.fn(() => held.promise);
    const { router, prefetch, reply, requests } = await setup({
      components: { home: async () => ({ default: {}, prefetch: hook }) },
    });
    const url = '/products?id=5';
    try {
      prefetch(url);
      await setImmediate();
      reply(url, new Response(null, { status: 503 }));
      await setImmediate();
      prefetch(url, 'intent');
      await setImmediate();
      expect(requests).toEqual([url, url]);
      expect(hook).toHaveBeenCalledOnce();
      reply(url);
      prefetch('/other', 'intent');
      await setImmediate();
      expect(requests).toEqual([url, url, '/other']);
      reply('/other');
    } finally {
      held.resolve();
      router.flushAll();
    }
  });

  it('reuses a completed client hook when the loader times out', async () => {
    vi.useFakeTimers();
    try {
      const hook = vi.fn(async () => {});
      const { router, prefetch, requests, reply } = await setup({
        components: { home: async () => ({ default: {}, prefetch: hook }) },
      });
      const url = '/products?id=5';
      prefetch(url);
      await vi.advanceTimersByTimeAsync(0);
      expect(router.isPrefetched(url)).toBe(true);

      await vi.advanceTimersByTimeAsync(5000);
      const visit = router.visit(url);
      await vi.advanceTimersByTimeAsync(0);
      expect(requests).toEqual([url, url]);
      reply(url);
      await visit;
      expect(hook).toHaveBeenCalledOnce();
      router.flushAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it('times out only the hook that a visit has not adopted', async () => {
    vi.useFakeTimers();
    const held = controlledPromise<void>();
    try {
      const signals = new Map<string, AbortSignal>();
      const hook = ({ url, signal }: { url: URL; signal: AbortSignal }) => {
        signals.set(url.pathname + url.search, signal);
        return held.promise;
      };
      const { router, prefetch } = await setup({
        components: {
          home: async () => ({ default: {}, prefetch: hook, clientProps: () => ({}) }),
        },
        routeMeta: { home: { clientProps: true } },
      });
      prefetch('/products?id=idle');
      prefetch('/products?id=clicked', 'intent');
      prefetch('/products?id=queued');
      await vi.advanceTimersByTimeAsync(0);
      const clicked = signals.get('/products?id=clicked');
      await router.visit('/products?id=clicked');
      await vi.advanceTimersByTimeAsync(5000);
      expect(signals.get('/products?id=idle')?.aborted).toBe(true);
      expect(clicked?.aborted).toBe(false);
      expect(signals.has('/products?id=queued')).toBe(true);
      router.flushAll();
    } finally {
      held.resolve();
      vi.useRealTimers();
    }
  });

  it('keeps the rendered origin across SSR, refresh, shallow visits and Back', async () => {
    stubClientGlobals();
    const pathname = '//catalog/items';
    const href = window.location.origin + pathname;
    window.location.pathname = pathname;
    window.location.href = href;
    const fetchPage = vi.fn(async (url: string) =>
      pageJson({ component: 'home', props: {}, url: url === href ? pathname : url }),
    );
    vi.stubGlobal('fetch', fetchPage);
    const { router, start, commitInitialRender } = await createTestRouter();
    start();
    commitInitialRender();
    expect(createSsrRouter(pathname, {}, href).url.href).toBe(href);
    await expect(router.refresh()).resolves.toMatchObject({ url: pathname });
    await router.visit('?page=2', { shallow: true });
    expect(history.pushState).toHaveBeenLastCalledWith(expect.anything(), '', href + '?page=2');
    await router.visit('/later');
    const back = vi
      .mocked(window.addEventListener)
      .mock.calls.find(([name]) => String(name) === 'popstate')?.[1] as unknown as (event: {
      state: null;
    }) => void;
    back({ state: null });
    await setImmediate();
    expect(fetchPage.mock.calls.map(([url]) => url)).toEqual([href, '/later', href]);
  });

  it('retries in-app after a prefetch redirect ends in a temporary HTML error', async () => {
    stubClientGlobals();
    const fetchPage = vi
      .fn(async () => pageJson({ component: 'home', props: {}, url: '/products' }))
      .mockResolvedValueOnce(
        new Response(null, {
          headers: { 'X-VoidPages-Redirect': '302', Location: '/unavailable' },
        }),
      )
      .mockResolvedValueOnce(
        new Response('offline', { status: 503, headers: { 'Content-Type': 'text/html' } }),
      );
    vi.stubGlobal('fetch', fetchPage);
    const { router } = await createTestRouter();
    await router.prefetch('/products');
    await expect(router.visit('/products')).resolves.toMatchObject({ url: '/products' });
    expect(fetchPage).toHaveBeenCalledTimes(3);
  });

  it('prefetches and visits relative links on a double-slash pathname', async () => {
    const pathname = '//catalog/items';
    const { router, requests, reply } = await setup({
      matchRoute: (path) => (path === pathname || path === '/' ? 'home' : null),
    });
    const origin = window.location.origin;
    window.location.pathname = pathname;
    window.location.href = origin + pathname;
    const facade = createRouterFacade(router, () => pathname);
    const prefetchedUrl = `${origin}${pathname}?page=2`;
    const freshUrl = `${origin}${pathname}?page=3`;

    prefetchLink(facade, '?page=2', undefined, 'intent');
    await setImmediate();
    expect(requests).toEqual([prefetchedUrl]);
    reply(prefetchedUrl, pageJson({ component: 'home', props: {}, url: pathname + '?page=2' }));
    await router.prefetch(prefetchedUrl);
    await expect(router.visit('?page=2')).resolves.toMatchObject({ url: pathname + '?page=2' });
    expect(requests).toEqual([prefetchedUrl]);
    expect(history.pushState).toHaveBeenLastCalledWith(expect.anything(), '', prefetchedUrl);

    const visit = router.visit('?page=3');
    await vi.waitFor(() => expect(requests).toEqual([prefetchedUrl, freshUrl]));
    reply(freshUrl, pageJson({ component: 'home', props: {}, url: pathname + '?page=3' }));
    await expect(visit).resolves.toMatchObject({ url: pathname + '?page=3' });
    expect(history.pushState).toHaveBeenLastCalledWith(expect.anything(), '', freshUrl);
    router.flushAll();
  });

  it('asks before leaving for a double-slash pathname, but not for its prefetch', async () => {
    const pathname = '//catalog/items';
    const { router, requests, prefetch, reply } = await setup({
      matchRoute: (path) => (path === '/' || path === '/next' ? 'home' : null),
    });
    Object.assign(window, { removeEventListener: vi.fn() });
    const url = window.location.origin + pathname;
    const guard = createLeaveGuard(() => true);
    guard.mount();
    try {
      await router.prefetch(url);
      expect(guard.isAsking()).toBe(false);

      const refused = router.visit(url);
      await vi.waitFor(() => expect(guard.isAsking()).toBe(true));
      guard.stay();
      await expect(refused).resolves.toBeUndefined();
      expect(requests).toEqual([]);
      expect(history.pushState).not.toHaveBeenCalled();

      // A refused visit leaves the prefetch scheduler running.
      prefetch('/next');
      await vi.waitFor(() => expect(requests).toEqual(['/next']));
      reply('/next');

      const accepted = router.visit(url);
      await vi.waitFor(() => expect(guard.isAsking()).toBe(true));
      guard.leave();
      await vi.waitFor(() => expect(requests).toEqual(['/next', url]));
      reply(url, pageJson({ component: 'home', props: {}, url: pathname }));
      await expect(accepted).resolves.toMatchObject({ url: pathname });
      expect(history.pushState).toHaveBeenLastCalledWith(expect.anything(), '', url);
    } finally {
      guard.unmount();
      router.flushAll();
    }
  });

  it('cancels a failed prefetch body before starting queued work and retries on visit', async () => {
    const { router, requests, prefetch, reply } = await setup();
    const cancelled = controlledPromise<void>();
    const cancel = vi.fn(() => cancelled.promise);
    prefetch('/first');
    prefetch('/queued');
    await setImmediate();
    expect(requests).toEqual(['/first']);
    reply(
      '/first',
      new Response(new ReadableStream({ cancel }), {
        status: 503,
        headers: { 'Content-Type': 'text/html' },
      }),
    );
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
    expect(requests).toEqual(['/first']);
    cancelled.resolve();
    await vi.waitFor(() => expect(requests).toEqual(['/first', '/queued']));

    const visit = router.visit('/first');
    await vi.waitFor(() => expect(requests).toEqual(['/first', '/queued', '/first']));
    reply('/first');
    await expect(visit).resolves.toMatchObject({ url: '/first' });
    reply('/queued');
    router.flushAll();
  });

  it('retries page data on navigation after a prefetch transport failure', async () => {
    stubClientGlobals();
    const fetchPage = vi
      .fn(async () => pageJson({ component: 'home', props: {}, url: '/products' }))
      .mockRejectedValueOnce(new TypeError('Connection lost'));
    vi.stubGlobal('fetch', fetchPage);
    const { router } = await createTestRouter();

    await router.prefetch('/products');
    await expect(router.visit('/products')).resolves.toMatchObject({ url: '/products' });
    expect(fetchPage).toHaveBeenCalledTimes(2);
    router.flushAll();
  });

  it('lets an explicit prefetch finish after its shared automatic slot expires', async () => {
    vi.useFakeTimers();
    try {
      const { router, requests, prefetch, reply } = await setup();
      prefetch('/slow');
      prefetch('/next');
      const explicit = router.prefetch('/slow');
      const result = expect(explicit).resolves.toMatchObject({ url: '/slow' });
      // Keep a rejection observed while the fake clock reaches the deadline.
      void result.catch(() => {});

      await vi.advanceTimersByTimeAsync(5000);
      expect(requests).toEqual(['/slow', '/next']);
      reply('/next');
      reply('/slow');
      await result;
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps prefetch paused when a same-page hash visit settles during a page render', async () => {
    const render = controlledPromise<void>();
    const applyUpdate = vi.fn(() => render.promise);
    const { router, requests, prefetch, reply } = await setup({ adapter: { applyUpdate } });

    const visit = router.visit('/dashboard');
    await vi.waitFor(() => expect(requests).toEqual(['/dashboard']));
    reply('/dashboard');
    try {
      await vi.waitFor(() => expect(applyUpdate).toHaveBeenCalledOnce());
      prefetch('/queued');
      await router.visit('#details');
      await setImmediate();
      expect(requests).toEqual(['/dashboard']);
      render.resolve();
      await expect(visit).resolves.toMatchObject({ url: '/dashboard' });
      await vi.waitFor(() => expect(requests).toEqual(['/dashboard', '/queued']));
    } finally {
      render.resolve();
      await visit;
      if (requests.includes('/queued')) {
        reply('/queued');
      }
    }
  });

  it.each([
    ['/reports', '?page=2', '/reports?page=2'],
    ['/reports/', 'details', '/reports/details'],
    ['/reports/index.html', '?page=2', '/reports/index.html?page=2'],
  ] as const)('resolves relative Links before history commits %s', async (path, href, target) => {
    let routeUrl = '/';
    const { router, requests, reply } = await setup({
      adapter: {
        applyUpdate(_page, _component, _layouts, { url }) {
          routeUrl = url;
          prefetchLink(facade, href, undefined, 'background');
        },
      },
    });
    const facade = createRouterFacade(router, () => routeUrl);

    const visit = router.visit(path);
    await vi.waitFor(() => expect(requests).toEqual([path]));
    reply(path, pageJson({ component: 'home', props: {}, url: '/reports' }));
    await visit;
    await setImmediate();
    expect(requests).toEqual([path, target]);
    reply(target);
    router.flushAll();
  });

  it('keeps completed page data when a stalled import releases its automatic slot', async () => {
    vi.useFakeTimers();
    const module = controlledPromise<{ default: object }>();
    try {
      const { router, requests, prefetch, reply } = await setup({
        components: { home: loadComponent, slow: () => module.promise },
        matchRoute: (url) => (url === '/slow' ? 'slow' : 'home'),
      });
      prefetch('/slow');
      prefetch('/next');
      await vi.advanceTimersByTimeAsync(0);
      expect(requests).toEqual(['/slow']);
      reply('/slow', pageJson({ component: 'slow', props: {}, url: '/slow' }));

      await vi.advanceTimersByTimeAsync(5000);
      expect(requests).toEqual(['/slow', '/next']);
      reply('/next');

      const explicit = router.prefetch('/slow');
      await vi.advanceTimersByTimeAsync(0);
      expect(requests).toEqual(['/slow', '/next']);
      await expect(explicit).resolves.toMatchObject({ component: 'slow', url: '/slow' });
    } finally {
      module.resolve({ default: {} });
      vi.useRealTimers();
    }
  });

  it('releases an island prefetch slot if the document hint never completes', async () => {
    vi.useFakeTimers();
    try {
      const { dom, requests, prefetch, reply } = await setup({
        routeMeta: { island: { island: true } },
        matchRoute: (url) => (url === '/island' ? 'island' : 'home'),
      });
      const hint = {
        ...dom.createElement('link'),
        appendChild: vi.fn(),
        style: {},
        relList: { supports: () => true },
        remove: vi.fn(),
      };
      dom.createElement.mockReturnValue(hint);
      prefetch('/island', 'intent');
      prefetch('/first', 'intent');
      prefetch('/next', 'intent');
      await vi.advanceTimersByTimeAsync(4999);
      expect(dom.head.appendChild).toHaveBeenCalledWith(hint);
      expect(requests).toEqual(['/first']);

      await vi.advanceTimersByTimeAsync(1);
      expect(hint.remove).toHaveBeenCalledOnce();
      expect(requests).toEqual(['/first', '/next']);
      reply('/first');
      reply('/next');
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Pages build recovery', () => {
  function staleJson(body: unknown): Response {
    return Response.json(body, {
      headers: { 'X-VoidPages': 'true', 'X-VoidPages-Build': 'build-1' },
    });
  }

  const stalePage = {
    component: 'home',
    props: { title: 'post' },
    url: '/next?tab=1',
    errors: null,
  };

  it('reloads the destination when another build answered the navigation', async () => {
    stubClientGlobals();
    stubPageBuild('build-2');
    const fetch = vi.fn(async () => staleJson(stalePage));
    vi.stubGlobal('fetch', fetch);
    const applyUpdate = vi.fn();
    const { router } = await createTestRouter({ adapter: { applyUpdate } });

    await router.visit('/next?tab=1#details');

    // This tab names its own build, so the server can answer for it.
    expect(fetch).toHaveBeenCalledWith(
      '/next?tab=1',
      expect.objectContaining({
        headers: expect.objectContaining({ 'X-VoidPages-Build': 'build-2' }),
      }),
    );
    // A document load keeps the query and the fragment, and never renders stale props.
    expect(window.location.href).toBe('/next?tab=1#details');
    expect(applyUpdate).not.toHaveBeenCalled();
  });

  it('drops a prefetch from another build and reloads on the visit instead', async () => {
    stubClientGlobals();
    stubPageBuild('build-2');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => staleJson(stalePage)),
    );
    const { router } = await createTestRouter();

    await router.prefetch('/next');
    expect(window.location.href).toBeUndefined();

    await router.visit('/next');
    expect(window.location.href).toBe('/next');
  });

  it('treats a response from a server with no build id as unchanged', async () => {
    stubClientGlobals();
    stubPageBuild('build-2');
    // An older Void names no build. It is not evidence of a new one.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(stalePage, { headers: { 'X-VoidPages': 'true' } })),
    );
    const applyUpdate = vi.fn();
    const { router } = await createTestRouter({ adapter: { applyUpdate } });

    await router.visit('/next');

    expect(window.location.href).toBeUndefined();
    expect(applyUpdate).toHaveBeenCalled();
  });

  // The shape the server actually sends: a reload response, not page props.
  const staleReloadResponse = () =>
    new Response(null, {
      headers: { 'X-VoidPages-Build': 'build-1', 'Cache-Control': 'no-store' },
    });

  it.each([
    ['page props from another build', () => staleJson(stalePage)],
    ['a reload response for another build', staleReloadResponse],
  ])('reloads a destination once, then stops on %s', async (_, response) => {
    stubClientGlobals();
    stubPageBuild('build-2');
    stubReloadGuard();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response()),
    );
    const applyUpdate = vi.fn();
    const { router } = await createTestRouter({ adapter: { applyUpdate } });

    await router.visit('/next');
    expect(window.location.href).toBe('/next');

    // The document came back from the old build anyway. Reloading again would
    // loop, so the tab stops on the recovery page instead.
    const documentUrl = 'http://localhost/';
    (window.location as unknown as { href?: string }).href = documentUrl;
    await router.visit('/next');
    expect(window.location.href).toBe(documentUrl);
    expect(applyUpdate).not.toHaveBeenCalled();
    expect(document.body.replaceChildren).toHaveBeenCalled();
  });

  it.each([
    ['the first reload', false],
    ['the recovery page', true],
  ])('skips %s when a newer visit took over', async (_, reloadSpent) => {
    stubClientGlobals();
    stubPageBuild('build-2');
    stubReloadGuard();
    if (reloadSpent) {
      sessionStorage.setItem(
        '__void_pages_reload',
        JSON.stringify({ url: '/old', at: Date.now() }),
      );
    }
    // The old visit's response arrives after the newer visit aborted it, as a
    // fetch that already resolved does.
    const stale = controlledPromise<Response>();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url === '/old'
          ? stale.promise
          : Response.json(
              { ...stalePage, url: '/new' },
              { headers: { 'X-VoidPages': 'true', 'X-VoidPages-Build': 'build-2' } },
            ),
      ),
    );
    const applyUpdate = vi.fn();
    const { router } = await createTestRouter({ adapter: { applyUpdate } });

    const oldVisit = router.visit('/old');
    await Promise.resolve();
    const newVisit = router.visit('/new');
    stale.resolve(staleReloadResponse());

    // A superseded GET visit settles quietly.
    await expect(oldVisit).resolves.toBeUndefined();
    await newVisit;
    expect(window.location.href).toBeUndefined();
    expect(document.body.replaceChildren).not.toHaveBeenCalled();
    expect(applyUpdate).toHaveBeenCalled();
  });

  it('reloads when a refresh of a URL with a fragment is answered by another build', async () => {
    stubClientGlobals();
    stubPageBuild('build-2');
    stubReloadGuard();
    const reload = vi.fn();
    Object.assign(window.location, { pathname: '/docs', hash: '#install', reload });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => staleReloadResponse()),
    );
    const { router } = await createTestRouter();

    await router.refresh();

    // Assigning the same URL with a fragment only scrolls, so the tab would keep
    // its stale page without loading anything.
    expect(reload).toHaveBeenCalledOnce();
    expect(window.location.href).toBeUndefined();
  });

  it('reloads a refresh with a fragment inside a Capacitor app', async () => {
    stubClientGlobals('capacitor://localhost');
    stubPageBuild('build-2');
    stubReloadGuard();
    const reload = vi.fn();
    Object.assign(window.location, { pathname: '/docs', hash: '#install', reload });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => staleReloadResponse()),
    );
    const { router } = await createTestRouter();

    await router.refresh();

    // A custom scheme has an opaque URL origin, so the current page must still match.
    expect(reload).toHaveBeenCalledOnce();
    expect(window.location.href).toBeUndefined();
  });

  it('shows the recovery page inside a Capacitor app when the retry is stale too', async () => {
    stubClientGlobals('capacitor://localhost');
    stubPageBuild('build-2');
    stubReloadGuard();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => staleReloadResponse()),
    );
    const { router } = await createTestRouter();

    await router.visit('/next');
    (window.location as unknown as { href?: string }).href = 'capacitor://localhost/';
    await router.visit('/next');

    expect(document.body.replaceChildren).toHaveBeenCalled();
  });

  it('reloads a back/forward visit to an entry with a fragment answered by another build', async () => {
    stubClientGlobals();
    stubPageBuild('build-2');
    stubReloadGuard();
    const reload = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => staleReloadResponse()),
    );
    const { router } = await createTestRouter();
    // The browser has already moved the address to the entry it went back to.
    Object.assign(window.location, { pathname: '/b', hash: '#h', reload });

    await router.visit('/b#h', { preserveState: true, _popstate: true });

    expect(reload).toHaveBeenCalledOnce();
    expect(history.replaceState).not.toHaveBeenCalled();
  });

  it('reloads a back/forward visit whose prefetch was answered by another build', async () => {
    stubClientGlobals();
    stubPageBuild('build-2');
    const reload = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => staleJson(stalePage)),
    );
    const { router } = await createTestRouter();
    await router.prefetch('/b');
    Object.assign(window.location, { pathname: '/b', hash: '#h', reload });

    await router.visit('/b#h', { preserveState: true, _popstate: true });

    expect(reload).toHaveBeenCalledOnce();
  });

  it('spends one reload on a stale prefetch, then stops when the retry is stale too', async () => {
    stubClientGlobals();
    stubPageBuild('build-2');
    stubReloadGuard();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => staleJson(stalePage)),
    );
    const applyUpdate = vi.fn();
    const { router } = await createTestRouter({ adapter: { applyUpdate } });

    await router.prefetch('/next');
    await router.visit('/next');
    expect(window.location.href).toBe('/next');

    // The reload came back from the old build: a new document of the same build,
    // where the user hovers and clicks again.
    const documentUrl = 'http://localhost/';
    (window.location as unknown as { href?: string }).href = documentUrl;
    const { router: reloaded } = await createTestRouter({ adapter: { applyUpdate } });
    await reloaded.prefetch('/next');
    await reloaded.visit('/next');

    expect(window.location.href).toBe(documentUrl);
    expect(applyUpdate).not.toHaveBeenCalled();
    expect(document.body.replaceChildren).toHaveBeenCalled();
  });

  /** The transport's redirect handshake, then the destination's answer. */
  function redirectThen(status: 303 | 307, answer: Response) {
    return vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          headers: { 'X-VoidPages-Redirect': String(status), Location: '/items/1' },
        }),
      )
      .mockResolvedValueOnce(answer);
  }

  it('reloads the page a mutation redirected to when another build rendered it', async () => {
    stubClientGlobals();
    stubPageBuild('build-2');
    stubReloadGuard();
    const fetch = redirectThen(303, staleJson({ ...stalePage, url: '/items/1' }));
    vi.stubGlobal('fetch', fetch);
    const applyUpdate = vi.fn();
    const { router } = await createTestRouter({ adapter: { applyUpdate } });

    await router.visit('/items', { method: 'POST' });

    // The action ran once; only the page it redirected to is loaded again.
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1]?.[1]).toMatchObject({ method: 'GET' });
    expect(window.location.href).toBe('/items/1');
    expect(applyUpdate).not.toHaveBeenCalled();
  });

  it('keeps a mutation response that a 307 redirect answered, from any build', async () => {
    stubClientGlobals();
    stubPageBuild('build-2');
    stubReloadGuard();
    vi.stubGlobal('fetch', redirectThen(307, staleJson({ ...stalePage, url: '/items/1' })));
    const applyUpdate = vi.fn();
    const { router } = await createTestRouter({ adapter: { applyUpdate } });

    await router.visit('/items', { method: 'POST' });

    // The POST ran at the new URL, so reloading would lose its result.
    expect(window.location.href).toBeUndefined();
    expect(applyUpdate).toHaveBeenCalled();
  });

  it('applies a mutation answered by another build and never reloads', async () => {
    stubClientGlobals();
    stubPageBuild('build-2');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => staleJson(stalePage)),
    );
    const applyUpdate = vi.fn();
    const { router } = await createTestRouter({ adapter: { applyUpdate } });

    await router.visit('/next', { method: 'POST' });

    // The action already ran: a page load would replay nothing and lose its result.
    expect(window.location.href).toBeUndefined();
    expect(applyUpdate).toHaveBeenCalled();
  });
});

describe('Pages serialization compatibility', () => {
  function server(validation = false) {
    const app = new Hono();
    const loader = vi.fn(() => ({ date: new Date('2026-11-08'), count: 42n }));
    const action = vi.fn((c: CloudContext) => {
      if (validation) {
        throw new ValidationError({ name: 'Required' });
      }
      c.header('Set-Cookie', 'saved=yes; Path=/');
    });
    const options = {
      componentId: 'home',
      load: async () => ({ loader, action }),
      render: async () => '<html></html>',
      assets: async () => ({ css: '', body: '', preloads: '' }),
      headConfig: undefined,
      renderOptions: {},
    };
    app.get('/next', createPageGetHandler(options));
    app.post('/next', createPageMutationHandler(options));
    return { app, loader, action };
  }

  it.each(['navigation', 'prefetch', 'action'] as const)(
    'advertises the new serialization during %s and retains rich data',
    async (operation) => {
      stubClientGlobals();
      const { app } = server();
      const requests: Array<Request> = [];
      vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
        const request = new Request(new URL(url, 'http://localhost'), init);
        requests.push(request);
        return app.fetch(request);
      });
      const { router } = await createTestRouter();
      if (operation === 'prefetch') {
        await router.prefetch('/next');
      }
      const result = await router.visit('/next', operation === 'action' ? { method: 'POST' } : {});
      expect(result).toMatchObject({ props: { date: new Date('2026-11-08'), count: 42n } });
      expect(requests).toHaveLength(1);
      expect(requests[0].headers.get('X-VoidPages-Version')).toBe(PAGES_PROTOCOL_VERSION);
      expect(window.location.href).toBeUndefined();
    },
  );

  it.each(['navigation', 'prefetch', 'action'] as const)(
    'hard-reloads a legacy %s without parsing the new payload or replaying an action',
    async (operation) => {
      stubClientGlobals();
      const { app, loader, action } = server();
      const applyUpdate = vi.fn();
      const responses: Array<Response> = [];
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        const request = new Request(new URL(url, 'http://localhost'), init);
        // Reproduce a deployed client that only sends X-VoidPages: true.
        request.headers.delete('X-VoidPages-Version');
        const response = await app.fetch(request);
        responses.push(response.clone());
        return response;
      });
      const { router } = await createTestRouter({ adapter: { applyUpdate } });
      if (operation === 'prefetch') {
        await router.prefetch('/next');
      }
      expect(
        await router.visit('/next', operation === 'action' ? { method: 'POST' } : {}),
      ).toBeUndefined();
      expect(window.location.href).toBe('/next');
      expect(applyUpdate).not.toHaveBeenCalled();
      expect(loader).not.toHaveBeenCalled();
      expect(action).toHaveBeenCalledTimes(operation === 'action' ? 1 : 0);
      expect(responses).toHaveLength(1);
      expect(responses[0].status).toBe(200);
      expect(responses[0].headers.has('X-VoidPages')).toBe(false);
      expect(responses[0].headers.get('Content-Type')).toContain('text/plain');
      expect(responses[0].headers.get('Cache-Control')).toBe('no-store');
      expect(responses[0].headers.get('Vary')).toContain('X-VoidPages-Version');
      expect(await responses[0].text()).toBe('');
      if (operation === 'action') {
        expect(responses[0].headers.get('Set-Cookie')).toContain('saved=yes');
      }
    },
  );

  it('keeps legacy validation errors available to the form without a reload', async () => {
    stubClientGlobals();
    const { app, loader, action } = server(true);
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      const request = new Request(new URL(url, 'http://localhost'), init);
      request.headers.delete('X-VoidPages-Version');
      return app.fetch(request);
    });
    const { router } = await createTestRouter();
    const result = await submitAction(router, '/next', { method: 'POST' });
    expect(result).toMatchObject({
      ok: false,
      error: { status: 422, body: { errors: { name: 'Required' } } },
    });
    expect(window.location.href).toBeUndefined();
    expect(loader).not.toHaveBeenCalled();
    expect(action).toHaveBeenCalledOnce();
  });
});

type ApplyUpdate = VoidRouterConfig['adapter']['applyUpdate'];

describe('createVoidRouter', () => {
  it.each(['navigation', 'prefetch', 'static', 'action'] as const)(
    'preserves rich data through %s and cached visits',
    async (operation) => {
      const doc = stubClientGlobals();
      const values = {
        date: new Date('2026-11-08'),
        map: new Map([['x', 1]]),
        count: 42n,
        url: new URL('https://void.cloud/'),
      };
      const page = {
        component: 'home',
        props: values,
        shared: values,
        params: {},
        url: '/rich',
        errors: null,
      };
      const originalGet = doc.getElementById.getMockImplementation()!;
      doc.getElementById.mockImplementation((id) =>
        id === '__VOID_PAGE_DATA__' ? { textContent: serializePageData(page) } : originalGet(id),
      );
      const fetchMock = vi.fn(
        async (_input: string) =>
          new Response(serializePageData(page), {
            headers: { 'X-VoidPages': 'true', 'Content-Type': 'application/json' },
          }),
      );
      vi.stubGlobal('fetch', fetchMock);
      const applyUpdate = vi.fn();
      const { router, initialPageData } = await createTestRouter({
        adapter: { applyUpdate },
        staticPageData: operation === 'static',
        staticPageDataFastPath: operation === 'static',
        routeMeta: { home: { prerender: true } },
        matchRoute: () => 'home',
        cacheVisitedPageData: true,
      });
      try {
        expect(initialPageData).toMatchObject({ props: values, shared: values });
        if (operation === 'prefetch') {
          await expect(router.prefetch('/rich')).resolves.toMatchObject({
            props: values,
            shared: values,
          });
        }
        await router.visit('/rich', operation === 'action' ? { method: 'POST' } : {});
        if (operation === 'static') {
          expect(fetchMock.mock.calls[0][0]).toBe('/_void/pages/rich.json');
        }
        expect(applyUpdate.mock.calls.at(-1)![0]).toMatchObject({ props: values, shared: values });
        if (operation !== 'action') {
          await router.visit('/rich');
          expect(applyUpdate.mock.calls.at(-1)![0]).toMatchObject({
            props: values,
            shared: values,
          });
        }
      } finally {
        router.flushAll();
      }
    },
  );

  it('hydrates island props and frontmatter with rich values', async () => {
    const props = { date: new Date('2026-11-08'), count: 42n };
    const frontmatter = { published: props.date };
    const attributes: Record<string, string> = {
      'data-island': 'counter',
      'data-props': serializePageData(props),
      'data-hydrate': 'load',
    };
    const element = { getAttribute: (name: string) => attributes[name] ?? null };
    vi.stubGlobal('document', {
      getElementById: () => ({ textContent: serializePageData(frontmatter) }),
      querySelectorAll: () => [element],
    });
    const hydrate = vi.fn();
    const component = {};
    initIslands({ counter: async () => component }, hydrate);
    await vi.waitFor(() =>
      expect(hydrate).toHaveBeenCalledWith(element, component, props, frontmatter),
    );
  });
  describe.each(
    ['navigation', 'prefetch'].flatMap((operation) =>
      ['', '/'].map((suffix) => ({ operation, suffix })),
    ),
  )('static page data during $operation (suffix: $suffix)', ({ operation, suffix }) => {
    it.each([true, false, undefined])('respects prerender = %s', async (prerender) => {
      stubClientGlobals();
      const page: PageDefinition = {
        componentId: 'blog/[slug]',
        componentPath: 'blog/[slug].tsx',
        pattern: `/blog/:slug${suffix}`,
        params: ['slug'],
        catchAll: false,
        serverPath: 'blog/[slug].server.ts',
        methods: ['loader'],
        hasGetPrerenderPaths: true,
        prerender,
        prerenderMode: prerender === false ? 'disabled' : prerender === true ? 'force' : 'auto',
        shouldPrerender: prerender !== false,
        ssrMode: 'auto',
        renderMode: 'server',
      };
      const source = generateComponentManifest(
        { pages: [page], layouts: [], namedLayouts: [] },
        '/project/pages',
      );
      // oxlint-disable-next-line typescript/no-unsafe-call -- Execute the generated fixture with its test bindings.
      const manifest = new Function(`${source}\nreturn { routeMeta, matchRoute };`)() as Pick<
        VoidRouterConfig,
        'routeMeta' | 'matchRoute'
      >;
      const url = `/blog/example${suffix}`;
      const dataUrl = `/_void/pages/blog/example${suffix ? '/index' : ''}.json`;
      const pageData = {
        component: page.componentId,
        props: { title: 'Example' },
        url,
        errors: null,
      };
      const fetchMock = vi.fn(async (input: string, _init?: RequestInit) => {
        if (input === dataUrl) {
          return prerender === false
            ? new Response(null, { status: 404 })
            : Response.json(pageData);
        }
        return pageJson(pageData);
      });
      vi.stubGlobal('fetch', fetchMock);
      const applyUpdate = vi.fn();
      const { router } = await createTestRouter({
        ...manifest,
        components: { home: loadComponent, [page.componentId]: loadComponent },
        staticPageData: true,
        staticPageDataFastPath: true,
        adapter: { applyUpdate },
      });
      try {
        if (operation === 'navigation') {
          await router.visit(url);
          expect(applyUpdate.mock.calls[0][0]).toMatchObject(pageData);
        } else {
          await expect(router.prefetch(url)).resolves.toEqual(pageData);
        }
        expect(fetchMock.mock.calls.map(([input]) => input)).toEqual([
          prerender === false ? url : dataUrl,
        ]);
        if (prerender === false) {
          expect(fetchMock).toHaveBeenCalledWith(
            url,
            expect.objectContaining({
              headers: expect.objectContaining({ 'X-VoidPages': 'true' }),
            }),
          );
        }
        // Static JSON and dynamic page requests both mark a prefetch; a visit never does.
        expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get('Purpose')).toBe(
          operation === 'prefetch' ? 'prefetch' : null,
        );
      } finally {
        router.flushAll();
      }
    });
  });

  it.each([
    { operation: 'navigation', fastPath: false },
    { operation: 'prefetch', fastPath: false },
    { operation: 'navigation', fastPath: true },
    { operation: 'prefetch', fastPath: true },
  ] as const)(
    'marks only prefetch requests when HTML comes before static page data ($operation, fast path $fastPath)',
    async ({ operation, fastPath }) => {
      stubClientGlobals();
      const htmlPageData = {
        component: 'home',
        props: { title: 'Docs' },
        url: '/docs',
        errors: null,
        deferredKeys: { stats: 'stats' },
      };
      const filePageData = {
        component: 'home',
        props: { title: 'Docs', stats: { count: 42 } },
        url: '/docs',
        errors: null,
      };
      // The node test environment has no DOMParser; return the HTML's page-data script.
      vi.stubGlobal(
        'DOMParser',
        class {
          parseFromString() {
            return {
              getElementById: (id: string) =>
                id === '__VOID_PAGE_DATA__'
                  ? { textContent: serializePageData(htmlPageData) }
                  : null,
            };
          }
        },
      );
      // On the fast path the first static JSON fetch misses, so the HTML answer retries it.
      let staticFetches = 0;
      const fetchMock = vi.fn(async (input: string, _init?: RequestInit) => {
        if (input !== '/_void/pages/docs.json') {
          return new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } });
        }
        staticFetches += 1;
        return fastPath && staticFetches === 1
          ? new Response(null, { status: 404 })
          : Response.json(filePageData);
      });
      vi.stubGlobal('fetch', fetchMock);
      const applyUpdate = vi.fn();
      const { router } = await createTestRouter({
        routeMeta: { home: { prerender: true } },
        staticPageData: true,
        staticPageDataFastPath: fastPath,
        adapter: { applyUpdate },
      });
      try {
        if (operation === 'navigation') {
          await router.visit('/docs');
          expect(applyUpdate.mock.calls[0][0]).toMatchObject(filePageData);
        } else {
          await expect(router.prefetch('/docs')).resolves.toEqual(filePageData);
        }
        const purpose = operation === 'prefetch' ? 'prefetch' : null;
        // Only the page-data fetch after the HTML answer is a follow-up, so the
        // server counts this navigation once, on the HTML answer.
        expect(
          fetchMock.mock.calls.map(([input, init]) => {
            const headers = new Headers(init?.headers);
            return [input, headers.get('Purpose'), headers.get('X-VoidPages-Followup')];
          }),
        ).toEqual([
          ...(fastPath ? [['/_void/pages/docs.json', purpose, null]] : []),
          ['/docs', purpose, null],
          ['/_void/pages/docs.json', purpose, 'true'],
        ]);
      } finally {
        router.flushAll();
      }
    },
  );

  it.each(['navigation', 'prefetch'] as const)(
    'reads the page-data file instead of document-only props in prerendered HTML (%s)',
    async (operation) => {
      stubClientGlobals();
      const htmlPageData = {
        component: 'home',
        props: { kind: 'document' },
        url: '/docs',
        errors: null,
        documentProps: true,
      };
      const filePageData = {
        component: 'home',
        props: { kind: 'navigation' },
        url: '/docs',
        errors: null,
      };
      vi.stubGlobal(
        'DOMParser',
        class {
          parseFromString() {
            return {
              getElementById: (id: string) =>
                id === '__VOID_PAGE_DATA__'
                  ? { textContent: serializePageData(htmlPageData) }
                  : null,
            };
          }
        },
      );
      const fetchMock = vi.fn(async (input: string) =>
        input === '/_void/pages/docs.json'
          ? Response.json(filePageData)
          : new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } }),
      );
      vi.stubGlobal('fetch', fetchMock);
      const applyUpdate = vi.fn();
      // Without the fast path, a navigation is answered by the prerendered HTML first.
      const { router } = await createTestRouter({
        routeMeta: { home: { prerender: true } },
        staticPageData: true,
        staticPageDataFastPath: false,
        adapter: { applyUpdate },
      });
      try {
        if (operation === 'navigation') {
          await router.visit('/docs');
          expect(applyUpdate.mock.calls[0][0]).toMatchObject(filePageData);
        } else {
          await expect(router.prefetch('/docs')).resolves.toEqual(filePageData);
        }
        expect(fetchMock.mock.calls.map(([input]) => input)).toEqual([
          '/docs',
          '/_void/pages/docs.json',
        ]);
      } finally {
        router.flushAll();
      }
    },
  );

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])(
    'preserves scroll for an in-place %s action',
    async (method) => {
      stubClientGlobals();
      window.location.pathname = '/editor';
      window.scrollY = 1800;
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => pageJson({ component: 'home', props: {}, url: '/editor', errors: null })),
      );
      const { router } = await createTestRouter();

      await submitAction(router, '/editor?save', { method });

      expect(window.scrollTo).not.toHaveBeenCalled();
      expect(history.replaceState).toHaveBeenCalledWith(expect.anything(), '', '/editor');
    },
  );

  it('keeps the page query, scroll and history entry for an in-place action', async () => {
    stubClientGlobals();
    window.location.pathname = '/editor';
    window.location.search = '?page=2&search=foo';
    window.scrollY = 1800;
    const fetch = vi.fn(async () =>
      pageJson({ component: 'home', props: {}, url: '/editor?page=2&search=foo', errors: null }),
    );
    vi.stubGlobal('fetch', fetch);
    const { router } = await createTestRouter();

    await submitAction(router, '/editor?save', { method: 'POST' });

    expect(fetch).toHaveBeenCalledWith(
      '/editor?save&page=2&search=foo',
      expect.objectContaining({
        headers: expect.objectContaining({ 'X-VoidPages-Preserved-Query': 'page=2&search=foo' }),
      }),
    );
    expect(window.scrollTo).not.toHaveBeenCalled();
    expect(history.pushState).not.toHaveBeenCalled();
    expect(history.replaceState).toHaveBeenCalledWith(
      expect.anything(),
      '',
      '/editor?page=2&search=foo',
    );
  });

  it.each(['?page=2&search=foo', '?delete=confirm&page=2'])(
    'keeps the default action selected when preserving the page query %s',
    async (search) => {
      stubClientGlobals();
      window.location.pathname = '/editor';
      window.location.search = search;
      window.scrollY = 1800;
      const query = Object.fromEntries(new URLSearchParams(search));
      const action = vi.fn((c: CloudContext) => {
        expect(c.req.query()).toEqual(query);
      });
      const deleteAction = vi.fn();
      const app = new Hono();
      const runtime = createRoutingRuntime(app, { nodeTarget: true });
      app.use(runtime.contextMiddleware);
      app.use(createPageRouteMarker(matchedRoutes, { notFoundPage: false }));
      app.post(
        '/editor',
        createPageMutationHandler({
          componentId: 'home',
          namedActions: true,
          load: async () => ({
            actions: { default: action, delete: deleteAction },
            loader: (c: CloudContext) => ({ query: c.req.query() }),
          }),
          render: async () => '<html></html>',
          assets: async () => ({ css: '', body: '', preloads: '' }),
          headConfig: undefined,
          renderOptions: { renderMode: 'server' },
        }),
      );
      vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
        app.fetch(new Request(new URL(url, window.location.origin), init)),
      );
      const applyUpdate = vi.fn();
      const { router } = await createTestRouter({ adapter: { applyUpdate } });

      const result = await submitAction(router, '/editor', { method: 'POST' });

      expect(result.ok).toBe(true);
      expect(action).toHaveBeenCalledOnce();
      expect(deleteAction).not.toHaveBeenCalled();
      expect(applyUpdate.mock.calls[0][0]).toMatchObject({
        props: { query },
        url: '/editor' + search,
      });
      expect(history.pushState).not.toHaveBeenCalled();
      expect(history.replaceState).toHaveBeenCalledWith(expect.anything(), '', '/editor' + search);
      expect(window.scrollTo).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['/editor', false, undefined],
    ['/destination', false, undefined],
    ['/destination', false, false],
    ['/destination', true, true],
  ])(
    'handles scroll for an action redirect to %s (preserved: %s, override: %s)',
    async (destination, preserved, preserveScroll) => {
      stubClientGlobals();
      window.location.pathname = '/editor';
      window.scrollY = 1800;
      const response = pageJson({ component: 'home', props: {}, url: destination, errors: null });
      Object.defineProperties(response, {
        redirected: { value: true },
        url: { value: `http://localhost${destination}` },
      });
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => response),
      );
      const { router } = await createTestRouter();

      await submitAction(router, '/editor?save', {
        method: 'POST',
        ...(preserveScroll === undefined ? {} : { preserveScroll }),
      });

      const writeHistory = destination === '/editor' ? history.replaceState : history.pushState;
      expect(writeHistory).toHaveBeenCalledWith(expect.anything(), '', destination);
      if (preserved) {
        expect(window.scrollTo).not.toHaveBeenCalled();
      } else {
        expect(window.scrollTo).toHaveBeenCalledWith(0, 0);
      }
    },
  );

  it('scrolls to the fragment when an action redirects to an anchor', async () => {
    const documentStub = stubClientGlobals();
    window.location.pathname = '/editor';
    const scrollIntoView = vi.fn();
    const app = new Hono();
    app.use(createRoutingRuntime(app, { nodeTarget: true }).contextMiddleware);
    app.post('/editor', (c) => c.redirect('/destination#details'));
    app.get('/destination', () =>
      pageJson({ component: 'home', props: {}, url: '/destination', errors: null }),
    );
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const request = new Request(new URL(url, window.location.origin), init);
      const response = await app.fetch(request);
      if (response.status >= 300 && response.status < 400) {
        const destination = new URL(response.headers.get('Location')!, request.url);
        // Browsers follow Location but never expose its fragment in response.url.
        destination.hash = '';
        const followed = await app.fetch(new Request(destination, { headers: init.headers }));
        Object.defineProperties(followed, {
          redirected: { value: true },
          url: { value: destination.href },
        });
        return followed;
      }
      return response;
    });
    const applyUpdate = vi.fn();
    const { router } = await createTestRouter({ adapter: { applyUpdate } });
    vi.stubGlobal('document', {
      ...documentStub,
      getElementById: vi.fn((id: string) => (id === 'details' ? { scrollIntoView } : null)),
    });

    await submitAction(router, '/editor?save', { method: 'POST' });

    expect(applyUpdate.mock.calls[0][3].url).toBe('/destination#details');
    expect(scrollIntoView).toHaveBeenCalledOnce();
    expect(history.pushState).toHaveBeenCalledWith(expect.anything(), '', '/destination#details');
  });

  it('scrolls to the decoded ID of an encoded fragment on another page', async () => {
    const documentStub = stubClientGlobals();
    const scrollIntoView = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => pageJson({ component: 'home', props: {}, url: '/next', errors: null })),
    );
    const { router } = await createTestRouter();
    vi.stubGlobal('document', {
      ...documentStub,
      getElementById: vi.fn((id: string) => (id === 'café' ? { scrollIntoView } : null)),
    });

    await router.visit('/next#café');

    expect(history.pushState).toHaveBeenCalledWith(expect.anything(), '', '/next#caf%C3%A9');
    expect(scrollIntoView).toHaveBeenCalledOnce();
  });

  it.each([undefined, false])(
    'resets action scroll with override %s when leaving the page',
    async (preserveScroll) => {
      stubClientGlobals();
      window.location.pathname = '/editor';
      const response = pageJson({
        component: 'home',
        props: {},
        url: '/destination',
        errors: null,
      });
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => response),
      );
      const { router } = await createTestRouter();

      await submitAction(router, '/destination?save', {
        method: 'POST',
        ...(preserveScroll === undefined ? {} : { preserveScroll }),
      });

      expect(window.scrollTo).toHaveBeenCalledWith(0, 0);
    },
  );

  it('allows an in-place action to reset scroll explicitly', async () => {
    stubClientGlobals();
    window.location.pathname = '/editor';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => pageJson({ component: 'home', props: {}, url: '/editor', errors: null })),
    );
    const { router } = await createTestRouter();

    await submitAction(router, '/editor?save', { method: 'POST', preserveScroll: false });

    expect(window.scrollTo).toHaveBeenCalledWith(0, 0);
  });

  describe('late hash targets', () => {
    function stubLateHashTarget(id: string) {
      const documentStub = stubClientGlobals();
      const observers: Array<{ callback: () => void; disconnected: boolean }> = [];
      vi.stubGlobal(
        'MutationObserver',
        class {
          entry: { callback: () => void; disconnected: boolean };
          constructor(callback: () => void) {
            this.entry = { callback, disconnected: false };
            observers.push(this.entry);
          }
          observe() {}
          disconnect() {
            this.entry.disconnected = true;
          }
        },
      );
      const listeners = new Map<string, EventListener>();
      Object.assign(window, {
        addEventListener: vi.fn(
          (type: string, listener: EventListener, options?: AddEventListenerOptions) => {
            listeners.set(type, listener);
            options?.signal?.addEventListener('abort', () => {
              if (listeners.get(type) === listener) {
                listeners.delete(type);
              }
            });
          },
        ),
      });
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) =>
          pageJson({ component: 'home', props: {}, url: url.split('#')[0], errors: null }),
        ),
      );
      const scrollIntoView = vi.fn();
      let rendered = false;
      const getElementById = documentStub.getElementById;
      documentStub.getElementById = vi.fn((elementId: string) =>
        rendered && elementId === id ? { scrollIntoView } : getElementById(elementId),
      ) as typeof getElementById;
      return {
        observers,
        listeners,
        cancelListeners: () =>
          ['wheel', 'keydown', 'pointerdown'].filter((type) => listeners.has(type)),
        scrollIntoView,
        render() {
          rendered = true;
          for (const observer of observers) {
            if (!observer.disconnected) {
              observer.callback();
            }
          }
        },
      };
    }

    it('scrolls to a hash target that renders after the navigation commits', async () => {
      const late = stubLateHashTarget('details');
      const { router } = await createTestRouter();

      await router.visit('/next#details');

      // The target is not there yet, so the page starts at the top.
      expect(window.scrollTo).toHaveBeenCalledWith(0, 0);
      expect(late.scrollIntoView).not.toHaveBeenCalled();

      late.render();

      expect(late.scrollIntoView).toHaveBeenCalledOnce();
      expect(late.observers.every((observer) => observer.disconnected)).toBe(true);
      expect(late.cancelListeners()).toEqual([]);
    });

    it('scrolls to the decoded ID of a late target with an encoded fragment', async () => {
      const late = stubLateHashTarget('café');
      const { router } = await createTestRouter();

      await router.visit('/next#café');
      late.render();

      expect(late.scrollIntoView).toHaveBeenCalledOnce();
    });

    it('scrolls to a late target of a same-page hash visit', async () => {
      const late = stubLateHashTarget('details');
      const { router } = await createTestRouter();

      await router.visit('#details');
      late.render();

      expect(late.scrollIntoView).toHaveBeenCalledOnce();
    });

    it('keeps the hash visit in control when the previous page scroll frame runs', async () => {
      const late = stubLateHashTarget('details');
      const requestFrame = vi.fn<typeof requestAnimationFrame>();
      vi.stubGlobal('requestAnimationFrame', requestFrame);
      const { router } = await createTestRouter();

      await router.visit('/next');
      window.location.pathname = '/next';
      await router.visit('#details');
      vi.mocked(window.scrollTo).mockClear();

      for (const [frame] of requestFrame.mock.calls) {
        frame(0);
      }
      late.render();

      expect(late.scrollIntoView).toHaveBeenCalledOnce();
      expect(window.scrollTo).not.toHaveBeenCalled();
    });

    it.each(['wheel', 'keydown', 'pointerdown'])(
      'stops waiting for a late hash target after %s',
      async (type) => {
        const late = stubLateHashTarget('details');
        const { router } = await createTestRouter();

        await router.visit('/next#details');
        late.listeners.get(type)!(new Event(type));
        late.render();

        expect(late.scrollIntoView).not.toHaveBeenCalled();
        expect(late.observers.every((observer) => observer.disconnected)).toBe(true);
        expect(late.cancelListeners()).toEqual([]);
      },
    );

    it('stops waiting for a late hash target when another visit starts', async () => {
      const late = stubLateHashTarget('details');
      const { router } = await createTestRouter();

      await router.visit('/next#details');
      await router.visit('/other');
      late.render();

      expect(late.scrollIntoView).not.toHaveBeenCalled();
    });

    it('stops waiting for a late hash target while the next visit is still loading', async () => {
      const late = stubLateHashTarget('details');
      const { router } = await createTestRouter();

      await router.visit('/next#details');
      const response = controlledPromise<Response>();
      vi.mocked(fetch).mockImplementationOnce(() => response.promise);
      const slow = router.visit('/slow');
      await vi.waitFor(() => expect(fetch).toHaveBeenLastCalledWith('/slow', expect.anything()));
      late.render();

      expect(late.scrollIntoView).not.toHaveBeenCalled();
      response.resolve(pageJson({ component: 'home', props: {}, url: '/slow', errors: null }));
      await slow;
    });

    it('does not start waiting from a frame queued before a newer visit', async () => {
      const late = stubLateHashTarget('details');
      const frames: Array<FrameRequestCallback> = [];
      vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
        frames.push(callback);
        return frames.length;
      });
      const { router } = await createTestRouter();

      await router.visit('/a#details');
      const next = router.visit('/b', { preserveScroll: true });
      await vi.waitFor(() => expect(fetch).toHaveBeenLastCalledWith('/b', expect.anything()));
      // The first visit's scroll frame runs after the second visit has started.
      for (const frame of frames.splice(0)) {
        frame(0);
      }
      await next;
      late.render();

      expect(window.scrollTo).toHaveBeenCalledWith(0, 0);
      expect(late.scrollIntoView).not.toHaveBeenCalled();
    });

    it('stops waiting for a late hash target after the time limit', async () => {
      const late = stubLateHashTarget('details');
      const { router } = await createTestRouter();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        await router.visit('/next#details');
        vi.advanceTimersByTime(9999);
        expect(late.observers.some((observer) => !observer.disconnected)).toBe(true);
        vi.advanceTimersByTime(1);
        late.render();
      } finally {
        vi.useRealTimers();
      }

      expect(late.scrollIntoView).not.toHaveBeenCalled();
      expect(late.cancelListeners()).toEqual([]);
    });
  });

  it('exposes the default prefetch strategy to Links', async () => {
    stubClientGlobals();
    const { router } = await createTestRouter({ prefetchDefaultStrategy: ['hover', 'click'] });
    expect(router._prefetchDefaultStrategy).toEqual(['hover', 'click']);
    expect(createRouterFacade(router, () => '/')._prefetchDefaultStrategy).toEqual([
      'hover',
      'click',
    ]);

    const { router: plain } = await createTestRouter();
    expect(plain._prefetchDefaultStrategy).toBe(false);
  });

  it('uses the same typed destination for visits, prefetching and cache invalidation', async () => {
    stubClientGlobals();
    const pageData = { component: 'home', props: { title: 'Typed destination' } };
    const fetchMock = vi.fn(() => Promise.resolve(pageJson(pageData)));
    vi.stubGlobal('fetch', fetchMock);
    const { router } = await createTestRouter();
    const destination: RouteDestination = {
      pathname: '/typed-router/:id',
      params: { id: 'a/b' },
      query: { tag: ['one', 'two'] },
      hash: 'details',
    };
    await router.prefetch(destination);
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/typed-router/a%2Fb?tag=one&tag=two',
      expect.anything(),
    );
    await router.prefetch(destination);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    router.flush(destination);
    await router.prefetch(destination);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await router.visit(destination);
    expect(history.pushState).toHaveBeenCalledWith(
      expect.anything(),
      '',
      '/typed-router/a%2Fb?tag=one&tag=two#details',
    );
  });

  it('reloads the document once, then shows the fallback, when the initial page fails to load', async () => {
    const documentStub = stubClientGlobals();
    stubReloadGuard();
    const navigations: Array<string> = [];
    Object.defineProperty(window.location, 'href', {
      get: () => 'http://localhost/',
      set: (url: string) => navigations.push(url),
    });
    const failure = new Error('Page chunk failed');
    const settled = vi.fn();
    const start = () =>
      void createTestRouter({
        components: {
          home: async () => {
            throw failure;
          },
        },
      }).then(settled, settled);
    const tick = () =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });

    start();
    await tick();
    expect(navigations).toEqual(['http://localhost/']);
    expect(documentStub.body.replaceChildren).not.toHaveBeenCalled();

    // The reloaded document failed the same way: stop on the fallback, not in a loop.
    start();
    await tick();
    expect(navigations).toHaveLength(1);
    expect(documentStub.body.replaceChildren).toHaveBeenCalledOnce();
    expect(reportError).toHaveBeenCalledExactlyOnceWith(failure);
    // The page is gone, so the router never starts.
    expect(settled).not.toHaveBeenCalled();
  });

  it('requires the page-data script even when a legacy data-page attribute is present', async () => {
    const documentStub = stubClientGlobals();
    documentStub.getElementById.mockImplementation((id: string) =>
      id === 'app'
        ? { getAttribute: vi.fn(() => JSON.stringify({ component: 'home', props: {} })) }
        : null,
    );
    await expect(createTestRouter()).rejects.toThrow('pages: Missing initial page payload.');
  });

  /** A router on `/posts/1` whose visits answer with `posts/[id]` or `about`. */
  function setupPostsRouter(applyUpdate: Mock<ApplyUpdate> = vi.fn<ApplyUpdate>()) {
    const documentStub = stubClientGlobals();
    window.location.pathname = '/posts/1';
    documentStub.getElementById.mockImplementation((id: string) => {
      if (id === '__VOID_PAGE_DATA__') {
        return {
          textContent: JSON.stringify({
            component: 'posts/[id]',
            props: {},
            params: { id: '1' },
            url: '/posts/1',
          }),
        };
      }
      return id === 'app' ? { getAttribute: vi.fn((): string | null => null) } : null;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const path = url.split('?')[0];
        const post = /^\/posts\/(\w+)$/.exec(path);
        return pageJson(
          post
            ? { component: 'posts/[id]', props: {}, params: { id: post[1] }, url }
            : { component: 'about', props: {}, params: {}, url },
        );
      }),
    );
    return createTestRouter({
      adapter: { applyUpdate },
      components: { 'posts/[id]': loadComponent, about: loadComponent },
      matchRoute: (path) => (path.startsWith('/posts/') ? 'posts/[id]' : 'about'),
    }).then(({ router, initialPageKey }) => ({
      router,
      initialPageKey,
      lastKey: () => (applyUpdate.mock.calls.at(-1)![3] as { pageKey: string }).pageKey,
    }));
  }

  describe('static-host URLs', () => {
    // Static page data serves every query and spelling of /docs, so its url is just the path.
    async function visit(url: string) {
      stubClientGlobals();
      vi.mocked(history.pushState).mockImplementation((_state, _title, next) => {
        const target = new URL(String(next), window.location.origin);
        Object.assign(window.location, {
          pathname: target.pathname,
          search: target.search,
          hash: target.hash,
        });
      });
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json({ component: 'home', props: {}, url: '/docs' })),
      );
      const applyUpdate = vi.fn<ApplyUpdate>();
      const { router } = await createTestRouter({
        routeMeta: { home: { prerender: true } },
        staticPageData: true,
        staticPageDataFastPath: true,
        adapter: { applyUpdate },
      });
      try {
        await router.visit(url);
        const rendered = applyUpdate.mock.calls.at(-1)![3].url;
        return { rendered, committed: router.url.pathname + router.url.search + router.url.hash };
      } finally {
        router.flushAll();
      }
    }

    it("keeps the visitor's query on a page rendered from static page data", async () => {
      expect(await visit('/docs?sort=new#intro')).toEqual({
        rendered: '/docs?sort=new#intro',
        committed: '/docs?sort=new#intro',
      });
    });

    it.each(['/docs.html?sort=new', '/docs/?sort=new'])(
      'keeps the page path when the host spells it %s',
      async (url) => {
        expect(await visit(url)).toEqual({
          rendered: '/docs?sort=new',
          committed: '/docs?sort=new',
        });
      },
    );
  });

  describe('hydration URL', () => {
    // Static page data for /posts/1 leaves out the visitor's query.
    async function hydrate(ssr: string | null) {
      const documentStub = stubClientGlobals();
      window.location.pathname = '/posts/1';
      window.location.search = '?sort=new';
      documentStub.getElementById.mockImplementation((id: string) => {
        if (id === '__VOID_PAGE_DATA__') {
          return {
            textContent: JSON.stringify({ component: 'home', props: {}, url: '/posts/1' }),
          };
        }
        return id === 'app' ? { getAttribute: vi.fn(() => ssr) } : null;
      });
      const onRouteChange = vi.fn();
      const { initialRouteUrl, commitInitialRender } = await createTestRouter({ onRouteChange });
      commitInitialRender();
      return { initialRouteUrl, routeChanges: onRouteChange.mock.calls };
    }

    it('hydrates server HTML at its prerendered URL, then moves to the browser URL', async () => {
      expect(await hydrate(null)).toEqual({
        initialRouteUrl: '/posts/1',
        routeChanges: [['/posts/1?sort=new']],
      });
    });

    it('renders a page without server HTML at the browser URL', async () => {
      expect(await hydrate('false')).toEqual({
        initialRouteUrl: '/posts/1?sort=new',
        routeChanges: [],
      });
    });
  });

  describe('page identity', () => {
    // A page's identity is its component plus its route params; query and hash don't count.
    const setup = () => setupPostsRouter();

    it.each([
      ['a link to other params', '/posts/2', {}, false],
      ['back/forward to other params', '/posts/2', { _popstate: true }, false],
      ['a query-only link', '/posts/1?page=2', {}, true],
      ['a link to the same URL', '/posts/1', {}, true],
      ['a form post that renders the same page', '/posts/1', { method: 'POST' }, true],
      ['back/forward to the same page', '/posts/1?ref=back', { _popstate: true }, true],
      ['preserveState: true across params', '/posts/2', { preserveState: true }, true],
      ['preserveState: false for the same identity', '/posts/1', { preserveState: false }, false],
      ['preserveState: true to another page component', '/about', { preserveState: true }, false],
    ] as const)('%s keeps the instance: %s', async (_case, url, options, kept) => {
      const { router, initialPageKey, lastKey } = await setup();
      await router.visit(url, options);
      expect(lastKey() === initialPageKey).toBe(kept);
    });

    it('keeps the instance on router.refresh()', async () => {
      const { router, initialPageKey, lastKey } = await setup();
      await router.refresh();
      expect(lastKey()).toBe(initialPageKey);
    });

    it('compares with the page on screen, not the first one', async () => {
      const { router, initialPageKey, lastKey } = await setup();
      await router.visit('/posts/2', { preserveState: true });
      const kept = lastKey();
      expect(kept).toBe(initialPageKey);
      await router.visit('/posts/2?sort=new');
      expect(lastKey()).toBe(kept);
      await router.visit('/posts/1');
      expect(lastKey()).not.toBe(kept);
    });

    it('compares with the page on screen while an earlier visit has not rendered', async () => {
      // As in React: a visit whose transition has not committed stays pending, and the next
      // visit's render replaces it, so it never shows.
      let replacePending: (() => void) | undefined;
      const applyUpdate = vi.fn<ApplyUpdate>(() => {
        replacePending?.();
        return new Promise<boolean>((resolve) => {
          replacePending = () => resolve(false);
          if (applyUpdate.mock.calls.length > 1) {
            resolve(true);
          }
        });
      });
      const { router, initialPageKey, lastKey } = await setupPostsRouter(applyUpdate);
      const leaving = router.visit('/posts/2');
      await vi.waitFor(() => expect(applyUpdate).toHaveBeenCalledTimes(1));
      await router.visit('/posts/1?sort=new');
      await leaving;
      expect(lastKey()).toBe(initialPageKey);
    });
  });

  describe('visit completion', () => {
    // An adapter whose render of the next page never finishes, such as a React transition
    // that waits on the very visit being awaited.
    const neverRenders = () => vi.fn<ApplyUpdate>(() => new Promise<void>(() => {}));
    const settledWithin = (promise: Promise<unknown>) =>
      Promise.race([
        promise.then(() => 'settled'),
        new Promise((resolve) => {
          setTimeout(resolve, 50, 'pending');
        }),
      ]);

    it("resolves at the page data with resolveOn: 'data', before the page renders", async () => {
      const { router } = await setupPostsRouter(neverRenders());
      await expect(settledWithin(router.visit('/posts/2', { resolveOn: 'data' }))).resolves.toBe(
        'settled',
      );
    });

    it('waits for the page to render by default', async () => {
      const { router } = await setupPostsRouter(neverRenders());
      await expect(settledWithin(router.visit('/posts/2'))).resolves.toBe('pending');
    });
  });

  it('exposes the rendered page query to usePageQuery()', async () => {
    stubClientGlobals();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        pageJson({ component: 'home', props: {}, query: { status: 'paid', page: 2 } }),
      ),
    );
    const { router } = await createTestRouter();
    expect(router._pageQuery).toEqual({});

    await router.visit('/payments');

    expect(router._pageQuery).toEqual({ status: 'paid', page: 2 });
    // A page-level facade reads the page it rendered, not the committed one.
    const facade = createRouterFacade(
      router,
      () => '/payments',
      () => ({}),
      () => ({ page: 3 }),
    );
    expect(facade._pageQuery).toEqual({ page: 3 });
  });

  it('resolves a functional query update in router.visit from the current page query', async () => {
    const doc = stubClientGlobals();
    window.location.pathname = '/typed-query-orders';
    window.location.search = '?status=all&sort=newest&page=1';
    const page = {
      component: 'home',
      props: {},
      url: '/typed-query-orders?status=all&sort=newest&page=1',
      query: { status: 'all', sort: 'newest', page: 1 },
    };
    const originalGet = doc.getElementById.getMockImplementation()!;
    doc.getElementById.mockImplementation((id) =>
      id === '__VOID_PAGE_DATA__' ? { textContent: serializePageData(page) } : originalGet(id),
    );
    const fetchMock = vi.fn(async () =>
      pageJson({
        component: 'home',
        props: {},
        url: '/typed-query-orders?status=open',
        query: { status: 'open', sort: 'newest', page: 1 },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { router } = await createTestRouter();
    let previousSeen: unknown;

    await router.visit({
      pathname: '/typed-query-orders',
      query: (previous: PageQuery<'/typed-query-orders'>) => {
        previousSeen = previous;
        return { ...previous, status: 'open', page: 1 };
      },
      queryDefaults: { sort: 'newest', page: 1 },
    });

    expect(previousSeen).toEqual({ status: 'all', sort: 'newest', page: 1 });
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/typed-query-orders?status=open',
      expect.anything(),
    );
  });

  it('resolves a facade query updater from the facade current query and URL', async () => {
    stubClientGlobals();
    window.location.pathname = '/typed-query-orders';
    const fetchMock = vi.fn(async () =>
      pageJson({ component: 'home', props: {}, url: '/typed-query-orders?status=open' }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { router } = await createTestRouter();
    const facade = createRouterFacade(
      router,
      () => '/typed-query-orders',
      () => ({}),
      () => ({ status: 'all', sort: 'newest', page: 2 }),
    );
    let previousSeen: unknown;

    await facade.visit({
      pathname: '/typed-query-orders',
      query: (previous: PageQuery<'/typed-query-orders'>) => {
        previousSeen = previous;
        return { ...previous, status: 'open', page: 1 };
      },
      queryDefaults: { sort: 'newest', page: 1 },
    });

    expect(previousSeen).toEqual({ status: 'all', sort: 'newest', page: 2 });
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/typed-query-orders?status=open',
      expect.anything(),
    );
  });

  it('matches a dynamic destination against the rendered path for a query updater', async () => {
    try {
      stubClientGlobals();
      window.location.pathname = '/typed-router/1';
      const fetchMock = vi.fn(async () =>
        pageJson({ component: 'home', props: {}, url: '/typed-router/1?tab=activity' }),
      );
      vi.stubGlobal('fetch', fetchMock);
      vi.stubGlobal(Symbol.for('void.pages.matcher'), undefined);
      registerPageMatcher(
        (path) =>
          path === '/typed-router/1'
            ? { id: 'home', pattern: '/typed-router/[id]', captures: ['1'] }
            : null,
        [],
      );
      const { router } = await createTestRouter();

      await router.visit({
        pathname: '/typed-router/:id',
        params: { id: '1' },
        query: (previous: Record<string, string | Array<string>>) => ({
          ...previous,
          tab: 'activity',
        }),
      });

      expect(fetchMock).toHaveBeenLastCalledWith('/typed-router/1?tab=activity', expect.anything());
    } finally {
      registerPageMatcher(() => null, []);
    }
  });

  it.each([
    ['/typed-router/@alice', '@alice'],
    ['/typed-router/9:30', '9:30'],
    ['/typed-router/caf%c3%a9', 'café'],
  ])('updates the query of %s without changing its path', async (pathname, id) => {
    stubClientGlobals();
    window.location.pathname = pathname;
    const fetchMock = vi.fn(async () =>
      pageJson({ component: 'home', props: {}, url: pathname + '?tab=activity' }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { router } = await createTestRouter();

    await router.visit({
      pathname: '/typed-router/:id',
      params: { id },
      query: () => ({ tab: 'activity' }),
    });

    expect(fetchMock).toHaveBeenLastCalledWith(pathname + '?tab=activity', expect.anything());
  });

  it('keeps a query update on the site when the current path starts with two slashes', async () => {
    stubClientGlobals();
    const fetchMock = vi.fn(async () =>
      pageJson({ component: 'home', props: {}, url: '/typed-router/alice?tab=activity' }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { router } = await createTestRouter();
    const facade = createRouterFacade(router, () => '//other.test/typed-router/alice');

    await facade.visit({
      pathname: '/typed-router/:id',
      params: { id: 'alice' },
      query: () => ({ tab: 'activity' }),
    });

    expect(fetchMock).toHaveBeenLastCalledWith(
      '/typed-router/alice?tab=activity',
      expect.anything(),
    );
  });

  it('rejects a query updater for a param with an encoded slash on a deeper path', async () => {
    stubClientGlobals();
    window.location.pathname = '/typed-router/a/b';
    const { router } = await createTestRouter();

    expect(() =>
      router.visit({
        pathname: '/typed-router/:id',
        params: { id: 'a/b' },
        query: () => ({ tab: 'activity' }),
      }),
    ).toThrow('Query updater in router.visit() can only update the current page.');
  });

  it('rejects a query updater for another page pattern with the same pathname', async () => {
    try {
      stubClientGlobals();
      window.location.pathname = '/typed-router/new';
      const fetchMock = vi.fn(async () => pageJson({ component: 'home', props: {} }));
      vi.stubGlobal('fetch', fetchMock);
      vi.stubGlobal(Symbol.for('void.pages.matcher'), undefined);
      registerPageMatcher(
        (path) =>
          path === '/typed-router/new'
            ? { id: 'home', pattern: '/typed-router/new', captures: [] }
            : null,
        [],
      );
      const { router } = await createTestRouter();
      const facade = createRouterFacade(
        router,
        () => '/typed-router/new',
        () => ({}),
        () => ({}),
      );
      let called = false;
      const destination = {
        pathname: '/typed-router/:id' as const,
        params: { id: 'new' },
        query: () => {
          called = true;
          return {};
        },
      };

      expect(() => router.visit(destination)).toThrow(
        'Query updater in router.visit() can only update the current page.',
      );
      expect(() => facade.visit(destination)).toThrow(
        'Query updater in router.visit() can only update the current page.',
      );
      expect(called).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      registerPageMatcher(() => null, []);
    }
  });

  it('rejects a query updater for another page before calling it', async () => {
    stubClientGlobals();
    window.location.pathname = '/typed-query-orders';
    const fetchMock = vi.fn(async () => pageJson({ component: 'home', props: {} }));
    vi.stubGlobal('fetch', fetchMock);
    const { router } = await createTestRouter();
    let called = false;

    expect(() =>
      router.visit({
        pathname: '/typed-router/:id',
        params: { id: '1' },
        query: () => {
          called = true;
          return {};
        },
      }),
    ).toThrow('Query updater in router.visit() can only update the current page.');
    expect(called).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a query updater that returns a non-object', async () => {
    stubClientGlobals();
    window.location.pathname = '/typed-query-orders';
    const fetchMock = vi.fn(async () => pageJson({ component: 'home', props: {} }));
    vi.stubGlobal('fetch', fetchMock);
    const { router } = await createTestRouter();

    expect(() =>
      router.visit({
        pathname: '/typed-query-orders',
        query: () => null as never,
      }),
    ).toThrow('Query updater in router.visit() must return an object.');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('passes raw query values to adapters when the payload only carries the page URL', async () => {
    stubClientGlobals();
    window.location.search = '?tab=api&tab=usage';
    const applyUpdate = vi.fn();
    const { router, initialPageData } = await createTestRouter({ adapter: { applyUpdate } });

    expect(initialPageData.query).toEqual({ tab: ['api', 'usage'] });
    expect(router._pageQuery).toEqual({ tab: ['api', 'usage'] });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => pageJson({ component: 'home', props: {}, url: '/next?tag=a&tag=b' })),
    );
    await router.visit('/next?tag=a&tag=b');
    expect(applyUpdate.mock.calls[0][0].query).toEqual({ tag: ['a', 'b'] });
    expect(router._pageQuery).toEqual({ tag: ['a', 'b'] });
  });

  it('reads address bar keys that name Object.prototype members as plain values', async () => {
    stubClientGlobals();
    window.location.search = '?toString=x&constructor=y&__proto__=z';
    const { router } = await createTestRouter();

    expect(router._pageQuery).toEqual({ toString: 'x', constructor: 'y' });
    expect(Object.keys(readPageQuery(router))).toEqual(['toString', 'constructor']);
  });

  it('carries the SSR page query', () => {
    expect(
      createSsrRouter('/payments', {}, 'http://localhost/payments', { page: 2 })._pageQuery,
    ).toEqual({ page: 2 });
    expect(createSsrRouter('/payments')._pageQuery).toEqual({});
    expect(createSsrRouter('/payments?page=2#results')._pageQuery).toEqual({ page: '2' });
  });

  it('reads the current URL as router.url does as the route changes', async () => {
    const ssr = createSsrRouter('/posts?page=2', {}, 'https://app.test/posts?page=2');
    expect(currentRouterUrl(ssr).href).toBe(ssr.url.href);

    stubClientGlobals();
    const { router } = await createTestRouter();
    expect(currentRouterUrl(router).href).toBe(router.url.href);

    let page = '/posts';
    const facade = createRouterFacade(router, () => page);
    expect(currentRouterUrl(facade).href).toBe(facade.url.href);
    page = '/posts/1?page=2#top';
    expect(currentRouterUrl(facade).href).toBe(facade.url.href);
  });

  it('returns stable route values from the SSR proxy', () => {
    expect(ssrProxy.path).toBe('/');
    expect(ssrProxy.url.pathname).toBe('/');
    expect(ssrProxy.query.toString()).toBe('');
    expect(() => ssrProxy.visit('/users')).toThrow(
      'Void Router: visit() is not available during SSR.',
    );
  });

  it('loads the destination page and layouts while its data request is pending', async () => {
    stubClientGlobals();
    const response = controlledPromise<Response>();
    const page = controlledPromise<{ default: object }>();
    const layout = controlledPromise<{ default: object }>();
    const pageLoader = vi.fn(() => page.promise);
    const layoutLoader = vi.fn(() => layout.promise);
    const fetchMock = vi.fn(() => response.promise);
    vi.stubGlobal('fetch', fetchMock);
    const applyUpdate = vi.fn();
    const { router } = await createTestRouter({
      adapter: { applyUpdate },
      components: { home: loadComponent, users: pageLoader, layout: layoutLoader },
      layoutTree: { users: ['layout'] },
      matchRoute: (path) => (path === '/users' ? 'users' : 'home'),
    });

    const visit = router.visit('/users?tab=all#top');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(pageLoader).toHaveBeenCalledOnce();
    expect(layoutLoader).toHaveBeenCalledOnce();
    expect(applyUpdate).not.toHaveBeenCalled();

    const pageData = { component: 'users', props: { count: 3 }, query: { tab: 'all' } };
    response.resolve(pageJson(pageData));
    const component = {};
    page.resolve({ default: component });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(applyUpdate).not.toHaveBeenCalled();
    const layoutComponent = {};
    layout.resolve({ default: layoutComponent });

    await expect(visit).resolves.toEqual(pageData);
    expect(applyUpdate).toHaveBeenCalledWith(
      pageData,
      component,
      [layoutComponent],
      expect.objectContaining({ pageKey: expect.any(String) }),
    );
    expect(pageLoader).toHaveBeenCalledOnce();
    expect(layoutLoader).toHaveBeenCalledOnce();
  });

  it.each(['redirect', 'rewrite'])(
    'renders the server destination after a %s even if a speculative import fails',
    async (kind) => {
      stubClientGlobals();
      const response = controlledPromise<Response>();
      const pageLoader = vi.fn(async () => {
        throw new Error('Unused page chunk failed');
      });
      const destinationLoader = vi.fn(loadComponent);
      vi.stubGlobal(
        'fetch',
        vi.fn(() => response.promise),
      );
      const applyUpdate = vi.fn();
      const { router } = await createTestRouter({
        adapter: { applyUpdate },
        components: { home: loadComponent, users: pageLoader, destination: destinationLoader },
        matchRoute: () => 'users',
      });

      const visit = router.visit('/users');
      // Let a speculative rejection settle before the server responds. Vitest also
      // fails this test if that rejection escapes as an unhandled promise.
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
      expect(pageLoader).toHaveBeenCalledOnce();
      expect(destinationLoader).not.toHaveBeenCalled();
      const pageData = { component: 'destination', props: {}, url: '/destination', query: {} };
      const result = pageJson(pageData);
      if (kind === 'redirect') {
        Object.defineProperties(result, {
          redirected: { value: true },
          url: { value: 'http://localhost/destination' },
        });
      }
      response.resolve(result);

      await expect(visit).resolves.toEqual(pageData);
      expect(destinationLoader).toHaveBeenCalledOnce();
      expect(applyUpdate.mock.calls[0][0]).toEqual(pageData);
      expect(history.pushState).toHaveBeenCalledWith(
        expect.anything(),
        '',
        kind === 'redirect' ? '/destination' : '/users',
      );
    },
  );

  it('reloads once, then shows the fallback, when a speculative import fails without boundaries', async () => {
    const documentStub = stubClientGlobals();
    stubReloadGuard();
    const response = controlledPromise<Response>();
    const failure = new Error('Page chunk failed');
    const pageLoader = vi.fn(async () => {
      throw failure;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(() => response.promise),
    );
    const { router } = await createTestRouter({
      components: { home: loadComponent, users: pageLoader },
      matchRoute: () => 'users',
    });

    const visit = router.visit('/users');
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    response.resolve(pageJson({ component: 'users', props: {} }));
    // The chunk may be gone after a deploy: a new document load can fetch the new one.
    await expect(visit).resolves.toBeUndefined();
    expect(pageLoader).toHaveBeenCalledOnce();
    expect(window.location.href).toBe('/users');
    expect(documentStub.body.replaceChildren).not.toHaveBeenCalled();

    // The reload is spent, so the next failure ends at the fallback instead of looping.
    (window.location as unknown as { href?: string }).href = 'http://localhost/';
    vi.mocked(fetch).mockResolvedValue(pageJson({ component: 'users', props: {} }));
    await expect(router.visit('/users')).resolves.toBeUndefined();
    expect(window.location.href).toBe('http://localhost/');
    expect(documentStub.body.replaceChildren).toHaveBeenCalledOnce();
    expect(reportError).toHaveBeenCalledWith(failure);
    expect((failure as Error & { pageErrorId?: string }).pageErrorId).toMatch(/^[0-9a-f]{16}$/);
  });

  it('ignores a speculative import failure after the visit is aborted', async () => {
    stubClientGlobals();
    const page = controlledPromise<{ default: object }>();
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, options: RequestInit) =>
        url === '/users'
          ? new Promise<Response>((_resolve, reject) => {
              options.signal!.addEventListener('abort', () => {
                reject(options.signal!.reason);
              });
            })
          : Promise.resolve(pageJson({ component: 'home', props: {} })),
      ),
    );
    const applyUpdate = vi.fn();
    const pageLoader = vi.fn(() => page.promise);
    const { router } = await createTestRouter({
      adapter: { applyUpdate },
      components: { home: loadComponent, users: pageLoader },
      matchRoute: (path) => (path === '/users' ? 'users' : 'home'),
    });

    const abandonedVisit = router.visit('/users');
    expect(pageLoader).toHaveBeenCalledOnce();
    await router.visit('/');
    await expect(abandonedVisit).resolves.toBeUndefined();
    page.reject(new Error('Abandoned chunk failed'));
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(applyUpdate).toHaveBeenCalledOnce();
    expect(applyUpdate.mock.calls[0][0].component).toBe('home');
  });

  it.each(['unknown', 'island', 'mutation', 'external'])(
    'does not speculate on %s destinations',
    async (kind) => {
      stubClientGlobals();
      const response = controlledPromise<Response>();
      const pageLoader = vi.fn(loadComponent);
      const fetchMock = vi.fn(() => response.promise);
      vi.stubGlobal('fetch', fetchMock);
      const { router } = await createTestRouter({
        components: { home: loadComponent, users: pageLoader },
        routeMeta: kind === 'island' ? { users: { island: true } } : {},
        matchRoute: () => (kind === 'unknown' ? null : 'users'),
      });

      const visit = router.visit(kind === 'external' ? 'https://other.example/users' : '/users', {
        method: kind === 'mutation' ? 'POST' : 'GET',
      });
      expect(pageLoader).not.toHaveBeenCalled();
      response.resolve(pageJson({ component: 'home', props: {} }));
      await visit;
      expect(pageLoader).not.toHaveBeenCalled();
    },
  );

  it('rejects non-GET methods before route side effects', async () => {
    const documentStub = stubClientGlobals();
    const homeLoader = vi.fn(async () => ({ default: {} }));
    const usersLoader = vi.fn(async () => ({ default: {} }));
    const layoutLoader = vi.fn(async () => ({ default: {} }));
    const matchRoute = vi.fn(() => 'users');

    const { router } = await createTestRouter({
      components: {
        home: homeLoader,
        layout: layoutLoader,
        users: usersLoader,
      },
      layoutTree: {
        users: ['layout'],
      },
      matchRoute,
      routeMeta: {
        users: {},
      },
    });

    expect(() => router.prefetch('/users', { method: 'POST' })).toThrow(
      'Void Router: prefetch() only supports GET requests.',
    );
    expect(matchRoute).not.toHaveBeenCalled();
    expect(usersLoader).not.toHaveBeenCalled();
    expect(layoutLoader).not.toHaveBeenCalled();
    expect(documentStub.createElement).not.toHaveBeenCalled();
    expect(documentStub.head.appendChild).not.toHaveBeenCalled();
  });

  it('returns a promise that resolves when page data is prefetched', async () => {
    stubClientGlobals();
    const pageData = {
      component: 'users',
      props: { users: [] },
    };
    const fetchMock = vi.fn(() => Promise.resolve(pageJson(pageData)));
    vi.stubGlobal('fetch', fetchMock);

    const { router } = await createTestRouter({
      components: { home: loadComponent, users: loadComponent },
      matchRoute: (url) => (url === '/users' ? 'users' : 'home'),
      routeMeta: {
        users: {},
      },
    });

    await expect(router.prefetch('/users')).resolves.toEqual(pageData);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await expect(router.prefetch('/users')).resolves.toEqual(pageData);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refetches a wildcard Vary response for a visit', async () => {
    stubClientGlobals();
    const payload = { component: 'home', props: {} };
    const prefetched = pageJson(payload);
    prefetched.headers.set('Vary', '*');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(prefetched)
      .mockResolvedValueOnce(pageJson(payload));
    vi.stubGlobal('fetch', fetchMock);
    const { router } = await createTestRouter();
    await router.prefetch('/next');
    await router.visit('/next');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps a Purpose-varying empty response for prefetches and visits in place', async () => {
    stubClientGlobals();
    const applyUpdate = vi.fn();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 204, headers: { Vary: 'Purpose' } }))
      .mockResolvedValueOnce(pageJson({ component: 'home', props: { kind: 'visit' } }));
    vi.stubGlobal('fetch', fetchMock);
    const { router } = await createTestRouter({
      adapter: { applyUpdate },
      routeMeta: { home: { prerender: false } },
    });
    await expect(router.prefetch('/next')).resolves.toBeNull();
    await expect(router.prefetch('/next')).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledOnce();
    await router.visit('/next');
    expect(window.location.href).toBeUndefined();
    expect(applyUpdate.mock.calls[0]?.[0].props).toEqual({ kind: 'visit' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('streams navigation without waiting for an unfinished prefetch', async () => {
    stubClientGlobals();
    const prefetched = controlledPromise<Response>();
    const applyUpdate = vi.fn();
    const resolveDeferred = vi.fn((_ref: unknown, value: unknown) => value);
    const encoder = new TextEncoder();
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const pageData = {
      component: 'users',
      props: { title: 'Users' },
      deferredKeys: { stats: 'stats' },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn((_url, init: RequestInit) => {
        if (new Headers(init.headers).get('Purpose') === 'prefetch') {
          return prefetched.promise;
        }
        return Promise.resolve(
          new Response(
            new ReadableStream({
              start(controller) {
                stream = controller;
                controller.enqueue(encoder.encode(serializePageData(pageData) + '\n'));
              },
            }),
            { headers: { 'X-VoidPages': 'true', 'Content-Type': 'application/x-ndjson' } },
          ),
        );
      }),
    );
    const { router } = await createTestRouter({
      components: { home: loadComponent, users: loadComponent },
      matchRoute: () => 'users',
      adapter: {
        applyUpdate,
        resolveDeferred,
        createDeferred: () => ({ loading: true }),
        isLoading: () => true,
      },
    });
    const prefetch = router.prefetch('/users');
    const visit = router.visit('/users');
    try {
      await vi.waitFor(
        () =>
          expect(applyUpdate.mock.calls[0]?.[0]).toEqual(
            expect.objectContaining({
              props: { title: 'Users', stats: { loading: true } },
            }),
          ),
        { timeout: 500 },
      );
      stream.enqueue(
        encoder.encode(serializePageData({ __deferred: 'stats', data: { count: 42 } }) + '\n'),
      );
      await vi.waitFor(() =>
        expect(resolveDeferred).toHaveBeenCalledWith({ loading: true }, { count: 42 }),
      );
    } finally {
      stream?.close();
      prefetched.resolve(
        pageJson({ ...pageData, props: { title: 'Users', stats: { count: 42 } } }),
      );
      await Promise.all([prefetch, visit]);
      router.flushAll();
    }
  });

  it.each(['replace', 'mutate'])(
    'keeps prefetched deferred data intact with %s adapters',
    async (mode) => {
      stubClientGlobals();
      const pageData = {
        component: 'users',
        props: { stats: { count: 42 } },
        deferredKeys: { stats: 'stats' },
      };
      const fetchMock = vi.fn(async () => pageJson(pageData));
      vi.stubGlobal('fetch', fetchMock);
      const applyUpdate = vi.fn();
      const { router } = await createTestRouter({
        adapter: {
          applyUpdate,
          createDeferred: () => ({ loading: true, value: null, error: null }),
          isLoading: (ref) => (ref as { loading: boolean }).loading,
          resolveDeferred: (ref, value) =>
            mode === 'mutate'
              ? Object.assign(ref as object, { loading: false, value })
              : { loading: false, value, error: null },
          rejectDeferred: (_ref, error) => ({ loading: false, value: null, error }),
        },
        components: { home: loadComponent, users: loadComponent },
        matchRoute: () => 'users',
      });
      try {
        await router.prefetch('/users');
        for (let visit = 0; visit < 3; visit++) {
          await router.visit('/users');
          const rendered = applyUpdate.mock.calls.at(-1)![0];
          expect(rendered.props.stats).toEqual({
            loading: false,
            value: { count: 42 },
            error: null,
          });
          // Component mutations must not become part of the next cached visit either.
          rendered.props.stats.value.count = 100;
          expect(await router.prefetch('/users')).toEqual(pageData);
        }
        expect(fetchMock).toHaveBeenCalledOnce();
      } finally {
        router.flushAll();
      }
    },
  );

  it.each(['prefetch', 'background refresh'])(
    'does not reuse deferred failures from a %s',
    async (mode) => {
      stubClientGlobals();
      const failed = pageJson({
        component: 'users',
        props: {},
        deferredKeys: { usage: 'usage' },
        deferredErrors: { usage: 'Temporarily unavailable' },
      });
      const fetchMock = vi.fn();
      if (mode === 'background refresh') {
        fetchMock.mockResolvedValueOnce(
          pageJson({ component: 'users', props: { version: 'cached' } }),
        );
      }
      fetchMock
        .mockResolvedValueOnce(failed)
        .mockImplementation(async () =>
          pageJson({ component: 'users', props: { version: 'recovered' } }),
        );
      vi.stubGlobal('fetch', fetchMock);
      const { router } = await createTestRouter({
        components: { home: loadComponent, users: loadComponent },
        matchRoute: () => 'users',
        prefetchDefaultCacheFor: { stale: 0, expires: 60_000 },
      });
      try {
        await router.prefetch('/users');
        if (mode === 'background refresh') {
          await router.visit('/users');
          await vi.waitFor(() => expect(failed.bodyUsed).toBe(true));
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 0);
          });
          await expect(router.prefetch('/users')).resolves.toMatchObject({
            props: { version: 'cached' },
          });
        } else {
          await expect(router.visit('/users')).resolves.toMatchObject({
            props: { version: 'recovered' },
          });
        }
      } finally {
        router.flushAll();
      }
    },
  );

  it('serves revalidated data after a stale-while-revalidate refresh', async () => {
    stubClientGlobals();
    let n = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        n += 1;
        return Promise.resolve(pageJson({ component: 'users', props: { v: n } }));
      }),
    );

    const { router } = await createTestRouter({
      components: { home: loadComponent, users: loadComponent },
      matchRoute: (url) => (url === '/users' ? 'users' : 'home'),
      prefetchDefaultCacheFor: parseCacheFor(['5ms', '10s']),
      routeMeta: { users: {} },
    });

    await expect(router.prefetch('/users')).resolves.toMatchObject({ props: { v: 1 } });
    await new Promise((resolve) => {
      setTimeout(resolve, 30);
    });
    // Visit while stale: serves v:1 and fires the background revalidate to v:2.
    await router.visit('/users');
    await new Promise((resolve) => {
      setTimeout(resolve, 30);
    });
    // The next read must return the revalidated v:2, not the discarded-refresh stale v:1.
    await expect(router.prefetch('/users')).resolves.toMatchObject({ props: { v: 2 } });
  });

  describe('signed-in responses with Cache-Control: no-store', () => {
    function noStorePageJson(body: unknown, init?: ResponseInit): Response {
      return Response.json(body, {
        ...init,
        headers: { 'X-VoidPages': 'true', 'Cache-Control': 'no-store', Pragma: 'no-cache' },
      });
    }

    describe('when the Void auth client changes the session', () => {
      async function setup(stored = new Map<string, string>(), signOutBeforeMount = false) {
        stubClientGlobals();
        const events = new EventTarget();
        Object.assign(window, {
          addEventListener: events.addEventListener.bind(events),
          removeEventListener: events.removeEventListener.bind(events),
          dispatchEvent: events.dispatchEvent.bind(events),
        });
        const reload = vi.fn();
        window.location.reload = reload;
        Object.assign(window, {
          localStorage: {
            getItem: (key: string) => stored.get(key) ?? null,
            setItem: (key: string, value: string) => stored.set(key, value),
          },
        });
        const pageRequests: Array<string> = [];
        vi.stubGlobal(
          'fetch',
          vi.fn(async (input: RequestInfo | URL) => {
            const url = new URL(input instanceof Request ? input.url : input, 'http://localhost');
            if (url.pathname.startsWith('/api/auth/')) {
              if (url.pathname === '/api/auth/sign-in/email') {
                return Response.json({ token: 'test-token', user: { id: 'other-user' } });
              }
              return Response.json(
                url.pathname === '/api/auth/get-session' ? null : { success: true },
              );
            }
            pageRequests.push(url.pathname);
            return noStorePageJson({ component: 'account', props: {} });
          }),
        );
        const { createAuthClient } = await import('../../src/runtime/auth/client.ts');
        const auth = createAuthClient({ baseURL: 'http://localhost/api/auth' });
        if (signOutBeforeMount) {
          await auth.signOut();
        }
        const { router } = await createTestRouter({
          components: { home: loadComponent, account: loadComponent },
          matchRoute: () => 'account',
          cacheVisitedPageData: true,
        });
        return { auth, router, pageRequests, reload, stored, events };
      }

      it.each(['sign-in', 'sign-out', 'revoke-sessions'])(
        'signals %s without reloading the initiating tab',
        async (action) => {
          const tab = await setup();
          if (action === 'sign-out') {
            await tab.auth.signOut();
          } else if (action === 'revoke-sessions') {
            await tab.auth.revokeSessions();
          } else {
            await tab.auth.signIn.email({ email: 'b@example.com', password: 'password' });
          }
          const key = 'void:session-change';
          const marker = tab.stored.get(key);
          expect(marker).toBeTruthy();
          expect(marker).not.toContain('test-token');
          expect(marker).not.toContain('other-user');
          tab.events.dispatchEvent(new Event('pageshow'));
          expect(tab.reload).not.toHaveBeenCalled();
        },
      );

      it('clears the cache and reloads once when another tab changes the session', async () => {
        const { router, events, stored, reload, pageRequests } = await setup();
        await router.prefetch('/account');
        const key = 'void:session-change';
        stored.set(key, 'next');
        events.dispatchEvent(Object.assign(new Event('storage'), { key }));
        expect(reload).toHaveBeenCalledOnce();
        events.dispatchEvent(new Event('pageshow'));
        expect(reload).toHaveBeenCalledOnce();
        await router.visit('/account');
        expect(pageRequests).toEqual(['/account', '/account']);
      });

      it('keeps the initiating tab when signing out before the router mounts', async () => {
        const { reload, events } = await setup(new Map(), true);
        events.dispatchEvent(new Event('pageshow'));
        expect(reload).not.toHaveBeenCalled();
      });

      it('reloads if the session changed while loading the initial page', async () => {
        const { reload } = await setup(new Map([['void:session-change', Date.now() + ':abc']]));
        expect(reload).toHaveBeenCalledOnce();
      });

      it.each(['pageshow', 'visibilitychange'])(
        'catches up once on %s after missing the storage event',
        async (event) => {
          const stored = new Map([['void:session-change', 'first']]);
          const { events, reload } = await setup(stored);
          events.dispatchEvent(new Event(event));
          expect(reload).not.toHaveBeenCalled();
          stored.set('void:session-change', 'next');
          events.dispatchEvent(new Event(event));
          events.dispatchEvent(new Event(event));
          expect(reload).toHaveBeenCalledOnce();
        },
      );

      it('does not reload other tabs on a session read or profile update', async () => {
        const { auth, stored } = await setup();
        await auth.getSession();
        await auth.updateUser({ name: 'Changed' });
        expect(stored.has('void:session-change')).toBe(false);
      });

      it('keeps same-tab invalidation working when storage is blocked', async () => {
        const { auth, router, pageRequests } = await setup();
        Object.defineProperty(window, 'localStorage', {
          get() {
            throw new Error('Blocked');
          },
        });
        await router.prefetch('/account');
        await auth.signOut();
        await router.visit('/account');
        expect(pageRequests).toEqual(['/account', '/account']);
      });

      it('refetches a prefetched page after sign-out', async () => {
        const { auth, router, pageRequests } = await setup();
        try {
          await router.prefetch('/account');
          await auth.signOut();
          await router.visit('/account');
          expect(pageRequests).toEqual(['/account', '/account']);
        } finally {
          router.flushAll();
        }
      });

      it('refetches a visited page after sign-in', async () => {
        const { auth, router, pageRequests } = await setup();
        try {
          await router.visit('/account');
          await auth.signIn.email({ email: 'b@example.com', password: 'password' });
          await router.visit('/account');
          expect(pageRequests).toEqual(['/account', '/account']);
        } finally {
          router.flushAll();
        }
      });

      it('keeps the cache when only reading the session', async () => {
        const { auth, router, pageRequests } = await setup();
        try {
          await router.prefetch('/account');
          await auth.getSession();
          await router.visit('/account');
          expect(pageRequests).toEqual(['/account']);
        } finally {
          router.flushAll();
        }
      });
    });

    it('reuses a prefetched page on the next visit', async () => {
      stubClientGlobals();
      const fetchMock = vi.fn(async () => noStorePageJson({ component: 'users', props: {} }));
      vi.stubGlobal('fetch', fetchMock);
      const { router } = await createTestRouter({
        components: { home: loadComponent, users: loadComponent },
        matchRoute: () => 'users',
      });
      try {
        await router.prefetch('/users');
        await router.visit('/users');
        expect(fetchMock).toHaveBeenCalledOnce();
      } finally {
        router.flushAll();
      }
    });

    it('reuses visited page data when cacheVisitedPageData is on', async () => {
      stubClientGlobals();
      const fetchMock = vi.fn(async () => noStorePageJson({ component: 'users', props: {} }));
      vi.stubGlobal('fetch', fetchMock);
      const { router } = await createTestRouter({
        components: { home: loadComponent, users: loadComponent },
        matchRoute: () => 'users',
        cacheVisitedPageData: true,
      });
      try {
        await router.visit('/users');
        await router.visit('/users');
        expect(fetchMock).toHaveBeenCalledOnce();
      } finally {
        router.flushAll();
      }
    });

    it('stores the stale-while-revalidate refresh', async () => {
      stubClientGlobals();
      let n = 0;
      const fetchMock = vi.fn(async () => {
        n += 1;
        return noStorePageJson({ component: 'users', props: { v: n } });
      });
      vi.stubGlobal('fetch', fetchMock);
      const { router } = await createTestRouter({
        components: { home: loadComponent, users: loadComponent },
        matchRoute: () => 'users',
        prefetchDefaultCacheFor: parseCacheFor(['5ms', '10s']),
      });
      try {
        await router.prefetch('/users');
        await new Promise((resolve) => {
          setTimeout(resolve, 30);
        });
        await router.visit('/users');
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
        await new Promise((resolve) => {
          setTimeout(resolve, 0);
        });
        await expect(router.prefetch('/users')).resolves.toMatchObject({ props: { v: 2 } });
        expect(fetchMock).toHaveBeenCalledTimes(2);
      } finally {
        router.flushAll();
      }
    });

    it('still refetches a prefetch that failed', async () => {
      stubClientGlobals();
      const fetchMock = vi.fn(async () =>
        noStorePageJson({ component: 'users', props: { error: { status: 500 } } }, { status: 500 }),
      );
      vi.stubGlobal('fetch', fetchMock);
      const { router } = await createTestRouter({
        components: { home: loadComponent, users: loadComponent },
        matchRoute: () => 'users',
      });
      try {
        await router.prefetch('/users');
        await router.visit('/users');
        expect(fetchMock).toHaveBeenCalledTimes(2);
      } finally {
        router.flushAll();
      }
    });
  });

  it('reloads the destination when another deployment returns an unknown boundary plan', async () => {
    stubClientGlobals();
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          pageJson({ component: '_void:boundary:new-build', props: { error: { status: 404 } } }),
        ),
    );
    const { router } = await createTestRouter({
      components: { home: loadComponent, users: loadComponent },
      matchRoute: () => 'users',
    });
    await expect(router.visit('/users')).resolves.toBeUndefined();
    expect(window.location.href).toBe('/users');
  });
  it('reloads once, then recovers a failed component import with an uncached, sanitized boundary', async () => {
    stubClientGlobals();
    stubReloadGuard();
    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(
        pageJson({
          component: 'users',
          props: {},
          params: {},
          shared: { viewer: 'alice' },
          url: '/users',
          errors: null,
        }),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { router } = await createTestRouter({
      components: {
        home: loadComponent,
        users: async () => {
          throw new Error('SECRET_CHUNK');
        },
        error: loadComponent,
      },
      matchRoute: () => 'users',
      boundaryManifest: {
        plans: {
          error: {
            id: 'error',
            componentId: '_error',
            directory: '',
            filePath: '_error.tsx',
            kind: 'error',
            source: 'users',
            layouts: [],
          },
        },
        pages: { users: { errors: ['error'], catches: [{ depth: 0, plan: 'error' }] } },
      },
      cacheVisitedPageData: true,
    });
    try {
      await expect(router.visit('/users')).resolves.toBeUndefined();
      expect(window.location.href).toBe('/users');
      await expect(router.visit('/users')).resolves.toMatchObject({
        component: 'error',
        props: {
          error: {
            status: 500,
            message: 'Internal Server Error',
            id: expect.stringMatching(/^[0-9a-f]{16}$/),
            // The chunk failed to load in the browser; the server answered.
            origin: 'browser',
          },
        },
        // Layouts around the boundary read the page's shared data, as on the server.
        shared: { viewer: 'alice' },
      });
      await router.visit('/users');
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      router.flushAll();
    }
  });

  it('shows the failure on the fallback screen in dev when the boundary layout fails too', async () => {
    const documentStub = stubClientGlobals();
    stubReloadGuard();
    sessionStorage.setItem(
      '__void_pages_reload',
      JSON.stringify({ url: '/users', at: Date.now() }),
    );
    window.location.href = 'http://localhost/';
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockImplementation(() =>
          Promise.resolve(pageJson({ component: 'users', props: {}, url: '/users', errors: null })),
        ),
    );
    const layoutFailure = new SyntaxError('Unexpected token in layout.tsx');
    const { router } = await createTestRouter({
      dev: true,
      components: {
        home: loadComponent,
        users: loadComponent,
        error: loadComponent,
        layout: async () => {
          throw layoutFailure;
        },
      },
      layoutTree: { users: ['layout'], error: ['layout'] },
      matchRoute: () => 'users',
      boundaryManifest: {
        plans: {
          error: {
            id: 'error',
            componentId: '_error',
            directory: '',
            filePath: '_error.tsx',
            kind: 'error',
            source: 'users',
            layouts: ['layout'],
          },
        },
        pages: { users: { errors: ['error'], catches: [{ depth: 0, plan: 'error' }] } },
      },
    });
    try {
      await expect(router.visit('/users')).resolves.toBeUndefined();
      expect(reportError).toHaveBeenCalledExactlyOnceWith(layoutFailure);
      expect(documentStub.body.replaceChildren).toHaveBeenCalledTimes(1);
      const markup = documentStub.createElement.mock.results
        .map((result) => (result.value as { innerHTML?: string }).innerHTML)
        .join('');
      expect(markup).toContain('SyntaxError: Unexpected token in layout.tsx');
      expect(markup).toContain('browser');
    } finally {
      router.flushAll();
    }
  });

  it('retains cached success when background revalidation returns a boundary', async () => {
    stubClientGlobals();
    const failure = new Response(
      JSON.stringify({ component: 'error-plan', props: { error: { status: 500 } } }),
      { status: 500, headers: { 'X-VoidPages': 'true', 'Cache-Control': 'no-store' } },
    );
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(pageJson({ component: 'users', props: { version: 1 } }))
      .mockResolvedValue(failure);
    vi.stubGlobal('fetch', fetchMock);
    const { router } = await createTestRouter({
      components: { home: loadComponent, users: loadComponent },
      matchRoute: () => 'users',
      prefetchDefaultCacheFor: { stale: 0, expires: 60_000 },
    });
    try {
      await router.prefetch('/users');
      await router.visit('/users');
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
      await expect(router.prefetch('/users')).resolves.toMatchObject({ props: { version: 1 } });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      router.flushAll();
    }
  });

  it('refresh bypasses cached success and a superseded background result cannot restore it', async () => {
    stubClientGlobals();
    const background = controlledPromise<Response>();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(pageJson({ component: 'users', props: { version: 1 } }))
      .mockReturnValueOnce(background.promise)
      .mockResolvedValueOnce(pageJson({ component: 'users', props: { version: 3 } }));
    vi.stubGlobal('fetch', fetchMock);
    const { router } = await createTestRouter({
      components: { home: loadComponent, users: loadComponent },
      matchRoute: () => 'users',
      prefetchDefaultCacheFor: { stale: 0, expires: 60_000 },
      cacheVisitedPageData: true,
    });
    try {
      await router.prefetch('/users');
      await router.visit('/users');
      window.location.pathname = '/users';
      await expect(router.refresh()).resolves.toMatchObject({ props: { version: 3 } });
      background.resolve(pageJson({ component: 'users', props: { version: 2 } }));
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
      await expect(router.prefetch('/users')).resolves.toMatchObject({ props: { version: 3 } });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      router.flushAll();
    }
  });

  it('reuses visited GET page shells while their refresh is pending when opted in', async () => {
    stubClientGlobals();
    let requests = 0;
    let finishRefresh: ((response: Response) => void) | undefined;
    const fetchMock = vi.fn(() => {
      requests += 1;
      if (requests === 3) {
        return new Promise<Response>((resolve) => {
          finishRefresh = resolve;
        });
      }
      return Promise.resolve(
        pageJson({ component: requests === 2 ? 'other' : 'users', props: { version: requests } }),
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    const applyUpdate = vi.fn();
    const { router } = await createTestRouter({
      adapter: { applyUpdate },
      components: { home: loadComponent, users: loadComponent, other: loadComponent },
      matchRoute: (url) => (url === '/users' ? 'users' : 'other'),
      prefetchDefaultCacheFor: { stale: 0, expires: 5 * 60_000 },
      cacheVisitedPageData: true,
    });

    await router.visit('/users');
    await router.visit('/other');
    const revisit = await router.visit('/users');
    expect(revisit).toMatchObject({ props: { version: 1 } });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(applyUpdate.mock.lastCall?.[0]).toMatchObject({ props: { version: 1 } });

    expect(finishRefresh).toBeTypeOf('function');
    finishRefresh!(pageJson({ component: 'users', props: { version: 3 } }));
    await expect.poll(() => router.prefetch('/users')).toMatchObject({ props: { version: 3 } });
  });

  it('reuses the server-rendered initial page on a return visit', async () => {
    const documentStub = stubClientGlobals();
    window.location.pathname = '/dashboard';
    vi.mocked(documentStub.getElementById).mockImplementation((id: string) => {
      if (id === '__VOID_PAGE_DATA__') {
        return {
          textContent: JSON.stringify({
            component: 'dashboard',
            props: { version: 1 },
            params: {},
            shared: {},
            url: '/dashboard',
            errors: null,
          }),
        };
      }
      return id === 'app' ? { getAttribute: () => null } : null;
    });
    const fetchMock = vi.fn((url: string) =>
      Promise.resolve(
        pageJson({
          component: url === '/users' ? 'users' : 'dashboard',
          props: { version: url === '/users' ? 2 : 3 },
        }),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const { router } = await createTestRouter({
      components: { dashboard: loadComponent, users: loadComponent },
      matchRoute: (url) => (url === '/dashboard' ? 'dashboard' : 'users'),
      prefetchDefaultCacheFor: { stale: 0, expires: 5 * 60_000 },
      cacheVisitedPageData: true,
    });

    await router.visit('/users');
    await expect(router.visit('/dashboard')).resolves.toMatchObject({ props: { version: 1 } });
    await expect.poll(() => router.prefetch('/dashboard')).toMatchObject({ props: { version: 3 } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not resolve disposed initial deferred props into a later page', async () => {
    stubClientGlobals();
    const initialPayload = {
      component: 'home',
      deferredKeys: { stats: 'stats' },
      props: { stats: { loading: true, value: null, error: null } },
    };
    vi.mocked(document.getElementById).mockImplementation((id: string) => {
      if (id === '__VOID_PAGE_DATA__') {
        return { textContent: JSON.stringify(initialPayload) } as HTMLElement;
      }
      if (id === 'app') {
        return { getAttribute: vi.fn(() => null) } as unknown as HTMLElement;
      }
      return null;
    });

    const resolveDeferred = vi.fn((_ref, value) => ({ loading: false, value, error: null }));
    const rejectDeferred = vi.fn((_ref, error) => ({
      loading: false,
      value: null,
      error: new Error(error),
    }));
    const applyUpdate = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(pageJson({ component: 'next', props: { title: 'Next' } }))),
    );

    const { router, start } = await createTestRouter({
      adapter: {
        applyUpdate,
        createDeferred: vi.fn(() => ({ loading: true, value: null, error: null })),
        isLoading: vi.fn((ref) => Boolean(ref?.loading)),
        rejectDeferred,
        resolveDeferred,
      },
      components: { home: loadComponent, next: loadComponent },
      matchRoute: () => 'next',
    });

    start();
    await router.visit('/next');

    expect(applyUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ component: 'next' }),
      {},
      [],
      expect.objectContaining({ pageKey: expect.any(String) }),
    );
    expect(rejectDeferred).toHaveBeenCalledTimes(1);

    (window as unknown as DeferredTestWindow).__resolveDeferred('stats', { count: 42 });

    expect(resolveDeferred).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'routes an ungrouped deferred object to its own prop only',
      deferredKeys: { stats: 'stats', comments: 'comments' },
      messages: [
        ['stats', { comments: 12, views: 100 }],
        ['comments', [{ id: 1 }]],
      ],
      pendingAfterFirst: ['comments'],
      expected: { stats: { comments: 12, views: 100 }, comments: [{ id: 1 }] },
    },
    {
      name: 'splits a named group object across its props',
      deferredKeys: { metrics: 'analytics', chart: 'analytics' },
      messages: [['analytics', { metrics: 1, chart: 2 }]],
      pendingAfterFirst: [],
      expected: { metrics: 1, chart: 2 },
    },
    {
      name: 'resolves each named group prop to undefined for non-object data',
      deferredKeys: { metrics: 'analytics', chart: 'analytics' },
      messages: [['analytics', null]],
      pendingAfterFirst: [],
      expected: { metrics: undefined, chart: undefined },
    },
  ])('$name', async ({ deferredKeys, messages, pendingAfterFirst, expected }) => {
    stubClientGlobals();
    const initialPayload = { component: 'home', deferredKeys, props: {} };
    vi.mocked(document.getElementById).mockImplementation((id: string) => {
      if (id === '__VOID_PAGE_DATA__') {
        return { textContent: JSON.stringify(initialPayload) } as HTMLElement;
      }
      if (id === 'app') {
        return { getAttribute: vi.fn(() => null) } as unknown as HTMLElement;
      }
      return null;
    });
    let props: Record<string, unknown> = {};
    const { start } = await createTestRouter({
      adapter: {
        createDeferred: () => ({ loading: true, value: null, error: null }),
        isLoading: (ref) => Boolean((ref as { loading?: boolean })?.loading),
        resolveDeferred: (_ref, value) => ({ loading: false, value, error: null }),
        rejectDeferred: (_ref, error) => ({ loading: false, value: null, error }),
        onDeferredUpdate: (next) => {
          props = { ...next };
        },
      },
    });

    start();
    const resolveDeferred = (window as unknown as DeferredTestWindow).__resolveDeferred;
    for (const [index, [group, data]] of messages.entries()) {
      resolveDeferred(group as string, data);
      if (index === 0) {
        for (const key of pendingAfterFirst) {
          expect(props[key]).toEqual({ loading: true, value: null, error: null });
        }
      }
    }

    expect(props).toEqual(
      Object.fromEntries(
        Object.entries(expected).map(([key, value]) => [
          key,
          { loading: false, value, error: null },
        ]),
      ),
    );
  });

  it.each([
    ['/books?delete&page=2', '/books?page=2', '/books?page=2'],
    ['/books?delete', '/books', '/books'],
    ['/books?page=2', '/books?page=2', '/books?page=2'],
    ['/books?a&b', '/books?a&b', '/books?a&b'],
  ])('replaces history for POST %s with page URL %s as %s', async (url, pageUrl, historyUrl) => {
    stubClientGlobals();
    const historyLocation = new URL(historyUrl, 'http://localhost');
    window.location.pathname = historyLocation.pathname;
    window.location.search = historyLocation.search;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => pageJson({ component: 'home', props: {}, url: pageUrl, errors: null })),
    );
    const { router } = await createTestRouter();

    await router.visit(url, { method: 'POST' });

    expect(history.replaceState).toHaveBeenCalledWith(expect.anything(), '', historyUrl);
    expect(history.pushState).not.toHaveBeenCalled();
  });

  it('pushes history when a POST redirects to a different query on the same path', async () => {
    stubClientGlobals();
    window.location.pathname = '/books';
    window.location.search = '';
    const pageData = {
      component: 'home',
      props: { page: 2 },
      url: '/books?page=2',
      query: { page: '2' },
      errors: null,
    };
    const redirect = pageJson(pageData);
    Object.defineProperties(redirect, {
      redirected: { value: true },
      url: { value: 'http://localhost/books?page=2' },
    });
    const fetchMock = vi.fn().mockResolvedValueOnce(redirect);
    vi.stubGlobal('fetch', fetchMock);
    const applyUpdate = vi.fn();
    const { router } = await createTestRouter({ adapter: { applyUpdate } });

    await router.visit('/books?delete', { method: 'POST' });

    expect(history.pushState).toHaveBeenCalledWith(expect.anything(), '', '/books?page=2');
    expect(history.replaceState).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(applyUpdate).toHaveBeenCalledWith(pageData, {}, [], expect.anything());
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])(
    'preserves the visible query after a %s with a query-only middleware rewrite',
    async (method) => {
      stubClientGlobals();
      window.location.pathname = '/books';
      window.location.search = '?category=public';
      const app = new Hono();
      const runtime = createRoutingRuntime(app, { nodeTarget: true });
      app.use(runtime.contextMiddleware);
      app.use(async (context, next) => {
        const c = context as RoutingContext;
        return c.isRewritten() ? next() : c.rewrite('/books?category=internal');
      });
      app.on(
        method,
        '/books',
        createPageMutationHandler({
          componentId: 'home',
          render: async () => '<html></html>',
          assets: async () => ({ css: '', body: '', preloads: '' }),
          headConfig: undefined,
          renderOptions: { renderMode: 'server' },
          load: async () => ({ action: () => undefined, loader: () => ({}) }),
        }),
      );
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init: RequestInit) => {
          const response = await app.fetch(new Request(new URL(url, window.location.origin), init));
          expect(response.status).toBe(200);
          expect(decodePageData(await response.clone().json())).toMatchObject({
            url: '/books?category=public',
          });
          return response;
        }),
      );
      const { router } = await createTestRouter();

      await router.visit('/books?category=public', { method });

      expect(history.replaceState).toHaveBeenCalledWith(
        expect.anything(),
        '',
        '/books?category=public',
      );
      expect(history.pushState).not.toHaveBeenCalled();
    },
  );

  it('does not grow history on repeated same-page named action submits', async () => {
    stubClientGlobals();
    window.location.pathname = '/db';
    window.location.search = '';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => pageJson({ component: 'home', props: {}, url: '/db', errors: null })),
    );
    const applyUpdate = vi.fn();
    const { router } = await createTestRouter({ adapter: { applyUpdate } });

    await router.visit('/db?create', { method: 'POST' });
    await router.visit('/db?create', { method: 'POST' });

    expect(applyUpdate.mock.calls[0][3].url).toBe('/db');
    expect(history.pushState).not.toHaveBeenCalled();
    expect(history.replaceState).toHaveBeenCalledTimes(2);
    expect(history.replaceState).toHaveBeenLastCalledWith(expect.anything(), '', '/db');
  });

  it('runs navigation listeners for same-page hash visits', async () => {
    const documentStub = stubClientGlobals();
    window.location.pathname = '/docs';
    window.location.search = '?tab=api';
    const applyUpdate = vi.fn();
    const matchRoute = vi.fn(() => 'home');
    vi.stubGlobal('fetch', vi.fn());

    const events: Array<string> = [];
    const { router } = await createTestRouter({
      adapter: { applyUpdate },
      matchRoute,
      onNavigationChange(navigation) {
        events.push(navigation.state);
      },
    });

    await router.visit('#section');

    // A visit that renders nothing leaves the navigation state to the visit that is loading.
    expect(events).toEqual([]);
    expect(history.pushState).toHaveBeenCalledWith(
      expect.objectContaining({ __voidScrollKey: expect.any(String) }),
      '',
      '/docs?tab=api#section',
    );
    expect(window.scrollTo).toHaveBeenCalledWith(0, 0);
    expect(fetch).not.toHaveBeenCalled();
    expect(applyUpdate).not.toHaveBeenCalled();
    expect(matchRoute).not.toHaveBeenCalled();
    expect(documentStub.head.appendChild).not.toHaveBeenCalled();
  });

  it('resolves query-only visits against the current page', async () => {
    stubClientGlobals();
    window.location.pathname = '/products';
    window.location.search = '?sort=price';
    const fetchMock = vi.fn(() => Promise.resolve(pageJson({ component: 'home', props: {} })));
    vi.stubGlobal('fetch', fetchMock);
    const { router } = await createTestRouter();

    await router.visit('?page=2');

    expect(fetchMock).toHaveBeenLastCalledWith('/products?page=2', expect.anything());
    expect(history.pushState).toHaveBeenLastCalledWith(expect.anything(), '', '/products?page=2');
  });

  it('keeps the current path when Link data is merged into a hash-only href', async () => {
    stubClientGlobals();
    window.location.pathname = '/products';
    const fetchMock = vi.fn(() => Promise.resolve(pageJson({ component: 'home', props: {} })));
    vi.stubGlobal('fetch', fetchMock);
    const { router } = await createTestRouter();

    await router.visit(mergeDataIntoHref('#c', { x: 1 }));

    expect(fetchMock).toHaveBeenLastCalledWith('/products?x=1', expect.anything());
    expect(history.pushState).toHaveBeenLastCalledWith(expect.anything(), '', '/products?x=1#c');
  });

  it('keeps pending navigation state when an older visit aborts', async () => {
    stubClientGlobals();
    let resolveFast!: (response: Response) => void;
    const events: Array<string> = [];
    const applyUpdate = vi.fn();

    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init: RequestInit) => {
        if (url === '/slow') {
          return new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
              reject(new DOMException('Navigation aborted', 'AbortError'));
            });
          });
        }
        if (url === '/fast') {
          return new Promise<Response>((resolve) => {
            resolveFast = resolve;
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    const { router } = await createTestRouter({
      adapter: { applyUpdate },
      components: { fast: loadComponent, home: loadComponent, slow: loadComponent },
      matchRoute: (url) => {
        if (url === '/slow') {
          return 'slow';
        }
        if (url === '/fast') {
          return 'fast';
        }
        return 'home';
      },
      onNavigationChange(navigation) {
        events.push(navigation.state);
      },
    });

    const slowVisit = router.visit('/slow').catch(() => undefined);
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

    const fastVisit = router.visit('/fast');
    await slowVisit;

    expect(events).toEqual(['loading', 'loading']);

    resolveFast(pageJson({ component: 'fast', props: { title: 'Fast' } }));
    await fastVisit;

    expect(events).toEqual(['loading', 'loading', 'idle']);
    expect(applyUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ component: 'fast' }),
      {},
      [],
      expect.objectContaining({ pageKey: expect.any(String) }),
    );
  });

  it('resolves abandoned GET visits without surfacing abort errors to fire-and-forget callers', async () => {
    stubClientGlobals();

    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init: RequestInit) => {
        if (url === '/slow') {
          return new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
              reject(new DOMException('Navigation aborted', 'AbortError'));
            });
          });
        }
        if (url === '/fast') {
          return Promise.resolve(pageJson({ component: 'fast', props: { title: 'Fast' } }));
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    const { router } = await createTestRouter({
      components: { fast: loadComponent, home: loadComponent, slow: loadComponent },
      matchRoute: (url) => {
        if (url === '/slow') {
          return 'slow';
        }
        if (url === '/fast') {
          return 'fast';
        }
        return 'home';
      },
    });

    const slowVisit = router.visit('/slow');
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    await router.visit('/fast');

    await expect(slowVisit).resolves.toBeUndefined();
  });

  it('does not fetch or write history for same-page hash popstate visits', async () => {
    stubClientGlobals();
    window.location.pathname = '/docs';
    window.location.search = '?tab=api';
    const applyUpdate = vi.fn();
    vi.stubGlobal('fetch', vi.fn());

    const { router } = await createTestRouter({ adapter: { applyUpdate } });

    await router.visit('/docs?tab=api#section', {
      preserveState: true,
      _popstate: true,
      _scrollPosition: { x: 0, y: 42 },
    });

    expect(fetch).not.toHaveBeenCalled();
    expect(applyUpdate).not.toHaveBeenCalled();
    expect(history.pushState).not.toHaveBeenCalled();
    expect(history.replaceState).not.toHaveBeenCalled();
    expect(window.scrollTo).toHaveBeenCalledWith({ left: 0, top: 42, behavior: 'instant' });
  });

  it('does not fetch or write history for same-page hash removal popstate visits', async () => {
    stubClientGlobals();
    window.location.pathname = '/docs';
    window.location.search = '?tab=api';
    const applyUpdate = vi.fn();
    const matchRoute = vi.fn(() => 'home');
    vi.stubGlobal('fetch', vi.fn());

    const { router } = await createTestRouter({ adapter: { applyUpdate }, matchRoute });

    await router.visit('/docs?tab=api', {
      preserveState: true,
      _popstate: true,
      _scrollPosition: { x: 0, y: 42 },
    });

    expect(fetch).not.toHaveBeenCalled();
    expect(applyUpdate).not.toHaveBeenCalled();
    expect(matchRoute).not.toHaveBeenCalled();
    expect(history.pushState).not.toHaveBeenCalled();
    expect(history.replaceState).not.toHaveBeenCalled();
    expect(window.scrollTo).toHaveBeenCalledWith({ left: 0, top: 42, behavior: 'instant' });
  });

  it('writes history for same-page hash visits when state is preserved', async () => {
    stubClientGlobals();
    window.location.pathname = '/docs';
    window.location.search = '?tab=api';
    const applyUpdate = vi.fn();
    vi.stubGlobal('fetch', vi.fn());

    const { router } = await createTestRouter({ adapter: { applyUpdate } });

    await router.visit('#section', { preserveState: true });

    expect(fetch).not.toHaveBeenCalled();
    expect(applyUpdate).not.toHaveBeenCalled();
    expect(history.pushState).toHaveBeenCalledWith(
      expect.objectContaining({ __voidScrollKey: expect.any(String) }),
      '',
      '/docs?tab=api#section',
    );
    expect(history.replaceState).not.toHaveBeenCalled();
    expect(window.scrollTo).toHaveBeenCalledWith(0, 0);
  });

  it('uses the browser URL for non-popstate hash visits after preserved navigation', async () => {
    stubClientGlobals();
    window.location.pathname = '/';
    const applyUpdate = vi.fn();
    const fetchMock = vi.fn((url: string) => {
      if (url !== '/next') {
        throw new Error(`Unexpected fetch: ${url}`);
      }
      return Promise.resolve(pageJson({ component: 'next', props: { title: 'Next' } }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const { router } = await createTestRouter({
      adapter: { applyUpdate },
      components: { home: loadComponent, next: loadComponent },
      matchRoute: (url) => (url === '/next' ? 'next' : 'home'),
    });

    await router.visit('/next', { preserveState: true });
    expect(fetchMock).toHaveBeenCalledWith(
      '/next',
      expect.objectContaining({
        headers: {
          'X-VoidPages': 'true',
          'X-VoidPages-Version': PAGES_PROTOCOL_VERSION,
          'X-VoidPages-Redirect': 'manual',
          Accept: 'application/json',
        },
      }),
    );
    expect(applyUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ component: 'next' }),
      {},
      [],
      expect.objectContaining({ pageKey: expect.any(String) }),
    );

    fetchMock.mockClear();
    applyUpdate.mockClear();
    vi.mocked(history.pushState).mockClear();
    vi.mocked(history.replaceState).mockClear();
    vi.mocked(window.scrollTo).mockClear();

    await router.visit('#section');

    expect(fetchMock).not.toHaveBeenCalled();
    expect(applyUpdate).not.toHaveBeenCalled();
    expect(history.pushState).toHaveBeenCalledWith(
      expect.objectContaining({ __voidScrollKey: expect.any(String) }),
      '',
      '/#section',
    );
    expect(window.scrollTo).toHaveBeenCalledWith(0, 0);
  });

  it('aborts pending navigations before same-page hash popstate visits', async () => {
    stubClientGlobals();
    window.location.pathname = '/docs';
    const applyUpdate = vi.fn();
    let aborted = false;
    let resolveSlow!: (response: Response) => void;
    const fetchMock = vi.fn((url: string, init: RequestInit) => {
      if (url !== '/slow') {
        throw new Error(`Unexpected fetch: ${url}`);
      }
      init.signal?.addEventListener('abort', () => {
        aborted = true;
      });
      return new Promise<Response>((resolve) => {
        resolveSlow = resolve;
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { router } = await createTestRouter({
      adapter: { applyUpdate },
      components: { home: loadComponent, slow: loadComponent },
      matchRoute: (url) => (url === '/slow' ? 'slow' : 'home'),
    });

    const slowVisit = router.visit('/slow').catch(() => undefined);
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

    await router.visit('/docs#section', {
      preserveState: true,
      _popstate: true,
      _scrollPosition: { x: 0, y: 42 },
    });

    expect(aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(window.scrollTo).toHaveBeenCalledWith({ left: 0, top: 42, behavior: 'instant' });

    resolveSlow(pageJson({ component: 'slow', props: { title: 'Slow' } }));
    await slowVisit;

    expect(applyUpdate).not.toHaveBeenCalled();
  });

  it('fetches when a popstate hash visit targets a different committed page', async () => {
    stubClientGlobals();
    window.location.pathname = '/users';
    const applyUpdate = vi.fn();
    const fetchMock = vi.fn(() =>
      Promise.resolve(pageJson({ component: 'docs', props: { title: 'Docs' } })),
    );
    vi.stubGlobal('fetch', fetchMock);

    const { router } = await createTestRouter({
      adapter: { applyUpdate },
      components: { docs: loadComponent, home: loadComponent },
      matchRoute: () => 'docs',
    });

    window.location.pathname = '/docs';
    await router.visit('/docs#section', {
      preserveState: true,
      _popstate: true,
    });

    expect(fetchMock).toHaveBeenCalledWith(
      '/docs',
      expect.objectContaining({
        headers: {
          'X-VoidPages': 'true',
          'X-VoidPages-Version': PAGES_PROTOCOL_VERSION,
          'X-VoidPages-Redirect': 'manual',
          Accept: 'application/json',
        },
      }),
    );
    expect(applyUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ component: 'docs' }),
      {},
      [],
      expect.objectContaining({ pageKey: expect.any(String) }),
    );
  });

  it('keeps preserved initial deferred props alive after a mutation commits', async () => {
    stubClientGlobals();
    vi.mocked(document.getElementById).mockImplementation((id: string) => {
      if (id === '__VOID_PAGE_DATA__') {
        return {
          textContent: JSON.stringify({
            component: 'home',
            deferredKeys: { stats: 'stats' },
            props: { stats: { loading: true, value: null, error: null } },
          }),
        } as HTMLElement;
      }
      if (id === 'app') {
        return { getAttribute: vi.fn(() => null) } as unknown as HTMLElement;
      }
      return null;
    });

    type DeferredRef = { loading: boolean; value: unknown; error: Error | null };
    const initialRef: DeferredRef = { loading: true, value: null, error: null };
    const resolveDeferred = vi.fn((ref: DeferredRef, value: unknown) => {
      ref.loading = false;
      ref.value = value;
      return ref;
    });
    const rejectDeferred = vi.fn((ref: DeferredRef, error: string) => {
      ref.loading = false;
      ref.error = new Error(error);
      return ref;
    });
    const applyUpdate = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(pageJson({ component: 'home', props: { stats: null, title: 'Updated' } })),
      ),
    );

    const { router, start } = await createTestRouter({
      adapter: {
        applyUpdate,
        createDeferred: vi.fn(() => initialRef),
        isLoading: vi.fn((ref) => Boolean(ref?.loading)),
        rejectDeferred,
        resolveDeferred,
      },
    });

    start();
    await router.visit('/', { method: 'POST', data: { ok: true } });

    expect(applyUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        props: expect.objectContaining({ stats: initialRef, title: 'Updated' }),
      }),
      expect.anything(),
      [],
      expect.objectContaining({ pageKey: expect.any(String) }),
    );
    expect(rejectDeferred).not.toHaveBeenCalled();

    (window as unknown as DeferredTestWindow).__resolveDeferred('stats', { count: 42 });

    expect(resolveDeferred).toHaveBeenCalledWith(initialRef, { count: 42 });
    expect(initialRef).toMatchObject({
      loading: false,
      value: { count: 42 },
      error: null,
    });
  });

  it('splits a group object when a mutation preserves only part of the group', async () => {
    stubClientGlobals();
    vi.mocked(document.getElementById).mockImplementation((id: string) => {
      if (id === '__VOID_PAGE_DATA__') {
        return {
          textContent: JSON.stringify({
            component: 'home',
            deferredKeys: { metrics: 'analytics', chart: 'analytics' },
            props: {},
          }),
        } as HTMLElement;
      }
      if (id === 'app') {
        return { getAttribute: vi.fn(() => null) } as unknown as HTMLElement;
      }
      return null;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(pageJson({ component: 'home', props: { metrics: null, chart: 'new' } })),
      ),
    );
    const resolveDeferred = vi.fn((_ref, value) => ({ loading: false, value, error: null }));

    const { router, start } = await createTestRouter({
      adapter: {
        applyUpdate: vi.fn(),
        createDeferred: () => ({ loading: true, value: null, error: null }),
        isLoading: (ref) => Boolean((ref as { loading?: boolean })?.loading),
        rejectDeferred: (_ref, error) => ({ loading: false, value: null, error }),
        resolveDeferred,
      },
    });

    start();
    await router.visit('/', { method: 'POST', data: { ok: true } });
    (window as unknown as DeferredTestWindow).__resolveDeferred('analytics', {
      metrics: 1,
      chart: 2,
    });

    expect(resolveDeferred).toHaveBeenCalledExactlyOnceWith(expect.anything(), 1);
  });

  it('settles a deferred prop whose value is undefined', async () => {
    stubClientGlobals();
    vi.mocked(document.getElementById).mockImplementation((id: string) => {
      if (id === '__VOID_PAGE_DATA__') {
        return {
          textContent: JSON.stringify({
            component: 'home',
            deferredKeys: { stats: 'stats' },
            props: { stats: { loading: true, value: null, error: null } },
          }),
        } as HTMLElement;
      }
      if (id === 'app') {
        return { getAttribute: vi.fn(() => null) } as unknown as HTMLElement;
      }
      return null;
    });
    const resolveDeferred = vi.fn((_ref, value) => ({ loading: false, value, error: null }));
    const { start } = await createTestRouter({
      adapter: {
        createDeferred: vi.fn(() => ({ loading: true, value: null, error: null })),
        isLoading: vi.fn((ref) => Boolean(ref?.loading)),
        rejectDeferred: vi.fn(),
        resolveDeferred,
      },
    });
    start();

    (window as unknown as DeferredTestWindow).__resolveDeferred('stats', undefined);

    expect(resolveDeferred).toHaveBeenCalledExactlyOnceWith(expect.anything(), undefined);
  });

  it('keeps the committed page deferred registry alive while a new navigation is pending', async () => {
    stubClientGlobals();
    vi.mocked(document.getElementById).mockImplementation((id: string) => {
      if (id === '__VOID_PAGE_DATA__') {
        return {
          textContent: JSON.stringify({
            component: 'home',
            deferredKeys: { stats: 'stats' },
            props: { stats: { loading: true, value: null, error: null } },
          }),
        } as HTMLElement;
      }
      if (id === 'app') {
        return { getAttribute: vi.fn(() => null) } as unknown as HTMLElement;
      }
      return null;
    });

    const resolveDeferred = vi.fn((_ref, value) => ({ loading: false, value, error: null }));
    const rejectDeferred = vi.fn((_ref, error) => ({
      loading: false,
      value: null,
      error: new Error(error),
    }));
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init: RequestInit) => {
        if (url === '/slow') {
          return new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
              reject(new DOMException('Navigation aborted', 'AbortError'));
            });
          });
        }
        return Promise.resolve(pageJson({ component: 'fast', props: { title: 'Fast' } }));
      }),
    );

    const { router, start } = await createTestRouter({
      adapter: {
        createDeferred: vi.fn(() => ({ loading: true, value: null, error: null })),
        isLoading: vi.fn((ref) => Boolean(ref?.loading)),
        rejectDeferred,
        resolveDeferred,
      },
      components: { fast: loadComponent, home: loadComponent },
      matchRoute: (url) => (url === '/slow' ? 'slow' : 'fast'),
    });

    start();
    const slowVisit = router.visit('/slow').catch(() => undefined);
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

    (window as unknown as DeferredTestWindow).__resolveDeferred('stats', { count: 42 });
    expect(resolveDeferred).toHaveBeenCalledWith(expect.anything(), { count: 42 });

    await router.visit('/fast');
    await slowVisit;
    expect(rejectDeferred).not.toHaveBeenCalled();
  });

  it('ignores deferred chunks from an aborted pending navigation', async () => {
    stubClientGlobals();

    let slowStreamController!: ReadableStreamDefaultController<Uint8Array>;
    const encoder = new TextEncoder();
    const resolveDeferred = vi.fn((_ref, value) => ({ loading: false, value, error: null }));
    const slowComponent = new Promise<{ default: unknown }>(() => {});

    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        if (url === '/slow') {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              slowStreamController = controller;
              controller.enqueue(
                encoder.encode(
                  JSON.stringify({
                    component: 'slow',
                    deferredKeys: { stats: 'stats' },
                    props: { title: 'Slow', stats: { loading: true, value: null, error: null } },
                  }) + '\n',
                ),
              );
            },
          });
          return Promise.resolve(
            new Response(stream, {
              headers: {
                'content-type': 'application/x-ndjson',
                'X-VoidPages': 'true',
              },
            }),
          );
        }
        return Promise.resolve(pageJson({ component: 'fast', props: { title: 'Fast' } }));
      }),
    );

    const { router } = await createTestRouter({
      adapter: {
        createDeferred: vi.fn(() => ({ loading: true, value: null, error: null })),
        isLoading: vi.fn((ref) => Boolean(ref?.loading)),
        rejectDeferred: vi.fn((_ref, error) => ({
          loading: false,
          value: null,
          error: new Error(error),
        })),
        resolveDeferred,
      },
      components: {
        fast: loadComponent,
        home: loadComponent,
        slow: vi.fn(() => slowComponent),
      },
      matchRoute: (url) => (url === '/slow' ? 'slow' : 'fast'),
    });

    const slowVisit = router.visit('/slow').catch(() => undefined);
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    await router.visit('/fast');

    slowStreamController.enqueue(
      encoder.encode(JSON.stringify({ __deferred: 'stats', data: { count: 1 } }) + '\n'),
    );
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    await slowVisit;

    expect(resolveDeferred).not.toHaveBeenCalled();
  });

  describe('shallow visits', () => {
    it('updates the URL and route state without fetching or rendering', async () => {
      stubClientGlobals();
      window.location.pathname = '/page';
      window.location.search = '?panel=files';
      const applyUpdate = vi.fn();
      const matchRoute = vi.fn(() => 'home');
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      const { router } = await createTestRouter({ adapter: { applyUpdate }, matchRoute });

      await router.visit('?panel=settings', { shallow: true, replace: true });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(matchRoute).not.toHaveBeenCalled();
      expect(applyUpdate).not.toHaveBeenCalled();
      expect(history.replaceState).toHaveBeenCalledWith(
        expect.objectContaining({ __voidScrollKey: expect.any(String) }),
        '',
        '/page?panel=settings',
      );
      expect(history.pushState).not.toHaveBeenCalled();
      expect(window.scrollTo).not.toHaveBeenCalled();
      expect(router.url.pathname + router.url.search).toBe('/page?panel=settings');
      expect(router.query.get('panel')).toBe('settings');
    });

    it('pushes a history entry for a shallow visit unless replace is set', async () => {
      stubClientGlobals();
      window.location.pathname = '/page';
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      const { router } = await createTestRouter();

      await router.visit('?panel=settings', { shallow: true });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(history.pushState).toHaveBeenCalledWith(
        expect.objectContaining({ __voidScrollKey: expect.any(String) }),
        '',
        '/page?panel=settings',
      );
      expect(history.replaceState).not.toHaveBeenCalled();
    });

    it('keeps the rendered page query of a shallow visit', async () => {
      stubClientGlobals();
      window.location.pathname = '/page';
      window.location.search = '?panel=files';
      vi.stubGlobal('fetch', vi.fn());

      const { router } = await createTestRouter();

      await router.visit('?panel=settings', { shallow: true });

      // The panel is not part of the rendered page data, so its query stays as rendered.
      expect(readPageQuery(router)).toEqual({ panel: 'files' });
      expect(router.query.get('panel')).toBe('settings');
    });

    it('rejects a shallow visit that leaves the rendered page', async () => {
      stubClientGlobals();
      window.location.pathname = '/page';
      vi.stubGlobal('fetch', vi.fn());

      const { router } = await createTestRouter();

      await expect(router.visit('/other?panel=settings', { shallow: true })).rejects.toThrow(
        'shallow visits only change the query and hash of the current page',
      );
      await expect(
        router.visit('https://example.com/page?panel=settings', { shallow: true }),
      ).rejects.toThrow('shallow visits only change the query and hash of the current page');
      expect(history.pushState).not.toHaveBeenCalled();
      expect(history.replaceState).not.toHaveBeenCalled();
    });

    it('rejects a shallow visit that is not a GET', async () => {
      stubClientGlobals();
      window.location.pathname = '/page';
      vi.stubGlobal('fetch', vi.fn());

      const { router } = await createTestRouter();

      await expect(
        router.visit('?panel=settings', { shallow: true, method: 'POST' }),
      ).rejects.toThrow('shallow visits only support GET');
      expect(history.pushState).not.toHaveBeenCalled();
    });

    it('rejects a shallow visit that sends data', async () => {
      stubClientGlobals();
      window.location.pathname = '/page';
      vi.stubGlobal('fetch', vi.fn());

      const { router } = await createTestRouter();

      await expect(
        router.visit('?panel=settings', { shallow: true, data: { panel: 'settings' } }),
      ).rejects.toThrow('a shallow visit cannot send data');
      expect(history.pushState).not.toHaveBeenCalled();
    });

    it('follows a shallow entry on back and forward without fetching', async () => {
      stubClientGlobals();
      window.location.pathname = '/page';
      window.location.search = '?panel=files';
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      const { router } = await createTestRouter();

      await router.visit('?panel=settings', { shallow: true });
      await router.visit('?panel=help', { shallow: true });
      expect(history.pushState).toHaveBeenCalledTimes(2);

      // The browser has already moved to the entry when popstate fires.
      window.location.search = '?panel=settings';
      await router.visit('/page?panel=settings', {
        preserveState: true,
        _popstate: true,
        _scrollPosition: { x: 0, y: 20 },
      });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(history.pushState).toHaveBeenCalledTimes(2);
      expect(window.scrollTo).toHaveBeenCalledWith({ left: 0, top: 20, behavior: 'instant' });
      expect(router.url.search).toBe('?panel=settings');

      window.location.search = '?panel=help';
      await router.visit('/page?panel=help', {
        preserveState: true,
        _popstate: true,
        _scrollPosition: null,
      });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(router.url.search).toBe('?panel=help');
    });

    it('resets scroll on a shallow visit when preserveScroll is false', async () => {
      stubClientGlobals();
      window.location.pathname = '/page';
      window.location.search = '?panel=files';
      vi.stubGlobal('fetch', vi.fn());

      const { router } = await createTestRouter();

      await router.visit('?panel=settings', { shallow: true, preserveScroll: false });

      expect(window.scrollTo).toHaveBeenCalledWith(0, 0);
      expect(router.query.get('panel')).toBe('settings');
    });

    it('leaves a loading visit and its transition to a shallow visit', async () => {
      stubClientGlobals();
      window.location.pathname = '/page';
      let resolveSlow!: (response: Response) => void;
      const fetchMock = vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveSlow = resolve;
          }),
      );
      vi.stubGlobal('fetch', fetchMock);
      const applyUpdate = vi.fn();
      const transitions: Array<string> = [];
      (document as unknown as { startViewTransition?: unknown }).startViewTransition = (
        callback: () => void,
      ) => {
        transitions.push('start');
        callback();
        return { updateCallbackDone: Promise.resolve(), finished: Promise.resolve() };
      };
      const events: Array<string> = [];
      const { router } = await createTestRouter({
        adapter: { applyUpdate },
        onNavigationChange(navigation) {
          events.push(navigation.state);
        },
      });

      const slow = router.visit('/page?p=b', { viewTransition: true });
      const shallow = router.visit('?p=c', { shallow: true });
      await shallow;

      expect(events).toEqual(['loading']);
      expect(transitions).toEqual([]);

      resolveSlow(pageJson({ component: 'home', props: {}, url: '/page?p=b' }));
      await slow;
      expect(transitions).toEqual(['start']);
      expect(applyUpdate).toHaveBeenCalledTimes(1);
      expect(events).toEqual(['loading', 'idle']);
    });

    it('rejects a shallow visit while a back or forward visit is loading', async () => {
      stubClientGlobals();
      window.location.pathname = '/b';
      let resolveA!: (response: Response) => void;
      const fetchMock = vi.fn((url: string) => {
        if (url !== '/a') {
          throw new Error(`Unexpected fetch: ${url}`);
        }
        return new Promise<Response>((resolve) => {
          resolveA = resolve;
        });
      });
      vi.stubGlobal('fetch', fetchMock);
      const applyUpdate = vi.fn();
      const { router } = await createTestRouter({
        adapter: { applyUpdate },
        components: { a: loadComponent, home: loadComponent },
        matchRoute: (url) => (url === '/a' ? 'a' : 'home'),
      });

      // Back moved the bar to /a while /b is still on screen.
      window.location.pathname = '/a';
      const pending = router.visit('/a', {
        _popstate: true,
        preserveState: true,
        _scrollPosition: null,
      });

      // /b?panel=x is the page on screen, and its write would outlive the popstate commit.
      await expect(router.visit('/b?panel=x', { shallow: true })).rejects.toThrow(
        'cannot run while a back or forward visit is loading',
      );
      expect(history.pushState).not.toHaveBeenCalled();

      resolveA(pageJson({ component: 'a', props: {}, url: '/a' }));
      await pending;
      expect(applyUpdate).toHaveBeenCalledTimes(1);
      expect(window.location.pathname + window.location.search).toBe('/a');
    });

    it('fetches when Back returns to an entry whose URL a shallow visit reused', async () => {
      stubClientGlobals();
      window.location.pathname = '/page';
      window.location.search = '?p=a';
      const fetchMock = vi.fn((url: string) =>
        Promise.resolve(pageJson({ component: 'home', props: { url }, url })),
      );
      vi.stubGlobal('fetch', fetchMock);
      const applyUpdate = vi.fn();
      const { router, start, commitInitialRender } = await createTestRouter({
        adapter: { applyUpdate },
      });
      start();
      commitInitialRender();
      const firstEntry = vi.mocked(history.replaceState).mock.calls[0][0];
      const popstate = vi
        .mocked(window.addEventListener)
        .mock.calls.find(([type]) => String(type) === 'popstate')?.[1] as unknown as (event: {
        state: unknown;
      }) => void;

      // A full visit renders ?p=b, then a shallow replace reuses its entry with the old URL.
      await router.visit('/page?p=b');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await router.visit('/page?p=a', { shallow: true, replace: true });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      applyUpdate.mockClear();

      // Back returns to the entry the document loaded with: the URL matches, the entry does not.
      window.location.search = '?p=a';
      popstate({ state: firstEntry });
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(applyUpdate).toHaveBeenCalledTimes(1);
    });

    it('renders a plain hash link after a shallow visit without fetching', async () => {
      stubClientGlobals();
      window.location.pathname = '/page';
      window.location.search = '?panel=a';
      const fetchMock = vi.fn(() => Promise.resolve(pageJson({ component: 'home', props: {} })));
      vi.stubGlobal('fetch', fetchMock);
      const { router, start, commitInitialRender } = await createTestRouter();
      start();
      commitInitialRender();
      const popstate = vi
        .mocked(window.addEventListener)
        .mock.calls.find(([type]) => String(type) === 'popstate')?.[1] as unknown as (event: {
        state: unknown;
      }) => void;
      expect(popstate).toBeTypeOf('function');

      await router.visit('?panel=b', { shallow: true });
      expect(fetchMock).not.toHaveBeenCalled();

      // A plain fragment link copies the entry's state and moves the bar without the router.
      const entryState = vi.mocked(history.pushState).mock.calls.at(-1)?.[0] as Record<
        string,
        unknown
      >;
      window.location.search = '?panel=b';
      window.location.hash = '#help';
      popstate({ state: entryState });
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(router.url.pathname + router.url.search + router.url.hash).toBe('/page?panel=b#help');
    });

    it('renders a plain hash link with no history state after a shallow visit without fetching', async () => {
      stubClientGlobals();
      window.location.pathname = '/page';
      window.location.search = '?panel=a';
      const fetchMock = vi.fn(() => Promise.resolve(pageJson({ component: 'home', props: {} })));
      vi.stubGlobal('fetch', fetchMock);
      const { router, start, commitInitialRender } = await createTestRouter();
      start();
      commitInitialRender();
      const popstate = vi
        .mocked(window.addEventListener)
        .mock.calls.find(([type]) => String(type) === 'popstate')?.[1] as unknown as (event: {
        state: unknown;
      }) => void;
      expect(popstate).toBeTypeOf('function');

      await router.visit('?panel=b', { shallow: true });
      expect(fetchMock).not.toHaveBeenCalled();

      // Chromium creates an anchor entry with no state; the browser moved the bar already.
      window.location.search = '?panel=b';
      window.location.hash = '#help';
      popstate({ state: null });
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(router.url.pathname + router.url.search + router.url.hash).toBe('/page?panel=b#help');
    });

    it('renders a shallow entry on Back and fetches a same-URL entry it never wrote', async () => {
      stubClientGlobals();
      window.location.pathname = '/page';
      window.location.search = '?panel=b';
      const fetchMock = vi.fn((url: string) =>
        Promise.resolve(pageJson({ component: 'home', props: {}, url })),
      );
      vi.stubGlobal('fetch', fetchMock);
      const applyUpdate = vi.fn();
      const { router, start, commitInitialRender } = await createTestRouter({
        adapter: { applyUpdate },
      });
      start();
      commitInitialRender();
      const popstate = vi
        .mocked(window.addEventListener)
        .mock.calls.find(([type]) => String(type) === 'popstate')?.[1] as unknown as (event: {
        state: unknown;
      }) => void;
      expect(popstate).toBeTypeOf('function');

      // A full visit renders ?panel=c and owns its entry.
      await router.visit('/page?panel=c');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      applyUpdate.mockClear();

      // A shallow visit writes another entry for that render.
      await router.visit('?panel=b', { shallow: true });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Back to the rendered entry renders nothing.
      const renderedState = vi
        .mocked(history.pushState)
        .mock.calls.find(([, , url]) => url === '/page?panel=c')?.[0];
      window.location.search = '?panel=c';
      popstate({ state: renderedState });
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(applyUpdate).not.toHaveBeenCalled();

      // Back to the entry the document loaded with: its URL matches the shallow one, but its
      // data came from the first render, so it fetches instead of keeping the page on screen.
      const initialEntry = vi.mocked(history.replaceState).mock.calls[0][0];
      window.location.search = '?panel=b';
      popstate({ state: initialEntry });
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('fetches when Back returns to an entry with a fragment whose URL a shallow visit reused', async () => {
      stubClientGlobals();
      window.location.pathname = '/probe';
      window.location.search = '?p=a';
      window.location.hash = '#top';
      const fetchMock = vi.fn((url: string) =>
        Promise.resolve(pageJson({ component: 'home', props: { url }, url })),
      );
      vi.stubGlobal('fetch', fetchMock);
      const applyUpdate = vi.fn();
      const { router, start, commitInitialRender } = await createTestRouter({
        adapter: { applyUpdate },
      });
      start();
      commitInitialRender();
      const initialEntry = vi.mocked(history.replaceState).mock.calls[0][0];
      const popstate = vi
        .mocked(window.addEventListener)
        .mock.calls.find(([type]) => String(type) === 'popstate')?.[1] as unknown as (event: {
        state: unknown;
      }) => void;
      expect(popstate).toBeTypeOf('function');

      // A full visit renders ?p=b, then a shallow replace reuses its entry with the old URL.
      await router.visit('/probe?p=b');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await router.visit('?p=a', { shallow: true, replace: true });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      applyUpdate.mockClear();

      // Back returns to the entry the document loaded with: the URL and its fragment match,
      // the entry does not, so the page swaps to that entry's loader data.
      window.location.search = '?p=a';
      window.location.hash = '#top';
      popstate({ state: initialEntry });
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(applyUpdate).toHaveBeenCalledTimes(1);
    });

    it('rejects a shallow visit to a page that has not committed, and keeps its visit', async () => {
      stubClientGlobals();
      window.location.pathname = '/other';
      let resolveApp!: (response: Response) => void;
      const fetchMock = vi.fn((url: string) => {
        if (url !== '/app') {
          throw new Error(`Unexpected fetch: ${url}`);
        }
        return new Promise<Response>((resolve) => {
          resolveApp = resolve;
        });
      });
      vi.stubGlobal('fetch', fetchMock);
      const applyUpdate = vi.fn();
      const { router } = await createTestRouter({
        adapter: { applyUpdate },
        components: { app: loadComponent, home: loadComponent },
        matchRoute: (url) => (url === '/app' ? 'app' : 'home'),
      });

      // The browser has moved to /app on Back and its page data is still in flight.
      window.location.pathname = '/app';
      const pending = router.visit('/app', {
        _popstate: true,
        preserveState: true,
        _scrollPosition: null,
      });

      await expect(router.visit('?panel=settings', { shallow: true })).rejects.toThrow(
        'shallow visits only change the query and hash of the current page',
      );
      expect(history.pushState).not.toHaveBeenCalled();

      resolveApp(pageJson({ component: 'app', props: {}, url: '/app' }));
      await pending;
      expect(applyUpdate).toHaveBeenCalledTimes(1);
      expect(window.location.pathname + window.location.search).toBe('/app');
    });

    it('ends a shallow visit whose history write fails like any failed visit', async () => {
      stubClientGlobals();
      window.location.pathname = '/page';
      vi.stubGlobal('fetch', vi.fn());
      vi.mocked(history.pushState).mockImplementationOnce(() => {
        throw new Error('history write blocked');
      });

      const { router } = await createTestRouter();

      await expect(router.visit('?panel=settings', { shallow: true })).rejects.toThrow(
        'history write blocked',
      );
      expect(router.url.pathname + router.url.search).toBe('/page');
    });

    it('updates the router URL after a same-page hash visit', async () => {
      stubClientGlobals();
      window.location.pathname = '/docs';
      window.location.search = '?tab=api';
      vi.stubGlobal('fetch', vi.fn());

      const { router } = await createTestRouter();

      await router.visit('#section');

      expect(router.url.pathname + router.url.search + router.url.hash).toBe(
        '/docs?tab=api#section',
      );
    });
  });
});

describe('static routing rules in the client router', () => {
  const page = (componentId: string, pattern: string): PageDefinition => ({
    componentId,
    componentPath: `${componentId}.tsx`,
    pattern,
    params: [],
    catchAll: false,
    serverPath: null,
    methods: [],
    prerenderMode: 'auto',
    shouldPrerender: false,
    ssrMode: 'auto',
    renderMode: 'server',
  });
  const source = generateComponentManifest(
    { pages: [page('people/[username]', '/people/:username')], layouts: [], namedLayouts: [] },
    '/project/pages',
  );
  // oxlint-disable-next-line typescript/no-unsafe-call -- Execute the generated fixture with its test bindings.
  const matchRoute = new Function(`${source}\nreturn matchRoute;`)() as (
    path: string,
  ) => string | null;
  const profiles = { rewrites: { '/~:username': '/people/:username' } };

  async function createRouter(routing: Parameters<typeof clientRoutingRules>[0], origin?: string) {
    stubClientGlobals(origin);
    const fetch = vi.fn(async (url: string) =>
      pageJson({ component: 'people/[username]', props: {}, url, query: {} }),
    );
    vi.stubGlobal('fetch', fetch);
    const loadPerson = vi.fn(loadComponent);
    const { router } = await createTestRouter({
      components: { home: loadComponent, 'people/[username]': loadPerson },
      matchRoute,
      routingRules: clientRoutingRules(routing),
    });
    return { router, fetch, loadPerson };
  }

  it('prefetches the destination page and reuses it on the visit', async () => {
    const { router, fetch, loadPerson } = await createRouter(profiles);

    await router.prefetch('/~ada');
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0][0]).toBe('/~ada');
    expect(loadPerson).toHaveBeenCalled();
    await router.visit('/~ada');

    expect(fetch).toHaveBeenCalledOnce();
    expect(history.pushState).toHaveBeenCalledWith(expect.anything(), '', '/~ada');
  });

  it('starts loading the destination page alongside the data on a visit', async () => {
    const { router, fetch, loadPerson } = await createRouter(profiles);
    let loadedBeforeData = false;
    fetch.mockImplementationOnce(async (url: string) => {
      loadedBeforeData = loadPerson.mock.calls.length > 0;
      return pageJson({ component: 'people/[username]', props: {}, url, query: {} });
    });

    await router.visit('/~ada');

    expect(loadedBeforeData).toBe(true);
  });

  it.each([
    ['a rewrite to an asset', { rewrites: { '/logo': '/logo.svg' } }, '/logo'],
    ['a rewrite to an API route', { rewrites: { '/~:id': '/api/users/:id' } }, '/~ada'],
    ['a redirect ahead of a rewrite', { ...profiles, redirects: { '/~admin': '/' } }, '/~admin'],
  ])('does not prefetch %s', async (_case, routing, url) => {
    const { router, fetch } = await createRouter(routing);

    await router.prefetch(url);

    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['http://localhost', 0],
    ['https://people.example.com', 1],
  ])('matches a host-specific rewrite against the page origin (%s)', async (origin, requests) => {
    const { router, fetch } = await createRouter(
      { rewrites: { 'https://people.example.com/~:username': '/people/:username' } },
      origin,
    );

    await router.prefetch('/~ada');

    expect(fetch).toHaveBeenCalledTimes(requests);
  });

  const routing = {
    redirects: { '/~admin': '/about', 'https://other.test/*': '/' },
    rewrites: {
      '/~:username': '/people/:username',
      '/+:team': '/teams/:team',
      '/docs/*': '/guide/:splat',
      '/chain': '/~ada',
      '/café': '/people/café',
      '/about': '/people/about',
      'https://app.test/host-only': '/people/host',
    },
  };

  // [URL, the pathname the server routes it to, or null when it redirects]
  it.each([
    ['https://app.test/~ada', '/people/ada'],
    ['https://app.test/~ada%20lovelace', '/people/ada%20lovelace'],
    ['https://app.test/%7Eada', '/%7Eada'],
    ['https://app.test/~a%2Fb', '/people/a%2Fb'],
    ['https://app.test/~', '/~'],
    ['https://app.test/+core', '/teams/core'],
    ['https://app.test/docs/a/b', '/guide/a/b'],
    ['https://app.test/docs/', '/guide/'],
    ['https://app.test/chain', '/~ada'],
    ['https://app.test/café', '/caf%C3%A9'],
    ['https://app.test/about', '/people/about'],
    ['https://app.test/~admin', null],
    ['https://app.test/host-only', '/people/host'],
    ['https://other.test/host-only', null],
    ['https://other.test/~ada', null],
    ['https://app.test/people/ada', '/people/ada'],
  ])('resolves %s to %s, as the server does', async (url, expected) => {
    const app = new Hono();
    const runtime = createRoutingRuntime(app, { nodeTarget: true });
    app.use(runtime.contextMiddleware);
    app.use(runtime.routingMiddleware(mergeRoutingRules({ dir: null, routing }).redirectRules));
    app.get('*', (c) => c.text(new URL(c.req.url).pathname));

    const response = await app.fetch(new Request(url));

    expect(response.status === 200 ? await response.text() : null).toBe(expected);
    expect(resolveRoutingRules(new URL(url), clientRoutingRules(routing))).toBe(expected);
  });
});

describe('createVoidRouter other-origin visits', () => {
  async function createRouter(origin = 'http://localhost') {
    stubClientGlobals(origin);
    const fetchMock = vi.fn(async () => pageJson({ component: 'users', props: { users: [] } }));
    vi.stubGlobal('fetch', fetchMock);
    const applyUpdate = vi.fn();
    const { router } = await createTestRouter({
      adapter: { applyUpdate },
      components: { home: loadComponent, users: loadComponent },
      matchRoute: (url) => (url === '/users' ? 'users' : 'home'),
    });
    return { router, fetchMock, applyUpdate };
  }

  it('keeps the pending page empty for an external destination with a local pathname', async () => {
    stubClientGlobals();
    vi.stubGlobal(Symbol.for('void.pages.matcher'), undefined);
    registerPageMatcher((path) => ({ id: 'users', pattern: path, captures: [] }), []);
    const onNavigationChange = vi.fn();
    const { router } = await createTestRouter({ onNavigationChange });
    await router.visit('https://other.example/users');
    expect(onNavigationChange).toHaveBeenCalledWith({
      state: 'loading',
      method: 'GET',
      location: new URL('https://other.example/users'),
      page: null,
    });
    expect(window.location.href).toBe('https://other.example/users');
  });

  it.each([
    ['GET', '/users'],
    ['GET', 'capacitor://localhost/users'],
    ['POST', '/users'],
    ['POST', 'capacitor://localhost/users'],
  ])('loads Capacitor %s visits to %s in place', async (method, url) => {
    const { router, fetchMock, applyUpdate } = await createRouter('capacitor://localhost');
    await router.visit(url, { method });
    expect(fetchMock).toHaveBeenCalledWith('/users', expect.objectContaining({ method }));
    expect(applyUpdate).toHaveBeenCalledTimes(1);
    expect(window.location.href).toBeUndefined();
  });

  it('follows a same-host Capacitor action redirect in place', async () => {
    const { router, fetchMock, applyUpdate } = await createRouter('capacitor://localhost');
    const response = pageJson({ component: 'users', props: { users: [] } });
    Object.defineProperties(response, {
      redirected: { value: true },
      url: { value: 'capacitor://localhost/users' },
    });
    fetchMock.mockResolvedValueOnce(response);
    await router.visit('/submit', { method: 'POST' });
    // The redirect destination is rendered from the followed response, not fetched again.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(applyUpdate).toHaveBeenCalledTimes(1);
    expect(window.location.href).toBeUndefined();
  });

  it.each(['/users', 'capacitor://localhost/users'])(
    'prefetches %s on the Capacitor origin',
    async (url) => {
      const { router, fetchMock } = await createRouter('capacitor://localhost');
      await router.prefetch(url);
      expect(fetchMock).toHaveBeenCalledWith('/users', expect.anything());
    },
  );

  it('does not prefetch another Capacitor host', async () => {
    const { router, fetchMock } = await createRouter('capacitor://localhost');
    await router.prefetch('capacitor://other/users');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(router.isPrefetched('capacitor://other/users')).toBe(false);
  });

  it('does not fetch another Capacitor host for GET navigation', async () => {
    const { router, fetchMock, applyUpdate } = await createRouter('capacitor://localhost');
    await router.visit('capacitor://other/users');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(applyUpdate).not.toHaveBeenCalled();
    expect(window.location.href).toBe('capacitor://other/users');
  });

  it('does not treat different Capacitor hosts as the same origin', async () => {
    const { router, fetchMock } = await createRouter('capacitor://localhost');
    await expect(router.visit('capacitor://other/users', { method: 'POST' })).rejects.toThrow(
      'Void Router: non-GET visits must target the current origin.',
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(window.location.href).toBeUndefined();
  });

  it.each(['javascript:alert(1)', 'data:text/html,x', 'file:///users', 'app://localhost/users'])(
    'still rejects %s from Capacitor',
    async (url) => {
      const { router, fetchMock } = await createRouter('capacitor://localhost');
      await expect(router.visit(url)).rejects.toThrow(/refusing to navigate/);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(window.location.href).toBeUndefined();
    },
  );

  it.each(['javascript:alert(1)', ' JaVaScRiPt:alert(1)', 'data:text/html,x'])(
    'rejects %j without fetching or assigning location',
    async (url) => {
      const { router, fetchMock, applyUpdate } = await createRouter();

      await expect(router.visit(url)).rejects.toThrow(/refusing to navigate/);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(applyUpdate).not.toHaveBeenCalled();
      expect(window.location.href).toBeUndefined();
    },
  );

  it('rejects a same-origin blob URL passed straight to the navigation engine', async () => {
    stubClientGlobals();
    const fetchMock = vi.fn(
      async () => new Response('<script></script>', { headers: { 'Content-Type': 'text/html' } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const engine = await createPageNavigationEngine({
      adapter: {
        createDeferred: () => ({}),
        resolveDeferred: (_ref, value) => value,
        rejectDeferred: (_ref, error) => error,
        isLoading: () => false,
      },
      components: { home: loadComponent },
      layoutTree: {},
      routeMeta: {},
      matchRoute: () => 'home',
      viewTransitions: false,
      prefetchHoverDelay: 75,
      prefetchDefaultCacheFor: parseCacheFor('30s'),
    });

    const resource = engine.prepareVisit(
      'blob:http://localhost/0b5e4c1a-7f0d-4f9e-9b52-1c3d2e4f5a6b',
    );

    await expect(resource.shell).rejects.toThrow('refusing to navigate to a blob: URL');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(window.location.href).toBeUndefined();
  });

  it('sends other-origin http(s) GET visits to a full page load without fetching', async () => {
    const { router, fetchMock, applyUpdate } = await createRouter();

    await expect(router.visit('https://other.example/x?y=1#z')).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(applyUpdate).not.toHaveBeenCalled();
    expect(window.location.href).toBe('https://other.example/x?y=1#z');
  });

  it('rejects non-GET visits to another origin without sending them', async () => {
    const { router, fetchMock } = await createRouter();

    await expect(
      router.visit('https://other.example/x', { method: 'POST', data: { a: 1 } }),
    ).rejects.toThrow('Void Router: non-GET visits must target the current origin.');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(window.location.href).toBeUndefined();
  });

  it('still loads absolute same-origin URLs in place', async () => {
    const { router, fetchMock, applyUpdate } = await createRouter();

    await router.visit('http://localhost/users');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      '/users',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({ 'X-VoidPages': 'true' }),
      }),
    );
    expect(applyUpdate).toHaveBeenCalledTimes(1);
    expect(applyUpdate.mock.calls[0][0]).toMatchObject({ component: 'users' });
    expect(window.location.href).toBeUndefined();
  });
});

describe('preserveState history updates (#506)', () => {
  function setup() {
    stubClientGlobals();
    window.location.pathname = '/case';
    const applyUpdate = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) =>
        Promise.resolve(
          pageJson({
            component: url.startsWith('/settings') ? 'settings' : 'home',
            props: {},
            url,
          }),
        ),
      ),
    );
    return { applyUpdate };
  }

  async function router(applyUpdate: ReturnType<typeof setup>['applyUpdate']) {
    const { router } = await createTestRouter({
      adapter: { applyUpdate },
      components: { home: loadComponent, settings: loadComponent },
      matchRoute: (url) => (url.startsWith('/settings') ? 'settings' : 'home'),
    });
    vi.mocked(history.pushState).mockClear();
    vi.mocked(history.replaceState).mockClear();
    return router;
  }

  it('pushes the destination URL while preserving state', async () => {
    const { applyUpdate } = setup();
    const r = await router(applyUpdate);

    await r.visit('/settings', { preserveState: true });

    expect(applyUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ component: 'settings' }),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ url: '/settings' }),
    );
    expect(history.pushState).toHaveBeenCalledTimes(1);
    expect(history.pushState).toHaveBeenCalledWith(
      expect.objectContaining({ __voidScrollKey: expect.any(String) }),
      '',
      '/settings',
    );
    expect(history.replaceState).not.toHaveBeenCalled();
  });

  it('replaces the current entry with replace: true while preserving state', async () => {
    const { applyUpdate } = setup();
    const r = await router(applyUpdate);

    await r.visit('/settings?tab=a#top', { preserveState: true, replace: true });

    expect(applyUpdate.mock.calls[0][3]).toMatchObject({ url: '/settings?tab=a#top' });
    expect(history.pushState).not.toHaveBeenCalled();
    expect(history.replaceState).toHaveBeenCalledWith(
      expect.objectContaining({ __voidScrollKey: expect.any(String) }),
      '',
      '/settings?tab=a#top',
    );
  });

  it('refetches the current URL in place on router.refresh(), hash included', async () => {
    const { applyUpdate } = setup();
    window.location.search = '?tab=a';
    window.location.hash = '#top';
    const r = await router(applyUpdate);

    await r.refresh();

    expect(fetch).toHaveBeenCalledWith('/case?tab=a', expect.anything());
    // The same page keeps its instance.
    expect(applyUpdate.mock.calls[0][3]).toMatchObject({ pageKey: '0' });
    expect(history.pushState).not.toHaveBeenCalled();
    expect(history.replaceState).toHaveBeenCalledWith(
      expect.objectContaining({ __voidScrollKey: expect.any(String) }),
      '',
      '/case?tab=a#top',
    );
  });

  it('keeps the router.refresh() defaults for options set to undefined', async () => {
    const { applyUpdate } = setup();
    const r = await router(applyUpdate);

    await r.refresh({ preserveState: undefined, preserveScroll: undefined, replace: undefined });

    expect(applyUpdate.mock.calls[0][3]).toMatchObject({ pageKey: '0' });
    expect(history.pushState).not.toHaveBeenCalled();
    expect(history.replaceState).toHaveBeenCalled();
  });

  it('does not write history for back/forward navigation', async () => {
    const { applyUpdate } = setup();
    const r = await router(applyUpdate);

    await r.visit('/settings', { _popstate: true, _scrollPosition: null });

    expect(applyUpdate.mock.calls[0][3]).toMatchObject({ url: '/settings' });
    expect(history.pushState).not.toHaveBeenCalled();
    expect(history.replaceState).not.toHaveBeenCalled();
  });
});

describe('superseded navigation commits (#507)', () => {
  function gate() {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { promise, release };
  }

  // pushState and replaceState move window.location, like a browser.
  function setup() {
    const documentStub = stubClientGlobals();
    Object.assign(documentStub, { title: 'Home' });
    const writeHistory = (_state: unknown, _title: string, url?: string | URL | null) => {
      if (url !== null && url !== undefined) {
        const target = new URL(url, window.location.origin);
        Object.assign(window.location, {
          pathname: target.pathname,
          search: target.search,
          hash: target.hash,
        });
      }
    };
    vi.mocked(history.pushState).mockImplementation(writeHistory);
    vi.mocked(history.replaceState).mockImplementation(writeHistory);
    const fetchGates = new Map<string, Promise<void>>();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        await fetchGates.get(url);
        return url === '/a'
          ? pageJson({ component: 'a', url, props: {}, head: { title: 'A' } })
          : pageJson({
              component: 'b',
              url,
              props: { stats: null },
              deferredKeys: { stats: 'stats' },
              head: { title: 'B' },
            });
      }),
    );
    const updateGates = new Map<string, Promise<void>>();
    const rendered: Array<string> = [];
    const applyUpdate = vi.fn(
      (
        pageData: { url?: string },
        _component: unknown,
        _layouts: unknown,
        _update: PageUpdateOptions,
      ): Promise<boolean | void> | undefined => {
        rendered.push(pageData.url ?? '');
        return updateGates.get(pageData.url ?? '');
      },
    );
    const rejectDeferred = vi.fn((_ref: unknown, error: unknown) => error);
    return { documentStub, fetchGates, updateGates, rendered, applyUpdate, rejectDeferred };
  }

  async function router(page: ReturnType<typeof setup>, config: TestRouterConfig = {}) {
    const created = await createTestRouter({
      ...config,
      adapter: {
        applyUpdate: page.applyUpdate,
        createDeferred: () => ({ loading: true }),
        isLoading: () => true,
        rejectDeferred: page.rejectDeferred,
      },
      components: { a: loadComponent, b: loadComponent, home: loadComponent },
      matchRoute: (url) => (url.startsWith('/a') ? 'a' : url.startsWith('/b') ? 'b' : 'home'),
    });
    vi.mocked(history.pushState).mockClear();
    vi.mocked(history.replaceState).mockClear();
    vi.mocked(window.scrollTo).mockClear();
    return created.router;
  }

  async function entered(page: ReturnType<typeof setup>, url: string) {
    await vi.waitFor(() => expect(page.rendered).toContain(url));
  }

  it('drops a render a newer visit replaces before it shows, even one that renders nothing', async () => {
    const page = setup();
    const a = gate();
    // Like React: the page on screen stays while the transition to /a is pending, and the
    // adapter drops that render when a newer visit supersedes it.
    page.applyUpdate.mockImplementation((pageData, _component, _layouts, update) => {
      page.rendered.push(pageData.url ?? '');
      if (pageData.url !== '/a') {
        return undefined;
      }
      return new Promise<boolean>((resolve) => {
        update.superseded.addEventListener('abort', () => resolve(false), { once: true });
        void a.promise.then(() => resolve(true));
      });
    });
    const r = await router(page);
    const pageFetch = vi.mocked(fetch);
    const answerPage = () =>
      pageJson({
        component: 'a',
        url: '/a',
        props: {},
        params: { id: 'other' },
        query: { tab: 'all' },
      });
    // The form on the page on screen posts to an action that answers with a conflict.
    pageFetch.mockImplementation(async (_input, init) =>
      init?.method === 'POST' ? new Response('Conflict', { status: 409 }) : answerPage(),
    );

    const visitA = r.visit('/a');
    await entered(page, '/a');
    await expect(r.visit('/', { method: 'POST', data: {} })).rejects.toMatchObject({
      status: 409,
    });
    expect(page.applyUpdate.mock.calls[0][3].superseded.aborted).toBe(true);
    // The render of /a finishes after the visit that replaced it.
    a.release();
    await expect(visitA).resolves.toBeUndefined();

    expect(vi.mocked(history.pushState)).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe('/');
    expect(r.params).toEqual({});
    expect(r._pageQuery).toEqual({});
    expect(r.url.pathname).toBe('/');
    expect(page.documentStub).toMatchObject({ title: 'Home' });
  });

  it('commits each visit in order when they do not overlap', async () => {
    const page = setup();
    const r = await router(page);

    await r.visit('/a');
    await r.visit('/b');

    expect(vi.mocked(history.pushState).mock.calls.map((call) => call[2])).toEqual(['/a', '/b']);
    expect(window.location.pathname).toBe('/b');
    expect(page.documentStub).toMatchObject({ title: 'B' });
  });

  it('keeps the newer page when an older visit finishes applying after it commits', async () => {
    const page = setup();
    const a = gate();
    page.updateGates.set('/a', a.promise);
    const r = await router(page);

    const visitA = r.visit('/a');
    await entered(page, '/a');
    await r.visit('/b');
    vi.mocked(window.scrollTo).mockClear();
    a.release();

    await expect(visitA).resolves.toBeUndefined();
    expect(window.location.pathname).toBe('/b');
    expect(r.url.pathname).toBe('/b');
    expect(vi.mocked(history.pushState).mock.calls.map((call) => call[2])).toEqual(['/b']);
    expect(page.documentStub).toMatchObject({ title: 'B' });
    expect(window.scrollTo).not.toHaveBeenCalled();
    // A's commit would have disposed B and rejected its pending Deferred prop.
    expect(page.rejectDeferred).not.toHaveBeenCalled();
  });

  it('commits an older visit that finishes before the newer one commits', async () => {
    const page = setup();
    const a = gate();
    const b = gate();
    page.updateGates.set('/a', a.promise);
    page.fetchGates.set('/b', b.promise);
    const r = await router(page);

    const visitA = r.visit('/a');
    await entered(page, '/a');
    const visitB = r.visit('/b');
    a.release();
    // A is on screen, so its URL is written until B commits.
    await expect(visitA).resolves.toMatchObject({ url: '/a' });
    expect(window.location.pathname).toBe('/a');

    b.release();
    await visitB;
    expect(vi.mocked(history.pushState).mock.calls.map((call) => call[2])).toEqual(['/a', '/b']);
    expect(window.location.pathname).toBe('/b');
  });

  it('lets a visit started while the new page mounts replace that page', async () => {
    const page = setup();
    const r = await router(page);
    // Like a redirect from Vue's onMounted, which runs before applyUpdate settles.
    page.applyUpdate.mockImplementation((pageData: { url?: string }) => {
      page.rendered.push(pageData.url ?? '');
      if (pageData.url === '/a') {
        void r.visit('/b', { replace: true });
      }
      return Promise.resolve();
    });

    await r.visit('/a');
    await vi.waitFor(() => expect(window.location.pathname).toBe('/b'));

    expect(vi.mocked(history.pushState).mock.calls.map((call) => call[2])).toEqual(['/a']);
    expect(vi.mocked(history.replaceState).mock.calls.at(-1)?.[2]).toBe('/b');
  });

  it('keeps page and URL together when a same-page hash visit starts during an update', async () => {
    const page = setup();
    const a = gate();
    page.updateGates.set('/a', a.promise);
    const r = await router(page);

    const visitA = r.visit('/a');
    await entered(page, '/a');
    await r.visit('#x');
    a.release();

    await expect(visitA).resolves.toMatchObject({ url: '/a' });
    expect(window.location.pathname).toBe('/a');
    expect(page.documentStub).toMatchObject({ title: 'A' });
  });

  it('does not push an older URL after a back/forward visit', async () => {
    const page = setup();
    const a = gate();
    const b = gate();
    page.updateGates.set('/a', a.promise);
    page.fetchGates.set('/b', b.promise);
    const r = await router(page);

    const visitA = r.visit('/a');
    await entered(page, '/a');
    // The browser has already moved to /b when popstate fires, before /b loads.
    window.location.pathname = '/b';
    const visitB = r.visit('/b', { _popstate: true, _scrollPosition: null });
    a.release();
    await expect(visitA).resolves.toBeUndefined();
    b.release();
    await visitB;

    expect(history.pushState).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe('/b');
  });

  it('keeps page and URL together after Back to a same-page hash entry during an update', async () => {
    const page = setup();
    const a = gate();
    page.updateGates.set('/a', a.promise);
    const r = await router(page);
    await r.visit('#s');

    const visitA = r.visit('/a');
    await entered(page, '/a');
    // Back from /#s to /: a same-page entry, so nothing new renders.
    window.location.hash = '';
    await r.visit('/', { _popstate: true, _scrollPosition: null });
    a.release();

    await expect(visitA).resolves.toMatchObject({ url: '/a' });
    expect(window.location.pathname).toBe('/a');
    expect(page.documentStub).toMatchObject({ title: 'A' });
  });

  it('rejects a superseded form submission with an AbortError', async () => {
    const page = setup();
    const a = gate();
    page.updateGates.set('/a', a.promise);
    const r = await router(page);

    const submitA = r.visit('/a', { method: 'post', data: { name: 'x' } });
    await entered(page, '/a');
    await r.visit('/b');
    a.release();

    await expect(submitA).rejects.toMatchObject({ name: 'AbortError' });
    expect(window.location.pathname).toBe('/b');
  });

  it('does not apply an older view transition after a newer visit rendered', async () => {
    const page = setup();
    const callbacks: Array<() => unknown> = [];
    Object.assign(document, {
      startViewTransition(callback: () => unknown) {
        const updateCallbackDone = new Promise<void>((resolve) => {
          callbacks.push(async () => {
            await callback();
            resolve();
          });
        });
        return { updateCallbackDone };
      },
    });
    const r = await router(page);

    const visitA = r.visit('/a', { viewTransition: true });
    await vi.waitFor(() => expect(callbacks).toHaveLength(1));
    await r.visit('/b', { viewTransition: false });
    await callbacks[0]();

    await expect(visitA).resolves.toBeUndefined();
    expect(page.rendered).toEqual(['/b']);
    expect(window.location.pathname).toBe('/b');
  });

  it('skips an older engine commit after a newer one, as the React adapter calls it', async () => {
    const page = setup();
    const engine = await createPageNavigationEngine({
      adapter: {
        createDeferred: () => ({ loading: true }),
        isLoading: () => true,
        resolveDeferred: (_ref, value) => value,
        rejectDeferred: page.rejectDeferred,
      },
      components: { a: loadComponent, b: loadComponent, home: loadComponent },
      layoutTree: {},
      routeMeta: {},
      matchRoute: (url) => (url.startsWith('/a') ? 'a' : 'b'),
      viewTransitions: false,
      prefetchHoverDelay: 75,
      prefetchDefaultCacheFor: parseCacheFor('30s'),
    });

    const a = engine.prepareVisit('/a');
    await a.shell;
    const b = engine.prepareVisit('/b');
    await b.shell;
    await b.commit();
    await a.commit();

    expect(vi.mocked(history.pushState).mock.calls.map((call) => call[2])).toEqual(['/b']);
    expect(page.documentStub).toMatchObject({ title: 'B' });
    expect(page.rejectDeferred).not.toHaveBeenCalled();
  });

  describe('failed history writes (#562)', () => {
    function failNext(method: 'pushState' | 'replaceState') {
      const error = new DOMException('History blocked', 'SecurityError');
      vi.mocked(history[method]).mockImplementationOnce(() => {
        throw error;
      });
      return error;
    }

    function states(onNavigationChange: ReturnType<typeof vi.fn>) {
      return onNavigationChange.mock.calls.map((call) => (call[0] as { state: string }).state);
    }

    it('keeps the committed page, URL and head when pushState fails', async () => {
      const page = setup();
      const onNavigationChange = vi.fn();
      const r = await router(page, { onNavigationChange });
      const error = failNext('pushState');

      await expect(r.visit('/b')).rejects.toBe(error);

      expect(states(onNavigationChange)).toEqual(['loading', 'idle']);
      expect(window.location.pathname).toBe('/');
      expect(r.url.pathname).toBe('/');
      expect(page.documentStub).toMatchObject({ title: 'Home' });
      expect(page.rendered).toEqual(['/b', '']);
      // The committed page comes back as the instance it had before B replaced it.
      expect(page.applyUpdate.mock.calls[1]?.[3].pageKey).not.toBe(
        page.applyUpdate.mock.calls[0]?.[3].pageKey,
      );
      expect(page.applyUpdate).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ component: 'home' }),
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ url: '/' }),
      );
      // Only B's own pending Deferred value is rejected.
      expect(page.rejectDeferred).toHaveBeenCalledTimes(1);
    });

    it('navigates normally after a failed write', async () => {
      const page = setup();
      const r = await router(page);
      failNext('pushState');
      await r.visit('/b').catch(() => {});

      await expect(r.visit('/a')).resolves.toMatchObject({ url: '/a' });
      expect(vi.mocked(history.pushState).mock.calls.map((call) => call[2])).toEqual(['/b', '/a']);
      expect(window.location.pathname).toBe('/a');
      expect(page.documentStub).toMatchObject({ title: 'A' });
    });

    it('keeps the committed page when replaceState fails for replace: true', async () => {
      const page = setup();
      const r = await router(page);
      const error = failNext('replaceState');

      await expect(r.visit('/a', { replace: true })).rejects.toBe(error);

      expect(window.location.pathname).toBe('/');
      expect(page.rendered).toEqual(['/a', '']);
      expect(page.documentStub).toMatchObject({ title: 'Home' });
    });

    it('keeps form state when a same-URL submission cannot replace its entry', async () => {
      const page = setup();
      const r = await router(page);
      await r.visit('/a');
      const committedA = page.applyUpdate.mock.calls[0][0];
      const error = failNext('replaceState');

      await expect(r.visit('/a', { method: 'post', data: { name: 'x' } })).rejects.toBe(error);

      expect(history.pushState).toHaveBeenCalledTimes(1);
      // The same page keeps its instance, and so the form's state.
      expect(page.applyUpdate).toHaveBeenLastCalledWith(
        committedA,
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ pageKey: page.applyUpdate.mock.calls[0]?.[3].pageKey }),
      );
      expect(window.location.pathname).toBe('/a');
    });

    it('leaves the page to a newer visit when an older commit fails', async () => {
      const page = setup();
      const b = gate();
      const a = gate();
      page.updateGates.set('/b', b.promise);
      page.fetchGates.set('/a', a.promise);
      const onNavigationChange = vi.fn();
      const r = await router(page, { onNavigationChange });

      const visitB = r.visit('/b');
      await entered(page, '/b');
      const visitA = r.visit('/a');
      const error = failNext('pushState');
      b.release();
      await expect(visitB).rejects.toBe(error);

      // A is still loading, so B stays on screen until A settles.
      expect(page.rendered).toEqual(['/b']);
      expect(states(onNavigationChange).at(-1)).toBe('loading');

      a.release();
      await expect(visitA).resolves.toMatchObject({ url: '/a' });
      expect(page.rendered).toEqual(['/b', '/a']);
      expect(window.location.pathname).toBe('/a');
      expect(page.documentStub).toMatchObject({ title: 'A' });
      expect(states(onNavigationChange).at(-1)).toBe('idle');
    });

    it('restores the committed page once a newer visit fails too', async () => {
      const page = setup();
      const b = gate();
      const a = gate();
      page.updateGates.set('/b', b.promise);
      const fetchPage = fetch;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
          if (init?.method?.toUpperCase() === 'POST') {
            await a.promise;
            return new Response('down', { status: 500 });
          }
          return fetchPage(url, init);
        }),
      );
      const onNavigationChange = vi.fn();
      const r = await router(page, { onNavigationChange });

      const visitB = r.visit('/b');
      await entered(page, '/b');
      const submitA = r.visit('/a', { method: 'post', data: { name: 'x' } });
      const error = failNext('pushState');
      b.release();
      await expect(visitB).rejects.toBe(error);
      a.release();
      await expect(submitA).rejects.toThrow();

      expect(page.rendered).toEqual(['/b', '']);
      expect(window.location.pathname).toBe('/');
      expect(page.documentStub).toMatchObject({ title: 'Home' });
      expect(states(onNavigationChange).at(-1)).toBe('idle');
    });

    it('restores the committed page when a hash visit settled first', async () => {
      const page = setup();
      const b = gate();
      page.updateGates.set('/b', b.promise);
      const onNavigationChange = vi.fn();
      const r = await router(page, { onNavigationChange });

      const visitB = r.visit('/b');
      await entered(page, '/b');
      await r.visit('#x');
      const error = failNext('pushState');
      b.release();

      await expect(visitB).rejects.toBe(error);
      expect(page.rendered).toEqual(['/b', '']);
      expect(window.location.pathname + window.location.hash).toBe('/#x');
      expect(page.documentStub).toMatchObject({ title: 'Home' });
      expect(states(onNavigationChange).at(-1)).toBe('idle');
    });

    it('ends a hash visit whose history write fails like any failed visit', async () => {
      const page = setup();
      const onNavigationChange = vi.fn();
      const r = await router(page, { onNavigationChange });
      const error = failNext('pushState');

      const visit = r.visit('#x');
      await expect(visit).rejects.toBe(error);
      // A visit that renders nothing leaves the navigation state to the visit that is loading.
      expect(states(onNavigationChange)).toEqual([]);
      expect(window.location.hash).toBe('');

      await r.visit('/#y');
      expect(fetch).not.toHaveBeenCalled();
      expect(window.location.hash).toBe('#y');
    });

    it('leaves the engine ready for the next visit, as the React adapter calls it', async () => {
      const page = setup();
      const initialPage = {
        component: 'home',
        props: { stats: null },
        deferredKeys: { stats: 'stats' },
      };
      const getElementById = page.documentStub.getElementById.getMockImplementation()!;
      page.documentStub.getElementById.mockImplementation((id: string) =>
        id === '__VOID_PAGE_DATA__'
          ? { textContent: JSON.stringify(initialPage) }
          : getElementById(id),
      );
      const onDeferredUpdate = vi.fn();
      const engine = await createPageNavigationEngine({
        adapter: {
          createDeferred: () => ({ loading: true }),
          isLoading: () => true,
          resolveDeferred: (_ref, value) => value,
          rejectDeferred: page.rejectDeferred,
          onDeferredUpdate,
        },
        components: { a: loadComponent, b: loadComponent, home: loadComponent },
        layoutTree: {},
        routeMeta: {},
        matchRoute: (url) => (url.startsWith('/a') ? 'a' : 'b'),
        viewTransitions: false,
        prefetchHoverDelay: 75,
        prefetchDefaultCacheFor: parseCacheFor('30s'),
      });
      const error = failNext('pushState');

      const b = engine.prepareVisit('/b');
      await b.shell;
      await expect(b.commit()).rejects.toBe(error);
      await expect(b.commit()).resolves.toBe(false);

      // The home page still owns the Deferred values streamed into its HTML.
      (window as unknown as DeferredTestWindow).__resolveDeferred('stats', 1);
      expect(onDeferredUpdate).toHaveBeenLastCalledWith(expect.objectContaining({ stats: 1 }));

      const a = engine.prepareVisit('/a');
      await a.shell;
      await expect(a.commit()).resolves.toBe(true);
      expect(window.location.pathname).toBe('/a');
    });
  });
});

it('sends long preserved action queries within the Node HTTP header limit', async () => {
  stubClientGlobals();
  const path = '/preview/2';
  const query = `search=${'a'.repeat(6000)}&tag=a%20b&tag=c+d`;
  const pageUrl = `${path}?${query}`;
  window.location.pathname = path;
  window.location.search = `?${query}`;
  const page = { component: 'home', props: { fresh: true }, errors: null, url: pageUrl };
  const requests: Array<{
    url: string | undefined;
    preserved: string | Array<string> | undefined;
  }> = [];
  const server = createServer((request, response) => {
    requests.push({ url: request.url, preserved: request.headers['x-voidpages-preserved-query'] });
    response.writeHead(200, { 'X-VoidPages': 'true', 'Content-Type': 'application/json' });
    response.end(JSON.stringify(page));
  });
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected a TCP server address');
    }
    const fetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const response = await fetch(`http://127.0.0.1:${address.port}${url}`, init);
      expect(response.status).toBe(200);
      return response;
    });
    const { router } = await createTestRouter();
    const { action, setActionRouter } = createActionClient();
    setActionRouter(router);
    expect(await action('/preview/[id]?save', { params: { id: '2' } })).toMatchObject({
      ok: true,
      pageData: page,
    });
    expect(requests).toEqual([{ url: `${path}?save&${query}`, preserved: query }]);
    expect(router.url.pathname + router.url.search).toBe(pageUrl);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

it.each(['native', 'hosted'] as const)(
  'preserves the action result content type through %s header rules',
  async (runtimeKind) => {
    stubClientGlobals();
    const path = '/preview/2';
    const ruleHeaders: Array<[string, string]> = [
      ['content-type', 'application/json'],
      ['X-Rule', 'applied'],
    ];
    const rules = [{ pattern: path, headers: ruleHeaders }];
    const loader = vi.fn(() => ({ fresh: true }));
    const app = new Hono();
    const runtime = createRoutingRuntime(app, { nodeTarget: true });
    app.use(runtime.contextMiddleware);
    if (runtimeKind === 'native') {
      app.use(runtime.headerMiddleware(rules));
    }
    app.post(
      path,
      createPageMutationHandler({
        componentId: 'home',
        namedActions: true,
        load: async () => ({
          actions: {
            save: definePageAction(
              defineHandler(() => 42),
              { reload: false },
            ),
          },
          loader,
        }),
        render: async () => '<html></html>',
        assets: async () => ({ css: '', body: '', preloads: '' }),
        headConfig: undefined,
        renderOptions: {},
      }),
    );
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const originResponse = await app.fetch(
        new Request(new URL(url, window.location.origin), init),
      );
      const response =
        runtimeKind === 'hosted' ? applyHeaderRules(originResponse, path, rules) : originResponse;
      expect(response.headers.get('X-Rule')).toBe('applied');
      return response;
    });
    const applyUpdate = vi.fn();
    const { router } = await createTestRouter({ adapter: { applyUpdate } });
    const { action, setActionRouter } = createActionClient();
    setActionRouter(router);
    expect(await action('/preview/[id]?save', { params: { id: '2' } })).toEqual({
      ok: true,
      result: 42,
      pageData: undefined,
    });
    expect(loader).not.toHaveBeenCalled();
    expect(applyUpdate).not.toHaveBeenCalled();
    expect(window.location.href).toBeUndefined();
  },
);

it('releases a result-only navigation resource when its shell settles', async () => {
  stubClientGlobals();
  const target = '/preview/2?save';
  const result = new Response('[{"result":1},42]', {
    headers: {
      'Content-Type': 'application/vnd.void.action-result+json',
      'X-VoidPages-Action-Result': pageActionTargetId(new URL(target, window.location.origin)),
    },
  });
  const page = { component: 'home', props: {}, errors: null, url: '/next' };
  const fetch = vi.fn().mockResolvedValueOnce(result).mockResolvedValueOnce(pageJson(page));
  vi.stubGlobal('fetch', fetch);
  const engine = await createPageNavigationEngine({
    adapter: {
      createDeferred: () => ({}),
      resolveDeferred: (_ref, value) => value,
      rejectDeferred: (_ref, error) => error,
      isLoading: () => false,
    },
    components: { home: loadComponent },
    layoutTree: {},
    routeMeta: {},
    matchRoute: () => 'home',
    viewTransitions: false,
    prefetchHoverDelay: 75,
    prefetchDefaultCacheFor: parseCacheFor('30s'),
  });
  const onResult = vi.fn();
  const resource = engine.prepareVisit(target, {
    method: 'POST',
    data: { draft: 'preview' },
    _onActionResult: onResult,
  });
  const abort = vi.spyOn(resource, 'abort');
  await expect(resource.shell).resolves.toBeUndefined();
  expect(onResult).toHaveBeenCalledWith(42);

  const next = engine.prepareVisit('/next');
  await expect(next.shell).resolves.toMatchObject({ pageData: page });
  expect(abort).not.toHaveBeenCalled();
});

it('settles result-only actions without a page commit and preserves newer visits', async () => {
  stubClientGlobals();
  const resultHeader = 'X-VoidPages-Action-Result';
  const resultType = 'application/vnd.void.action-result+json';
  window.location.pathname = '/preview/2';
  window.location.search = '?tab=profile';
  const target = '/preview/2?save&tab=profile';
  const targetId = pageActionTargetId(new URL(target, window.location.origin));
  expect(targetId).toMatch(/^[0-9a-f]{16}$/);
  const payload = (text: string, echo = targetId) =>
    new Response(text, { headers: { 'Content-Type': resultType, [resultHeader]: echo } });
  const applyUpdate = vi.fn();
  const { router } = await createTestRouter({ adapter: { applyUpdate } });
  const { action, setActionRouter } = createActionClient();
  setActionRouter(router);
  const preview = () => action('/preview/[id]?save', { params: { id: '2' } });
  const page = { component: 'home', props: { fresh: true }, errors: null, url: '/next' };
  const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
  vi.stubGlobal('fetch', fetch);

  fetch.mockResolvedValueOnce(payload('[{"result":1},42]'));
  expect(await preview()).toEqual({ ok: true, result: 42, pageData: undefined });
  expect(new Headers(fetch.mock.calls[0][1].headers).get(resultHeader)).toBe(targetId);
  expect(router.url.pathname + router.url.search).toBe('/preview/2?tab=profile');
  expect(window.location.href).toBeUndefined();
  expect(history.pushState).not.toHaveBeenCalled();
  expect(history.replaceState).not.toHaveBeenCalled();
  expect(window.scrollTo).not.toHaveBeenCalled();
  expect(applyUpdate).not.toHaveBeenCalled();

  fetch.mockResolvedValueOnce(payload('{"result":42}'));
  await expect(preview()).rejects.toThrow();
  expect(window.location.href).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(2);

  const pending = controlledPromise<Response>();
  fetch.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(pageJson(page));
  const canceled = preview();
  const rejected = expect(canceled).rejects.toMatchObject({ name: 'AbortError' });
  await router.visit('/next');
  pending.resolve(payload('[{"result":1},42]'));
  await rejected;
  expect(applyUpdate).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls.map(([url, init]) => [url, init.method])).toEqual([
    [target, 'POST'],
    [target, 'POST'],
    [target, 'POST'],
    ['/next', 'GET'],
  ]);

  fetch.mockResolvedValueOnce(pageJson(page));
  const legacy = await preview();
  expect(legacy).toMatchObject({ ok: true, pageData: page });
  if (legacy.ok) {
    expect(legacy.result).toBeUndefined();
  }
  fetch.mockResolvedValueOnce(pageJson(page));
  await submitAction(router, '/next', { method: 'POST' });
  // Every submit asks for a result; the server answers with one only for `reload: false`.
  expect(new Headers(fetch.mock.lastCall?.[1].headers).has(resultHeader)).toBe(true);

  fetch.mockResolvedValueOnce(Response.json({ success: true }));
  await submitIslandAction('/preview/2?save', 'POST', {});
  expect(new Headers(fetch.mock.lastCall?.[1].headers).has(resultHeader)).toBe(false);

  const otherTargetId = pageActionTargetId(new URL('/other?save', window.location.origin));
  fetch.mockResolvedValueOnce(payload('[{"result":1},42]', otherTargetId));
  expect(await preview()).toEqual({
    ok: true,
    pageData: undefined,
  });
  expect(window.location.href).toBe(target);
  const redirected = payload('[{"result":1},42]');
  Object.defineProperties(redirected, {
    redirected: { value: true },
    url: { value: 'http://localhost/preview/3?save' },
  });
  fetch.mockClear();
  fetch.mockResolvedValueOnce(redirected);
  expect(await preview()).toEqual({ ok: true, pageData: undefined });
  expect(window.location.href).toBe('/preview/3?save');
  expect(fetch).toHaveBeenCalledOnce();
});

describe('action() with navigate: false', () => {
  const resultHeader = 'X-VoidPages-Action-Result';
  const resultType = 'application/vnd.void.action-result+json';
  const targetId = pageActionTargetId(new URL('/preview/2?save', 'http://localhost'));
  const answer = (value: number) =>
    new Response(`[{"result":1},${value}]`, {
      headers: { 'Content-Type': resultType, [resultHeader]: targetId },
    });

  async function setup() {
    stubClientGlobals();
    const applyUpdate = vi.fn();
    const { router } = await createTestRouter({ adapter: { applyUpdate } });
    const { action, setActionRouter } = createActionClient();
    setActionRouter(router);
    const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
    vi.stubGlobal('fetch', fetch);
    const save = (data?: Record<string, unknown>) =>
      action('/preview/[id]?save', { params: { id: '2' }, data, navigate: false });
    return { applyUpdate, fetch, router, save };
  }

  it('runs concurrent calls side by side without touching the router', async () => {
    const { applyUpdate, fetch, save } = await setup();
    const first = controlledPromise<Response>();
    const second = controlledPromise<Response>();
    fetch.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const replies = Promise.all([save({ names: 'Ada' }), save({ names: 'Grace' })]);
    second.resolve(answer(2));
    first.resolve(answer(1));

    expect(await replies).toEqual([
      { ok: true, pageData: undefined, result: 1 },
      { ok: true, pageData: undefined, result: 2 },
    ]);
    const sent = new Headers(fetch.mock.calls[0][1].headers);
    expect(sent.get(resultHeader)).toBe(targetId);
    expect(sent.get('Content-Type')).toBe('application/json');
    expect(fetch.mock.calls.map(([, init]) => init.body)).toEqual([
      '{"names":"Ada"}',
      '{"names":"Grace"}',
    ]);
    expect(applyUpdate).not.toHaveBeenCalled();
    expect(history.pushState).not.toHaveBeenCalled();
    expect(history.replaceState).not.toHaveBeenCalled();
    expect(window.location.href).toBeUndefined();
  });

  it('does not abort a plain call when the router navigates', async () => {
    const { fetch, router, save } = await setup();
    const pending = controlledPromise<Response>();
    const page = { component: 'home', props: {}, errors: null, url: '/next' };
    fetch.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(pageJson(page));

    const reply = save();
    await router.visit('/next');
    pending.resolve(answer(7));
    expect(await reply).toEqual({ ok: true, pageData: undefined, result: 7 });
  });

  it('reports validation errors and failed requests like the router does', async () => {
    const { fetch, save } = await setup();

    fetch.mockResolvedValueOnce(
      pageJson({ component: 'home', props: {}, errors: { names: 'Required' }, url: '/' }),
    );
    expect(await save()).toMatchObject({
      ok: false,
      error: { status: 422, body: { errors: { names: 'Required' } } },
    });

    fetch.mockResolvedValueOnce(new Response('Nope', { status: 409 }));
    expect(await save()).toMatchObject({ ok: false, error: { status: 409 } });

    fetch.mockResolvedValueOnce(new Response('Down', { status: 503 }));
    await expect(save()).rejects.toMatchObject({ status: 503 });
  });

  it('ignores a page the action answers with', async () => {
    const { fetch, save } = await setup();
    fetch.mockResolvedValueOnce(pageJson({ component: 'home', props: {}, errors: null, url: '/' }));
    expect(await save()).toEqual({ ok: true, pageData: undefined });
  });

  it.each([303, 307, 308])('does not follow a %i redirect', async (status) => {
    const { fetch, save } = await setup();
    fetch.mockResolvedValueOnce(
      new Response(null, {
        headers: { 'X-VoidPages-Redirect': String(status), Location: '/items/1' },
      }),
    );
    fetch.mockResolvedValue(new Response('Down', { status: 503 }));

    expect(await save({ names: 'Ada' })).toEqual({ ok: true, pageData: undefined });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('does not let the browser follow a plain HTTP redirect', async () => {
    const { fetch, save } = await setup();
    const redirect = Object.defineProperties(new Response(null), {
      type: { value: 'opaqueredirect' },
      status: { value: 0 },
      ok: { value: false },
    });
    fetch.mockResolvedValueOnce(redirect);

    expect(await save({ names: 'Ada' })).toEqual({ ok: true, pageData: undefined });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0][1].redirect).toBe('manual');
  });
});

/** The people page's response for `url`, with the params the server matched. */
function peoplePage(url: string, component = 'people/[username]'): Response {
  const username = /(?:~|\/people\/)([^/?#]+)/.exec(url)?.[1];
  return pageJson({ component, props: {}, url, query: {}, params: username ? { username } : {} });
}

describe('page client prefetch', () => {
  const people: PageDefinition = {
    componentId: 'people/[username]',
    componentPath: 'people/[username].tsx',
    pattern: '/people/:username',
    params: ['username'],
    catchAll: false,
    serverPath: null,
    methods: [],
    prerenderMode: 'auto',
    shouldPrerender: false,
    ssrMode: 'auto',
    renderMode: 'server',
  };
  const source = generateComponentManifest(
    { pages: [people], layouts: [], namedLayouts: [] },
    '/project/pages',
  );
  // oxlint-disable-next-line typescript/no-unsafe-call -- Execute the generated fixture with its test bindings.
  const { matchRoute, __voidMatchRoute } = new Function(
    `${source}\nreturn { matchRoute, __voidMatchRoute };`,
  )() as Pick<VoidRouterConfig, 'matchRoute'> & {
    __voidMatchRoute: Parameters<typeof registerPageMatcher>[0];
  };
  const manifest = { matchRoute };
  // The generated client entry registers the manifest's matcher; it supplies the params.
  beforeEach(() => {
    registerPageMatcher(
      __voidMatchRoute,
      clientRoutingRules({ rewrites: { '/~:username': '/people/:username' } }),
    );
  });
  afterEach(() => {
    registerPageMatcher(() => null, []);
  });

  async function createRouter(prefetch: (args: unknown) => unknown, config: TestRouterConfig = {}) {
    stubClientGlobals();
    const response = { current: null as Promise<Response> | null };
    const fetch = vi.fn(async (url: string) => (await response.current) ?? peoplePage(url));
    vi.stubGlobal('fetch', fetch);
    const pagePrefetch = vi.fn(prefetch);
    const { router } = await createTestRouter({
      components: {
        home: loadComponent,
        'people/[username]': async () => ({ default: {}, prefetch: pagePrefetch }),
      },
      ...manifest,
      routingRules: clientRoutingRules({ rewrites: { '/~:username': '/people/:username' } }),
      ...config,
    });
    return { router, fetch, pagePrefetch, response };
  }

  // Longer than the 1 ms cacheFor some cases use.
  const settle = () =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, 5);
    });

  it('gives each router a distinct scope across its facades and context factory', async () => {
    const factory = vi.fn(() => ({}));
    const config = { prefetchContext: async () => [{ default: factory }] };
    const first = await createRouter(() => {}, config);
    const second = await createRouter(() => {}, config);
    await first.router.visit('/~ada');
    await second.router.visit('/~ada');
    expect(first.router.prefetchScope).not.toBe(second.router.prefetchScope);
    expect(factory).toHaveBeenNthCalledWith(1, { prefetchScope: first.router.prefetchScope });
    expect(factory).toHaveBeenNthCalledWith(2, { prefetchScope: second.router.prefetchScope });
    const facade = createRouterFacade(first.router, () => '/~ada');
    expect(facade.prefetchScope).toBe(first.router.prefetchScope);
    expect(facade.prefetchSignal).toBe(first.router.prefetchSignal);
  });

  it.each([
    [parseCacheFor('2s'), 2000],
    [parseCacheFor(['5s', '1m']), 60_000],
    [parseCacheFor('0s'), 30_000],
  ] as const)(
    'expires abandoned one-shot work and loader data after %j (%ims)',
    async (prefetchDefaultCacheFor, lifetime) => {
      const { router, pagePrefetch, fetch } = await createRouter(() => {}, {
        prefetchDefaultCacheFor,
      });
      vi.useFakeTimers();
      try {
        await router.prefetch('/~ada', { cacheFor: '0s' });
        await router.prefetch('/~grace', { cacheFor: '0s' });
        const { signal } = pagePrefetch.mock.calls[0][0] as { signal: AbortSignal };
        // A background tab may throttle timers. Check both sides of the deadline.
        vi.setSystemTime(Date.now() + lifetime - 1);
        await router.prefetch('/~grace', { cacheFor: '0s' });
        expect(pagePrefetch).toHaveBeenCalledTimes(2);
        expect(fetch).toHaveBeenCalledTimes(2);
        vi.setSystemTime(Date.now() + 1);
        expect(router.isPrefetched('/~grace')).toBe(false);
        await router.prefetch('/~grace', { cacheFor: '0s' });
        expect(pagePrefetch).toHaveBeenCalledTimes(3);
        expect(fetch).toHaveBeenCalledTimes(3);
        await vi.advanceTimersByTimeAsync(lifetime);
        expect(signal.aborted).toBe(true);
      } finally {
        router.flushAll();
        vi.useRealTimers();
      }
    },
  );

  it('renders each page with the signal of its own prefetch', async () => {
    // Adapters render before applyUpdate resolves, so a page reading its signal while it renders
    // reads the one passed here.
    const applyUpdate = vi.fn<ApplyUpdate>();
    const { router, pagePrefetch } = await createRouter(() => {}, { adapter: { applyUpdate } });
    const signalOf = (call: number) =>
      (pagePrefetch.mock.calls[call][0] as { signal: AbortSignal }).signal;
    await router.visit('/~ada');
    expect(applyUpdate.mock.calls[0][3].prefetchSignal).toBe(signalOf(0));
    await router.visit('/~grace');
    expect(applyUpdate.mock.calls[1][3].prefetchSignal).toBe(signalOf(1));
    expect(signalOf(1)).not.toBe(signalOf(0));
  });

  it('shares a signal when the visit import resolves before the hover import', async () => {
    const prefetch = vi.fn();
    const module = { default: {}, prefetch };
    const hover = controlledPromise<typeof module>();
    const load = vi.fn(async () => module).mockImplementationOnce(() => hover.promise);
    const { router } = await createRouter(() => {}, {
      components: { home: loadComponent, 'people/[username]': load },
    });
    const warming = router.prefetch('/~ada');
    await router.visit('/~ada');
    const signal = router.prefetchSignal;
    hover.resolve(module);
    await warming;
    await settle();
    expect(prefetch).toHaveBeenCalledOnce();
    expect(signal).toBe(prefetch.mock.calls[0][0].signal);
  });

  it('hands the one-shot signal to the rendered visit until it leaves', async () => {
    const { router, pagePrefetch } = await createRouter(() => {});
    await router.prefetch('/~ada', { cacheFor: '0s' });
    const { signal } = pagePrefetch.mock.calls[0][0] as { signal: AbortSignal };
    expect(signal.aborted).toBe(false);
    await router.visit('/~ada');
    expect(router.isPrefetched('/~ada')).toBe(false);
    expect(router.prefetchSignal).toBe(signal);
    expect(signal.aborted).toBe(false);
    await router.visit('/~grace');
    expect(signal.aborted).toBe(true);
    expect(router.prefetchSignal).not.toBe(signal);
  });

  it('releases unused work on expiry, replacement, flush and rejection', async () => {
    const signals: Array<AbortSignal> = [];
    const { router } = await createRouter((args) => {
      signals.push((args as { signal: AbortSignal }).signal);
      if (signals.length === 4) {
        throw new Error('offline');
      }
    });
    await router.prefetch('/~ada', { cacheFor: 1 });
    await settle();
    expect(signals[0].aborted).toBe(true);
    await router.prefetch('/~ada');
    Object.assign(window.location, { pathname: '/~ada' });
    await router.refresh();
    expect(signals[1].aborted).toBe(true);
    expect(signals[2].aborted).toBe(false);
    router.flush('/~ada');
    expect(signals[2].aborted).toBe(true);
    await router.prefetch('/~ada');
    await settle();
    expect(signals[3].aborted).toBe(true);
  });

  it.each(['/people/ada?after', '/people/grace?before'])(
    'does not pass the original prefetch to a redirect to %s on the same component',
    async (url) => {
      const { router, response, pagePrefetch } = await createRouter(() => {});
      const redirect = peoplePage(url);
      Object.defineProperties(redirect, {
        redirected: { value: true },
        url: { value: 'http://localhost' + url },
      });
      response.current = Promise.resolve(redirect);
      const page = await router.visit('/people/ada?before', { _prefetchCacheFor: '0s' });
      expect(pagePrefetch).toHaveBeenCalledOnce();
      expect(page).toMatchObject({ url });
      expect(router.prefetchSignal).toBeUndefined();
      const { signal } = pagePrefetch.mock.calls[0][0] as { signal: AbortSignal };
      expect(signal.aborted).toBe(true);
    },
  );

  it('releases an expired prefetch when a pending loader fails', async () => {
    const { router, response, pagePrefetch } = await createRouter(() => {});
    const loader = controlledPromise<Response>();
    response.current = loader.promise;
    const visit = router.visit('/~ada', { _prefetchCacheFor: 1 });
    await settle();
    const { signal } = pagePrefetch.mock.calls[0][0] as { signal: AbortSignal };
    expect(router.isPrefetched('/~ada')).toBe(false);
    expect(signal.aborted).toBe(false);
    loader.resolve(new Response('{', { headers: { 'X-VoidPages': 'true' } }));
    await expect(visit).rejects.toThrow();
    expect(signal.aborted).toBe(true);
  });

  it('exposes the signal before a cold context resolves and skips a rerouted page', async () => {
    const context = controlledPromise<object>();
    const { router, pagePrefetch, response } = await createRouter(() => {}, {
      prefetchContext: async () => [{ default: () => context.promise }],
    });
    await router.visit('/~ada');
    const signal = router.prefetchSignal;
    expect(signal).toBeDefined();
    expect(pagePrefetch).not.toHaveBeenCalled();
    context.resolve({});
    await settle();
    expect(pagePrefetch).toHaveBeenCalledWith(expect.objectContaining({ signal }));
    response.current = Promise.resolve(peoplePage('/~ada'));
    await router.visit('/~grace');
    expect(router.prefetchSignal).toBeUndefined();
    router.flushAll();
    expect(signal?.aborted).toBe(true);
  });

  it('calls the page prefetch once within cacheFor, with the rewritten params', async () => {
    const { router, pagePrefetch } = await createRouter(() => Promise.resolve());

    await router.prefetch('/~ada?tab=posts&tag=a&tag=b');
    await settle();
    expect(pagePrefetch).toHaveBeenCalledOnce();
    expect(pagePrefetch).toHaveBeenCalledWith({
      params: { username: 'ada' },
      query: { tab: 'posts', tag: ['a', 'b'] },
      url: new URL('http://localhost/~ada?tab=posts&tag=a&tag=b'),
      context: {},
      signal: expect.any(AbortSignal),
    });

    await router.prefetch('/~ada?tab=posts&tag=a&tag=b');
    await settle();
    expect(pagePrefetch).toHaveBeenCalledOnce();

    await router.prefetch('/~grace');
    await settle();
    expect(pagePrefetch).toHaveBeenCalledTimes(2);
    expect(pagePrefetch).toHaveBeenLastCalledWith(
      expect.objectContaining({ params: { username: 'grace' } }),
    );
  });

  it('calls it again once cacheFor has passed', async () => {
    const { router, pagePrefetch } = await createRouter(() => Promise.resolve());

    await router.prefetch('/~ada', { cacheFor: 1 });
    await settle();
    await router.prefetch('/~ada', { cacheFor: 1 });
    await settle();

    expect(pagePrefetch).toHaveBeenCalledTimes(2);
  });

  it('calls it as a visit starts, before the page data arrives', async () => {
    const { router, pagePrefetch, response } = await createRouter(() => Promise.resolve());
    const data = controlledPromise<Response>();
    response.current = data.promise;

    const visit = router.visit('/~ada');
    await settle();
    expect(pagePrefetch).toHaveBeenCalledOnce();
    expect(pagePrefetch).toHaveBeenCalledWith(
      expect.objectContaining({ params: { username: 'ada' } }),
    );

    data.resolve(pageJson({ component: 'people/[username]', props: {}, url: '/~ada', query: {} }));
    await visit;
    expect(pagePrefetch).toHaveBeenCalledOnce();
  });

  it('skips the visit call when the URL was prefetched within cacheFor', async () => {
    const { router, pagePrefetch } = await createRouter(() => Promise.resolve());

    await router.prefetch('/~ada');
    await settle();
    await router.visit('/~ada#bio');
    await settle();

    expect(pagePrefetch).toHaveBeenCalledOnce();
  });

  it('retries a rejected call on the next prefetch and keeps the rejection to itself', async () => {
    const { router, pagePrefetch } = await createRouter(() => Promise.reject(new Error('offline')));

    await expect(router.prefetch('/~ada')).resolves.toBeDefined();
    await settle();
    await router.prefetch('/~ada');
    await settle();

    expect(pagePrefetch).toHaveBeenCalledTimes(2);
  });

  it('waits for a pending call within cacheFor instead of starting another', async () => {
    const pending = controlledPromise<void>();
    const { router, pagePrefetch } = await createRouter(() => pending.promise);

    await router.prefetch('/~ada');
    await router.prefetch('/~ada');
    await settle();
    expect(pagePrefetch).toHaveBeenCalledOnce();
    expect(router.isPrefetched('/~ada')).toBe(true);
  });

  it('counts a page as prefetched only once its context is ready and the hook starts', async () => {
    const context = controlledPromise<object>();
    const loading = controlledPromise<void>();
    const { router, pagePrefetch } = await createRouter(() => {}, {
      prefetchContext: async () => [
        {
          default: () => {
            loading.resolve();
            return context.promise;
          },
        },
      ],
    });

    await router.prefetch('/~ada');
    await loading.promise;
    await router.visit('/~ada');
    expect(pagePrefetch).not.toHaveBeenCalled();
    expect(router.isPrefetched('/~ada')).toBe(false);

    context.resolve({});
    await settle();
    expect(pagePrefetch).toHaveBeenCalledOnce();
    expect(router.isPrefetched('/~ada')).toBe(true);
  });

  it.each(['flush', 'flushAll', 'session change'] as const)(
    'discards pending page imports and context factories on %s',
    async (reason) => {
      stubClientGlobals();
      const events = new EventTarget();
      window.addEventListener = events.addEventListener.bind(events);
      vi.stubGlobal('fetch', async (url: string) => peoplePage(url));
      const chunk = controlledPromise<void>();
      const context = controlledPromise<object>();
      const loadingContext = controlledPromise<void>();
      const hook = vi.fn();
      const load = vi
        .fn(async () => ({ default: {}, prefetch: hook }))
        .mockImplementationOnce(async () => {
          await chunk.promise;
          return { default: {}, prefetch: hook };
        });
      const { router } = await createTestRouter({
        ...manifest,
        components: { home: loadComponent, 'people/[username]': load },
        prefetchContext: async () => [
          {
            default: () => {
              loadingContext.resolve();
              return context.promise;
            },
          },
        ],
      });
      const ada = '/people/ada';
      const grace = '/people/grace';
      await router.prefetch(ada);
      await router.prefetch(grace);
      await loadingContext.promise;
      if (reason === 'flush') {
        router.flush(ada);
        router.flush(grace);
      } else if (reason === 'flushAll') {
        router.flushAll();
      } else {
        events.dispatchEvent(new Event('void:session-change'));
      }
      chunk.resolve();
      context.resolve({});
      await settle();
      expect(hook).not.toHaveBeenCalled();
      expect(router.isPrefetched(ada)).toBe(false);
      expect(router.isPrefetched(grace)).toBe(false);

      await router.prefetch(ada);
      await settle();
      expect(hook).toHaveBeenCalledOnce();
      expect(router.isPrefetched(ada)).toBe(true);
    },
  );

  it('lets a call that never settles expire after cacheFor', async () => {
    const { router, pagePrefetch } = await createRouter(() => new Promise<void>(() => {}));

    await router.prefetch('/~ada', { cacheFor: 1 });
    await settle();
    expect(router.isPrefetched('/~ada')).toBe(false);

    await router.prefetch('/~ada', { cacheFor: 1 });
    await settle();
    expect(pagePrefetch).toHaveBeenCalledTimes(2);
  });

  it('ignores URLs on another origin', async () => {
    const { router, fetch, pagePrefetch } = await createRouter(() => Promise.resolve());

    await expect(router.prefetch('https://example.com/people/ada')).resolves.toBeUndefined();
    await settle();

    expect(pagePrefetch).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('lets router.flush() call it again', async () => {
    const { router, pagePrefetch } = await createRouter(() => Promise.resolve());

    await router.prefetch('/~ada');
    await settle();
    router.flush('/~ada');
    await router.prefetch('/~ada');
    await settle();

    expect(pagePrefetch).toHaveBeenCalledTimes(2);
  });

  it('builds the context once, on the first call, from each factory in order', async () => {
    const client = { name: 'data client' };
    const integration = vi.fn(() => ({ client, source: 'integration' }));
    const app = vi.fn(async () => ({ source: 'app' }));
    const prefetchContext = vi.fn(async () => [{ default: integration }, { default: app }]);
    const { router, pagePrefetch } = await createRouter(() => Promise.resolve(), {
      prefetchContext,
    });
    expect(prefetchContext).not.toHaveBeenCalled();

    await router.prefetch('/~ada');
    await router.prefetch('/~grace');
    await settle();

    expect(prefetchContext).toHaveBeenCalledOnce();
    expect(integration).toHaveBeenCalledOnce();
    expect(app).toHaveBeenCalledOnce();
    expect(pagePrefetch.mock.calls.map(([args]) => (args as { context: unknown }).context)).toEqual(
      [
        { client, source: 'app' },
        { client, source: 'app' },
      ],
    );
  });

  it.each([
    ['an import', () => Promise.reject(new Error('chunk failed'))],
    [
      'a factory',
      async () => [
        {
          default: () => {
            throw new Error('not ready');
          },
        },
      ],
    ],
    ['a module without a factory', async () => [{ default: { client: {} } }]],
  ])('retries the context after %s fails, without counting the call', async (_case, failure) => {
    const prefetchContext = vi
      .fn<() => Promise<ReadonlyArray<{ default?: unknown }>>>()
      .mockImplementationOnce(failure)
      .mockImplementation(async () => [{ default: () => ({ ready: true }) }]);
    const { router, pagePrefetch } = await createRouter(() => Promise.resolve(), {
      prefetchContext,
    });

    await router.prefetch('/~ada');
    await settle();
    expect(pagePrefetch).not.toHaveBeenCalled();

    await router.prefetch('/~ada');
    await settle();
    expect(prefetchContext).toHaveBeenCalledTimes(2);
    expect(pagePrefetch).toHaveBeenCalledOnce();
    expect(pagePrefetch).toHaveBeenCalledWith(
      expect.objectContaining({ context: { ready: true } }),
    );
  });

  it('skips pages without a prefetch export and leaves the context unloaded', async () => {
    stubClientGlobals();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => peoplePage(url)),
    );
    const prefetchContext = vi.fn(async () => [{ default: () => ({}) }]);
    const { router } = await createTestRouter({
      components: { home: loadComponent, 'people/[username]': loadComponent },
      ...manifest,
      prefetchContext,
    });

    await router.prefetch('/people/ada');
    await router.visit('/people/ada');
    await settle();

    expect(prefetchContext).not.toHaveBeenCalled();
    expect(router.prefetchSignal).toBeUndefined();
  });

  it('calls it once for every spelling of the same destination', async () => {
    const { router, pagePrefetch } = await createRouter(() => Promise.resolve());

    await router.prefetch('/~ada?tab=posts');
    await router.prefetch('http://localhost/~ada?tab=posts');
    await router.prefetch('/people/ada?tab=posts#bio');
    await router.prefetch(new URL('http://localhost/people/ada?tab=posts'));
    await settle();
    expect(pagePrefetch).toHaveBeenCalledOnce();

    await router.prefetch('/people/ada?tab=likes');
    await settle();
    expect(pagePrefetch).toHaveBeenCalledTimes(2);

    router.flush('/people/ada?tab=posts');
    await router.prefetch('/~ada?tab=posts');
    await settle();
    expect(pagePrefetch).toHaveBeenCalledTimes(3);
  });

  it.each([
    [undefined, 1],
    [1, 2],
  ])("throttles a visit's call by the Link's cacheFor (%s)", async (cacheFor, calls) => {
    const { router, pagePrefetch } = await createRouter(() => Promise.resolve());

    await router.visit('/~ada', cacheFor === undefined ? {} : { _prefetchCacheFor: cacheFor });
    await settle();
    await router.prefetch('/~ada');
    await settle();

    expect(pagePrefetch).toHaveBeenCalledTimes(calls);
  });

  it('calls it again on router.refresh() and keeps the page prefetched', async () => {
    const { router, pagePrefetch, response } = await createRouter(() => Promise.resolve());

    await router.visit('/~ada?tab=posts', { _prefetchCacheFor: '1ms' });
    await settle();
    expect(pagePrefetch).toHaveBeenCalledOnce();
    expect(router.isPrefetched('/~ada?tab=posts')).toBe(false);

    // The test globals don't follow history, so point the location at the page.
    Object.assign(window.location, { pathname: '/~ada', search: '?tab=posts' });
    const data = controlledPromise<Response>();
    response.current = data.promise;
    const refresh = router.refresh();
    await settle();
    expect(pagePrefetch).toHaveBeenCalledTimes(2);
    expect(pagePrefetch).toHaveBeenLastCalledWith(
      expect.objectContaining({ params: { username: 'ada' }, query: { tab: 'posts' } }),
    );
    expect(router.isPrefetched('/~ada?tab=posts')).toBe(true);

    data.resolve(peoplePage('/~ada?tab=posts'));
    await refresh;
    expect(router.isPrefetched('/~ada?tab=posts')).toBe(true);
  });

  it('discards a refresh prefetch superseded by an action', async () => {
    const { router, pagePrefetch } = await createRouter(() => {});
    Object.assign(window.location, { pathname: '/~ada' });

    const refresh = router.refresh();
    const action = router.visit('/~ada', { method: 'post', data: { name: 'Ada' } });
    await Promise.all([refresh, action]);

    expect(router.isPrefetched('/~ada')).toBe(false);
    expect(pagePrefetch).not.toHaveBeenCalled();
  });

  it('keeps an already fresh prefetch visible while a refresh starts', async () => {
    const { router, pagePrefetch } = await createRouter(() => {});
    Object.assign(window.location, { pathname: '/~ada' });
    await router.prefetch('/~ada');
    expect(router.isPrefetched('/~ada')).toBe(true);

    const refresh = router.refresh();
    expect(router.isPrefetched('/~ada')).toBe(true);
    await refresh;
    expect(pagePrefetch).toHaveBeenCalledTimes(2);
  });

  it("doesn't call it for an action, which clears every page prefetch", async () => {
    const { router, pagePrefetch } = await createRouter(() => Promise.resolve());

    await router.prefetch('/~ada');
    await settle();
    expect(router.isPrefetched('/~ada')).toBe(true);

    await router.visit('/~ada', { method: 'post', data: { name: 'Ada' } });
    await settle();
    expect(pagePrefetch).toHaveBeenCalledOnce();
    expect(router.isPrefetched('/~ada')).toBe(false);
  });

  it("doesn't call it again when a Link with cacheFor 0 is clicked after hovering", async () => {
    const { router, pagePrefetch } = await createRouter(() => Promise.resolve());

    // `Link` passes its `cacheFor` to both: the hover's prefetch and the click's visit.
    await router.prefetch('/~ada', { cacheFor: 0 });
    await settle();
    await router.visit('/~ada', { _prefetchCacheFor: 0 });
    await settle();

    expect(pagePrefetch).toHaveBeenCalledOnce();
  });

  it("keeps a prefetch with cacheFor '0s' for the next visit only", async () => {
    const { router, pagePrefetch } = await createRouter(() => Promise.resolve());

    await router.prefetch('/~ada', { cacheFor: '0s' });
    await settle();
    await router.prefetch('/~ada', { cacheFor: '0s' });
    await settle();
    expect(pagePrefetch).toHaveBeenCalledOnce();
    expect(router.isPrefetched('/~ada')).toBe(true);

    await router.visit('/~ada', { _prefetchCacheFor: '0s' });
    await settle();
    expect(pagePrefetch).toHaveBeenCalledOnce();
    expect(router.isPrefetched('/~ada')).toBe(false);

    await router.prefetch('/~ada', { cacheFor: '0s' });
    await settle();
    expect(pagePrefetch).toHaveBeenCalledTimes(2);
  });

  it("calls it on every visit with cacheFor '0s'", async () => {
    const { router, pagePrefetch } = await createRouter(() => Promise.resolve());

    await router.visit('/~ada', { _prefetchCacheFor: '0s' });
    await settle();
    expect(pagePrefetch).toHaveBeenCalledOnce();
    expect(router.isPrefetched('/~ada')).toBe(false);

    await router.visit('/~ada', { _prefetchCacheFor: '0s' });
    await settle();
    expect(pagePrefetch).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])(
    'claims a one-shot entry before its context loads (hover: %s)',
    async (hover) => {
      const context = controlledPromise<object>();
      const { router, pagePrefetch } = await createRouter(() => {}, {
        prefetchContext: async () => [{ default: () => context.promise }],
      });
      if (hover) {
        await router.prefetch('/~ada', { cacheFor: '0s' });
      }
      await router.visit('/~ada', { _prefetchCacheFor: '0s' });
      const first = router.prefetchSignal;
      expect(first).toBeDefined();
      await router.visit('/~ada', { _prefetchCacheFor: '0s' });
      const second = router.prefetchSignal;
      expect(second).not.toBe(first);
      expect(first?.aborted).toBe(true);
      context.resolve({});
      await settle();
      expect(pagePrefetch).toHaveBeenCalledOnce();
      expect(pagePrefetch).toHaveBeenCalledWith(expect.objectContaining({ signal: second }));
    },
  );

  it.each(['0s', '1ms'])(
    'releases a departed visit while its context is pending (%s)',
    async (cacheFor) => {
      const context = controlledPromise<object>();
      const { router, pagePrefetch } = await createRouter(() => {}, {
        prefetchContext: async () => [{ default: () => context.promise }],
      });
      await router.visit('/~ada', { _prefetchCacheFor: cacheFor });
      const first = router.prefetchSignal;
      await router.visit('/~grace');
      await settle();
      expect(first?.aborted).toBe(true);
      context.resolve({});
      await settle();
      expect(pagePrefetch).toHaveBeenCalledOnce();
    },
  );

  it("lets a visit use up a pending prefetch with cacheFor '0s'", async () => {
    const call = controlledPromise<void>();
    const { router, pagePrefetch } = await createRouter(() => call.promise);

    await router.prefetch('/~ada', { cacheFor: '0s' });
    await settle();
    expect(router.isPrefetched('/~ada')).toBe(true);
    await router.visit('/~ada');
    await settle();
    expect(pagePrefetch).toHaveBeenCalledOnce();
    expect(router.isPrefetched('/~ada')).toBe(false);
  });

  it('visits with the edited hook after a one-shot hover prefetch', async () => {
    const edited = { default: {}, prefetch: vi.fn() };
    const hot: { module?: typeof edited } = {};
    const { router, pagePrefetch } = await createRouter(() => {}, {
      hotPageModule: () => hot.module,
    });
    await router.prefetch('/~ada', { cacheFor: '0s' });
    await settle();
    expect(pagePrefetch).toHaveBeenCalledOnce();

    hot.module = edited;
    await router.visit('/~ada');
    expect(edited.prefetch).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    'uses an edit while context loads (visit after edit: %s)',
    async (visit) => {
      const edited = { default: {}, prefetch: vi.fn() };
      const hot: { module?: typeof edited } = {};
      const context = controlledPromise<object>();
      const loading = controlledPromise<void>();
      const { router, pagePrefetch } = await createRouter(() => {}, {
        hotPageModule: () => hot.module,
        prefetchContext: async () => [
          {
            default: () => {
              loading.resolve();
              return context.promise;
            },
          },
        ],
      });
      await router.prefetch('/~ada');
      await loading.promise;
      hot.module = edited;
      if (visit) {
        await router.visit('/~ada');
      }
      context.resolve({});
      await settle();
      expect(pagePrefetch).not.toHaveBeenCalled();
      expect(edited.prefetch).toHaveBeenCalledOnce();
      expect(router.isPrefetched('/~ada')).toBe(true);
    },
  );

  it('calls the newest prefetch after a hot update, even within cacheFor', async () => {
    const hot: { module?: { default: unknown; prefetch: unknown } } = {};
    const { router, pagePrefetch } = await createRouter(() => Promise.resolve(), {
      hotPageModule: (id) => (id === 'people/[username]' ? hot.module : undefined),
    });
    await router.prefetch('/~ada');
    await settle();
    expect(pagePrefetch).toHaveBeenCalledOnce();
    expect(router.isPrefetched('/~ada')).toBe(true);

    const edited = vi.fn(() => Promise.resolve());
    hot.module = { default: {}, prefetch: edited };
    expect(router.isPrefetched('/~ada')).toBe(false);
    await router.prefetch('/~ada');
    await settle();
    expect(pagePrefetch).toHaveBeenCalledOnce();
    expect(edited).toHaveBeenCalledOnce();
    expect(router.isPrefetched('/~ada')).toBe(true);
  });
});

describe('router.isPrefetched()', () => {
  const people: PageDefinition = {
    componentId: 'people/[username]',
    componentPath: 'people/[username].tsx',
    pattern: '/people/:username',
    params: ['username'],
    catchAll: false,
    serverPath: null,
    methods: [],
    prerenderMode: 'auto',
    shouldPrerender: false,
    ssrMode: 'auto',
    renderMode: 'server',
  };
  const source = generateComponentManifest(
    { pages: [people], layouts: [], namedLayouts: [] },
    '/project/pages',
  );
  // oxlint-disable-next-line typescript/no-unsafe-call -- Execute the generated fixture with its test bindings.
  const { matchRoute, __voidMatchRoute } = new Function(
    `${source}\nreturn { matchRoute, __voidMatchRoute };`,
  )() as Pick<VoidRouterConfig, 'matchRoute'> & {
    __voidMatchRoute: Parameters<typeof registerPageMatcher>[0];
  };
  const manifest = { matchRoute };
  // The generated client entry registers the manifest's matcher; it supplies the params.
  beforeEach(() => {
    registerPageMatcher(
      __voidMatchRoute,
      clientRoutingRules({ rewrites: { '/~:username': '/people/:username' } }),
    );
  });
  afterEach(() => {
    registerPageMatcher(() => null, []);
  });

  async function createRouter(page: Record<string, unknown>, chunk?: Promise<void>) {
    stubClientGlobals();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => peoplePage(url)),
    );
    const { router } = await createTestRouter({
      components: {
        home: loadComponent,
        'people/[username]': async () => {
          await chunk;
          return { default: {}, ...page };
        },
      },
      ...manifest,
      routingRules: clientRoutingRules({ rewrites: { '/~:username': '/people/:username' } }),
    });
    return router;
  }

  const settle = () =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, 5);
    });

  it('is true while the page prefetch is running', async () => {
    const call = controlledPromise<void>();
    const router = await createRouter({ prefetch: () => call.promise });

    expect(router.isPrefetched('/~ada')).toBe(false);
    await router.prefetch('/~ada');
    await settle();
    expect(router.isPrefetched('/~ada')).toBe(true);

    call.resolve();
    await settle();
    expect(router.isPrefetched('/~ada')).toBe(true);
  });

  it('consumes a one-shot prefetch when the link is clicked before its chunk arrives', async () => {
    const chunk = controlledPromise<void>();
    const prefetch = vi.fn();
    const router = await createRouter({ prefetch }, chunk.promise);

    await router.prefetch('/~ada', { cacheFor: '0s' });
    const visit = router.visit('/~ada', { _prefetchCacheFor: '0s' });
    chunk.resolve();
    await visit;
    expect(prefetch).toHaveBeenCalledOnce();
    expect(router.isPrefetched('/~ada')).toBe(false);

    await router.visit('/~ada', { _prefetchCacheFor: '0s' });
    expect(prefetch).toHaveBeenCalledTimes(2);
  });

  it('is true after a visit starts the page prefetch', async () => {
    const router = await createRouter({ prefetch: () => Promise.resolve() });

    await router.visit('/~ada');
    expect(router.isPrefetched('/~ada')).toBe(true);
  });

  it("is false while the page's code is still loading", async () => {
    const chunk = controlledPromise<void>();
    const router = await createRouter({ prefetch: () => Promise.resolve() }, chunk.promise);

    const visit = router.visit('/~ada');
    await settle();
    // The page data has arrived, but `prefetch` hasn't been called yet.
    expect(router.isPrefetched('/~ada')).toBe(false);

    chunk.resolve();
    await visit;
    expect(router.isPrefetched('/~ada')).toBe(true);
  });

  it('is false after the page prefetch rejects', async () => {
    const router = await createRouter({ prefetch: () => Promise.reject(new Error('offline')) });

    await router.prefetch('/~ada');
    await settle();
    expect(router.isPrefetched('/~ada')).toBe(false);
  });

  it('is false once cacheFor has passed', async () => {
    const router = await createRouter({ prefetch: () => Promise.resolve() });

    await router.prefetch('/~ada', { cacheFor: 1 });
    await settle();
    expect(router.isPrefetched('/~ada')).toBe(false);
  });

  it('is false for a page without a prefetch export', async () => {
    const router = await createRouter({});

    await router.prefetch('/~ada');
    await router.visit('/~ada');
    await settle();
    expect(router.isPrefetched('/~ada')).toBe(false);
  });

  it('gives every spelling of a destination the same answer', async () => {
    const router = await createRouter({ prefetch: () => Promise.resolve() });

    await router.prefetch('/people/ada?tab=posts');
    await settle();

    for (const href of [
      '/~ada?tab=posts',
      '~ada?tab=posts',
      'http://localhost/~ada?tab=posts#bio',
      '/people/ada?tab=posts',
    ]) {
      expect(router.isPrefetched(href), href).toBe(true);
    }
    for (const href of [
      '/~ada',
      '/~ada?tab=likes',
      '/~grace?tab=posts',
      'https://example.com/~ada?tab=posts',
    ]) {
      expect(router.isPrefetched(href), href).toBe(false);
    }

    router.flush('/~ada?tab=posts');
    expect(router.isPrefetched('/people/ada?tab=posts')).toBe(false);
  });

  it('is false once the response renders another page than the one prefetched', async () => {
    const router = await createRouter({ prefetch: () => Promise.resolve() });
    // Middleware rewrites /~ada to the home page, which the browser can't know.
    const rewritten = { current: true };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        peoplePage(url, rewritten.current ? 'home' : 'people/[username]'),
      ),
    );

    await router.prefetch('/~ada');
    await settle();
    expect(router.isPrefetched('/~ada')).toBe(true);

    await router.visit('/~ada');
    expect(router.isPrefetched('/~ada')).toBe(false);
    expect(router.isPrefetched('/people/ada')).toBe(false);

    // The next response that renders the matched page counts again.
    rewritten.current = false;
    router.flush('/~ada');
    await router.prefetch('/~ada');
    await settle();
    await router.visit('/~ada');
    expect(router.isPrefetched('/~ada')).toBe(true);
  });

  it('checks the page that renders after a redirect', async () => {
    const router = await createRouter({ prefetch: () => Promise.resolve() });
    await router.prefetch('/people/grace');
    await settle();
    // /people/ada redirects to /people/grace, which middleware renders as the home page.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const response = peoplePage('/people/grace', 'home');
        Object.defineProperties(response, {
          redirected: { value: true },
          url: { value: 'http://localhost/people/grace' },
        });
        return response;
      }),
    );

    await router.visit('/people/ada');
    expect(router.isPrefetched('/people/grace')).toBe(false);
  });

  it('is false when the response renders the page with other params', async () => {
    const router = await createRouter({ prefetch: () => Promise.resolve() });
    // Middleware rewrites /~me to the signed-in user's page.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => peoplePage('/people/ada')),
    );
    await router.prefetch('/~me');
    await settle();
    expect(router.isPrefetched('/~me')).toBe(true);

    await router.visit('/~me');
    expect(router.isPrefetched('/~me')).toBe(false);
  });

  it('keeps the first page load mark when the prefetches are flushed', async () => {
    stubClientGlobals();
    // The server rendered /~ada as the home page.
    Object.assign(window.location, { pathname: '/~ada' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => peoplePage(url)),
    );
    const { router } = await createTestRouter({
      components: {
        home: loadComponent,
        'people/[username]': async () => ({ default: {}, prefetch: () => Promise.resolve() }),
      },
      ...manifest,
      routingRules: clientRoutingRules({ rewrites: { '/~:username': '/people/:username' } }),
    });

    // Only a response that renders the matched page clears the mark.
    router.flushAll();
    await router.prefetch('/~ada');
    await settle();
    expect(router.isPrefetched('/~ada')).toBe(false);
  });

  it('is false during SSR', () => {
    expect(createSsrRouter('/~ada').isPrefetched('/~ada')).toBe(false);
  });
});

describe('page clientProps', () => {
  type PageModule = { default: unknown; [key: string]: unknown };
  const people: PageDefinition = {
    componentId: 'people/[username]',
    componentPath: 'people/[username].tsx',
    pattern: '/people/:username',
    params: ['username'],
    catchAll: false,
    serverPath: null,
    methods: [],
    prerenderMode: 'auto',
    shouldPrerender: false,
    ssrMode: 'auto',
    renderMode: 'server',
    clientProps: true,
  };
  const source = generateComponentManifest(
    { pages: [people], layouts: [], namedLayouts: [] },
    '/project/pages',
  );
  // oxlint-disable-next-line typescript/no-unsafe-call -- Execute the generated fixture with its test bindings.
  const { __voidMatchRoute, ...manifest } = new Function(
    `${source}\nreturn { routeMeta, matchRoute, __voidMatchRoute };`,
  )() as Pick<VoidRouterConfig, 'routeMeta' | 'matchRoute'> & {
    __voidMatchRoute: Parameters<typeof registerPageMatcher>[0];
  };
  // The generated client entry registers the manifest's matcher; it supplies the params.
  beforeEach(() => {
    registerPageMatcher(
      __voidMatchRoute,
      clientRoutingRules({ rewrites: { '/~:username': '/people/:username' } }),
    );
  });
  afterEach(() => {
    registerPageMatcher(() => null, []);
  });

  const initialPage = {
    component: 'home',
    props: {},
    shared: { user: 'ada' },
    url: '/',
    errors: null,
    head: { title: 'Home | Site', titleTemplate: '%s | Site' },
    defaultHead: { title: 'Site', titleTemplate: '%s | Site' },
  };

  async function createRouter(
    module: PageModule | (() => Promise<PageModule>),
    config: TestRouterConfig = {},
  ) {
    const documentStub = stubClientGlobals();
    documentStub.getElementById.mockImplementation((id: string) =>
      id === '__VOID_PAGE_DATA__'
        ? { textContent: serializePageData(initialPage) }
        : id === 'app'
          ? { getAttribute: vi.fn((): string | null => null) }
          : null,
    );
    const fetch = vi.fn(async (url: string) =>
      pageJson({
        component: 'people/[username]',
        props: { from: 'loader' },
        shared: { user: 'grace' },
        url,
        errors: null,
        head: { title: 'Loader' },
      }),
    );
    vi.stubGlobal('fetch', fetch);
    const applyUpdate = vi.fn();
    const onDeferredUpdate = vi.fn();
    const { router } = await createTestRouter({
      components: {
        home: loadComponent,
        'people/[username]': typeof module === 'function' ? module : async () => module,
      },
      ...manifest,
      routingRules: clientRoutingRules({ rewrites: { '/~:username': '/people/:username' } }),
      ...config,
      adapter: { applyUpdate, onDeferredUpdate, ...config.adapter },
    });
    return { router, fetch, applyUpdate, onDeferredUpdate };
  }

  it('records the export in the client route metadata', () => {
    expect(manifest.routeMeta).toEqual({ 'people/[username]': { clientProps: true } });
  });

  it('renders a client navigation from clientProps without requesting page data', async () => {
    const clientProps = vi.fn(({ params }: { params: { username: string } }) => ({
      username: params.username,
    }));
    const { router, fetch, applyUpdate } = await createRouter({ default: {}, clientProps });

    await router.visit('/~ada?tab=posts#bio');

    expect(fetch).not.toHaveBeenCalled();
    expect(clientProps).toHaveBeenCalledWith({
      params: { username: 'ada' },
      query: { tab: 'posts' },
      url: new URL('http://localhost/~ada?tab=posts'),
    });
    expect(applyUpdate.mock.calls[0][0]).toEqual({
      component: 'people/[username]',
      props: { username: 'ada' },
      params: { username: 'ada' },
      query: { tab: 'posts' },
      // The last server answer's shared data and its head without the page's own.
      shared: { user: 'ada' },
      url: '/~ada?tab=posts',
      errors: null,
      head: { title: 'Site', titleTemplate: '%s | Site' },
    });
    expect(history.pushState).toHaveBeenCalledWith(expect.anything(), '', '/~ada?tab=posts#bio');
  });

  it('keeps the shared data and default head of the latest server answer', async () => {
    let fromServer = true;
    const { router, applyUpdate } = await createRouter({
      default: {},
      clientProps: () => (fromServer ? undefined : { username: 'x' }),
    });

    await router.visit('/~grace');
    fromServer = false;
    await router.visit('/~ada');

    expect(applyUpdate.mock.calls[1][0]).toMatchObject({
      shared: { user: 'grace' },
      head: { title: 'Loader' },
    });
  });

  it('asks the server after a sign-in or sign-out until a page from the new session commits', async () => {
    const clientProps = vi.fn(() => ({ username: 'x' }));
    const { router, fetch, applyUpdate } = await createRouter({ default: {}, clientProps });
    const sessionChanged = vi
      .mocked(window.addEventListener)
      .mock.calls.find(([type]) => (type as string) === 'void:session-change')?.[1] as () => void;

    sessionChanged();
    await router.visit('/~grace');
    // Middleware ran for the new session, and its shared data reached the page.
    expect(fetch).toHaveBeenCalledOnce();
    expect(applyUpdate.mock.calls[0][0].shared).toEqual({ user: 'grace' });

    await router.visit('/~ada');
    expect(fetch).toHaveBeenCalledOnce();
    expect(applyUpdate.mock.calls[1][0]).toMatchObject({
      props: { username: 'x' },
      shared: { user: 'grace' },
    });
  });

  it('runs the loader when clientProps returns undefined', async () => {
    const { router, fetch, applyUpdate } = await createRouter({
      default: {},
      clientProps: () => undefined,
    });

    await router.visit('/~ada');

    expect(fetch).toHaveBeenCalledOnce();
    expect(applyUpdate.mock.calls[0][0].props).toEqual({ from: 'loader' });
  });

  it('runs the loader on router.refresh()', async () => {
    const clientProps = vi.fn(() => ({ username: 'ada' }));
    const { router, fetch } = await createRouter({ default: {}, clientProps });

    await router.visit('/~ada');
    vi.mocked(window.location).pathname = '/~ada';
    await router.refresh();

    expect(clientProps).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('recovers from a newer deployment whose chunks this tab cannot load', async () => {
    stubPageBuild('build-1');
    const { router, fetch, applyUpdate } = await createRouter(async () => {
      throw new TypeError('Failed to fetch dynamically imported module');
    });
    fetch.mockImplementation(async () =>
      Response.json(
        { component: 'people/[username]', props: {}, url: '/~ada', errors: null },
        { headers: { 'X-VoidPages': 'true', 'X-VoidPages-Build': 'build-2' } },
      ),
    );

    await router.visit('/~ada');

    // The page-data request finds the new build and spends the one reload on it.
    expect(fetch).toHaveBeenCalledOnce();
    expect(window.location.href).toBe('/~ada');
    expect(applyUpdate).not.toHaveBeenCalled();
  });

  it('requests page data when the module has no clientProps', async () => {
    const { router, fetch } = await createRouter({ default: {} });

    await router.visit('/~ada');

    expect(fetch).toHaveBeenCalledOnce();
  });

  it('fails the visit when clientProps throws and no error page can render it', async () => {
    const prefetch = vi.fn((_args: { signal: AbortSignal }) => {});
    const { router, fetch } = await createRouter({
      default: {},
      prefetch,
      clientProps: () => {
        throw new Error('broken');
      },
    });

    await expect(router.visit('/~ada', { _prefetchCacheFor: '0s' })).rejects.toThrow('broken');
    expect(fetch).not.toHaveBeenCalled();
    expect(prefetch.mock.calls[0][0].signal.aborted).toBe(true);
  });

  it('turns a returned promise into a deferred prop', async () => {
    const posts = controlledPromise<Array<string>>();
    const failing = controlledPromise<never>();
    const deferred = { pending: true };
    const { router, applyUpdate, onDeferredUpdate } = await createRouter(
      {
        default: {},
        clientProps: () => ({ username: 'ada', posts: posts.promise, extra: failing.promise }),
      },
      {
        adapter: {
          createDeferred: () => deferred,
          isLoading: (ref) => ref === deferred,
          resolveDeferred: (_ref, value) => ({ value }),
          rejectDeferred: (_ref, error) => ({ error }),
        },
      },
    );

    await router.visit('/~ada');
    expect(applyUpdate.mock.calls[0][0]).toMatchObject({
      props: { username: 'ada', posts: deferred, extra: deferred },
      deferredKeys: { posts: 'posts', extra: 'extra' },
    });

    posts.resolve(['hello']);
    failing.reject(new Error('offline'));
    await expect
      .poll(() => onDeferredUpdate.mock.lastCall?.[0] as unknown)
      .toMatchObject({ posts: { value: ['hello'] }, extra: { error: 'offline' } });
  });

  it('delivers a deferred prop that settles before the commit only after it', async () => {
    const events: Array<string> = [];
    const { router } = await createRouter(
      { default: {}, clientProps: () => ({ username: 'ada', visits: Promise.resolve(2) }) },
      {
        adapter: {
          applyUpdate: async () => {
            // The promise settles while the page is being applied.
            await new Promise((resolve) => {
              setTimeout(resolve, 5);
            });
            events.push('applied');
          },
          onDeferredUpdate: (props) => events.push(`update ${JSON.stringify(props.visits)}`),
          createDeferred: () => ({ pending: true }),
          isLoading: (ref) => (ref as { pending?: boolean }).pending === true,
          resolveDeferred: (_ref, value) => ({ value }),
        },
      },
    );

    await router.visit('/~ada');

    expect(events).toEqual(['applied', 'update {"value":2}']);
  });

  it('prefetches the page code and its client prefetch, but no page data', async () => {
    const prefetch = vi.fn(async () => {});
    const { router, fetch } = await createRouter({
      default: {},
      prefetch,
      clientProps: () => ({ username: 'ada' }),
    });

    await router.prefetch('/~ada');
    await expect.poll(() => prefetch.mock.calls.length).toBe(1);
    await router.visit('/~ada');

    expect(fetch).not.toHaveBeenCalled();
    expect(prefetch).toHaveBeenCalledOnce();
  });

  describe('with a prefetch that warms the cache clientProps reads', () => {
    async function setup() {
      const calls: Array<string> = [];
      const cache = new Set<string>();
      const router = await createRouter(
        {
          default: {},
          prefetch: ({ params }: { params: { username: string } }) => {
            calls.push(`prefetch ${params.username}`);
            cache.add(params.username);
            return new Promise(() => {});
          },
          clientProps: ({ params }: { params: { username: string } }) => {
            const warm = cache.has(params.username);
            calls.push(`clientProps ${params.username} ${warm ? 'warm' : 'cold'}`);
            return warm ? { username: params.username } : undefined;
          },
        },
        {
          // A context module that takes a moment to import, as a code-split one does.
          prefetchContext: () =>
            new Promise((resolve) => {
              setTimeout(() => resolve([{ default: () => ({}) }]), 5);
            }),
        },
      );
      // Until the context has loaded once, nothing waits for `prefetch`: it may never load.
      await router.router.prefetch('/~warmup');
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
      calls.length = 0;
      router.fetch.mockClear();
      return { ...router, calls };
    }

    it('calls prefetch first on a cold hover, so no page data is needed', async () => {
      const { router, fetch, calls } = await setup();

      await router.prefetch('/~grace');

      expect(calls).toEqual(['prefetch grace', 'clientProps grace warm']);
      expect(fetch).not.toHaveBeenCalled();
    });

    it('calls prefetch first on a cold click, so the page renders from clientProps', async () => {
      const { router, fetch, calls, applyUpdate } = await setup();

      await router.visit('/~grace');

      expect(calls).toEqual(['prefetch grace', 'clientProps grace warm']);
      expect(fetch).not.toHaveBeenCalled();
      expect(applyUpdate.mock.calls[0][0].props).toEqual({ username: 'grace' });
    });

    it('does not wait for a recent prefetch to settle before a click', async () => {
      const { router, fetch, calls } = await setup();

      await router.prefetch('/~grace');
      await router.visit('/~grace');

      expect(calls).toEqual(['prefetch grace', 'clientProps grace warm', 'clientProps grace warm']);
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  describe('with a prefetch context that never loads', () => {
    const hung = { prefetchContext: () => new Promise<never>(() => {}) };

    it('renders from clientProps', async () => {
      const { router, fetch, applyUpdate } = await createRouter(
        { default: {}, prefetch: vi.fn(), clientProps: () => ({ username: 'x' }) },
        hung,
      );

      await router.visit('/~ada');

      expect(fetch).not.toHaveBeenCalled();
      expect(applyUpdate).toHaveBeenCalledOnce();
    });

    it('requests page data for a URL clientProps leaves to the loader', async () => {
      const { router, fetch, applyUpdate } = await createRouter(
        { default: {}, prefetch: vi.fn(), clientProps: () => undefined },
        hung,
      );

      await router.visit('/~ada');

      expect(fetch).toHaveBeenCalledOnce();
      expect(applyUpdate).toHaveBeenCalledOnce();
    });

    it('prefetches page data on a hover', async () => {
      const { router, fetch } = await createRouter(
        { default: {}, prefetch: vi.fn(), clientProps: () => undefined },
        hung,
      );

      await router.prefetch('/~ada');

      expect(fetch).toHaveBeenCalledOnce();
    });
  });

  it('counts the page prefetch again once clientProps renders the page', async () => {
    let fromServer = true;
    const { router } = await createRouter({
      default: {},
      prefetch: () => Promise.resolve(),
      clientProps: () => (fromServer ? undefined : { username: 'x' }),
    });
    // Middleware renders the home page for /~ada this time.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => pageJson({ component: 'home', props: {}, url, errors: null })),
    );

    await router.visit('/~ada');
    expect(router.isPrefetched('/~ada')).toBe(false);

    fromServer = false;
    await router.visit('/~ada');
    expect(router.isPrefetched('/~ada')).toBe(true);
  });

  it('prefetches page data for a URL that clientProps leaves to the loader', async () => {
    const { router, fetch } = await createRouter({
      default: {},
      clientProps: ({ params }: { params: { username: string } }) =>
        params.username === 'loader' ? undefined : { username: params.username },
    });

    await router.prefetch('/~ada');
    await router.prefetch('/~loader');
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0][0]).toBe('/~loader');

    // The visit uses the prefetched response.
    await router.visit('/~loader');
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('loads fresh shared data if the session changes while a clientProps page imports', async () => {
    const chunk = controlledPromise<void>();
    const importing = controlledPromise<void>();
    const clientProps = vi.fn(() => ({ username: 'client' }));
    const { router, fetch, applyUpdate } = await createRouter(async () => {
      importing.resolve();
      await chunk.promise;
      return { default: {}, clientProps };
    });
    const sessionChanged = vi
      .mocked(window.addEventListener)
      .mock.calls.find(([type]) => (type as string) === 'void:session-change')?.[1] as () => void;

    const visit = router.visit('/~ada');
    await importing.promise;
    sessionChanged();
    chunk.resolve();
    await visit;
    expect(fetch).toHaveBeenCalledOnce();
    expect(clientProps).not.toHaveBeenCalled();
    expect(applyUpdate.mock.calls[0][0].shared).toEqual({ user: 'grace' });

    await router.visit('/~grace');
    expect(fetch).toHaveBeenCalledOnce();
    expect(clientProps).toHaveBeenCalledOnce();
  });

  it('prefetches page data after a sign-in or sign-out', async () => {
    const { router, fetch } = await createRouter({
      default: {},
      clientProps: () => ({ username: 'x' }),
    });
    const sessionChanged = vi
      .mocked(window.addEventListener)
      .mock.calls.find(([type]) => (type as string) === 'void:session-change')?.[1] as () => void;

    sessionChanged();
    await router.prefetch('/~ada');

    expect(fetch).toHaveBeenCalledOnce();
  });

  it('requests page data for a URL only middleware could route to the page', async () => {
    const clientProps = vi.fn(() => ({ username: 'ada' }));
    const { router, fetch } = await createRouter({ default: {}, clientProps });

    // No static rule maps /u/ada, so the client router cannot match it.
    await router.visit('/u/ada');

    expect(clientProps).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledOnce();
  });
});

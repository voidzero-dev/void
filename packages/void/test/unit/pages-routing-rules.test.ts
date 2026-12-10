import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { convertRedirectsConfig, convertRewritesConfig } from '../../src/config.ts';
import { createVoidRouter } from '../../src/pages/client.ts';
import { generateComponentManifest } from '../../src/pages/manifest.ts';
import { parseCacheFor } from '../../src/pages/prefetch.ts';
import { resolveRoutingRules } from '../../src/pages/routing-rules.ts';
import type { ClientRoutingRule } from '../../src/pages/routing-rules.ts';
import type { PageDefinition } from '../../src/pages/types.ts';
import { createRoutingRuntime } from '../../src/runtime/routing/index.ts';

function definePage(componentId: string, pattern: string): PageDefinition {
  return {
    pattern,
    params: [],
    catchAll: false,
    componentPath: `${componentId}.tsx`,
    serverPath: null,
    methods: [],
    componentId,
    ssrMode: 'auto',
    prerenderMode: 'auto',
    renderMode: 'server',
    shouldPrerender: false,
  };
}

const PAGES = [
  definePage('index', '/'),
  definePage('about', '/about'),
  definePage('people/[username]', '/people/:username'),
];

/** The generated client manifest's `matchRoute` for `PAGES`. */
function generatedMatchRoute(): (path: string) => string | null {
  const source = generateComponentManifest(
    { pages: PAGES, layouts: [], namedLayouts: [] },
    '/project/pages',
  );
  // oxlint-disable-next-line typescript/no-unsafe-call -- Execute the generated fixture with its test bindings.
  return new Function(`${source}\nreturn matchRoute;`)() as (path: string) => string | null;
}

/** The client rules for `void.config.ts` routing, as the pages plugin emits them. */
function rulesFor(routing: {
  redirects?: Record<string, string>;
  rewrites?: Record<string, string>;
}): Array<ClientRoutingRule> {
  return [
    ...(convertRedirectsConfig(routing.redirects) ?? []).map(({ source, host }) => ({
      source,
      destination: null,
      ...(host && { host }),
    })),
    ...(convertRewritesConfig(routing.rewrites) ?? []).map(({ source, destination, host }) => ({
      source,
      destination,
      ...(host && { host }),
    })),
  ];
}

function stubClientGlobals(origin: string) {
  vi.stubGlobal('document', {
    getElementById: (id: string) =>
      id === '__VOID_PAGE_DATA__'
        ? { textContent: JSON.stringify({ component: 'index', props: {} }) }
        : id === 'app'
          ? { getAttribute: () => null }
          : null,
    head: { appendChild: vi.fn(), querySelector: () => null, querySelectorAll: () => [] },
    querySelector: () => null,
  });
  vi.stubGlobal('window', {
    addEventListener: vi.fn(),
    location: { origin, pathname: '/', search: '', hash: '' },
    scrollX: 0,
    scrollY: 0,
    scrollTo: vi.fn(),
  });
  vi.stubGlobal('history', { pushState: vi.fn(), replaceState: vi.fn() });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0);
    return 0;
  });
}

async function createRouter(routingRules: Array<ClientRoutingRule>, origin = 'http://localhost') {
  stubClientGlobals(origin);
  const fetch = vi.fn(async (url: string) =>
    Response.json(
      { component: 'people/[username]', props: {}, url, query: {} },
      { headers: { 'X-VoidPages': 'true' } },
    ),
  );
  vi.stubGlobal('fetch', fetch);
  const loaders = Object.fromEntries(
    PAGES.map((page) => [page.componentId, vi.fn(async () => ({ default: {} }))]),
  );
  const { router } = await createVoidRouter({
    components: loaders,
    layoutTree: {},
    routeMeta: {},
    matchRoute: generatedMatchRoute(),
    routingRules,
    viewTransitions: false,
    prefetchHoverDelay: 75,
    prefetchDefaultCacheFor: parseCacheFor('30s'),
    adapter: {
      applyUpdate: vi.fn(),
      createDeferred: () => ({}),
      isLoading: () => false,
      resolveDeferred: (_ref, value) => value,
      rejectDeferred: (_ref, error) => error,
    },
  });
  return { router, fetch, loaders };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('static routing rules in the client router', () => {
  const profiles = rulesFor({ rewrites: { '/~:username': '/people/:username' } });

  it('prefetches the destination page of a rewritten URL', async () => {
    const { router, fetch, loaders } = await createRouter(profiles);

    await router.prefetch('/~ada');

    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0][0]).toBe('/~ada');
    expect(loaders['people/[username]']).toHaveBeenCalledOnce();
  });

  it('reuses the prefetch when the rewritten URL is visited', async () => {
    const { router, fetch } = await createRouter(profiles);

    await router.prefetch('/~ada');
    expect(fetch).toHaveBeenCalledOnce();
    await router.visit('/~ada');

    expect(fetch).toHaveBeenCalledOnce();
    expect(history.pushState).toHaveBeenCalledWith(expect.anything(), '', '/~ada');
  });

  it('starts loading the destination page alongside the data on a visit', async () => {
    const { router, fetch, loaders } = await createRouter(profiles);
    let loadedBeforeData = false;
    fetch.mockImplementationOnce(async (url: string) => {
      loadedBeforeData = loaders['people/[username]'].mock.calls.length > 0;
      return Response.json(
        { component: 'people/[username]', props: {}, url, query: {} },
        { headers: { 'X-VoidPages': 'true' } },
      );
    });

    await router.visit('/~ada');

    expect(loadedBeforeData).toBe(true);
  });

  it.each([
    ['an asset', { '/logo': '/logo.svg' }, '/logo'],
    ['an API route', { '/~:username': '/api/users/:username' }, '/~ada'],
  ])('does not prefetch a rewrite to %s', async (_kind, rewrites, url) => {
    const { router, fetch } = await createRouter(rulesFor({ rewrites }));

    await router.prefetch(url);

    expect(fetch).not.toHaveBeenCalled();
  });

  it('applies a rewrite whose source is also a page path, as the server does', async () => {
    const { router, loaders } = await createRouter(
      rulesFor({ rewrites: { '/about': '/people/about' } }),
    );

    await router.prefetch('/about');

    expect(loaders['people/[username]']).toHaveBeenCalledOnce();
    expect(loaders.about).not.toHaveBeenCalled();
  });

  it('does not prefetch a URL a redirect answers before a rewrite', async () => {
    const { router, fetch } = await createRouter(
      rulesFor({
        redirects: { '/~admin': '/about' },
        rewrites: { '/~:username': '/people/:username' },
      }),
    );

    await router.prefetch('/~admin');
    expect(fetch).not.toHaveBeenCalled();
    await router.prefetch('/~ada');
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    ['http://localhost', 0],
    ['https://people.example.com', 1],
  ])('applies a host-specific rewrite only on that host (%s)', async (origin, requests) => {
    const { router, fetch } = await createRouter(
      rulesFor({ rewrites: { 'https://people.example.com/~:username': '/people/:username' } }),
      origin,
    );

    await router.prefetch('/~ada');

    expect(fetch).toHaveBeenCalledTimes(requests);
  });
});

describe('resolveRoutingRules', () => {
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
    app.use(
      runtime.routingMiddleware([
        ...(convertRedirectsConfig(routing.redirects) ?? []),
        ...(convertRewritesConfig(routing.rewrites) ?? []),
      ]),
    );
    // The pathname the server routes the request to, or the redirect it answers with.
    app.get('*', (c) => c.text(new URL(c.req.url).pathname));

    const response = await app.fetch(new Request(url));
    const server = response.status === 200 ? await response.text() : null;

    expect(server).toBe(expected);
    expect(resolveRoutingRules(new URL(url), rulesFor(routing))).toBe(expected);
  });
});

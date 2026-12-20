import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  createRouterFacade,
  createSsrRouter,
  getLinkStatus,
  idleNavigationState,
  isLinkActive,
  isLinkPending,
  linkStatusAttributes,
  matchResolvedLink,
} from '../../src/pages/client.ts';
import type { NavigationMethod, VoidRouter } from '../../src/pages/client.ts';
import { navigationPendingPath } from '../../src/pages/link.ts';
import {
  handleLinkClick,
  LINK_VISIBLE_PREFETCH_DELAY,
  linkActiveAttributes,
  linkPendingAttributes,
  linkPrefetchStrategies,
  observeLinkVisible,
  prefetchLink,
  resolveLink,
} from '../../src/pages/link.ts';
import type { BaseLinkProps, LinkActiveMatch } from '../../src/pages/link.ts';

function createRouter() {
  return {
    visit: vi.fn(() => Promise.resolve()),
    prefetch: vi.fn(() => Promise.resolve()),
  } as unknown as VoidRouter & {
    visit: ReturnType<typeof vi.fn>;
    prefetch: ReturnType<typeof vi.fn>;
  };
}

function click(
  overrides: Partial<Record<string, unknown>> = {},
  attributes: Record<string, string> = {},
) {
  const preventDefault = vi.fn();
  const event = {
    currentTarget: {
      getAttribute: (name: string) => attributes[name] ?? null,
      hasAttribute: (name: string) => name in attributes,
    } as unknown as EventTarget,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    button: 0,
    defaultPrevented: false,
    preventDefault,
    ...overrides,
  } as Parameters<typeof handleLinkClick>[0];
  return { event, preventDefault };
}

beforeEach(() => {
  vi.stubGlobal('window', {
    location: new URL('https://app.test/users?page=1'),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('resolveLink', () => {
  it('merges GET data into the destination', () => {
    expect(resolveLink({ href: '/users', method: 'get', data: { page: 2 } })).toEqual({
      method: 'GET',
      isGet: true,
      href: '/users?page=2',
    });
  });

  it('keeps data out of the destination for other methods', () => {
    expect(resolveLink({ href: '/users', method: 'post', data: { name: 'Ada' } })).toEqual({
      method: 'POST',
      isGet: false,
      href: '/users',
    });
  });

  it('rejects prefetch on non-GET links', () => {
    expect(() => resolveLink({ href: '/users', method: 'POST', prefetch: 'mount' })).toThrow(
      'Link: prefetch only supports GET links',
    );
    expect(() => resolveLink({ href: '/users', method: 'POST', prefetch: false })).not.toThrow();
  });

  it('rejects reloadDocument on non-GET links', () => {
    expect(() => resolveLink({ href: '/users', method: 'DELETE', reloadDocument: true })).toThrow(
      'Link: reloadDocument only supports GET links.',
    );
  });
});

describe('linkPrefetchStrategies', () => {
  const get = { isGet: true };
  const post = { isGet: false };

  it.each([
    [undefined, []],
    [false, []],
    [true, ['hover']],
    ['visible', ['visible']],
    [['mount', 'click'] as const, ['mount', 'click']],
  ] as const)('maps prefetch=%j to %j', (prefetch, expected) => {
    expect(linkPrefetchStrategies({ prefetch }, get)).toEqual(expected);
  });

  it('disables prefetch for document reloads', () => {
    expect(linkPrefetchStrategies({ prefetch: 'mount', reloadDocument: true }, get)).toEqual([]);
    expect(linkPrefetchStrategies({ reloadDocument: true }, get, 'hover')).toEqual([]);
  });

  it.each([
    [true, ['hover']],
    ['visible', ['visible']],
    [['hover', 'click'] as const, ['hover', 'click']],
    [false, []],
  ] as const)(
    'uses defaultStrategy=%j for a Link without a prefetch prop',
    (fallback, expected) => {
      expect(linkPrefetchStrategies({}, get, fallback)).toEqual(expected);
    },
  );

  it('replaces the default with the Link prop', () => {
    expect(linkPrefetchStrategies({ prefetch: 'visible' }, get, ['hover', 'click'])).toEqual([
      'visible',
    ]);
    expect(linkPrefetchStrategies({ prefetch: true }, get, 'mount')).toEqual(['hover']);
    expect(linkPrefetchStrategies({ prefetch: false }, get, 'hover')).toEqual([]);
  });

  it('applies the default only to GET links', () => {
    expect(linkPrefetchStrategies({}, post, 'hover')).toEqual([]);
  });
});

describe('linkActiveAttributes', () => {
  const page = { 'aria-current': 'page', 'data-void-active': '' };
  const nested = { 'data-void-active': '' };

  function attributes(
    url: string,
    props: Pick<BaseLinkProps, 'href' | 'method' | 'data'>,
    match?: LinkActiveMatch,
  ) {
    const router = { url: new URL(url, 'https://app.test') } as VoidRouter;
    return linkActiveAttributes(router, resolveLink(props), match);
  }

  it('marks only the current page by default', () => {
    expect(attributes('/admin/users', { href: '/admin/users' })).toEqual(page);
    expect(attributes('/admin/users/42', { href: '/admin/users' })).toEqual({});
    expect(attributes('/admin', { href: '/admin/users' })).toEqual({});
  });

  it('also marks nested pages by whole segment with prefix', () => {
    expect(attributes('/admin/users', { href: '/admin/users' }, 'prefix')).toEqual(page);
    expect(attributes('/admin/users/42', { href: '/admin/users' }, 'prefix')).toEqual(nested);
    expect(attributes('/admin/users/42/edit', { href: '/admin/users' }, 'prefix')).toEqual(nested);
    expect(attributes('/admin/users', { href: '/admin/' }, 'prefix')).toEqual(nested);
    expect(attributes('/admin/users-archive', { href: '/admin/users' }, 'prefix')).toEqual({});
    expect(attributes('/admin', { href: '/admin/users' }, 'prefix')).toEqual({});
  });

  it('only matches / on the home page', () => {
    expect(attributes('/', { href: '/' }, 'prefix')).toEqual(page);
    expect(attributes('/admin/users', { href: '/' }, 'prefix')).toEqual({});
  });

  it('ignores the query for links without one', () => {
    expect(attributes('/posts?page=2', { href: '/posts' })).toEqual(page);
    expect(attributes('/posts?sort=new', { href: '/posts?' })).toEqual(page);
  });

  it('requires each param of the link query in the current URL', () => {
    expect(attributes('/posts?page=2', { href: '/posts?page=1' })).toEqual({});
    expect(attributes('/posts?page=2', { href: '/posts?page=3' })).toEqual({});
    expect(attributes('/posts?page=2', { href: '/posts?page=2' })).toEqual(page);
    expect(attributes('/posts', { href: '/posts?page=1' })).toEqual({});
    expect(attributes('/issues?status=open&page=2', { href: '/issues?status=open' })).toEqual(page);
    expect(attributes('/issues?page=2&status=open', { href: '/issues?status=open' })).toEqual(page);
    expect(attributes('/issues?status=open', { href: '/issues?status=closed' })).toEqual({});
    expect(attributes('/issues?status=open', { href: '/issues?status=open&page=2' })).toEqual({});
    expect(attributes('/issues?status=', { href: '/issues?status=' })).toEqual(page);
    expect(attributes('/issues', { href: '/issues?status=' })).toEqual({});
  });

  it('compares decoded query values and repeated params', () => {
    expect(attributes('/search?q=void+pages', { href: '/search?q=void%20pages' })).toEqual(page);
    expect(attributes('/search?tag=a&tag=b', { href: '/search?tag=b' })).toEqual(page);
    expect(attributes('/search?tag=a&tag=b', { href: '/search?tag=b&tag=a' })).toEqual(page);
    expect(attributes('/search?tag=a', { href: '/search?tag=a&tag=b' })).toEqual({});
    expect(attributes('/search?Tag=a', { href: '/search?tag=a' })).toEqual({});
  });

  it('treats GET data as part of the link query', () => {
    expect(attributes('/search', { href: '/search', data: { q: 'void' } })).toEqual({});
    expect(attributes('/search?q=void', { href: '/search', data: { q: 'void' } })).toEqual(page);
    expect(
      attributes('/search?q=void&page=2', { href: '/search?q=void', data: { page: 3 } }),
    ).toEqual({});
  });

  it('resolves query-only and hash-only hrefs against the current URL', () => {
    expect(attributes('/posts?page=2', { href: '?page=3' })).toEqual({});
    expect(attributes('/posts?page=2', { href: '?page=2' })).toEqual(page);
    expect(attributes('/docs?v=2#install', { href: '#usage' })).toEqual(page);
  });

  it('ignores the hash', () => {
    expect(attributes('/docs', { href: '/docs#install' })).toEqual(page);
    expect(attributes('/docs#install', { href: '#usage' })).toEqual(page);
    expect(attributes('/docs?v=2#install', { href: '/docs?v=2#usage' })).toEqual(page);
  });

  it('compares only the path on nested pages with prefix', () => {
    expect(attributes('/reports/42', { href: '/reports?range=30d' }, 'prefix')).toEqual(nested);
    expect(attributes('/reports?range=30d', { href: '/reports?range=30d' }, 'prefix')).toEqual(
      page,
    );
    expect(attributes('/reports?range=7d', { href: '/reports?range=30d' }, 'prefix')).toEqual({});
    expect(attributes('/admin/?tab=a', { href: '/admin/?tab=b' }, 'prefix')).toEqual({});
  });

  it('compares paths the way the router matches them', () => {
    expect(attributes('/admin', { href: '/Admin' })).toEqual({});
    expect(attributes('/admin', { href: '/admin/' })).toEqual({});
    expect(attributes('/admin/', { href: '/admin' })).toEqual({});
    expect(attributes('/caf%C3%A9', { href: '/café' })).toEqual(page);
    expect(attributes('/caf%c3%a9', { href: '/caf%C3%A9' })).toEqual(page);
  });

  it('resolves relative and absolute hrefs against the current URL', () => {
    expect(attributes('/admin/users/42', { href: '42' })).toEqual(page);
    expect(attributes('/admin/users/42', { href: '../users' }, 'prefix')).toEqual(nested);
    expect(attributes('/admin', { href: 'https://app.test/admin' })).toEqual(page);
    expect(attributes('/', { href: 'https://example.com/' })).toEqual({});
    expect(attributes('/', { href: 'http://app.test/' })).toEqual({});
  });

  it('uses the request origin when the SSR page URL is relative', () => {
    vi.stubGlobal('window', undefined);
    const router = createSsrRouter('/users?view=all', {}, 'https://app.test/users?view=all');
    expect(router.url.href).toBe('https://app.test/users?view=all');
    expect(linkActiveAttributes(router, resolveLink({ href: 'https://app.test/users' }))).toEqual(
      page,
    );
    expect(linkActiveAttributes(router, resolveLink({ href: '//app.test/users' }))).toEqual(page);
    expect(linkActiveAttributes(router, resolveLink({ href: 'http://localhost/users' }))).toEqual(
      {},
    );
  });

  it('preserves the router origin in a server-side facade', () => {
    vi.stubGlobal('window', undefined);
    const router = createRouterFacade(createSsrRouter('https://app.test/previous'), () => '/users');
    expect(router.url.href).toBe('https://app.test/users');
    expect(linkActiveAttributes(router, resolveLink({ href: '//app.test/users' }))).toEqual(page);
    expect(linkActiveAttributes(router, resolveLink({ href: 'http://localhost/users' }))).toEqual(
      {},
    );
  });

  it('never marks links that are not GET or have no router', () => {
    expect(attributes('/logout', { href: '/logout', method: 'post' })).toEqual({});
    expect(linkActiveAttributes(null, resolveLink({ href: '/' }))).toEqual({});
  });
});

describe('linkPendingAttributes', () => {
  const pending = { 'data-void-pending': '' };
  const router = { url: new URL('/admin/users?page=1', 'https://app.test') } as VoidRouter;

  /** A visit in flight to `destination`, as the router reports it. */
  function visiting(destination: string, method: NavigationMethod = 'GET') {
    return {
      state: method === 'GET' ? ('loading' as const) : ('submitting' as const),
      location: new URL(destination, 'https://app.test'),
      method,
    };
  }

  function attributes(destination: string, props: Pick<BaseLinkProps, 'href' | 'method' | 'data'>) {
    return linkPendingAttributes(
      router,
      visiting(destination, props.method?.toUpperCase() as NavigationMethod),
      resolveLink(props),
    );
  }

  it('marks a link while a visit to its destination loads', () => {
    expect(attributes('/admin/users/42', { href: '/admin/users/42' })).toEqual(pending);
    expect(attributes('/admin/users/42', { href: '/admin/users' })).toEqual({});
    expect(attributes('/admin', { href: '/admin/users' })).toEqual({});
  });

  it('compares the query and hash', () => {
    expect(attributes('/inbox?page=3', { href: '/inbox?page=3' })).toEqual(pending);
    expect(attributes('/inbox?page=3', { href: '/inbox?page=2' })).toEqual({});
    expect(attributes('/inbox?page=3', { href: '/inbox' })).toEqual({});
    expect(attributes('/search?q=void', { href: '/search', data: { q: 'void' } })).toEqual(pending);
    expect(attributes('/docs#install', { href: '/docs#install' })).toEqual(pending);
    expect(attributes('/docs#install', { href: '/docs' })).toEqual({});
  });

  it('compares paths the way the router matches them', () => {
    expect(attributes('/admin', { href: '/Admin' })).toEqual({});
    expect(attributes('/admin', { href: '/admin/' })).toEqual({});
    expect(attributes('/caf%C3%A9', { href: '/café' })).toEqual(pending);
    expect(attributes('/caf%c3%a9', { href: '/caf%C3%A9' })).toEqual(pending);
  });

  it('resolves relative and absolute hrefs against the current URL', () => {
    expect(attributes('/admin/users?page=2', { href: '?page=2' })).toEqual(pending);
    expect(attributes('/admin/users/42', { href: 'users/42' })).toEqual(pending);
    expect(attributes('/admin/users/42', { href: 'https://app.test/admin/users/42' })).toEqual(
      pending,
    );
    expect(attributes('/admin/users/42', { href: 'https://example.com/admin/users/42' })).toEqual(
      {},
    );
  });

  it('marks a non-GET link only during a visit with its method', () => {
    expect(attributes('/logout', { href: '/logout', method: 'post' })).toEqual(pending);
    expect(attributes('/users/1', { href: '/users/1', method: 'DELETE' })).toEqual(pending);
    expect(
      linkPendingAttributes(
        router,
        visiting('/logout', 'GET'),
        resolveLink({ href: '/logout', method: 'post' }),
      ),
    ).toEqual({});
    expect(
      linkPendingAttributes(router, visiting('/users', 'POST'), resolveLink({ href: '/users' })),
    ).toEqual({});
  });

  it('marks nothing when no visit is loading or there is no router', () => {
    const link = resolveLink({ href: '/admin/users/42' });
    expect(linkPendingAttributes(router, idleNavigationState(), link)).toEqual({});
    expect(
      linkPendingAttributes(router, { state: 'loading', location: null, method: 'GET' }, link),
    ).toEqual({});
    expect(linkPendingAttributes(router, null, link)).toEqual({});
    expect(linkPendingAttributes(null, visiting('/admin/users/42'), link)).toEqual({});
  });
});

describe('public link status', () => {
  const router = createSsrRouter('/café/posts?page=2&sort=new', {}, 'https://app.test');
  const navigation = {
    state: 'loading',
    location: new URL('https://app.test/caf%C3%A9/posts?page=2#top'),
    method: 'GET',
  } as const;

  it.each([
    ['/café/posts#top', { data: { page: 2 } }, { current: true, active: true, pending: true }],
    ['?page=2', {}, { current: true, active: true, pending: false }],
    ['?page=1', {}, { current: false, active: false, pending: false }],
    ['/caf%C3%A9', { activeMatch: 'prefix' }, { current: false, active: true, pending: false }],
    ['/', { activeMatch: 'prefix' }, { current: false, active: false, pending: false }],
    [
      '/café/posts?page=2#top',
      { method: 'post' },
      { current: false, active: false, pending: false },
    ],
    [
      'https://other.test/café/posts?page=2#top',
      {},
      { current: false, active: false, pending: false },
    ],
  ] as const)('matches %s with %j', (href, options, expected) => {
    expect(getLinkStatus(router, navigation, href, options)).toEqual(expected);
    expect(isLinkActive(router, href, options)).toBe(expected.active);
    expect(isLinkPending(router, navigation, href, options)).toBe(expected.pending);
    const link = resolveLink({ ...options, href });
    expect(linkStatusAttributes(expected)).toEqual({
      ...linkActiveAttributes(
        router,
        link,
        'activeMatch' in options ? options.activeMatch : undefined,
      ),
      ...linkPendingAttributes(router, navigation, link),
    });
  });

  it('reports nothing without a router', () => {
    expect(getLinkStatus(null, navigation, '/café/posts?page=2#top')).toEqual({
      current: false,
      active: false,
      pending: false,
    });
    expect(isLinkActive(null, '/', { activeMatch: 'prefix' })).toBe(false);
    expect(isLinkActive(undefined, '/café/posts')).toBe(false);
    expect(isLinkPending(null, navigation, '/café/posts?page=2#top')).toBe(false);
    expect(isLinkPending(router, null, '/café/posts?page=2#top')).toBe(false);
  });

  it('reports a pending submission for a matching non-GET link', () => {
    const submission = { ...navigation, state: 'submitting', method: 'POST' } as const;
    expect(getLinkStatus(router, submission, '/café/posts?page=2#top', { method: 'post' })).toEqual(
      {
        current: false,
        active: false,
        pending: true,
      },
    );
  });
});

describe('root-relative link matching', () => {
  const origin = 'https://app.test';
  const hrefs = [
    '/',
    '/posts',
    '/posts/',
    '/posts//1',
    '/posts/./1',
    '/posts/../about',
    '/posts/..',
    '/caf%C3%A9',
    '/café',
    '/a%2Fb',
    '/posts?page=2',
    '/posts#top',
    '/posts/1?page=2#top',
    '/~user/a:b@c',
    '//other.test/posts',
  ];
  const currents = ['/', '/posts', '/posts/1?page=2', '/café', '/about'];

  it('matches root-relative hrefs like the same URL written in full', () => {
    for (const current of currents) {
      const router = createSsrRouter(current, {}, origin);
      for (const destination of hrefs) {
        const location = new URL(destination, origin);
        for (const state of ['loading', 'idle'] as const) {
          const navigation = { state, location, method: 'GET' } as const;
          for (const href of hrefs) {
            for (const activeMatch of ['exact', 'prefix'] as const) {
              const expected = getLinkStatus(router, navigation, new URL(href, origin).href, {
                activeMatch,
              });
              expect(
                getLinkStatus(router, navigation, href, { activeMatch }),
                `${href} on ${current} during ${state} ${destination}`,
              ).toEqual(expected);
            }
          }
        }
      }
    }
  });

  it('exposes the destination path a pending link needs', () => {
    const router = createSsrRouter('/posts', {}, origin);
    for (const href of hrefs.filter((href) => !href.startsWith('//'))) {
      const navigation = {
        state: 'loading',
        location: new URL(href, origin),
        method: 'GET',
      } as const;
      const match = matchResolvedLink(router, resolveLink({ href }));
      expect(match.pendingPath, href).toBe(navigationPendingPath(navigation));
      expect(match.pending(navigation), href).toBe(true);
    }
    expect(matchResolvedLink(router, resolveLink({ href: '//other.test/posts' })).pendingPath).toBe(
      undefined,
    );
    expect(matchResolvedLink(null, resolveLink({ href: '/posts' })).pendingPath).toBe(undefined);
    expect(navigationPendingPath(idleNavigationState())).toBe(undefined);
  });
});

describe('prefetchLink', () => {
  it('prefetches other destinations with cacheFor only when given', () => {
    const router = createRouter();
    prefetchLink(router, '/users/42', undefined);
    prefetchLink(router, '/users/43', '30s');

    expect(router.prefetch.mock.calls).toEqual([
      ['/users/42', {}],
      ['/users/43', { cacheFor: '30s' }],
    ]);
  });

  it('skips the current page and missing routers', () => {
    const router = createRouter();
    prefetchLink(router, '/users?page=1', undefined);
    prefetchLink(null, '/users/42', undefined);

    expect(router.prefetch).not.toHaveBeenCalled();
  });

  it('prefetches same-origin URLs and skips other sites and schemes', () => {
    const router = createRouter();
    prefetchLink(router, 'https://app.test/users/42', undefined);
    prefetchLink(router, 'https://example.com/users/42', undefined);
    prefetchLink(router, 'mailto:ada@example.com', undefined);

    expect(router.prefetch.mock.calls).toEqual([['/users/42', {}]]);
  });

  it('skips while data saver is on or the connection is 2G-class', () => {
    const router = createRouter();
    for (const connection of [
      { saveData: true, effectiveType: '4g' },
      { effectiveType: '2g' },
      { effectiveType: 'slow-2g' },
    ]) {
      vi.stubGlobal('navigator', { connection });
      prefetchLink(router, '/users/42', undefined);
    }

    expect(router.prefetch).not.toHaveBeenCalled();
  });

  it('prefetches on faster connections and when the browser reports none', () => {
    const router = createRouter();
    for (const stub of [
      { connection: { saveData: false, effectiveType: '3g' } },
      { connection: { effectiveType: '4g' } },
      {},
    ]) {
      vi.stubGlobal('navigator', stub);
      prefetchLink(router, '/users/42', undefined);
    }

    expect(router.prefetch).toHaveBeenCalledTimes(3);
  });

  it('reads the connection on each prefetch', () => {
    const router = createRouter();
    const connection = { saveData: true };
    vi.stubGlobal('navigator', { connection });
    prefetchLink(router, '/users/42', undefined);
    connection.saveData = false;
    prefetchLink(router, '/users/43', undefined);

    expect(router.prefetch.mock.calls).toEqual([['/users/43', {}]]);
  });
});

describe('handleLinkClick', () => {
  it('visits same-origin destinations with the navigation options', () => {
    const router = createRouter();
    const { event, preventDefault } = click();
    handleLinkClick(event, router, resolveLink({ href: '/users/42' }), {
      data: { ignored: true },
      preserveScroll: true,
      replace: true,
    });

    expect(preventDefault).toHaveBeenCalledOnce();
    expect(router.visit).toHaveBeenCalledWith('/users/42', {
      method: 'GET',
      data: undefined,
      preserveScroll: true,
      preserveState: undefined,
      replace: true,
      viewTransition: undefined,
    });
  });

  it("passes the Link's cacheFor to the page prefetch the visit starts", () => {
    const router = createRouter();
    const { event } = click();
    handleLinkClick(event, router, resolveLink({ href: '/users/42' }), { cacheFor: '5m' });

    expect(router.visit).toHaveBeenCalledWith(
      '/users/42',
      expect.objectContaining({ _prefetchCacheFor: '5m' }),
    );
  });

  it('sends data as the body for other methods', () => {
    const router = createRouter();
    const { event } = click();
    const data = { name: 'Ada' };
    handleLinkClick(event, router, resolveLink({ href: '/users', method: 'post', data }), {
      data,
    });

    expect(router.visit).toHaveBeenCalledWith(
      '/users',
      expect.objectContaining({ method: 'POST', data }),
    );
  });

  it.each([
    ['a modified click', click({ metaKey: true }).event, '/users/42', {}],
    ['a new-tab target', click({}, { target: '_blank' }).event, '/users/42', {}],
    ['a download', click({}, { download: '' }).event, '/users/42', {}],
    ['a prevented click', click({ defaultPrevented: true }).event, '/users/42', {}],
    ['a cross-origin destination', click().event, 'https://example.com/', {}],
    ['a document reload', click().event, '/users/42', { reloadDocument: true }],
  ] as const)('leaves %s to the browser', (_name, event, href, props) => {
    const router = createRouter();
    handleLinkClick(event, router, resolveLink({ href }), props);

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(router.visit).not.toHaveBeenCalled();
  });

  it('cancels the visit when onNavigate prevents it', () => {
    const router = createRouter();
    const { event, preventDefault } = click();
    handleLinkClick(event, router, resolveLink({ href: '/users/42' }), {
      onNavigate: (navigation) => navigation.preventDefault(),
    });

    expect(preventDefault).toHaveBeenCalledOnce();
    expect(router.visit).not.toHaveBeenCalled();
  });
});

describe('observeLinkVisible', () => {
  function observeStub(onVisible = vi.fn<(onStart: () => void) => (() => void) | void>()) {
    let notify: (entries: Array<{ isIntersecting: boolean }>) => void = () => {};
    const disconnect = vi.fn();
    const observe = vi.fn();
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: typeof notify) {
          notify = callback;
        }
        observe = observe;
        disconnect = disconnect;
      },
    );
    const element = {} as Element;
    const stop = observeLinkVisible(element, onVisible);
    const show = (isIntersecting: boolean) => notify([{ isIntersecting }]);
    return {
      element,
      observe,
      disconnect,
      onVisible,
      stop,
      show,
      notify: (...entries: Array<boolean>) =>
        notify(entries.map((isIntersecting) => ({ isIntersecting }))),
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('calls back once the element has stayed visible for the delay', () => {
    const { element, observe, disconnect, onVisible, stop, show } = observeStub();

    expect(observe).toHaveBeenCalledWith(element);
    show(false);
    vi.advanceTimersByTime(LINK_VISIBLE_PREFETCH_DELAY);
    expect(onVisible).not.toHaveBeenCalled();

    show(true);
    vi.advanceTimersByTime(LINK_VISIBLE_PREFETCH_DELAY - 1);
    expect(onVisible).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);

    expect(onVisible).toHaveBeenCalledOnce();
    expect(disconnect).toHaveBeenCalledOnce();
    stop();
    expect(disconnect).toHaveBeenCalledTimes(2);
  });

  it('skips an element that leaves before the delay', () => {
    const { onVisible, disconnect, show } = observeStub();

    show(true);
    vi.advanceTimersByTime(LINK_VISIBLE_PREFETCH_DELAY - 1);
    show(false);
    vi.advanceTimersByTime(LINK_VISIBLE_PREFETCH_DELAY * 2);

    expect(onVisible).not.toHaveBeenCalled();
    expect(disconnect).not.toHaveBeenCalled();
  });

  it('restarts the delay when the element becomes visible again', () => {
    const { onVisible, show } = observeStub();

    show(true);
    vi.advanceTimersByTime(LINK_VISIBLE_PREFETCH_DELAY - 1);
    show(false);
    show(true);
    vi.advanceTimersByTime(LINK_VISIBLE_PREFETCH_DELAY - 1);
    expect(onVisible).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);

    expect(onVisible).toHaveBeenCalledOnce();
  });

  it('uses the latest entry when one callback reports several changes', () => {
    const { onVisible, notify } = observeStub();

    notify(false, true, false);
    vi.advanceTimersByTime(LINK_VISIBLE_PREFETCH_DELAY);
    expect(onVisible).not.toHaveBeenCalled();

    notify(true, false, true);
    vi.advanceTimersByTime(LINK_VISIBLE_PREFETCH_DELAY);
    expect(onVisible).toHaveBeenCalledOnce();
  });

  it('restarts a pending delay after a batched exit and re-entry', () => {
    const { onVisible, show, notify } = observeStub();

    show(true);
    vi.advanceTimersByTime(LINK_VISIBLE_PREFETCH_DELAY - 50);
    notify(false, true);
    vi.advanceTimersByTime(50);
    expect(onVisible).not.toHaveBeenCalled();
    vi.advanceTimersByTime(LINK_VISIBLE_PREFETCH_DELAY - 51);
    expect(onVisible).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);

    expect(onVisible).toHaveBeenCalledOnce();
  });

  it('calls back only once', () => {
    const { onVisible, show } = observeStub();

    show(true);
    show(true);
    vi.advanceTimersByTime(LINK_VISIBLE_PREFETCH_DELAY);
    show(false);
    show(true);
    vi.advanceTimersByTime(LINK_VISIBLE_PREFETCH_DELAY * 2);

    expect(onVisible).toHaveBeenCalledOnce();
  });

  it('cancels queued work on exit and stops observing once the request starts', () => {
    const cancelQueued = vi.fn();
    const onVisible = vi.fn((_onStart: () => void) => cancelQueued);
    const { show, disconnect } = observeStub(onVisible);

    show(true);
    vi.advanceTimersByTime(LINK_VISIBLE_PREFETCH_DELAY);
    expect(disconnect).not.toHaveBeenCalled();
    show(false);
    expect(cancelQueued).toHaveBeenCalledOnce();

    show(true);
    vi.advanceTimersByTime(LINK_VISIBLE_PREFETCH_DELAY);
    expect(onVisible).toHaveBeenCalledTimes(2);
    onVisible.mock.lastCall![0]();
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it('keeps observing when a queued request is skipped', () => {
    const onVisible = vi.fn((_onStart: (started?: boolean) => void) => vi.fn());
    const { show, disconnect } = observeStub(onVisible);

    show(true);
    vi.advanceTimersByTime(LINK_VISIBLE_PREFETCH_DELAY);
    onVisible.mock.lastCall![0](false);
    expect(disconnect).not.toHaveBeenCalled();

    show(false);
    show(true);
    vi.advanceTimersByTime(LINK_VISIBLE_PREFETCH_DELAY);
    expect(onVisible).toHaveBeenCalledTimes(2);
  });

  it('cancels a pending callback on cleanup', () => {
    const { onVisible, disconnect, stop, show } = observeStub();

    show(true);
    stop();
    expect(vi.getTimerCount()).toBe(0);
    // An entry queued before the cleanup can still arrive.
    show(true);
    vi.advanceTimersByTime(LINK_VISIBLE_PREFETCH_DELAY);

    expect(onVisible).not.toHaveBeenCalled();
    expect(disconnect).toHaveBeenCalledOnce();
  });
});

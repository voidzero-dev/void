import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { createPageNavigationEngine } from '../../src/pages/navigation-engine.ts';
import { parseCacheFor } from '../../src/pages/prefetch.ts';
import {
  createScrollRestoration,
  keepNamedElementScroll,
} from '../../src/pages/scroll-restoration.ts';

/** An element with `data-void-scroll`. */
function scrollElement(name: string, scrollTop = 0) {
  const element = {
    scrollLeft: 0,
    scrollTop,
    scrollWidth: 10_000,
    scrollHeight: 10_000,
    clientWidth: 0,
    clientHeight: 1,
    getAttribute: () => name,
    scrollTo(to: { left: number; top: number }) {
      element.scrollLeft = to.left;
      element.scrollTop = to.top;
    },
  };
  return element;
}

/** Where {@link departedPage} leaves the window. A restore doesn't animate. */
const SAVED = { left: 40, top: 3500, behavior: 'instant' };

async function setup(
  state: Record<string, unknown> | null = null,
  storage = new Map<string, string>(),
  {
    scrollRestoration,
    elements = {},
    scrollElements = [],
    hash = '',
    navigationType,
    reach = 10_000,
  }: {
    scrollRestoration?: boolean;
    elements?: Record<string, object>;
    scrollElements?: Array<ReturnType<typeof scrollElement>>;
    hash?: string;
    navigationType?: NavigationTimingType;
    /** How far the window can scroll. */
    reach?: number;
  } = {},
) {
  if (navigationType) {
    vi.stubGlobal('performance', {
      getEntriesByType: (type: string) => (type === 'navigation' ? [{ type: navigationType }] : []),
    });
  }
  const frames: Array<FrameRequestCallback> = [];
  const windowStub = Object.assign(new EventTarget(), {
    location: { origin: 'http://localhost', pathname: '/', search: '', hash },
    scrollX: 0,
    scrollY: 0,
    innerWidth: 0,
    innerHeight: 1,
    scrollTo: vi.fn((...[x, y]: [number, number] | [ScrollToOptions, undefined?]) => {
      windowStub.scrollX = typeof x === 'object' ? (x.left ?? 0) : x;
      windowStub.scrollY = typeof x === 'object' ? (x.top ?? 0) : (y ?? 0);
      windowStub.scrollY = Math.min(windowStub.scrollY, root.scrollHeight);
    }),
  });
  const root = {
    scrollWidth: 10_000,
    scrollHeight: reach,
    clientWidth: 0,
    clientHeight: 1,
    get scrollLeft() {
      return windowStub.scrollX;
    },
    get scrollTop() {
      return windowStub.scrollY;
    },
    scrollTo: windowStub.scrollTo,
  };
  const updateHistory = (
    next: Record<string, unknown>,
    _title: string,
    url?: string | URL | null,
  ) => {
    historyStub.state = next;
    if (url !== null && url !== undefined) {
      const target = new URL(url, windowStub.location.origin);
      Object.assign(windowStub.location, {
        pathname: target.pathname,
        search: target.search,
        hash: target.hash,
      });
    }
  };
  const historyStub = {
    state,
    scrollRestoration: 'auto',
    replaceState: vi.fn(updateHistory),
    pushState: vi.fn(updateHistory),
  };
  vi.stubGlobal('window', windowStub);
  vi.stubGlobal('history', historyStub);
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal('document', {
    documentElement: root,
    getElementById: (id: string) =>
      id === '__VOID_PAGE_DATA__'
        ? { textContent: JSON.stringify({ component: 'home', props: {} }) }
        : id === 'app'
          ? { getAttribute: () => null }
          : (elements[id] ?? null),
    head: { querySelectorAll: () => [], querySelector: () => null },
    querySelector: () => null,
    querySelectorAll: () => scrollElements,
  });
  const engine = await createPageNavigationEngine({
    adapter: {
      createDeferred: () => ({}),
      resolveDeferred: (_ref, value) => value,
      rejectDeferred: (_ref, error) => error,
      isLoading: () => false,
    },
    components: { home: async () => ({ default: {} }) },
    layoutTree: {},
    routeMeta: {},
    matchRoute: () => 'home',
    viewTransitions: false,
    prefetchHoverDelay: 75,
    prefetchDefaultCacheFor: parseCacheFor('30s'),
    scrollRestoration,
  });
  let popVisit: ReturnType<typeof engine.prepareVisit> | undefined;
  engine.setPopStateHandler((url, options) => {
    popVisit = engine.prepareVisit(url, options);
  });
  return {
    engine,
    window: windowStub,
    history: historyStub,
    storage,
    root,
    frames,
    frame: (now = 0) => frames.splice(0).forEach((callback) => callback(now)),
    popVisit: () => popVisit,
  };
}

async function departedPage(options?: Parameters<typeof setup>[2]) {
  const page = await setup({ app: 'retained' }, undefined, options);
  page.engine.start();
  page.engine.commitInitialRender();
  const state = structuredClone(page.history.state);
  page.window.scrollX = 40;
  page.window.scrollY = 3500;
  page.window.dispatchEvent(new Event('pagehide'));
  return { state, storage: page.storage };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function stubTraversalGlobals() {
  const positions = new Map<string, string>();
  const windowStub = {
    location: { origin: 'http://localhost', pathname: '/', search: '', hash: '' },
    scrollX: 0,
    scrollY: 0,
    addEventListener: vi.fn(),
  };
  const updateHistory = (
    next: Record<string, unknown>,
    _title: string,
    url?: string | URL | null,
  ) => {
    historyStub.state = next;
    if (url !== null && url !== undefined) {
      const target = new URL(url, windowStub.location.origin);
      Object.assign(windowStub.location, {
        pathname: target.pathname,
        search: target.search,
        hash: target.hash,
      });
    }
  };
  const historyStub: { state: unknown; replaceState: unknown; pushState: unknown } = {
    state: null,
    replaceState: vi.fn(updateHistory),
    pushState: vi.fn(updateHistory),
  };
  vi.stubGlobal('window', windowStub);
  vi.stubGlobal('document', { querySelectorAll: () => [] });
  vi.stubGlobal('history', { ...historyStub, scrollRestoration: 'auto' });
  return { window: windowStub, history: historyStub, positions };
}

describe('scroll positions across history traversal', () => {
  it('keeps a position with the entry it was rendered in when traversal outruns the page', () => {
    stubTraversalGlobals();
    const restore = createScrollRestoration();
    restore.start();
    restore.commit();
    const first = restore.currentKey;
    expect(first).not.toBeNull();

    window.scrollY = 300;
    restore.save();
    restore.writeHistory('/b', false);
    restore.commit();
    const second = restore.currentKey;
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);

    window.scrollY = 500;
    // Back to the first entry, Forward before its page loads, then Back again.
    window.location.pathname = '/';
    expect(restore.pop({ __voidScrollKey: first })).toEqual({ x: 0, y: 300 });
    window.location.pathname = '/b';
    restore.pop({ __voidScrollKey: second });
    window.location.pathname = '/';
    expect(restore.pop({ __voidScrollKey: first })).toEqual({ x: 0, y: 300 });
  });

  it('marks a fragment entry created without state as a fresh fragment navigation', () => {
    stubTraversalGlobals();
    const restore = createScrollRestoration();
    restore.start();
    restore.commit();
    const first = restore.currentKey;
    expect(first).not.toBeNull();

    window.location.hash = '#top';
    expect(restore.pop(null)).toBeNull();
    expect(restore.incomingFragment).toBe(true);
    expect(restore.incomingKey).not.toBe(first);
  });
});

describe('Pages scroll restoration', () => {
  it.each([undefined, false])(
    'scrolls an encoded hash visit to the decoded ID with scrollRestoration: %s',
    async (scrollRestoration) => {
      const decoded = { scrollIntoView: vi.fn() };
      const page = await setup(null, undefined, { scrollRestoration, elements: { café: decoded } });
      page.engine.start();
      page.engine.commitInitialRender();

      page.engine.prepareVisit('#caf%C3%A9');

      expect(decoded.scrollIntoView).toHaveBeenCalledOnce();
      expect(page.window.scrollTo).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, false])(
    'prefers the literal ID on an encoded hash visit with scrollRestoration: %s',
    async (scrollRestoration) => {
      const literal = { scrollIntoView: vi.fn() };
      const decoded = { scrollIntoView: vi.fn() };
      const page = await setup(null, undefined, {
        scrollRestoration,
        elements: { 'caf%C3%A9': literal, café: decoded },
      });
      page.engine.start();
      page.engine.commitInitialRender();

      page.engine.prepareVisit('#caf%C3%A9');

      expect(literal.scrollIntoView).toHaveBeenCalledOnce();
      expect(decoded.scrollIntoView).not.toHaveBeenCalled();
    },
  );

  it('saves the departing entry without mutating the incoming history entry on pagehide', async () => {
    const page = await setup({ app: 'departing' });
    page.engine.start();
    page.engine.commitInitialRender();
    const departing = structuredClone(page.history.state);
    const incoming = { app: 'incoming' };
    page.history.state = incoming;
    page.window.scrollX = 40;
    page.window.scrollY = 3500;
    page.window.dispatchEvent(new Event('pagehide'));
    expect(page.history.state).toEqual(incoming);

    const returned = await setup(departing, page.storage);
    returned.engine.start();
    returned.engine.commitInitialRender();
    expect(returned.window.scrollTo).toHaveBeenCalledExactlyOnceWith(SAVED);
    expect(returned.history.state).toEqual(departing);
  });

  it('restores a replacement element after a shallow Back renders the previous panel', async () => {
    const scrollElements = [scrollElement('list', 440)];
    const page = await setup(null, undefined, { scrollElements });
    page.engine.start();
    page.engine.commitInitialRender();
    const state = structuredClone(page.history.state);
    page.engine.prepareVisit('/?panel=billing', { shallow: true });
    scrollElements[0] = scrollElement('list', 120);
    page.history.state = state;
    page.window.location.search = '';
    page.window.dispatchEvent(Object.assign(new Event('popstate'), { state }));
    scrollElements[0] = scrollElement('list');
    page.frame();
    expect(scrollElements[0].scrollTop).toBe(440);
  });

  it('lets a shallow reset supersede a pending preserveScroll frame', async () => {
    const scrollElements = [scrollElement('list', 630)];
    const page = await setup(null, undefined, { scrollElements });
    page.engine.start();
    page.engine.commitInitialRender();
    vi.stubGlobal('fetch', async () =>
      Response.json({ component: 'home', props: {} }, { headers: { 'X-VoidPages': 'true' } }),
    );
    const visit = page.engine.prepareVisit('/next', { preserveScroll: true });
    await visit.shell;
    const keep = keepNamedElementScroll();
    scrollElements[0] = scrollElement('list');
    await visit.commit(keep);
    page.engine.prepareVisit('/next?panel=billing', { shallow: true, preserveScroll: false });
    page.frame();
    expect(scrollElements[0].scrollTop).toBe(0);
  });

  it('follows the names when retained panes switch places', async () => {
    const files = scrollElement('files', 440);
    const billing = scrollElement('billing', 120);
    await setup(null, undefined, { scrollElements: [files, billing] });
    const keep = keepNamedElementScroll();
    files.getAttribute = () => 'billing';
    billing.getAttribute = () => 'files';
    keep();
    expect([files.scrollTop, billing.scrollTop]).toEqual([120, 440]);
  });

  it('restores named elements with the window, and starts one without a position at the top', async () => {
    const { state, storage } = await departedPage({
      scrollElements: [scrollElement('main', 900), scrollElement('__proto__', 50)],
    });
    // Two of these names are also on every object. The page that was left had only one of them.
    const main = scrollElement('main');
    const proto = scrollElement('__proto__');
    const added = scrollElement('constructor', 300);
    const page = await setup(state, storage, { scrollElements: [added, proto, main] });
    page.engine.start();
    page.engine.commitInitialRender();
    expect(page.window.scrollTo).toHaveBeenCalledExactlyOnceWith(SAVED);
    expect([main.scrollTop, proto.scrollTop, added.scrollTop]).toEqual([900, 50, 0]);
  });

  it('starts named elements at the top when restoration is off', async () => {
    const { state, storage } = await departedPage({
      scrollRestoration: false,
      scrollElements: [scrollElement('main', 900)],
    });
    const main = scrollElement('main', 120);
    const page = await setup(state, storage, { scrollRestoration: false, scrollElements: [main] });
    page.engine.start();
    page.engine.commitInitialRender();
    expect(main.scrollTop).toBe(0);
  });

  it('leaves a named element the reader scrolled before a page with a hash hydrated', async () => {
    const target = { scrollIntoView: vi.fn() };
    const page = await setup(null, undefined, {
      hash: '#details',
      elements: { details: target },
      scrollElements: [scrollElement('main', 120)],
    });
    page.engine.start();
    page.engine.commitInitialRender();
    expect(target.scrollIntoView).not.toHaveBeenCalled();
  });

  it('restores an entry captured before pagehide, including reloads, only after render commit', async () => {
    const { state, storage } = await departedPage();
    const page = await setup(state, storage);
    page.engine.start();
    expect(page.history.scrollRestoration).toBe('manual');
    expect(page.history.state).toEqual(state);
    page.frame();
    expect(page.window.scrollTo).not.toHaveBeenCalled();
    page.engine.commitInitialRender();
    page.engine.commitInitialRender();
    expect(page.window.scrollTo).toHaveBeenCalledExactlyOnceWith(SAVED);
  });

  it('does nothing more once a page is at its saved position', async () => {
    const { state, storage } = await departedPage({ scrollElements: [scrollElement('main', 900)] });
    const page = await setup(state, storage, { scrollElements: [scrollElement('main')] });
    const listen = vi.spyOn(page.window, 'addEventListener');
    page.engine.start();
    page.engine.commitInitialRender();
    expect(page.window.scrollY).toBe(3500);
    expect(page.frames).toEqual([]);
    expect(listen.mock.calls.map(([type]) => type)).toEqual(['pagehide', 'popstate']);
  });

  it('scrolls on for ten seconds when the page is too short for its saved position', async () => {
    const { state, storage } = await departedPage();
    const page = await setup(state, storage, { reach: 400 });
    page.engine.start();
    page.engine.commitInitialRender();
    for (let now = 0; now <= 10_000; now += 100) {
      expect(page.frames).toHaveLength(1);
      page.frame(now);
      page.root.scrollHeight = 600;
    }
    expect(page.window.scrollY).toBe(600);
    expect(page.frames).toEqual([]);
  });

  it('does not reuse a previous visit for a fresh entry at the same URL', async () => {
    const { storage } = await departedPage();
    const page = await setup({ app: 'new entry' }, storage);
    page.window.scrollY = 120;
    page.engine.start();
    page.engine.commitInitialRender();
    expect(page.window.scrollTo).not.toHaveBeenCalled();
    expect(page.window.scrollY).toBe(120);
    expect(page.history.state).toMatchObject({ app: 'new entry' });
  });

  it('does not lose initial restoration when the browser also dispatches popstate', async () => {
    const { state, storage } = await departedPage();
    const page = await setup(state, storage);
    page.engine.start();
    page.window.dispatchEvent(Object.assign(new Event('popstate'), { state }));
    page.engine.commitInitialRender();
    expect(page.window.scrollTo).toHaveBeenCalledExactlyOnceWith(SAVED);
  });

  it('takes the position of the entry a startup popstate moves to, even when it has none', async () => {
    const page = await setup(
      { __voidScrollKey: 'loaded' },
      new Map([['void:scroll:loaded', '{"x":0,"y":900}']]),
    );
    page.engine.start();
    page.window.dispatchEvent(
      Object.assign(new Event('popstate'), { state: { __voidScrollKey: 'other' } }),
    );
    page.engine.commitInitialRender();
    expect(page.window.scrollTo).not.toHaveBeenCalled();
  });

  it('does not reset a retained BFCache document on pageshow', async () => {
    const page = await setup();
    page.engine.start();
    page.engine.commitInitialRender();
    page.window.scrollY = 3500;
    page.window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
    page.window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    page.engine.commitInitialRender();
    expect(page.window.scrollTo).not.toHaveBeenCalled();
    expect(page.window.scrollY).toBe(3500);
  });

  it('does not apply initial restoration over a subsequent router navigation', async () => {
    const { state, storage } = await departedPage();
    const page = await setup(state, storage);
    page.engine.start();
    page.engine.prepareVisit('#missing-target');
    page.window.scrollTo.mockClear();
    page.engine.commitInitialRender();
    expect(page.window.scrollTo).not.toHaveBeenCalled();
  });

  it('captures SPA departure before the adapter shrinks the document', async () => {
    const page = await setup();
    page.engine.start();
    page.engine.commitInitialRender();
    const state = structuredClone(page.history.state);
    page.window.scrollY = 3500;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({ component: 'home', props: {} }, { headers: { 'X-VoidPages': 'true' } }),
      ),
    );
    const visit = page.engine.prepareVisit('/next');
    await visit.shell;
    page.window.scrollY = 0;
    await visit.commit();
    const returned = await setup(state, page.storage);
    returned.engine.start();
    returned.engine.commitInitialRender();
    expect(returned.window.scrollTo).toHaveBeenCalledExactlyOnceWith({
      left: 0,
      top: 3500,
      behavior: 'instant',
    });
  });

  it('keeps one saved position for an entry that is replaced again and again', async () => {
    const page = await setup();
    page.engine.start();
    page.engine.commitInitialRender();
    const state = structuredClone(page.history.state);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({ component: 'home', props: {} }, { headers: { 'X-VoidPages': 'true' } }),
      ),
    );
    for (const scrollY of [100, 200, 300]) {
      page.window.scrollY = scrollY;
      const visit = page.engine.prepareVisit('/', { replace: true, preserveState: true });
      await visit.shell;
      await visit.commit();
    }
    expect(page.history.state).toEqual(state);
    expect(page.storage.size).toBe(1);

    page.window.scrollY = 900;
    page.window.dispatchEvent(new Event('pagehide'));
    const returned = await setup(state, page.storage);
    returned.engine.start();
    returned.engine.commitInitialRender();
    expect(returned.window.scrollTo).toHaveBeenCalledExactlyOnceWith({
      left: 0,
      top: 900,
      behavior: 'instant',
    });
  });

  it('uses the latest in-memory position when a storage write fails', async () => {
    const page = await setup();
    page.engine.start();
    page.engine.commitInitialRender();
    page.window.scrollY = 120;
    page.window.dispatchEvent(new Event('pagehide'));
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => page.storage.get(key) ?? null,
      setItem: () => {
        throw new Error('blocked');
      },
    });
    const state = structuredClone(page.history.state);
    page.window.scrollY = 3500;
    page.engine.prepareVisit('#next');
    page.history.state = state;
    page.window.location.hash = '';
    page.window.dispatchEvent(Object.assign(new Event('popstate'), { state }));
    expect(page.window.scrollY).toBe(3500);
  });

  it('saves positions under the current entry when a history write fails', async () => {
    const page = await setup();
    page.engine.start();
    page.engine.commitInitialRender();
    const key = page.history.state?.__voidScrollKey;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({ component: 'home', props: {} }, { headers: { 'X-VoidPages': 'true' } }),
      ),
    );
    const error = new DOMException('History blocked', 'SecurityError');
    page.history.pushState.mockImplementationOnce(() => {
      throw error;
    });
    const visit = page.engine.prepareVisit('/next');
    await visit.shell;
    await expect(visit.commit()).rejects.toBe(error);

    page.window.scrollY = 640;
    page.window.dispatchEvent(new Event('pagehide'));
    expect([...page.storage]).toEqual([[`void:scroll:${key}`, '{"x":0,"y":640}']]);
  });

  describe('with scrollRestoration: false', () => {
    const disabled = { scrollRestoration: false };

    function stubPageFetch() {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          Response.json({ component: 'home', props: {} }, { headers: { 'X-VoidPages': 'true' } }),
        ),
      );
    }

    it('saves no positions and scrolls a reload to the top once its render commits', async () => {
      const { state, storage } = await departedPage(disabled);
      expect(storage.size).toBe(0);

      const page = await setup(state, storage, disabled);
      page.engine.start();
      expect(page.history.scrollRestoration).toBe('manual');
      page.frame();
      expect(page.window.scrollTo).not.toHaveBeenCalled();
      page.engine.commitInitialRender();
      page.engine.commitInitialRender();
      expect(page.window.scrollTo).toHaveBeenCalledExactlyOnceWith(0, 0);
    });

    it('ignores a position saved while restoration was on', async () => {
      const { state, storage } = await departedPage();
      expect(storage.size).toBe(1);

      const page = await setup(state, storage, disabled);
      page.engine.start();
      page.engine.commitInitialRender();
      expect(page.window.scrollTo).toHaveBeenCalledExactlyOnceWith(0, 0);
    });

    it('scrolls a reload to the hash target its render created', async () => {
      const elements: Record<string, object> = {};
      const page = await setup(
        { __voidScrollKey: 'earlier' },
        new Map([['void:scroll:earlier', '{"x":0,"y":700}']]),
        { ...disabled, elements, hash: '#api' },
      );
      page.engine.start();
      const target = { scrollIntoView: vi.fn() };
      elements.api = target;
      page.engine.commitInitialRender();
      expect(target.scrollIntoView).toHaveBeenCalledOnce();
      expect(page.window.scrollTo).not.toHaveBeenCalled();
    });

    it('keeps the reload reset when the browser also dispatches popstate', async () => {
      const { state, storage } = await departedPage(disabled);
      const page = await setup(state, storage, disabled);
      page.engine.start();
      page.window.dispatchEvent(Object.assign(new Event('popstate'), { state }));
      page.engine.commitInitialRender();
      expect(page.window.scrollTo).toHaveBeenCalledExactlyOnceWith(0, 0);
    });

    it.each(['reload', 'back_forward'] as const)(
      'resets a %s of an entry the client never keyed',
      async (navigationType) => {
        const page = await setup({ app: 'unkeyed' }, undefined, { ...disabled, navigationType });
        page.window.scrollY = 900;
        page.engine.start();
        page.engine.commitInitialRender();
        expect(page.window.scrollTo).toHaveBeenCalledExactlyOnceWith(0, 0);
      },
    );

    it('scrolls to a percent-encoded hash target', async () => {
      const target = { scrollIntoView: vi.fn() };
      const page = await setup({ __voidScrollKey: 'earlier' }, undefined, {
        ...disabled,
        hash: '#caf%C3%A9',
        elements: { café: target },
      });
      page.engine.start();
      page.engine.commitInitialRender();
      expect(target.scrollIntoView).toHaveBeenCalledOnce();
      expect(page.window.scrollTo).not.toHaveBeenCalled();
    });

    it('prefers the literal fragment ID when a decoded target also exists', async () => {
      const literal = { scrollIntoView: vi.fn() };
      const decoded = { scrollIntoView: vi.fn() };
      const page = await setup({ __voidScrollKey: 'earlier' }, undefined, {
        ...disabled,
        elements: { 'caf%C3%A9': literal, café: decoded },
        hash: '#caf%C3%A9',
      });
      page.engine.start();
      page.engine.commitInitialRender();
      expect(literal.scrollIntoView).toHaveBeenCalledOnce();
      expect(decoded.scrollIntoView).not.toHaveBeenCalled();
      expect(page.window.scrollTo).not.toHaveBeenCalled();
    });

    it('scrolls to the top when a hash has a malformed escape', async () => {
      const page = await setup({ __voidScrollKey: 'earlier' }, undefined, {
        ...disabled,
        hash: '#100%',
      });
      page.engine.start();
      page.engine.commitInitialRender();
      expect(page.window.scrollTo).toHaveBeenCalledExactlyOnceWith(0, 0);
    });

    it('leaves a fresh entry where the browser put it', async () => {
      const page = await setup({ app: 'new entry' }, undefined, {
        ...disabled,
        navigationType: 'navigate',
      });
      page.window.scrollY = 120;
      page.engine.start();
      page.engine.commitInitialRender();
      expect(page.window.scrollTo).not.toHaveBeenCalled();
      expect(page.window.scrollY).toBe(120);
    });

    it('leaves a fresh entry with a hash where the browser or reader put it', async () => {
      const target = { scrollIntoView: vi.fn() };
      const page = await setup({ app: 'new entry' }, undefined, {
        ...disabled,
        elements: { api: target },
        hash: '#api',
        navigationType: 'navigate',
      });
      page.window.scrollY = 120;
      page.engine.start();
      page.engine.commitInitialRender();
      expect(target.scrollIntoView).not.toHaveBeenCalled();
      expect(page.window.scrollTo).not.toHaveBeenCalled();
      expect(page.window.scrollY).toBe(120);
    });

    it('scrolls a fresh entry to the hash target its render created', async () => {
      const elements: Record<string, object> = {};
      const page = await setup({ app: 'new entry' }, undefined, {
        ...disabled,
        elements,
        hash: '#api',
        navigationType: 'navigate',
      });
      page.engine.start();
      const target = { scrollIntoView: vi.fn() };
      elements.api = target;
      page.engine.commitInitialRender();
      expect(target.scrollIntoView).toHaveBeenCalledOnce();
      expect(page.window.scrollTo).not.toHaveBeenCalled();
    });

    it('does not reset over a navigation that starts before the first render commits', async () => {
      const { state, storage } = await departedPage(disabled);
      const page = await setup(state, storage, disabled);
      page.engine.start();
      page.engine.prepareVisit('#missing-target');
      page.window.scrollTo.mockClear();
      page.engine.commitInitialRender();
      expect(page.window.scrollTo).not.toHaveBeenCalled();
    });

    it('scrolls a document resumed from the back-forward cache to its hash target or the top', async () => {
      const target = { scrollIntoView: vi.fn() };
      const nav = scrollElement('nav');
      const page = await setup(null, undefined, {
        ...disabled,
        elements: { api: target },
        scrollElements: [nav],
      });
      page.engine.start();
      page.engine.commitInitialRender();
      page.window.scrollY = 3500;
      page.window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: false }));
      expect(page.window.scrollTo).not.toHaveBeenCalled();

      page.window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
      page.window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
      expect(page.window.scrollTo).toHaveBeenCalledExactlyOnceWith(0, 0);

      nav.scrollTop = 200;
      page.window.location.hash = '#api';
      page.window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
      expect(target.scrollIntoView).toHaveBeenCalledOnce();
      expect(nav.scrollTop).toBe(0);
      expect(page.storage.size).toBe(0);
    });

    it('waits for the initial render before resetting a back-forward cache return', async () => {
      const elements: Record<string, object> = {};
      const page = await setup(null, undefined, { ...disabled, elements, hash: '#api' });
      page.engine.start();
      page.window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
      page.window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
      expect(page.window.scrollTo).not.toHaveBeenCalled();

      const target = { scrollIntoView: vi.fn() };
      elements.api = target;
      page.engine.commitInitialRender();
      expect(target.scrollIntoView).toHaveBeenCalledOnce();
      expect(page.window.scrollTo).not.toHaveBeenCalled();
    });

    it('keeps a reset for an unkeyed reload when startup popstate has no key', async () => {
      const page = await setup(null, undefined, { ...disabled, navigationType: 'reload' });
      page.engine.start();
      page.window.dispatchEvent(Object.assign(new Event('popstate'), { state: null }));
      page.engine.commitInitialRender();
      expect(page.window.scrollTo).toHaveBeenCalledExactlyOnceWith(0, 0);
    });

    it('scrolls back/forward visits to the top, ignoring browser-saved coordinates', async () => {
      const page = await setup(null, undefined, disabled);
      page.engine.start();
      page.engine.commitInitialRender();
      const state = { ...structuredClone(page.history.state), scrollX: 0, scrollY: 900 };
      stubPageFetch();
      page.window.scrollY = 3500;
      const visit = page.engine.prepareVisit('/next');
      await visit.shell;
      await visit.commit();
      page.frame();
      page.window.scrollTo.mockClear();

      page.window.scrollY = 1200;
      Object.assign(page.window.location, { pathname: '/', hash: '' });
      page.history.state = state;
      page.window.dispatchEvent(Object.assign(new Event('popstate'), { state }));
      const back = page.popVisit()!;
      await back.shell;
      await back.commit();
      page.frame();
      expect(page.window.scrollTo).toHaveBeenCalledExactlyOnceWith(0, 0);
      expect(page.storage.size).toBe(0);
    });

    it('scrolls back/forward visits to a percent-encoded hash target', async () => {
      const target = { scrollIntoView: vi.fn() };
      const storage = new Map([['void:scroll:earlier', '{"x":0,"y":700}']]);
      const page = await setup(null, storage, { ...disabled, elements: { café: target } });
      page.engine.start();
      page.engine.commitInitialRender();
      stubPageFetch();
      const visit = page.engine.prepareVisit('/next');
      await visit.shell;
      await visit.commit();
      page.frame();
      page.window.scrollTo.mockClear();

      Object.assign(page.window.location, { pathname: '/', hash: '#caf%C3%A9' });
      const state = { __voidScrollKey: 'earlier' };
      page.history.state = state;
      page.window.dispatchEvent(Object.assign(new Event('popstate'), { state }));
      const back = page.popVisit()!;
      await back.shell;
      await back.commit();
      page.frame();
      expect(target.scrollIntoView).toHaveBeenCalledOnce();
      expect(page.window.scrollTo).not.toHaveBeenCalled();
    });
  });
});

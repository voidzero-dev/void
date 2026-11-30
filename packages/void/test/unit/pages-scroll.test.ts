import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { createPageNavigationEngine } from '../../src/pages/navigation-engine.ts';
import { parseCacheFor } from '../../src/pages/prefetch.ts';

async function setup(
  state: Record<string, unknown> | null = null,
  storage = new Map<string, string>(),
  {
    scrollRestoration,
    elements = {},
    names = {},
    hash = '',
    navigationType,
  }: {
    scrollRestoration?: boolean;
    elements?: Record<string, object>;
    names?: Record<string, Array<{ localName: string }>>;
    hash?: string;
    navigationType?: NavigationTimingType;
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
    scrollTo: vi.fn((x: number, y: number) => {
      windowStub.scrollX = x;
      windowStub.scrollY = y;
    }),
  });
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
    getElementById: (id: string) =>
      id === '__VOID_PAGE_DATA__'
        ? { textContent: JSON.stringify({ component: 'home', props: {} }) }
        : id === 'app'
          ? { getAttribute: () => null }
          : (elements[id] ?? null),
    getElementsByName: (name: string) => names[name] ?? [],
    head: { querySelectorAll: () => [], querySelector: () => null },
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
    frame: () => frames.splice(0).forEach((callback) => callback(0)),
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

describe('Pages scroll restoration', () => {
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
    expect(returned.window.scrollTo).toHaveBeenCalledExactlyOnceWith(40, 3500);
    expect(returned.history.state).toEqual(departing);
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
    expect(page.window.scrollTo).toHaveBeenCalledExactlyOnceWith(40, 3500);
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
    expect(page.window.scrollTo).toHaveBeenCalledExactlyOnceWith(40, 3500);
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
    expect(returned.window.scrollTo).toHaveBeenCalledExactlyOnceWith(0, 3500);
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
    expect(returned.window.scrollTo).toHaveBeenCalledExactlyOnceWith(0, 900);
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

    it.each([
      ['an ID', '#api', 'api', false],
      ['a percent-encoded ID', '#caf%C3%A9', 'café', false],
      ['an ID with a literal percent sign', '#100%-caf%C3%A9', '100%-café', false],
      ['a named anchor', '#api', 'api', true],
      ['a percent-encoded named anchor', '#caf%C3%A9', 'café', true],
    ])('scrolls to %s', async (_, hash, name, named) => {
      const target = { localName: 'a', scrollIntoView: vi.fn() };
      const field = { localName: 'input', scrollIntoView: vi.fn() };
      const page = await setup({ __voidScrollKey: 'earlier' }, undefined, {
        ...disabled,
        hash,
        ...(named ? { names: { [name]: [field, target] } } : { elements: { [name]: target } }),
      });
      page.engine.start();
      page.engine.commitInitialRender();
      expect(target.scrollIntoView).toHaveBeenCalledOnce();
      expect(field.scrollIntoView).not.toHaveBeenCalled();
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

    it('keeps a byte order mark when decoding a fragment', async () => {
      const target = { scrollIntoView: vi.fn() };
      const other = { scrollIntoView: vi.fn() };
      const page = await setup({ __voidScrollKey: 'earlier' }, undefined, {
        ...disabled,
        hash: '#%EF%BB%BFintro',
        elements: { '\uFEFFintro': target, intro: other },
      });
      page.engine.start();
      page.engine.commitInitialRender();
      expect(target.scrollIntoView).toHaveBeenCalledOnce();
      expect(other.scrollIntoView).not.toHaveBeenCalled();
    });

    it('prefers an ID to a named anchor, and the fragment as written to its decoded form', async () => {
      const byId = { scrollIntoView: vi.fn() };
      const named = { localName: 'a', scrollIntoView: vi.fn() };
      const decoded = { scrollIntoView: vi.fn() };
      const page = await setup({ __voidScrollKey: 'earlier' }, undefined, {
        ...disabled,
        hash: '#a%20b',
        elements: { 'a%20b': byId, 'a b': decoded },
        names: { 'a%20b': [named] },
      });
      page.engine.start();
      page.engine.commitInitialRender();
      expect(byId.scrollIntoView).toHaveBeenCalledOnce();
      expect(named.scrollIntoView).not.toHaveBeenCalled();
      expect(decoded.scrollIntoView).not.toHaveBeenCalled();
    });

    it('scrolls an empty fragment to the top, not to an anchor with an empty name', async () => {
      const anchor = { localName: 'a', scrollIntoView: vi.fn() };
      const page = await setup({ __voidScrollKey: 'earlier' }, undefined, {
        ...disabled,
        hash: '#',
        names: { '': [anchor] },
      });
      page.engine.start();
      page.engine.commitInitialRender();
      expect(anchor.scrollIntoView).not.toHaveBeenCalled();
      expect(page.window.scrollTo).toHaveBeenCalledExactlyOnceWith(0, 0);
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
      const page = await setup(null, undefined, { ...disabled, elements: { api: target } });
      page.engine.start();
      page.engine.commitInitialRender();
      page.window.scrollY = 3500;
      page.window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: false }));
      expect(page.window.scrollTo).not.toHaveBeenCalled();

      page.window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
      page.window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
      expect(page.window.scrollTo).toHaveBeenCalledExactlyOnceWith(0, 0);

      page.window.location.hash = '#api';
      page.window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
      expect(target.scrollIntoView).toHaveBeenCalledOnce();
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

    it('scrolls back/forward visits to the hash target', async () => {
      const target = { scrollIntoView: vi.fn() };
      const storage = new Map([['void:scroll:earlier', '{"x":0,"y":700}']]);
      const page = await setup(null, storage, { ...disabled, elements: { section: target } });
      page.engine.start();
      page.engine.commitInitialRender();
      stubPageFetch();
      const visit = page.engine.prepareVisit('/next');
      await visit.shell;
      await visit.commit();
      page.frame();
      page.window.scrollTo.mockClear();

      Object.assign(page.window.location, { pathname: '/', hash: '#section' });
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

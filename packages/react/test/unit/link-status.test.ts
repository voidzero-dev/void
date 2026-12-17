// @vitest-environment happy-dom

import {
  act,
  createElement,
  Fragment,
  Profiler,
  startTransition,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
} from 'react';
import type { ReactNode } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vite-plus/test';
import { createNavigationStore, createSsrRouter, idleNavigationState } from 'void/pages-client';
import type { LinkStatus, NavigationState } from 'void/pages-client';
import {
  NavigationContext,
  NavigationStoreContext,
  RouterContext,
} from '../../src/runtime/context.ts';
import { Link, useLinkStatus } from '../../src/runtime/link.tsx';
import type { LinkProps } from '../../src/runtime/link.tsx';
import { RouterNavigationProvider, useNavigation } from '../../src/runtime/use-navigation.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('keeps the status object until current, active or pending changes', () => {
  const router = createSsrRouter('/posts');
  const hookStatuses: Array<LinkStatus> = [];
  const linkStatuses: Array<LinkStatus> = [];
  function Item() {
    hookStatuses.push(useLinkStatus('/about', { data: { page: 1 } }));
    const props: LinkProps = {
      href: '/about',
      data: { page: 1 },
      children: (status) => {
        linkStatuses.push(status);
        return 'About';
      },
    };
    return createElement(Link, props);
  }
  const visiting = (path: string): NavigationState => ({
    state: 'loading',
    location: new URL(path, router.url),
    method: 'GET',
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  const render = (navigation: NavigationState) =>
    act(() => {
      root.render(
        createElement(
          RouterContext.Provider,
          { value: router },
          createElement(NavigationContext.Provider, { value: navigation }, createElement(Item)),
        ),
      );
    });
  try {
    render(visiting('/posts/1'));
    render(visiting('/posts/2'));
    render(visiting('/about?page=1'));

    for (const statuses of [hookStatuses, linkStatuses]) {
      expect(statuses).toHaveLength(3);
      expect(statuses[1]).toBe(statuses[0]);
      expect(statuses[2]).toEqual({ current: false, active: false, pending: true });
    }
  } finally {
    act(() => root.unmount());
  }
});

it('re-renders only the Link contents whose pending state a visit changes', () => {
  const router = createSsrRouter('/posts');
  const hrefs = ['/posts/1', '/posts/2', '/posts/3'];
  const renders = new Map<string, number>();
  const hookStatuses: Array<LinkStatus> = [];
  function PendingProbe() {
    const status = useLinkStatus('/posts/2');
    useLayoutEffect(() => {
      hookStatuses.push(status);
    }, [status]);
    return null;
  }
  const countedLink = (href: string): LinkProps => ({
    href,
    children: () => {
      renders.set(href, (renders.get(href) ?? 0) + 1);
      return href;
    },
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  const pendingHrefs = () =>
    Array.from(container.querySelectorAll('[data-void-pending]'), (el) => el.getAttribute('href'));
  const contents = createElement(
    Fragment,
    null,
    createElement(PendingProbe),
    hrefs.map((href) => createElement(Link, { key: href, ...countedLink(href) })),
  );
  const render = (navigation: NavigationState) =>
    act(() => {
      root.render(
        createElement(
          RouterContext.Provider,
          { value: router },
          createElement(NavigationContext.Provider, { value: navigation }, contents),
        ),
      );
    });
  try {
    render(idleNavigationState());
    render({ state: 'loading', location: new URL('/posts/2', router.url), method: 'GET' });
    expect(pendingHrefs()).toEqual(['/posts/2']);
    expect(Object.fromEntries(renders)).toEqual({ '/posts/1': 1, '/posts/2': 2, '/posts/3': 1 });

    render({ state: 'loading', location: new URL('/posts/3', router.url), method: 'GET' });
    render(idleNavigationState());
    expect(pendingHrefs()).toEqual([]);
    expect(Object.fromEntries(renders)).toEqual({ '/posts/1': 1, '/posts/2': 3, '/posts/3': 3 });
    expect(hookStatuses.map((status) => status.pending)).toEqual([false, true, false]);
  } finally {
    act(() => root.unmount());
  }
});

it('hydrates Links as the server rendered them while a visit is loading', () => {
  const router = createSsrRouter('/posts');
  const props: LinkProps = { href: '/posts/2', children: 'Post 2' };
  const container = document.createElement('div');
  container.innerHTML = renderToString(
    createElement(RouterContext.Provider, { value: router }, createElement(Link, props)),
  );
  const navigation: NavigationState = {
    state: 'loading',
    location: new URL('/posts/2', router.url),
    method: 'GET',
  };
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  const recoverableErrors: Array<unknown> = [];
  let root: ReturnType<typeof hydrateRoot> | undefined;
  try {
    act(() => {
      root = hydrateRoot(
        container,
        createElement(
          RouterContext.Provider,
          { value: router },
          createElement(
            NavigationStoreContext.Provider,
            { value: createNavigationStore(navigation) },
            createElement(Link, props),
          ),
        ),
        { onRecoverableError: (error) => recoverableErrors.push(error) },
      );
    });
    expect(recoverableErrors).toEqual([]);
    expect(consoleError).not.toHaveBeenCalled();
    expect(container.querySelector('a')?.hasAttribute('data-void-pending')).toBe(true);
  } finally {
    consoleError.mockRestore();
    act(() => root?.unmount());
  }
});

it('re-renders only the store readers whose selection a visit changes', () => {
  const router = createSsrRouter('/posts');
  let setNavigation!: (navigation: NavigationState) => void;
  const expose = (set: typeof setNavigation) => {
    setNavigation = set;
  };
  function Router({ children }: { children: ReactNode }) {
    const [navigation, set] = useState(idleNavigationState);
    useLayoutEffect(() => expose(set), [set]);
    return createElement(RouterNavigationProvider, { value: navigation }, children);
  }
  const hrefs = ['/posts/1', '/posts/2', '/posts/3'];
  const renders = new Map<string, number>();
  const states: Array<string> = [];
  const countedLink = (href: string) =>
    createElement(
      Profiler,
      {
        key: href,
        id: href,
        onRender: () => renders.set(href, (renders.get(href) ?? 0) + 1),
      },
      createElement(Link, { href }, href),
    );
  const contextStates: Array<string> = [];
  function NavigationProbe() {
    const { state } = useNavigation();
    const { pending } = useLinkStatus('/posts/2');
    useLayoutEffect(() => {
      states.push(state + '/' + pending);
    }, [state, pending]);
    return null;
  }
  function ContextProbe() {
    const { state } = useContext(NavigationContext);
    useLayoutEffect(() => {
      contextStates.push(state);
    }, [state]);
    return null;
  }
  const container = document.createElement('div');
  const root = createRoot(container);
  const pendingHrefs = () =>
    Array.from(container.querySelectorAll('[data-void-pending]'), (el) => el.getAttribute('href'));
  try {
    act(() => {
      root.render(
        createElement(
          RouterContext.Provider,
          { value: router },
          createElement(
            Router,
            null,
            createElement(NavigationProbe),
            createElement(ContextProbe),
            hrefs.map(countedLink),
          ),
        ),
      );
    });
    expect(pendingHrefs()).toEqual([]);

    act(() =>
      setNavigation({
        state: 'loading',
        location: new URL('/posts/2', router.url),
        method: 'GET',
      }),
    );
    expect(pendingHrefs()).toEqual(['/posts/2']);
    expect(Object.fromEntries(renders)).toEqual({ '/posts/1': 1, '/posts/2': 2, '/posts/3': 1 });

    act(() => setNavigation(idleNavigationState()));
    expect(pendingHrefs()).toEqual([]);
    expect(Object.fromEntries(renders)).toEqual({ '/posts/1': 1, '/posts/2': 3, '/posts/3': 1 });
    expect(states).toEqual(['idle/false', 'loading/true', 'idle/false']);
    expect(contextStates).toEqual(['idle', 'loading', 'idle']);
  } finally {
    act(() => root.unmount());
  }
});

function finishVisit(container: HTMLElement, PageB: () => ReactNode, layout: ReactNode = null) {
  const router = createSsrRouter('/a');
  type Shown = { page: 'a' | 'b'; navigation: NavigationState };
  let show!: (shown: Shown) => void;
  const expose = (set: typeof show) => {
    show = set;
  };
  function App() {
    const [shown, setShown] = useState<Shown>({ page: 'a', navigation: idleNavigationState() });
    useLayoutEffect(() => expose(setShown), []);
    return createElement(
      RouterContext.Provider,
      { value: router },
      createElement(
        RouterNavigationProvider,
        { value: shown.navigation },
        layout,
        shown.page === 'a' ? 'A' : createElement(PageB),
      ),
    );
  }
  const root = createRoot(container);
  const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  act(() => root.render(createElement(App)));
  act(() =>
    show({
      page: 'a',
      navigation: { state: 'loading', location: new URL('/b', router.url), method: 'GET' },
    }),
  );
  // Outside act(), React schedules the transition's effects as it does in the browser.
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
  startTransition(() => show({ page: 'b', navigation: idleNavigationState() }));
  return () => {
    actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
    act(() => root.unmount());
  };
}

/** React paints only after a commit's synchronous work, so a microtask sees what the user would. */
function useBeforePaint(paint: () => void) {
  useLayoutEffect(() => {
    queueMicrotask(paint);
  }, [paint]);
}

it('paints readers and Links a visit mounts with the navigation that commits them', async () => {
  const painted: Array<string> = [];
  const container = document.createElement('div');
  const paint = () => {
    const probe = container.querySelector('p');
    const link = container.querySelector('a');
    painted.push(
      `${probe?.dataset.state}/${probe?.dataset.pending}/${link?.hasAttribute('data-void-pending')}`,
    );
  };
  function PageB() {
    const { state } = useNavigation();
    const { pending } = useLinkStatus('/b');
    useBeforePaint(paint);
    return createElement(
      Fragment,
      null,
      createElement('p', { 'data-state': state, 'data-pending': String(pending) }),
      createElement(Link, { href: '/b' }, 'B'),
    );
  }
  const unmount = finishVisit(container, PageB);
  try {
    await vi.waitFor(() => expect(painted).toHaveLength(1));
    expect(painted).toEqual(['idle/false/false']);
  } finally {
    unmount();
  }
});

it('keeps effects after paint when a finished visit changes no reader', async () => {
  const order: Array<string> = [];
  const paint = () => order.push('paint');
  function PageB() {
    useBeforePaint(paint);
    useEffect(() => {
      order.push('effect');
    }, []);
    return createElement(Link, { href: '/other' }, 'Other');
  }
  const unmount = finishVisit(
    document.createElement('div'),
    PageB,
    createElement(Link, { href: '/c' }, 'C'),
  );
  try {
    await vi.waitFor(() => expect(order).toHaveLength(2));
    expect(order).toEqual(['paint', 'effect']);
  } finally {
    unmount();
  }
});

it('commits useNavigation() with the update that starts a visit', () => {
  const router = createSsrRouter('/posts');
  let start!: () => void;
  const expose = (next: () => void) => {
    start = next;
  };
  const effects: Array<string> = [];
  function Router({ children }: { children: ReactNode }) {
    const [navigation, setNavigation] = useState(idleNavigationState);
    const [started, setStarted] = useState(false);
    useLayoutEffect(() =>
      expose(() => {
        setStarted(true);
        setNavigation({
          state: 'loading',
          location: new URL('/posts/2', router.url),
          method: 'GET',
        });
      }),
    );
    return createElement(
      RouterNavigationProvider,
      { value: navigation },
      createElement(Probe, { started }),
      children,
    );
  }
  function Probe({ started }: { started: boolean }) {
    const { state } = useNavigation();
    useEffect(() => {
      effects.push(started + '/' + state);
    }, [started, state]);
    return null;
  }
  const root = createRoot(document.createElement('div'));
  try {
    act(() => {
      root.render(
        createElement(RouterContext.Provider, { value: router }, createElement(Router, null)),
      );
    });
    act(() => start());
    expect(effects).toEqual(['false/idle', 'true/loading']);
  } finally {
    act(() => root.unmount());
  }
});

it('commits a render-prop Link with the update that starts a visit', () => {
  const router = createSsrRouter('/posts');
  let start!: () => void;
  const expose = (next: () => void) => {
    start = next;
  };
  const effects: Array<string> = [];
  function Status({ started, pending }: { started: boolean; pending: boolean }) {
    useEffect(() => {
      effects.push(started + '/' + pending);
    }, [started, pending]);
    return null;
  }
  function Router() {
    const [navigation, setNavigation] = useState(idleNavigationState);
    const [started, setStarted] = useState(false);
    useLayoutEffect(() =>
      expose(() => {
        setStarted(true);
        setNavigation({
          state: 'loading',
          location: new URL('/posts/2', router.url),
          method: 'GET',
        });
      }),
    );
    const props: LinkProps = {
      href: '/posts/2',
      children: ({ pending }) => createElement(Status, { started, pending }),
    };
    return createElement(
      RouterNavigationProvider,
      { value: navigation },
      createElement(Link, props),
    );
  }
  const root = createRoot(document.createElement('div'));
  try {
    act(() => {
      root.render(
        createElement(RouterContext.Provider, { value: router }, createElement(Router, null)),
      );
    });
    act(() => start());
    expect(effects).toEqual(['false/false', 'true/true']);
  } finally {
    act(() => root.unmount());
  }
});

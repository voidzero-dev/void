// @vitest-environment happy-dom

import { act, createElement, Fragment, useLayoutEffect } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vite-plus/test';
import { createSsrRouter, idleNavigationState, navigationPendingPath } from 'void/pages-client';
import type { LinkStatus, NavigationState } from 'void/pages-client';
import {
  NavigationContext,
  NavigationStoreContext,
  RouterContext,
} from '../../src/runtime/context.ts';
import type { NavigationStore } from '../../src/runtime/context.ts';
import { Link, useLinkStatus } from '../../src/runtime/link.tsx';
import type { LinkProps } from '../../src/runtime/link.tsx';
import { useNavigation } from '../../src/runtime/use-navigation.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function testStore(initial: NavigationState): NavigationStore & {
  set(navigation: NavigationState): void;
} {
  const idle = idleNavigationState();
  let snapshot = initial;
  const listeners = new Set<() => void>();
  const pending = new Map<string, Set<() => void>>();
  const subscribers = new Map<string, (listener: () => void) => () => void>();
  return {
    getSnapshot: () => snapshot,
    getServerSnapshot: () => (snapshot.state === 'idle' ? snapshot : idle),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    subscribePending(path) {
      let subscribe = subscribers.get(path);
      if (!subscribe) {
        subscribe = (listener) => {
          const set = pending.get(path) ?? new Set();
          pending.set(path, set.add(listener));
          return () => set.delete(listener);
        };
        subscribers.set(path, subscribe);
      }
      return subscribe;
    },
    set(navigation) {
      const paths = new Set([navigationPendingPath(snapshot), navigationPendingPath(navigation)]);
      snapshot = navigation;
      for (const listener of listeners) {
        listener();
      }
      for (const path of paths) {
        for (const listener of path === undefined ? [] : (pending.get(path) ?? [])) {
          listener();
        }
      }
    },
  };
}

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
            { value: testStore(navigation) },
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
  const store = testStore(idleNavigationState());
  const hrefs = ['/posts/1', '/posts/2', '/posts/3'];
  const renders = new Map<string, number>();
  const states: Array<string> = [];
  const countedLink = (href: string): LinkProps => ({
    href,
    children: () => {
      renders.set(href, (renders.get(href) ?? 0) + 1);
      return href;
    },
  });
  function NavigationProbe() {
    const { state } = useNavigation();
    const { pending } = useLinkStatus('/posts/2');
    useLayoutEffect(() => {
      states.push(state + '/' + pending);
    }, [state, pending]);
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
            NavigationStoreContext.Provider,
            { value: store },
            createElement(NavigationProbe),
            hrefs.map((href) => createElement(Link, { key: href, ...countedLink(href) })),
            createElement(
              NavigationContext.Provider,
              {
                value: {
                  state: 'loading',
                  location: new URL('/scoped', router.url),
                  method: 'GET',
                },
              },
              createElement(Link, { href: '/scoped' }, 'Scoped'),
            ),
          ),
        ),
      );
    });
    expect(pendingHrefs()).toEqual(['/scoped']);

    act(() =>
      store.set({ state: 'loading', location: new URL('/posts/2', router.url), method: 'GET' }),
    );
    expect(pendingHrefs()).toEqual(['/posts/2', '/scoped']);
    expect(Object.fromEntries(renders)).toEqual({ '/posts/1': 1, '/posts/2': 2, '/posts/3': 1 });

    act(() => store.set(idleNavigationState()));
    expect(pendingHrefs()).toEqual(['/scoped']);
    expect(Object.fromEntries(renders)).toEqual({ '/posts/1': 1, '/posts/2': 3, '/posts/3': 1 });
    expect(states).toEqual(['idle/false', 'loading/true', 'idle/false']);
  } finally {
    act(() => root.unmount());
  }
});

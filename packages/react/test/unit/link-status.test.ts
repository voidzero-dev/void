// @vitest-environment happy-dom

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vite-plus/test';
import { createSsrRouter, idleNavigationState } from 'void/pages-client';
import type { LinkStatus, NavigationState } from 'void/pages-client';
import { NavigationContext, RouterContext } from '../../src/runtime/context.ts';
import { Link, useLinkStatus } from '../../src/runtime/link.tsx';
import type { LinkProps } from '../../src/runtime/link.tsx';
import {
  createNavigationStore,
  LinkNavigationContext,
} from '../../src/runtime/navigation-store.ts';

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

it('re-renders only the Links whose pending state a visit changes', () => {
  const router = createSsrRouter('/posts');
  const store = createNavigationStore(idleNavigationState());
  const hrefs = ['/posts/1', '/posts/2', '/posts/3'];
  const renders = new Map<string, number>();
  const hookStatuses: Array<LinkStatus> = [];
  function PendingProbe() {
    hookStatuses.push(useLinkStatus('/posts/2'));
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
  try {
    act(() => {
      root.render(
        createElement(
          RouterContext.Provider,
          { value: router },
          createElement(
            LinkNavigationContext.Provider,
            { value: store },
            createElement(PendingProbe),
            hrefs.map((href) => createElement(Link, { key: href, ...countedLink(href) })),
          ),
        ),
      );
    });

    act(() => {
      store.set({ state: 'loading', location: new URL('/posts/2', router.url), method: 'GET' });
    });
    expect(pendingHrefs()).toEqual(['/posts/2']);
    expect(Object.fromEntries(renders)).toEqual({ '/posts/1': 1, '/posts/2': 2, '/posts/3': 1 });

    act(() => {
      store.set({ state: 'loading', location: new URL('/posts/3', router.url), method: 'GET' });
    });
    act(() => {
      store.set(idleNavigationState());
    });
    expect(pendingHrefs()).toEqual([]);
    expect(Object.fromEntries(renders)).toEqual({ '/posts/1': 1, '/posts/2': 3, '/posts/3': 3 });
    expect(hookStatuses.map((status) => status.pending)).toEqual([false, true, false]);
  } finally {
    act(() => root.unmount());
  }
});

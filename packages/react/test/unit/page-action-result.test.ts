// @vitest-environment happy-dom

import { createHash } from 'node:crypto';
import { act, createElement, useState } from 'react';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import { action } from '../../src/runtime/action.ts';
import { startReactPages } from '../../src/runtime/pages-client.ts';

declare module 'void/routes' {
  interface PageActionMap {
    '/react-preview': { body: Record<string, unknown>; result: string };
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

it('settles a result-only action at the React shell without committing another page', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  document.body.innerHTML = '<div id="app" data-void-ssr="false"></div>';
  const data = document.createElement('script');
  data.id = '__VOID_PAGE_DATA__';
  data.textContent = JSON.stringify({ component: 'home', props: {}, url: '/' });
  document.body.append(data);
  const fetch = vi.fn(
    async () =>
      new Response('[{"result":1},"saved"]', {
        headers: {
          'Content-Type': 'application/vnd.void.action-result+json',
          'X-VoidPages-Action-Result': createHash('sha256').update('/react-preview').digest('hex'),
        },
      }),
  );
  vi.stubGlobal('fetch', fetch);
  function Home() {
    const [draft, setDraft] = useState('initial');
    return createElement('button', { onClick: () => setDraft('local draft') }, draft);
  }
  await act(async () => {
    await startReactPages({
      components: { home: async () => ({ default: Home }) },
      layoutTree: {},
      routeMeta: {},
      matchRoute: () => 'home',
      prefetchHoverDelay: 0,
      prefetchDefaultCacheFor: { stale: 0, expires: 0 },
      viewTransitions: false,
      staticPageData: false,
      staticPageDataFastPath: false,
    });
  });
  const button = document.querySelector('button');
  act(() => button?.click());
  const push = vi.spyOn(history, 'pushState');
  const replace = vi.spyOn(history, 'replaceState');
  const scroll = vi.spyOn(window, 'scrollTo');
  const url = location.href;
  await act(async () => {
    expect(await action('/react-preview')).toEqual({
      ok: true,
      pageData: undefined,
      result: 'saved',
    });
  });
  expect(document.querySelector('button')).toBe(button);
  expect(button?.textContent).toBe('local draft');
  expect(location.href).toBe(url);
  expect(push).not.toHaveBeenCalled();
  expect(replace).not.toHaveBeenCalled();
  expect(scroll).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledOnce();
});

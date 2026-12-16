// @vitest-environment happy-dom

import { act, createElement, useState } from 'react';
import type { ReactElement } from 'react';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import { pageActionTargetId } from '../../../void/src/pages/action-key.ts';
import { action } from '../../src/runtime/action.ts';
import { startReactPages } from '../../src/runtime/pages-client.ts';
import { useForm } from '../../src/runtime/use-form.ts';

declare module 'void/routes' {
  interface PageActionMap {
    '/react-preview': { body: Record<string, unknown>; result: string };
  }
}

interface FormRef<T> {
  current: T | null;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

async function startPage(fetch: (url: string) => Promise<Response>, Home: () => ReactElement) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  history.replaceState(null, '', '/draft?view=edit#note');
  document.body.innerHTML = '<div id="app" data-void-ssr="false"></div>';
  const data = document.createElement('script');
  data.id = '__VOID_PAGE_DATA__';
  data.textContent = JSON.stringify({ component: 'home', props: {}, url: '/draft?view=edit' });
  document.body.append(data);
  vi.stubGlobal('fetch', fetch);
  await act(async () => {
    await startReactPages({
      components: { home: async () => ({ default: Home }) },
      boundaryManifest: {
        plans: {
          'root-not-found': {
            id: 'root-not-found',
            componentId: '_not-found',
            filePath: '_not-found.tsx',
            directory: '',
            kind: 'not-found',
            source: 'root-not-found',
            layouts: [],
          },
        },
        pages: {},
        root: 'root-not-found',
      },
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
}

function resultResponse(target: string): Response {
  return new Response('[{"result":1},"saved"]', {
    headers: {
      'Content-Type': 'application/vnd.void.action-result+json',
      'X-VoidPages-Action-Result': pageActionTargetId(new URL(target, location.origin)),
    },
  });
}

it.each([200, 422])('keeps the current page after a %i action result', async (status) => {
  const fetch = vi.fn(async (target: string) => {
    if (status === 422) {
      return Response.json({ errors: { name: 'Required' } }, { status });
    }
    return resultResponse(target);
  });
  function Home() {
    const [draft, setDraft] = useState('initial');
    const [broken, setBroken] = useState(false);
    if (broken) {
      throw new Error('Page render failed');
    }
    return createElement(
      'main',
      null,
      createElement('button', { onClick: () => setDraft('local draft') }, draft),
      createElement('button', { id: 'break-page', onClick: () => setBroken(true) }, 'Break page'),
    );
  }
  await startPage(fetch, Home);
  const url = location.href;

  const button = document.querySelector('button');
  act(() => button?.click());
  const push = vi.spyOn(history, 'pushState');
  const replace = vi.spyOn(history, 'replaceState');
  const scroll = vi.spyOn(window, 'scrollTo');
  await act(async () => {
    const reply = await action('/react-preview');
    if (status === 422) {
      expect(reply).toMatchObject({
        ok: false,
        error: { status, body: { errors: { name: 'Required' } } },
      });
    } else {
      expect(reply).toEqual({ ok: true, pageData: undefined, result: 'saved' });
    }
  });
  expect(document.querySelector('button')).toBe(button);
  expect(button?.textContent).toBe('local draft');
  expect(location.href).toBe(url);
  expect(push).not.toHaveBeenCalled();
  expect(replace).not.toHaveBeenCalled();
  expect(scroll).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledOnce();

  // React's act() rethrows render failures instead of calling the root's error handler.
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
  // Browsers have reportError; happy-dom does not.
  const reportError = vi.fn();
  vi.stubGlobal('reportError', reportError);
  document.querySelector<HTMLButtonElement>('#break-page')?.click();
  await vi.waitFor(() => {
    expect(document.querySelector('main a')?.textContent).toBe('Try again');
  });
  expect({
    address: location.href,
    retry: document.querySelector('main a')?.getAttribute('href'),
  }).toEqual({ address: url, retry: url });
  expect(reportError).toHaveBeenCalledOnce();
});

it('keeps the page and reports the result when useForm() submits a reload: false action', async () => {
  const fetch = vi.fn(async (target: string) => resultResponse(target));
  const onSuccess = vi.fn();
  type Form = ReturnType<typeof useForm<'/react-preview'>>;
  const formRef: FormRef<Form> = { current: null };
  function Home() {
    const draft = useForm('/react-preview', { name: 'initial' }, { onSuccess });
    formRef.current = draft;
    return createElement(
      'main',
      null,
      createElement(
        'button',
        { onClick: () => void draft.post(new FormData()) },
        String(draft.data.name),
      ),
    );
  }
  await startPage(fetch, Home);
  const url = location.href;
  const button = document.querySelector('button');
  const push = vi.spyOn(history, 'pushState');
  const replace = vi.spyOn(history, 'replaceState');
  const scroll = vi.spyOn(window, 'scrollTo');

  await act(async () => {
    button?.click();
  });
  await vi.waitFor(() => {
    expect(onSuccess).toHaveBeenCalledWith('saved');
  });

  expect(formRef.current?.result).toBe('saved');
  expect(formRef.current?.wasSuccessful).toBe(true);
  expect(document.querySelector('button')).toBe(button);
  expect(location.href).toBe(url);
  expect(push).not.toHaveBeenCalled();
  expect(replace).not.toHaveBeenCalled();
  expect(scroll).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledOnce();
});

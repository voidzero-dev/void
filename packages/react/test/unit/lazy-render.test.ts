import { createElement, lazy, Suspense } from 'react';
import type { FunctionComponent } from 'react';
import { expect, it, vi } from 'vite-plus/test';
import { recordPageRenderModules, recordRenderImport } from 'void/_pages-render';
import { openRequest } from '../../../void/src/runtime/request-scope.ts';
import { recordLazy } from '../../src/runtime/lazy-render.ts';
import { renderReactPage } from '../../src/runtime/pages-server.ts';

type LoadedComponent = { default: FunctionComponent };

const loaded: LoadedComponent = { default: () => createElement('p', null, 'lazy content') };

/** Renders a page as one request. Resolves with the CSS modules its head links and its HTML. */
async function renderPage(component: FunctionComponent) {
  return await openRequest(async () => {
    const readRenderModules = recordPageRenderModules();
    let head: Array<string> = [];
    const stream = await renderReactPage({
      pageObj: {
        component: 'page',
        props: {},
        url: '/',
        params: {},
        query: {},
        shared: {},
        errors: null,
      },
      assetTags: {
        css: '',
        preloads: '',
        body: '',
        async renderedCss(stopped) {
          head = await readRenderModules(stopped);
          return '';
        },
      },
      components: { page: async () => ({ default: () => createElement(component) }) },
      layoutTree: {},
      request: new Request('http://localhost/'),
    });
    return { head, html: new Response(stream).text() };
  }, false);
}

/** An `import()` that settles a few timers later, as the server build records it. */
async function importLazily(module: string): Promise<LoadedComponent> {
  return await recordRenderImport(
    module,
    new Promise<LoadedComponent>((resolve) => {
      setTimeout(() => resolve(loaded), 20);
    }),
  );
}

it('links the modules a factory imports on concurrent first renders and on later ones', async () => {
  const Lazy = recordLazy(lazy, async () => {
    await Promise.resolve();
    return await importLazily('src/Chart.tsx');
  });
  for (const page of await Promise.all([renderPage(Lazy), renderPage(Lazy)])) {
    expect(page.head).toEqual(['src/Chart.tsx']);
    expect(await page.html).toContain('lazy content');
  }
  expect((await renderPage(Lazy)).head).toEqual(['src/Chart.tsx']);
});

it('holds the head for a factory that waits between a failed import and the next', async () => {
  let retry: (() => void) | undefined;
  const paused = new Promise<void>((resolve) => {
    retry = resolve;
  });
  let failed: (() => void) | undefined;
  const firstAttempt = new Promise<void>((resolve) => {
    failed = resolve;
  });
  const Lazy = recordLazy(lazy, async () => {
    try {
      return await recordRenderImport<LoadedComponent>(
        'src/Broken.tsx',
        Promise.reject(new Error('broken module')),
      );
    } catch {
      failed?.();
      await paused;
      return await importLazily('src/Chart.tsx');
    }
  });
  const first = renderPage(Lazy);
  await firstAttempt;
  // This request reaches the component while nothing is loading.
  const second = renderPage(Lazy);
  setTimeout(() => retry?.(), 50);
  for (const page of [await first, await second]) {
    expect(page.head).toEqual(['src/Chart.tsx']);
    await page.html;
  }
});

it("doesn't count the time a failed import takes", async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    const Lazy = recordLazy(lazy, async () => {
      const broken = new Promise<never>((_resolve, reject) => {
        setTimeout(() => reject(new Error('broken module')), 1200);
      });
      await recordRenderImport('src/Broken.tsx', broken).catch(() => {});
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });
      return await importLazily('src/Chart.tsx');
    });
    const page = renderPage(Lazy);
    await vi.advanceTimersByTimeAsync(1300);
    expect((await page).head).toEqual(['src/Chart.tsx']);
  } finally {
    vi.useRealTimers();
  }
});

it('still waits for a component when another one fails', async () => {
  const Broken = recordLazy(lazy, async () => {
    throw new Error('broken component');
  });
  const Lazy = recordLazy(lazy, async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
    return await importLazily('src/Chart.tsx');
  });
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  const page = await renderPage(() =>
    createElement(
      'div',
      null,
      createElement(Suspense, null, createElement(Broken)),
      createElement(Suspense, null, createElement(Lazy)),
    ),
  );
  expect(page.head).toEqual(['src/Chart.tsx']);
  expect(await page.html).toContain('lazy content');
  errors.mockRestore();
});

it('warns once when React has no way to see a lazy component render', () => {
  const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const createLazy: typeof lazy = (factory) => Object.assign(lazy(factory), { _init: undefined });
  recordLazy(createLazy, async () => loaded);
  recordLazy(createLazy, async () => loaded);
  expect(warnings).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Update @void/react'));
  warnings.mockRestore();
});

it('waits a second once for a component whose factory never settles', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    const Lazy = recordLazy(lazy, async (): Promise<LoadedComponent> => {
      await importLazily('src/Chart.tsx');
      return await new Promise<never>(() => {});
    });
    let sent = 0;
    const send = () => void renderPage(Lazy).then(() => sent++);
    send();
    // The import takes 20 ms, which doesn't count.
    await vi.advanceTimersByTimeAsync(1015);
    expect(sent).toBe(0);
    await vi.advanceTimersByTimeAsync(10);
    expect(sent).toBe(1);
    send();
    await vi.advanceTimersByTimeAsync(5);
    expect(sent).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});

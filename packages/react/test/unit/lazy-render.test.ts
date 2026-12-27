import { createElement, lazy } from 'react';
import type { FunctionComponent } from 'react';
import { expect, it } from 'vite-plus/test';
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

it("sends the head before a lazy component whose factory hasn't imported anything", async () => {
  let finish: ((module: LoadedComponent) => void) | undefined;
  const Lazy = recordLazy(
    lazy,
    () =>
      new Promise<LoadedComponent>((resolve) => {
        finish = resolve;
      }),
  );
  const page = await renderPage(Lazy);
  expect(page.head).toEqual([]);
  finish?.(loaded);
  expect(await page.html).toContain('lazy content');
});

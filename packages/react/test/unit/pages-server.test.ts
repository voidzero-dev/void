import { createElement, Suspense, use } from 'react';
import { expect, it } from 'vite-plus/test';
import { DEFERRED_SHELL_DIGEST } from '../../src/runtime/deferred-shell.ts';
import { renderReactPage } from '../../src/runtime/pages-server.ts';
import { usePageQuery } from '../../src/runtime/use-page-query.ts';

it('rejects with the error a page throws while rendering', async () => {
  const boom = new TypeError('page render failed');
  function Page(): never {
    throw boom;
  }

  await expect(
    renderReactPage({
      pageObj: {
        component: 'page',
        props: {},
        url: '/',
        params: {},
        query: {},
        shared: {},
        errors: null,
      },
      assetTags: { css: '', preloads: '', body: '' },
      components: { page: async () => ({ default: Page }) },
      layoutTree: {},
      request: new Request('http://localhost/'),
    }),
  ).rejects.toBe(boom);
});

it('finishes deferred fallbacks without waiting for the separate deferred transport', async () => {
  function Usage({ usage }: { usage: Promise<unknown> }) {
    return createElement('p', null, String(use(usage)));
  }
  function Page({ usage }: { usage: Promise<unknown> }) {
    return createElement(
      Suspense,
      { fallback: createElement('p', null, 'Loading usage') },
      createElement(Usage, { usage }),
    );
  }
  const stream = await renderReactPage({
    pageObj: {
      component: 'page',
      props: {},
      url: '/',
      params: {},
      query: {},
      shared: {},
      errors: null,
      deferredKeys: { usage: 'usage' },
    },
    assetTags: { css: '', preloads: '', body: '' },
    components: { page: async () => ({ default: Page }) },
    layoutTree: {},
    request: new Request('http://localhost/'),
  });
  const html = await new Response(stream).text();
  expect(html).toContain('Loading usage');
  expect(html).toContain(DEFERRED_SHELL_DIGEST);
  expect(html).toContain('</html>');
});

it('renders the validated page query on the server', async () => {
  function Page(): ReturnType<typeof createElement> {
    const query = usePageQuery<{ page: number; status: string }>();
    return createElement('p', null, `${query.status}:${query.page}`);
  }
  const stream = await renderReactPage({
    pageObj: {
      component: 'page',
      props: {},
      url: '/payments?status=paid',
      params: {},
      query: { status: 'paid', page: 2 },
      shared: {},
      errors: null,
    },
    assetTags: { css: '', preloads: '', body: '' },
    components: { page: async () => ({ default: Page }) },
    layoutTree: {},
    request: new Request('http://localhost/'),
  });
  const html = await new Response(stream).text();
  // A page reading `page.page` as a number would throw here if the query were dropped.
  expect(html).toContain('paid:2');
});

function renderSimplePage<P>(
  Page: (props: P) => ReturnType<typeof createElement>,
  deferredKeys?: Record<string, string>,
): Promise<ReadableStream<Uint8Array>> {
  return renderReactPage({
    pageObj: {
      component: 'page',
      props: {},
      url: '/',
      params: {},
      query: {},
      shared: {},
      errors: null,
      deferredKeys,
    },
    assetTags: { css: '', preloads: '', body: '' },
    components: { page: async () => ({ default: Page }) },
    layoutTree: {},
    request: new Request('http://localhost/'),
  });
}

it('keeps a large Suspense boundary that finished during SSR inline', async () => {
  const content = 'x'.repeat(14_000);
  function Page(): ReturnType<typeof createElement> {
    // Wrapped in an element, as real pages are: a Suspense directly under Void's root
    // Suspense can hold a preamble, which React never outlines.
    return createElement(
      'main',
      null,
      createElement(
        Suspense,
        { fallback: createElement('p', null, 'Loading') },
        createElement('p', null, content),
      ),
    );
  }
  const html = await new Response(await renderSimplePage(Page)).text();
  // React would otherwise outline the boundary past its 12.8KB default chunk size and
  // reveal it with $RC after a paint, even though nothing suspended.
  expect(html.includes(`<!--$--><p>${content}</p><!--/$-->`), 'boundary is inline').toBe(true);
  expect(html).not.toContain('<!--$?-->');
  expect(html).not.toContain('<template id="B:0"');
  expect(html).not.toContain('$RC');
  expect(html).not.toContain('Loading');
});

it('still streams a large boundary that suspends after the shell', async () => {
  const content = 'x'.repeat(14_000);
  let resolve!: (value: string) => void;
  const pending = new Promise<string>((r) => {
    resolve = r;
  });
  function Late(): ReturnType<typeof createElement> {
    return createElement('p', null, use(pending));
  }
  function Page(): ReturnType<typeof createElement> {
    return createElement(
      'main',
      null,
      createElement('p', null, content),
      createElement(
        Suspense,
        { fallback: createElement('p', null, 'Loading') },
        createElement(Late),
      ),
    );
  }
  const reader = (await renderSimplePage(Page)).getReader();
  const decoder = new TextDecoder();
  let html = '';
  // Read the shell before the data arrives, so the boundary really is pending when it flushes.
  while (!html.includes('Loading')) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    html += decoder.decode(value, { stream: true });
  }
  resolve('ready');
  for (let r = await reader.read(); !r.done; r = await reader.read()) {
    html += decoder.decode(r.value, { stream: true });
  }
  expect(html.includes(`<p>${content}</p>`), 'shell content is present').toBe(true);
  expect(html).toContain('<!--$?--><template id="B:0"></template><p>Loading</p>');
  expect(html).toContain('<p>ready</p>');
  expect(html).toContain('$RC');
});

it('finishes deferred fallbacks next to large finished boundaries', async () => {
  const content = 'x'.repeat(14_000);
  function Usage({ usage }: { usage: Promise<unknown> }) {
    return createElement('p', null, String(use(usage)));
  }
  function Page({ usage }: { usage: Promise<unknown> }) {
    return createElement(
      'main',
      null,
      createElement(Suspense, { fallback: null }, createElement('p', null, content)),
      createElement(
        Suspense,
        { fallback: createElement('p', null, 'Loading usage') },
        createElement(Usage, { usage }),
      ),
    );
  }
  const html = await new Response(await renderSimplePage(Page, { usage: 'usage' })).text();
  expect(html.includes(`<!--$--><p>${content}</p><!--/$-->`), 'boundary is inline').toBe(true);
  expect(html).toContain('Loading usage');
  expect(html).toContain(DEFERRED_SHELL_DIGEST);
  expect(html).toContain('</html>');
});

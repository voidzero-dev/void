import { describe, expect, it, vi } from 'vite-plus/test';
import {
  createLazyImports,
  loadLazyComponent,
  recordLazyReached,
} from '../../src/pages/render-imports.ts';
import { createClientAssetTags } from '../../src/runtime/routing/assets.ts';
import { renderDefaultNotFoundPage } from '../../src/runtime/routing/error-pages/index.ts';
import { createErrorRenderer } from '../../src/runtime/routing/errors.ts';
import {
  createPageGetHandler,
  createSsrFallback,
  renderDirectoryNotFound,
} from '../../src/runtime/routing/pages.ts';
import { createCspApp, cspNonce, expectNonced } from '../fixtures/csp-page-app.ts';

const HTML = { headers: { Accept: 'text/html' } };

describe('secureHeaders nonce', () => {
  it.each([
    ['the fallback page in dev', true],
    ['the fallback page', false],
  ])('reaches %s', async (_name, dev) => {
    const { app } = createCspApp();
    app.onError(createErrorRenderer({ dev, projectRoot: '/app', homeDir: '/home' }).onError);
    app.get('/boom', () => {
      throw new Error('boom');
    });
    const response = await app.request('/boom', HTML);
    expect(response.status).toBe(500);
    const html = await response.text();
    expect(html).toContain('data-void-page-error');
    expect(html.includes('dev only')).toBe(dev);
    expectNonced(html, cspNonce(response));
  });

  it('reaches the built-in 404 page', async () => {
    const { app } = createCspApp();
    const errors = createErrorRenderer({ projectRoot: '/app', homeDir: '/home' });
    app.notFound((c) => renderDirectoryNotFound(c, errors));
    const response = await app.request('/missing', HTML);
    expect(response.status).toBe(404);
    expectNonced(await response.text(), cspNonce(response));
  });

  it.each([
    ['the default 404.html the build writes', renderDefaultNotFoundPage(), true],
    ['an app-authored 404.html unchanged', '<h1>Custom missing page</h1>', false],
  ])('serves %s', async (_name, page, nonced) => {
    const { app } = createCspApp();
    const errors = createErrorRenderer({ projectRoot: '/app', homeDir: '/home' });
    app.notFound((c) => renderDirectoryNotFound(c, errors));
    const ASSETS = {
      fetch: async (request: Request) =>
        new URL(request.url).pathname === '/404.html'
          ? new Response(page, { headers: { 'content-type': 'text/html' } })
          : new Response(null, { status: 404 }),
    };
    const response = await app.request('/missing.txt', HTML, { ASSETS });
    expect(response.status).toBe(404);
    const html = await response.text();
    if (nonced) {
      expectNonced(html, cspNonce(response));
    } else {
      expect(html).toBe(page);
    }
  });

  it('reaches the asset tags of a custom SSR entry in dev', async () => {
    const { app, routing } = createCspApp();
    app.notFound(
      createSsrFallback({
        routing,
        load: async () => ({
          render: (c, assets) =>
            c.html(`<html><head>${assets.preloads}</head><body>${assets.body}</body></html>`),
        }),
        assets: createClientAssetTags(
          {
            entryId: 'src/client.tsx',
            entryUrl: '/src/client.tsx',
            kind: 'ssr',
            dev: true,
            reactRefresh: true,
          },
          async () => null,
        ),
      }),
    );
    const response = await app.request('/', HTML);
    const html = await response.text();
    expect(html).toContain('/@react-refresh');
    expectNonced(html, cspNonce(response));
  });

  it('keeps the short wait for lazy components on a page the edge cache would keep', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const { app } = createCspApp();
      app.get(
        '/',
        createPageGetHandler({
          componentId: 'index',
          load: async () => ({ loader: () => ({}) }),
          render: async (_page, assetTags) => {
            const component = createLazyImports();
            void loadLazyComponent(component, async () => await new Promise(() => {}));
            recordLazyReached(component);
            await assetTags.renderedCss?.();
            return 'sent';
          },
          assets: async () => ({
            css: '',
            preloads: '',
            body: '',
            importedCss: async () => ({ css: '' }),
          }),
          headConfig: null,
          renderOptions: { renderMode: 'server', edgeCached: true },
        }),
      );
      const response = Promise.resolve(app.request('/', HTML));
      await vi.advanceTimersByTimeAsync(1500);
      const sent = vi.fn();
      void response.then(sent);
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toHaveBeenCalledOnce();
      expect(await (await response).text()).toContain('sent');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reaches the preamble and head scripts of a client-only page', async () => {
    const { app } = createCspApp();
    app.get(
      '/',
      createPageGetHandler({
        componentId: 'index',
        load: async () => ({
          loader: () => ({}),
          head: () => ({ script: [{ innerHTML: 'window.__head = 1' }] }),
        }),
        render: Object.assign(async () => '', {
          preamble: (nonce: string | undefined) =>
            `<script type="module"${nonce ? ` nonce="${nonce}"` : ''}>window.__preamble = 1</script>`,
        }),
        assets: async () => ({ css: '', preloads: '', body: '' }),
        headConfig: null,
        renderOptions: { renderMode: 'client' },
      }),
    );
    const response = await app.request('/', HTML);
    const html = await response.text();
    expect(html).toContain('window.__preamble = 1');
    expect(html).toContain('window.__head = 1');
    expectNonced(html, cspNonce(response));
  });
});

import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createServer } from 'vite';
import type { Plugin, PluginOption, UserConfig } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { createPackageFixtureDir } from './fixture-dir.ts';

type HookWithHandler<T> = { handler: T };
type Hook<T> = T | HookWithHandler<T> | undefined;
type PagesPluginHooks = {
  config?: Hook<(config: Record<string, unknown>, env: { command: 'build' | 'serve' }) => unknown>;
  buildStart?: Hook<() => Promise<void>>;
  load?: Hook<(id: string) => Promise<string | undefined> | string | undefined>;
};
type RenderPage = (...args: Array<never>) => Promise<unknown>;

// Adapter packages typecheck their tests without Void's Worker types, so load the
// Hono app from Void's test fixtures at runtime instead of importing its types.
const csp = (await import(
  join(import.meta.dirname, '../packages/void/test/fixtures/csp-page-app.ts')
)) as {
  expectNonced: (html: string, nonce: string) => void;
  renderInPageRequest: <T>(nonce: string, render: () => Promise<T>) => Promise<T>;
  requestCspPage: (
    render: RenderPage,
    dev: boolean,
    source?: 'custom' | 'custom-scripts-only',
  ) => Promise<{ html: string; nonce: string; csp: string }>;
  requestStreamingCspPage: (
    render: RenderPage,
  ) => Promise<{ html: string; nonce: string; csp: string }>;
};
const { expectNonced, renderInPageRequest, requestCspPage } = csp;

/** Requests a production page with no deferred props under a `secureHeaders` nonce policy. */
export function requestStreamingCspPage(
  render: RenderPage,
): Promise<{ html: string; nonce: string; csp: string }> {
  return csp.requestStreamingCspPage(render);
}

function handler<T>(hook: Hook<T>): T {
  if (hook && typeof hook === 'object' && 'handler' in hook) {
    return hook.handler;
  }
  if (hook === undefined) {
    throw new Error('Expected Vite hook handler.');
  }
  return hook;
}

/**
 * The CSS a page's `useNonce()` style holds. `>` and `&` must reach the browser as written:
 * it doesn't decode entities inside `<style>`, so an escaped rule would break.
 */
export const USE_NONCE_CSS =
  '.csp-use-nonce > b { color: green; } .csp-use-nonce { & i { color: blue; } }';

/**
 * The page's own `<style>`: it carries the nonce, and its CSS is written raw, so `>` and `&`
 * reach the browser unescaped.
 */
function expectUseNonceStyle(html: string, nonce: string): void {
  const style =
    /<style\b([^>]*)>((?:(?!<\/style>)[\s\S])*csp-use-nonce(?:(?!<\/style>)[\s\S])*)<\/style>/.exec(
      html,
    );
  expect(style?.[1]).toContain(`nonce="${nonce}"`);
  expect(style?.[2]).toBe(USE_NONCE_CSS);
}

export type PagesCspFramework = {
  /** The adapter package, which the fixture lives in so its dependencies resolve. */
  packageDir: string;
  /** Page file extension, such as `tsx` or `vue`. */
  extension: string;
  pagesPlugin: (pagesDir: string) => unknown;
  vitePlugins: () => Array<PluginOption>;
  resolve?: UserConfig['resolve'];
  /**
   * `pages/index.<extension>`. It renders the `title` prop, may read the deferred `later`, and
   * renders a `<style>` with `useNonce()` holding {@link USE_NONCE_CSS}.
   */
  page: string;
  /** The adapter's islands plugins, for `pages/index.island.<extension>`. */
  islandsPlugin: (pagesDir: string) => Array<PluginOption> | ReadonlyArray<PluginOption>;
  /** `pages/index.island.<extension>`: a `<style>` with `useNonce()` holding {@link USE_NONCE_CSS}. */
  islandPage: string;
  /**
   * `pages/pending.island.<extension>`: a boundary that never resolves on the server, with the
   * fallback text `Pending fallback`. The page must arrive with the fallback without waiting.
   */
  islandPendingPage?: string;
  /** Text of inline scripts the page must contain, so the nonce check is shown to cover them. */
  inlineScripts?: Array<string>;
};

/**
 * Writes `files` under `root` and loads the page renderer the adapter's build (`production`)
 * or dev server ships, in a Vite SSR server rooted there.
 */
export async function loadPagesRenderer(options: {
  root: string;
  mode: 'production' | 'dev';
  files: Record<string, string>;
  pagesPlugin: (pagesDir: string) => unknown;
  vite: Pick<UserConfig, 'resolve' | 'ssr' | 'plugins'>;
}): Promise<{ renderPage: RenderPage; close: () => Promise<void> }> {
  const { root } = options;
  await Promise.all(
    Object.entries(options.files).map(async ([file, source]) => {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), source);
    }),
  );
  const pages = options.pagesPlugin(join(root, 'pages')) as PagesPluginHooks;
  handler(pages.config)({}, { command: options.mode === 'dev' ? 'serve' : 'build' });
  await handler(pages.buildStart).call({});
  const rendererCode = await handler(pages.load)('\0virtual:void-pages-renderer');
  const renderer: Plugin = {
    name: 'test-renderer',
    resolveId: (id) => (id === 'virtual:test-renderer' ? '\0virtual:test-renderer' : undefined),
    load: (id) => (id === '\0virtual:test-renderer' ? rendererCode : undefined),
  };
  const server = await createServer({
    root,
    configFile: false,
    cacheDir: join(root, '.vite'),
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false },
    ...options.vite,
    plugins: [...(options.vite.plugins ?? []), renderer],
  });
  const { renderPage } = (await server.ssrLoadModule('virtual:test-renderer')) as {
    renderPage: RenderPage;
  };
  return { renderPage, close: () => server.close() };
}

/**
 * Renders a page with each mode's generated renderer under a strict nonce CSP
 * from Hono's `secureHeaders`, and checks that every tag the policy governs
 * carries the request's nonce.
 */
export function definePagesCspContract(framework: PagesCspFramework): void {
  describe.each(['production', 'dev'] as const)('%s', (mode) => {
    let root: string;
    let close: () => Promise<void>;
    let renderPage: RenderPage;

    beforeAll(async () => {
      root = await createPackageFixtureDir(framework.packageDir, '.tmp-csp-nonce-');
      ({ renderPage, close } = await loadPagesRenderer({
        root,
        mode,
        files: { [`pages/index.${framework.extension}`]: framework.page },
        pagesPlugin: framework.pagesPlugin,
        vite: { resolve: framework.resolve, plugins: framework.vitePlugins() },
      }));
    });

    afterAll(async () => {
      await close?.();
      await rm(root, { recursive: true, force: true });
    });

    it('adds the secureHeaders nonce to every script and style', async () => {
      const { html, nonce, csp } = await requestCspPage(renderPage, mode === 'dev');
      expectNonced(html, nonce);
      // The policy already allows the nonce for styles, so it stays as the app wrote it.
      expect(csp.match(/'nonce-/g)).toHaveLength(2);
      expect(html).toContain('window.__head = 1');
      // The page's own style carries the nonce useNonce() returned on the server.
      expectUseNonceStyle(html, nonce);
      // Vite's preload helper and useNonce() read it in the browser, in dev and production.
      expect(html).toContain(`<meta property="csp-nonce" nonce="${nonce}">`);
      for (const script of framework.inlineScripts ?? []) {
        expect(html).toContain(script);
      }
      if (mode === 'dev') {
        expect(html).toContain('h1{color:red}');
      }
    });

    it('uses a nonce the app sets itself without secureHeaders', async () => {
      const { html, nonce, csp } = await requestCspPage(renderPage, mode === 'dev', 'custom');
      expectNonced(html, nonce);
      expect(csp.match(/'nonce-/g)).toHaveLength(2);
    });

    it('allows dev styles when the app lists its nonce for scripts only', async () => {
      const { html, nonce, csp } = await requestCspPage(
        renderPage,
        mode === 'dev',
        'custom-scripts-only',
      );
      expectNonced(html, nonce);
      expect(csp.includes(`style-src 'self' 'nonce-${nonce}'`)).toBe(mode === 'dev');
    });
  });

  describe('island page', () => {
    let root: string;
    let close: () => Promise<void>;
    let renderIslandPage: (
      pageObj: Record<string, unknown>,
      assetTags: { css: string; preloads: string; body: string; nonce?: string },
    ) => Promise<string>;

    beforeAll(async () => {
      root = await createPackageFixtureDir(framework.packageDir, '.tmp-csp-island-');
      const pagesDir = join(root, 'pages');
      await mkdir(pagesDir, { recursive: true });
      await writeFile(join(pagesDir, `index.island.${framework.extension}`), framework.islandPage);
      if (framework.islandPendingPage) {
        await writeFile(
          join(pagesDir, `pending.island.${framework.extension}`),
          framework.islandPendingPage,
        );
      }
      const server = await createServer({
        root,
        configFile: false,
        cacheDir: join(root, '.vite'),
        logLevel: 'silent',
        appType: 'custom',
        server: { middlewareMode: true, hmr: false, ws: false },
        resolve: framework.resolve,
        plugins: [...framework.vitePlugins(), ...framework.islandsPlugin(pagesDir)],
      });
      close = () => server.close();
      await server.pluginContainer.buildStart({});
      ({ renderIslandPage } = (await server.ssrLoadModule('virtual:void-islands-renderer')) as {
        renderIslandPage: typeof renderIslandPage;
      });
    });

    afterAll(async () => {
      await close?.();
      await rm(root, { recursive: true, force: true });
    });

    it("gives the page's useNonce() style the nonce, with its CSS raw", async () => {
      const nonce = 'cmVuZGVyLWlzbGFuZA==';
      // As the page protocol calls it: in a request whose store holds the page's nonce.
      const html = await renderInPageRequest(nonce, () =>
        renderIslandPage(
          { component: 'index', props: {}, params: {}, shared: {}, errors: {} },
          { css: '', preloads: '', body: '', nonce },
        ),
      );
      // Every tag the policy governs, including React's hoisted styles, carries it.
      expectNonced(html, nonce);
      expectUseNonceStyle(html, nonce);
    });

    it.skipIf(!framework.islandPendingPage).each([undefined, 'cGVuZGluZy1pc2xhbmQ='])(
      "sends a pending boundary's fallback without waiting for it (nonce: %s)",
      async (nonce) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const html = await Promise.race([
          renderIslandPage(
            { component: 'pending', props: {}, params: {}, shared: {}, errors: {} },
            { css: '', preloads: '', body: '', nonce },
          ),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error('The island page waited for a pending boundary.')),
              1000,
            );
          }),
        ]).finally(() => clearTimeout(timer));
        expect(html).toContain('Pending fallback');
        for (const [tag] of html.matchAll(/<script\b[^>]*>/g)) {
          if (nonce) {
            expect(tag).toContain(`nonce="${nonce}"`);
          } else {
            expect(tag).not.toContain('nonce=');
          }
        }
      },
    );
  });
}

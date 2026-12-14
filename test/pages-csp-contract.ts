import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
const { expectNonced, requestCspPage } = (await import(
  join(import.meta.dirname, '../packages/void/test/fixtures/csp-page-app.ts')
)) as {
  expectNonced: (html: string, nonce: string) => void;
  requestCspPage: (
    render: RenderPage,
    dev: boolean,
    source?: 'custom' | 'custom-scripts-only',
  ) => Promise<{ html: string; nonce: string; csp: string }>;
};

function handler<T>(hook: Hook<T>): T {
  if (hook && typeof hook === 'object' && 'handler' in hook) {
    return hook.handler;
  }
  if (hook === undefined) {
    throw new Error('Expected Vite hook handler.');
  }
  return hook;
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
   * renders a `<style>` with `useNonce()` whose rule names `.csp-use-nonce`.
   */
  page: string;
  /** Text of an inline script the framework emits itself, to show it was covered. */
  frameworkScript?: string;
};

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
      root = createPackageFixtureDir(framework.packageDir, '.tmp-csp-nonce-');
      const pagesDir = join(root, 'pages');
      mkdirSync(pagesDir, { recursive: true });
      writeFileSync(join(pagesDir, `index.${framework.extension}`), framework.page);

      // The renderer the build or dev server ships for this mode.
      const pages = framework.pagesPlugin(pagesDir) as PagesPluginHooks;
      handler(pages.config)({}, { command: mode === 'dev' ? 'serve' : 'build' });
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
        resolve: framework.resolve,
        plugins: [...framework.vitePlugins(), renderer],
      });
      close = () => server.close();
      ({ renderPage } = (await server.ssrLoadModule('virtual:test-renderer')) as {
        renderPage: RenderPage;
      });
    });

    afterAll(async () => {
      await close?.();
      rmSync(root, { recursive: true, force: true });
    });

    it('adds the secureHeaders nonce to every script and style', async () => {
      const { html, nonce, csp } = await requestCspPage(renderPage, mode === 'dev');
      expectNonced(html, nonce);
      // The policy already allows the nonce for styles, so it stays as the app wrote it.
      expect(csp.match(/'nonce-/g)).toHaveLength(2);
      expect(html).toContain('window.__head = 1');
      // The page's own style carries the nonce useNonce() returned on the server.
      const pageStyle = /<style\b[^>]*>[^<]*csp-use-nonce/.exec(html)?.[0];
      expect(pageStyle).toContain(`nonce="${nonce}"`);
      // Vite's preload helper and useNonce() read it in the browser, in dev and production.
      expect(html).toContain(`<meta property="csp-nonce" nonce="${nonce}">`);
      if (framework.frameworkScript) {
        expect(html).toContain(framework.frameworkScript);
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
}

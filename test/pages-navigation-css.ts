import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Browser, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execAsync } from './child-process.ts';
import { createPackageFixtureDir } from './fixture-dir.ts';
import { killChild, spawnTestServer, startServer } from './integration-helpers.ts';
import type { StartedServer } from './integration-helpers.ts';
import { launchPagesBrowser } from './pages-browser.ts';

type PagesNavigationCssApp = {
  /** The adapter package directory, e.g. `packages/react`. */
  packageDir: string;
  /** The adapter's plugin export in `dist/plugin.mjs`, e.g. `voidReact`. */
  pluginName: string;
  /**
   * - `pages/layout.*`, `pages/_layouts/plain.*` and `pages/docs/layout.*`, which import
   *   `root.css`, `plain.css` and `docs.css` from `src`. The last two also import
   *   `src/chain-1.ts`.
   * - `pages/named.*`, which declares `layout = 'plain'` and imports `named.css`, and
   *   `pages/docs/intro.*`, which imports `intro.css`. Both render `<p class="card">`.
   * - `pages/index.*`, which links to both pages: `#to-named` and `#to-intro` without a prefetch,
   *   `#hover-named` and `#hover-intro` with a prefetch on hover.
   */
  files: Record<string, string>;
};

const LAYOUT_COLOR = 'rgb(255, 0, 0)';
const PAGE_COLOR = 'rgb(0, 0, 255)';

// A layout and its page style the same element at equal specificity, so the later stylesheet wins.
const card = (name: string, color: string) => `.card { --sheet-${name}: 1; color: ${color}; }\n`;

const destinations = [
  { page: 'named', path: '/named', layouts: 'a named layout', sheets: ['plain', 'named'] },
  {
    page: 'intro',
    path: '/docs/intro',
    layouts: 'a nested directory layout',
    sheets: ['root', 'docs', 'intro'],
  },
];

// The layouts import this chain, so on the dev server they finish loading after their pages.
const CHAIN_LENGTH = 6;
const chain = Object.fromEntries(
  Array.from({ length: CHAIN_LENGTH }, (_, index) => [
    `src/chain-${index + 1}.ts`,
    index + 1 === CHAIN_LENGTH ? 'export {};\n' : `import './chain-${index + 2}';\n`,
  ]),
);

/** The fixture's stylesheets in document order. */
function sheetOrder(page: Page): Promise<Array<string>> {
  return page.evaluate(() =>
    [...document.styleSheets].flatMap((sheet) =>
      [...sheet.cssRules].flatMap((rule) =>
        [...rule.cssText.matchAll(/--sheet-(\w+)/g)].map((match) => match[1]),
      ),
    ),
  );
}

function cardColor(page: Page): Promise<string> {
  return page.locator('.card').evaluate((element) => getComputedStyle(element).color);
}

/**
 * Shared by the four adapters. A client navigation and a prefetch add a page's layout stylesheets
 * before the page's own, as the page HTML has them, so a page's override of its layout doesn't
 * depend on how the visitor arrived.
 */
export function definePagesNavigationCssTest(app: PagesNavigationCssApp): void {
  describe.each([
    { mode: 'a production build', command: 'preview' },
    { mode: 'the dev server', command: 'dev' },
  ])('stylesheet order after a client navigation in $mode', ({ command }) => {
    let root: string;
    let server: StartedServer;
    let browser: Browser;

    beforeAll(async () => {
      root = await createPackageFixtureDir(app.packageDir, '__tmp_navigation_css_');
      const plugin = pathToFileURL(join(app.packageDir, 'dist/plugin.mjs')).href;
      const files: Record<string, string> = {
        'vite.config.mjs': `import { voidPlugin } from 'void';
import { ${app.pluginName} } from ${JSON.stringify(plugin)};
export default { plugins: [voidPlugin(), ${app.pluginName}()] };
`,
        'void.config.ts': `import { defineConfig } from 'void/config';
export default defineConfig({ output: 'static', worker: { compatibility_date: '2026-02-24' } });
`,
        'src/root.css': card('root', LAYOUT_COLOR),
        'src/plain.css': card('plain', LAYOUT_COLOR),
        'src/docs.css': card('docs', LAYOUT_COLOR),
        'src/named.css': card('named', PAGE_COLOR),
        'src/intro.css': card('intro', PAGE_COLOR),
        ...chain,
        ...app.files,
      };
      await Promise.all(
        Object.entries(files).map(async ([file, content]) => {
          await mkdir(dirname(join(root, file)), { recursive: true });
          await writeFile(join(root, file), content);
        }),
      );
      // The native loader keeps the config's imports in the adapter package scope.
      if (command === 'preview') {
        await execAsync('vp build --configLoader native', { cwd: root, stdio: 'pipe' });
      }
      server = await startServer(
        (port) =>
          spawnTestServer(
            'vp',
            [
              command,
              '--configLoader',
              'native',
              '--host',
              '127.0.0.1',
              '--port',
              String(port),
              '--strictPort',
            ],
            { cwd: root },
          ),
        60_000,
      );
      browser = await launchPagesBrowser();
    }, 240_000);

    afterAll(async () => {
      await browser?.close();
      if (server) {
        await killChild(server.child);
      }
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    async function openPage(path: string): Promise<Page> {
      const page = await browser.newPage();
      await page.goto(server.base + path);
      await page.waitForSelector('#app[data-hydrated="true"]');
      return page;
    }

    // Stylesheets only get added, so a wrong order never turns into the right one while polling.
    async function expectSheets(page: Page, when: string, sheets: Array<string>): Promise<void> {
      await expect.poll(() => sheetOrder(page), { message: when, timeout: 15_000 }).toEqual(sheets);
    }

    it.each(destinations)(
      'keeps $layouts before its page',
      async ({ page: name, path, sheets }) => {
        const loaded = await openPage(path);
        await expectSheets(loaded, 'page HTML', sheets);
        expect(await cardColor(loaded)).toBe(PAGE_COLOR);

        // The home page already loaded the root layout.
        const added = sheets.filter((sheet) => sheet !== 'root');
        const visited = await openPage('/');
        await visited.click(`#to-${name}`);
        await visited.waitForSelector('.card');
        await expectSheets(visited, 'navigation', ['root', ...added]);
        expect(await cardColor(visited)).toBe(PAGE_COLOR);

        const prefetched = await openPage('/');
        await prefetched.hover(`#hover-${name}`);
        await expectSheets(prefetched, 'prefetch', ['root', ...added]);
        await prefetched.click(`#hover-${name}`);
        await prefetched.waitForSelector('.card');
        expect(await cardColor(prefetched)).toBe(PAGE_COLOR);
      },
    );
  });
}

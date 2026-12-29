import { once } from 'node:events';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Browser, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execAsync } from './child-process.ts';
import { createPackageFixtureDir } from './fixture-dir.ts';
import { launchPagesBrowser } from './pages-browser.ts';

type PagesDeployRecoveryApp = {
  /** The adapter package directory, e.g. `packages/react`. */
  packageDir: string;
  /** The adapter's plugin export in `dist/plugin.mjs`, e.g. `voidReact`. */
  pluginName: string;
  /**
   * The source of two hydrated pages, `index` and `other`: a button that shows `RELEASE` and the
   * number of clicks, e.g. `new 1`, and links to `/` (Home) and `/other` (Other).
   */
  page: { extension: string; source: string };
  files?: Record<string, string>;
};

type Release = 'old' | 'new';

const contentTypes: Record<string, string> = {
  '.css': 'text/css',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.json': 'application/json',
};

/**
 * Shared by the four adapters. While a deploy spreads, Cloudflare can serve the HTML and its
 * scripts from different versions. The server below picks the version of each request the same way.
 */
export function definePagesDeployRecoveryTests(app: PagesDeployRecoveryApp): void {
  describe('a page whose scripts come from another version', () => {
    let root: string;
    let browser: Browser;
    let base: string;
    let version: (path: string) => Release;
    let pageChunk: Record<Release, string>;
    const server = createServer((request, response) => {
      void (async () => {
        const path = new URL(request.url ?? '/', 'http://localhost').pathname;
        const file = path === '/' ? '/index.html' : extname(path) ? path : path + '.html';
        try {
          const body = await readFile(join(root, `client-${version(path)}`, file));
          response.setHeader('Content-Type', contentTypes[extname(file)] ?? 'text/plain');
          if (path.startsWith('/assets/')) {
            response.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
          response.end(body);
        } catch {
          response.writeHead(404).end();
        }
      })();
    });

    beforeAll(async () => {
      root = await createPackageFixtureDir(app.packageDir, '__tmp_deploy_recovery_');
      const plugin = pathToFileURL(join(app.packageDir, 'dist/plugin.mjs')).href;
      const files: Record<string, string> = {
        'vite.config.mjs': `import { voidPlugin } from 'void';
import { ${app.pluginName} } from ${JSON.stringify(plugin)};
export default { plugins: [voidPlugin(), ${app.pluginName}()] };
`,
        'void.config.ts': `import { defineConfig } from 'void/config';
export default defineConfig({ output: 'static', worker: { compatibility_date: '2026-02-24' } });
`,
        ...app.files,
      };
      const write = async (file: string, content: string) => {
        await mkdir(dirname(join(root, file)), { recursive: true });
        await writeFile(join(root, file), content);
      };
      await Promise.all(Object.entries(files).map(([file, content]) => write(file, content)));
      const build = async (release: Release) => {
        const source = app.page.source.replaceAll('RELEASE', release);
        await write(`pages/index.${app.page.extension}`, source);
        await write(`pages/other.${app.page.extension}`, source);
        await rm(join(root, 'dist'), { recursive: true, force: true });
        // The native loader keeps the config's imports in the adapter package scope.
        await execAsync('vp build --configLoader native', { cwd: root, stdio: 'pipe' });
        const client = join(root, `client-${release}`);
        await cp(join(root, 'dist/client'), client, { recursive: true });
        const manifest = JSON.parse(
          await readFile(join(client, '.vite/manifest.json'), 'utf8'),
        ) as Record<string, { file: string }>;
        return '/' + manifest[`pages/index.${app.page.extension}`].file;
      };
      pageChunk = { old: await build('old'), new: await build('new') };
      expect(pageChunk.old).not.toBe(pageChunk.new);
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      browser = await launchPagesBrowser();
    }, 240_000);

    afterAll(async () => {
      await browser?.close();
      server.close();
      if (root) {
        await rm(root, { recursive: true, force: true });
      }
    });

    async function withPage(run: (page: Page) => Promise<void>): Promise<void> {
      const context = await browser.newContext();
      try {
        await run(await context.newPage());
      } finally {
        await context.close();
      }
    }

    /** Clicks until the count goes up, which shows that the client runs. */
    async function expectInteractive(page: Page, release: Release): Promise<void> {
      await expect
        .poll(
          async () => {
            const button = page.locator('#app button');
            await button.click({ timeout: 500 }).catch(() => {});
            return button.textContent({ timeout: 500 }).catch(() => '');
          },
          { timeout: 15_000 },
        )
        .toMatch(new RegExp(`^${release} [1-9]`));
    }

    it.each([
      ['old', 'new'],
      ['new', 'old'],
    ] as const)(
      'reloads %s HTML that got its scripts from the %s version',
      async (html, scripts) => {
        await withPage(async (page) => {
          let documents = 0;
          page.on('request', (request) => {
            documents += Number(request.isNavigationRequest());
          });
          version = (path) => (path.startsWith('/assets/') ? scripts : html);
          await page.goto(base + '/?tab=1#details');
          // The page tried again, and the versions still differ.
          await expect.poll(() => documents, { timeout: 10_000 }).toBeGreaterThan(2);
          await expect(page.locator('#app button').textContent()).resolves.toBe(`${html} 0`);
          version = () => 'new';
          await expectInteractive(page, 'new');
          expect(page.url()).toBe(base + '/?tab=1#details');
        });
      },
    );

    it('loads a linked page as a new document twice in a row', async () => {
      await withPage(async (page) => {
        const follow = (name: string) => page.getByRole('link', { name }).click();
        version = () => 'new';
        await page.goto(base + '/other');
        await expectInteractive(page, 'new');
        // The new version's chunk is missing, so the old version's document loads.
        version = () => 'old';
        await follow('Home');
        await expectInteractive(page, 'old');
        await follow('Other');
        await expectInteractive(page, 'old');
        version = () => 'new';
        await page.reload();
        await expectInteractive(page, 'new');
        version = () => 'old';
        await follow('Home');
        await expectInteractive(page, 'old');
        expect(page.url()).toBe(base + '/');
      });
    });

    it('waits for a missing page chunk without showing the error page', async () => {
      await withPage(async (page) => {
        let requests = 0;
        version = (path) => {
          requests += Number(path === pageChunk.new);
          return path === pageChunk.new ? 'old' : 'new';
        };
        await page.goto(base);
        await expect.poll(() => requests, { timeout: 10_000 }).toBeGreaterThan(4);
        await expect(page.locator('#app button').textContent()).resolves.toBe('new 0');
        version = () => 'new';
        await expectInteractive(page, 'new');
      });
    });

    it('loads the page again from "Try again" when the URL has a fragment', async () => {
      await withPage(async (page) => {
        version = () => 'new';
        // A blocked file is not a missing one, so the page doesn't wait for it.
        await page.route('**' + pageChunk.new, (route) => route.abort());
        await page.goto(base + '/#details');
        await page.locator('[data-void-page-error]').waitFor();
        await page.unroute('**' + pageChunk.new);
        await page.getByRole('link', { name: 'Try again' }).click();
        await expectInteractive(page, 'new');
      });
    });
  });
}

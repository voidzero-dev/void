import { once } from 'node:events';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import type { Browser, Locator, Page } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vite-plus/test';
import { execAsync } from './child-process.ts';
import {
  createPackageFixtureDir,
  killChild,
  linkNodeServer,
  spawnTestServer,
  startServer,
} from './integration-helpers.ts';
import type { StartedServer } from './integration-helpers.ts';
import { launchPagesBrowser } from './pages-browser.ts';

type PagesDeployRecoveryApp = {
  /** The adapter package directory, e.g. `packages/react`. */
  packageDir: string;
  /** The adapter's plugin export in `dist/plugin.mjs`, e.g. `voidReact`. */
  pluginName: string;
  /**
   * The source of two hydrated pages, `index` and `other`: a button that shows `RELEASE` and the
   * number of clicks, e.g. `new 1`, links to `/` (Home) and `/other` (Other), and a form that posts
   * a `note` (Order).
   */
  page: { extension: string; source: string };
  files?: Record<string, string>;
};

type Release = 'old' | 'new';

/** What the server in front of the two versions does with a request. */
type Answer = Release | { version: Release; delay: number } | { status: number };

/** Safari on iOS doesn't have the event, and Safari on a Mac sends it some time after a click. */
const blockBeforeUnload = () =>
  addEventListener('beforeunload', (event) => event.stopImmediatePropagation(), true);

/**
 * Shared by the four adapters. While a deploy spreads, Cloudflare can serve the HTML and its
 * scripts from different versions. The proxy below picks the version of each request the same way.
 */
export function definePagesDeployRecoveryTests(app: PagesDeployRecoveryApp): void {
  describe('a page whose scripts come from another version', () => {
    let root: string;
    let browser: Browser;
    let base: string;
    let answer: (path: string, method: string) => Answer;
    let pageChunk: Record<Release, string>;
    /** The documents the app was asked for, e.g. `POST /other`. */
    let documents: Array<string>;
    const apps = {} as Record<Release, StartedServer>;
    const proxy = createServer((request, response) => {
      void (async () => {
        const { url = '/', method = 'GET', headers } = request;
        const path = new URL(url, 'http://localhost').pathname;
        if (['document', 'iframe'].includes(String(headers['sec-fetch-dest']))) {
          documents.push(`${method} ${path}`);
        }
        const answered = answer(path, method);
        if (typeof answered === 'object' && 'status' in answered) {
          response.writeHead(answered.status).end();
          return;
        }
        const { version, delay: ms } =
          typeof answered === 'string' ? { version: answered, delay: 0 } : answered;
        await delay(ms);
        const forwarded = httpRequest(apps[version].base + url, { method, headers }, (result) => {
          response.writeHead(result.statusCode ?? 502, result.headers);
          result.pipe(response);
        });
        // The browser left, or the app stopped.
        forwarded.on('error', () => response.destroy());
        request.pipe(forwarded);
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
export default defineConfig({ target: 'node' });
`,
        // An action that doesn't redirect answers with the page.
        'pages/index.server.ts': `import { defineHandler } from 'void';
export const action = defineHandler(async () => {});
`,
        ...app.files,
      };
      const write = async (file: string, content: string) => {
        await mkdir(dirname(join(root, file)), { recursive: true });
        await writeFile(join(root, file), content);
      };
      await Promise.all(Object.entries(files).map(([file, content]) => write(file, content)));
      await linkNodeServer(root);
      const build = async (release: Release) => {
        const source = app.page.source.replaceAll('RELEASE', release);
        await write(`pages/index.${app.page.extension}`, source);
        await write(`pages/other.${app.page.extension}`, source);
        await rm(join(root, 'dist'), { recursive: true, force: true });
        // The native loader keeps the config's imports in the adapter package scope.
        await execAsync('vp build --configLoader native', { cwd: root, stdio: 'pipe' });
        await cp(join(root, 'dist'), join(root, release, 'dist'), { recursive: true });
        const manifest = JSON.parse(
          await readFile(join(root, 'dist/client/.vite/manifest.json'), 'utf8'),
        ) as Record<string, { file: string }>;
        return '/' + manifest[`pages/index.${app.page.extension}`].file;
      };
      pageChunk = { old: await build('old'), new: await build('new') };
      expect(pageChunk.old).not.toBe(pageChunk.new);
      await Promise.all(
        (['old', 'new'] as const).map(async (release) => {
          apps[release] = await startServer(
            (port) =>
              spawnTestServer(process.execPath, ['dist/ssr/index.js'], {
                cwd: join(root, release),
                env: { ...process.env, PORT: String(port) },
              }),
            30_000,
          );
        }),
      );
      proxy.listen(0, '127.0.0.1');
      await once(proxy, 'listening');
      base = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
      browser = await launchPagesBrowser();
    }, 240_000);

    afterAll(async () => {
      await browser?.close();
      proxy.close();
      await Promise.all(Object.values(apps).map(({ child }) => killChild(child)));
      if (root) {
        await rm(root, { recursive: true, force: true });
      }
    });

    beforeEach(() => {
      documents = [];
    });

    async function withPage(run: (page: Page) => Promise<void>): Promise<void> {
      const context = await browser.newContext();
      try {
        await run(await context.newPage());
      } finally {
        await context.close();
      }
    }

    const counter = (page: Page): Locator => page.getByRole('button', { name: /^(old|new) \d/ });

    /**
     * Opens a page whose scripts are missing, and stops its clock before the third reload. That
     * reload comes once the test moves the clock by a second.
     */
    async function openWaitingPage(page: Page): Promise<void> {
      answer = (path) => (path.startsWith('/assets/') ? 'old' : 'new');
      await page.clock.install({ time: '2026-01-01T00:00:00Z' });
      await page.clock.pauseAt('2026-01-01T00:00:01Z');
      await page.goto(base);
      for (const ms of [250, 500, 0]) {
        const document = documents.length;
        // The script saves the count right before it sets the timer.
        await page.waitForFunction(
          (count) =>
            sessionStorage.getItem('__void_missing_files:/')?.includes(`"count":${count},`),
          document,
        );
        if (ms > 0) {
          await page.clock.fastForward(ms);
          await expect.poll(() => documents.length, { timeout: 10_000 }).toBe(document + 1);
        }
      }
      documents = [];
    }

    /** The document requests from `first` on. A reload can come before a slow click. */
    const documentsFrom = (first: string) => documents.slice(documents.indexOf(first));

    async function openInFrames(page: Page, ...urls: Array<string>): Promise<void> {
      const body = urls.map((url) => `<iframe src="${url}"></iframe>`).join('');
      await page.route(base + '/frames', (route) =>
        route.fulfill({ contentType: 'text/html', body }),
      );
      await page.goto(base + '/frames');
    }

    /** Clicks until the count goes up, which shows that the client runs. */
    async function expectInteractive(page: Page, release: Release): Promise<void> {
      await expect
        .poll(
          async () => {
            const button = counter(page);
            await button.click({ timeout: 2000 }).catch(() => {});
            return button.textContent({ timeout: 2000 }).catch(() => '');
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
          answer = (path) => (path.startsWith('/assets/') ? scripts : html);
          await page.goto(base + '/?tab=1#details');
          // The page tried again, and the versions still differ.
          await expect.poll(() => documents.length, { timeout: 10_000 }).toBeGreaterThan(2);
          await expect(counter(page).textContent()).resolves.toBe(`${html} 0`);
          answer = () => 'new';
          await expectInteractive(page, 'new');
          expect(page.url()).toBe(base + '/?tab=1#details');
        });
      },
    );

    it('loads a linked page as a new document twice in a row', async () => {
      await withPage(async (page) => {
        const follow = async (name: string, path: string) => {
          await page.getByRole('link', { name }).click();
          await page.waitForURL(base + path);
        };
        answer = () => 'new';
        await page.goto(base + '/other');
        await expectInteractive(page, 'new');
        // The new version's chunk is missing, so the old version's document loads.
        answer = () => 'old';
        await follow('Home', '/');
        await expectInteractive(page, 'old');
        await follow('Other', '/other');
        await expectInteractive(page, 'old');
        answer = () => 'new';
        await page.reload();
        await expectInteractive(page, 'new');
        answer = () => 'old';
        await follow('Home', '/');
        await expectInteractive(page, 'old');
      });
    });

    it('waits for a missing page chunk without showing the error page', async () => {
      await withPage(async (page) => {
        let requests = 0;
        answer = (path) => {
          requests += Number(path === pageChunk.new);
          return path === pageChunk.new ? 'old' : 'new';
        };
        await page.goto(base);
        await expect.poll(() => requests, { timeout: 10_000 }).toBeGreaterThan(4);
        await expect(counter(page).textContent()).resolves.toBe('new 0');
        answer = () => 'new';
        await expectInteractive(page, 'new');
      });
    });

    it('sends a form once when its slow answer misses its scripts', async () => {
      await withPage(async (page) => {
        await page.addInitScript(blockBeforeUnload);
        await openWaitingPage(page);
        answer = (path, method) =>
          path.startsWith('/assets/')
            ? 'old'
            : { version: 'new', delay: method === 'POST' ? 3000 : 0 };
        await page.clock.resume();
        await page.getByRole('button', { name: 'Order' }).click({ noWaitAfter: true });
        await expect.poll(() => documents, { timeout: 10_000 }).toContain('POST /');
        await delay(5000);
        expect(documentsFrom('POST /')).toEqual(['POST /']);
      });
    });

    it('lets a slow link finish on a page that waits for its scripts', async () => {
      await withPage(async (page) => {
        await openWaitingPage(page);
        answer = (path) =>
          path === '/other'
            ? { version: 'new', delay: 3000 }
            : path.startsWith('/assets/') && !documents.includes('GET /other')
              ? 'old'
              : 'new';
        await page.clock.resume();
        await page.getByRole('link', { name: 'Other' }).click({ noWaitAfter: true });
        await page.waitForURL(base + '/other');
        await expectInteractive(page, 'new');
        expect(documentsFrom('GET /other')).toEqual(['GET /other']);
      });
    });

    it.each([
      [
        'a link, without `beforeunload`',
        blockBeforeUnload,
        (page: Page) =>
          page.getByRole('link', { name: 'Other' }).click({ noWaitAfter: true, timeout: 10_000 }),
      ],
      [
        'a script',
        () => {},
        (page: Page) =>
          page.evaluate(() => {
            location.href = '/other';
          }),
      ],
    ])('reloads 15 seconds after %s left the visitor on the page', async (_, prepare, leave) => {
      await withPage(async (page) => {
        await page.addInitScript(prepare);
        await openWaitingPage(page);
        // A 204 keeps the browser on the page, as a download does.
        answer = (path) => (path === '/other' ? { status: 204 } : 'new');
        await leave(page);
        await expect.poll(() => documents, { timeout: 10_000 }).toEqual(['GET /other']);
        await page.clock.fastForward(14_000);
        await delay(500);
        expect(documents).toEqual(['GET /other']);
        await page.clock.fastForward(1000);
        await expect.poll(() => documents, { timeout: 10_000 }).toEqual(['GET /other', 'GET /']);
        await page.clock.resume();
        await expectInteractive(page, 'new');
      });
    });

    it('keeps text typed into a page that waits for its scripts', async () => {
      await withPage(async (page) => {
        await openWaitingPage(page);
        const note = page.getByRole('textbox');
        await note.fill('my order');
        await page.clock.fastForward(20_000);
        await delay(500);
        expect(documents).toEqual([]);
        await expect(note.inputValue()).resolves.toBe('my order');
      });
    });

    it('waits longer after each reload when two pages share the tab', async () => {
      await withPage(async (page) => {
        const reloads: Record<string, Array<number>> = { '/': [], '/other': [] };
        answer = (path) => {
          reloads[path]?.push(Date.now());
          return path.startsWith('/assets/') ? 'old' : 'new';
        };
        await openInFrames(page, '/', '/other');
        for (const times of Object.values(reloads)) {
          await expect.poll(() => times.length, { timeout: 10_000 }).toBeGreaterThan(3);
          // 250, 500, then 1000 ms.
          expect(times[3] - times[0]).toBeGreaterThan(1700);
        }
      });
    });

    it('loads each of two pages in the tab once more when their code returns an error', async () => {
      await withPage(async (page) => {
        answer = (path) => (path === pageChunk.new ? { status: 503 } : 'new');
        await openInFrames(page, '/', '/?second');
        for (const frame of page.frames().slice(1)) {
          await frame.locator('[data-void-page-error]').waitFor();
        }
        await delay(500);
        expect(documents).toHaveLength(4);
      });
    });

    it.each([429, 503])('does not reload when the scripts return %s', async (status) => {
      await withPage(async (page) => {
        answer = (path) => (path.startsWith('/assets/') ? { status } : 'new');
        await page.goto(base);
        await delay(2000);
        expect(documents).toEqual(['GET /']);
      });
    });

    it('sends a form once when the page that answers it shows the error page', async () => {
      await withPage(async (page) => {
        answer = () => 'new';
        await page.goto(base + '/#details');
        await page.route('**' + pageChunk.new, (route) => route.abort());
        documents = [];
        await page.getByRole('button', { name: 'Order' }).click();
        await page.locator('[data-void-page-error]').waitFor();
        await page.unroute('**' + pageChunk.new);
        await page.getByRole('link', { name: 'Try again' }).click();
        await expectInteractive(page, 'new');
        expect(documents).toEqual(['POST /', 'GET /', 'GET /']);
        expect(page.url()).toBe(base + '/#details');
      });
    });

    it('loads the page again from "Try again" when the URL has a fragment', async () => {
      await withPage(async (page) => {
        answer = () => 'new';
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

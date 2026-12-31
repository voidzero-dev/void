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
  /** A component with the same button, and an island page that renders it with `island: 'load'`. */
  island: { component: string; page: string };
  files?: Record<string, string>;
};

type Release = 'old' | 'new';

/** What the server in front of the two versions does with a request. */
type Answer =
  | Release
  | { version: Release; delay: number }
  | { status: number; type?: string; body?: string };

/** Safari on iOS doesn't have the event, and Safari on a Mac sends it some time after a click. */
const blockBeforeUnload = () =>
  addEventListener('beforeunload', (event) => event.stopImmediatePropagation(), true);

/** What a server that answers every unknown path with the app returns for a missing file. */
const FALLBACK: Answer = { status: 200, type: 'text/html', body: '<!doctype html><p>App</p>' };

/** Sends every file through the worker, which answers a failed one with a page. */
const SERVICE_WORKER: Answer = {
  status: 200,
  type: 'text/javascript',
  body: `addEventListener('activate', (event) => event.waitUntil(clients.claim()));
addEventListener('fetch', (event) => {
  if (!event.request.url.includes('/assets/')) return;
  const page = () => new Response('<p>Offline</p>', { headers: { 'content-type': 'text/html' } });
  event.respondWith(fetch(event.request).then((response) => (response.ok ? response : page()), page));
});`,
};

/**
 * Shared by the four adapters. While a deploy spreads, Cloudflare can serve the HTML and its
 * scripts from different versions. The proxy below picks the version of each request the same way.
 */
export function definePagesDeployRecoveryTests(app: PagesDeployRecoveryApp): void {
  describe('a page whose scripts come from another version', () => {
    let root: string;
    let islandsRoot: string;
    let browser: Browser;
    let base: string;
    let answer: (path: string, method: string, isDocument: boolean) => Answer;
    let pageChunk: Record<Release, string>;
    /** The documents the app was asked for, e.g. `POST /other`. */
    let documents: Array<string>;
    let pages: Record<Release, StartedServer>;
    let islands: Record<Release, StartedServer>;
    /** The two versions the proxy serves. */
    let apps: Record<Release, StartedServer>;
    const proxy = createServer((request, response) => {
      void (async () => {
        const { url = '/', method = 'GET', headers } = request;
        const path = new URL(url, 'http://localhost').pathname;
        const isDocument = ['document', 'iframe'].includes(String(headers['sec-fetch-dest']));
        if (isDocument) {
          documents.push(`${method} ${path}`);
        }
        const answered = answer(path, method, isDocument);
        if (typeof answered === 'object' && 'status' in answered) {
          response
            .writeHead(answered.status, answered.type ? { 'content-type': answered.type } : {})
            .end(answered.body);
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

    const write = async (file: string, content: string) => {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, content);
    };

    /** An app on Node.js without pages. */
    async function createApp(options = ''): Promise<string> {
      const appRoot = await createPackageFixtureDir(app.packageDir, '__tmp_deploy_recovery_');
      const plugin = pathToFileURL(join(app.packageDir, 'dist/plugin.mjs')).href;
      const files: Record<string, string> = {
        'vite.config.mjs': `import { voidPlugin } from 'void';
import { ${app.pluginName} } from ${JSON.stringify(plugin)};
export default { plugins: [voidPlugin(), ${app.pluginName}(${options})] };
`,
        'void.config.ts': `import { defineConfig } from 'void/config';
export default defineConfig({ target: 'node' });
`,
        ...app.files,
      };
      await Promise.all(
        Object.entries(files).map(([file, content]) => write(join(appRoot, file), content)),
      );
      await linkNodeServer(appRoot);
      return appRoot;
    }

    async function build(appRoot: string, files: Record<string, string>, release: Release) {
      for (const [file, source] of Object.entries(files)) {
        await write(join(appRoot, file), source.replaceAll('RELEASE', release));
      }
      await rm(join(appRoot, 'dist'), { recursive: true, force: true });
      // The native loader keeps the config's imports in the adapter package scope.
      await execAsync('vp build --configLoader native', { cwd: appRoot, stdio: 'pipe' });
      await cp(join(appRoot, 'dist'), join(appRoot, release, 'dist'), { recursive: true });
      return JSON.parse(
        await readFile(join(appRoot, 'dist/client/.vite/manifest.json'), 'utf8'),
      ) as Record<string, { file: string }>;
    }

    const start = (appRoot: string, release: Release) =>
      startServer(
        (port) =>
          spawnTestServer(process.execPath, ['dist/ssr/index.js'], {
            cwd: join(appRoot, release),
            env: { ...process.env, PORT: String(port) },
          }),
        30_000,
      );

    const islandFiles = {
      [`src/Counter.${app.page.extension}`]: app.island.component,
      [`pages/index.island.${app.page.extension}`]: app.island.page,
    };

    beforeAll(async () => {
      root = await createApp();
      const pageFiles = {
        // An action that doesn't redirect answers with the page.
        'pages/index.server.ts': `import { defineHandler } from 'void';
export const action = defineHandler(async () => {});
`,
        [`pages/index.${app.page.extension}`]: app.page.source,
        [`pages/other.${app.page.extension}`]: app.page.source,
      };
      const chunk = async (release: Release) => {
        const manifest = await build(root, pageFiles, release);
        return '/' + manifest[`pages/index.${app.page.extension}`].file;
      };
      pageChunk = { old: await chunk('old'), new: await chunk('new') };
      expect(pageChunk.old).not.toBe(pageChunk.new);
      islandsRoot = await createApp();
      await build(islandsRoot, islandFiles, 'old');
      await build(islandsRoot, islandFiles, 'new');
      pages = { old: await start(root, 'old'), new: await start(root, 'new') };
      islands = { old: await start(islandsRoot, 'old'), new: await start(islandsRoot, 'new') };
      proxy.listen(0, '127.0.0.1');
      await once(proxy, 'listening');
      base = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
      browser = await launchPagesBrowser();
    }, 240_000);

    afterAll(async () => {
      await browser?.close();
      proxy.close();
      const servers = [pages, islands].flatMap((releases) => Object.values(releases ?? {}));
      await Promise.all(servers.map(({ child }) => killChild(child)));
      for (const appRoot of [root, islandsRoot]) {
        if (appRoot) {
          await rm(appRoot, { recursive: true, force: true });
        }
      }
    });

    beforeEach(() => {
      documents = [];
      apps = pages;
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

    it('reloads a page whose only scripts are its islands', async () => {
      apps = islands;
      await withPage(async (page) => {
        answer = (path) => (path.startsWith('/assets/') ? 'old' : 'new');
        await page.goto(base);
        await expect.poll(() => documents.length, { timeout: 10_000 }).toBeGreaterThan(2);
        await expect(counter(page).textContent()).resolves.toBe('new 0');
        answer = () => 'new';
        await expectInteractive(page, 'new');
      });
    });

    it('leaves the script out of islands with `deployRecovery: false`', async () => {
      const appRoot = await createApp('{ deployRecovery: false }');
      try {
        await build(appRoot, islandFiles, 'new');
        const { base: url, child } = await start(appRoot, 'new');
        try {
          const html = await (await fetch(url)).text();
          expect(html).toContain('src="/assets/');
          expect(html).not.toContain('__void_missing_files');
        } finally {
          await killChild(child);
        }
      } finally {
        await rm(appRoot, { recursive: true, force: true });
      }
    });

    it.each(['pages', 'islands'] as const)('never reloads %s that have started', async (kind) => {
      apps = { pages, islands }[kind];
      await withPage(async (page) => {
        // The app has no such files, so they return a 404 on every page load.
        await page.addInitScript(() => {
          const load = (name: string) => {
            const script = document.createElement('script');
            script.type = 'module';
            script.src = `/assets/${name}.js`;
            document.head.insertAdjacentElement('beforeend', script);
          };
          addEventListener('DOMContentLoaded', () => load('early'));
          addEventListener('load', () => setTimeout(() => load('late'), 300));
        });
        answer = () => 'new';
        await page.goto(base);
        await expectInteractive(page, 'new');
        await page.evaluate(() => {
          const preload = document.createElement('link');
          preload.rel = 'modulepreload';
          preload.href = '/assets/preload.js';
          const script = document.createElement('script');
          script.src = 'http://127.0.0.1:1/third-party.js';
          document.head.insertAdjacentElement('beforeend', preload);
          document.head.insertAdjacentElement('beforeend', script);
          // A new URL, because the browser keeps the answer for a module it already has.
          const [entry] = document.querySelectorAll<HTMLScriptElement>('body script[src]');
          const again = document.createElement('script');
          again.type = 'module';
          again.src = entry.src.replace('.js', '-gone.js');
          document.body.insertAdjacentElement('beforeend', again);
        });
        // A string, because Vitest rewrites an `import()` in a function.
        await page.evaluate("import('/assets/optional.js').catch(() => {})");
        await delay(1500);
        expect(documents).toEqual(['GET /']);
        await expectInteractive(page, 'new');
      });
    });

    it('starts when a preload fails but its module loads', async () => {
      await withPage(async (page) => {
        let requests = 0;
        answer = (path) => (path === pageChunk.new && requests++ === 0 ? { status: 404 } : 'new');
        await page.goto(base);
        await expectInteractive(page, 'new');
        const { length } = documents;
        await delay(1500);
        expect(documents).toHaveLength(length);
      });
    });

    it('does not wait for scripts that the server answers with HTML', async () => {
      await withPage(async (page) => {
        answer = (path) => (path.startsWith('/assets/') ? FALLBACK : 'new');
        await page.goto(base);
        await delay(2000);
        expect(documents).toEqual(['GET /']);

        // A page chunk that fails gets one new document, then the error page.
        answer = (path) => (path === pageChunk.new ? FALLBACK : 'new');
        documents = [];
        await page.goto(base);
        await page.locator('[data-void-page-error]').waitFor();
        await delay(1000);
        expect(documents).toEqual(['GET /', 'GET /']);
      });
    });

    it('does not reload when a service worker answers with a page', async () => {
      await withPage(async (page) => {
        answer = (path) => (path === '/sw.js' ? SERVICE_WORKER : 'new');
        await page.goto(base);
        await page.evaluate(async () => {
          await navigator.serviceWorker.register('/sw.js');
          await navigator.serviceWorker.ready;
        });
        // The worker passes on files that exist.
        await page.reload();
        await expectInteractive(page, 'new');
        documents = [];
        // HTML from the other version, so that no script comes from the browser's cache.
        answer = (path) => (path.startsWith('/assets/') ? 'new' : 'old');
        await page.goto(base);
        await delay(2000);
        expect(documents).toEqual(['GET /']);
      });
    });

    it('recovers two tabs that wait at the same time', async () => {
      await withPage(async (page) => {
        const second = await page.context().newPage();
        answer = (path) => (path.startsWith('/assets/') ? 'old' : 'new');
        await Promise.all([page.goto(base), second.goto(base)]);
        await expect.poll(() => documents.length, { timeout: 10_000 }).toBeGreaterThan(5);
        answer = () => 'new';
        await expectInteractive(second, 'new');
        await expectInteractive(page, 'new');
      });
    });

    it('does not reload without session storage', async () => {
      await withPage(async (page) => {
        await page.addInitScript(() => {
          Object.defineProperty(window, 'sessionStorage', {
            get() {
              throw new DOMException('Blocked', 'SecurityError');
            },
          });
        });
        answer = (path) => (path.startsWith('/assets/') ? 'old' : 'new');
        await page.goto(base);
        await delay(2000);
        expect(documents).toEqual(['GET /']);
      });
    });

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

    it('shows the error page when a page that navigates on its own keeps getting old HTML', async () => {
      await withPage(async (page) => {
        await page.addInitScript(() => {
          setInterval(() => {
            if (!document.querySelector('[data-void-page-error]')) {
              document.querySelector<HTMLAnchorElement>('a[href="/other"]')?.click();
            }
          }, 1000);
        });
        // A cache keeps the old document. Its scripts still exist, and the data is new.
        answer = (path, _, isDocument) =>
          isDocument || path.startsWith('/assets/') ? 'old' : 'new';
        await page.goto(base + '/other');
        await page.mouse.click(300, 300);
        // Chromium counts most Playwright calls as a click, so nothing asks the page until the end.
        await delay(8000);
        expect(documents.length).toBeLessThan(4);
        await expect(page.locator('[data-void-page-error]').count()).resolves.toBe(1);
      });
    });

    it.each([
      { file: 'client entry', loads: 3, errors: 0 },
      // The client runs, so it loads the document once more and then shows the error page.
      { file: 'page chunk', loads: 4, errors: 1 },
    ])(
      'reloads twice when the browser blocks the $file but can fetch it',
      async ({ file, loads, errors }) => {
        await withPage(async (page) => {
          answer = () => 'new';
          // Like a content blocker's rule for scripts.
          await page.route(
            (url) =>
              file === 'page chunk'
                ? url.pathname === pageChunk.new
                : url.pathname.includes('/pages-client'),
            (route) =>
              route.request().resourceType() === 'script' ? route.abort() : route.continue(),
          );
          await page.goto(base);
          await delay(5000);
          expect(documents).toHaveLength(loads);
          await expect(page.locator('[data-void-page-error]').count()).resolves.toBe(errors);
        });
      },
    );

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

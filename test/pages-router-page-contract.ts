import type { ChildProcess } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import type { Browser, Page } from 'playwright';
import { afterAll, assert, beforeAll, describe, expect, it } from 'vite-plus/test';
import { renderVoidConfig } from '../packages/void/src/config-write.ts';
import { readConfig } from '../packages/void/src/config.ts';
import { execFileAsync } from './child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from './integration-helpers.ts';
import type { IsolatedPlayground } from './integration-helpers.ts';
import { launchPagesBrowser } from './pages-browser.ts';

/** A framework's probe and page sources for the `router.page` fixture. */
export type RouterPageFramework = {
  /** The playground to copy, such as `playground/vue-pages`. */
  playground: string;
  /** Page file extension, such as `tsx` or `vue`. */
  extension: string;
  /**
   * `pages/_RouterProbe.<extension>`. It renders `#router-page` with
   * `JSON.stringify({ page: router.page, navigation: navigation.page ?? null, state: navigation.state })`,
   * links with the test ids in `PROBE_LINKS`, a `visit-settings` button that calls
   * `router.visit('/@jdoe/settings')`, and sets `window.__routerProbeReady` once mounted.
   */
  probe: string;
  /**
   * A page that renders the probe, given the import path of `_RouterProbe`. It is
   * also written as `pages/_not-found.<extension>` and `pages/_error.<extension>`.
   */
  page: (probeImport: string) => string;
};

/** Links the probe renders, by test id. */
export const PROBE_LINKS = {
  'to-profile': '/~jdoe',
  'to-tool': '/t/pdf',
  'to-docs': '/d/guide/intro',
  'to-missing': '/~missing',
  'to-boom': '/~boom',
  'to-nowhere': '/no/page/here',
} as const;

type RouterPage = { pattern: string; params: Record<string, string>; id: string };
type ProbeState = { page: RouterPage | null; navigation: RouterPage | null; state: string };

const PROFILE: RouterPage = {
  pattern: '/people/[username]',
  params: { username: 'jdoe' },
  id: 'people/[username]',
};
const SETTINGS: RouterPage = {
  pattern: '/people/[username]/settings',
  params: { username: 'jdoe' },
  id: 'people/[username]/settings',
};
const TOOL: RouterPage = {
  pattern: '/convert/[tool]',
  params: { tool: 'pdf' },
  id: '(tools)/convert/[tool]',
};
// The page matches, but its loader answers 404, so `_not-found` renders.
const MISSING: RouterPage = {
  pattern: '/people/[username]',
  params: { username: 'missing' },
  id: 'people/[username]',
};
// The page matches, but its loader throws, so `_error` renders.
const BOOM: RouterPage = {
  pattern: '/people/[username]',
  params: { username: 'boom' },
  id: 'people/[username]',
};
const DOCS: RouterPage = {
  pattern: '/docs/[...path]',
  params: { path: 'guide/intro' },
  id: 'docs/[...path]',
};

const PAGES = [
  'people/[username]',
  'people/[username]/settings',
  '(tools)/convert/[tool]',
  'docs/[...path]',
];

const ROOT = join(import.meta.dirname, '..');

function decodeHtml(text: string): string {
  return text
    .replaceAll(/<!--.*?-->/g, '')
    .replaceAll('&quot;', '"')
    .replaceAll('&#34;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

/**
 * Copies the framework's playground with several `routing.rewrites`, and checks
 * `router.page` and `navigation.page` in the server render, after hydration, and
 * through link clicks, `router.visit()`, back and forward.
 */
export function defineRouterPageContract(
  framework: RouterPageFramework,
  { preview = false }: { preview?: boolean } = {},
): void {
  let fixture: IsolatedPlayground;
  let browser: Browser;

  beforeAll(async () => {
    fixture = await createIsolatedPlayground(ROOT, framework.playground);
    const config = readConfig(fixture.root);
    await writeFile(
      join(fixture.root, 'void.config.ts'),
      renderVoidConfig({
        ...config,
        routing: {
          ...config.routing,
          rewrites: {
            '/~:username': '/people/:username',
            '/@:username/settings': '/people/:username/settings',
            '/t/:tool': '/convert/:tool',
            '/d/*': '/docs/:splat',
          },
        },
      }),
    );
    const pagesDir = join(fixture.root, 'pages');
    await writeFile(join(pagesDir, `_RouterProbe.${framework.extension}`), framework.probe);
    await Promise.all(
      ['_not-found', '_error'].map((boundary) =>
        writeFile(
          join(pagesDir, `${boundary}.${framework.extension}`),
          framework.page('./_RouterProbe'),
        ),
      ),
    );
    await Promise.all(
      PAGES.map(async (page) => {
        const file = join(pagesDir, `${page}.${framework.extension}`);
        await mkdir(join(file, '..'), { recursive: true });
        const probeImport = posix.relative(posix.dirname(page), '_RouterProbe');
        await writeFile(
          file,
          framework.page(probeImport.startsWith('.') ? probeImport : `./${probeImport}`),
        );
      }),
    );
    await writeFile(
      join(pagesDir, 'people/[username].server.ts'),
      `import { defineHandler } from 'void';

export const loader = defineHandler((c) => {
  const username = c.req.param('username');
  if (username === 'boom') {
    throw new Error('boom');
  }
  return username === 'missing' ? c.notFound() : {};
});
`,
    );
    browser = await launchPagesBrowser();
  });

  afterAll(async () => {
    await browser?.close();
    await fixture?.cleanup();
  });

  function defineTests(getBase: () => string): void {
    it('renders router.page on the server', async () => {
      for (const [path, expected, status] of [
        ['/~jdoe', PROFILE, 200],
        ['/@jdoe/settings', SETTINGS, 200],
        ['/t/pdf', TOOL, 200],
        // _not-found renders, and page still follows the URL's match.
        ['/~missing', MISSING, 404],
        // _error renders for a loader that throws, and page still follows the URL.
        ['/~boom', BOOM, 500],
        ['/no/page/here', null, 404],
      ] as const) {
        const response = await fetch(getBase() + path);
        expect(response.status, path).toBe(status);
        const html = await response.text();
        const probe = html.match(/<pre id="router-page"[^>]*>([\s\S]*?)<\/pre>/);
        assert(probe, `Expected the router probe in ${path}.`);
        expect(JSON.parse(decodeHtml(probe[1]))).toEqual({
          page: expected,
          navigation: null,
          state: 'idle',
        });
      }
    });

    it('fills navigation.page with the destination before its data loads', async () => {
      const page = await browser.newPage();
      const releases: Array<() => void> = [];
      let holding = false;
      await page.route('**/*', async (route) => {
        const request = route.request();
        const pageData =
          request.headers()['x-voidpages'] === 'true' ||
          new URL(request.url()).pathname.startsWith('/_void/pages/');
        if (holding && pageData) {
          await new Promise<void>((resolve) => {
            releases.push(resolve);
          });
        }
        await route.continue();
      });
      const read = async (): Promise<ProbeState> =>
        JSON.parse((await page.locator('#router-page').textContent()) ?? 'null') as ProbeState;

      let current: RouterPage | null = PROFILE;
      async function navigate(
        start: (page: Page) => Promise<unknown>,
        destination: RouterPage | null,
      ) {
        holding = true;
        await start(page);
        await expect
          .poll(read)
          .toEqual({ page: current, navigation: destination, state: 'loading' });
        holding = false;
        for (const release of releases.splice(0)) {
          release();
        }
        await expect.poll(read).toEqual({ page: destination, navigation: null, state: 'idle' });
        current = destination;
      }

      try {
        await page.goto(getBase() + '/~jdoe');
        await page.waitForFunction(
          () => (window as Window & { __routerProbeReady?: boolean }).__routerProbeReady,
        );
        expect(await read()).toEqual({ page: PROFILE, navigation: null, state: 'idle' });

        await navigate((page) => page.getByTestId('to-tool').click(), TOOL);
        await navigate((page) => page.getByTestId('to-docs').click(), DOCS);
        await navigate((page) => page.evaluate(() => history.back()), TOOL);
        await navigate((page) => page.evaluate(() => history.forward()), DOCS);
        await navigate((page) => page.getByTestId('visit-settings').click(), SETTINGS);
        await navigate((page) => page.evaluate(() => history.go(-3)), PROFILE);
        expect(new URL(page.url()).pathname).toBe('/~jdoe');
        await navigate((page) => page.getByTestId('to-missing').click(), MISSING);
        await navigate((page) => page.getByTestId('to-boom').click(), BOOM);
        // No page matches, so there is no destination page while it loads either.
        await navigate((page) => page.getByTestId('to-nowhere').click(), null);

        // Hydrating _not-found keeps the server's value.
        await page.goto(getBase() + '/~missing');
        await page.waitForFunction(
          () => (window as Window & { __routerProbeReady?: boolean }).__routerProbeReady,
        );
        expect(await read()).toEqual({ page: MISSING, navigation: null, state: 'idle' });
      } finally {
        holding = false;
        for (const release of releases.splice(0)) {
          release();
        }
        await page.close();
      }
    });
  }

  describe('router.page (dev)', { retry: 2 }, () => {
    let child: ChildProcess | undefined;
    let base = '';

    beforeAll(async () => {
      const server = await startServer(
        (port) => (child = spawnFixtureServer(fixture.root, 'dev', port)),
        60_000,
      );
      base = server.base;
    });

    afterAll(async () => {
      if (child) {
        await killChild(child);
      }
    });

    defineTests(() => base);
  });

  if (preview) {
    describe('router.page (preview)', { retry: 2 }, () => {
      let child: ChildProcess | undefined;
      let base = '';

      beforeAll(async () => {
        await execFileAsync('vp', ['run', 'build'], { cwd: fixture.root, stdio: 'pipe' });
        const server = await startServer(
          (port) => (child = spawnFixtureServer(fixture.root, 'preview', port)),
          30_000,
        );
        base = server.base;
      });

      afterAll(async () => {
        if (child) {
          await killChild(child);
        }
      });

      defineTests(() => base);
    });
  }
}

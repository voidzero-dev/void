import { once } from 'node:events';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { collectBrowserDiagnostics } from './browser-helpers.ts';
import { execFileAsync } from './child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from './integration-helpers.ts';
import { launchPagesBrowser } from './pages-browser.ts';

// Adapter packages typecheck their tests without Void's Worker types, so load the test app at
// runtime instead of importing its types.
const { createTestApp } = (await import(
  join(import.meta.dirname, '../packages/void/src/testing/index.ts')
)) as {
  createTestApp: (options: {
    root: string;
  }) => Promise<
    AsyncDisposable & { url: URL; fetch: (request: string | Request) => Promise<Response> }
  >;
};

const shared = {
  'src/lazy.css': '.lazy-marker { color: rgb(1, 2, 3); }\n',
  'src/nested.css': '.nested-marker { color: rgb(4, 5, 6); }\n',
  'src/unused.css': '.unused-marker { color: rgb(7, 8, 9); }\n',
  'src/changed.css': '.changed-marker { color: rgb(13, 14, 15); }\n',
};

export type PagesLazyCssFixture = {
  /** The adapter's playground, which brings its installed packages. */
  playground: string;
  /** The adapter's Vite plugin, as `import { <name> } from '<module>'`. */
  plugin: { name: string; module: string };
  /**
   * `pages/index.*` renders no lazy components, so the dev server's readiness probe loads none.
   * `pages/lazy.*` keeps lazy components for `src/Lazy.*` and `src/Unused.*` and renders only
   * `Lazy`, which imports `./lazy.css` and renders `lazy content`. With `nested`, `Lazy` renders a
   * lazy `src/Nested.*` in turn, which imports `./nested.css` and renders `nested content`.
   * `Unused` imports `./unused.css`.
   */
  pages: Record<string, string>;
  /** Whether the server renders the lazy components' markup, not just starts loading them. */
  rendersLazy: boolean;
  nested: boolean;
  /**
   * A page whose lazy component waits over a second before its `import()`, then renders
   * `slow content`.
   */
  slow?: string;
  /** The pages that render the lazy components, each with its own. Defaults to `/lazy` alone. */
  routes?: ReadonlyArray<PagesLazyCssRoute>;
  /**
   * Files of a workspace package beside the app root, outside it and outside `node_modules`.
   * Pages import them through `__WORKSPACE__`, such as `__WORKSPACE__/Panel.tsx`.
   */
  workspace?: Record<string, string>;
  /**
   * A lazy component's file on `/glob` that the `vp dev` test rewrites while the server runs. The
   * page must then link `.changed-marker`, from the `src/changed.css` the new contents import.
   */
  changed?: { file: string; contents: string };
  /** Checks `/lazy` once it hydrates in `vp dev`. Any console error fails the test. */
  hydrated?: (page: Page) => Promise<void>;
};

export type PagesLazyCssRoute = {
  path: string;
  /** More markup the page renders on the server. */
  html?: ReadonlyArray<string>;
  /** More selectors whose CSS the page links. */
  css?: ReadonlyArray<string>;
};

/** Marks the server-only recording, which the client build must not carry. */
const RECORDING_MARKER = 'void.pageRenderImports';

async function clientScripts(directory: string): Promise<Array<string>> {
  return await Promise.all(
    (await readdir(directory, { recursive: true, encoding: 'utf8' }))
      .filter((file) => file.endsWith('.js'))
      .map((file) => readFile(join(directory, file), 'utf8')),
  );
}

/** Every selector in `css`, with whitespace removed so dev and minified output compare alike. */
function compact(css: string): string {
  return css.replaceAll(/\s+/g, '');
}

function expectLazyCss(
  html: string,
  css: string,
  fixture: PagesLazyCssFixture,
  route: PagesLazyCssRoute,
): void {
  const styles = compact(css);
  expect(styles, route.path).toContain('.lazy-marker{');
  if (fixture.nested) {
    expect(styles, route.path).toContain('.nested-marker{');
  }
  // The page keeps a lazy component it never renders, so its CSS stays out.
  expect(styles).not.toContain('.unused-marker{');
  if (fixture.rendersLazy) {
    expect(html).toContain('lazy content');
    if (fixture.nested) {
      expect(html).toContain('nested content');
    }
  }
  for (const markup of route.html ?? []) {
    expect(html).toContain(markup);
  }
  for (const selector of route.css ?? []) {
    expect(styles).toContain(`${selector}{`);
  }
}

/**
 * Two requests that arrive together load a page's lazy components once between them, and both
 * must render them and link their CSS. A later request renders the components the framework kept.
 */
async function eachLazyRequest(
  fixture: PagesLazyCssFixture,
  fetchPage: (path: string) => Promise<string>,
  check: (html: string, route: PagesLazyCssRoute) => Promise<void>,
) {
  for (const route of fixture.routes ?? [{ path: '/lazy' }]) {
    const concurrent = await Promise.all([fetchPage(route.path), fetchPage(route.path)]);
    for (const html of concurrent) {
      await check(html, route);
    }
    await check(await fetchPage(route.path), route);
  }
}

/**
 * Requests a page and closes the connection before it is sent, as a visitor who leaves does. An
 * aborted `fetch()` leaves the connection between the test app and the Worker open.
 */
async function leaveEarly(url: URL): Promise<void> {
  const socket = connect(Number(url.port), url.hostname);
  await once(socket, 'connect');
  socket.write(`GET ${url.pathname} HTTP/1.1\r\nHost: ${url.host}\r\nAccept: text/html\r\n\r\n`);
  await setTimeout(300);
  socket.resetAndDestroy();
}

function headOf(html: string): string {
  return html.slice(0, html.indexOf('</head>'));
}

/**
 * Checks that a page's HTML carries the CSS of the lazy components its server render loaded, and
 * not that of lazy components it didn't, in a production build served by workerd and in `vp dev`.
 */
export function definePagesLazyCssContract(fixture: PagesLazyCssFixture): void {
  describe('CSS for lazy components a page renders on the server', () => {
    let root: string;
    let cleanup: () => Promise<void>;
    let workspace: string | undefined;

    beforeAll(async () => {
      ({ root, cleanup } = await createIsolatedPlayground(
        fileURLToPath(new URL('..', import.meta.url)),
        fixture.playground,
      ));
      await Promise.all(
        ['db', 'middleware', 'pages', 'public', 'routes', 'src', 'void.config.ts'].map(
          async (path) => {
            await rm(join(root, path), { recursive: true, force: true });
          },
        ),
      );
      const files = {
        'vite.config.ts': `import { ${fixture.plugin.name} } from '${fixture.plugin.module}';
import { voidPlugin } from 'void';
export default { plugins: [voidPlugin(), ${fixture.plugin.name}()] };
`,
        ...shared,
        ...fixture.pages,
      };
      const workspacePath = join(root, '..', `${basename(root)}-workspace`);
      await Promise.all(
        Object.entries(files).map(async ([path, contents]) => {
          await mkdir(dirname(join(root, path)), { recursive: true });
          await writeFile(
            join(root, path),
            contents.replaceAll('__WORKSPACE__', workspacePath.replaceAll('\\', '/')),
          );
        }),
      );
      if (fixture.workspace) {
        workspace = workspacePath;
        await Promise.all(
          Object.entries(fixture.workspace).map(async ([path, contents]) => {
            await mkdir(dirname(join(workspacePath, path)), { recursive: true });
            await writeFile(join(workspacePath, path), contents);
          }),
        );
      }
      await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });
    }, 120_000);

    afterAll(async () => {
      await cleanup?.();
      if (workspace) {
        await rm(workspace, { recursive: true, force: true });
      }
    });

    it('links their stylesheets in a production build', async () => {
      await using app = await createTestApp({ root });
      await eachLazyRequest(
        fixture,
        async (path) => (await app.fetch(path)).text(),
        async (html, route) => {
          const hrefs = [...headOf(html).matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map(
            (match) => match[1],
          );
          const css = await Promise.all(hrefs.map(async (href) => (await app.fetch(href)).text()));
          expectLazyCss(html, css.join('\n'), fixture, route);
        },
      );
    });

    const { slow } = fixture;
    if (slow) {
      it('keeps loading a component after its visitor leaves', async () => {
        await using app = await createTestApp({ root });
        // The Worker has to be running, or the visitor leaves before the page starts to render.
        await (await app.fetch('/')).text();
        const url = new URL(slow, app.url);
        await leaveEarly(url);
        const next = await app.fetch(new Request(url, { signal: AbortSignal.timeout(10_000) }));
        expect(await next.text()).toContain('slow content');
      });
    }

    it('keeps the recording out of the client build', async () => {
      const scripts = await clientScripts(join(root, 'dist/client'));
      expect(scripts.length).toBeGreaterThan(0);
      for (const script of scripts) {
        expect(script).not.toContain(RECORDING_MARKER);
      }
    });

    it('inlines their styles in vp dev', async () => {
      let child: ReturnType<typeof spawnFixtureServer> | undefined;
      try {
        const server = await startServer(
          (port) => (child = spawnFixtureServer(root, 'dev', port)),
          60_000,
        );
        await eachLazyRequest(
          fixture,
          async (path) => (await fetch(`${server.base}${path}`)).text(),
          async (html, route) => {
            const css = [...headOf(html).matchAll(/<style[^>]*>([^<]*)<\/style>/g)].map(
              (match) => match[1],
            );
            expectLazyCss(html, css.join('\n'), fixture, route);
          },
        );
        const { changed, hydrated } = fixture;
        if (changed) {
          await writeFile(join(root, changed.file), changed.contents);
          const changedPage = async () => await (await fetch(`${server.base}/glob`)).text();
          await expect.poll(changedPage, { timeout: 20_000 }).toContain('changed content');
          for (const html of [await changedPage(), await changedPage()]) {
            expect(html).toContain('changed content');
            expect(compact(headOf(html))).toContain('.changed-marker{');
          }
        }
        if (hydrated) {
          const browser = await launchPagesBrowser();
          try {
            const page = await browser.newPage();
            const diagnostics = collectBrowserDiagnostics(page);
            const errors: Array<string> = [];
            page.on('console', (message) => {
              if (message.type() === 'error') {
                errors.push(message.text());
              }
            });
            page.on('pageerror', (error) => errors.push(error.message));
            await page.goto(`${server.base}/lazy`);
            await hydrated(page);
            expect(errors, diagnostics()).toEqual([]);
          } finally {
            await browser.close();
          }
        }
      } finally {
        if (child) {
          await killChild(child);
        }
      }
    }, 90_000);
  });
}

import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync } from './child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from './integration-helpers.ts';
import type { IsolatedPlayground } from './integration-helpers.ts';

// Adapter packages typecheck their tests without Void's Worker types, so load the test app at
// runtime instead of importing its types.
const { createTestApp } = (await import(
  join(import.meta.dirname, '../packages/void/src/testing/index.ts')
)) as {
  createTestApp: (options: {
    root: string;
  }) => Promise<AsyncDisposable & { fetch: (path: string) => Promise<Response> }>;
};

/**
 * An app's own `AsyncLocalStorage`, set in middleware around `next()`, and Void's request
 * scope (a request local), both read throughout a page render. Each request records its locale
 * and id, so a value that leaks to the other request, or is lost, shows in the page.
 */
const shared = {
  'src/locale.ts': `import { AsyncLocalStorage } from 'node:async_hooks';
import { requestLocal } from 'void';

export const locale = new AsyncLocalStorage<string>();
const requestId = requestLocal((): string => 'unset');

export function setRequestId(id: string): void {
  requestId.set(id);
}

/** What this async context sees: the app's locale and Void's request local. */
export function scope(): string {
  return (locale.getStore() ?? 'none') + '|' + requestId.get();
}

export function tick(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
`,
  'middleware/01.locale.ts': `import { defineMiddleware } from 'void';
import { locale, setRequestId } from '../src/locale.ts';

export default defineMiddleware((c, next) => {
  setRequestId(c.req.query('id') ?? 'none');
  return locale.run(c.req.query('locale') ?? 'none', () => next());
});
`,
  // The deferred value resolves after the handler returns, so after middleware's run() exits.
  'pages/locale.server.ts': `import { defineHandler, defer } from 'void';
import type { Deferred } from 'void';
import { scope, tick } from '../src/locale.ts';

export type Props = Readonly<{ loaded: string; later: Deferred<string> }>;

export const loader = defineHandler<Props>(async () => {
  await tick(10);
  return {
    loaded: 'loader=' + scope(),
    later: defer(async () => {
      await tick(50);
      return 'deferred=' + scope();
    }),
  };
});
`,
};

export type PagesAsyncContextFixture = {
  /** The adapter's playground, which brings its installed packages. */
  playground: string;
  /** The adapter's Vite plugin, as `import { <name> } from '<module>'`. */
  plugin: { name: string; module: string };
  /**
   * Page files. `pages/locale.*` renders `shell=${scope()}` and the `later` prop that
   * `pages/locale.server.ts` defers.
   */
  pages: Record<string, string>;
  /**
   * A page at `/suspended` that renders `suspended=${scope()}` from a component that waits for
   * a timer first, for adapters that render past an await. `streamed` adapters send it after the
   * shell, in a hidden element.
   */
  suspended?: { streamed: boolean };
};

const LOCALES = [
  ['fr', 'a'],
  ['de', 'b'],
] as const;

type FetchPage = (path: string) => Promise<string>;

/** Requests both locales at once, so their renders overlap. */
async function fetchBoth(fetchPage: FetchPage, page: string): Promise<Array<string>> {
  return Promise.all(
    LOCALES.map(([locale, id]) => fetchPage(`/${page}?locale=${locale}&id=${id}`)),
  );
}

function expectOnlyOwnScope(html: string, label: string, own: string): void {
  expect(html).toContain(`${label}=${own}`);
  for (const [locale, id] of LOCALES) {
    if (`${locale}|${id}` !== own) {
      expect(html).not.toContain(`${locale}|${id}`);
    }
  }
}

async function expectRequestContext(
  fetchPage: FetchPage,
  fixture: PagesAsyncContextFixture,
): Promise<void> {
  const pages = await fetchBoth(fetchPage, 'locale');
  for (const [index, [locale, id]] of LOCALES.entries()) {
    const html = pages[index];
    const own = `${locale}|${id}`;
    expectOnlyOwnScope(html, 'loader', own);
    expectOnlyOwnScope(html, 'shell', own);
    expectOnlyOwnScope(html, 'deferred', own);
    // The deferred value streams in a script after the shell's document.
    expect(html.indexOf(`deferred=${own}`)).toBeGreaterThan(html.indexOf('</html>'));
  }

  if (!fixture.suspended) {
    return;
  }
  const suspended = await fetchBoth(fetchPage, 'suspended');
  for (const [index, [locale, id]] of LOCALES.entries()) {
    const html = suspended[index];
    const own = `${locale}|${id}`;
    expectOnlyOwnScope(html, 'suspended', own);
    if (fixture.suspended.streamed) {
      // React streams a boundary that resolves after the shell in a hidden element.
      expect(html).toMatch(
        new RegExp(
          `<div hidden id="S:\\d+">(?:(?!</div>).)*suspended=${own.replace('|', String.raw`\|`)}`,
          's',
        ),
      );
    }
  }
}

/**
 * Checks that an app's `AsyncLocalStorage` value from middleware, and Void's request scope, are
 * readable in the loader, the rendered shell, `defer()` resolvers and suspended components, in a
 * production build served by workerd and in `vp dev`.
 */
export function definePagesAsyncContextContract(fixture: PagesAsyncContextFixture): void {
  describe('request context during a page render', () => {
    let root: string;
    let cleanup: IsolatedPlayground['cleanup'] | undefined;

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
      await Promise.all(
        Object.entries(files).map(async ([path, contents]) => {
          await mkdir(dirname(join(root, path)), { recursive: true });
          await writeFile(join(root, path), contents);
        }),
      );
      await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });
    }, 120_000);

    afterAll(async () => {
      await cleanup?.();
    });

    it('keeps each request context through the render in a production build', async () => {
      await using app = await createTestApp({ root });
      await expectRequestContext(async (path) => (await app.fetch(path)).text(), fixture);
    });

    it('keeps each request context through the render in vp dev', async () => {
      let child: ReturnType<typeof spawnFixtureServer> | undefined;
      try {
        const server = await startServer(
          (port) => (child = spawnFixtureServer(root, 'dev', port)),
          60_000,
        );
        await expectRequestContext(
          async (path) => (await fetch(`${server.base}${path}`)).text(),
          fixture,
        );
      } finally {
        if (child) {
          await killChild(child);
        }
      }
    }, 90_000);
  });
}

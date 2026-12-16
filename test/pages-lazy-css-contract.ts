import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from './integration-helpers.ts';

// Adapter packages typecheck their tests without Void's Worker types, so load the test app at
// runtime instead of importing its types.
const { createTestApp } = (await import(
  join(import.meta.dirname, '../packages/void/src/testing/index.ts')
)) as {
  createTestApp: (options: {
    root: string;
  }) => Promise<AsyncDisposable & { fetch: (path: string) => Promise<Response> }>;
};

const shared = {
  'src/lazy.css': '.lazy-marker { color: rgb(1, 2, 3); }\n',
  'src/nested.css': '.nested-marker { color: rgb(4, 5, 6); }\n',
  'src/unused.css': '.unused-marker { color: rgb(7, 8, 9); }\n',
};

export type PagesLazyCssFixture = {
  /** The adapter's playground, which brings its installed packages. */
  playground: string;
  /** The adapter's Vite plugin, as `import { <name> } from '<module>'`. */
  plugin: { name: string; module: string };
  /**
   * `pages/index.*` keeps lazy components for `src/Lazy.*` and `src/Unused.*` and renders only
   * `Lazy`, which imports `./lazy.css` and renders `lazy content`. With `nested`, `Lazy` renders a
   * lazy `src/Nested.*` in turn, which imports `./nested.css` and renders `nested content`.
   * `Unused` imports `./unused.css`.
   */
  pages: Record<string, string>;
  /** Whether the server renders the lazy components' markup, not just starts loading them. */
  rendersLazy: boolean;
  nested: boolean;
};

/** Every selector in `css`, with whitespace removed so dev and minified output compare alike. */
function compact(css: string): string {
  return css.replaceAll(/\s+/g, '');
}

function expectLazyCss(html: string, css: string, fixture: PagesLazyCssFixture): void {
  const styles = compact(css);
  expect(styles).toContain('.lazy-marker{');
  if (fixture.nested) {
    expect(styles).toContain('.nested-marker{');
  }
  // The page keeps a lazy component it never renders, so its CSS stays out.
  expect(styles).not.toContain('.unused-marker{');
  if (fixture.rendersLazy) {
    expect(html).toContain('lazy content');
    if (fixture.nested) {
      expect(html).toContain('nested content');
    }
  }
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
    let cleanup: () => void;

    beforeAll(() => {
      ({ root, cleanup } = createIsolatedPlayground(
        fileURLToPath(new URL('..', import.meta.url)),
        fixture.playground,
      ));
      for (const path of [
        'db',
        'middleware',
        'pages',
        'public',
        'routes',
        'src',
        'void.config.ts',
      ]) {
        rmSync(join(root, path), { recursive: true, force: true });
      }
      const files = {
        'vite.config.ts': `import { ${fixture.plugin.name} } from '${fixture.plugin.module}';
import { voidPlugin } from 'void';
export default { plugins: [voidPlugin(), ${fixture.plugin.name}()] };
`,
        ...shared,
        ...fixture.pages,
      };
      for (const [path, contents] of Object.entries(files)) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), contents);
      }
      execFileSync('vp', ['build'], { cwd: root, stdio: 'pipe' });
    }, 120_000);

    afterAll(() => {
      cleanup?.();
    });

    it('links their stylesheets in a production build', async () => {
      await using app = await createTestApp({ root });
      // The first request loads the lazy components. Later ones render the loaded components.
      for (let request = 0; request < 2; request++) {
        const html = await (await app.fetch('/')).text();
        const hrefs = [...headOf(html).matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map(
          (match) => match[1],
        );
        const css = await Promise.all(hrefs.map(async (href) => (await app.fetch(href)).text()));
        expectLazyCss(html, css.join('\n'), fixture);
      }
    });

    it('inlines their styles in vp dev', async () => {
      let child: ReturnType<typeof spawnFixtureServer> | undefined;
      try {
        const server = await startServer(
          (port) => (child = spawnFixtureServer(root, 'dev', port)),
          60_000,
        );
        for (let request = 0; request < 2; request++) {
          const html = await (await fetch(`${server.base}/`)).text();
          const css = [...headOf(html).matchAll(/<style[^>]*>([^<]*)<\/style>/g)].map(
            (match) => match[1],
          );
          expectLazyCss(html, css.join('\n'), fixture);
        }
      } finally {
        if (child) {
          await killChild(child);
        }
      }
    }, 90_000);
  });
}

import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vite-plus/test';
import { execAsync } from './child-process.ts';
import { createPackageFixtureDir } from './integration-helpers.ts';

const MD_PLUGIN = join(import.meta.dirname, '../packages/md/dist/plugin.mjs');

type IslandCssApp = {
  /** The adapter package directory, e.g. `packages/react`. */
  packageDir: string;
  /** The adapter's plugin export in `dist/plugin.mjs`, e.g. `voidReact`. */
  pluginName: string;
  /** App files by path. `index` and `about` must ship no JavaScript. */
  files: Record<string, string> | ((root: string) => Record<string, string>);
  /** Rules (as minified CSS) every page must link, found once in the client build. */
  expectedCss: Array<string>;
  /** Extra assertions for each page. */
  check?: (page: { file: string; html: string; css: string }) => void;
  /** Extra assertions against this same production build. */
  checkBuild?: (build: Awaited<ReturnType<typeof buildIslandApp>>) => Promise<void> | void;
};

/** The stylesheet links of a page, without a regular expression. */
function stylesheetHrefs(html: string): Array<string> {
  const marker = '<link rel="stylesheet" href="';
  return html
    .split(marker)
    .slice(1)
    .map((rest) => rest.slice(0, rest.indexOf('"')));
}

/**
 * Builds the app for production with the built Void packages. The app has no
 * package.json, so `@void/<adapter>` resolves to the adapter package itself.
 */
export async function buildIslandApp(
  app: Omit<IslandCssApp, 'expectedCss' | 'check' | 'checkBuild'>,
): Promise<{
  root: string;
  page(file: string): Promise<{ html: string; css: string }>;
  /** The text of every built file under `dist/<dir>`, keyed by its URL-style relative path. */
  output(dir: 'client' | 'ssr'): Promise<Map<string, string>>;
  cleanup(): Promise<void>;
}> {
  const root = await createPackageFixtureDir(app.packageDir, '__tmp_island_css_');
  try {
    const plugin = pathToFileURL(join(app.packageDir, 'dist/plugin.mjs')).href;
    const files: Record<string, string> = {
      'vite.config.mjs': `import { voidPlugin } from 'void';
import { ${app.pluginName} } from ${JSON.stringify(plugin)};
import { voidMarkdown } from ${JSON.stringify(pathToFileURL(MD_PLUGIN).href)};
export default { plugins: [voidPlugin(), ${app.pluginName}(), voidMarkdown()] };
`,
      'void.config.ts': `import { defineConfig } from 'void/config';
export default defineConfig({ output: 'static', worker: { compatibility_date: '2026-02-24' } });
`,
      'pages/about.md': '---\ntitle: About\n---\n\n# About\n',
      ...(typeof app.files === 'function' ? app.files(root) : app.files),
    };
    await Promise.all(
      Object.entries(files).map(async ([file, content]) => {
        await mkdir(dirname(join(root, file)), { recursive: true });
        await writeFile(join(root, file), content);
      }),
    );
    // The native loader keeps the config's imports in the adapter package scope.
    await execAsync('vp build --configLoader native', { cwd: root, stdio: 'pipe' });
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
  const client = join(root, 'dist/client');
  return {
    root,
    async page(file) {
      const html = await readFile(join(client, file), 'utf8');
      const css = (
        await Promise.all(stylesheetHrefs(html).map((href) => readFile(join(client, href), 'utf8')))
      ).join('\n');
      return { html, css };
    },
    async output(dir) {
      const out = join(root, 'dist', dir);
      const files = new Map<string, string>();
      await Promise.all(
        (await readdir(out, { recursive: true, encoding: 'utf8' })).map(async (file) => {
          if (file.endsWith('.js') || file.endsWith('.css') || file.endsWith('.html')) {
            files.set(file.replaceAll('\\', '/'), await readFile(join(out, file), 'utf8'));
          }
        }),
      );
      return files;
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/** How many times `text` contains `part`. */
export function countOf(text: string, part: string): number {
  return text.split(part).length - 1;
}

/**
 * Shared by the four adapters: a layout renders a component that imports CSS.
 * Production must link that CSS on island and Markdown pages, as dev does,
 * even though the pages ship no JavaScript.
 */
export function defineIslandCssBuildTest(app: IslandCssApp): void {
  it('links the CSS that a layout component imports on island and Markdown pages', async () => {
    const build = await buildIslandApp(app);
    try {
      for (const file of ['index.html', 'about.html']) {
        const { html, css } = await build.page(file);
        for (const rule of app.expectedCss) {
          expect(countOf(css, rule), `${file}: ${rule}`).toBe(1);
        }
        expect(html, file).not.toContain('<script');
        app.check?.({ file, html, css });
      }
      // Rolldown keeps each stylesheet module in one chunk, so no rule repeats.
      const clientCss = [...(await build.output('client'))]
        .flatMap(([file, text]) => (file.endsWith('.css') ? [text] : []))
        .join('\n');
      for (const rule of app.expectedCss) {
        expect(countOf(clientCss, rule), rule).toBe(1);
      }
      await app.checkBuild?.(build);
    } finally {
      await build.cleanup();
    }
  }, 120_000);
}

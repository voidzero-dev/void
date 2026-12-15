import { execSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vite-plus/test';
import { createPackageFixtureDir } from './fixture-dir.ts';

type PagesRootLayoutApp = {
  /** The adapter package directory, e.g. `packages/react`. */
  packageDir: string;
  /** The adapter's plugin export in `dist/plugin.mjs`, e.g. `voidReact`. */
  pluginName: string;
  /**
   * The adapter's `pages/layout.*`, which imports `./layout.css`, and two hydrated pages,
   * `pages/index.*` and `pages/about.*`.
   */
  files: Record<string, string>;
  /** `pages/about.*` again, declaring `layout = false`. */
  aboutWithoutLayout: Record<string, string>;
};

const LAYOUT_CSS = '.root-layout { --root-layout-marker: 1; }\n';

/**
 * Shared by the four adapters. The first page always renders the root layout, so the
 * client entry imports it statically and its code and styles load with the entry, in
 * the page's own preloads. One page that skips the layout keeps it a lazy import, so
 * that page doesn't load the layout's styles.
 */
export function definePagesStaticRootLayoutTest(app: PagesRootLayoutApp): void {
  it('loads the root layout with the client entry unless a page skips it', () => {
    const root = createPackageFixtureDir(app.packageDir, '__tmp_root_layout_');
    try {
      const plugin = pathToFileURL(join(app.packageDir, 'dist/plugin.mjs')).href;
      write(root, {
        'vite.config.mjs': `import { voidPlugin } from 'void';
import { ${app.pluginName} } from ${JSON.stringify(plugin)};
export default { plugins: [voidPlugin(), ${app.pluginName}()] };
`,
        'void.config.ts': `import { defineConfig } from 'void/config';
export default defineConfig({ output: 'static', worker: { compatibility_date: '2026-02-24' } });
`,
        'pages/layout.css': LAYOUT_CSS,
        ...app.files,
      });

      const shared = build(root);
      expect(shared.layoutIsLazy).toBe(false);
      expect(shared.layoutCssIn('index')).toBe(true);
      expect(shared.layoutCssIn('about')).toBe(true);

      write(root, app.aboutWithoutLayout);
      const optOut = build(root);
      expect(optOut.layoutIsLazy).toBe(true);
      expect(optOut.layoutCssIn('index')).toBe(true);
      expect(optOut.layoutCssIn('about')).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 240_000);
}

function write(root: string, files: Record<string, string>): void {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
}

type ViteManifestChunk = { isEntry?: boolean; dynamicImports?: Array<string> };

function build(root: string): {
  layoutIsLazy: boolean;
  layoutCssIn: (page: 'index' | 'about') => boolean;
} {
  rmSync(join(root, 'dist'), { recursive: true, force: true });
  // The native loader keeps the config's imports in the adapter package scope.
  execSync('vp build --configLoader native', { cwd: root, stdio: 'pipe' });
  const client = join(root, 'dist/client');
  const manifest = JSON.parse(readFileSync(join(client, '.vite/manifest.json'), 'utf8')) as Record<
    string,
    ViteManifestChunk
  >;
  const entry = manifest['virtual:void-pages-client'];
  expect(entry?.isEntry, 'the pages client entry').toBe(true);

  const layoutCss = readdirSync(join(client, 'assets')).find(
    (file) =>
      file.endsWith('.css') &&
      readFileSync(join(client, 'assets', file), 'utf8').includes('--root-layout-marker'),
  );
  expect(layoutCss, 'the layout stylesheet').toBeDefined();
  return {
    layoutIsLazy: entry.dynamicImports?.some((key) => /^pages\/layout\.\w+$/.test(key)) ?? false,
    layoutCssIn: (page) =>
      readFileSync(join(client, `${page}.html`), 'utf8').includes(`/assets/${layoutCss}`),
  };
}

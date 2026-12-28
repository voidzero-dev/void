import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vite-plus/test';
import { execAsync } from './child-process.ts';
import { createPackageFixtureDir } from './fixture-dir.ts';
import { killChild, spawnTestServer, startServer } from './integration-helpers.ts';
import type { StartedServer } from './integration-helpers.ts';
import { launchPagesBrowser } from './pages-browser.ts';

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
  /** The adapter's `pages/_error.*`, which renders the error's message. */
  errorPage: Record<string, string>;
};

const LAYOUT_CSS = '.root-layout { --root-layout-marker: 1; }\n';

/**
 * Shared by the four adapters. When a page renders the root layout, the client build adds it
 * as an entry of its own, so Rolldown counts what it imports as loaded up front, and each page
 * preloads its code and styles. The client entry still imports it lazily, so a layout that throws
 * as it loads reaches the error page. A page that skips the layout loads neither its code nor its
 * styles.
 */
export function definePagesRootLayoutEntryTest(app: PagesRootLayoutApp): void {
  it('builds the root layout as a client entry, and keeps it off a page that skips it', async () => {
    const root = await createPackageFixtureDir(app.packageDir, '__tmp_root_layout_');
    try {
      const plugin = pathToFileURL(join(app.packageDir, 'dist/plugin.mjs')).href;
      await write(root, {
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

      const shared = await build(root);
      expect(shared.layoutIsEntry).toBe(true);
      expect(shared.layoutIsLazy).toBe(true);
      expect(await shared.layoutPreloadedIn('index')).toBe(true);
      expect(await shared.layoutCssIn('index')).toBe(true);
      expect(await shared.layoutCssIn('about')).toBe(true);

      await write(root, app.aboutWithoutLayout);
      const optOut = await build(root);
      expect(optOut.layoutIsEntry).toBe(true);
      expect(optOut.layoutIsLazy).toBe(true);
      expect(await optOut.layoutCssIn('index')).toBe(true);
      expect(await optOut.layoutCssIn('about')).toBe(false);
      expect(await optOut.layoutPreloadedIn('index')).toBe(true);
      expect(await optOut.layoutPreloadedIn('about')).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 240_000);

  // A single-bundle build takes one input, and an input the app named 'pages-root-layout' is the
  // app's. Either way the build adds no layout entry, and the layout loads lazily, as on main.
  it.each([
    {
      when: 'the output is one bundle',
      config: 'build: { rolldownOptions: { output: { codeSplitting: false } } }',
    },
    {
      when: "the app already has an input named 'pages-root-layout'",
      config:
        "environments: { client: { build: { rolldownOptions: { input: { 'pages-root-layout': './src/extra.ts' } } } } }",
    },
  ])(
    'leaves the client input alone when $when',
    async ({ config }) => {
      const root = await createPackageFixtureDir(app.packageDir, '__tmp_root_layout_input_');
      try {
        const plugin = pathToFileURL(join(app.packageDir, 'dist/plugin.mjs')).href;
        await write(root, {
          'vite.config.mjs': `import { voidPlugin } from 'void';
import { ${app.pluginName} } from ${JSON.stringify(plugin)};
export default { plugins: [voidPlugin(), ${app.pluginName}()], ${config} };
`,
          'void.config.ts': `import { defineConfig } from 'void/config';
export default defineConfig({ output: 'static', worker: { compatibility_date: '2026-02-24' } });
`,
          'pages/layout.css': LAYOUT_CSS,
          'src/extra.ts': "console.log('app script marker');\n",
          ...app.files,
        });
        const out = await build(root);
        expect(out.layoutIsEntry).toBe(false);
        expect(await out.layoutCssIn('index')).toBe(true);
        if (config.includes('extra.ts')) {
          expect(await out.assetsInclude('app script marker')).toBe(true);
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    240_000,
  );

  it.each([
    { when: 'every page renders it', files: {} },
    { when: 'a page skips it', files: app.aboutWithoutLayout },
  ])(
    'shows the error page when the root layout throws in the browser and $when',
    async ({ files }) => {
      const root = await createPackageFixtureDir(app.packageDir, '__tmp_root_layout_error_');
      let server: StartedServer | undefined;
      const browser = await launchPagesBrowser();
      try {
        const plugin = pathToFileURL(join(app.packageDir, 'dist/plugin.mjs')).href;
        await write(root, {
          'vite.config.mjs': `import { voidPlugin } from 'void';
import { ${app.pluginName} } from ${JSON.stringify(plugin)};
export default { plugins: [voidPlugin(), ${app.pluginName}()] };
`,
          'void.config.ts': `import { defineConfig } from 'void/config';
export default defineConfig({ output: 'static', worker: { compatibility_date: '2026-02-24' } });
`,
          'pages/layout.css': LAYOUT_CSS,
          // A dependency of the root layout that fails as its module initializes, in the browser only.
          'src/client-throw.ts':
            "if (typeof document !== 'undefined') throw new Error('root layout dependency failed');\nexport {};\n",
          ...app.files,
          ...app.errorPage,
          ...files,
        });
        const [layoutFile] = Object.keys(app.files).filter((file) => /^pages\/layout\./.test(file));
        const layout = await readFile(join(root, layoutFile), 'utf8');
        await writeFile(
          join(root, layoutFile),
          layout.replace(
            "import './layout.css';",
            "import './layout.css';\nimport '../src/client-throw';",
          ),
        );
        await execAsync('vp build --configLoader native', { cwd: root, stdio: 'pipe' });
        server = await startServer(
          (port) =>
            spawnTestServer(
              'vp',
              [
                'preview',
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
          30_000,
        );
        const page = await browser.newPage();
        await page.goto(server.base + '/');
        const recovery = page.locator('main[data-void-page-error]');
        await recovery.waitFor({ timeout: 15_000 });
        expect(await recovery.getByRole('link', { name: 'Try again' }).count()).toBe(1);
        expect(await recovery.getByRole('link', { name: 'Go home' }).count()).toBe(1);
      } finally {
        await browser.close();
        if (server) {
          await killChild(server.child);
        }
        await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    },
    240_000,
  );
}

async function write(root: string, files: Record<string, string>): Promise<void> {
  await Promise.all(
    Object.entries(files).map(async ([file, content]) => {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), content);
    }),
  );
}

type ViteManifestChunk = { file: string; isEntry?: boolean; dynamicImports?: Array<string> };

async function build(root: string): Promise<{
  /** Whether the client build has the root layout as an entry of its own. */
  layoutIsEntry: boolean;
  /** Whether the Pages client entry imports the root layout with `import()`. */
  layoutIsLazy: boolean;
  layoutPreloadedIn: (page: 'index' | 'about') => Promise<boolean>;
  layoutCssIn: (page: 'index' | 'about') => Promise<boolean>;
  /** Whether a built client script contains `text`. */
  assetsInclude: (text: string) => Promise<boolean>;
}> {
  await rm(join(root, 'dist'), { recursive: true, force: true });
  // The native loader keeps the config's imports in the adapter package scope.
  await execAsync('vp build --configLoader native', { cwd: root, stdio: 'pipe' });
  const client = join(root, 'dist/client');
  const manifest = JSON.parse(
    await readFile(join(client, '.vite/manifest.json'), 'utf8'),
  ) as Record<string, ViteManifestChunk>;
  const entry = manifest['virtual:void-pages-client'];
  expect(entry?.isEntry, 'the pages client entry').toBe(true);

  const cssFiles = (await readdir(join(client, 'assets'))).filter((file) => file.endsWith('.css'));
  const cssTexts = await Promise.all(
    cssFiles.map((file) => readFile(join(client, 'assets', file), 'utf8')),
  );
  const layoutCss = cssFiles.find((_, index) => cssTexts[index].includes('--root-layout-marker'));
  expect(layoutCss, 'the layout stylesheet').toBeDefined();
  const layoutKey = Object.keys(manifest).find((key) => /^pages\/layout\.\w+$/.test(key));
  const html = (page: string) => readFile(join(client, `${page}.html`), 'utf8');
  return {
    layoutIsEntry: layoutKey !== undefined && manifest[layoutKey].isEntry === true,
    layoutIsLazy: layoutKey !== undefined && (entry.dynamicImports ?? []).includes(layoutKey),
    layoutPreloadedIn: async (page) =>
      layoutKey !== undefined &&
      (await html(page)).includes(`<link rel="modulepreload" href="/${manifest[layoutKey].file}"`),
    layoutCssIn: async (page) =>
      (await readFile(join(client, `${page}.html`), 'utf8')).includes(`/assets/${layoutCss}`),
    assetsInclude: async (text) => {
      const files = (await readdir(join(client, 'assets'))).filter((file) => file.endsWith('.js'));
      const texts = await Promise.all(
        files.map((file) => readFile(join(client, 'assets', file), 'utf8')),
      );
      return texts.some((content) => content.includes(text));
    },
  };
}

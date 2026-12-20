import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vite-plus/test';
import { waitForIslandsHydrated } from './browser-helpers.ts';
import { execAsync } from './child-process.ts';
import { createPackageFixtureDir } from './fixture-dir.ts';
import { killChild, spawnTestServer, startServer } from './integration-helpers.ts';
import type { StartedServer } from './integration-helpers.ts';
import { launchPagesBrowser } from './pages-browser.ts';

/** A group file, or Rolldown's runtime helpers, which stay their own chunk. */
const GROUP_FILE = /^(styles|vendor|shell|common|shared-lazy|rolldown-runtime)-/;

type PagesFirstLoadApp = {
  /** The adapter package directory, e.g. `packages/react`. */
  packageDir: string;
  /** The adapter's plugin export in `dist/plugin.mjs`, e.g. `voidReact`. */
  pluginName: string;
  /**
   * The adapter's `pages/layout.*`, which imports `../src/shell.ts` and `./layout.css`;
   * hydrated `pages/index.*` and `pages/about.*`, which import `../src/shared.ts`, and
   * `index` also `./index.css`; and `pages/counter.island.*`, which hydrates the
   * adapter's `src/Counter.*` as an island.
   */
  files: Record<string, string>;
  /** The file extension of the adapter's components, e.g. `tsx`. */
  extension: string;
  /**
   * The source of a page or layout that runs `code` as it loads, renders the `text` it declares
   * and its children, and exports `layout` when given.
   */
  component: (code: string, layout?: string) => string;
};

/**
 * Shared by the four adapters. The Pages client build groups what the first page loads
 * into a `vendor` file (packages), a `shell` file (the app's own entry-time modules) and a
 * `common` file (what the islands entry also loads), so the first page preloads a handful
 * of files instead of one chunk per combination of pages.
 */
export function definePagesFirstLoadChunksTest(app: PagesFirstLoadApp): void {
  it('groups what the first page loads into vendor, shell and common files', async () => {
    const root = await createFixture(app);
    try {
      const out = await build(root);
      const groupScripts = (name: string) =>
        out.files.filter((file) => file.startsWith(`${name}-`) && file.endsWith('.js'));
      expect(groupScripts('vendor')).toHaveLength(1);
      expect(groupScripts('shell')).toHaveLength(1);
      expect(groupScripts('common')).toHaveLength(1);

      // Everything the entry and the root layout entry load up front is in one of the
      // groups or Rolldown's runtime. Today's output splits it across a chunk per combination of
      // pages instead.
      const home = await out.page('index');
      const entry = out.entryFile;
      const layout = out.layoutEntryFile;
      expect(layout).toMatch(/^pages-root-layout-/);
      const upFront = new Set([...out.staticClosure(entry), ...out.staticClosure(layout)]);
      expect(upFront.size).toBeGreaterThan(0);
      for (const file of upFront) {
        expect(file, 'loaded with the entries').toMatch(GROUP_FILE);
      }
      // Beyond those, the homepage loads only the two entries and its own page's chunks.
      const pageChunks = out.pageChunks('index');
      expect(pageChunks.size).toBeGreaterThan(0);
      expect([...home.scripts].sort()).toEqual([entry, layout, ...upFront, ...pageChunks].sort());

      // The entry awaits its first page, and the page's chunk imports the shell. An entry
      // inside the shell would wait on itself, so it stays its own file and nothing imports it.
      expect(entry).toMatch(/^pages-client-/);
      for (const [file, imports] of out.staticImports) {
        expect(imports.includes(entry), file).toBe(false);
      }

      // Stylesheets: everything the first page loads in one file, in the order the imports run,
      // then the page's own.
      const styleTexts = await Promise.all(home.styles.map(out.text));
      const shellCss =
        home.styles.find((_, index) => styleTexts[index].includes('--shell-first')) ?? '';
      expect(shellCss).toMatch(/^styles-/);
      const shellText = await out.text(shellCss);
      const authored = ['--reset', '--fake-ui', '--shell-first', '--shell-second'];
      const positions = authored.map((marker) => shellText.indexOf(marker));
      expect(positions.every((position) => position >= 0)).toBe(true);
      expect(positions).toEqual([...positions].sort((a, b) => a - b));
      const pageCss =
        home.styles.find((_, index) => styleTexts[index].includes('--index-page')) ?? '';
      expect(pageCss).not.toBe('');
      expect(home.styles.indexOf(shellCss)).toBeLessThan(home.styles.indexOf(pageCss));

      // An island page loads the islands entry and common, never the shell or vendor.
      const island = await out.page('counter');
      // A dependency the shell shares with a lazy island stays off the island's initial load.
      expect((await Promise.all(home.scripts.map(out.text))).join('\n')).toContain(
        'counter-state-marker',
      );
      expect((await Promise.all(island.scripts.map(out.text))).join('\n')).not.toContain(
        'counter-state-marker',
      );
      expect(island.scripts.some((file) => file.startsWith('islands-client-'))).toBe(true);
      expect(island.scripts.some((file) => file.startsWith('common-'))).toBe(true);
      for (const file of [...island.scripts, ...island.styles]) {
        expect(file, 'island page file').not.toMatch(/^(shell|vendor)-.*\.js$/);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 240_000);

  // Void's styles group keeps the authored order both ways: the app's color beats the package's,
  // and the package's background beats the reset's. With the app's own groups, Void neither groups
  // nor reorders. This app moves the package into a chunk of its own, which links before the
  // layout's file. That file holds both the reset and the app's color, so both beat the package.
  // Apps that split their own chunks keep stylesheets together themselves, as the Pages routing
  // guide says.
  const stylesheetCases = [
    {
      splitting: "Void's groups",
      extraConfig: '',
      expected: { color: 'rgb(0, 0, 255)', background: 'rgb(255, 0, 0)' },
    },
    {
      splitting: "the app's own groups",
      extraConfig: `build: { rolldownOptions: { output: { codeSplitting: { groups: [{ name: 'ui', test: /node_modules[\\\\/]fake-ui[\\\\/]/ }] } } } }`,
      expected: { color: 'rgb(0, 0, 255)', background: 'rgb(128, 128, 128)' },
    },
  ];
  it.each(stylesheetCases)(
    'applies styles in the order they are imported with $splitting',
    async ({ extraConfig, expected }) => {
      const root = await createFixture(app, extraConfig);
      let server: StartedServer | undefined;
      const browser = await launchPagesBrowser();
      try {
        const out = await build(root);
        if (!extraConfig) {
          const home = await out.page('index');
          expect(out.files.filter((file) => /^vendor-.*\.js$/.test(file))).toHaveLength(1);
          const styleTexts = await Promise.all(home.styles.map(out.text));
          const packageCss = home.styles.find((_, index) =>
            styleTexts[index].includes('--fake-ui'),
          );
          const appCss = home.styles.find((_, index) =>
            styleTexts[index].includes('--shell-second'),
          );
          expect(packageCss).toMatch(/^styles-/);
          expect(appCss).toBe(packageCss);
        }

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
        await page.waitForSelector('#app[data-hydrated="true"]');
        const shell = await page.$eval('.shell', (element) => {
          const style = getComputedStyle(element);
          return { color: style.color, background: style.backgroundColor };
        });
        expect(shell).toEqual(expected);

        // The counter opts out of the root layout. Neither entry should link the other's CSS.
        await page.goto(server.base + '/counter');
        await waitForIslandsHydrated(page);
        expect(
          await page.locator('button').evaluate((button) => getComputedStyle(button).color),
        ).toBe('rgb(0, 128, 0)');
        const css = async (name: string) =>
          (await Promise.all((await out.page(name)).styles.map(out.text))).join('\n');
        expect(await css('counter')).not.toContain('--root-layout');
        expect(await css('index')).not.toContain('--counter');
      } finally {
        await browser.close();
        if (server) {
          await killChild(server.child);
        }
        await rm(root, { recursive: true, force: true });
      }
    },
    240_000,
  );

  // The pages share a component and a stylesheet the root layout doesn't use, so each gets a file
  // of its own. A page imports its own stylesheet last to override them.
  it("links a page's own styles after the shared ones it imports", async () => {
    const root = await createFixture(app);
    try {
      const marker = (name: string) => `.${name} { --order-${name}: 1; }\n`;
      const page = (name: string, layout?: string) => ({
        [`pages/${name}.css`]: marker(name),
        [`pages/${name}.${app.extension}`]: app.component(
          `import '../src/theme.css';
import { card } from '../src/card';
import './${name}.css';
const text = card();`,
          layout,
        ),
      });
      await writeFiles(root, {
        'src/theme.css': marker('theme'),
        'src/card.css': marker('card'),
        'src/card.ts': "import './card.css';\nexport const card = () => 'card';\n",
        'pages/_layouts/plain.css': marker('plain'),
        [`pages/_layouts/plain.${app.extension}`]: app.component(
          "import './plain.css';\nconst text = 'plain';",
        ),
        ...page('inside'),
        ...page('named', "'plain'"),
        ...page('alone', 'false'),
      });
      const out = await build(root);
      const order = async (name: string) => {
        const { styles } = await out.page(name);
        const css = (await Promise.all(styles.map(out.text))).join('\n');
        return [...css.matchAll(/--order-(\w+)/g)].map((match) => match[1]);
      };
      expect(await order('inside')).toEqual(['theme', 'card', 'inside']);
      expect(await order('named')).toEqual(['plain', 'theme', 'card', 'named']);
      expect(await order('alone')).toEqual(['theme', 'card', 'alone']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 240_000);

  it('leaves the output to the app when it sets codeSplitting', async () => {
    const root = await createFixture(
      app,
      `build: { rolldownOptions: { output: { codeSplitting: true } } }`,
    );
    try {
      const out = await build(root);
      expect(out.files.filter((file) => /^(vendor|shell|common)-/.test(file))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 240_000);
}

async function createFixture(app: PagesFirstLoadApp, extraConfig = ''): Promise<string> {
  const root = await createPackageFixtureDir(app.packageDir, '__tmp_first_load_');
  const plugin = pathToFileURL(join(app.packageDir, 'dist/plugin.mjs')).href;
  const files: Record<string, string> = {
    'vite.config.mjs': `import { voidPlugin } from 'void';
import { ${app.pluginName} } from ${JSON.stringify(plugin)};
export default { plugins: [voidPlugin(), ${app.pluginName}()], ${extraConfig} };
`,
    'void.config.ts': `import { defineConfig } from 'void/config';
export default defineConfig({ output: 'static', worker: { compatibility_date: '2026-02-24' } });
`,
    'src/first.css': '.shell-first { --shell-first: 1; }\n',
    'src/second.css': '.shell-second { --shell-second: 1; }\n.shell { color: rgb(0, 0, 255); }\n',
    // A reset sets the shell's background and color. A component library imported after it sets
    // both again, and the app's own stylesheet, imported last, overrides only the color. The
    // authored order wins in both directions: red background, blue text.
    'src/reset.css':
      '.shell { --reset: 1; color: rgb(128, 128, 128); background-color: rgb(128, 128, 128); }\n',
    'node_modules/fake-ui/package.json': JSON.stringify({
      name: 'fake-ui',
      type: 'module',
      main: 'index.js',
    }),
    'node_modules/fake-ui/index.js': "import './style.css';\nexport const fakeUi = 'fake-ui';\n",
    'node_modules/fake-ui/style.css':
      '.shell { --fake-ui: 1; color: rgb(255, 0, 0); background-color: rgb(255, 0, 0); }\n',
    'src/counter-state.ts': "console.log('counter-state-marker');\n",
    'src/shell.ts': `import './counter-state';
import './reset.css';
import { fakeUi } from 'fake-ui';
import './first.css';
import './second.css';
// Uses the package, so its module keeps code in whichever chunk holds it.
(globalThis as { fakeUi?: string }).fakeUi = fakeUi;
export const shellName = 'shell';
`,
    'src/shared.ts': "export const shared = (name: string) => 'shared ' + name;\n",
    'pages/index.css': '.index-page { --index-page: 1; }\n',
    'pages/counter.css': 'button { --counter: 1; color: green; }\n',
    'pages/layout.css': '.root-layout { --root-layout: 1; } button { color: red; }\n',
    ...app.files,
  };
  await writeFiles(root, files);
  return root;
}

async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  await Promise.all(
    Object.entries(files).map(async ([file, content]) => {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), content);
    }),
  );
}

type ViteManifestChunk = {
  file: string;
  isEntry?: boolean;
  imports?: Array<string>;
  dynamicImports?: Array<string>;
};

async function build(root: string) {
  // The native loader keeps the config's imports in the adapter package scope.
  await execAsync('vp build --configLoader native', { cwd: root, stdio: 'pipe' });
  const client = join(root, 'dist/client');
  const assets = join(client, 'assets');
  const manifest = JSON.parse(
    await readFile(join(client, '.vite/manifest.json'), 'utf8'),
  ) as Record<string, ViteManifestChunk>;
  const name = (file: string) => file.slice(file.lastIndexOf('/') + 1);
  const entryFile = name(manifest['virtual:void-pages-client'].file);
  const layoutKey = Object.keys(manifest).find((key) => /^pages\/layout\.\w+$/.test(key)) ?? '';
  const layoutEntryFile = name(manifest[layoutKey]?.file ?? '');
  const staticImports = new Map(
    Object.values(manifest).map((chunk) => [
      name(chunk.file),
      (chunk.imports ?? []).map((key) => name(manifest[key].file)),
    ]),
  );
  return {
    entryFile,
    layoutEntryFile,
    staticImports,
    files: (await readdir(assets)).sort(),
    text: (file: string) => readFile(join(assets, file), 'utf8'),
    /** The files a file imports statically, directly or not. */
    staticClosure(file: string): Set<string> {
      const closure = new Set<string>();
      const queue = [...(staticImports.get(file) ?? [])];
      for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
        if (!closure.has(next)) {
          closure.add(next);
          queue.push(...(staticImports.get(next) ?? []));
        }
      }
      return closure;
    },
    /** A page's own chunk and what it imports outside the groups. */
    pageChunks(page: string): Set<string> {
      const key = Object.keys(manifest).find((candidate) =>
        new RegExp(`^pages/${page}\\.\\w+$`).test(candidate),
      );
      const chunks = new Set<string>();
      const queue = key ? [key] : [];
      for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
        const file = name(manifest[next].file);
        if (!chunks.has(file) && !GROUP_FILE.test(file)) {
          chunks.add(file);
          queue.push(...(manifest[next].imports ?? []));
        }
      }
      return chunks;
    },
    async page(page: string): Promise<{ scripts: Array<string>; styles: Array<string> }> {
      const html = await readFile(join(client, `${page}.html`), 'utf8');
      const hrefs = (pattern: RegExp) => [...html.matchAll(pattern)].map((match) => name(match[1]));
      return {
        scripts: [
          ...hrefs(/<link rel="modulepreload"[^>]*href="([^"]+)"/g),
          ...hrefs(/<script type="module"[^>]*src="([^"]+)"/g),
        ],
        styles: hrefs(/<link rel="stylesheet"[^>]*href="([^"]+)"/g),
      };
    },
  };
}

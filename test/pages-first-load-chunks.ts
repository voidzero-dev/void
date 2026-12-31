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
        await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    },
    240_000,
  );

  it('keeps the root layout grouped when some pages leave it out', async () => {
    const root = await createFixture(app);
    try {
      const load = async (out: BuiltApp, page: string) => {
        const { scripts, styles } = await out.page(page);
        return {
          scripts,
          code: (await Promise.all(scripts.map(out.text))).join('\n'),
          styles: styleMarkers((await Promise.all(styles.map(out.text))).join('\n')),
        };
      };
      await writeFiles(root, sharedModulesApp(app, false));
      const everyPageInside = await load(await build(root), 'index');
      const layoutStyles = [
        'reset',
        'nav',
        'button',
        'menu',
        'field',
        'badge',
        'app',
        'last',
        'theme',
        'brand',
      ];
      expect(everyPageInside.styles).toEqual(layoutStyles);

      await writeFiles(root, sharedModulesApp(app, true));
      const out = await build(root);
      const home = await load(out, 'index');
      // The files hold everything the layout loads. Default splitting makes one per combination
      // of pages instead, more than 20 here.
      const own = new Set([out.entryFile, out.layoutEntryFile, ...out.pageChunks('index')]);
      expect(home.scripts.filter((file) => !own.has(file) && !GROUP_FILE.test(file))).toEqual([]);
      // Each stylesheet file comes with a small script of its own.
      const withoutStyles = (files: Array<string>) =>
        files.filter((file) => !file.startsWith('styles-')).length;
      expect(withoutStyles(home.scripts)).toBeLessThan(withoutStyles(everyPageInside.scripts) + 8);
      expect(home.styles).toEqual(layoutStyles);

      // Pages outside load what they import, and nothing else of the layout's. Shared stylesheets
      // apply in the page's own import order, then those that only the page or its layout imports.
      const login = await load(out, 'login');
      expect(login.styles).toEqual(['app', 'bare', 'button', 'field', 'login']);
      expect(login.code).toContain('button-marker');
      expect(login.code).not.toMatch(/(nav|menu|m7)-marker/);
      // Not `kit-two`, which the package's index also exports, nor the lazy `menu-lazy`.
      const signup = await load(out, 'signup');
      expect(signup.styles).toEqual(['brand', 'button', 'badge', 'field', 'theme', 'kit-one']);
      const landing = await load(out, 'landing');
      expect(landing.styles).toEqual(['badge']);
      expect(landing.code).toContain('badge-marker');
      expect(landing.code).not.toMatch(/(nav|menu|button|m7)-marker/);

      // The island page is outside the layout too, and loads only its own styles.
      const island = await out.page('counter');
      const islandCss = (await Promise.all(island.styles.map(out.text))).join('\n');
      expect(islandCss).toContain('--counter');
      expect(styleMarkers(islandCss)).toEqual([]);
      expect(island.scripts.filter((file) => /-(layout|shared)-/.test(file))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 240_000);

  // The root layout imports the overlay and the dialog, which the page outside it only opens later.
  it('keeps what a page outside the root layout loads later off its first load', async () => {
    const root = await createFixture(app);
    try {
      const styled = (name: string) => ({
        [`src/${name}.css`]: `.${name} { --marker-${name}: 1; }\n`,
        [`src/${name}.ts`]: `import './${name}.css';
export const ${name} = () => '${name}-marker' + globalThis.name;
`,
      });
      const plain = (name: string) => ({
        [`src/${name}.ts`]: `export const ${name} = () => '${name}-marker' + globalThis.name;\n`,
      });
      await writeFiles(root, {
        'src/common.css': '.common { --marker-common: 1; }\n',
        ...styled('overlay'),
        ...styled('dialog'),
        ...styled('chip'),
        ...plain('tokens'),
        ...plain('editor'),
        [`pages/layout.${app.extension}`]: app.component(`import '../src/common.css';
import { overlay } from '../src/overlay';
import { dialog } from '../src/dialog';
import { chip } from '../src/chip';
import { tokens } from '../src/tokens';
import { editor } from '../src/editor';
const text = overlay() + dialog() + chip() + tokens() + editor();`),
        [`pages/account.${app.extension}`]: app.component(
          `import '../src/common.css';
import { chip } from '../src/chip';
import { tokens } from '../src/tokens';
const text = chip() + tokens();
globalThis.openLater = [
  () => import('../src/overlay'),
  () => import('../src/dialog'),
  () => import('../src/editor'),
];`,
          'false',
        ),
      });
      const out = await build(root);
      const account = await out.page('account');
      const code = (await Promise.all(account.scripts.map(out.text))).join('\n');
      const styles = async (files: Array<string>) =>
        styleMarkers((await Promise.all(files.map(out.text))).join('\n'));
      expect(await styles(account.styles)).toEqual(['common', 'chip']);
      expect(code).toMatch(/chip-marker/);
      expect(code).not.toMatch(/(overlay|dialog|editor)-marker/);
      // Opening one doesn't bring the other's styles.
      expect(await styles(out.stylesOf('src/overlay.ts'))).toEqual(['overlay']);
      expect(await styles(out.stylesOf('src/dialog.ts'))).toEqual(['dialog']);
      // The layout still applies all of them in its own order.
      const home = await out.page('index');
      expect(await styles(home.styles)).toEqual(['common', 'overlay', 'dialog', 'chip']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 240_000);

  // Each page applies its stylesheets in the order it imports them, whoever else loads them.
  it('keeps the import order of stylesheets pages share when some leave the root layout out', async () => {
    const root = await createFixture(app);
    try {
      // `PartA` is a script that imports `part-a.css`; the other names are stylesheets.
      const load = (names: Array<string>, src: string) =>
        names
          .map((name) =>
            name.startsWith('Part')
              ? `import { ${name} } from '${src}/${name}';\nglobalThis.${name} = ${name};`
              : `import '${src}/${name}.css';`,
          )
          .join('\n');
      const page = (names: Array<string>, layout?: string) =>
        app.component(`${load(names, '../src')}\nconst text = 'page';`, layout);
      const part = (name: string, names: Array<string>) =>
        `${load(names, '.')}\nexport const ${name} = '${name}';\n`;
      const layout = ['first', 'third', 'PartB', 'PartA'];
      const outside: Record<string, Array<string>> = {
        // The layout doesn't load `second`, which goes between two it imports next to each other.
        account: ['first', 'second', 'third'],
        signup: ['second'],
        // Only these two share `left` and `right`, and one has another stylesheet between them.
        billing: ['left', 'first', 'right'],
        plans: ['right', 'left'],
        // `PartC` imports `PartA`, which shares a script file with `PartB`.
        team: ['PartA', 'PartB'],
        invite: ['PartC', 'PartB'],
        // The pages inside below load only one of these, or both the other way around.
        help: ['quote', 'note'],
      };
      const inside: Record<string, Array<string>> = {
        members: ['PartC'],
        support: ['quote'],
        contact: ['note', 'quote'],
      };
      const sheets = ['first', 'second', 'third', 'left', 'right', 'quote', 'note'];
      const pages = [
        ...Object.entries(outside).map(([name, names]) => [name, page(names, 'false')]),
        ...Object.entries({ ...inside, layout }).map(([name, names]) => [name, page(names)]),
      ];
      await writeFiles(root, {
        ...Object.fromEntries(
          [...sheets, 'part-a', 'part-b', 'part-c'].map((name) => [
            `src/${name}.css`,
            `.card { --marker-${name}: 1; }\n`,
          ]),
        ),
        'src/PartA.ts': part('PartA', ['part-a']),
        'src/PartB.ts': part('PartB', ['part-b']),
        'src/PartC.ts': part('PartC', ['part-c', 'PartA']),
        ...Object.fromEntries(
          pages.map(([name, source]) => [`pages/${name}.${app.extension}`, source]),
        ),
      });
      const out = await build(root);
      const applied: Record<string, Array<string>> = {};
      for (const name of [...Object.keys(outside), ...Object.keys(inside)]) {
        const { styles } = await out.page(name);
        applied[name] = styleMarkers((await Promise.all(styles.map(out.text))).join('\n'));
      }
      const layoutStyles = ['first', 'third', 'part-b', 'part-a'];
      expect(applied).toEqual({
        account: ['first', 'second', 'third'],
        signup: ['second'],
        billing: ['left', 'first', 'right'],
        plans: ['right', 'left'],
        team: ['part-a', 'part-b'],
        invite: ['part-c', 'part-a', 'part-b'],
        help: ['quote', 'note'],
        members: [...layoutStyles, 'part-c'],
        support: [...layoutStyles, 'quote'],
        contact: [...layoutStyles, 'note', 'quote'],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 240_000);

  // The island page has a stylesheet of its own between two it shares with other pages.
  it('keeps the import order on an island page when a page leaves the root layout out', async () => {
    const root = await createFixture(app);
    try {
      const page = (names: Array<string>, layout?: string) =>
        app.component(
          `${names.map((name) => `import '../src/${name}.css';`).join('\n')}\nconst text = 'page';`,
          layout,
        );
      await writeFiles(root, {
        ...Object.fromEntries(
          ['first', 'only', 'second'].map((name) => [
            `src/${name}.css`,
            `.card { --marker-${name}: 1; }\n`,
          ]),
        ),
        'pages/counter.css': '.card { --marker-counter: 1; }\n',
        // The island component imports this.
        'src/counter-state.ts':
          "import './first.css';\nimport './only.css';\nimport './second.css';\n",
        [`pages/layout.${app.extension}`]: page(['second', 'first']),
        [`pages/account.${app.extension}`]: page(['first'], 'false'),
      });
      const out = await build(root);
      const order = async (name: string) => {
        const { styles } = await out.page(name);
        return styleMarkers((await Promise.all(styles.map(out.text))).join('\n'));
      };
      expect(await order('counter')).toEqual(['counter', 'first', 'only', 'second']);
      expect(await order('account')).toEqual(['first']);
      expect(await order('index')).toEqual(['second', 'first']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 240_000);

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

  it('keeps the groups when the app only sets codeSplitting.inlineChunks', async () => {
    const root = await createFixture(
      app,
      `environments: { client: { build: { rolldownOptions: { output: {
        codeSplitting: { inlineChunks: { maxSize: 16 * 1024 } },
      } } } } }`,
    );
    try {
      const out = await build(root);
      const scripts = (name: RegExp) =>
        out.files.filter((file) => name.test(file) && file.endsWith('.js'));
      expect(scripts(/^vendor-/)).toHaveLength(1);
      expect(scripts(/^shell-/)).toHaveLength(1);
      expect(scripts(/^common-/)).toHaveLength(1);
      // The module that index and about share has no file of its own. Each page holds a copy.
      expect(scripts(/^shared-(?!lazy-)/)).toEqual([]);
      for (const page of ['index', 'about']) {
        const code = await Promise.all([...out.pageChunks(page)].map(out.text));
        expect(code.join('\n')).toContain('shared ');
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 240_000);

  it('leaves stylesheet order to a custom output after an inlineChunks output', async () => {
    const root = await createFixture(
      app,
      `environments: { client: { build: { rolldownOptions: { output: [
        { dir: 'dist/inline', codeSplitting: { inlineChunks: { maxSize: 1024 } } },
        { codeSplitting: { groups: [
          { name: 'first', test: /first[.](css|ts)$/ },
          { name: 'second', test: /second[.](css|ts)$/ },
        ] } },
      ] } } } }`,
    );
    try {
      await writeFiles(root, {
        'src/first.ts': "export const first = 'first';",
        'src/second.ts': "export const second = 'second';",
        [`pages/login.${app.extension}`]: app.component(
          `import { first } from '../src/first';
import { second } from '../src/second';
import '../src/second.css';
import '../src/first.css';
const text = first + second;`,
          'false',
        ),
      });
      const out = await build(root);
      const login = await out.page('login');
      // The custom groups load in script order, opposite to the direct CSS imports.
      expect(login.styles.map((file) => file.split('-')[0])).toEqual(['first', 'second']);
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

/** The markers of the stylesheets, in the order they apply. */
const styleMarkers = (css: string) =>
  [...css.matchAll(/--marker-([\w-]+)/g)].map(([, name]) => name);

/**
 * An app whose pages share modules in many combinations, all of them imported by the root layout,
 * so Rolldown's default splitting makes a chunk for nearly every module. `login`, `signup` and
 * `landing` render inside the root layout, or outside it when `optOut` is set.
 */
function sharedModulesApp(app: PagesFirstLoadApp, optOut: boolean): Record<string, string> {
  const page = (name: string) => `pages/${name}.${app.extension}`;
  const css = (name: string) => `.${name} { --marker-${name}: 1; }\n`;
  const modules = Array.from({ length: 24 }, (_, index) => `m${index}`);
  const uses = (names: Array<string>) =>
    `${names.map((name) => `import { ${name} } from '../src/${name}';`).join('\n')}
const text = [${names.map((name) => `${name}()`).join(', ')}].join(' ');`;
  const files: Record<string, string> = {
    'src/reset.css': css('reset'),
    'src/nav.css': css('nav'),
    'src/button.css': css('button'),
    'src/menu.css': css('menu'),
    'src/field.css': css('field'),
    'src/badge.css': css('badge'),
    'src/app.css': css('app'),
    'src/last.css': css('last'),
    'src/kit/one.css': css('kit-one'),
    'src/kit/two.css': css('kit-two'),
    'src/kit/package.json': JSON.stringify({ sideEffects: ['*.css'] }),
    'src/kit/one.js':
      "import './one.css';\nexport const one = () => 'kit-one' + globalThis.name;\n",
    'src/kit/two.js':
      "import './two.css';\nexport const two = () => 'kit-two' + globalThis.name;\n",
    'src/kit/index.js': "export { one } from './one.js';\nexport { two } from './two.js';\n",
    'src/theme.css': css('theme'),
    'src/brand.css': css('brand'),
    'src/icon.ts': "export const icon = () => 'icon-marker' + globalThis.name;\n",
    'src/nav.ts': `import './nav.css';
import { icon } from './icon';
export const nav = () => 'nav-marker' + icon();
`,
    'src/button.ts': `import './button.css';
import { icon } from './icon';
export const button = () => 'button-marker' + icon();
`,
    'src/menu-lazy.ts': "import './menu-lazy.css';\nexport const menuLazy = 'menu-lazy';\n",
    'src/menu-lazy.css': css('menu-lazy'),
    'src/menu.ts':
      "import './menu.css';\nexport const menu = () => 'menu-marker' + globalThis.name;\n",
    'src/field.ts':
      "import './field.css';\nexport const field = () => 'field-marker' + globalThis.name;\n",
    'src/badge.ts':
      "import './badge.css';\nexport const badge = () => 'badge-marker' + globalThis.name;\n",
    // The stylesheets only the layout loads and those it shares take turns. `login` loads both
    // `button` and `field`, which can share a file, and `menu.css` applies between theirs.
    [page('layout')]: app.component(`import '../src/reset.css';
import { nav } from '../src/nav';
import { button } from '../src/button';
import { menu } from '../src/menu';
import { field } from '../src/field';
import { badge } from '../src/badge';
import '../src/app.css';
import '../src/last.css';
import '../src/theme.css';
import '../src/brand.css';
${uses(modules)}
console.log(nav(), button(), menu(), field(), badge());`),
    'pages/_layouts/bare.css': css('bare'),
    [page('_layouts/bare')]: app.component(`import './bare.css';
import '../../src/app.css';
const text = 'bare';`),
    'pages/login.css': css('login'),
    [page('login')]: app.component(
      `import './login.css';\n${uses(['button', 'field', 'm3'])}`,
      optOut ? "'!bare'" : undefined,
    ),
    // Shares with both other pages outside, and imports two stylesheets in the opposite order.
    [page('signup')]: app.component(
      `import '../src/brand.css';
import { button } from '../src/button';
import { badge } from '../src/badge';
import { field } from '../src/field';
import '../src/theme.css';
import { one } from '../src/kit/index.js';
const text = button() + badge() + field() + one();
globalThis.openMenu = () => import('../src/menu-lazy');`,
      optOut ? 'false' : undefined,
    ),
    [page('landing')]: app.component(uses(['badge', 'm5']), optOut ? 'false' : undefined),
  };
  for (const [index, name] of modules.entries()) {
    files[`src/${name}.ts`] = `export const ${name} = () => '${name}-marker' + globalThis.name;\n`;
    files[page(index === 0 ? 'index' : `page${index}`)] = app.component(
      uses(modules.filter((_, other) => (((other + 1) * (index + 1)) % 29) % 3 === 0)),
    );
  }
  return files;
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

type BuiltApp = Awaited<ReturnType<typeof build>>;

type ViteManifestChunk = {
  file: string;
  isEntry?: boolean;
  css?: Array<string>;
  imports?: Array<string>;
  dynamicImports?: Array<string>;
};

async function build(root: string) {
  await rm(join(root, 'dist'), { recursive: true, force: true });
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
    /** The stylesheets a module brings when the browser imports it, with those of its imports. */
    stylesOf(key: string): Array<string> {
      const seen = new Set([key]);
      for (const next of seen) {
        for (const imported of manifest[next].imports ?? []) {
          seen.add(imported);
        }
      }
      return [...seen].flatMap((next) => (manifest[next].css ?? []).map(name));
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

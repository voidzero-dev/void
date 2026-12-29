import { mkdir, rm, writeFile as fsWriteFile } from 'node:fs/promises';
import { join } from 'node:path';
import { glob as tinyglobbyGlob } from 'tinyglobby';
import { describe, expect, it, beforeEach, afterEach, vi } from 'vite-plus/test';
import type { MockInstance } from 'vite-plus/test';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import { generateRouteTypes } from '../../src/codegen/route-types.ts';
import { clientEntryRootLayout, resolveLayoutIds } from '../../src/pages/layout-resolution.ts';
import { generateComponentManifest } from '../../src/pages/manifest.ts';
import {
  componentExports,
  listPagePatternsSync,
  scanPages,
  resolveLayoutChain,
  resolveNamedLayout,
  resolveEffectiveLayoutChain,
  MAX_REVALIDATE,
  pageFileEnvironment,
} from '../../src/pages/scan.ts';
import { deriveFromSource } from '../../src/shared/source-analysis-cache.ts';

vi.mock('tinyglobby', { spy: true });
vi.mock('../../src/shared/source-analysis-cache.ts', { spy: true });

const TMP = await packageFixturePath(import.meta.dirname, '__tmp_pages_scan__');

async function writeFile(relativePath: string, content: string): Promise<void> {
  const full = join(TMP, 'pages', relativePath);
  await mkdir(join(full, '..'), { recursive: true });
  await fsWriteFile(full, content);
}

describe('scanPages', () => {
  it('uses trailing slashes for page patterns when configured, including dynamic pages', async () => {
    await writeFile('index.vue', '<template>Home</template>');
    await writeFile('posts/index.vue', '<template>Posts</template>');
    await writeFile('posts/[slug].vue', '<template>Post</template>');
    await fsWriteFile(join(TMP, 'void.json'), JSON.stringify({ routing: { trailingSlash: true } }));
    expect((await scanPages(TMP)).pages.map((page) => page.pattern)).toEqual([
      '/',
      '/posts/',
      '/posts/:slug/',
    ]);
  });

  it('reads quoted server export names and ignores renamed local handlers', async () => {
    await writeFile('[slug].vue', '<template><div>Post</div></template>');
    await writeFile(
      '[slug].server.ts',
      `
      const loader = () => ({}), mutate = () => ({}), paths = () => [];
      export { loader as "helper", mutate as "action", paths as "getPrerenderPaths" };
      export { type loader as "loader" };
    `,
    );
    const page = (await scanPages(TMP, { output: 'static' })).pages[0];
    expect(page.methods).toEqual(['action']);
    expect(page.hasGetPrerenderPaths).toBe(true);
    expect(page.shouldPrerender).toBe(true);
  });

  it.each([
    ['export const { loader, action, actions } = handlers;', ['loader', 'action', 'actions']],
    [
      'export const { get: loader, action: helper, nested: [actions] } = handlers;',
      ['loader', 'actions'],
    ],
    ['export const [loader = fallback, , ...actions] = handlers;', ['loader', 'actions']],
    ['export const { [action]: helper, other = loader } = handlers;', []],
    ['const { loader, action } = handlers; export const helper = loader;', []],
  ])('detects exported page bindings in %s', async (source, methods) => {
    await writeFile('index.vue', '<template><div>Home</div></template>');
    await writeFile('index.server.ts', source);
    expect((await scanPages(TMP)).pages[0].methods).toEqual(methods);
  });

  it('prerenders a static dynamic page with a destructured path provider', async () => {
    await writeFile('[slug].vue', '<template><div>Post</div></template>');
    await writeFile('[slug].server.ts', 'export const { getPrerenderPaths } = handlers;');
    const page = (await scanPages(TMP, { output: 'static' })).pages[0];
    expect(page.hasGetPrerenderPaths).toBe(true);
    expect(page.shouldPrerender).toBe(true);
  });

  it('does not automatically prerender an island with a destructured loader', async () => {
    await writeFile('index.island.tsx', 'export default () => null;');
    await writeFile('index.server.ts', 'export const { loader } = handlers;');
    expect((await scanPages(TMP)).pages[0].shouldPrerender).toBe(false);
  });

  beforeEach(async () => {
    await rm(TMP, { recursive: true, force: true });
    await mkdir(join(TMP, 'pages'), { recursive: true });
  });

  afterEach(async () => {
    await rm(TMP, { recursive: true, force: true });
  });

  it('returns empty result when no pages/ directory exists', async () => {
    await rm(join(TMP, 'pages'), { recursive: true, force: true });
    const result = await scanPages(TMP);
    expect(result).toEqual({ pages: [], layouts: [], namedLayouts: [] });
  });

  it.each(['dev', 'prod'] as const)(
    'reports misplaced Pages middleware in an empty %s Pages tree',
    async (environment) => {
      await writeFile('admin/_middleware.prod.d.ts', 'export {};');
      await writeFile('admin/_middleware.css', '');
      await writeFile('admin/_middleware.test.ts', 'export {};');
      await writeFile('admin/_middleware.ts', 'export {};');
      await writeFile('members/_middleware.tsx', 'export {};');
      await writeFile('docs/_middleware.jsx', 'export {};');
      await writeFile('other/_Middleware.js', 'export {};');
      await writeFile('_helpers/_middleware.ts', 'export {};');
      await writeFile('.drafts/_middleware.yml', '');
      await writeFile('admin/_middleware/notes.txt', '');
      await writeFile('admin/_middleware.txt/notes.txt', '');

      const result = await scanPages(TMP, { environment });
      expect(result.pages).toEqual([]);
      expect(result.misplacedMiddleware).toEqual([
        'admin/_middleware.ts',
        'docs/_middleware.jsx',
        'members/_middleware.tsx',
      ]);
      expect(
        (await scanPages(TMP, { environment, checkRoutes: false })).misplacedMiddleware,
      ).toBeUndefined();
    },
  );

  it('scans .vue files and produces correct patterns', async () => {
    await writeFile('index.vue', '<template><div>Home</div></template>');
    await writeFile('about.vue', '<template><div>About</div></template>');
    await writeFile('users/index.vue', '<template><div>Users</div></template>');
    await writeFile('users/[id].vue', '<template><div>User</div></template>');

    const result = await scanPages(TMP);

    expect(result.pages).toHaveLength(4);

    const home = result.pages.find((p) => p.componentId === 'index');
    expect(home).toBeDefined();
    expect(home!.pattern).toBe('/');

    const about = result.pages.find((p) => p.componentId === 'about');
    expect(about).toBeDefined();
    expect(about!.pattern).toBe('/about');

    const users = result.pages.find((p) => p.componentId === 'users');
    expect(users).toBeDefined();
    expect(users!.pattern).toBe('/users');

    const userId = result.pages.find((p) => p.componentId === 'users/[id]');
    expect(userId).toBeDefined();
    expect(userId!.pattern).toBe('/users/:id');
    expect(userId!.params).toEqual(['id']);
  });

  it('detects companion .server.ts files and extracts methods', async () => {
    await writeFile('users/index.vue', '<template><div>Users</div></template>');
    await writeFile(
      'users/index.server.ts',
      'export const loader = () => [];\nexport const action = () => ({});',
    );

    const result = await scanPages(TMP);
    const page = result.pages.find((p) => p.componentId === 'users');
    expect(page).toBeDefined();
    expect(page!.serverPath).toBe('users/index.server.ts');
    expect(page!.methods).toEqual(['loader', 'action']);
  });

  it.each(['vue', 'svelte', 'md'])(
    'keeps non-script pages named .server.%s discoverable',
    async (ext) => {
      await writeFile(`web.server.${ext}`, '');
      await writeFile('web.server.server.jsx', 'export const loader = () => <p>Loaded</p>;');

      const scan = await scanPages(TMP);
      expect(scan.pages).toHaveLength(1);
      expect(scan.pages[0]).toMatchObject({
        pattern: '/web.server',
        componentPath: `web.server.${ext}`,
        serverPath: 'web.server.server.jsx',
        methods: ['loader'],
      });
      const manifest = generateComponentManifest(scan, '/project/pages');
      expect(manifest).toContain(`/project/pages/web.server.${ext}`);
      expect(manifest).not.toContain('web.server.server.jsx');
    },
  );

  it.each(
    ['tsx', 'jsx'].flatMap((serverExt) =>
      ['foo.tsx', 'foo.island.tsx', 'foo.jsx', 'foo.vue', 'foo.svelte', 'foo.md'].map(
        (component) => ({ component, serverExt }),
      ),
    ),
  )(
    'keeps the .server.$serverExt companion of $component out of page discovery and component manifests',
    async ({ component, serverExt }) => {
      await writeFile(component, '');
      await writeFile(
        `foo.server.${serverExt}`,
        `export const loader = () => ({ html: <p>Loaded</p> });
export const actions = { save: () => <p>Saved</p> };
export const revalidate = 60;
export const prerender = false;
export const ssr = true;`,
      );
      await writeFile(`orphan.server.${serverExt}`, 'export const loader = () => <p>Orphan</p>;');
      await writeFile('layout.tsx', 'export default () => null;');
      await writeFile(`layout.server.${serverExt}`, 'export const helper = () => <p>Server</p>;');
      await writeFile('_layouts/marketing.tsx', 'export default () => null;');
      await writeFile(
        `_layouts/marketing.server.${serverExt}`,
        'export const helper = () => <p>Server</p>;',
      );

      const scan = await scanPages(TMP);
      expect(scan.pages).toHaveLength(1);
      expect(scan.pages[0]).toMatchObject({
        pattern: '/foo',
        componentPath: component,
        serverPath: `foo.server.${serverExt}`,
        methods: ['loader', 'actions'],
        revalidate: 60,
        prerenderMode: 'disabled',
        ssrMode: 'server',
      });
      expect(scan.layouts.map((layout) => layout.filePath)).toEqual(['layout.tsx']);
      expect(scan.namedLayouts.map((layout) => layout.filePath)).toEqual([
        '_layouts/marketing.tsx',
      ]);
      const manifest = generateComponentManifest(scan, '/project/pages');
      expect(manifest).toContain(`/project/pages/${component}`);
      expect(manifest).not.toContain('.server.');
      const { dts } = generateRouteTypes(
        { routes: [], middleware: [], jobs: [], queues: [], pages: scan },
        join(TMP, 'routes'),
        join(TMP, '.void'),
        join(TMP, 'pages'),
      );
      expect(dts).toContain('"/foo": {');
      expect(dts).toContain(`typeof import("../pages/foo.server.${serverExt}")`);
      expect(dts).not.toContain('"/foo.server"');
    },
  );

  it('detects actions (plural) export from .server.ts', async () => {
    await writeFile('settings.vue', '<template><div>Settings</div></template>');
    await writeFile(
      'settings.server.ts',
      'export const actions = {\n  updateName: async () => ({}),\n  updateEmail: async () => ({}),\n};',
    );

    const result = await scanPages(TMP);
    const page = result.pages.find((p) => p.componentId === 'settings');
    expect(page).toBeDefined();
    expect(page!.serverPath).toBe('settings.server.ts');
    expect(page!.methods).toEqual(['actions']);
  });

  it('detects both loader and actions exports from .server.ts', async () => {
    await writeFile('profile.vue', '<template><div>Profile</div></template>');
    await writeFile(
      'profile.server.ts',
      'export const loader = () => ({});\nexport const actions = {\n  update: async () => ({}),\n};',
    );

    const result = await scanPages(TMP);
    const page = result.pages.find((p) => p.componentId === 'profile');
    expect(page).toBeDefined();
    expect(page!.methods).toEqual(['loader', 'actions']);
  });

  it('ignores commented and stringified action exports', async () => {
    await writeFile('settings.vue', '<template><div>Settings</div></template>');
    await writeFile(
      'settings.server.ts',
      `export const action = () => ({});
// export const actions = {};
/* export async function loader() {} */
const example = 'export const actions = {}';`,
    );

    const result = await scanPages(TMP);
    expect(result.pages[0]?.methods).toEqual(['action']);
    expect(() =>
      generateRouteTypes(
        { routes: [], middleware: [], jobs: [], queues: [], pages: result },
        join(TMP, 'routes'),
        join(TMP, '.void'),
        join(TMP, 'pages'),
      ),
    ).not.toThrow();
  });

  it('ignores commented and stringified page server metadata', async () => {
    await writeFile('comments/[slug].vue', '<template><div>Comment</div></template>');
    await writeFile(
      'comments/[slug].server.ts',
      `export const action = () => ({});
const example = 'export const prerender = true; export const ssr = false;';
// export const revalidate = 60;
/* export const prerender = true;
   export const ssr = false;
   export function getPrerenderPaths() {} */`,
    );

    const result = await scanPages(TMP, { output: 'static' });
    const page = result.pages[0];
    expect(page.methods).toEqual(['action']);
    expect(page.revalidate).toBeUndefined();
    expect(page.prerender).toBeUndefined();
    expect(page.ssr).toBeUndefined();
    expect(page.hasGetPrerenderPaths).toBeUndefined();
    expect(page.shouldPrerender).toBe(false);
  });

  it('reads page settings through TypeScript expression wrappers', async () => {
    await writeFile('typed.vue', '<template><div>Typed</div></template>');
    await writeFile(
      'typed.server.ts',
      `export const revalidate = (60 as number)!;
export const prerender = false satisfies boolean;
export const ssr = true as const;`,
    );

    const page = (await scanPages(TMP)).pages[0];
    expect(page.revalidate).toBe(60);
    expect(page.prerenderMode).toBe('disabled');
    expect(page.ssrMode).toBe('server');
  });

  it('ignores a computed revalidate expression with a warning instead of reading its leading literal', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await writeFile('computed.vue', '<template><div>Computed</div></template>');
      await writeFile('computed.server.ts', 'export const revalidate = 60 + 1;');

      expect((await scanPages(TMP)).pages[0].revalidate).toBeUndefined();
      expect(log).toHaveBeenCalledOnce();
      expect(log.mock.calls[0][0]).toContain(
        "pages: revalidate in 'computed.server.ts' is ignored. It must be a nonnegative integer literal, such as `export const revalidate = 3600`.",
      );
    } finally {
      log.mockRestore();
    }
  });

  it('keeps detecting page methods declared with let or var', async () => {
    await writeFile('methods.vue', '<template><div>Methods</div></template>');
    await writeFile(
      'methods.server.ts',
      'export let loader = () => []; export var action = () => ({});',
    );

    expect((await scanPages(TMP)).pages[0].methods).toEqual(['loader', 'action']);
  });

  it('detects page methods from named value re-exports without counting type exports', async () => {
    await writeFile('settings.vue', '<template><div>Settings</div></template>');
    await writeFile(
      'settings.server.ts',
      `const handler = () => ({});
type actions = {};
export { handler as action, type actions };`,
    );

    const result = await scanPages(TMP);
    expect(result.pages[0]?.methods).toEqual(['action']);
  });

  it('identifies layout.vue files separately', async () => {
    await writeFile('layout.vue', '<template><slot /></template>');
    await writeFile('users/layout.vue', '<template><slot /></template>');
    await writeFile('index.vue', '<template><div>Home</div></template>');

    const result = await scanPages(TMP);
    expect(result.layouts).toHaveLength(2);

    const root = result.layouts.find((l) => l.directory === '');
    expect(root).toBeDefined();
    expect(root!.filePath).toBe('layout.vue');

    const users = result.layouts.find((l) => l.directory === 'users');
    expect(users).toBeDefined();
    expect(users!.filePath).toBe('users/layout.vue');

    // Layouts should not appear as pages
    expect(result.pages.every((p) => !p.componentPath.includes('layout'))).toBe(true);
  });

  it('skips _-prefixed files but allows _layouts/', async () => {
    await writeFile('index.vue', '<template><div>Home</div></template>');
    await writeFile('_components/shared.vue', '<template><div>Shared</div></template>');
    await writeFile('_hidden.vue', '<template><div>Hidden</div></template>');
    await writeFile('_layouts/home.vue', '<template><slot /></template>');

    const result = await scanPages(TMP);
    expect(result.pages).toHaveLength(1);
    expect(result.pages[0].componentId).toBe('index');
    expect(result.namedLayouts).toHaveLength(1);
    expect(result.namedLayouts[0].name).toBe('home');
  });

  it('sorts static before dynamic, catch-all last', async () => {
    await writeFile('about.vue', '<template><div /></template>');
    await writeFile('[...slug].vue', '<template><div /></template>');
    await writeFile('[id].vue', '<template><div /></template>');
    await writeFile('index.vue', '<template><div /></template>');

    const result = await scanPages(TMP);
    const patterns = result.pages.map((p) => p.pattern);
    // Static routes first (/about, /), then dynamic (/:id), then catch-all
    expect(patterns.indexOf('/about')).toBeLessThan(patterns.indexOf('/:id'));
    expect(patterns.indexOf('/:id')).toBeLessThan(patterns.indexOf('/:slug{.+}'));
  });

  it('matches overlapping dynamic pages by their first differing segment', async () => {
    for (const file of [
      '[lang]/about.tsx',
      '[lang]/[slug].tsx',
      'users/[id].tsx',
      'users/[id]/edit.tsx',
      'users/new/[tab].tsx',
      'docs/[...path].tsx',
      '[lang]/[...path].tsx',
    ]) {
      await writeFile(file, 'export default function Page() { return null; }');
    }

    const scan = await scanPages(TMP);
    // The server registers pages in this order, and the client matcher keeps it.
    // oxlint-disable-next-line typescript/no-unsafe-call -- Execute the generated fixture with its test bindings.
    const { matchRoute } = new Function(
      `${generateComponentManifest(scan, '/project/pages')}\nreturn { matchRoute };`,
    )() as { matchRoute: (path: string) => string | null };
    expect(
      Object.fromEntries(
        ['/users/about', '/users/new/edit', '/fr/about', '/docs/a/b', '/fr/team/jobs'].map(
          (url) => [url, matchRoute(url)],
        ),
      ),
    ).toEqual({
      '/users/about': 'users/[id]',
      '/users/new/edit': 'users/new/[tab]',
      '/fr/about': '[lang]/about',
      '/docs/a/b': 'docs/[...path]',
      '/fr/team/jobs': '[lang]/[...path]',
    });
  });

  it('handles .tsx components', async () => {
    await writeFile('dashboard.tsx', 'export default function Dashboard() { return <div />; }');
    const result = await scanPages(TMP);
    expect(result.pages).toHaveLength(1);
    expect(result.pages[0].componentId).toBe('dashboard');
    expect(result.pages[0].pattern).toBe('/dashboard');
  });

  it('extracts revalidate from .server.ts', async () => {
    await writeFile('products/index.vue', '<template><div>Products</div></template>');
    await writeFile(
      'products/index.server.ts',
      'export const revalidate = 120;\nexport const loader = () => [];',
    );

    const result = await scanPages(TMP);
    const page = result.pages.find((p) => p.componentId === 'products');
    expect(page).toBeDefined();
    expect(page!.revalidate).toBe(120);
  });

  it('extracts revalidate zero from .server.ts', async () => {
    await writeFile('private.vue', '<template><div>Private</div></template>');
    await writeFile(
      'private.server.ts',
      'export const revalidate = 0;\nexport const loader = () => [];',
    );

    const result = await scanPages(TMP);
    const page = result.pages.find((p) => p.componentId === 'private');
    expect(page).toBeDefined();
    expect(page!.revalidate).toBe(0);
  });

  it('returns undefined revalidate when not exported', async () => {
    await writeFile('about.vue', '<template><div>About</div></template>');
    await writeFile('about.server.ts', 'export const loader = () => [];');

    const result = await scanPages(TMP);
    const page = result.pages.find((p) => p.componentId === 'about');
    expect(page).toBeDefined();
    expect(page!.revalidate).toBeUndefined();
  });

  it('detects ssr = false from .server.ts and resolves client render mode', async () => {
    await writeFile('analytics.vue', '<template><div>Analytics</div></template>');
    await writeFile(
      'analytics.server.ts',
      'export const ssr = false;\nexport const loader = () => [];',
    );

    const result = await scanPages(TMP);
    const page = result.pages.find((p) => p.componentId === 'analytics');
    expect(page).toBeDefined();
    expect(page!.ssr).toBe(false);
    expect(page!.ssrMode).toBe('client');
    expect(page!.renderMode).toBe('client');
  });

  it('detects ssr = true from .server.ts and resolves server render mode', async () => {
    await writeFile('analytics.vue', '<template><div>Analytics</div></template>');
    await writeFile(
      'analytics.server.ts',
      'export const ssr = true;\nexport const loader = () => [];',
    );

    const result = await scanPages(TMP);
    const page = result.pages.find((p) => p.componentId === 'analytics');
    expect(page).toBeDefined();
    expect(page!.ssr).toBe(true);
    expect(page!.ssrMode).toBe('server');
    expect(page!.renderMode).toBe('server');
  });

  it('throws when ssr = false is used on an island page', async () => {
    await writeFile('analytics.island.vue', '<template><div>Analytics</div></template>');
    await writeFile('analytics.server.ts', 'export const ssr = false;');

    await expect(scanPages(TMP)).rejects.toThrow(
      "pages: ssr = false is not valid for island page 'analytics.island.vue'.",
    );
  });

  it('detects getPrerenderPaths from .server.ts', async () => {
    await writeFile('blog/[slug].vue', '<template><div>Blog</div></template>');
    await writeFile(
      'blog/[slug].server.ts',
      "export const prerender = true;\nexport async function getPrerenderPaths() { return [{ slug: 'hello' }]; }\nexport const loader = () => [];",
    );

    const result = await scanPages(TMP);
    const page = result.pages.find((p) => p.componentId === 'blog/[slug]');
    expect(page).toBeDefined();
    expect(page!.prerender).toBe(true);
    expect(page!.prerenderMode).toBe('force');
    expect(page!.shouldPrerender).toBe(true);
    expect(page!.hasGetPrerenderPaths).toBe(true);
  });

  it('scans .island.tsx files with island flag', async () => {
    await writeFile('index.island.tsx', 'export default function Home() { return <div />; }');
    const result = await scanPages(TMP);
    expect(result.pages).toHaveLength(1);
    expect(result.pages[0].island).toBe(true);
    expect(result.pages[0].componentId).toBe('index');
    expect(result.pages[0].pattern).toBe('/');
  });

  it('scans .island.vue files with island flag', async () => {
    await writeFile('pricing.island.vue', '<template><div>Pricing</div></template>');
    const result = await scanPages(TMP);
    expect(result.pages).toHaveLength(1);
    expect(result.pages[0].island).toBe(true);
    expect(result.pages[0].componentId).toBe('pricing');
    expect(result.pages[0].pattern).toBe('/pricing');
  });

  it('detects layout.island.tsx as island layout', async () => {
    await writeFile(
      'blog/layout.island.tsx',
      'export default function Layout({ children }) { return <div>{children}</div>; }',
    );
    await writeFile('blog/index.island.tsx', 'export default function Blog() { return <div />; }');
    const result = await scanPages(TMP);
    expect(result.layouts).toHaveLength(1);
    expect(result.layouts[0].island).toBe(true);
    expect(result.layouts[0].directory).toBe('blog');
  });

  it('finds companion .server.ts for island pages', async () => {
    await writeFile('index.island.tsx', 'export default function Home() { return <div />; }');
    await writeFile('index.server.ts', 'export const loader = () => ({});');
    const result = await scanPages(TMP);
    expect(result.pages[0].island).toBe(true);
    expect(result.pages[0].serverPath).toBe('index.server.ts');
  });

  it('throws when regular page is under island layout', async () => {
    await writeFile(
      'blog/layout.island.tsx',
      'export default function L({ children }) { return children; }',
    );
    await writeFile('blog/post.tsx', 'export default function Post() { return <div />; }');

    await expect(scanPages(TMP)).rejects.toThrow('Regular page');
  });

  it('throws when regular index page is under island layout', async () => {
    await writeFile(
      'blog/layout.island.tsx',
      'export default function L({ children }) { return children; }',
    );
    await writeFile('blog/index.tsx', 'export default function Blog() { return <div />; }');

    await expect(scanPages(TMP)).rejects.toThrow('Regular page');
  });

  it('non-island pages have island as undefined', async () => {
    await writeFile('dashboard.tsx', 'export default function Dashboard() { return <div />; }');
    const result = await scanPages(TMP);
    expect(result.pages[0].island).toBeUndefined();
  });

  it('returns undefined prerender when not exported', async () => {
    await writeFile('about.vue', '<template><div>About</div></template>');
    await writeFile('about.server.ts', 'export const loader = () => [];');

    const result = await scanPages(TMP);
    const page = result.pages.find((p) => p.componentId === 'about');
    expect(page).toBeDefined();
    expect(page!.prerender).toBeUndefined();
    expect(page!.prerenderMode).toBe('auto');
    expect(page!.shouldPrerender).toBe(false);
    expect(page!.hasGetPrerenderPaths).toBeUndefined();
  });

  it('auto-prerenders static island page with no loader, no params', async () => {
    await writeFile('pricing.island.vue', '<template><div>Pricing</div></template>');
    const result = await scanPages(TMP);
    const page = result.pages.find((p) => p.componentId === 'pricing');
    expect(page!.prerender).toBeUndefined();
    expect(page!.prerenderMode).toBe('auto');
    expect(page!.shouldPrerender).toBe(true);
    expect(page!.revalidate).toBe(MAX_REVALIDATE);
  });

  it('auto-prerenders island page even with island imports', async () => {
    await writeFile(
      'pricing.island.vue',
      `<script setup>\nimport Counter from "./Counter.vue" with { island: "load" };\n</script>\n<template><Counter /></template>`,
    );
    const result = await scanPages(TMP);
    const page = result.pages.find((p) => p.componentId === 'pricing');
    expect(page!.prerender).toBeUndefined();
    expect(page!.shouldPrerender).toBe(true);
    expect(page!.revalidate).toBe(MAX_REVALIDATE);
  });

  it('does not auto-prerender island page with loader', async () => {
    await writeFile('products.island.vue', '<template><div>Products</div></template>');
    await writeFile('products.server.ts', 'export const loader = () => [];');
    const result = await scanPages(TMP);
    const page = result.pages.find((p) => p.componentId === 'products');
    expect(page!.prerender).toBeUndefined();
    expect(page!.shouldPrerender).toBe(false);
  });

  it('does not auto-prerender dynamic island page', async () => {
    await writeFile('blog/[slug].island.vue', '<template><div>Post</div></template>');
    const result = await scanPages(TMP);
    const page = result.pages.find((p) => p.componentId === 'blog/[slug]');
    expect(page!.prerender).toBeUndefined();
    expect(page!.shouldPrerender).toBe(false);
  });

  it('auto-sets max revalidate for explicit prerender on any page', async () => {
    await writeFile('about.vue', '<template><div>About</div></template>');
    await writeFile('about.server.ts', 'export const prerender = true;');
    const result = await scanPages(TMP);
    const page = result.pages.find((p) => p.componentId === 'about');
    expect(page!.prerender).toBe(true);
    expect(page!.prerenderMode).toBe('force');
    expect(page!.shouldPrerender).toBe(true);
    expect(page!.revalidate).toBe(MAX_REVALIDATE);
  });

  it('preserves explicit revalidate when prerender is true', async () => {
    await writeFile('about.vue', '<template><div>About</div></template>');
    await writeFile(
      'about.server.ts',
      'export const prerender = true;\nexport const revalidate = 3600;',
    );
    const result = await scanPages(TMP);
    const page = result.pages.find((p) => p.componentId === 'about');
    expect(page!.prerender).toBe(true);
    expect(page!.shouldPrerender).toBe(true);
    expect(page!.revalidate).toBe(3600);
  });

  it('detects render config exports without semicolons', async () => {
    await writeFile('about.vue', '<template><div>About</div></template>');
    await writeFile(
      'about.server.ts',
      'export const ssr = false\nexport const prerender = true\nexport const revalidate = 120',
    );
    const result = await scanPages(TMP);
    const page = result.pages.find((p) => p.componentId === 'about');
    expect(page!.ssr).toBe(false);
    expect(page!.prerender).toBe(true);
    expect(page!.renderMode).toBe('client');
    expect(page!.prerenderMode).toBe('force');
    expect(page!.shouldPrerender).toBe(true);
    expect(page!.revalidate).toBe(120);
  });

  it('preserves explicit prerender = false as disabled prerender mode', async () => {
    await writeFile('pricing.island.vue', '<template><div>Pricing</div></template>');
    await writeFile('pricing.server.ts', 'export const prerender = false;');
    const result = await scanPages(TMP);
    const page = result.pages.find((p) => p.componentId === 'pricing');
    expect(page!.prerender).toBe(false);
    expect(page!.prerenderMode).toBe('disabled');
    expect(page!.shouldPrerender).toBe(false);
    expect(page!.revalidate).toBeUndefined();
  });

  it('scans .md files as island pages', async () => {
    await writeFile('docs/getting-started.md', '# Getting Started\n\nHello world.');
    const result = await scanPages(TMP);
    expect(result.pages).toHaveLength(1);
    const page = result.pages[0];
    expect(page.island).toBe(true);
    expect(page.componentId).toBe('docs/getting-started');
    expect(page.pattern).toBe('/docs/getting-started');
    expect(page.componentPath).toBe('docs/getting-started.md');
  });

  it('auto-prerenders static .md page (no loader, no params)', async () => {
    await writeFile('docs/guide.md', '# Guide');
    const result = await scanPages(TMP);
    const page = result.pages.find((p) => p.componentId === 'docs/guide');
    expect(page!.prerender).toBeUndefined();
    expect(page!.shouldPrerender).toBe(true);
    expect(page!.revalidate).toBe(MAX_REVALIDATE);
  });

  it('does not auto-prerender dynamic .md page', async () => {
    await writeFile('blog/[slug].md', '# Post');
    const result = await scanPages(TMP);
    const page = result.pages.find((p) => p.componentId === 'blog/[slug]');
    expect(page!.island).toBe(true);
    expect(page!.prerender).toBeUndefined();
    expect(page!.shouldPrerender).toBe(false);
  });

  it('picks up companion .server.ts for .md page', async () => {
    await writeFile('docs/guide.md', '# Guide');
    await writeFile('docs/guide.server.ts', 'export const loader = () => ({});');
    const result = await scanPages(TMP);
    const page = result.pages.find((p) => p.componentId === 'docs/guide');
    expect(page!.serverPath).toBe('docs/guide.server.ts');
    expect(page!.methods).toEqual(['loader']);
    // Has loader → no auto-prerender
    expect(page!.prerender).toBeUndefined();
    expect(page!.shouldPrerender).toBe(false);
  });

  it('scans .md index file correctly', async () => {
    await writeFile('docs/index.md', '# Docs Home');
    const result = await scanPages(TMP);
    const page = result.pages.find((p) => p.componentId === 'docs');
    expect(page).toBeDefined();
    expect(page!.pattern).toBe('/docs');
    expect(page!.island).toBe(true);
  });

  it('extracts title and description from .md frontmatter', async () => {
    await writeFile('post.md', '---\ntitle: Hello\ndescription: "A post"\n---\n# Hello');
    const result = await scanPages(TMP);
    const page = result.pages.find((p) => p.componentId === 'post');
    expect(page!.metadata).toEqual({ title: 'Hello', description: 'A post' });
  });

  it('extracts .md frontmatter that follows a leading <script> block', async () => {
    await writeFile(
      'post.md',
      '<script>\ndocument.title = "x"\n</script>\n\n---\n\ntitle: Hello\ndescription: A post\n\n---\n\n# Hello',
    );
    const result = await scanPages(TMP);
    const page = result.pages.find((p) => p.componentId === 'post');
    expect(page!.metadata).toEqual({ title: 'Hello', description: 'A post' });
  });

  it('ignores a --- block that is not at the start of the .md body', async () => {
    await writeFile('post.md', '# Hello\n\n---\ntitle: Not frontmatter\n---\n');
    const result = await scanPages(TMP);
    const page = result.pages.find((p) => p.componentId === 'post');
    expect(page!.metadata).toBeUndefined();
  });

  it('auto-prerenders island page but preserves user revalidate from server file', async () => {
    await writeFile('pricing.island.vue', '<template><div>Pricing</div></template>');
    await writeFile('pricing.server.ts', 'export const revalidate = 60;');
    const result = await scanPages(TMP);
    const page = result.pages.find((p) => p.componentId === 'pricing');
    expect(page!.prerender).toBeUndefined();
    expect(page!.shouldPrerender).toBe(true);
    expect(page!.revalidate).toBe(60);
  });

  describe('named layouts', () => {
    it('scans root _layouts/ directory', async () => {
      await writeFile('_layouts/home.vue', '<template><slot /></template>');
      await writeFile('_layouts/post.vue', '<template><slot /></template>');
      await writeFile(
        'index.vue',
        '<script>export const layout = "home";</script>\n<template><div /></template>',
      );
      const result = await scanPages(TMP);
      expect(result.namedLayouts).toHaveLength(2);
      expect(result.namedLayouts.map((nl) => nl.name).sort()).toEqual(['home', 'post']);
      expect(result.namedLayouts[0].directory).toBe('');
    });

    it('scans nested _layouts/ directories', async () => {
      await writeFile('guide/_layouts/api.vue', '<template><slot /></template>');
      await writeFile(
        'guide/intro.vue',
        '<script>export const layout = "api";</script>\n<template><div /></template>',
      );
      const result = await scanPages(TMP);
      expect(result.namedLayouts).toHaveLength(1);
      expect(result.namedLayouts[0].name).toBe('api');
      expect(result.namedLayouts[0].directory).toBe('guide');
    });

    it('resolves nested named layouts for directory index pages', async () => {
      await writeFile('guide/_layouts/api.vue', '<template><slot /></template>');
      await writeFile(
        'guide/index.vue',
        '<script>export const layout = "api";</script>\n<template><div /></template>',
      );
      const result = await scanPages(TMP);
      const page = result.pages.find((p) => p.componentId === 'guide');
      expect(page).toBeDefined();
      expect(resolveLayoutIds(page!, result.layouts, result.namedLayouts)).toEqual([
        'guide/_layouts/api',
      ]);
    });

    it('detects island named layouts', async () => {
      await writeFile('_layouts/post.island.vue', '<template><slot /></template>');
      await writeFile(
        'index.island.vue',
        '<script>export const layout = "post";</script>\n<template><div /></template>',
      );
      const result = await scanPages(TMP);
      expect(result.namedLayouts).toHaveLength(1);
      expect(result.namedLayouts[0].island).toBe(true);
    });

    it.each([
      [
        'React const',
        'a.tsx',
        'export const clientProps = () => ({});\nexport default () => null;',
      ],
      [
        'React function',
        'b.tsx',
        'export function clientProps() { return {}; }\nexport default () => null;',
      ],
      [
        'an export list',
        'c.tsx',
        'const clientProps = () => ({});\nexport { clientProps };\nexport default () => null;',
      ],
      [
        'a re-export',
        'd.tsx',
        "export { clientProps } from './_props';\nexport default () => null;",
      ],
      [
        'a Vue script',
        'e.vue',
        '<script lang="ts">export const clientProps = () => ({});</script>\n<script setup lang="ts"></script>\n<template><div /></template>',
      ],
      [
        'a Svelte module script',
        'f.svelte',
        '<script module lang="ts">export const clientProps = () => ({});</script>\n<div />',
      ],
    ])('detects a clientProps export in %s', async (_case, file, source) => {
      await writeFile(file, source);
      const [page] = (await scanPages(TMP)).pages;
      expect(page.clientProps).toBe(true);
      expect(
        generateComponentManifest({ pages: [page], layouts: [], namedLayouts: [] }, '/p'),
      ).toContain(`${JSON.stringify(page.componentId)}: { clientProps: true }`);
    });

    it.each([
      ['a type export', 'a.tsx', 'export type clientProps = {};\nexport default () => null;'],
      [
        'a comment',
        'b.tsx',
        '// export const clientProps = () => ({});\nexport default () => null;',
      ],
      [
        'a Svelte instance script',
        'c.svelte',
        '<script>export const clientProps = 1;</script>\n<div />',
      ],
      [
        'an island page',
        'd.island.tsx',
        'export const clientProps = () => ({});\nexport default () => null;',
      ],
    ])('does not detect clientProps in %s', async (_case, file, source) => {
      await writeFile(file, source);
      const [page] = (await scanPages(TMP)).pages;
      expect(page.clientProps).toBeUndefined();
    });

    it.each([
      ['a.tsx', 'export const clientProps = () => ({\nexport default () => null;', true],
      ['b.svelte', '<script module>export const clientProps = (</script>\n<div />', true],
      [
        'c.vue',
        '<script>export const clientProps = (</script>\n<template><div /></template>',
        true,
      ],
      ['d.tsx', 'export const clientProps = () => ({});\nexport default () => null;', false],
      [
        'e.vue',
        '<script lang="tsx">export const clientProps = () => ({ icon: <i /> });</script>\n<script setup lang="tsx">const Icon = () => <span />;</script>',
        false,
      ],
      [
        'f.vue',
        "<script lang='jsx'>export const clientProps = () => ({ icon: <i /> });</script>",
        false,
      ],
    ])(
      'reports parse errors in the script that declares clientProps in %s',
      (file, source, errors) => {
        // Each Vue block parses with the extension its `lang` names, so JSX in a tsx block reads.
        expect(componentExports(source, file)).toMatchObject({
          parseErrors: errors,
          ...(!errors && { clientProps: true }),
        });
      },
    );

    it('extracts layout from Vue SFC export const', async () => {
      await writeFile('_layouts/home.vue', '<template><slot /></template>');
      await writeFile(
        'index.vue',
        '<script>export const layout = "home";</script>\n<template><div /></template>',
      );
      const result = await scanPages(TMP);
      const page = result.pages.find((p) => p.componentId === 'index');
      expect(page!.layout).toBe('home');
    });

    it('extracts layout = false from Vue SFC', async () => {
      await writeFile('layout.vue', '<template><slot /></template>');
      await writeFile(
        'index.vue',
        '<script>export const layout = false;</script>\n<template><div /></template>',
      );
      const result = await scanPages(TMP);
      const page = result.pages.find((p) => p.componentId === 'index');
      expect(page!.layout).toBe(false);
    });

    it('ignores layout exports in Vue comments and template text', async () => {
      await writeFile('_layouts/home.vue', '<template><slot /></template>');
      await writeFile(
        'index.vue',
        `<script>
// export const layout = "home";
const example = 'export const layout = "home"';
</script>
<template><div>export const layout = "home"</div></template>`,
      );
      const result = await scanPages(TMP);
      expect(result.pages.find((p) => p.componentId === 'index')?.layout).toBeUndefined();
    });

    it('reads a Svelte script layout export with TypeScript syntax', async () => {
      await writeFile('_layouts/home.svelte', '<slot />');
      await writeFile(
        'index.svelte',
        '<script lang="ts">export const layout = "home" as const;</script><div />',
      );
      const result = await scanPages(TMP);
      expect(result.pages.find((p) => p.componentId === 'index')?.layout).toBe('home');
    });

    it('extracts exclusive layout from Vue SFC', async () => {
      await writeFile('_layouts/home.vue', '<template><slot /></template>');
      await writeFile(
        'index.vue',
        '<script>export const layout = "!home";</script>\n<template><div /></template>',
      );
      const result = await scanPages(TMP);
      const page = result.pages.find((p) => p.componentId === 'index');
      expect(page!.layout).toBe('!home');
    });

    it('extracts layout from TSX export', async () => {
      await writeFile('_layouts/dash.vue', '<template><slot /></template>');
      await writeFile(
        'admin.tsx',
        'export const layout = "dash";\nexport default function Admin() { return <div />; }',
      );
      const result = await scanPages(TMP);
      const page = result.pages.find((p) => p.componentId === 'admin');
      expect(page!.layout).toBe('dash');
    });

    it('extracts layout from markdown frontmatter', async () => {
      await writeFile('_layouts/post.vue', '<template><slot /></template>');
      await writeFile('blog/hello.md', '---\nlayout: post\n---\n# Hello');
      const result = await scanPages(TMP);
      const page = result.pages.find((p) => p.componentId === 'blog/hello');
      expect(page!.layout).toBe('post');
    });

    it('extracts layout: false from markdown frontmatter', async () => {
      await writeFile('layout.vue', '<template><slot /></template>');
      await writeFile('bare.md', '---\nlayout: false\n---\n# Bare');
      const result = await scanPages(TMP);
      const page = result.pages.find((p) => p.componentId === 'bare');
      expect(page!.layout).toBe(false);
    });

    it('extracts layout from markdown frontmatter after a leading <script> block', async () => {
      await writeFile('_layouts/post.vue', '<template><slot /></template>');
      await writeFile(
        'blog/hello.md',
        '<script>\nconsole.log(1)\n</script>\n---\nlayout: post\n---\n# Hello',
      );
      const result = await scanPages(TMP);
      const page = result.pages.find((p) => p.componentId === 'blog/hello');
      expect(page!.layout).toBe('post');
    });

    it.each([
      ['layout: post # comment', 'post'],
      ['layout: "post"', 'post'],
      ["layout: '!post'", '!post'],
      ['layout: false # comment', false],
      ['layout: "false"', false],
      ['layout:', undefined],
      ['layout: ""', undefined],
      ['layout:\ntitle: Hi', undefined],
      ['title: Hi', undefined],
      ['a scalar, not a mapping', undefined],
      ['seo:\n\ttitle: Tab indent\nlayout: post', 'post'],
      ['title: "Across\nlines"\nlayout: post', 'post'],
      ['base: &base {layout: post}\n<<: *base', 'post'],
    ])('reads markdown frontmatter %s as YAML', async (frontmatter, layout) => {
      await writeFile('_layouts/post.vue', '<template><slot /></template>');
      await writeFile('post.md', `---\n${frontmatter}\n---\n# Hi`);
      const result = await scanPages(TMP);
      const page = result.pages.find((p) => p.componentId === 'post');
      expect(page!.layout).toBe(layout);
    });

    // @void/md reports invalid frontmatter on the page, so the scan must not stop at it.
    it.each([
      ['an unclosed sequence', 'layout: [unclosed'],
      ['an unclosed mapping', 'layout: {unclosed'],
      ['an unclosed quote', 'layout: "unclosed'],
      ['an invalid line before the layout', 'title\nlayout: missing'],
      ['an unknown tag without a value', 'layout: !unknown'],
      ['an unknown tag on the value', 'layout: !unknown missing'],
      ['an unknown tag on another key', 'other: !unknown value\nlayout: missing'],
      ['a core tag that does not fit the value', 'layout: !!int missing'],
      ['a merge key that is not a mapping', '<<: value\nlayout: missing'],
      ['an empty key', ': value\nlayout: missing'],
      ['a control character', 'layout: mis\u0001sing'],
    ])('reads no layout from frontmatter with %s', async (_name, frontmatter) => {
      await writeFile('post.md', `---\n${frontmatter}\n---\n# Hi`);
      const result = await scanPages(TMP);
      expect(result.pages.find((p) => p.componentId === 'post')!.layout).toBeUndefined();
    });

    it.each([
      ['layout: missing', "no matching '_layouts/missing' component"],
      ['layout: "!missing"', "no matching '_layouts/missing' component"],
      ['layout: [a, b]', 'specifies layout \'["a","b"]\''],
      ['layout: {a: 1}', 'specifies layout \'{"a":1}\''],
      ['layout: 123', "specifies layout '123'"],
      ['layout: true', "specifies layout 'true'"],
    ])(
      'throws when valid markdown frontmatter %s names no layout',
      async (frontmatter, message) => {
        await writeFile('post.md', `---\n${frontmatter}\n---\n# Hi`);
        await expect(scanPages(TMP)).rejects.toThrow(message);
      },
    );

    it.each([
      [
        'index.vue',
        '<script>export const layout = "missing";</script>\n<template><div /></template>',
      ],
      ['guide/index.tsx', 'export const layout = "missing";\nexport default () => <div />;'],
    ])('reports the missing layout by name for %s', async (page, source) => {
      await writeFile(page, source);
      await expect(scanPages(TMP)).rejects.toThrow(
        `Page '${page}' specifies layout 'missing', but no matching '_layouts/missing' component was found in the page's directory or its ancestors.`,
      );
    });

    it.each(['./Shell.vue', '!./Shell.vue', '/layouts/shell'])(
      'warns and uses the default layouts when a page sets layout path %s',
      async (value) => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        try {
          await writeFile('layout.vue', '<template><slot /></template>');
          await writeFile(
            'index.vue',
            `<script>export const layout = "${value}";</script>\n<template><div /></template>`,
          );
          const result = await scanPages(TMP);
          const page = result.pages.find((p) => p.componentId === 'index')!;
          expect(
            resolveEffectiveLayoutChain(page, result.layouts, result.namedLayouts).map(
              (layout) => layout.filePath,
            ),
          ).toEqual(['layout.vue']);
          expect(log).toHaveBeenCalledOnce();
          expect(log.mock.calls[0][0]).toContain(
            `pages: Page 'index.vue' specifies layout '${value}'. Layout paths are not supported, so the default layouts are used.`,
          );
        } finally {
          log.mockRestore();
        }
      },
    );

    it('warns when markdown frontmatter sets a layout path', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        await writeFile('post.md', '---\nlayout: ./x\n---\n# Hi');
        await scanPages(TMP);
        await scanPages(TMP);
        expect(log).toHaveBeenCalledOnce();
        expect(log.mock.calls[0][0]).toContain(
          "pages: Page 'post.md' specifies layout './x'. Layout paths are not supported",
        );
      } finally {
        log.mockRestore();
      }
    });
  });

  describe('ignored page settings', () => {
    let log: MockInstance<typeof console.log>;

    beforeEach(() => {
      log = vi.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      log.mockRestore();
    });

    function warnings(): Array<string> {
      return log.mock.calls.map(([message]) => String(message));
    }

    it.each([
      ['revalidate', 're-exported', "export { revalidate } from './_shared';", 'reexported'],
      ['revalidate', 'renamed', 'const ttl = 60;\nexport { ttl as revalidate };', 'renamed'],
      ['prerender', 'let', 'export let prerender = false;', 'let-prerender'],
      ['ssr', 'destructured', 'export const { ssr } = { ssr: false };', 'destructured-ssr'],
    ] as const)(
      'warns and ignores %s exported in a %s form',
      async (name, _form, declaration, page) => {
        await writeFile(`${page}.vue`, '<template><div /></template>');
        await writeFile(`${page}.server.ts`, `${declaration}\nexport const loader = () => ({});`);

        const [scanned] = (await scanPages(TMP)).pages;
        expect(scanned[name]).toBeUndefined();
        expect(scanned.methods).toEqual(['loader']);
        expect(warnings()).toEqual([
          expect.stringContaining(
            `pages: ${name} in '${page}.server.ts' is ignored. Declare it in that file as \`export const ${name} = `,
          ),
        ]);
      },
    );

    it('warns once and ignores render flags that are not boolean literals', async () => {
      await writeFile('flags.vue', '<template><div /></template>');
      await writeFile(
        'flags.server.ts',
        "export const prerender = 'false';\nexport const ssr = !0;",
      );

      const [page] = (await scanPages(TMP)).pages;
      await scanPages(TMP);
      expect(page.prerenderMode).toBe('auto');
      expect(page.ssrMode).toBe('auto');
      expect(warnings()).toEqual([
        expect.stringContaining("pages: prerender in 'flags.server.ts' is ignored. It must be"),
        expect.stringContaining("pages: ssr in 'flags.server.ts' is ignored. It must be"),
      ]);
    });

    it('keeps type-only exports of setting names silent', async () => {
      await writeFile('typed.vue', '<template><div /></template>');
      await writeFile(
        'typed.server.ts',
        "export type { revalidate } from './_types';\nexport const ssr = false;",
      );

      expect((await scanPages(TMP)).pages[0].ssr).toBe(false);
      expect(warnings()).toEqual([]);
    });

    it('warns that page exports through export * are not seen', async () => {
      await writeFile('shared.island.vue', '<template><div /></template>');
      await writeFile('shared.server.ts', "export * from './_shared.server';");

      await scanPages(TMP);
      await scanPages(TMP);
      expect(warnings()).toEqual([
        expect.stringContaining(
          "pages: 'shared.server.ts' uses `export * from`. Void does not see page exports through it",
        ),
      ]);
    });

    it.each([
      ["export { layout } from './_shared';", 're-exported-layout.tsx', 'Declare it in that file'],
      ['export const layout = 42;', 'numeric-layout.tsx', 'It must be a string literal or `false`'],
      [
        "export * from './_shared';",
        'star-layout.tsx',
        'uses `export * from`. Void does not read a layout or clientProps export through it',
      ],
      [
        "export /* shared */ * from './_shared';",
        'commented-star-layout.tsx',
        'uses `export * from`. Void does not read a layout or clientProps export through it',
      ],
      [
        "export * from './_shared';",
        'star-layout.island.tsx',
        'uses `export * from`. Void does not read a layout export through it',
      ],
    ])('warns and keeps the default layouts for %s', async (declaration, file, message) => {
      await writeFile('layout.tsx', 'export default () => null;');
      await writeFile('_layouts/landing.tsx', 'export default () => null;');
      await writeFile(file, `${declaration}\nexport default () => null;`);

      const result = await scanPages(TMP);
      const page = result.pages.find((p) => p.componentPath === file)!;
      expect(page.layout).toBeUndefined();
      expect(warnings()).toEqual([expect.stringContaining(message)]);
    });

    it('reads a layout declared beside export *, and warns only about clientProps', async () => {
      await writeFile('_layouts/landing.tsx', 'export default () => null;');
      await writeFile(
        'local-layout.tsx',
        "export * from './_shared';\nexport const layout = 'landing';\nexport default () => null;",
      );

      expect((await scanPages(TMP)).pages[0].layout).toBe('landing');
      expect(warnings()).toEqual([
        expect.stringContaining(
          'uses `export * from`. Void does not read a clientProps export through it',
        ),
      ]);
    });

    it('reads a layout and clientProps declared beside export * without a warning', async () => {
      await writeFile('_layouts/landing.tsx', 'export default () => null;');
      await writeFile(
        'local-layout.tsx',
        "export * from './_shared';\nexport const layout = 'landing';\nexport const clientProps = () => undefined;\nexport default () => null;",
      );

      const [page] = (await scanPages(TMP)).pages;
      expect(page.layout).toBe('landing');
      expect(page.clientProps).toBe(true);
      expect(warnings()).toEqual([]);
    });

    it.each(['module', 'context="module"'])(
      'reads a Svelte <script %s> layout after an instance prop named layout',
      async (attribute) => {
        const file = `prop-${attribute.length}.svelte`;
        await writeFile(
          file,
          `<script>\n  export let layout = 'prop';\n</script>\n<script ${attribute}>\n  export const layout = false;\n</script>\n<p>{layout}</p>`,
        );

        expect((await scanPages(TMP)).pages[0].layout).toBe(false);
        expect(warnings()).toEqual([]);
      },
    );

    it('treats exports of a Svelte instance script as component props', async () => {
      await writeFile(
        'instance-prop.svelte',
        "<script>\n  export let layout = 'prop';\n</script>\n<p>{layout}</p>",
      );

      expect((await scanPages(TMP)).pages[0].layout).toBeUndefined();
      expect(warnings()).toEqual([]);
    });

    it('warns about an unreadable layout in a Svelte module script', async () => {
      await writeFile(
        'module-let.svelte',
        "<script module>\n  export let layout = 'landing';\n</script>\n<p />",
      );

      expect((await scanPages(TMP)).pages[0].layout).toBeUndefined();
      expect(warnings()).toEqual([
        expect.stringContaining("pages: layout in 'module-let.svelte' is ignored. Declare it"),
      ]);
    });
  });

  describe('route clashes', () => {
    it('throws once, listing every route that more than one page file resolves to', async () => {
      await writeFile('about.tsx', 'export default () => null;');
      await writeFile('about/index.tsx', 'export default () => null;');
      await writeFile('(a)/team.tsx', 'export default () => null;');
      await writeFile('(b)/team.tsx', 'export default () => null;');
      await writeFile('docs/x.tsx', 'export default () => null;');
      await writeFile('docs/x.vue', '<template><div /></template>');
      await writeFile('docs/y.tsx', 'export default () => null;');
      await writeFile('docs/y.island.tsx', 'export default () => null;');

      await expect(scanPages(TMP)).rejects.toThrow(
        [
          'pages: Multiple page files resolve to the same route:',
          '  "/about": "about.tsx", "about/index.tsx"',
          '  "/docs/x": "docs/x.tsx", "docs/x.vue"',
          '  "/docs/y": "docs/y.island.tsx", "docs/y.tsx"',
          '  "/team": "(a)/team.tsx", "(b)/team.tsx"',
          'Keep one page file per route and rename or remove the others.',
        ].join('\n'),
      );
    });

    it('throws when two page files on different routes get the same page id', async () => {
      await writeFile('index.tsx', 'export default () => null;');
      await writeFile('index/index.tsx', 'export default () => null;');

      await expect(scanPages(TMP)).rejects.toThrow(
        [
          'pages: Multiple page files resolve to the same page id:',
          '  "index": "index.tsx", "index/index.tsx"',
          'Rename or remove one of them.',
        ].join('\n'),
      );
    });

    it('warns once about a dynamic page another page with the same shape hides', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        await writeFile('shadow/[id].tsx', 'export default () => null;');
        await writeFile('shadow/[slug].tsx', 'export default () => null;');
        const { pages } = await scanPages(TMP);
        await scanPages(TMP);

        expect(pages.map((page) => page.componentId)).toEqual(['shadow/[id]', 'shadow/[slug]']);
        expect(log).toHaveBeenCalledOnce();
        expect(log.mock.calls[0][0]).toContain(
          "pages: Page 'shadow/[slug].tsx' (/shadow/:slug) is never used: 'shadow/[id].tsx' (/shadow/:id) matches the same URLs first. Remove one of them.",
        );
      } finally {
        log.mockRestore();
      }
    });

    it('allows the same param under different names on different routes', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        await writeFile('users/[id].tsx', 'export default () => null;');
        await writeFile('users/[id]/edit.tsx', 'export default () => null;');
        await writeFile('users/[userId]/posts.tsx', 'export default () => null;');
        await writeFile('layout.tsx', 'export default ({ children }) => children;');
        await writeFile('layout/index.tsx', 'export default () => null;');

        const { pages } = await scanPages(TMP);

        expect(pages.map((page) => page.pattern).sort()).toEqual([
          '/layout',
          '/users/:id',
          '/users/:id/edit',
          '/users/:userId/posts',
        ]);
        expect(log).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
      }
    });
  });

  describe('environment suffixes', () => {
    const page = 'export default () => null;';
    const ids = async (environment?: 'dev' | 'prod') =>
      (await scanPages(TMP, { environment })).pages.map((p) => p.componentId);

    it('keeps a .dev page only in dev and in unfiltered scans', async () => {
      await writeFile('debug.dev.tsx', page);

      for (const environment of ['dev', undefined] as const) {
        const { pages } = await scanPages(TMP, { environment });
        expect(pages).toHaveLength(1);
        expect(pages[0]).toMatchObject({
          pattern: '/debug',
          componentId: 'debug.dev',
          componentPath: 'debug.dev.tsx',
          env: 'dev',
        });
      }
      expect(await ids('prod')).toEqual([]);
    });

    it('allows a .dev + .prod pair on one route', async () => {
      await writeFile('home.dev.tsx', page);
      await writeFile('home.prod.tsx', page);

      expect(await ids('dev')).toEqual(['home.dev']);
      expect(await ids('prod')).toEqual(['home.prod']);
      expect(await ids()).toEqual(['home.dev', 'home.prod']);
    });

    it('rejects a plain page and a .dev page on one route where both run', async () => {
      await writeFile('home.tsx', page);
      await writeFile('home.dev.tsx', page);
      const message = [
        'pages: Multiple page files resolve to the same route:',
        '  "/home": "home.dev.tsx", "home.tsx"',
      ].join('\n');

      await expect(scanPages(TMP, { environment: 'dev' })).rejects.toThrow(message);
      await expect(scanPages(TMP)).rejects.toThrow(message);
      expect(await ids('prod')).toEqual(['home']);
    });

    it('rejects a plain page and a .prod page on one route where both run', async () => {
      await writeFile('home.tsx', page);
      await writeFile('home.prod.tsx', page);
      const message = [
        'pages: Multiple page files resolve to the same route:',
        '  "/home": "home.prod.tsx", "home.tsx"',
      ].join('\n');

      await expect(scanPages(TMP, { environment: 'prod' })).rejects.toThrow(message);
      await expect(scanPages(TMP)).rejects.toThrow(message);
      expect(await ids('dev')).toEqual(['home']);
    });

    it('rejects two .dev pages on one route', async () => {
      await writeFile('home.dev.tsx', page);
      await writeFile('home/index.dev.tsx', page);

      await expect(scanPages(TMP, { environment: 'dev' })).rejects.toThrow(
        '  "/home": "home.dev.tsx", "home/index.dev.tsx"',
      );
    });

    it('warns about shadowed pages only when both run in one environment', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        await writeFile('env-a/[id].dev.tsx', page);
        await writeFile('env-a/[slug].prod.tsx', page);
        await writeFile('env-b/[id].tsx', page);
        await writeFile('env-b/[slug].dev.tsx', page);
        await scanPages(TMP);

        expect(log).toHaveBeenCalledOnce();
        expect(log.mock.calls[0][0]).toContain(
          "pages: Page 'env-b/[slug].dev.tsx' (/env-b/:slug) is never used: 'env-b/[id].tsx' (/env-b/:id)",
        );
      } finally {
        log.mockRestore();
      }
    });

    it('reads the suffix before .island', async () => {
      await writeFile('x.dev.island.tsx', page);

      const { pages } = await scanPages(TMP, { environment: 'dev' });
      expect(pages[0]).toMatchObject({ pattern: '/x', componentId: 'x.dev', island: true });
      expect(await ids('prod')).toEqual([]);
    });

    it('never reads the companion of a page left out', async () => {
      await writeFile('x.dev.tsx', page);
      await writeFile('x.dev.server.ts', 'export const loader = () => ({});');

      const dev = await scanPages(TMP, { environment: 'dev' });
      expect(dev.pages[0]).toMatchObject({ serverPath: 'x.dev.server.ts', methods: ['loader'] });

      await writeFile('x.dev.server.ts', 'export const loader = (');
      const derive = vi.mocked(deriveFromSource);
      derive.mockClear();
      expect((await scanPages(TMP, { environment: 'prod' })).pages).toEqual([]);
      expect(derive.mock.calls.map(([path]) => path)).toEqual([]);
    });

    it('drops the suffix from an index page but keeps it in the id', async () => {
      await writeFile('index.dev.tsx', page);

      const { pages } = await scanPages(TMP, { environment: 'dev' });
      expect(pages[0]).toMatchObject({ pattern: '/', componentId: 'index.dev' });
    });

    it('does not scope layouts', async () => {
      await writeFile('layout.dev.tsx', page);
      await writeFile('_layouts/a.dev.vue', '<template><slot /></template>');

      const dev = await scanPages(TMP, { environment: 'dev' });
      expect(dev.pages.map((p) => p.pattern)).toEqual(['/layout']);
      expect(dev.layouts).toEqual([]);
      const prod = await scanPages(TMP, { environment: 'prod' });
      expect(prod.pages).toEqual([]);
      for (const scan of [dev, prod]) {
        expect(scan.namedLayouts.map((layout) => layout.name)).toEqual(['a.dev']);
      }
    });
  });
});

describe('resolveLayoutChain', () => {
  it('returns correct layout hierarchy', () => {
    const layouts = [
      { directory: '', filePath: 'layout.vue' },
      { directory: 'users', filePath: 'users/layout.vue' },
      { directory: 'users/settings', filePath: 'users/settings/layout.vue' },
    ];

    const chain = resolveLayoutChain('users/settings/profile', layouts);
    expect(chain).toHaveLength(3);
    expect(chain[0].directory).toBe('');
    expect(chain[1].directory).toBe('users');
    expect(chain[2].directory).toBe('users/settings');
  });

  it('returns only root layout for top-level pages', () => {
    const layouts = [
      { directory: '', filePath: 'layout.vue' },
      { directory: 'users', filePath: 'users/layout.vue' },
    ];

    const chain = resolveLayoutChain('about', layouts);
    expect(chain).toHaveLength(1);
    expect(chain[0].directory).toBe('');
  });

  it('returns empty array when no layouts match', () => {
    const layouts = [{ directory: 'admin', filePath: 'admin/layout.vue' }];

    const chain = resolveLayoutChain('about', layouts);
    expect(chain).toHaveLength(0);
  });

  it('skips missing intermediate layouts', () => {
    const layouts = [
      { directory: '', filePath: 'layout.vue' },
      { directory: 'users/settings', filePath: 'users/settings/layout.vue' },
    ];

    const chain = resolveLayoutChain('users/settings/profile', layouts);
    expect(chain).toHaveLength(2);
    expect(chain[0].directory).toBe('');
    expect(chain[1].directory).toBe('users/settings');
  });

  it('includes directory layouts for index page file paths', () => {
    const layouts = [
      { directory: '', filePath: 'layout.vue' },
      { directory: 'users', filePath: 'users/layout.vue' },
    ];

    const chain = resolveLayoutChain('users', layouts, 'users/index.vue');
    expect(chain).toHaveLength(2);
    expect(chain[0].directory).toBe('');
    expect(chain[1].directory).toBe('users');
  });
});

describe('resolveNamedLayout', () => {
  const namedLayouts = [
    { name: 'home', directory: '', filePath: '_layouts/home.vue' },
    { name: 'post', directory: '', filePath: '_layouts/post.vue' },
    { name: 'api', directory: 'guide', filePath: 'guide/_layouts/api.vue' },
    { name: 'post', directory: 'blog', filePath: 'blog/_layouts/post.vue' },
  ];

  it('resolves from same directory level', () => {
    const result = resolveNamedLayout('api', 'guide/intro', namedLayouts);
    expect(result).not.toBeNull();
    expect(result!.directory).toBe('guide');
  });

  it('resolves from parent directory (walks up)', () => {
    const result = resolveNamedLayout('home', 'guide/intro', namedLayouts);
    expect(result).not.toBeNull();
    expect(result!.directory).toBe('');
  });

  it('prefers closest ancestor', () => {
    const result = resolveNamedLayout('post', 'blog/article', namedLayouts);
    expect(result).not.toBeNull();
    expect(result!.directory).toBe('blog');
  });

  it('falls back to root when not in closer directory', () => {
    const result = resolveNamedLayout('post', 'about', namedLayouts);
    expect(result).not.toBeNull();
    expect(result!.directory).toBe('');
  });

  it('returns null when not found', () => {
    const result = resolveNamedLayout('missing', 'about', namedLayouts);
    expect(result).toBeNull();
  });
});

describe('resolveEffectiveLayoutChain', () => {
  const layouts = [
    { directory: '', filePath: 'layout.vue' },
    { directory: 'guide', filePath: 'guide/layout.vue' },
  ];
  const namedLayouts = [
    { name: 'home', directory: '', filePath: '_layouts/home.vue' },
    { name: 'api', directory: 'guide', filePath: 'guide/_layouts/api.vue' },
  ];

  it('returns empty chain for layout: false', () => {
    const chain = resolveEffectiveLayoutChain(
      { componentId: 'guide/intro', layout: false },
      layouts,
      namedLayouts,
    );
    expect(chain).toHaveLength(0);
  });

  it('returns named layout as sole entry when no default chain', () => {
    const chain = resolveEffectiveLayoutChain(
      { componentId: 'about', layout: 'home' },
      [{ directory: 'guide', filePath: 'guide/layout.vue' }], // no root layout
      namedLayouts,
    );
    expect(chain).toHaveLength(1);
    expect((chain[0] as { name: string }).name).toBe('home');
  });

  it('falls back to default chain for unresolvable named layout', () => {
    const chain = resolveEffectiveLayoutChain(
      { componentId: 'guide/intro', layout: 'missing' },
      layouts,
      namedLayouts,
    );
    expect(chain).toHaveLength(2);
    expect(chain[0].directory).toBe('');
    expect(chain[1].directory).toBe('guide');
  });
});

describe('resolveLayoutIds', () => {
  const layouts = [
    { directory: '', filePath: 'layout.vue' },
    { directory: 'guide', filePath: 'guide/layout.vue' },
  ];
  const namedLayouts = [
    { name: 'home', directory: '', filePath: '_layouts/home.vue' },
    { name: 'api', directory: 'guide', filePath: 'guide/_layouts/api.vue' },
  ];

  it('returns default layout ids', () => {
    expect(resolveLayoutIds({ componentId: 'guide/intro' }, layouts, namedLayouts)).toEqual([
      'layout',
      'guide/layout',
    ]);
  });

  it('returns directory layout ids for index page file paths', () => {
    expect(
      resolveLayoutIds(
        { componentId: 'guide', componentPath: 'guide/index.vue' },
        layouts,
        namedLayouts,
      ),
    ).toEqual(['layout', 'guide/layout']);
  });

  it('replaces the innermost layout id for named layouts', () => {
    expect(
      resolveLayoutIds({ componentId: 'guide/intro', layout: 'api' }, layouts, namedLayouts),
    ).toEqual(['layout', 'guide/_layouts/api']);
  });

  it('replaces the innermost layout id for index page named layouts', () => {
    expect(
      resolveLayoutIds(
        { componentId: 'guide', componentPath: 'guide/index.vue', layout: 'api' },
        layouts,
        namedLayouts,
      ),
    ).toEqual(['layout', 'guide/_layouts/api']);
  });

  it('returns only the exclusive named layout id', () => {
    expect(
      resolveLayoutIds({ componentId: 'guide/intro', layout: '!home' }, layouts, namedLayouts),
    ).toEqual(['_layouts/home']);
  });
});

describe('scanPages between saves', () => {
  beforeEach(async () => {
    await mkdir(join(TMP, 'pages'), { recursive: true });

    // Files written by a test are too recent to reuse; move the clock past that window.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 60_000);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await rm(TMP, { recursive: true, force: true });
  });

  it('returns stable layout inventories regardless of glob enumeration order', async () => {
    const files = ['z/layout.tsx', 'a/layout.tsx', '_layouts/z.tsx', '_layouts/a.tsx', 'index.tsx'];
    for (const file of files) {
      await writeFile(file, 'export default function Component() { return null; }');
    }
    const glob = vi.mocked(tinyglobbyGlob);
    try {
      glob.mockResolvedValueOnce([...files]);
      const before = await scanPages(TMP);
      glob.mockResolvedValueOnce([...files].reverse());
      const after = await scanPages(TMP);
      expect(after.layouts).toEqual(before.layouts);
      expect(after.namedLayouts).toEqual(before.namedLayouts);
    } finally {
      glob.mockRestore();
    }
  });

  it('does not expose cached markdown metadata for mutation between scans', async () => {
    await writeFile('notes.md', '---\ntitle: Original\ndescription: Unchanged\n---\n# Notes');
    const first = await scanPages(TMP);
    first.pages[0].metadata!.title = 'Mutated';
    first.pages[0].metadata!.description = 'Also mutated';
    const second = await scanPages(TMP);
    expect(second.pages[0].metadata).toEqual({ title: 'Original', description: 'Unchanged' });
  });

  it('picks up page metadata changed since the previous scan', async () => {
    await writeFile('cached/post.tsx', 'export default function Post() { return null; }');
    await writeFile('cached/post.server.ts', 'export const revalidate = 60;');
    await writeFile('cached/notes.md', '---\ntitle: Draft\n---\n# Notes');

    const before = await scanPages(TMP);

    expect(before.pages.find((page) => page.componentId === 'cached/post')).toMatchObject({
      methods: [],
      revalidate: 60,
    });
    expect(before.pages.find((page) => page.componentId === 'cached/notes')?.metadata).toEqual({
      title: 'Draft',
    });

    await writeFile(
      'cached/post.tsx',
      'export const layout = false;\nexport default function Post() {}',
    );
    await writeFile('cached/post.server.ts', 'export const loader = () => ({});');
    await writeFile('cached/notes.md', '---\ntitle: Published\n---\n# Notes');

    const after = await scanPages(TMP);

    expect(after.pages.find((page) => page.componentId === 'cached/post')).toMatchObject({
      methods: ['loader'],
      layout: false,
    });
    expect(after.pages.find((page) => page.componentId === 'cached/notes')?.metadata).toEqual({
      title: 'Published',
    });
  });
});

describe('pageFileEnvironment', () => {
  it.each([
    ['home.tsx', null],
    ['home.dev.tsx', 'dev'],
    ['home.dev.island.vue', 'dev'],
    ['home.prod.server.ts', 'prod'],
    ['docs.dev.md', 'dev'],
    ['_lib/x.dev.ts', null],
    ['utils.dev.ts', null],
    ['layout.dev.tsx', 'dev'],
    ['_layouts/x.dev.vue', null],
    ['_error.tsx', null],
    ['_error.dev.tsx', 'dev'],
    ['docs/_not-found.prod.server.ts', 'prod'],
    ['_error.dev.server.ts', 'dev'],
    ['_lib/_error.dev.tsx', null],
    ['_errors.dev.tsx', null],
    ['_error.data.dev.server.ts', null],
    ['_error.dev.md', null],
    ['_lib.dev.server.ts', null],
  ])('%s -> %s', (file, env) => {
    expect(pageFileEnvironment(file)).toBe(env);
  });

  describe('matches scanPages', () => {
    beforeEach(async () => {
      await mkdir(join(TMP, 'pages'), { recursive: true });
    });

    afterEach(async () => {
      await rm(TMP, { recursive: true, force: true });
    });

    it('for every page and companion the scanner keeps', async () => {
      const files = [
        'debug.dev.tsx',
        'home.dev.tsx',
        'home.prod.tsx',
        'about.tsx',
        'x.dev.island.tsx',
        'y.dev.tsx',
        'index.dev.tsx',
        'layout.dev.tsx',
        '(g)/[id].prod.vue',
        'notes.prod.md',
      ];
      for (const file of files) {
        await writeFile(file, 'export default () => null;');
      }
      await writeFile('y.dev.server.ts', 'export const loader = () => ({});');

      const { pages } = await scanPages(TMP, { checkRoutes: false });
      expect(pages.map((page) => page.componentPath).sort()).toEqual([...files].sort());
      for (const page of pages) {
        expect(pageFileEnvironment(page.componentPath)).toBe(page.env ?? null);
        if (page.serverPath) {
          expect(pageFileEnvironment(page.serverPath)).toBe(page.env ?? null);
        }
      }
      expect(pages.find((page) => page.serverPath)?.serverPath).toBe('y.dev.server.ts');
    });
  });
});

describe('listPagePatternsSync', () => {
  beforeEach(async () => {
    await mkdir(join(TMP, 'pages'), { recursive: true });
  });

  afterEach(async () => {
    await rm(TMP, { recursive: true, force: true });
  });

  it('lists every pattern scanPages finds, from file names alone', async () => {
    for (const file of [
      'index.tsx',
      'about.island.tsx',
      'debug.dev.tsx',
      'blog/[slug].vue',
      '(marketing)/pricing.svelte',
      'docs/[...path].jsx',
      'notes.md',
      'layout.tsx',
      '_error.tsx',
      '_layouts/wide.tsx',
    ]) {
      await writeFile(file, 'export default () => null;');
    }
    await writeFile('about.server.ts', 'export const loader = () => ({});');

    const patterns = listPagePatternsSync(join(TMP, 'pages'));
    const { pages } = await scanPages(TMP, { checkRoutes: false });
    expect(pages.length).toBe(7);
    for (const page of pages) {
      expect(patterns).toContain(page.pattern);
    }
  });

  it('returns no patterns without a pages directory', () => {
    expect(listPagePatternsSync(join(TMP, 'missing'))).toEqual([]);
  });
});

describe('clientEntryRootLayout', () => {
  beforeEach(async () => {
    await rm(TMP, { recursive: true, force: true });
    await mkdir(join(TMP, 'pages'), { recursive: true });
  });

  afterEach(async () => {
    await rm(TMP, { recursive: true, force: true });
  });

  it.each([
    {
      name: 'every page renders it',
      files: {},
      entry: { optedOut: false, inside: ['index.tsx', 'layout.tsx'] },
    },
    {
      name: 'a nested layout sits inside it',
      files: { 'docs/layout.tsx': '', 'docs/intro.tsx': '' },
      entry: {
        optedOut: false,
        inside: ['docs/intro.tsx', 'docs/layout.tsx', 'index.tsx', 'layout.tsx'],
      },
    },
    {
      name: 'only an island page skips it',
      files: { 'plain.island.tsx': 'export const layout = false;' },
      entry: { optedOut: false, inside: ['index.tsx', 'layout.tsx'] },
    },
    {
      name: 'a page sets layout = false',
      files: { 'bare.tsx': 'export const layout = false;' },
      entry: { optedOut: true, inside: ['index.tsx', 'layout.tsx'] },
    },
    {
      name: 'a root page swaps it for a named layout',
      files: { '_layouts/home.tsx': '', 'home.tsx': "export const layout = 'home';" },
      entry: { optedOut: true, inside: ['index.tsx', 'layout.tsx'] },
    },
    {
      name: 'a named layout wraps pages inside and outside it',
      files: {
        '_layouts/home.tsx': '',
        'docs/layout.tsx': '',
        'docs/home.tsx': "export const layout = '!home';",
        'docs/intro.tsx': "export const layout = 'home';",
      },
      entry: { optedOut: true, inside: ['docs/intro.tsx', 'index.tsx', 'layout.tsx'] },
    },
    {
      name: 'no page renders it',
      index: 'index.island.tsx',
      files: { 'bare.tsx': 'export const layout = false;' },
      entry: undefined,
    },
    {
      name: 'the root layout is an island layout',
      layout: 'layout.island.tsx',
      index: 'index.island.tsx',
      files: {},
      entry: undefined,
    },
    {
      name: 'there is no root layout, only a nested one',
      layout: null,
      files: { 'docs/layout.tsx': 'export default () => null;', 'docs/intro.tsx': '' },
      entry: undefined,
    },
  ])('$name', async ({ layout = 'layout.tsx', index = 'index.tsx', files, entry }) => {
    if (layout) {
      await writeFile(layout, 'export default () => null;');
    }
    await writeFile(index, 'export default () => null;');
    for (const [file, content] of Object.entries(files)) {
      await writeFile(file, content);
    }
    const scan = await scanPages(TMP);
    const root = clientEntryRootLayout(scan);
    expect(root && { optedOut: root.optedOut, inside: [...root.inside].sort() }).toEqual(entry);
    expect(root?.layout.filePath).toBe(entry && layout);
    // The client entry always imports layouts lazily, so a failing one reaches error recovery.
    if (layout) {
      expect(generateComponentManifest(scan, '/p')).toContain(
        `components["layout"] = () => import("/p/${layout}");`,
      );
    }
  });
});

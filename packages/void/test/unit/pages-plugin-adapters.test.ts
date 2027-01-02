import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { normalizePath } from 'vite';
import type { Plugin, UserConfig } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { pagesPlugin as reactPagesPlugin } from '../../../react/src/plugin-pages.ts';
import { pagesPlugin as solidPagesPlugin } from '../../../solid/src/plugin-pages.ts';
import { pagesPlugin as sveltePagesPlugin } from '../../../svelte/src/plugin-pages.ts';
import { pagesPlugin as vuePagesPlugin } from '../../../vue/src/plugin-pages.ts';
import { PAGE_HOT_EXPORTS } from '../../src/pages/page-hot.ts';

type Hook<T> = T | { handler: T; filter?: { id: RegExp } };
type PagesPluginHooks = {
  config: Hook<(config: UserConfig, env: { command: 'serve' | 'build' }) => unknown>;
  configResolved: (config: {
    publicDir: string | false;
    plugins?: Array<{ name: string; api?: unknown }>;
  }) => void;
  buildStart: Hook<() => Promise<void>>;
  resolveId: Hook<(id: string) => string | undefined>;
  load: Hook<(id: string) => Promise<string | undefined>>;
  configureServer: (server: unknown) => void;
  transform: Hook<
    (
      this: { environment: { config: { consumer: string } } },
      code: string,
      id: string,
    ) => { code: string } | undefined
  >;
};

function handler<T>(hook: Hook<T>): T {
  return typeof hook === 'object' && hook !== null && 'handler' in hook ? hook.handler : hook;
}

const adapters = [
  { name: 'react', extension: 'tsx', create: reactPagesPlugin, scansBuild: true },
  { name: 'solid', extension: 'tsx', create: solidPagesPlugin, scansBuild: true },
  { name: 'svelte', extension: 'svelte', create: sveltePagesPlugin, scansBuild: false },
  { name: 'vue', extension: 'vue', create: vuePagesPlugin, scansBuild: false },
];

describe.each(adapters)('$name Pages plugin contract', (adapter) => {
  let root: string | undefined;

  afterEach(async () => {
    if (root) {
      await rm(root, { recursive: true, force: true });
    }
    root = undefined;
  });

  async function setup(options: Record<string, unknown> = {}) {
    root = await mkdtemp(join(tmpdir(), `void-${adapter.name}-pages-plugin-`));
    const pagesDir = join(root, '_source', '_views');
    const plugins = adapter.create(pagesDir, {
      root,
      viewTransitions: true,
      prefetch: { defaultStrategy: ['hover', 'click'], hoverDelay: 123, cacheFor: '45s' },
      ...options,
    });
    const plugin = (Array.isArray(plugins) ? plugins : [plugins]).find(
      (candidate: Plugin) => candidate.name === `void-${adapter.name}:pages`,
    ) as unknown as PagesPluginHooks;
    async function write(file: string, source = ''): Promise<string> {
      const path = join(pagesDir, file);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, source);
      return path;
    }
    return { plugin, pagesDir, write };
  }

  it.each([
    ['island only', undefined, false, false],
    ['Markdown', 'about.md', false, false],
    ['ordinary page', 'about.$ext', true, true],
    ['dev-only page', 'debug.dev.$ext', false, true],
    ['private directory', '_private/helper.$ext', false, true],
    ['layout-prefixed page', 'layout.extra.$ext', true, false],
    ['island-like page name', 'feature.island.demo.$ext', true, false],
    ['foreign component', 'other.$foreign', true, false],
  ])('preserves client build selection for %s', async (_, file, scanned, filenames) => {
    const { plugin, write } = await setup();
    await write(`index.island.${adapter.extension}`);
    if (file) {
      await write(
        file
          .replace('$ext', adapter.extension)
          .replace('$foreign', adapter.name === 'vue' ? 'svelte' : 'vue'),
      );
    }

    const { define, ...rest } = (await handler(plugin.config)({}, { command: 'build' })) as Record<
      string,
      unknown
    > & { define?: Record<string, string> };
    // Island pages reload for missing files too, so they need the build without a Pages client.
    expect(define).toEqual({
      __VOID_PAGES_BUILD_ID__: expect.stringMatching(/^"[0-9a-f]{12}"$/),
    });
    if (adapter.scansBuild ? scanned : filenames) {
      const clientConfig = {
        build: {
          manifest: true,
          rollupOptions: { input: { 'pages-client': 'virtual:void-pages-client' } },
        },
      };
      expect(rest).toEqual(
        adapter.name === 'vue'
          ? { environments: { client: clientConfig } }
          : adapter.name === 'react'
            ? { ...clientConfig, resolve: { dedupe: ['react', 'react-dom'] } }
            : clientConfig,
      );
    } else {
      expect(rest).toEqual({});
    }
  });

  it.each(['about', 'about.island'])(
    'omits the build id of %s when deploy recovery is off',
    async (page) => {
      const { plugin, write } = await setup({ deployRecovery: false });
      await write(`${page}.${adapter.extension}`);

      const config = (await handler(plugin.config)({}, { command: 'build' })) as
        | { define?: Record<string, string> }
        | undefined;

      expect(config?.define).toBeUndefined();
    },
  );

  it('resolves only the Pages virtual module IDs', async () => {
    const { plugin } = await setup();
    const hook = plugin.resolveId as { filter: { id: RegExp } };
    for (const id of ['virtual:void-pages-renderer', 'virtual:void-pages-client']) {
      expect(hook.filter.id.test(id)).toBe(true);
      expect(handler(plugin.resolveId)(id)).toBe('\0' + id);
    }
    expect(hook.filter.id.test('virtual:void-islands-renderer')).toBe(false);
    expect(hook.filter.id.test('virtual:void-pages-client-extra')).toBe(false);
    await expect(handler(plugin.load)('\0virtual:unrelated')).resolves.toBeUndefined();
  });

  it('handles a missing directory and lazily scans pages created after config', async () => {
    const { plugin, write } = await setup();
    expect(await handler(plugin.config)({}, { command: 'serve' })).toBeUndefined();
    expect(await handler(plugin.load)('\0virtual:void-pages-renderer')).toBe(
      "export function renderPage() { throw new Error('No pages found'); }",
    );
    expect(await handler(plugin.load)('\0virtual:void-pages-client')).toBe('');

    await write(`debug.dev.${adapter.extension}`);
    await write(`home.prod.${adapter.extension}`);
    const renderer = await handler(plugin.load)('\0virtual:void-pages-renderer');
    expect(renderer).toContain(`debug.dev.${adapter.extension}`);
    expect(renderer).not.toContain('home.prod');
    if (adapter.name === 'react') {
      expect(renderer).toContain('/@react-refresh');
    }
  });

  it('passes client options and resolved publicDir into generated modules', async () => {
    const { plugin, write } = await setup();
    await write(`index.${adapter.extension}`);
    await writeFile(join(root!, 'void.config.ts'), 'export default { output: "static" };');
    const publicDir = join(root!, 'custom-public');
    await mkdir(publicDir);
    await writeFile(join(publicDir, '_redirects'), '/old /new 302');
    await handler(plugin.config)({}, { command: 'build' });
    plugin.configResolved({ publicDir });
    await handler(plugin.buildStart)();

    const client = await handler(plugin.load)('\0virtual:void-pages-client');
    expect(client).toContain('staticPageData: true');
    expect(client).toContain('staticPageDataFastPath: false');
    expect(client).toContain('viewTransitions: true');
    expect(client).toContain('prefetchHoverDelay: 123');
    expect(client).toContain('parseCacheFor("45s")');
    expect(client).toContain('prefetchDefaultStrategy: ["hover","click"]');

    plugin.configResolved({ publicDir: false });
    expect(await handler(plugin.load)('\0virtual:void-pages-client')).toContain(
      'staticPageDataFastPath: true',
    );
  });

  it.each([
    [undefined, 'scrollRestoration: true'],
    [false, 'scrollRestoration: false'],
  ])('passes scrollRestoration: %s to the client router', async (scrollRestoration, expected) => {
    const { plugin, write } = await setup({ scrollRestoration });
    await write(`index.${adapter.extension}`);
    await handler(plugin.config)({}, { command: 'build' });
    plugin.configResolved({ publicDir: false });
    await handler(plugin.buildStart)();

    expect(await handler(plugin.load)('\0virtual:void-pages-client')).toContain(expected);
  });

  async function loadClient(
    options: Record<string, unknown>,
    plugins: Array<{ name: string; api?: unknown }> = [],
  ) {
    const { plugin, write } = await setup(options);
    await write(`index.${adapter.extension}`);
    await handler(plugin.config)({}, { command: 'build' });
    plugin.configResolved({ publicDir: false, plugins });
    await handler(plugin.buildStart)();
    return handler(plugin.load)('\0virtual:void-pages-client');
  }

  it.each([
    [undefined, 'prefetchContext: undefined'],
    [
      './src/prefetch-context.ts',
      'prefetchContext: () => Promise.all([import("$root/src/prefetch-context.ts")])',
    ],
    [
      'my-data/prefetch-context',
      'prefetchContext: () => Promise.all([import("my-data/prefetch-context")])',
    ],
  ])('loads prefetch.context %s lazily from the client entry', async (context, expected) => {
    const client = await loadClient({ prefetch: { context } });

    expect(client).toContain(expected.replace('$root', root!.replaceAll('\\', '/')));
  });

  it('loads integration contexts in plugin order, each once, with the app context last', async () => {
    const client = await loadClient({ prefetch: { context: './src/prefetch-context.ts' } }, [
      { name: 'first-data', api: { voidPrefetchContext: 'first-data/prefetch-context' } },
      { name: 'unrelated', api: { other: true } },
      { name: 'second-data', api: { voidPrefetchContext: './src/second-context.ts' } },
      { name: 'first-data-again', api: { voidPrefetchContext: 'first-data/prefetch-context' } },
    ]);
    const base = root!.replaceAll('\\', '/');

    expect(client).toContain(
      'prefetchContext: () => Promise.all([' +
        'import("first-data/prefetch-context"), ' +
        `import("${base}/src/second-context.ts"), ` +
        `import("${base}/src/prefetch-context.ts")])`,
    );
  });

  it('loads an integration context without an app option', async () => {
    const client = await loadClient({}, [
      { name: 'my-data', api: { voidPrefetchContext: 'my-data/prefetch-context' } },
    ]);

    expect(client).toContain(
      'prefetchContext: () => Promise.all([import("my-data/prefetch-context")])',
    );
  });

  it('rejects a prefetch.context that is not a module path', async () => {
    const { plugin, write } = await setup({ prefetch: { context: '' } });
    await write(`index.${adapter.extension}`);
    await handler(plugin.config)({}, { command: 'build' });
    plugin.configResolved({ publicDir: false });
    await handler(plugin.buildStart)();

    await expect(handler(plugin.load)('\0virtual:void-pages-client')).rejects.toThrow(
      'prefetch.context: Expected the path of a module',
    );
  });

  it('rescans structural and Markdown changes, invalidating both modules in every environment', async () => {
    const { plugin, pagesDir, write } = await setup();
    await write(`index.${adapter.extension}`);
    await handler(plugin.config)({}, { command: 'serve' });
    await handler(plugin.buildStart)();
    const events = new Map<string, (path: string) => Promise<void>>();
    const moduleIds = ['\0virtual:void-pages-renderer', '\0virtual:void-pages-client'];
    const invalidations = [
      vi.fn<(module: { id: string }) => void>(),
      vi.fn<(module: { id: string }) => void>(),
    ];
    plugin.configureServer({
      watcher: {
        options: {},
        on(event: string, callback: (path: string) => Promise<void>) {
          return events.set(event, callback);
        },
        close: async () => {},
      },
      environments: Object.fromEntries(
        ['client', 'void_worker'].map((name, index) => [
          name,
          {
            moduleGraph: {
              getModuleById(id: string) {
                return { id };
              },
              invalidateModule: invalidations[index],
            },
          },
        ]),
      ),
      config: { root, server: { watch: null }, logger: { error: vi.fn() } },
    });

    const added = await write(`added.${adapter.extension}`);
    await events.get('add')!(join(pagesDir + '-other', 'outside.md'));
    await events.get('change')!(added);
    for (const invalidate of invalidations) {
      expect(invalidate).not.toHaveBeenCalled();
    }

    await events.get('add')!(added);
    for (const invalidate of invalidations) {
      expect(invalidate.mock.calls.map(([module]) => module.id)).toEqual(moduleIds);
      invalidate.mockClear();
    }
    expect(await handler(plugin.load)(moduleIds[0])).toContain(`added.${adapter.extension}`);
    expect(await handler(plugin.load)(moduleIds[1])).toContain(`added.${adapter.extension}`);

    const markdown = await write('about.md', '# About');
    await events.get('change')!(markdown);
    expect(await handler(plugin.load)(moduleIds[0])).toContain('about.md');
    for (const invalidate of invalidations) {
      expect(invalidate).toHaveBeenCalledTimes(2);
    }

    await rm(added);
    await events.get('unlink')!(added);
    expect(await handler(plugin.load)(moduleIds[0])).not.toContain(`added.${adapter.extension}`);
    expect(await handler(plugin.load)(moduleIds[1])).not.toContain(`added.${adapter.extension}`);
  });

  // A watching dev server lists pages from memory, kept current by the watcher's events.
  it('keeps the page scan current from a watched project', async () => {
    const { plugin, pagesDir, write } = await setup();
    const project = root!;
    await write(`index.${adapter.extension}`);
    await mkdir(join(project, 'content'));
    await writeFile(join(project, 'content', `linked.${adapter.extension}`), '');
    await symlink(join(project, 'content'), join(pagesDir, 'docs'), 'dir');
    await handler(plugin.config)({}, { command: 'serve' });
    const events = new Map<string, (path: string) => Promise<void> | void>();
    const watcher = {
      options: {},
      on(event: string, callback: (path: string) => Promise<void> | void) {
        events.set(event, callback);
      },
      close: async () => {},
    };
    plugin.configureServer({
      watcher,
      environments: {},
      config: { root: project, server: { watch: {} }, logger: { error: vi.fn() } },
    });
    const renderer = () => handler(plugin.load)('\0virtual:void-pages-renderer');
    try {
      await handler(plugin.buildStart)();
      expect(await renderer()).toContain(`docs/linked.${adapter.extension}`);

      // The second page's event arrives while the first one's rescan runs. The watched tree only
      // learns of a file from its event, so both files can be written first.
      const first = await write(`first.${adapter.extension}`);
      const second = await write(`second.${adapter.extension}`);
      await Promise.all([events.get('add')!(first), events.get('add')!(second)]);
      expect(await renderer()).toContain(`first.${adapter.extension}`);
      expect(await renderer()).toContain(`second.${adapter.extension}`);

      await rm(first);
      await events.get('unlink')!(first);
      expect(await renderer()).not.toContain(`first.${adapter.extension}`);

      // Deleting a link's target sends no event for the link, which then dangles.
      await rm(join(project, 'content'), { recursive: true });
      await events.get('unlink')!(join(project, 'content', `linked.${adapter.extension}`));
      await events.get('unlinkDir')!(join(project, 'content'));
      const after = await write(`after.${adapter.extension}`);
      await events.get('add')!(after);
      expect(await renderer()).toContain(`after.${adapter.extension}`);
      expect(await renderer()).not.toContain(`docs/linked.${adapter.extension}`);
    } finally {
      await watcher.close();
    }
  });

  it('makes only browser page modules record hot updates in the dev client', async () => {
    const { plugin, pagesDir, write } = await setup();
    const page = await write(`users/[id].${adapter.extension}`);
    const helper = await write(`_private/helper.${adapter.extension}`);
    const island = await write(`index.island.${adapter.extension}`);
    const layout = await write(`layout.${adapter.extension}`);
    await handler(plugin.config)({}, { command: 'serve' });
    await handler(plugin.buildStart)();
    const transform = (id: string, consumer = 'client') =>
      handler(plugin.transform).call(
        { environment: { config: { consumer } } },
        'code',
        normalizePath(id),
      );

    const { filter } = plugin.transform as { filter: { id: RegExp } };
    expect(filter.id.test(normalizePath(page))).toBe(true);
    expect(
      filter.id.test(normalizePath(join(pagesDir + '-other', `about.${adapter.extension}`))),
    ).toBe(false);

    const result = transform(page);
    expect(PAGE_HOT_EXPORTS).toContain('prefetch');
    expect(result?.code).toContain(
      `import.meta.hot.acceptExports(${JSON.stringify(PAGE_HOT_EXPORTS)},`,
    );
    expect(result?.code).toContain(`.set("users/[id]", module)`);
    for (const id of [helper, island, layout, `${page}?vue&type=style&index=0&lang.css`]) {
      expect(transform(id)).toBeUndefined();
    }
    expect(transform(page, 'server')).toBeUndefined();
  });
});

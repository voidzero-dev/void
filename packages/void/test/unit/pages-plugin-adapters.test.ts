import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

  afterEach(() => {
    if (root) {
      rmSync(root, { recursive: true, force: true });
    }
    root = undefined;
  });

  function setup(options: Record<string, unknown> = {}) {
    root = mkdtempSync(join(tmpdir(), `void-${adapter.name}-pages-plugin-`));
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
    function write(file: string, source = ''): string {
      const path = join(pagesDir, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, source);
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
    const { plugin, write } = setup();
    write(`index.island.${adapter.extension}`);
    if (file) {
      write(
        file
          .replace('$ext', adapter.extension)
          .replace('$foreign', adapter.name === 'vue' ? 'svelte' : 'vue'),
      );
    }

    const config = await handler(plugin.config)({}, { command: 'build' });
    if (adapter.scansBuild ? scanned : filenames) {
      const clientConfig = {
        build: {
          manifest: true,
          rollupOptions: { input: { 'pages-client': 'virtual:void-pages-client' } },
        },
      };
      const { define, ...rest } = config as Record<string, unknown> & {
        define?: Record<string, string>;
      };
      // Every Pages client carries the build it was compiled into.
      expect(define).toEqual({
        __VOID_PAGES_BUILD_ID__: expect.stringMatching(/^"[0-9a-f]{12}"$/),
      });
      expect(rest).toEqual(
        adapter.name === 'vue'
          ? { environments: { client: clientConfig } }
          : adapter.name === 'react'
            ? { ...clientConfig, resolve: { dedupe: ['react', 'react-dom'] } }
            : clientConfig,
      );
    } else {
      expect(config).toBeUndefined();
    }
  });

  it('omits the build id when deploy recovery is off', async () => {
    const { plugin, write } = setup({ deployRecovery: false });
    write(`about.${adapter.extension}`);

    const config = (await handler(plugin.config)({}, { command: 'build' })) as
      | { define?: Record<string, string> }
      | undefined;

    expect(config?.define).toBeUndefined();
  });

  it('resolves only the Pages virtual module IDs', async () => {
    const { plugin } = setup();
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
    const { plugin, write } = setup();
    expect(await handler(plugin.config)({}, { command: 'serve' })).toBeUndefined();
    expect(await handler(plugin.load)('\0virtual:void-pages-renderer')).toBe(
      "export function renderPage() { throw new Error('No pages found'); }",
    );
    expect(await handler(plugin.load)('\0virtual:void-pages-client')).toBe('');

    write(`debug.dev.${adapter.extension}`);
    write(`home.prod.${adapter.extension}`);
    const renderer = await handler(plugin.load)('\0virtual:void-pages-renderer');
    expect(renderer).toContain(`debug.dev.${adapter.extension}`);
    expect(renderer).not.toContain('home.prod');
    if (adapter.name === 'react') {
      expect(renderer).toContain('/@react-refresh');
    }
  });

  it('passes client options and resolved publicDir into generated modules', async () => {
    const { plugin, write } = setup();
    write(`index.${adapter.extension}`);
    writeFileSync(join(root!, 'void.config.ts'), 'export default { output: "static" };');
    const publicDir = join(root!, 'custom-public');
    mkdirSync(publicDir);
    writeFileSync(join(publicDir, '_redirects'), '/old /new 302');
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
    const { plugin, write } = setup({ scrollRestoration });
    write(`index.${adapter.extension}`);
    await handler(plugin.config)({}, { command: 'build' });
    plugin.configResolved({ publicDir: false });
    await handler(plugin.buildStart)();

    expect(await handler(plugin.load)('\0virtual:void-pages-client')).toContain(expected);
  });

  async function loadClient(
    options: Record<string, unknown>,
    plugins: Array<{ name: string; api?: unknown }> = [],
  ) {
    const { plugin, write } = setup(options);
    write(`index.${adapter.extension}`);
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
    const { plugin, write } = setup({ prefetch: { context: '' } });
    write(`index.${adapter.extension}`);
    await handler(plugin.config)({}, { command: 'build' });
    plugin.configResolved({ publicDir: false });
    await handler(plugin.buildStart)();

    await expect(handler(plugin.load)('\0virtual:void-pages-client')).rejects.toThrow(
      'prefetch.context: Expected the path of a module',
    );
  });

  it('rescans structural and Markdown changes, invalidating both modules in every environment', async () => {
    const { plugin, pagesDir, write } = setup();
    write(`index.${adapter.extension}`);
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

    const added = write(`added.${adapter.extension}`);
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

    const markdown = write('about.md', '# About');
    await events.get('change')!(markdown);
    expect(await handler(plugin.load)(moduleIds[0])).toContain('about.md');
    for (const invalidate of invalidations) {
      expect(invalidate).toHaveBeenCalledTimes(2);
    }

    rmSync(added);
    await events.get('unlink')!(added);
    expect(await handler(plugin.load)(moduleIds[0])).not.toContain(`added.${adapter.extension}`);
    expect(await handler(plugin.load)(moduleIds[1])).not.toContain(`added.${adapter.extension}`);
  });

  // A watching dev server lists pages from memory, kept current by the watcher's events.
  it('keeps the page scan current from a watched project', async () => {
    const { plugin, pagesDir, write } = setup();
    const project = root!;
    write(`index.${adapter.extension}`);
    mkdirSync(join(project, 'content'));
    writeFileSync(join(project, 'content', `linked.${adapter.extension}`), '');
    symlinkSync(join(project, 'content'), join(pagesDir, 'docs'), 'dir');
    await handler(plugin.config)({}, { command: 'serve' });
    const events = new Map<string, (path: string) => Promise<void> | void>();
    const watcher = {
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

      // The second page is written while the first one's rescan runs.
      const first = write(`first.${adapter.extension}`);
      const firstAdded = events.get('add')!(first);
      const second = write(`second.${adapter.extension}`);
      await Promise.all([firstAdded, events.get('add')!(second)]);
      expect(await renderer()).toContain(`first.${adapter.extension}`);
      expect(await renderer()).toContain(`second.${adapter.extension}`);

      rmSync(first);
      await events.get('unlink')!(first);
      expect(await renderer()).not.toContain(`first.${adapter.extension}`);

      // Deleting a link's target sends no event for the link, which then dangles.
      rmSync(join(project, 'content'), { recursive: true });
      await events.get('unlink')!(join(project, 'content', `linked.${adapter.extension}`));
      await events.get('unlinkDir')!(join(project, 'content'));
      const after = write(`after.${adapter.extension}`);
      await events.get('add')!(after);
      expect(await renderer()).toContain(`after.${adapter.extension}`);
      expect(await renderer()).not.toContain(`docs/linked.${adapter.extension}`);
    } finally {
      await watcher.close();
    }
  });

  it('makes only browser page modules record hot updates in the dev client', async () => {
    const { plugin, pagesDir, write } = setup();
    const page = write(`users/[id].${adapter.extension}`);
    const helper = write(`_private/helper.${adapter.extension}`);
    const island = write(`index.island.${adapter.extension}`);
    const layout = write(`layout.${adapter.extension}`);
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

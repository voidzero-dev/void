import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

/** Run each adapter's real plugin through the same build, watch and route contract. */
export function definePagesPluginTests(
  pagesPlugin: (pagesDir: string, options?: { root?: string }) => unknown,
  root: string,
  options: { reactRefresh?: boolean } = {},
): void {
  const TMP = root;
  const PAGES_DIR = join(TMP, 'pages');
  /** The build of an app without a Pages client. Its pages reload for missing files too. */
  const ONLY_BUILD_ID: { define: Record<string, unknown> } = {
    define: { __VOID_PAGES_BUILD_ID__: expect.stringMatching(/^"[0-9a-f]{12}"$/) },
  };
  type HookWithHandler<T> = { handler: T };
  type PagesPluginHooks = {
    buildStart?: (() => Promise<void>) | HookWithHandler<() => Promise<void>>;
    configureServer?: (server: unknown) => void;
    config?:
      | ((config: Record<string, unknown>, env: { command: 'serve' | 'build' }) => unknown)
      | HookWithHandler<
          (config: Record<string, unknown>, env: { command: 'serve' | 'build' }) => unknown
        >;
    load?:
      | ((id: string) => Promise<string | undefined> | string | undefined)
      | HookWithHandler<(id: string) => Promise<string | undefined> | string | undefined>;
  };

  function getHookHandler<T>(hook: T | HookWithHandler<T> | undefined): T {
    if (typeof hook === 'function') {
      return hook;
    }
    if (hook && typeof hook === 'object' && 'handler' in hook) {
      return hook.handler;
    }
    throw new Error('Expected Vite hook handler.');
  }

  async function writePage(relativePath: string, source: string): Promise<void> {
    const full = join(PAGES_DIR, relativePath);
    await mkdir(join(full, '..'), { recursive: true });
    await writeFile(full, source);
  }

  function setupWatcher(plugin: PagesPluginHooks, logError = vi.fn(), invalidateModule = vi.fn()) {
    const handlers = new Map<string, Array<(path: string) => Promise<void> | void>>();
    plugin.configureServer?.({
      watcher: {
        options: {},
        on(event: string, handler: (path: string) => Promise<void> | void) {
          const eventHandlers = handlers.get(event) ?? [];
          eventHandlers.push(handler);
          handlers.set(event, eventHandlers);
        },
        close: async () => {},
      },
      environments: {
        client: { moduleGraph: { getModuleById: (id: string) => ({ id }), invalidateModule } },
      },
      config: { root: TMP, server: { watch: null }, logger: { error: logError } },
    });
    return handlers;
  }

  describe('pagesPlugin build config', () => {
    afterEach(async () => {
      await rm(TMP, { recursive: true, force: true });
    });

    it.each([
      '_ui/frame.tsx',
      'blog/_private/frame.jsx',
      '_layouts/docs.tsx',
      'blog/_layouts/docs.jsx',
      '_helper.tsx',
    ])('omits pages-client for an island-only app with %s', async (helper) => {
      await writePage(
        'index.island.tsx',
        'export default function Home() { return <h1>Home</h1>; }',
      );
      await writePage(
        helper,
        'export default function Helper(props) { return <main>{props.children}</main>; }',
      );

      const plugin = pagesPlugin(PAGES_DIR) as PagesPluginHooks;
      expect(await getHookHandler(plugin.config)({}, { command: 'build' })).toEqual(ONLY_BUILD_ID);
    });

    it.each([
      ['debug.dev.tsx', false],
      ['debug.prod.tsx', true],
    ] as const)('selects pages-client from production pages for %s', async (page, included) => {
      await writePage(
        'index.island.tsx',
        'export default function Home() { return <h1>Home</h1>; }',
      );
      await writePage(page, 'export default function Debug() { return <p>Debug</p>; }');

      const plugin = pagesPlugin(PAGES_DIR) as PagesPluginHooks;
      const config = await getHookHandler(plugin.config)({}, { command: 'build' });
      if (included) {
        expect(config).toMatchObject({
          build: { rollupOptions: { input: { 'pages-client': 'virtual:void-pages-client' } } },
        });
      } else {
        expect(config).toEqual(ONLY_BUILD_ID);
      }
    });

    it.each([false, true])(
      'scans a custom pages root under an underscore path, ordinary page=%s',
      async (ordinary) => {
        const customPages = join(TMP, '_source', '_views');
        await mkdir(customPages, { recursive: true });
        await writeFile(
          join(customPages, 'index.island.tsx'),
          'export default function Home() { return <h1>Home</h1>; }',
        );
        if (ordinary) {
          await writeFile(
            join(customPages, 'about.tsx'),
            'export default function About() { return <p>About</p>; }',
          );
        }

        const plugin = pagesPlugin(customPages, { root: TMP }) as PagesPluginHooks;
        const config = await getHookHandler(plugin.config)({}, { command: 'build' });
        if (ordinary) {
          expect(config).toMatchObject({
            build: { rollupOptions: { input: { 'pages-client': 'virtual:void-pages-client' } } },
          });
        } else {
          expect(config).toEqual(ONLY_BUILD_ID);
        }
      },
    );

    it('omits pages-client for Markdown pages', async () => {
      await writePage('index.md', '# Home');
      const plugin = pagesPlugin(PAGES_DIR) as PagesPluginHooks;
      expect(await getHookHandler(plugin.config)({}, { command: 'build' })).toEqual(ONLY_BUILD_ID);
    });

    it.each([
      ['other.vue', '<template><p>Other</p></template>'],
      ['other.svelte', '<p>Other</p>'],
    ])('uses the scanner inventory for a non-island %s component', async (page, component) => {
      await writePage(page, component);
      const plugin = pagesPlugin(PAGES_DIR) as PagesPluginHooks;
      expect(await getHookHandler(plugin.config)({}, { command: 'build' })).toMatchObject({
        build: { rollupOptions: { input: { 'pages-client': 'virtual:void-pages-client' } } },
      });
    });

    it('returns no build config when the pages directory is missing', async () => {
      const plugin = pagesPlugin(PAGES_DIR) as PagesPluginHooks;
      expect(await getHookHandler(plugin.config)({}, { command: 'build' })).toBeUndefined();
    });

    it('reports invalid production routes during build configuration', async () => {
      await writePage('index.tsx', 'export default function Home() { return <h1>Home</h1>; }');
      await writePage(
        'index.jsx',
        'export default function Duplicate() { return <h1>Duplicate</h1>; }',
      );
      const plugin = pagesPlugin(PAGES_DIR) as PagesPluginHooks;
      await expect(getHookHandler(plugin.config)({}, { command: 'build' })).rejects.toThrow(
        'Multiple page files resolve to the same route',
      );
    });

    it.each(['tsx', 'jsx'])(
      'omits pages-client for island-only pages with .server.%s files',
      async (extension) => {
        await writePage(
          'index.island.tsx',
          'export default function Home() { return <h1>Home</h1>; }',
        );
        await writePage(`index.server.${extension}`, 'export const loader = () => ({ count: 0 });');

        const plugin = pagesPlugin(PAGES_DIR) as PagesPluginHooks;
        expect(await getHookHandler(plugin.config)({}, { command: 'build' })).toEqual(
          ONLY_BUILD_ID,
        );
      },
    );

    it.each([
      'about.tsx',
      'about.jsx',
      'blog/about.tsx',
      'blog/about.jsx',
      'status.server.v2.tsx',
      'status.island.v2.tsx',
      'layout.extra.tsx',
    ])('keeps pages-client for an ordinary %s page alongside island pages', async (page) => {
      await writePage(
        'index.island.tsx',
        'export default function Home() { return <h1>Home</h1>; }',
      );
      await writePage('index.server.tsx', 'export const loader = () => ({});');
      await writePage('index.server.jsx', 'export const loader = () => ({});');
      await writePage(page, 'export default function About() { return <h1>About</h1>; }');

      const plugin = pagesPlugin(PAGES_DIR) as PagesPluginHooks;
      expect(await getHookHandler(plugin.config)({}, { command: 'build' })).toMatchObject({
        build: {
          manifest: true,
          rollupOptions: { input: { 'pages-client': 'virtual:void-pages-client' } },
        },
      });
    });
  });

  describe('pagesPlugin dev HMR', () => {
    afterEach(async () => await rm(TMP, { recursive: true, force: true }));
    it('rescans dev renderer loads after adding a page file', async () => {
      await writePage('index.tsx', 'export default function Index() { return <h1>Home</h1>; }\n');

      const plugin = pagesPlugin(PAGES_DIR) as PagesPluginHooks;
      await getHookHandler(plugin.config)({}, { command: 'serve' });
      await getHookHandler(plugin.buildStart).call({});
      const handlers = setupWatcher(plugin);

      await writePage('test.tsx', 'export default function Test() { return <h1>Test</h1>; }\n');
      for (const handler of handlers.get('add') ?? []) {
        await handler(join(PAGES_DIR, 'test.tsx'));
      }

      const load = getHookHandler(plugin.load);
      const renderer = await load('\0virtual:void-pages-renderer');

      expect(renderer).toContain('["test", () => import');
    });

    it('logs a page scan error from the watcher and keeps the last scan', async () => {
      await writePage('index.tsx', 'export default function Index() { return <h1>Home</h1>; }\n');

      const plugin = pagesPlugin(PAGES_DIR) as PagesPluginHooks;
      await getHookHandler(plugin.config)({}, { command: 'serve' });
      await getHookHandler(plugin.buildStart).call({});
      const logError = vi.fn();
      const invalidateModule = vi.fn();
      const handlers = setupWatcher(plugin, logError, invalidateModule);
      const emitAdd = async (relativePath: string) => {
        for (const handler of handlers.get('add') ?? []) {
          await expect(handler(join(PAGES_DIR, relativePath))).resolves.toBeUndefined();
        }
      };

      await writePage('about.md', '---\nlayout: docs\n---\n# About\n');
      await emitAdd('about.md');

      expect(logError).toHaveBeenCalledTimes(1);
      expect(logError.mock.calls[0]?.[0]).toContain("specifies layout 'docs'");
      expect(invalidateModule).not.toHaveBeenCalled();
      const renderer = await getHookHandler(plugin.load)('\0virtual:void-pages-renderer');
      expect(renderer).toContain('["index", () => import');
      expect(renderer).not.toContain('"about"');

      await writePage(
        '_layouts/docs.tsx',
        'export default function Docs({ children }) { return <main>{children}</main>; }\n',
      );
      await emitAdd('_layouts/docs.tsx');

      expect(logError).toHaveBeenCalledTimes(1);
      expect(invalidateModule).toHaveBeenCalled();
      const recovered = await getHookHandler(plugin.load)('\0virtual:void-pages-renderer');
      expect(recovered).toContain('"about"');
    });
  });

  describe('pagesPlugin environment suffixes', () => {
    afterEach(async () => {
      await rm(TMP, { recursive: true, force: true });
    });

    async function writeSuffixPages(): Promise<void> {
      await writePage('index.tsx', 'export default function Index() { return <h1>Home</h1>; }\n');
      await writePage(
        'debug.dev.tsx',
        'export default function Debug() { return <h1>Debug</h1>; }\n',
      );
      await writePage('home.dev.tsx', 'export default function Home() { return <h1>Dev</h1>; }\n');
      await writePage(
        'home.prod.tsx',
        'export default function Home() { return <h1>Prod</h1>; }\n',
      );
    }

    async function loadModules(command: 'serve' | 'build') {
      const plugin = pagesPlugin(PAGES_DIR) as PagesPluginHooks;
      await getHookHandler(plugin.config)({}, { command });
      await getHookHandler(plugin.buildStart).call({});
      const load = getHookHandler(plugin.load);
      return {
        renderer: await load('\0virtual:void-pages-renderer'),
        client: await load('\0virtual:void-pages-client'),
      };
    }

    it('leaves .dev pages out of the build renderer and client entry', async () => {
      await writeSuffixPages();

      const { renderer, client } = await loadModules('build');

      for (const code of [renderer, client]) {
        expect(code).not.toContain('debug.dev');
        expect(code).not.toContain('home.dev');
        expect(code).toContain('home.prod.tsx');
        expect(code).toContain('index.tsx');
      }
    });

    it('keeps .dev pages and leaves out .prod pages in serve', async () => {
      await writeSuffixPages();

      const { renderer, client } = await loadModules('serve');

      for (const code of [renderer, client]) {
        expect(code).toContain('debug.dev.tsx');
        expect(code).toContain('home.dev.tsx');
        expect(code).not.toContain('home.prod');
      }
    });

    it('scans for dev when pages/ is created after the serve config', async () => {
      const plugin = pagesPlugin(PAGES_DIR) as PagesPluginHooks;
      expect(await getHookHandler(plugin.config)({}, { command: 'serve' })).toBeUndefined();

      await writePage(
        'debug.dev.tsx',
        'export default function Debug() { return <h1>Debug</h1>; }\n',
      );
      await getHookHandler(plugin.buildStart).call({});
      const renderer = await getHookHandler(plugin.load)('\0virtual:void-pages-renderer');

      expect(renderer).toContain('debug.dev.tsx');
      if (options.reactRefresh) {
        expect(renderer).toContain('/@react-refresh');
      }
    });
  });
}

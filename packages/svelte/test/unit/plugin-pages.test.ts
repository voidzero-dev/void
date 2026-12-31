import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { UserConfig } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import { pagesPlugin } from '../../src/plugin-pages.ts';

const TMP = await packageFixturePath(import.meta.dirname, '__tmp_pages_plugin__');
const PAGES_DIR = join(TMP, 'pages');

type HookWithHandler<T> = { handler: T };
type ConfigHook = (
  config: Record<string, unknown>,
  env: { command: 'serve' | 'build' },
) => UserConfig | void;
type PagesPluginHooks = {
  buildStart?: (() => Promise<void>) | HookWithHandler<() => Promise<void>>;
  configureServer?: (server: unknown) => void;
  config?: ConfigHook | HookWithHandler<ConfigHook>;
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

describe('pagesPlugin dev HMR', () => {
  afterEach(async () => {
    await rm(TMP, { recursive: true, force: true });
  });

  it('rescans dev renderer loads after adding a page file', async () => {
    await writePage('index.svelte', '<h1>Home</h1>\n');

    const plugin = pagesPlugin(PAGES_DIR) as PagesPluginHooks;
    getHookHandler(plugin.config)({}, { command: 'serve' });
    await getHookHandler(plugin.buildStart).call({});
    const handlers = setupWatcher(plugin);

    await writePage('test.svelte', '<h1>Test</h1>\n');
    for (const handler of handlers.get('add') ?? []) {
      await handler(join(PAGES_DIR, 'test.svelte'));
    }

    const load = getHookHandler(plugin.load);
    const renderer = await load('\0virtual:void-pages-renderer');

    expect(renderer).toContain('["test", () => __voidLoadOutsideRequest(() => import');
  });

  it('logs a page scan error from the watcher and keeps the last scan', async () => {
    await writePage('index.svelte', '<h1>Home</h1>\n');

    const plugin = pagesPlugin(PAGES_DIR) as PagesPluginHooks;
    getHookHandler(plugin.config)({}, { command: 'serve' });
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
    expect(renderer).toContain('["index", () => __voidLoadOutsideRequest(() => import');
    expect(renderer).not.toContain('"about"');

    await writePage(
      '_layouts/docs.svelte',
      '<script>let { children } = $props();</script>\n<main>{@render children()}</main>\n',
    );
    await emitAdd('_layouts/docs.svelte');

    expect(logError).toHaveBeenCalledTimes(1);
    expect(invalidateModule).toHaveBeenCalled();
    const recovered = await getHookHandler(plugin.load)('\0virtual:void-pages-renderer');
    expect(recovered).toContain('"about"');
  });

  it('excludes @void/svelte from the void worker optimizer in dev', async () => {
    await writePage('index.svelte', '<h1>Home</h1>\n');

    const plugin = pagesPlugin(PAGES_DIR) as PagesPluginHooks;
    const config = getHookHandler(plugin.config)({}, { command: 'serve' });

    expect(config).toMatchObject({
      optimizeDeps: {
        exclude: ['@void/svelte'],
        include: ['svelte', 'svelte/store', 'svelte/internal', 'svelte/internal/client'],
      },
      environments: {
        void_worker: {
          optimizeDeps: {
            exclude: ['@void/svelte'],
          },
        },
      },
    });
  });
});

describe('pagesPlugin environment suffixes', () => {
  afterEach(async () => {
    await rm(TMP, { recursive: true, force: true });
  });

  it('leaves .dev pages out of the build renderer and client entry', async () => {
    await writePage('index.svelte', '<h1>Home</h1>\n');
    await writePage('debug.dev.svelte', '<h1>Debug</h1>\n');
    await writePage('home.dev.svelte', '<h1>Dev</h1>\n');
    await writePage('home.prod.svelte', '<h1>Prod</h1>\n');

    const plugin = pagesPlugin(PAGES_DIR) as PagesPluginHooks;
    getHookHandler(plugin.config)({}, { command: 'build' });
    await getHookHandler(plugin.buildStart).call({});
    const load = getHookHandler(plugin.load);

    for (const id of ['\0virtual:void-pages-renderer', '\0virtual:void-pages-client']) {
      const code = await load(id);
      expect(code).not.toContain('debug.dev');
      expect(code).not.toContain('home.dev');
      expect(code).toContain('home.prod.svelte');
    }
  });

  it('keeps .dev pages and leaves out .prod pages in serve', async () => {
    await writePage('index.svelte', '<h1>Home</h1>\n');
    await writePage('debug.dev.svelte', '<h1>Debug</h1>\n');
    await writePage('home.dev.svelte', '<h1>Dev</h1>\n');
    await writePage('home.prod.svelte', '<h1>Prod</h1>\n');

    const plugin = pagesPlugin(PAGES_DIR) as PagesPluginHooks;
    getHookHandler(plugin.config)({}, { command: 'serve' });
    await getHookHandler(plugin.buildStart).call({});
    const load = getHookHandler(plugin.load);

    for (const id of ['\0virtual:void-pages-renderer', '\0virtual:void-pages-client']) {
      const code = await load(id);
      expect(code).toContain('debug.dev.svelte');
      expect(code).toContain('home.dev.svelte');
      expect(code).not.toContain('home.prod');
    }
  });

  it('scans for dev when pages/ is created after the serve config', async () => {
    const plugin = pagesPlugin(PAGES_DIR) as PagesPluginHooks;
    expect(getHookHandler(plugin.config)({}, { command: 'serve' })).toBeUndefined();

    await writePage('debug.dev.svelte', '<h1>Debug</h1>\n');
    await getHookHandler(plugin.buildStart).call({});
    const renderer = await getHookHandler(plugin.load)('\0virtual:void-pages-renderer');

    expect(renderer).toContain('debug.dev.svelte');
  });
});

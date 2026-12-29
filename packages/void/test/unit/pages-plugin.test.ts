import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizePath } from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { createPagesPlugin, resolvePrefetchConfig } from '../../src/pages/plugin.ts';
import { scanPages } from '../../src/pages/scan.ts';
import type { PageScanResult } from '../../src/pages/types.ts';

vi.mock('../../src/pages/scan.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/pages/scan.ts')>()),
  scanPages: vi.fn(),
}));

type Hook<T> = T | { handler: T };
type PagesPluginHooks = {
  buildStart: Hook<() => Promise<void>>;
  config: (config: import('vite').UserConfig, env: { command: 'serve' | 'build' }) => unknown;
  load: Hook<(id: string) => Promise<string | undefined>>;
  configureServer: (server: unknown) => void;
};

function handler<T>(hook: Hook<T>): T {
  return typeof hook === 'object' && hook !== null && 'handler' in hook ? hook.handler : hook;
}

function scanWithLayout(filePath: string): PageScanResult {
  return { pages: [], layouts: [{ directory: '', filePath }], namedLayouts: [] };
}

function pendingScan() {
  let resolve!: (scan: PageScanResult) => void;
  const promise = new Promise<PageScanResult>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('shared Pages plugin scan lifecycle', () => {
  let root: string;
  let pagesDir: string;

  beforeEach(async () => {
    vi.mocked(scanPages).mockReset();
    root = normalizePath(await mkdtemp(join(tmpdir(), 'void-pages-plugin-')));
    pagesDir = join(root, 'pages');
    await mkdir(pagesDir);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function setup() {
    return createPagesPlugin(pagesDir, {
      name: 'test:pages',
      generateRenderer(scan) {
        return JSON.stringify(scan.layouts);
      },
      client: { runtime: 'test-runtime', start: 'startTestPages' },
      config() {},
    }) as unknown as PagesPluginHooks;
  }

  it('shares a pending scan between buildStart and simultaneous lazy module loads', async () => {
    const pending = pendingScan();
    vi.mocked(scanPages).mockReturnValueOnce(pending.promise);
    const plugin = setup();
    plugin.config({}, { command: 'serve' });

    const build = handler(plugin.buildStart)();
    const renderer = handler(plugin.load)('\0virtual:void-pages-renderer');
    const client = handler(plugin.load)('\0virtual:void-pages-client');
    expect(scanPages).toHaveBeenCalledExactlyOnceWith(root, {
      pagesDir: normalizePath(pagesDir),
      environment: 'dev',
    });

    pending.resolve(scanWithLayout('layout.tsx'));
    await build;
    await expect(renderer).resolves.toContain('layout.tsx');
    await expect(client).resolves.toContain('layout.tsx');
    expect(scanPages).toHaveBeenCalledTimes(1);
  });

  it('waits for a watcher rescan before serving either dev module', async () => {
    vi.mocked(scanPages).mockResolvedValueOnce(scanWithLayout('before.tsx'));
    const plugin = setup();
    plugin.config({}, { command: 'serve' });
    await handler(plugin.buildStart)();

    const events = new Map<string, (path: string) => Promise<void>>();
    plugin.configureServer({
      watcher: {
        options: {},
        on(event: string, callback: (path: string) => Promise<void>) {
          return events.set(event, callback);
        },
        close: async () => {},
      },
      environments: {},
      config: { root, server: { watch: null }, logger: { error: vi.fn() } },
    });
    const pending = pendingScan();
    vi.mocked(scanPages).mockReturnValueOnce(pending.promise);
    const change = events.get('add')!(join(pagesDir, 'added.tsx'));
    const renderer = handler(plugin.load)('\0virtual:void-pages-renderer');
    const client = handler(plugin.load)('\0virtual:void-pages-client');

    pending.resolve(scanWithLayout('after.tsx'));
    await change;
    await expect(renderer).resolves.toContain('after.tsx');
    await expect(client).resolves.toContain('after.tsx');
    expect(scanPages).toHaveBeenCalledTimes(2);
  });

  it('reloads open tabs only when a saved page adds or removes clientProps', async () => {
    const scanned = (clientProps: boolean): PageScanResult => ({
      ...scanWithLayout('layout.tsx'),
      pages: [
        {
          componentPath: 'index.tsx',
          island: false,
          clientProps,
        } as PageScanResult['pages'][number],
      ],
    });
    vi.mocked(scanPages).mockResolvedValueOnce(scanned(true));
    const plugin = setup();
    plugin.config({}, { command: 'serve' });
    await handler(plugin.buildStart)();
    const events = new Map<string, (path: string) => Promise<void>>();
    const send = vi.fn();
    plugin.configureServer({
      watcher: {
        options: {},
        on(event: string, callback: (path: string) => Promise<void>) {
          return events.set(event, callback);
        },
        close: async () => {},
      },
      environments: { client: { hot: { send }, moduleGraph: { getModuleById: () => undefined } } },
      config: { root, server: { watch: null }, logger: { error: vi.fn() } },
    });
    const file = join(pagesDir, 'index.tsx');
    const save = async (source: string) => {
      await writeFile(file, source);
      return events.get('change')!(file);
    };

    // An edit that keeps the export is the page's hot update to apply.
    await save('export const clientProps = () => ({ edited: true });\nexport default () => null;');
    // A half-typed save leaves the last scan alone, and Vite shows the syntax error.
    await save('export const clientProps = () => ({\nexport default () => null;');
    expect(send).not.toHaveBeenCalled();
    expect(scanPages).toHaveBeenCalledTimes(1);

    vi.mocked(scanPages).mockResolvedValueOnce(scanned(false));
    await save('export default () => null;');
    expect(scanPages).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'full-reload' });

    // The rescan recorded that the export is gone.
    await save('export default () => <main />;');
    expect(scanPages).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledOnce();
  });

  it('propagates build scan errors and allows a later lazy load to retry', async () => {
    const failure = new Error('Invalid page layout');
    vi.mocked(scanPages).mockRejectedValueOnce(failure);
    const plugin = setup();
    plugin.config({}, { command: 'build' });
    await expect(handler(plugin.buildStart)()).rejects.toBe(failure);

    vi.mocked(scanPages).mockResolvedValueOnce(scanWithLayout('recovered.tsx'));
    await expect(handler(plugin.load)('\0virtual:void-pages-renderer')).resolves.toContain(
      'recovered.tsx',
    );
    expect(scanPages).toHaveBeenLastCalledWith(root, {
      pagesDir: normalizePath(pagesDir),
      environment: 'prod',
    });
    expect(scanPages).toHaveBeenCalledTimes(2);
  });

  it('drops a previous scan when the pages directory is removed', async () => {
    vi.mocked(scanPages).mockResolvedValueOnce(scanWithLayout('removed.tsx'));
    const plugin = setup();
    await handler(plugin.buildStart)();
    await rm(pagesDir, { recursive: true });
    await handler(plugin.buildStart)();

    await expect(handler(plugin.load)('\0virtual:void-pages-client')).resolves.toBe('');
    await expect(handler(plugin.load)('\0virtual:void-pages-renderer')).resolves.not.toContain(
      'removed.tsx',
    );
    expect(scanPages).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'rewrites, behind the redirects the server checks first',
      `{
        redirects: { '/~admin': '/about', 'https://other.test/old': '/' },
        rewrites: { '/~:username': '/people/:username', 'https://app.test/+:team': '/teams/:team' },
        fallbacks: { '/*': '/index.html' },
      }`,
      [
        { source: '/~admin', destination: null },
        { source: '/old', destination: null, host: 'other.test' },
        { source: '/~:username', destination: '/people/:username' },
        { source: '/+:team', destination: '/teams/:team', host: 'app.test' },
      ],
    ],
    ['no rules without rewrites', `{ redirects: { '/old': '/new' } }`, []],
  ])('sends the client entry and renderer %s', async (_case, routing, expected) => {
    await writeFile(join(root, 'void.config.ts'), `export default { routing: ${routing} };\n`);
    vi.mocked(scanPages).mockResolvedValueOnce(scanWithLayout('layout.tsx'));
    const plugin = createPagesPlugin(pagesDir, {
      name: 'test:pages',
      generateRenderer: () => 'renderer',
      client: { runtime: 'test-runtime', start: 'startTestPages' },
      config() {},
    }) as unknown as PagesPluginHooks;
    plugin.config({}, { command: 'serve' });

    const client = await handler(plugin.load)('\0virtual:void-pages-client');
    const renderer = await handler(plugin.load)('\0virtual:void-pages-renderer');

    // Both register the manifest matcher with the same rules for matchPage().
    const registration = [
      'import { registerPageMatcher as __voidRegisterPageMatcher } from "void/pages-client";',
      `__voidRegisterPageMatcher(__voidMatchRoute, ${JSON.stringify(expected)});`,
    ].join('\n');
    expect(client?.startsWith(`${registration}\n`)).toBe(true);
    expect(client).toContain(`  routingRules: ${JSON.stringify(expected)},`);
    expect(renderer).toBe(`${registration}\nrenderer`);
  });

  it("starts the adapter's runtime with the router options of its plugin", async () => {
    vi.mocked(scanPages).mockResolvedValueOnce(scanWithLayout('layout.tsx'));
    const plugin = createPagesPlugin(pagesDir, {
      name: 'test:pages',
      generateRenderer: () => 'renderer',
      client: {
        runtime: '@void/test/pages-client',
        start: 'startTestPages',
        options: {
          viewTransitions: true,
          scrollRestoration: false,
          prefetch: { defaultStrategy: 'hover', hoverDelay: 10, cacheFor: '5s' },
        },
        imports: 'import setupApp from "/src/app.ts";',
        config: 'appSetup: setupApp,',
      },
      config() {},
    }) as unknown as PagesPluginHooks;
    plugin.config({}, { command: 'serve' });

    const client = await handler(plugin.load)('\0virtual:void-pages-client');

    expect(client).toContain('import { startTestPages } from "@void/test/pages-client";');
    expect(client).toContain('import setupApp from "/src/app.ts";');
    expect(client).toContain('const { router } = await startTestPages({');
    for (const line of [
      'staticPageData: false,',
      'viewTransitions: true,',
      'scrollRestoration: false,',
      'prefetchHoverDelay: 10,',
      'prefetchDefaultCacheFor: parseCacheFor("5s"),',
      'prefetchDefaultStrategy: "hover",',
      'appSetup: setupApp,',
    ]) {
      expect(client).toContain(`\n  ${line}\n`);
    }
    expect(client).toContain('export { router };');
  });
});

describe('shared Pages plugin dev dependencies', () => {
  let root: string;

  beforeEach(async () => {
    root = normalizePath(await mkdtemp(join(tmpdir(), 'void-pages-plugin-')));
    await mkdir(join(root, 'pages'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function setup(adapterConfig: () => import('vite').UserConfig | void) {
    return createPagesPlugin(join(root, 'pages'), {
      name: 'test:pages',
      generateRenderer: () => '',
      client: { runtime: 'test-runtime', start: 'startTestPages' },
      config: adapterConfig,
    }) as unknown as PagesPluginHooks;
  }

  it("prebundles the pages client's devalue import with the adapter's dev config", () => {
    const plugin = setup(() => ({
      optimizeDeps: { include: ['react'] },
      environments: { client: { optimizeDeps: { include: ['react-dom/client'] } } },
    }));

    expect(plugin.config({}, { command: 'serve' })).toEqual({
      optimizeDeps: { include: ['react'] },
      environments: {
        client: { optimizeDeps: { include: ['react-dom/client', 'void > devalue'] } },
      },
    });
    expect(setup(() => {}).config({}, { command: 'serve' })).toEqual({
      environments: { client: { optimizeDeps: { include: ['void > devalue'] } } },
    });
  });

  it('leaves build config to the adapter', () => {
    const plugin = setup(() => ({ optimizeDeps: { include: ['react'] } }));

    expect(plugin.config({}, { command: 'build' })).toEqual(
      expect.not.objectContaining({ environments: expect.anything() }),
    );
  });
});

describe('resolvePrefetchConfig', () => {
  it('leaves Links without a prefetch prop off by default', () => {
    expect(resolvePrefetchConfig(undefined)).toEqual({
      defaultStrategy: false,
      hoverDelay: 75,
      cacheFor: '30s',
    });
  });

  it.each([true, 'visible', ['hover', 'click'], []] as const)(
    'accepts defaultStrategy %j',
    (defaultStrategy) => {
      expect(resolvePrefetchConfig({ defaultStrategy }).defaultStrategy).toEqual(defaultStrategy);
    },
  );

  it.each(['hovr', ['hover', 'never'], 1])('rejects defaultStrategy %j', (defaultStrategy) => {
    expect(() => resolvePrefetchConfig({ defaultStrategy: defaultStrategy as never })).toThrow(
      /prefetch\.defaultStrategy: Invalid prefetch strategy/,
    );
  });
});

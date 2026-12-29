import { describe, expect, it, vi } from 'vite-plus/test';
import { Buffer } from '../../src/cli/node-buffer.ts';
import {
  appendInlineQuery,
  DEV_CSS_ASSET_ENDPOINT,
  DEV_CSS_ASSET_MODULE_ID,
  extractInlineCss,
  normalizeDevCssUrl,
  pagesDevCssAssetsPlugin,
} from '../../src/pages/dev-css-assets.ts';

type Middleware = (
  req: {
    headers: Record<string, string | undefined>;
    method?: string;
    url?: string;
  },
  res: {
    end(chunk?: string): void;
    setHeader(name: string, value: string): void;
    statusCode: number;
  },
  next: () => void,
) => void | Promise<void>;

function createMiddleware(): Middleware {
  let middleware: Middleware | undefined;
  const [plugin] = pagesDevCssAssetsPlugin('/root', 'secret');
  const configureServer = plugin.configureServer as (server: unknown) => void;
  configureServer({
    config: { logger: { warn() {}, warnOnce() {} } },
    environments: { client: {} },
    middlewares: {
      use(fn: Middleware) {
        middleware = fn;
      },
    },
  });
  if (!middleware) {
    throw new Error('Expected middleware to be registered.');
  }
  return middleware;
}

function createConfiguredPlugin(address = '::', resolvedLocalUrl?: string) {
  const [plugin] = pagesDevCssAssetsPlugin('/root', 'secret');
  const configureServer = plugin.configureServer as (server: unknown) => void;
  configureServer({
    config: {
      logger: { warn() {}, warnOnce() {} },
      server: {},
    },
    environments: { client: {} },
    httpServer: {
      address: () => ({ address, port: 6199 }),
    },
    middlewares: {
      use() {},
    },
    resolvedUrls: resolvedLocalUrl ? { local: [resolvedLocalUrl] } : undefined,
  });
  return plugin;
}

function loadDevAssetModule(plugin: ReturnType<typeof createConfiguredPlugin>): string {
  const load = plugin.load as (this: unknown, id: string) => string;
  return load.call({}, `\0${DEV_CSS_ASSET_MODULE_ID}`);
}

type DevAssetModule = {
  getVoidPagesDevCss(
    request: Request,
    env: { ASSETS?: { fetch(request: Request): Promise<Response> } },
    payload: unknown,
  ): Promise<Array<{ css: string; id: string; url: string }>>;
};

async function importDevAssetModule(
  plugin: ReturnType<typeof createConfiguredPlugin>,
): Promise<DevAssetModule> {
  const code = loadDevAssetModule(plugin);
  const encoded = Buffer.from(`${code}\n//# sourceURL=void-pages-dev-assets-test.mjs`).toString(
    'base64',
  );
  return import(`data:text/javascript;base64,${encoded}`) as Promise<DevAssetModule>;
}

function createResponse() {
  return {
    body: '',
    headers: new Map<string, string>(),
    statusCode: 200,
    end(chunk = '') {
      this.body += chunk;
    },
    setHeader(name: string, value: string) {
      this.headers.set(name.toLowerCase(), value);
    },
  };
}

async function postCollector(
  middleware: Middleware,
  body: unknown,
): Promise<ReturnType<typeof createResponse>> {
  const response = createResponse();
  const payload = Buffer.from(JSON.stringify(body));
  await middleware(
    {
      async *[Symbol.asyncIterator]() {
        yield payload;
      },
      headers: {
        authorization: 'Bearer secret',
        'x-void-dev-asset-request': 'pages-css',
      },
      method: 'POST',
      url: DEV_CSS_ASSET_ENDPOINT,
    } as never,
    response,
    () => {
      throw new Error('Unexpected next() call.');
    },
  );
  return response;
}

type FakeModuleNode = {
  id: string;
  url: string;
  transformResult: { code: string } | null;
};

/**
 * A client environment that serves modules like Vite: `transformRequest` stores the served
 * code on the module node, and editing a file invalidates the module and notifies the watcher.
 */
function createCollector({
  modules,
  transforms = {},
  base = '/',
}: {
  /** Served (post import analysis) code by module URL. */
  modules: Record<string, { id: string; code?: string }>;
  /** Transform output for requests that have no module node, such as `?inline`. */
  transforms?: Record<string, string>;
  base?: string;
}) {
  let middleware: Middleware | undefined;
  const transformCalls: Array<string> = [];
  const warnings: Array<string> = [];
  const watchers = new Map<string, Array<(file: string) => void>>();
  const sources = new Map<string, string>();
  const nodes = new Map<string, FakeModuleNode>();
  for (const [url, { id, code = '' }] of Object.entries(modules)) {
    sources.set(url, code);
    nodes.set(url, { id, url, transformResult: null });
  }
  const nodeForRequest = (url: string) =>
    nodes.get(url) ?? nodes.get(url.replace(/^\0/, '/@id/__x00__'));

  const [plugin] = pagesDevCssAssetsPlugin('/root', 'secret');
  const configureServer = plugin.configureServer as (server: unknown) => void;
  configureServer({
    config: {
      base,
      logger: {
        warn() {},
        warnOnce(message: string) {
          warnings.push(message);
        },
      },
      server: {},
    },
    environments: {
      client: {
        moduleGraph: {
          getModuleByUrl: async (url: string) => nodes.get(url),
        },
        transformRequest: async (url: string) => {
          transformCalls.push(url);
          const node = nodeForRequest(url);
          if (!node) {
            return { code: transforms[url] ?? '' };
          }
          node.transformResult ??= { code: sources.get(node.url) ?? '' };
          return node.transformResult;
        },
      },
    },
    middlewares: {
      use(fn: Middleware) {
        middleware = fn;
      },
    },
    watcher: {
      options: {},
      on(event: string, listener: (file: string) => void) {
        watchers.set(event, [...(watchers.get(event) ?? []), listener]);
      },
    },
  });
  return {
    transformCalls,
    warnings,
    /** Changes a file on disk: Vite invalidates its module and the watcher reports it. */
    edit(url: string, code: string) {
      sources.set(url, code);
      const node = nodes.get(url);
      if (node) {
        node.transformResult = null;
      }
      for (const listener of watchers.get('change') ?? []) {
        listener(`/root${url}`);
      }
    },
    async collect(rootPhases: Array<Array<string>>): Promise<{ assets: unknown }> {
      const response = await postCollector(middleware!, { rootPhases });
      return JSON.parse(response.body) as { assets: unknown };
    },
  };
}

describe('pages dev CSS assets', () => {
  it('preserves existing Vite client URLs during normalization', () => {
    expect(normalizeDevCssUrl('/@fs/Users/me/app/src/page.css', '/Users/me/app')).toBe(
      '/@fs/Users/me/app/src/page.css',
    );
    expect(normalizeDevCssUrl('/src/page.css?used', '/Users/me/app')).toBe('/src/page.css?used');
    expect(normalizeDevCssUrl('/pages/index.vue', '/Users/me/app')).toBe('/pages/index.vue');
    expect(normalizeDevCssUrl('/@vite/client', '/Users/me/app')).toBe('/@vite/client');
    expect(normalizeDevCssUrl('/@react-refresh', '/Users/me/app')).toBe('/@react-refresh');
  });

  it('normalizes filesystem ids under the project root to Vite root URLs', () => {
    expect(normalizeDevCssUrl('../shared/Chart.tsx', '/Users/me/app')).toBe(
      '/@fs/Users/me/shared/Chart.tsx',
    );
    expect(normalizeDevCssUrl('/Users/me/app/src/page.css', '/Users/me/app')).toBe('/src/page.css');
    expect(normalizeDevCssUrl('/Users/me/shared/page.css', '/Users/me/app')).toBe(
      '/@fs/Users/me/shared/page.css',
    );
  });

  it('uses Vite filesystem URLs for modules outside a Windows project', () => {
    expect(normalizeDevCssUrl('../shared/Chart.tsx', 'D:/work/app')).toBe(
      '/@fs/D:/work/shared/Chart.tsx',
    );
    expect(normalizeDevCssUrl('C:/shared/chart.css?inline#x', 'D:/work/app')).toBe(
      '/@fs/C:/shared/chart.css?inline#x',
    );
    expect(normalizeDevCssUrl('D:/work/app/src/page.css', 'D:/work/app')).toBe('/src/page.css');
  });

  it('appends inline without dropping existing query or hash', () => {
    expect(appendInlineQuery('/src/page.vue?vue&type=style&index=0.css#x')).toBe(
      '/src/page.vue?vue=&type=style&index=0.css&inline=#x',
    );
  });

  it('does not duplicate inline query', () => {
    expect(appendInlineQuery('/src/app.css?inline')).toBe('/src/app.css?inline');
  });

  it('extracts Vite inline CSS default exports', () => {
    expect(extractInlineCss('export default ".button{color:red}"')).toBe('.button{color:red}');
  });

  it('extracts Vite __vite__css assignments', () => {
    expect(
      extractInlineCss('const __vite__css = "body{margin:0}"\nexport default __vite__css'),
    ).toBe('body{margin:0}');
  });

  it('ignores CSS and style IDs mentioned only in comments or other strings', () => {
    const code = `// export default "wrong"
const note = "__vite__css = 'wrong'";
const __vite__id = "/root/real.css";
const __vite__css = ".real{}";
export default __vite__css;`;
    expect(extractInlineCss(code)).toBe('.real{}');
  });

  it('reads escaped CSS from JavaScript string literals', () => {
    expect(extractInlineCss(`export default '.quote{content:"it\\'s"}'`)).toBe(
      '.quote{content:"it\'s"}',
    );
  });

  it('rejects arbitrary inline CSS JavaScript', () => {
    expect(() => extractInlineCss('export default getCss()')).toThrow(/Unable to extract/);
  });

  it('rejects the token-bearing virtual module in the client environment', () => {
    const [plugin] = pagesDevCssAssetsPlugin('/root', 'secret');
    const resolveId = plugin.resolveId as (
      this: unknown,
      source: string,
      importer?: string,
      options?: unknown,
    ) => unknown;

    expect(() =>
      resolveId.call(
        { environment: { name: 'client' } },
        DEV_CSS_ASSET_MODULE_ID,
        undefined,
        {} as never,
      ),
    ).toThrow('server-only');
  });

  it('blocks direct client requests for the token-bearing virtual module', async () => {
    const middleware = createMiddleware();
    const response = createResponse();

    await middleware(
      { headers: {}, method: 'GET', url: `/@id/__x00__${DEV_CSS_ASSET_MODULE_ID}` },
      response,
      () => {
        throw new Error('Unexpected next() call.');
      },
    );

    expect(response.statusCode).toBe(404);
    expect(response.body).toBe('Not Found');
  });

  it('rejects dev asset endpoint requests with an invalid bearer token', async () => {
    const middleware = createMiddleware();
    const response = createResponse();

    await middleware(
      {
        headers: {
          authorization: 'Bearer wrong',
          'x-void-dev-asset-request': 'pages-css',
        },
        method: 'POST',
        url: DEV_CSS_ASSET_ENDPOINT,
      },
      response,
      () => {
        throw new Error('Unexpected next() call.');
      },
    );

    expect(response.statusCode).toBe(401);
    expect(response.body).toBe('Unauthorized');
  });

  it('uses the internal Vite origin before the ASSETS binding in dev', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const originalFetch = globalThis.fetch;
    const plugin = createConfiguredPlugin();
    const mod = await importDevAssetModule(plugin);
    const expectedAssets = [{ url: '/src/page.css', id: '/root/src/page.css', css: '.page{}' }];
    const assetsFetch = vi.fn(async () => {
      throw new Error('ASSETS should not handle the dev CSS endpoint when internal fetch works.');
    });
    const globalFetch = vi.fn(async (request: Request) => {
      expect(request.url).toBe('http://127.0.0.1:6199/__void/dev/pages-css');
      expect(request.signal.aborted).toBe(false);
      return Response.json({ assets: expectedAssets });
    });
    globalThis.fetch = globalFetch as typeof fetch;

    try {
      const resultPromise = mod.getVoidPagesDevCss(
        new Request('https://app.local/dashboard'),
        {
          ASSETS: { fetch: assetsFetch },
        },
        { kind: 'pages', componentId: '/dashboard', rootPhases: [['/src/page.ts']] },
      );

      await expect(resultPromise).resolves.toEqual(expectedAssets);
      expect(globalFetch).toHaveBeenCalledTimes(1);
      expect(assetsFetch).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
      warn.mockRestore();
    }
  });

  it('falls back when the internal endpoint returns malformed CSS assets', async () => {
    const mod = await importDevAssetModule(createConfiguredPlugin());
    const assets = [{ url: '/src/page.css', css: '.page{}' }];
    const fallbackFetch = vi.fn(async () => Response.json({ assets }));
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ assets: [{ url: '/src/page.css', css: null }] }));

    try {
      await expect(
        mod.getVoidPagesDevCss(
          new Request('https://app.local/dashboard'),
          { ASSETS: { fetch: fallbackFetch } },
          { kind: 'pages', componentId: '/dashboard', rootPhases: [['/src/page.ts']] },
        ),
      ).resolves.toEqual(assets);
      expect(fallbackFetch).toHaveBeenCalledOnce();
    } finally {
      fetch.mockRestore();
    }
  });

  it('uses a fresh abort signal for fallback attempts', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const originalFetch = globalThis.fetch;
    const plugin = createConfiguredPlugin();
    const mod = await importDevAssetModule(plugin);
    const expectedAssets = [{ url: '/src/page.css', id: '/root/src/page.css', css: '.page{}' }];
    const globalFetch = vi.fn(
      (request: Request) =>
        new Promise<Response>((_, reject) => {
          request.signal.addEventListener(
            'abort',
            () => reject(new DOMException('The operation was aborted', 'AbortError')),
            { once: true },
          );
        }),
    );
    const assetsFetch = vi.fn(async (request: Request) => {
      expect(request.url).toBe('https://app.local/__void/dev/pages-css');
      expect(request.signal.aborted).toBe(false);
      return Response.json({ assets: expectedAssets });
    });
    globalThis.fetch = globalFetch as typeof fetch;

    try {
      const resultPromise = mod.getVoidPagesDevCss(
        new Request('https://app.local/dashboard'),
        { ASSETS: { fetch: assetsFetch } },
        { kind: 'pages', componentId: '/dashboard', rootPhases: [['/src/page.ts']] },
      );

      await vi.advanceTimersByTimeAsync(1500);

      await expect(resultPromise).resolves.toEqual(expectedAssets);
      expect(globalFetch).toHaveBeenCalledTimes(1);
      expect(assetsFetch).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('prefers concrete bound IPv6 loopback over ambiguous localhost display URLs', () => {
    const plugin = createConfiguredPlugin('::1', 'http://localhost:6199/');
    const code = loadDevAssetModule(plugin);

    expect(code).toContain('const INTERNAL_ORIGIN = "http://[::1]:6199"');
    expect(code).not.toContain('const INTERNAL_ORIGIN = "http://localhost:6199"');
  });

  it('collects CSS through static imports in served code and ignores dynamic imports', async () => {
    const collector = createCollector({
      modules: {
        '/src/page.ts': {
          id: '/root/src/page.ts',
          code: 'import "/src/component.ts"; import("/src/dynamic.css");',
        },
        '/src/component.ts': { id: '/root/src/component.ts', code: 'import "/src/static.css";' },
        '/src/static.css': {
          id: '/root/wrong.css',
          code:
            '// const __vite__id = "/root/comment.css"\n' +
            `const note = '__vite__id = "/root/string.css"';\n` +
            'const __vite__id = "/root/src/static.css"\nconst __vite__css = ".static{}"',
        },
        '/src/dynamic.css': {
          id: '/root/src/dynamic.css',
          code: 'const __vite__id = "/root/src/dynamic.css"\nconst __vite__css = ".dynamic{}"',
        },
      },
    });

    const body = await collector.collect([['/src/page.ts']]);

    expect(body.assets).toEqual([
      { url: '/src/static.css', id: '/root/src/static.css', css: '.static{}' },
    ]);
    expect(collector.transformCalls).not.toContain('/src/dynamic.css');
  });

  it('follows imports and re-exports in source order', async () => {
    const css = (name: string) => ({
      id: `/root/src/${name}.css`,
      code: `const __vite__css = ".${name}{}"`,
    });
    const collector = createCollector({
      modules: {
        '/src/page.vue': {
          id: '/root/src/page.vue',
          code: `import '/src/first.css';
            export * from '/src/second.js';
            import('/src/lazy.css');
            export { value } from '/src/third.js';
            export {} from '/src/fourth.js';
            import '/src/last.css';`,
        },
        '/src/second.js': { id: '/root/src/second.js', code: 'import "/src/second.css";' },
        '/src/third.js': { id: '/root/src/third.js', code: 'import "/src/third.css";' },
        '/src/fourth.js': { id: '/root/src/fourth.js', code: 'import "/src/fourth.css";' },
        '/src/first.css': css('first'),
        '/src/second.css': css('second'),
        '/src/third.css': css('third'),
        '/src/fourth.css': css('fourth'),
        '/src/lazy.css': css('lazy'),
        '/src/last.css': css('last'),
      },
    });

    const body = (await collector.collect([['/src/page.vue']])) as {
      assets: Array<{ url: string }>;
    };

    expect(body.assets.map((asset) => asset.url)).toEqual([
      '/src/first.css',
      '/src/second.css',
      '/src/third.css',
      '/src/fourth.css',
      '/src/last.css',
    ]);
  });

  it('reads served import URLs without base, HMR timestamps or the import query', async () => {
    const collector = createCollector({
      base: '/app/',
      modules: {
        '/src/page.ts': {
          id: '/root/src/page.ts',
          code:
            'import { createHotContext as __vite__createHotContext } from "/app/@vite/client";' +
            'import "/app/src/component.ts?t=1700000000000";' +
            'import data from "/app/src/data.json?import";' +
            'import "https://cdn.example.com/widget.js";' +
            'import "/app/src/page.css?t=1700000000000";',
        },
        '/src/component.ts': { id: '/root/src/component.ts' },
        '/src/data.json': { id: '/root/src/data.json', code: 'export default {}' },
        '/src/page.css': { id: '/root/src/page.css', code: 'const __vite__css = ".page{}"' },
      },
    });

    const body = await collector.collect([['/src/page.ts']]);

    expect(body.assets).toEqual([
      { url: '/src/page.css', id: '/root/src/page.css', css: '.page{}' },
    ]);
    expect(collector.transformCalls).toEqual([
      '/src/page.ts',
      '/src/component.ts',
      '/src/data.json',
      '/src/page.css',
    ]);
    expect(collector.warnings).toEqual([]);
  });

  it('reuses collected CSS until a module it read is transformed again', async () => {
    const collector = createCollector({
      modules: {
        '/src/page.ts': { id: '/root/src/page.ts', code: 'import "/src/component.ts";' },
        '/src/component.ts': { id: '/root/src/component.ts', code: 'import "/src/page.css";' },
        '/src/page.css': {
          id: '/root/src/page.css',
          code: 'const __vite__css = ".page{color:red}"',
        },
        '/src/extra.css': { id: '/root/src/extra.css', code: 'const __vite__css = ".extra{}"' },
        '/src/other.ts': { id: '/root/src/other.ts', code: 'import "/src/extra.css";' },
      },
    });
    const red = [{ url: '/src/page.css', id: '/root/src/page.css', css: '.page{color:red}' }];

    expect((await collector.collect([['/src/page.ts']])).assets).toEqual(red);
    const transformCount = collector.transformCalls.length;

    collector.edit('/src/other.ts', 'import "/src/page.css";');
    expect((await collector.collect([['/src/page.ts']])).assets).toEqual(red);
    expect(collector.transformCalls).toHaveLength(transformCount);

    collector.edit('/src/page.css', 'const __vite__css = ".page{color:blue}"');
    expect((await collector.collect([['/src/page.ts']])).assets).toEqual([
      { url: '/src/page.css', id: '/root/src/page.css', css: '.page{color:blue}' },
    ]);

    collector.edit('/src/component.ts', 'import "/src/page.css"; import "/src/extra.css";');
    expect((await collector.collect([['/src/page.ts']])).assets).toEqual([
      { url: '/src/page.css', id: '/root/src/page.css', css: '.page{color:blue}' },
      { url: '/src/extra.css', id: '/root/src/extra.css', css: '.extra{}' },
    ]);
  });

  it('warns once and keeps collecting when a module has no readable served code', async () => {
    const collector = createCollector({
      modules: {
        '/src/broken.ts': { id: '/root/src/broken.ts', code: 'import "/src/hidden.css" +;' },
        '/src/page.ts': { id: '/root/src/page.ts', code: 'import "/src/page.css";' },
        '/src/page.css': { id: '/root/src/page.css', code: 'const __vite__css = ".page{}"' },
      },
    });

    const body = await collector.collect([['/src/broken.ts', '/src/page.ts']]);

    expect(body.assets).toEqual([
      { url: '/src/page.css', id: '/root/src/page.css', css: '.page{}' },
    ]);
    expect(collector.warnings).toEqual([
      '[void] Missing ordered static import metadata for /src/broken.ts; skipping broad dev CSS traversal.',
    ]);
  });

  it('uses Svelte style transform CSS without appending inline', async () => {
    const styleUrl = '/src/page.svelte?svelte&type=style&lang.css';
    const collector = createCollector({
      modules: {
        '/src/page.ts': { id: '/root/src/page.ts', code: `import "${styleUrl}";` },
        [styleUrl]: {
          id: `/root${styleUrl}`,
          code:
            'const __vite__id = "/root/src/page.svelte?svelte&type=style&lang.css"\n' +
            'const __vite__css = ".svelte-page{color:red}"',
        },
      },
      transforms: { [`${styleUrl}&inline=`]: 'export default function Component() {}' },
    });

    const body = await collector.collect([['/src/page.ts']]);

    expect(body.assets).toEqual([
      {
        url: styleUrl,
        id: '/root/src/page.svelte?svelte&type=style&lang.css',
        css: '.svelte-page{color:red}',
      },
    ]);
    expect(collector.transformCalls).not.toContain(`${styleUrl}&inline=`);
  });

  it('unwraps virtual /@id roots before transforming them', async () => {
    const collector = createCollector({
      modules: {
        '/@id/__x00__virtual:void-pages-client': {
          id: '\0virtual:void-pages-client',
          code: 'import "/src/page.css";',
        },
        '/src/page.css': { id: '/root/src/page.css' },
      },
      transforms: { '/src/page.css?inline=': 'export default ".page{}"' },
    });

    const body = await collector.collect([['/@id/__x00__virtual:void-pages-client']]);

    expect(collector.transformCalls[0]).toBe('\0virtual:void-pages-client');
    expect(body.assets).toEqual([
      { url: '/src/page.css', id: '/root/src/page.css', css: '.page{}' },
    ]);
  });

  it('unwraps virtual ids that have no null byte', async () => {
    const collector = createCollector({
      modules: {
        '/src/page.ts': {
          id: '/root/src/page.ts',
          code: 'import "/@id/virtual:void-client-browser:react"; import "/@id/virtual:theme";',
        },
        'virtual:void-client-browser:react': { id: 'virtual:void-client-browser:react' },
        'virtual:theme': { id: 'virtual:theme', code: 'import "/src/theme.css";' },
        '/src/theme.css': { id: '/root/src/theme.css', code: 'const __vite__css = ".theme{}"' },
      },
    });

    const first = await collector.collect([['/src/page.ts']]);
    const second = await collector.collect([['/src/page.ts']]);

    expect(collector.transformCalls).toEqual([
      '/src/page.ts',
      'virtual:void-client-browser:react',
      'virtual:theme',
      '/src/theme.css',
    ]);
    expect(first.assets).toEqual([
      { url: '/src/theme.css', id: '/root/src/theme.css', css: '.theme{}' },
    ]);
    expect(second).toEqual(first);
    expect(collector.warnings).toEqual([]);
  });

  it('collects CSS from optimized dependencies before route overrides', async () => {
    const collector = createCollector({
      modules: {
        '/src/page.ts': {
          id: '/root/src/page.ts',
          code: 'import "/node_modules/.vite/deps/theme.js?v=123"; import "/src/page.css";',
        },
        '/node_modules/.vite/deps/theme.js?v=123': {
          id: '/root/node_modules/.vite/deps/theme.js?v=123',
          code: 'import "/node_modules/theme/site.css"; import("/src/lazy.css");',
        },
        '/node_modules/theme/site.css': { id: '/root/node_modules/theme/site.css' },
        '/src/page.css': { id: '/root/src/page.css' },
      },
      transforms: {
        '/node_modules/theme/site.css?inline=': 'export default ".theme{}"',
        '/src/page.css?inline=': 'export default ".page{}"',
      },
    });

    const body = await collector.collect([['/src/page.ts']]);

    expect(collector.transformCalls).not.toContain('/src/lazy.css');
    expect(body.assets).toEqual([
      {
        url: '/node_modules/theme/site.css',
        id: '/root/node_modules/theme/site.css',
        css: '.theme{}',
      },
      { url: '/src/page.css', id: '/root/src/page.css', css: '.page{}' },
    ]);
  });
});

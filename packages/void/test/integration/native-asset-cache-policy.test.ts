import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { build } from 'vite';
import type { Manifest } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import {
  renderCloudflareStaticEntry,
  stageCloudflareStaticAssets,
} from '../../../deploy-cloudflare/src/index.ts';
import { analyzeApplicationSync } from '../../src/application-analysis.ts';
import {
  GENERATED_ASSET_HEADERS_MARKER,
  resolveAssetWorkerBypass,
} from '../../src/asset-worker-bypass.ts';
import type { AssetWorkerBypassFacts } from '../../src/asset-worker-bypass.ts';
import { planStaticEdgeRouting } from '../../src/cli/deploy-cloudflare-static.ts';
import type { StaticEdgeRouting } from '../../src/cli/deploy-cloudflare-static.ts';
import type { RoutingConfig } from '../../src/config.ts';
import { routingPlugin } from '../../src/plugin-routing.ts';

const runtimeSource = (file: string) => join(import.meta.dirname, '../../src/runtime', file);

/** Facts of a build that qualifies for the asset Worker bypass. */
function bypassFacts(overrides: Partial<AssetWorkerBypassFacts>): AssetWorkerBypassFacts {
  return {
    runWorkerFirst: ['/**'],
    notFoundHandling: 'none',
    base: '/',
    hasUnscopedMiddleware: false,
    authEnabled: false,
    liveEnabled: false,
    alwaysUseHttps: false,
    headerRuleCount: 0,
    redirectRuleCount: 0,
    fallbackRuleCount: 0,
    publicEdgeFiles: false,
    patterns: ['/'],
    assetsDir: 'assets',
    clientAssets: [],
    ...overrides,
  };
}
let directory: string;
let runtime: Miniflare | undefined;
let clientAsset: string;
let cssAsset: string;
let fontAsset: string;
let hostScopedAsset: string;
let removedHeaderAsset: string;
let privateAsset: string;
let customAsset: string;
let uncachedAsset: string;

beforeAll(async () => {
  // Match Vite's native realpath before deriving input paths and manifest keys.
  directory = await realpath(await mkdtemp(join(tmpdir(), 'void-native-asset-policy-')));
  const assets = join(directory, 'client');
  const output = join(directory, 'output');
  const clientRoot = join(directory, 'app');
  const routingOptions = {
    getApplicationAnalysis: (environment: 'dev' | 'prod') =>
      analyzeApplicationSync(clientRoot, { config: {}, environment }),
    isAuthEnabled: () => false,
  };
  await mkdir(clientRoot);
  await writeFile(join(clientRoot, 'package.json'), '{"type":"module"}');
  await writeFile(
    join(clientRoot, 'client.js'),
    `
    import "./client.css";
    import host from "./host scoped.svg?no-inline";
    import removed from "./removed.svg?no-inline";
    window.value = [host, removed];
  `,
  );
  await Promise.all(
    ['host scoped', 'removed'].map(async (name) => {
      await writeFile(join(clientRoot, name + '.svg'), `<svg><title>${name}</title></svg>`);
    }),
  );
  await writeFile(
    join(clientRoot, 'client.css'),
    '@font-face { font-family: test; src: url("./client café.woff2"); } body { color: red; }',
  );
  await writeFile(join(clientRoot, 'client café.woff2'), new Uint8Array(4097));
  await Promise.all(
    ['private', 'custom', 'uncached', 'app-settings'].map(async (file) => {
      await writeFile(join(clientRoot, `${file}.js`), `window.${file.replace('-', '_')} = 1;`);
    }),
  );
  await mkdir(join(clientRoot, 'public'));
  await mkdir(join(clientRoot, 'public/static'));
  await writeFile(
    join(clientRoot, 'public/static/copied-abc12345.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg"/>',
  );
  await writeFile(
    join(clientRoot, 'public/_headers'),
    [
      '/static/uncached-*',
      '  Cache-Control: public, max-age=0, must-revalidate',
      'https://app.test/static/host%20scoped-*',
      '  Cache-Control: public, max-age=0, must-revalidate',
      '  X-Host-Rule: matched',
      '/static/removed-*',
      '  ! Cache-Control',
      '',
    ].join('\n'),
  );
  await build({
    root: clientRoot,
    configFile: false,
    logLevel: 'silent',
    plugins: [
      routingPlugin(clientRoot, routingOptions),
      {
        name: 'explicit-stable-css',
        buildStart() {
          this.emitFile({
            type: 'asset',
            name: 'app.css',
            originalFileName: 'app.css',
            fileName: 'static/app-settings.css',
            source: '.settings { color: blue; }',
          });
        },
      },
    ],
    build: {
      outDir: assets,
      emptyOutDir: true,
      assetsDir: 'static',
      rollupOptions: {
        input: Object.fromEntries(
          ['client', 'private', 'custom', 'uncached', 'app-settings'].map((name) => [
            name,
            join(clientRoot, `${name}.js`),
          ]),
        ),
        output: {
          entryFileNames: (chunk) =>
            chunk.name === 'app-settings' ? 'static/app-settings.js' : 'static/[name]-[hash].js',
          assetFileNames: 'static/[name]-[hash].[ext]',
        },
      },
    },
  });
  const manifest = JSON.parse(await readFile(join(assets, '.vite/manifest.json'), 'utf8'));
  clientAsset = manifest['client.js'].file;
  cssAsset = manifest['client.js'].css[0];
  fontAsset = manifest['client café.woff2'].file;
  hostScopedAsset = manifest['host scoped.svg'].file;
  removedHeaderAsset = manifest['removed.svg'].file;
  privateAsset = manifest['private.js'].file;
  customAsset = manifest['custom.js'].file;
  uncachedAsset = manifest['uncached.js'].file;
  expect(manifest['uncached.js']).not.toHaveProperty('immutableFiles');
  expect(manifest['client.js'].immutableFiles).toContain(clientAsset);
  expect(manifest['app.css'].file).toBe('static/app-settings.css');
  expect(manifest['app.css']).not.toHaveProperty('immutableFiles');
  expect(manifest['app-settings.js'].file).toBe('static/app-settings.js');
  expect(manifest['app-settings.js']).not.toHaveProperty('immutableFiles');
  const stableOutput = join(directory, 'stable-client');
  await build({
    root: clientRoot,
    configFile: false,
    logLevel: 'silent',
    plugins: [routingPlugin(clientRoot, routingOptions)],
    build: {
      outDir: stableOutput,
      assetsDir: 'static',
      rollupOptions: {
        input: join(clientRoot, 'client.js'),
        output: {
          entryFileNames: 'static/[name]-settings.js',
          assetFileNames: 'static/[name]-settings.[ext]',
        },
      },
    },
  });
  const stableManifest = JSON.parse(
    await readFile(join(stableOutput, '.vite/manifest.json'), 'utf8'),
  ) as Manifest;
  // A single-input build can use a synthetic manifest key. Verify the emitted
  // entry and its stable filenames rather than assuming its source-path key.
  const stableEntries = Object.values(stableManifest).filter((entry) => entry.isEntry);
  expect(stableEntries).toHaveLength(1);
  const [stableEntry] = stableEntries;
  expect(stableEntry).toMatchObject({
    file: 'static/client-settings.js',
    css: ['static/client-settings.css'],
  });
  expect(stableEntry).not.toHaveProperty('immutableFiles');
  await Promise.all(
    [stableEntry.file, ...stableEntry.css!].map(async (file) => {
      await writeFile(join(assets, file), await readFile(join(stableOutput, file)));
    }),
  );
  await writeFile(
    join(assets, '.vite/manifest.json'),
    JSON.stringify({ ...manifest, stable: stableEntry }),
  );
  await mkdir(join(assets, 'api'));
  await writeFile(join(assets, 'api/data.json'), '{"static":"api"}');
  await mkdir(join(assets, 'api/files'));
  await writeFile(join(assets, 'api/files/open.json'), '{"static":"api miss"}');
  await writeFile(join(assets, 'api/files/hidden.json'), '{"static":"hidden"}');
  await writeFile(join(assets, 'api/files/hidden-empty.json'), '{"static":"hidden empty"}');
  await writeFile(join(assets, 'api/files/probe.json'), '{"static":"probe"}');
  await writeFile(join(assets, 'api/files/clone.json'), '{"static":"clone"}');
  await writeFile(join(assets, 'api/files/compressed.json'), '{"static":"compressed"}');
  await writeFile(join(assets, 'api/files/clone-original.json'), '{"static":"clone original"}');
  await writeFile(join(assets, 'api/files/pipe.json'), '{"static":"pipe"}');
  await writeFile(join(assets, 'rewrite-miss'), 'rewrite asset');
  await mkdir(join(assets, 'files'));
  await writeFile(join(assets, 'files/open.json'), '{"static":"open"}');
  await mkdir(join(assets, 'static'), { recursive: true });
  await Promise.all(
    ['app-settings.json', 'client.js', 'page-abcdefgh.html'].map(async (file) => {
      await writeFile(
        join(assets, 'static', file),
        file.endsWith('.html') ? '<html>asset</html>' : 'export const value = 1;',
      );
    }),
  );
  await appendFile(
    join(assets, '_headers'),
    `/${privateAsset}\n  Cache-Control: private, no-store\n/${customAsset}\n  Cache-Control: public, max-age=120\n`,
  );
  const entry = join(directory, 'worker.ts');
  await writeFile(
    entry,
    `
    import { Hono } from ${JSON.stringify(fileURLToPath(import.meta.resolve('hono')))};
    import { compress } from 'hono/compress';
    import { createPagesFallback, createSsrFallback, createAssetNotFound } from ${JSON.stringify(runtimeSource('routing/pages.ts'))};
    import { applyAssetCachePolicy, createAssetFallback } from ${JSON.stringify(runtimeSource('routing/worker.ts'))};
    import { createRoutingRuntime } from ${JSON.stringify(runtimeSource('routing/index.ts'))};
    import { createErrorRenderer } from ${JSON.stringify(runtimeSource('routing/errors.ts'))};
    const apps = {};
    for (const mode of ['pages', 'ssr', 'static', 'headers', 'compressed']) {
      const pages = mode === 'pages' || mode === 'compressed';
      const app = new Hono();
      const routing = createRoutingRuntime(app, {});
      app.use(routing.contextMiddleware);
      app.use(routing.routingMiddleware([{
        source: '/stylesheet.css',
        destination: '/' + ${JSON.stringify(cssAsset)},
        status: 200,
      }]));
      if (mode === 'headers') {
        app.use(routing.headerMiddleware([
          { pattern: '/static/*.js', headers: [
            ['Cache-Control', 'public, max-age=31536000, immutable'],
            ['X-Void-Header', 'configured'],
          ] },
          { pattern: '/static/*.css', headers: [
            ['Cache-Control', 'public, max-age=75'],
            ['X-Void-Header', 'configured'],
          ] },
        ]));
        app.get('/health', (c) => c.text('healthy', 200, { 'cache-control': 'private, no-store' }));
      }
      app.notFound(routing.trackNotFound(pages
        ? createPagesFallback({ routing, assetsDir: 'static', errors: createErrorRenderer({ projectRoot: '/fixture', homeDir: '/home' }) })
        : mode === 'ssr'
          ? createSsrFallback({ routing, assetsDir: 'static', load: async () => ({ render: () => new Response('document') }), assets: async () => ({ css: '', body: '', preloads: '' }) })
          : createAssetNotFound({ routing, assetsDir: 'static' })));
      if (pages) {
        if (mode === 'compressed') {
          app.use('/api/files/compressed.json', async (c, next) => {
            await next();
            c.res = c.res.clone();
          });
          app.use(compress());
        }
        app.use('/api/files/clone-original.json', async (c, next) => {
          await next();
          await c.res.clone().arrayBuffer();
        });
        app.use('/api/files/pipe.json', async (c, next) => {
          await next();
          c.res = new Response(c.res.body.pipeThrough(new TransformStream()), c.res);
        });
        app.use('/rewrite-miss', async (c, next) => {
          c.res.headers.set('X-Previous-Header', 'present');
          await next();
          c.header('X-Route-Probe', 'configured');
        });
        app.get('/rewrite-miss', (c) => c.rewrite('/api/no-route/missing'));
        app.use('/api/files/clone.json', async (c, next) => {
          await next();
          c.header('X-Route-Probe', 'configured');
          c.res = c.res.clone();
        });
        app.use('/api/files/probe.json', async (c, next) => {
          await c.rewrite('/api/probe');
          await next();
        });
        app.use('/api/files/hidden.json', async (c, next) => {
          await next();
          if (c.res.status === 404) {
            c.res = c.text('Hidden', 404);
          }
        });
        app.use('/api/files/hidden-empty.json', async (c, next) => {
          await next();
          if (c.res.status === 404) {
            c.res = new Response(null, { status: 404, headers: c.res.headers });
            if (c.req.query('encoded')) {
              c.res.headers.set('Content-Encoding', 'gzip');
            }
          }
        });
        app.get('/api/:name', (c) => c.json({ error: 'missing' }, 404));
      }
      apps[mode] = app;
    }
    const outer = createAssetFallback({ assetsDir: 'static' });
    export default { async fetch(request, env, context) {
      const url = new URL(request.url);
      if (url.pathname === '/cache-proof') {
        const key = new Request('https://cache.test/static/client-abcdefgh.js');
        await caches.default.put(key, new Response(new Uint8Array([1, 2, 3]), { headers: { 'cache-control': 'public, max-age=600' } }));
        const original = await caches.default.match(key);
        let immutable = false;
        try { original.headers.set('x-immutable-probe', '1'); } catch { immutable = true; }
        const result = applyAssetCachePolicy(key, original, 'static');
        return Response.json({ immutable, originalContentType: original.headers.get('content-type'), resultContentType: result.headers.get('content-type'), originalPolicy: original.headers.get('cache-control'), resultPolicy: result.headers.get('cache-control'), body: [...new Uint8Array(await result.arrayBuffer())] });
      }
      const mode = url.searchParams.get('mode') ?? 'pages';
      if (mode === 'native' || mode === 'compressed') {
        return outer(request, env, await apps[mode === 'native' ? 'pages' : mode].fetch(request, env, context));
      }
      return mode === 'outer'
        ? outer(request, env, new Response('not found', { status: 404 }))
        : apps[mode].fetch(request, env, context);
    }};
  `,
  );
  await build({
    root: join(import.meta.dirname, '../..'),
    configFile: false,
    logLevel: 'silent',
    resolve: { dedupe: ['hono'] },
    ssr: { noExternal: true },
    build: {
      outDir: output,
      emptyOutDir: true,
      ssr: entry,
      target: 'esnext',
      rollupOptions: {
        external: [/^cloudflare:/, /^node:/],
        output: { entryFileNames: 'worker.mjs', codeSplitting: false },
      },
    },
  });
  runtime = new Miniflare(
    convertV4MiniflareOptions({
      compatibilityDate: '2026-07-01',
      compatibilityFlags: ['nodejs_compat'],
      modules: true,
      modulesRoot: output,
      scriptPath: join(output, 'worker.mjs'),
      assets: {
        directory: assets,
        binding: 'ASSETS',
        run_worker_first: true,
        routerConfig: { has_user_worker: true },
        assetConfig: {
          html_handling: 'none',
          not_found_handling: 'none',
        },
      },
    }),
  );
});

afterAll(async () => {
  await runtime?.dispose();
  if (directory) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe('native asset cache policy in real Workers', () => {
  it.each(['pages', 'ssr', 'static', 'outer'])(
    'normalizes successful native ASSETS responses in %s',
    async (mode) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await runtime!.dispatchFetch(
          `https://app.test/${clientAsset}?mode=${mode}`,
        );
        expect(response.status, response.status === 200 ? undefined : await response.text()).toBe(
          200,
        );
        expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
        expect(response.headers.get('content-type')).toContain('javascript');
        expect(await response.text()).toContain('value');
      }
      const css = await runtime!.dispatchFetch(`https://app.test/${cssAsset}?mode=${mode}`);
      expect(css.status).toBe(200);
      expect(css.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      expect(await css.text()).toContain('color');
    },
  );

  it('caches an encoded font URL and revalidates a copied public file in Pages', async () => {
    expect(fontAsset).toMatch(/^static\/client café-.*\.woff2$/);
    const font = await runtime!.dispatchFetch(`https://app.test/${encodeURI(fontAsset)}`);
    expect(font.status).toBe(200);
    expect(font.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect((await font.arrayBuffer()).byteLength).toBe(4097);

    const copied = await runtime!.dispatchFetch('https://app.test/static/copied-abc12345.svg');
    expect(copied.status).toBe(200);
    expect(copied.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
    await copied.arrayBuffer();
  });

  it('revalidates a stable Pages URL rewritten to a fingerprinted stylesheet', async () => {
    const response = await runtime!.dispatchFetch('https://app.test/stylesheet.css');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
    expect(await response.text()).toContain('color');
  });

  it('preserves a host-scoped cache policy on a fingerprinted asset', async () => {
    const response = await runtime!.dispatchFetch(`https://app.test/${encodeURI(hostScopedAsset)}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('x-host-rule')).toBe('matched');
    expect(response.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
  });

  it('preserves the no-store fallback when _headers removes Cache-Control', async () => {
    const response = await runtime!.dispatchFetch(`https://app.test/${removedHeaderAsset}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it.each(['pages', 'ssr', 'static', 'outer'])(
    'preserves authored privacy, unhashed/HTML defaults and missing files in %s',
    async (mode) => {
      for (const [file, policy] of [
        [privateAsset, 'private, no-store'],
        [customAsset, 'public, max-age=120'],
        [uncachedAsset, 'public, max-age=0, must-revalidate'],
        ['static/app-settings.json', 'public, max-age=0, must-revalidate'],
        ['static/app-settings.js', 'public, max-age=0, must-revalidate'],
        ['static/app-settings.css', 'public, max-age=0, must-revalidate'],
        ['static/client-settings.js', 'public, max-age=0, must-revalidate'],
        ['static/client-settings.css', 'public, max-age=0, must-revalidate'],
        ['static/client.js', 'public, max-age=0, must-revalidate'],
        ['static/page-abcdefgh.html', 'public, max-age=0, must-revalidate'],
      ]) {
        const response = await runtime!.dispatchFetch(`https://app.test/${file}?mode=${mode}`);
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toBe(policy);
      }
      const missing = await runtime!.dispatchFetch(
        `https://app.test/static/missing-abcdefgh.js?mode=${mode}`,
      );
      expect(missing.status).toBe(404);
      expect(missing.headers.get('cache-control') ?? '').not.toContain('immutable');
    },
  );

  it.each(['css', 'javascript'])('uses authored Cache-Control for %s', async (kind) => {
    const file = kind === 'css' ? cssAsset : uncachedAsset;
    const response = await runtime!.dispatchFetch(`https://app.test/${file}?mode=headers`);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe(
      kind === 'css' ? 'public, max-age=75' : 'public, max-age=31536000, immutable',
    );
    expect(response.headers.get('x-void-header')).toBe('configured');
    expect(response.headers.get('content-type')).toContain(
      kind === 'css' ? 'text/css' : 'javascript',
    );
    expect(await response.text()).toContain(kind === 'css' ? 'color' : 'uncached');
  });

  it('applies matching headers to real asset misses and preserves unmatched responses', async () => {
    const missing = await runtime!.dispatchFetch(
      'https://app.test/static/missing-abcdefgh.js?mode=headers',
    );
    expect(missing.status).toBe(404);
    expect(missing.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(missing.headers.get('x-void-header')).toBe('configured');
    await missing.arrayBuffer();

    const unmatched = await runtime!.dispatchFetch('https://app.test/health?mode=headers');
    expect(unmatched.status).toBe(200);
    expect(unmatched.headers.get('cache-control')).toBe('private, no-store');
    expect(unmatched.headers.has('x-void-header')).toBe(false);
    await expect(unmatched.text()).resolves.toBe('healthy');
  });

  it('wraps an immutable Cache API response without mutating its headers or consuming its body', async () => {
    const response = await runtime!.dispatchFetch('https://app.test/cache-proof');
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      immutable: true,
      originalContentType: null,
      resultContentType: 'text/javascript; charset=utf-8',
      originalPolicy: 'public, max-age=600',
      resultPolicy: 'public, max-age=600',
      body: [1, 2, 3],
    });
  });
});

describe('native asset Worker bypass in real Workers', () => {
  let bypassDirectory: string;
  let bypass: Miniflare | undefined;

  beforeAll(async () => {
    bypassDirectory = await mkdtemp(join(tmpdir(), 'void-native-asset-bypass-'));
    const assets = join(bypassDirectory, 'client');
    await mkdir(join(assets, 'static', 'nested'), { recursive: true });
    await Promise.all(
      ['client-abcdefgh.js', 'client.js', 'nested/chunk-abcdefgh.js'].map(async (file) => {
        await writeFile(join(assets, 'static', file), 'export const value = 1;');
      }),
    );
    await writeFile(join(assets, 'favicon.ico'), 'icon');
    const chunks = ['static/client-abcdefgh.js', 'static/nested/chunk-abcdefgh.js'];
    const plan = resolveAssetWorkerBypass(
      bypassFacts({
        assetsDir: 'static',
        publicFiles: ['favicon.ico'],
        clientAssets: chunks.map((file) => ({ file, chunk: true })),
      }),
    )!;
    await writeFile(join(assets, '_headers'), plan.headers!);
    const runWorkerFirst = plan.runWorkerFirst;
    expect(runWorkerFirst).toEqual([
      '/**',
      '!/static/client-abcdefgh.js',
      '!/static/nested/chunk-abcdefgh.js',
      '!/favicon.ico',
    ]);
    bypass = new Miniflare(
      convertV4MiniflareOptions({
        compatibilityDate: '2026-07-01',
        modules: true,
        script: `export default { async fetch(request, env) {
          const asset = await env.ASSETS.fetch(request);
          const response = new Response(asset.body, asset);
          response.headers.set('x-void-worker', '1');
          return response;
        } };`,
        assets: {
          directory: assets,
          binding: 'ASSETS',
          run_worker_first: runWorkerFirst,
          routerConfig: { has_user_worker: true },
          assetConfig: { html_handling: 'none', not_found_handling: 'none' },
        },
      }),
    );
  });

  afterAll(async () => {
    await bypass?.dispose();
    if (bypassDirectory) {
      await rm(bypassDirectory, { recursive: true, force: true });
    }
  });

  it('serves a public file without starting the Worker and keeps normal revalidation', async () => {
    const response = await bypass!.dispatchFetch('https://app.test/favicon.ico');
    expect(await response.text()).toBe('icon');
    expect(response.headers.has('x-void-worker')).toBe(false);
    expect(response.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
  });

  it('serves listed chunks immutable without starting the Worker, even with cookies', async () => {
    for (const path of ['/static/client-abcdefgh.js', '/static/nested/chunk-abcdefgh.js']) {
      const response = await bypass!.dispatchFetch(`https://app.test${path}`, {
        headers: { cookie: '__Secure-better-auth.session_token=abc; _ga=1' },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      expect(response.headers.get('etag')).toBeTruthy();
      expect(response.headers.has('x-void-worker')).toBe(false);
      await response.arrayBuffer();
    }
  });

  it('sends unlisted files and misses in the assets folder to the Worker', async () => {
    const unlisted = await bypass!.dispatchFetch('https://app.test/static/client.js');
    expect(unlisted.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
    expect(unlisted.headers.get('x-void-worker')).toBe('1');
    await unlisted.arrayBuffer();
    for (const path of ['/static/gone-abcdefgh.js', '/static/42', '/static/']) {
      const missing = await bypass!.dispatchFetch(`https://app.test${path}`);
      expect(missing.status, path).toBe(404);
      expect(missing.headers.get('cache-control') ?? '').not.toContain('immutable');
      expect(missing.headers.get('x-void-worker'), path).toBe('1');
      await missing.arrayBuffer();
    }
  });

  it('still sends other paths to the Worker', async () => {
    for (const path of ['/', '/api/x', '/static']) {
      const response = await bypass!.dispatchFetch(`https://app.test${path}`);
      expect(response.headers.get('x-void-worker')).toBe('1');
      await response.arrayBuffer();
    }
  });
});

describe('native static edge Worker routing in real Workers', () => {
  const immutable = 'public, max-age=31536000, immutable';
  let staticDirectory: string;
  let site: Miniflare | undefined;
  let spa: Miniflare | undefined;
  let https: Miniflare | undefined;

  type StaticDeploy = { routing: StaticEdgeRouting; assets: string; output: string };

  /** Stage and bundle a static deploy as `runCloudflareStaticDeploy` does, marking Worker responses. */
  async function deployStaticSite(name: string, routing?: RoutingConfig): Promise<StaticDeploy> {
    const root = join(staticDirectory, name);
    const outputDir = join(root, 'dist');
    await mkdir(join(outputDir, 'assets'), { recursive: true });
    await writeFile(join(outputDir, 'index.html'), '<h1>Home</h1>');
    await writeFile(join(outputDir, 'about.html'), '<h1>About</h1>');
    await writeFile(join(outputDir, '404.html'), '<h1>Not found</h1>');
    await writeFile(join(outputDir, 'llms.txt'), '→ × –');
    await writeFile(join(outputDir, 'assets/guide.md'), '# → × –');
    await writeFile(join(outputDir, 'assets/app-abcdefgh.js'), 'export const value = 1;');
    await writeFile(join(outputDir, 'assets/plain.js'), 'export const value = 2;');
    await writeFile(
      join(outputDir, '_headers'),
      `${GENERATED_ASSET_HEADERS_MARKER}\n/assets/app-abcdefgh.js\n  Cache-Control: ${immutable}\n`,
    );
    const edgeRouting = planStaticEdgeRouting({
      outputDir,
      appType: 'static',
      routing,
      htmlHandling: undefined,
    });
    const assets = join(root, 'assets');
    stageCloudflareStaticAssets({
      sourceDirectory: outputDir,
      destinationDirectory: assets,
      headers: edgeRouting.assetHeaders,
    });
    await writeFile(
      join(root, 'static-edge.mjs'),
      renderCloudflareStaticEntry({
        runtimeImport: join(import.meta.dirname, '../../../edge/src/index.ts'),
        ...edgeRouting.entry,
        versionMetadataBinding: 'VERSION',
      }),
    );
    await writeFile(
      join(root, 'worker.mjs'),
      `import edge from './static-edge.mjs';
      export default { async fetch(request, env, context) {
        const response = await edge.fetch(request, env, context);
        const marked = new Response(response.body, response);
        marked.headers.set('x-void-worker', '1');
        return marked;
      } };`,
    );
    const output = join(root, 'output');
    await build({
      configFile: false,
      logLevel: 'silent',
      ssr: { noExternal: true },
      build: {
        outDir: output,
        emptyOutDir: true,
        ssr: join(root, 'worker.mjs'),
        target: 'esnext',
        rollupOptions: { output: { entryFileNames: 'worker.mjs', codeSplitting: false } },
      },
    });
    return { routing: edgeRouting, assets, output };
  }

  function startStaticSite(
    deploy: StaticDeploy,
    notFoundHandling: '404-page' | 'single-page-application',
  ): Miniflare {
    return new Miniflare(
      convertV4MiniflareOptions({
        compatibilityDate: '2026-07-01',
        modules: true,
        modulesRoot: deploy.output,
        scriptPath: join(deploy.output, 'worker.mjs'),
        bindings: { VERSION: { id: 'version-1' } },
        assets: {
          directory: deploy.assets,
          binding: 'ASSETS',
          run_worker_first: deploy.routing.assetConfig.run_worker_first,
          routerConfig: { has_user_worker: true },
          assetConfig: {
            html_handling: 'auto-trailing-slash',
            not_found_handling: notFoundHandling,
          },
        },
      }),
    );
  }

  async function expectReadiness(runtime: Miniflare): Promise<void> {
    for (const headers of [{}, { 'sec-fetch-mode': 'navigate' }]) {
      const ready = await runtime.dispatchFetch('https://site.test/__void/ready', { headers });
      expect(ready.status).toBe(200);
      expect(ready.headers.get('x-void-worker')).toBe('1');
      expect(ready.headers.get('cache-control')).toBe('no-store');
      await expect(ready.json()).resolves.toEqual({ ready: true, versionId: 'version-1' });
    }
  }

  beforeAll(async () => {
    staticDirectory = await mkdtemp(join(tmpdir(), 'void-native-static-edge-'));
    const [plain, redirected] = await Promise.all([
      deployStaticSite('site'),
      deployStaticSite('https', {
        alwaysUseHttps: true,
        headers: {
          '/*.txt': ['Content-Type: application/octet-stream'],
          '/*.md': ['Content-Type: text/markdown; charset=us-ascii'],
        },
      }),
    ]);
    site = startStaticSite(plain, '404-page');
    // A SPA deploy only changes the asset layer's not-found handling.
    spa = startStaticSite(plain, 'single-page-application');
    https = startStaticSite(redirected, '404-page');
  });

  afterAll(async () => {
    await Promise.all([site?.dispose(), spa?.dispose(), https?.dispose()]);
    if (staticDirectory) {
      await rm(staticDirectory, { recursive: true, force: true });
    }
  });

  it('serves pages, files and the 404 page without the Worker', async () => {
    for (const [path, body] of [
      ['/', '<h1>Home</h1>'],
      ['/about', '<h1>About</h1>'],
    ]) {
      const page = await site!.dispatchFetch(`https://site.test${path}`);
      expect(page.status, path).toBe(200);
      expect(page.headers.has('x-void-worker'), path).toBe(false);
      expect(await page.text()).toBe(body);
    }
    for (const [path, policy] of [
      ['/assets/app-abcdefgh.js', immutable],
      ['/assets/plain.js', 'public, max-age=0, must-revalidate'],
    ]) {
      const file = await site!.dispatchFetch(`https://site.test${path}`);
      expect(file.headers.get('cache-control'), path).toBe(policy);
      expect(file.headers.has('x-void-worker'), path).toBe(false);
      await file.arrayBuffer();
    }
    const missing = await site!.dispatchFetch('https://site.test/missing');
    expect(missing.status).toBe(404);
    expect(missing.headers.has('x-void-worker')).toBe(false);
    expect(await missing.text()).toBe('<h1>Not found</h1>');
    const post = await site!.dispatchFetch('https://site.test/', { method: 'POST' });
    expect(post.status).toBe(405);
    expect(post.headers.has('x-void-worker')).toBe(false);
    await post.arrayBuffer();
    await expectReadiness(site!);
  });

  it.each([
    ['/llms.txt', '→ × –', 'text/plain', 'application/octet-stream'],
    ['/assets/guide.md', '# → × –', 'text/markdown', 'text/markdown; charset=us-ascii'],
  ])('defaults %s to UTF-8 and honors overrides', async (path, body, type, override) => {
    const url = `https://site.test${path}`;
    const direct = await site!.dispatchFetch(url);
    expect(direct.headers.has('x-void-worker')).toBe(false);
    expect(direct.headers.get('content-type')).toBe(`${type}; charset=utf-8`);
    expect(await direct.text()).toBe(body);
    const custom = await https!.dispatchFetch(url);
    expect(custom.headers.get('content-type')).toBe(override);
    expect(await custom.text()).toBe(body);
  });

  it('serves SPA deep links from the shell without the Worker', async () => {
    for (const headers of [{}, { 'sec-fetch-mode': 'navigate' }]) {
      const link = await spa!.dispatchFetch('https://site.test/deep/link', { headers });
      expect(link.status).toBe(200);
      expect(link.headers.has('x-void-worker')).toBe(false);
      expect(await link.text()).toBe('<h1>Home</h1>');
    }
    await expectReadiness(spa!);
  });

  it('keeps the Worker in front of every request when a rule needs it', async () => {
    const redirect = await https!.dispatchFetch('http://site.test/about', { redirect: 'manual' });
    expect(redirect.status).toBe(308);
    expect(redirect.headers.get('location')).toBe('https://site.test/about');
    expect(redirect.headers.get('x-void-worker')).toBe('1');
    for (const path of ['/', '/assets/plain.js']) {
      const response = await https!.dispatchFetch(`https://site.test${path}`);
      expect(response.headers.get('x-void-worker'), path).toBe('1');
      await response.arrayBuffer();
    }
    const chunk = await https!.dispatchFetch('https://site.test/assets/app-abcdefgh.js');
    expect(chunk.headers.get('cache-control')).toBe(immutable);
    expect(chunk.headers.get('x-void-worker')).toBe('1');
    await chunk.arrayBuffer();
    await expectReadiness(https!);
  });
});

describe('native output: "static" pages in real Workers', () => {
  let hybridDirectory: string;
  let hybrid: Miniflare | undefined;

  beforeAll(async () => {
    hybridDirectory = await mkdtemp(join(tmpdir(), 'void-native-static-pages-'));
    const assets = join(hybridDirectory, 'client');
    await mkdir(join(assets, 'assets'), { recursive: true });
    await mkdir(join(assets, '_void', 'pages'), { recursive: true });
    // `output: "static"` prerenders every page, including the ones with a loader.
    await Promise.all(
      ['index', 'about', 'products', 'contact'].map(async (page) => {
        await writeFile(join(assets, `${page}.html`), `<h1>${page} file</h1>`);
      }),
    );
    await writeFile(join(assets, '_void/pages/about.json'), '{"component":"about"}');
    await writeFile(join(assets, 'vue.svg'), '<svg></svg>');
    // The `/proxy/*` route also answers `/proxy`, so this file must not.
    await writeFile(join(assets, 'proxy.html'), '<h1>proxy file</h1>');
    await writeFile(join(assets, 'assets/app-abcdefgh.js'), 'export const value = 1;');
    await writeFile(join(assets, 'assets/app-abcdefgh.css'), 'body { color: red; }');
    await writeFile(join(assets, 'assets/Café Sans-abcdefgh.woff2'), 'font bytes');
    // `/items/tags/:tag` and `/api/hello` sit under the rules of `/items/:id` and
    // `/api/:name`. Miniflare rejects a list that names them too, as Cloudflare does.
    const serverPatterns = [
      '/products',
      '/contact',
      '/items/:id',
      '/items/tags/:tag',
      '/api/hello',
      '/api/:name',
      '/proxy/*',
    ];
    const plan = resolveAssetWorkerBypass(
      bypassFacts({
        patterns: ['/', '/about', ...serverPatterns],
        clientAssets: [
          { file: 'assets/app-abcdefgh.js', chunk: true },
          { file: 'assets/app-abcdefgh.css', chunk: false },
          { file: 'assets/Café Sans-abcdefgh.woff2', chunk: false },
        ],
        serverPatterns,
      }),
    )!;
    await writeFile(join(assets, '_headers'), plan.headers!);
    hybrid = new Miniflare(
      convertV4MiniflareOptions({
        compatibilityDate: '2026-07-01',
        modules: true,
        script: `export default { async fetch(request, env) {
          const url = new URL(request.url);
          const response = url.pathname === '/__void/ready'
            ? Response.json({ ready: true })
            : request.method !== 'GET'
              ? new Response('action ran')
              : url.pathname === '/products'
                ? new Response('<h1>products live</h1>')
                : await env.ASSETS.fetch(request);
          const marked = new Response(response.body, response);
          marked.headers.set('x-void-worker', '1');
          return marked;
        } };`,
        assets: {
          directory: assets,
          binding: 'ASSETS',
          run_worker_first: plan.runWorkerFirst,
          routerConfig: { has_user_worker: true },
          assetConfig: { html_handling: 'auto-trailing-slash', not_found_handling: 'none' },
        },
      }),
    );
  });

  afterAll(async () => {
    await hybrid?.dispose();
    if (hybridDirectory) {
      await rm(hybridDirectory, { recursive: true, force: true });
    }
  });

  it('serves pages without server code, public files, page data and chunks without the Worker', async () => {
    for (const [path, body] of [
      ['/', '<h1>index file</h1>'],
      ['/about', '<h1>about file</h1>'],
      ['/vue.svg', '<svg></svg>'],
      ['/_void/pages/about.json', '{"component":"about"}'],
    ]) {
      const response = await hybrid!.dispatchFetch(`https://app.test${path}`);
      expect(response.status, path).toBe(200);
      expect(response.headers.has('x-void-worker'), path).toBe(false);
      expect(await response.text(), path).toBe(body);
    }
    const chunk = await hybrid!.dispatchFetch('https://app.test/assets/app-abcdefgh.js');
    expect(chunk.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(chunk.headers.has('x-void-worker')).toBe(false);
    await chunk.arrayBuffer();
  });

  it('serves the listed stylesheet directly with immutable caching', async () => {
    const stylesheet = await hybrid!.dispatchFetch('https://app.test/assets/app-abcdefgh.css');
    expect(stylesheet.status).toBe(200);
    expect(stylesheet.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(stylesheet.headers.has('x-void-worker')).toBe(false);
    expect(await stylesheet.text()).toBe('body { color: red; }');
  });

  it('serves the encoded font URL directly with immutable caching', async () => {
    const font = await hybrid!.dispatchFetch(
      'https://app.test/assets/Caf%C3%A9%20Sans-abcdefgh.woff2',
    );
    expect(font.status).toBe(200);
    expect(font.headers.has('x-void-worker')).toBe(false);
    expect(font.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(await font.text()).toBe('font bytes');
  });

  it('sends pages with server code, routes, misses and /__void to the Worker', async () => {
    const products = await hybrid!.dispatchFetch('https://app.test/products');
    expect(products.headers.get('x-void-worker')).toBe('1');
    expect(await products.text()).toBe('<h1>products live</h1>');
    const action = await hybrid!.dispatchFetch('https://app.test/contact', { method: 'POST' });
    expect(action.headers.get('x-void-worker')).toBe('1');
    expect(await action.text()).toBe('action ran');
    for (const path of [
      '/items/42',
      '/items/tags/new',
      '/api/hello',
      '/api/someone',
      '/proxy',
      '/proxy/a/b',
      '/missing',
      '/__void/ready',
    ]) {
      const response = await hybrid!.dispatchFetch(`https://app.test${path}`);
      expect(response.headers.get('x-void-worker'), path).toBe('1');
      await response.arrayBuffer();
    }
  });

  it('answers a POST to a page without server code from the asset layer', async () => {
    const response = await hybrid!.dispatchFetch('https://app.test/about', { method: 'POST' });
    expect(response.status).toBe(405);
    expect(response.headers.has('x-void-worker')).toBe(false);
    await response.arrayBuffer();
  });
});

it.each(['GET', 'HEAD'])(
  'preserves intentional 404s and serves real asset misses for %s',
  async (method) => {
    const cases = [
      ['/api/data.json', 404, '{"error":"missing"}'],
      ['/api/files/hidden.json', 404, 'Hidden'],
      ['/api/files/open.json', 200, '{"static":"api miss"}'],
      ['/api/files/probe.json', 200, '{"static":"probe"}'],
      ['/api/files/clone.json', 200, '{"static":"clone"}'],
      ['/rewrite-miss', 200, 'rewrite asset'],
      ['/files/open.json', 200, '{"static":"open"}'],
    ] as const;
    for (const [path, status, body] of cases) {
      const response = await runtime!.dispatchFetch('https://app.test' + path + '?mode=native', {
        method,
      });
      expect(response.status, path).toBe(status);
      expect(await response.text(), path).toBe(method === 'GET' ? body : '');
    }
  },
);

// Void apps get a compress() that does nothing in the Worker. This Worker keeps Hono's, as
// middleware that pipes the body through a transform. Hono answers HEAD with a copy that has
// no body, which Void cannot trace to a miss, so the test sends GET only.
it('keeps asset misses and intentional 404s distinct through compression', async () => {
  const cases = [
    ['/api/files/compressed.json', 200, '{"static":"compressed"}'],
    ['/api/files/clone.json', 200, '{"static":"clone"}'],
    ['/api/files/clone-original.json', 200, '{"static":"clone original"}'],
    ['/api/files/pipe.json', 200, '{"static":"pipe"}'],
    ['/api/files/hidden.json', 404, 'Hidden'],
    ['/api/data.json', 404, '{"error":"missing"}'],
  ] as const;
  for (const [path, status, body] of cases) {
    const response = await runtime!.dispatchFetch('https://app.test' + path + '?mode=compressed', {
      headers: { 'Accept-Encoding': 'gzip' },
    });
    expect(response.status, path).toBe(status);
    const bytes = new Uint8Array(await response.arrayBuffer());

    // Intentional 404s keep the compressed body; successful fallbacks replace it with the asset.
    const text = status === 404 ? gunzipSync(bytes).toString() : new TextDecoder().decode(bytes);
    expect(text, path).toBe(body);
  }
});

it.each(['native', 'compressed'])(
  'keeps intentional empty 404s with or without encoding in %s mode',
  async (mode) => {
    for (const method of ['GET', 'HEAD']) {
      for (const encoded of [false, true]) {
        const outcome = `${method} ${encoded ? 'encoded' : 'unencoded'}`;
        const response = await runtime!.dispatchFetch(
          `https://app.test/api/files/hidden-empty.json?mode=${mode}${encoded ? '&encoded=1' : ''}`,
          { method, headers: { 'Accept-Encoding': 'gzip' } },
        );
        expect(response.status, outcome).toBe(404);
        expect(await response.text(), outcome).toBe('');
      }
    }
  },
);

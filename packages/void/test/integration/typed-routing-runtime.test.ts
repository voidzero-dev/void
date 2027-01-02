import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { build } from 'vite';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { PAGES_PROTOCOL_VERSION } from '../../../edge/src/pages-protocol.ts';
import { analyzeApplication } from '../../src/application-routing.ts';
import { readConfig } from '../../src/config.ts';
import { decodePageData } from '../../src/pages/serialize.ts';
import { compileRouteTable, compileWorkerEntry } from '../../src/router/compile.ts';

const repository = join(import.meta.dirname, '..', '..', '..', '..');
const source = (file: string) => join(repository, 'packages/void/src/runtime', file);
let directory: string;
let runtime: Miniflare | undefined;
afterEach(async () => {
  await runtime?.dispose();
  runtime = undefined;
  if (directory) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe('typed routing in generated Workers', () => {
  it.each([false, true])(
    'preserves middleware, rewrites, fallbacks and real page protocol in dev=%s',
    async (dev) => {
      directory = await mkdtemp(join(tmpdir(), 'void-typed-routing-'));
      const routes = join(directory, 'routes');
      const middleware = join(directory, 'middleware');
      const pages = join(directory, 'pages');
      const output = join(directory, 'output');
      const assets = join(directory, 'client');
      await Promise.all([routes, middleware, pages, assets].map((path) => mkdir(path)));
      await mkdir(join(assets, 'static'));
      await writeFile(join(assets, 'static/client-abcdefgh.js'), 'export const value = 1;');
      await mkdir(join(assets, '__void'));
      await writeFile(join(assets, '__void/download.txt'), 'asset');
      await mkdir(join(assets, '.vite'));
      await writeFile(
        join(assets, '.vite/manifest.json'),
        JSON.stringify({
          client: {
            file: 'static/client-abcdefgh.js',
            immutableFiles: ['static/client-abcdefgh.js'],
          },
        }),
      );
      await writeFile(
        join(routes, 'hello.ts'),
        `export function GET(c) { return { path: c.req.path, original: c.originalUrl()?.pathname, rewritten: c.isRewritten(), public: c.env.PUBLIC, hidden: c.env.__VOID_PROXY_TOKEN }; }\n`,
      );
      await writeFile(
        join(routes, 'identity.ts'),
        `export function GET(c) { return { email: c.req.header('Void-Access-Email') ?? null }; }\n`,
      );
      await writeFile(
        join(routes, 'move.ts'),
        `export function GET(c) { return c.rewrite('/hello'); }\n`,
      );
      await mkdir(join(routes, '[prefix]', 'kv'), { recursive: true });
      await writeFile(
        join(routes, '[prefix]/kv/put.ts'),
        "export const POST = () => new Response('app');",
      );
      await mkdir(join(routes, 'typed'));
      await writeFile(
        join(routes, 'typed/[id].ts'),
        `export function GET(c) { return { id: c.req.param('id'), tab: c.req.query('tab'), original: c.originalUrl()?.pathname }; }\n`,
      );
      await writeFile(
        join(routes, 'typed-redirect.ts'),
        `export function GET(c) { return c.redirect({ pathname: '/typed/:id', params: { id: 'a/b' }, query: { tab: 'activity' }, hash: 'details' }, 307); }\n`,
      );
      await writeFile(
        join(routes, 'typed-rewrite.ts'),
        `export function GET(c) { return c.rewrite({ pathname: '/typed/:id', params: { id: 'a/b' }, query: { tab: 'activity' } }); }\n`,
      );
      await writeFile(
        join(routes, 'destructured.ts'),
        `const handlers = {
  GET: (c) => ({ method: 'GET', path: c.req.path }),
  POST: async (c) => ({ method: 'POST', body: await c.req.json() }),
};
export const { GET, POST } = handlers;\n`,
      );
      await writeFile(
        join(middleware, '01.headers.ts'),
        `export default async (c, next) => { await next(); c.header('x-user-middleware', 'ran'); };\n`,
      );
      await writeFile(
        join(routes, 'quoted.ts'),
        `
const get = () => ({ method: 'GET' });
const post = () => new Response('quoted POST', { status: 201 });
const DELETE = () => new Response('should not be a route');
export { get as "GET", post as "POST", DELETE as "helper" };
`,
      );
      await writeFile(join(pages, 'quoted-page.tsx'), 'export default () => null;');
      await writeFile(
        join(pages, 'quoted-page.server.ts'),
        `
const mutate = () => new Response('quoted action');
export { mutate as "action" };
`,
      );
      await writeFile(
        join(pages, 'index.server.ts'),
        `export const { loader, actions } = {
  loader: () => ({ title: 'real page loader' }),
  actions: { save: () => new Response('saved') },
};\n`,
      );
      await writeFile(join(pages, 'index.tsx'), 'export default () => null;');
      const { scan } = await analyzeApplication(directory, { config: readConfig(directory) });
      scan.pages.pages.push({
        pattern: '/client-only',
        params: [],
        catchAll: false,
        componentPath: 'client-only.tsx',
        componentId: 'client-only',
        serverPath: null,
        methods: [],
        ssrMode: 'client',
        prerenderMode: 'disabled',
        renderMode: 'client',
        shouldPrerender: false,
      });
      const routeTable = join(directory, 'generated-routes.ts');
      const entry = join(directory, 'generated-worker.ts');
      const fileListModule = join(directory, 'files.ts');
      await writeFile(
        fileListModule,
        "export const files = { policies: [], files: {}, buildFolder: { path: '/static/', patterns: [] } };",
      );
      await writeFile(
        routeTable,
        compileRouteTable(
          scan,
          routes,
          middleware,
          join(directory, 'crons'),
          join(directory, 'queues'),
          null,
          {
            runtimeEnvPath: source('env/runtime.ts'),
            projectRoot: directory,
            homeDir: tmpdir(),
            reactRefresh: false,
            auth: null,
            dev,
            fileListModule,
            redirectRules: [
              { source: '/rewrite', destination: '/hello', status: 200, force: true },
            ],
            fallbackRules: [{ source: '/missing', destination: '/hello', status: 200 }],
            headerRules: [{ pattern: '/*', headers: [['x-edge-rule', 'ran']] }],
          },
          {
            pagesDir: pages,
            pagesDirRelative: 'pages',
            clientEntryId: 'virtual:fixture-client',
          },
        ),
      );
      await writeFile(entry, compileWorkerEntry({ runtimeEnvPath: source('env/runtime.ts') }));
      const preambleScript = dev
        ? '<script type="module">window.__fixturePreamble = true</script>'
        : '';
      const undefinedImports: Array<string> = [];
      await build({
        configFile: false,
        logLevel: 'silent',
        plugins: [
          {
            name: 'typed-routing-fixture',
            enforce: 'pre',
            resolveId(id) {
              if (id.endsWith('/dist/runtime/routing/index.mjs')) {
                return source('routing/index.ts');
              }
              if (id === 'virtual:void-routes') {
                return routeTable;
              }
              if (id === 'virtual:void-pages-renderer' || id === 'virtual:void-pages-dev-assets') {
                return '\0' + id;
              }
              return null;
            },
            load(id) {
              if (id === '\0virtual:void-pages-renderer') {
                return `export async function renderPage(page) { return '<html><body>' + page.props.title + '</body></html>'; }
renderPage.preamble = () => ${JSON.stringify(preambleScript)};`;
              }
              if (id === '\0virtual:void-pages-dev-assets') {
                return 'export async function getVoidPagesDevCss() { return []; }';
              }
              return null;
            },
          },
        ],
        ssr: { noExternal: true },
        build: {
          outDir: output,
          emptyOutDir: true,
          ssr: entry,
          target: 'esnext',
          rollupOptions: {
            onwarn(warning, defaultHandler) {
              if (warning.code === 'IMPORT_IS_UNDEFINED') {
                undefinedImports.push(warning.message);
              }
              defaultHandler(warning);
            },
            external: [/^cloudflare:/, /^node:/],
            output: { entryFileNames: 'worker.mjs', codeSplitting: false },
          },
        },
      });
      expect(undefinedImports).toEqual([]);
      runtime = new Miniflare(
        convertV4MiniflareOptions({
          compatibilityDate: '2026-07-01',
          compatibilityFlags: ['nodejs_compat'],
          modules: true,
          modulesRoot: output,
          scriptPath: join(output, 'worker.mjs'),
          bindings: { PUBLIC: 'public', __VOID_PROXY_TOKEN: 'secret' },
          assets: {
            directory: assets,
            binding: 'ASSETS',
            run_worker_first: true,
            routerConfig: { has_user_worker: true },
            assetConfig: { not_found_handling: 'none' },
          },
        }),
      );
      const hello = await runtime.dispatchFetch('https://app.test/hello');
      expect(await hello.json()).toEqual({ path: '/hello', rewritten: false, public: 'public' });
      expect(hello.headers.get('x-user-middleware')).toBe('ran');
      expect(hello.headers.get('x-edge-rule')).toBe('ran');
      const redirected = await runtime.dispatchFetch('https://app.test/typed-redirect', {
        redirect: 'manual',
      });
      expect(redirected.status).toBe(307);
      expect(redirected.headers.get('Location')).toBe('/typed/a%2Fb?tab=activity#details');
      const rewritten = await runtime.dispatchFetch('https://app.test/typed-rewrite');
      expect(await rewritten.json()).toEqual({
        id: 'a/b',
        tab: 'activity',
        original: '/typed-rewrite',
      });
      const destructuredGet = await runtime.dispatchFetch('https://app.test/destructured');
      expect(destructuredGet.status).toBe(200);
      expect(await destructuredGet.json()).toEqual({ method: 'GET', path: '/destructured' });
      const destructuredPost = await runtime.dispatchFetch('https://app.test/destructured', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'destructured handler' }),
      });
      expect(destructuredPost.status).toBe(200);
      expect(await destructuredPost.json()).toEqual({
        method: 'POST',
        body: { message: 'destructured handler' },
      });
      expect(await (await runtime.dispatchFetch('https://app.test/quoted')).json()).toEqual({
        method: 'GET',
      });
      const quotedPost = await runtime.dispatchFetch('https://app.test/quoted', { method: 'POST' });
      expect(quotedPost.status).toBe(201);
      expect(await quotedPost.text()).toBe('quoted POST');
      expect(
        (await runtime.dispatchFetch('https://app.test/quoted', { method: 'DELETE' })).status,
      ).toBe(404);
      const quotedAction = await runtime.dispatchFetch('https://app.test/quoted-page', {
        method: 'POST',
      });
      expect(quotedAction.status).toBe(200);
      expect(await quotedAction.text()).toBe('quoted action');
      const asset = await runtime.dispatchFetch('https://app.test/static/client-abcdefgh.js');
      expect(asset.headers.get('x-user-middleware')).toBe('ran');
      expect(asset.headers.get('x-edge-rule')).toBe('ran');
      expect(asset.headers.get('cache-control')).toBe(
        dev ? 'public, max-age=0, must-revalidate' : 'public, max-age=31536000, immutable',
      );
      await expect(asset.text()).resolves.toBe('export const value = 1;');
      for (const [path, trace] of [
        ['/rewrite', 'rewrite[/rewrite]'],
        ['/move', 'c.rewrite'],
        ['/missing', 'fallback[/missing]'],
      ] as const) {
        const response = await runtime.dispatchFetch('https://app.test' + path);
        expect(await response.json()).toEqual({
          path: '/hello',
          original: path,
          rewritten: true,
          public: 'public',
        });
        if (dev) {
          expect(response.headers.get('X-Void-Routing')).toContain(trace);
        } else {
          expect(response.headers.has('X-Void-Routing')).toBe(false);
        }
      }
      const page = await runtime.dispatchFetch('https://app.test/');
      expect(await page.text()).toContain('real page loader');
      const clientOnlyPage = await runtime.dispatchFetch('https://app.test/client-only');
      const clientOnlyHtml = await clientOnlyPage.text();
      expect(clientOnlyPage.status).toBe(200);
      expect(clientOnlyHtml).toContain('data-void-ssr="false"');
      expect(clientOnlyHtml.includes('window.__fixturePreamble = true')).toBe(dev);
      const protocol = await runtime.dispatchFetch('https://app.test/', {
        headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
      });
      expect(decodePageData<{ props: unknown }>(await protocol.json()).props).toEqual({
        title: 'real page loader',
      });
      expect(
        await (await runtime.dispatchFetch('https://app.test/?save', { method: 'POST' })).text(),
      ).toBe('saved');
      const missing = await runtime.dispatchFetch('https://app.test/unknown');
      expect(missing.status).toBe(404);
      // Outside a platform no dispatch reads the runtime's fallback signal, so it never leaves.
      expect(missing.headers.has('X-Void-No-Match')).toBe(false);
      // And nothing strips a forged identity in front of the Worker, so the Worker does.
      const identity = await runtime.dispatchFetch('https://app.test/identity', {
        headers: { 'Void-Access-Email': 'ceo@example.com' },
      });
      expect(await identity.json()).toEqual({ email: null });
      expect(await (await runtime.dispatchFetch('https://app.test/__void/ready')).json()).toEqual({
        ready: true,
      });
      // Missing internal handlers must never acknowledge a write through the
      // app's dynamic route or serve a static asset under the reserved namespace.
      for (const path of ['/__void', '/__void/kv/put']) {
        const response = await runtime.dispatchFetch('https://app.test' + path, { method: 'POST' });
        expect(response.status, path).toBe(404);
      }
      const download = await runtime.dispatchFetch('https://app.test/__void/download.txt');
      expect(download.status).toBe(404);
      const ordinary = await runtime.dispatchFetch('https://app.test/__void-other/kv/put', {
        method: 'POST',
      });
      expect(await ordinary.text()).toBe('app');
      // Path discovery answers only the build-time prerender runner.
      for (const headers of [{}, { 'x-void-internal': 'secret' }]) {
        const discovery = await runtime.dispatchFetch('https://app.test/__void/prerender-paths', {
          method: 'POST',
          headers,
        });
        expect(discovery.status).toBe(404);
        expect(await discovery.text()).not.toContain('"paths"');
      }
    },
  );
});

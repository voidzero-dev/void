import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { PAGES_PROTOCOL_VERSION } from '../../../edge/src/pages-protocol.ts';
import { analyzeApplication } from '../../src/application-routing.ts';
import { readConfig } from '../../src/config.ts';
import { generateComponentManifest } from '../../src/pages/manifest.ts';
import { decodePageData } from '../../src/pages/serialize.ts';
import { compileRouteTable, compileWorkerEntry } from '../../src/router/compile.ts';

const repository = join(import.meta.dirname, '..', '..', '..', '..');
const source = (file: string) => join(repository, 'packages/void/src/runtime', file);

const files: Record<string, string> = {
  'pages/~me.tsx': 'export default () => null;',
  'pages/~me.server.ts': `export const loader = () => ({ title: 'page ~me' });`,
  'pages/~[username].tsx': 'export default () => null;',
  'pages/~[username].server.ts': `export const loader = (c) => ({ title: 'page ~[username] ' + JSON.stringify(c.req.param()) });
export const action = (c) => c.json({ username: c.req.param('username') });`,
  'pages/[slug].tsx': 'export default () => null;',
  'pages/[slug].server.ts': `export const loader = (c) => ({ title: 'page [slug] ' + JSON.stringify(c.req.param()) });`,
  'routes/api/posts/[id].json.ts': `export function GET(c) { return { route: '[id].json', params: c.req.param(), id: c.req.param('id') }; }`,
  'routes/api/posts/[id].ts': `export function GET(c) { return { route: '[id]', params: c.req.param() }; }`,
  'routes/api/posts/_middleware.ts': `export default async (c, next) => { await next(); c.header('x-middleware-id', c.req.param('id')); };`,
};

let directory: string;
let runtime: Miniflare;
let clientMatch: (path: string) => string | null;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'void-mixed-segments-'));
  await Promise.all(
    Object.entries(files).map(async ([path, content]) => {
      await mkdir(join(directory, path, '..'), { recursive: true });
      await writeFile(join(directory, path), content);
    }),
  );
  for (const path of ['middleware', 'client']) {
    await mkdir(join(directory, path));
  }
  const { scan } = await analyzeApplication(directory, { config: readConfig(directory) });
  const routeTable = join(directory, 'generated-routes.ts');
  const entry = join(directory, 'generated-worker.ts');
  const output = join(directory, 'output');
  await writeFile(
    routeTable,
    compileRouteTable(
      scan,
      join(directory, 'routes'),
      join(directory, 'middleware'),
      join(directory, 'crons'),
      join(directory, 'queues'),
      null,
      {
        runtimeEnvPath: source('env/runtime.ts'),
        projectRoot: directory,
        homeDir: tmpdir(),
        reactRefresh: false,
        auth: null,
        assetsDir: 'static',
      },
      {
        pagesDir: join(directory, 'pages'),
        pagesDirRelative: 'pages',
        clientEntryId: 'virtual:fixture-client',
      },
    ),
  );
  await writeFile(entry, compileWorkerEntry({ runtimeEnvPath: source('env/runtime.ts') }));
  await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [
      {
        name: 'mixed-segments-fixture',
        enforce: 'pre',
        resolveId(id) {
          if (id.endsWith('/dist/runtime/routing/index.mjs')) {
            return source('routing/index.ts');
          }
          if (id === 'virtual:void-routes') {
            return routeTable;
          }
          if (id === 'virtual:void-pages-renderer') {
            return '\0' + id;
          }
          return null;
        },
        load(id) {
          if (id === '\0virtual:void-pages-renderer') {
            return `export async function renderPage(page) { return '<html><body>' + page.props.title + '</body></html>'; }
renderPage.preamble = () => '';`;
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
        directory: join(directory, 'client'),
        binding: 'ASSETS',
        run_worker_first: true,
        routerConfig: { has_user_worker: true },
        assetConfig: { not_found_handling: 'none' },
      },
    }),
  );
  // The browser's route matcher, generated from the same scan.
  const manifest = generateComponentManifest(scan.pages, '/pages');
  // oxlint-disable-next-line typescript/no-unsafe-call -- Execute the generated manifest.
  const matchRoute = new Function(`${manifest}\nreturn matchRoute;`)() as (
    path: string,
  ) => string | null;
  clientMatch = (path) => matchRoute(decodeURIComponent(path));
}, 120_000);

afterAll(async () => {
  await runtime?.dispose();
  if (directory) {
    await rm(directory, { recursive: true, force: true });
  }
});

const fetchApp = (path: string, init?: Parameters<Miniflare['dispatchFetch']>[1]) =>
  runtime.dispatchFetch('https://app.test' + path, init);

describe('fixed text around a param in generated Workers', () => {
  it.each([
    ['/~ada', '~[username]', { username: 'ada' }],
    ['/%7Eada', '~[username]', { username: 'ada' }],
    ['/~caf%C3%A9', '~[username]', { username: 'café' }],
    ['/~me', '~me', undefined],
    ['/ada', '[slug]', { slug: 'ada' }],
    ['/~', '[slug]', { slug: '~' }],
  ])('renders %s with the %s page, as the client matches it', async (path, page, params) => {
    const html = await (await fetchApp(path)).text();
    expect(html).toContain(`page ${page}${params ? ' ' + JSON.stringify(params) : ''}`);
    expect(clientMatch(path)).toBe(page);
  });

  it('serves page data and actions with the param alone', async () => {
    const protocol = await fetchApp('/~ada', {
      headers: { 'x-voidpages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
    });
    const data = decodePageData<{ props: unknown; params?: unknown }>(await protocol.json());
    expect(data.params).toEqual({ username: 'ada' });
    const action = await fetchApp('/~ada', { method: 'POST' });
    expect(await action.json()).toEqual({ username: 'ada' });
  });

  it('routes API files by their fixed suffix and strips it from the param', async () => {
    const json = await fetchApp('/api/posts/a.b.json');
    expect(await json.json()).toEqual({ route: '[id].json', params: { id: 'a.b' }, id: 'a.b' });
    expect(json.headers.get('x-middleware-id')).toBe('a.b');
    const plain = await fetchApp('/api/posts/a');
    expect(await plain.json()).toEqual({ route: '[id]', params: { id: 'a' } });
    const empty = await fetchApp('/api/posts/.json');
    expect(await empty.json()).toEqual({ route: '[id]', params: { id: '.json' } });
  });
});

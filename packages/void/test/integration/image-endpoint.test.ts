import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { resolveImageConfig } from '../../src/image-config.ts';
import { collectPublicImageDigests } from '../../src/plugin-image.ts';
import { compileRouteTable, compileWorkerEntry } from '../../src/router/compile.ts';
import type { ScanResult } from '../../src/router/scan.ts';

const runtimeSource = (file: string) => join(import.meta.dirname, '../../src/runtime', file);
const fixtures = join(import.meta.dirname, '../fixtures/images');
const SAFARI = 'image/png,image/svg+xml,image/*;q=0.8,video/*;q=0.8,*/*;q=0.5';
const HASHED = 'assets/hero-Bx1y2z3w.png';

let directory: string;
let runtime: Miniflare | undefined;
let digests: Record<string, string>;

/** Width from a PNG's IHDR chunk. */
const pngWidth = (bytes: Uint8Array): number =>
  new DataView(bytes.buffer, bytes.byteOffset).getUint32(16);

const route = (pattern: string, filePath: string, methods: Array<string>) => ({
  pattern,
  filePath,
  params: pattern.includes(':') ? ['slug'] : [],
  catchAll: false,
  env: null,
  methods,
});

async function image(query: string, init: { accept?: string; method?: string } = {}) {
  const response = await runtime!.dispatchFetch(`https://app.test/img?${query}`, {
    method: init.method,
    headers: { accept: init.accept ?? SAFARI },
  });
  return { response, bytes: new Uint8Array(await response.arrayBuffer()) };
}

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), 'void-image-endpoint-'));
  const write = (file: string, source: string) => {
    mkdirSync(join(directory, file, '..'), { recursive: true });
    writeFileSync(join(directory, file), source);
  };
  mkdirSync(join(directory, 'public/members'), { recursive: true });
  copyFileSync(join(fixtures, 'test.png'), join(directory, 'public/hero.png'));
  copyFileSync(join(fixtures, 'test.png'), join(directory, 'public/members/premium.png'));
  digests = collectPublicImageDigests(join(directory, 'public'));
  // The client output: `public/`, a fingerprinted `?image` import, and its manifest entry.
  const client = join(directory, 'client');
  cpSync(join(directory, 'public'), client, { recursive: true });
  mkdirSync(join(client, 'assets'));
  copyFileSync(join(fixtures, 'test.png'), join(client, HASHED));
  write(
    'client/.vite/manifest.json',
    JSON.stringify({ 'hero.png': { file: HASHED, immutableFiles: [HASHED] } }),
  );

  write(
    'routes/og/[slug].ts',
    `import { html } from ${JSON.stringify(runtimeSource('html.ts'))};
import { ImageResponse } from ${JSON.stringify(runtimeSource('image/generate/image-response.ts'))};
export const renders = { count: 0 };
export function GET(c) {
  return new ImageResponse(html\`<h1>\${c.req.param('slug')}</h1>\`, {
    width: 320,
    height: 64,
    headers: { 'cache-control': 'public, max-age=3600' },
    renderer: async () => {
      renders.count++;
      const png = await c.env.ASSETS.fetch(new Request(new URL('/hero.png', c.req.url)));
      return new Uint8Array(await png.arrayBuffer());
    },
  });
}
`,
  );
  write(
    'routes/api/renders.ts',
    `import { renders } from '../og/[slug].ts';\nexport const GET = () => Response.json(renders);\n`,
  );
  write('routes/page.ts', `export const GET = (c) => c.html('<p>page</p>');\n`);
  // The default endpoint path belongs to the app when `image.path` moves it.
  write('routes/void-image.ts', `export const GET = () => new Response('app');\n`);
  write(
    'middleware/01.headers.ts',
    `export default async (c, next) => { await next(); c.header('x-user-middleware', 'ran'); };\n`,
  );
  write(
    'middleware/02.members.ts',
    `export default async (c, next) => { if (c.req.path.startsWith('/members/') && c.req.header('cookie') !== 'session=ok') return c.text('Unauthorized', 401); await next(); };\n`,
  );
  const scan: ScanResult = {
    routes: [
      route('/og/:slug', 'og/[slug].ts', ['GET']),
      // ISR leaves /api alone.
      route('/api/renders', 'api/renders.ts', ['GET']),
      route('/page', 'page.ts', ['GET']),
      route('/_void/image', 'void-image.ts', ['GET']),
    ],
    middleware: [
      { order: 1, filePath: '01.headers.ts' },
      { order: 2, filePath: '02.members.ts' },
    ],
    jobs: [],
    queues: [],
    pages: { pages: [], layouts: [], namedLayouts: [] },
  };
  const routeTable = join(directory, 'generated-routes.ts');
  writeFileSync(
    routeTable,
    compileRouteTable(
      scan,
      join(directory, 'routes'),
      join(directory, 'middleware'),
      join(directory, 'crons'),
      join(directory, 'queues'),
      null,
      {
        runtimeEnvPath: runtimeSource('env/runtime.ts'),
        projectRoot: directory,
        homeDir: tmpdir(),
        reactRefresh: false,
        auth: null,
        assetsDir: 'assets',
      },
      null,
      60,
    ),
  );
  const entry = join(directory, 'generated-worker.ts');
  writeFileSync(
    entry,
    compileWorkerEntry({
      runtimeEnvPath: runtimeSource('env/runtime.ts'),
      assetsDir: 'assets',
      isr: { runtimePath: join(import.meta.dirname, '../../../isr/src/runtime.ts') },
      image: {
        config: resolveImageConfig({ path: '/img' }, { root: directory, dev: false }),
        digests,
      },
    }),
  );
  const output = join(directory, 'output');
  // Vitest runs with NODE_ENV=test, which Vite builds as development.
  const nodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    await build({
      configFile: false,
      logLevel: 'silent',
      plugins: [
        {
          name: 'image-endpoint-fixture',
          enforce: 'pre',
          resolveId(id) {
            if (id.endsWith('/dist/runtime/routing/index.mjs')) {
              return runtimeSource('routing/index.ts');
            }
            return id === 'virtual:void-routes' ? routeTable : null;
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
  } finally {
    process.env.NODE_ENV = nodeEnv;
  }
  runtime = new Miniflare(
    convertV4MiniflareOptions({
      compatibilityDate: '2026-07-01',
      compatibilityFlags: ['nodejs_compat'],
      modules: true,
      modulesRoot: output,
      scriptPath: join(output, 'worker.mjs'),
      images: { binding: 'IMAGES' },
      kvNamespaces: ['ISR_CACHE'],
      assets: {
        directory: client,
        binding: 'ASSETS',
        run_worker_first: true,
        routerConfig: { has_user_worker: true },
        assetConfig: { not_found_handling: 'none' },
      },
    }),
  );
}, 120_000);

afterAll(async () => {
  await runtime?.dispose();
  if (directory) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('image endpoint in a generated Worker', () => {
  it('resizes and converts a PNG with the local Images binding', async () => {
    const png = await image('url=%2Fhero.png&w=64&q=75');
    expect(png.response.status).toBe(200);
    expect(png.response.headers.get('content-type')).toBe('image/png');
    expect(pngWidth(png.bytes)).toBe(64);
    expect(png.response.headers.get('content-length')).toBe(String(png.bytes.byteLength));
    // The binding never enlarges an image.
    expect(pngWidth((await image('url=%2Fhero.png&w=128&q=75')).bytes)).toBe(100);
    const webp = await image('url=%2Fhero.png&w=64&q=75', { accept: 'image/webp,*/*' });
    expect(webp.response.headers.get('content-type')).toBe('image/webp');
    expect(String.fromCharCode(...webp.bytes.subarray(8, 12))).toBe('WEBP');
  });

  it('answers image.path before ISR and the app, and leaves other paths to them', async () => {
    const page = await runtime!.dispatchFetch('https://app.test/page');
    await page.arrayBuffer();
    expect(page.headers.get('x-isr-cache')).not.toBeNull();
    expect(page.headers.get('x-user-middleware')).toBe('ran');

    const { response } = await image('url=%2Fhero.png&w=32&q=75');
    expect(response.status).toBe(200);
    expect(response.headers.get('x-isr-cache')).toBeNull();
    expect(response.headers.get('x-user-middleware')).toBeNull();
    const post = await image('url=%2Fhero.png&w=32&q=75', { method: 'POST' });
    expect(post.response.status).toBe(405);

    const moved = await runtime!.dispatchFetch('https://app.test/_void/image?url=%2Fhero.png');
    expect(await moved.text()).toBe('app');
  });

  it('applies middleware that guards the source path', async () => {
    const direct = await runtime!.dispatchFetch('https://app.test/members/premium.png');
    await direct.arrayBuffer();
    expect(direct.status).toBe(401);
    const { response, bytes } = await image('url=%2Fmembers%2Fpremium.png&w=64&q=75');
    expect([response.status, new TextDecoder().decode(bytes)]).toEqual([
      401,
      '"url" parameter is valid but internal response is invalid',
    ]);
  });

  it('caches a public file under its content digest', async () => {
    const { response } = await image('url=%2Fhero.png&w=48&q=75');
    expect(response.headers.get('cache-control')).toBe('public, max-age=14400, must-revalidate');
    const caches = await runtime!.getCaches();
    const key = `https://app.test/img?url=%2Fhero.png&w=48&q=75&__void_img_fmt=auto&__void_img_v=2&__void_img_src=${digests['/hero.png']}`;
    // The cache write finishes after the response, through waitUntil.
    await vi.waitFor(async () => {
      const entry = await caches.default.match(key);
      expect(entry?.headers.get('cache-control')).toBe('public, max-age=31536000');
      await entry?.arrayBuffer();
    });
    const hit = await image('url=%2Fhero.png&w=48&q=75');
    expect(hit.response.headers.get('x-void-image-cache')).toBe('HIT');
  });

  it('serves a fingerprinted ?image file immutable, on a hit too', async () => {
    const query = `url=${encodeURIComponent('/' + HASHED)}&w=64&q=75`;
    const first = await image(query);
    expect(first.response.headers.get('cache-control')).toBe(
      'public, max-age=315360000, immutable',
    );
    await vi.waitFor(async () => {
      const hit = await image(query);
      expect(hit.response.headers.get('x-void-image-cache')).toBe('HIT');
      expect(hit.response.headers.get('cache-control')).toBe(
        'public, max-age=315360000, immutable',
      );
    });
  });

  it('renders a generated route image once for every width', async () => {
    const renders = async () =>
      (
        (await (await runtime!.dispatchFetch('https://app.test/api/renders')).json()) as {
          count: number;
        }
      ).count;
    const before = await renders();
    const first = await image('url=%2Fog%2Fhello&w=64&q=75');
    expect(first.response.status).toBe(200);
    expect(pngWidth(first.bytes)).toBe(64);
    expect(first.response.headers.get('cache-control')).toBe(
      'public, max-age=3600, must-revalidate',
    );
    await vi.waitFor(async () => {
      const hit = await image('url=%2Fog%2Fhello&w=64&q=75');
      expect(hit.response.headers.get('x-void-image-cache')).toBe('HIT');
    });
    // The stored copy of the route's PNG makes the next width.
    const wider = await image('url=%2Fog%2Fhello&w=96&q=75');
    expect(pngWidth(wider.bytes)).toBe(96);
    expect(await renders()).toBe(before + 1);
  });
});

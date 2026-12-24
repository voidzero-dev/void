/**
 * How a platform serves an app's built files, end to end: two versions of a real Pages app, built
 * as a platform build, each behind Cloudflare's asset layer with the rules that build produced,
 * and the real dispatch Worker in front. Counts how often the app's Worker runs.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { recentAssetDeploymentsKey } from '@voidcloud/api/routing-records';
import { rolldown } from 'rolldown';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vite-plus/test';
import { createIsolatedPlayground } from '../../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../../test/integration-helpers.ts';

const workspaceRoot = fileURLToPath(new URL('../../../../../', import.meta.url).href);
const PROJECT = 'proj_builtfiles';
const SLUG = 'built-files';
const IMMUTABLE = 'public, max-age=31536000, immutable';

type LocalPlatform = {
  ready: Promise<unknown>;
  dispatchFetch(url: string, init?: { headers?: Record<string, string> }): Promise<Response>;
  getKVNamespace(
    binding: string,
    worker: string,
  ): Promise<{ put(key: string, value: string): Promise<void> }>;
  getR2Bucket(
    binding: string,
    worker: string,
  ): Promise<{ put(key: string, value: Uint8Array | string): Promise<object> }>;
  dispose(): Promise<void>;
};
type MiniflareModule = {
  Miniflare: new (options: Record<string, unknown>) => LocalPlatform;
  convertV4MiniflareOptions(options: Record<string, unknown>): Record<string, unknown>;
};
type Version = 'v1' | 'v2';
type WorkerFile = { type: string; path: string; contents: string };
type BuiltApp = {
  clientDir: string;
  /** Every deployed file, from its URL path to its bytes. */
  files: Map<string, Uint8Array>;
  modulesRoot: string;
  modules: Array<WorkerFile>;
  assetConfig: { run_worker_first?: Array<string>; not_found_handling?: string };
  compatibilityDate: string;
  compatibilityFlags: Array<string>;
};

/** Counts the requests that reach the app's own Worker, and answers how many did. */
const COUNTED_ENTRY = `
import app from './index.js';
export * from './index.js';
let runs = 0;
export default class extends app {
  async fetch(request) {
    if (request.headers.has('x-take-runs')) {
      const taken = runs;
      runs = 0;
      return Response.json(taken);
    }
    runs++;
    return super.fetch(request);
  }
}
`;

let playground: IsolatedPlayground;
let miniflare: MiniflareModule;
let dispatchCode: string;
let platform: LocalPlatform;
const built = {} as Record<Version, BuiltApp>;

async function listFiles(dir: string, prefix = ''): Promise<Array<string>> {
  const entries = await readdir(join(dir, prefix), { withFileTypes: true });
  const nested = await Promise.all(
    entries.map((entry) => {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      return entry.isDirectory() ? listFiles(dir, path) : [path];
    }),
  );
  return nested.flat();
}

function runPlatformBuild(cwd: string): Promise<void> {
  const vp = join(workspaceRoot, 'node_modules/vite-plus/bin/vp');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath as string, [vp, 'build'], {
      cwd,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        VOID_DEPLOY_PROJECT_ID: PROJECT,
        VOID_DEPLOY_BUILD: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`vp build exited with ${String(code)}\n${output}`)),
    );
  });
}

async function buildVersion(version: Version): Promise<BuiltApp> {
  await runPlatformBuild(playground.root);
  const dist = join(playground.root, 'deployed', version);
  await cp(join(playground.root, 'dist'), dist, { recursive: true });
  const clientDir = join(dist, 'client');
  const modulesRoot = join(dist, 'ssr');
  const config = JSON.parse(await readFile(join(modulesRoot, 'wrangler.json'), 'utf8')) as {
    assets: BuiltApp['assetConfig'];
    compatibility_date: string;
    compatibility_flags?: Array<string>;
  };
  const files = await Promise.all(
    (await listFiles(clientDir)).map(
      async (file) => ['/' + file, new Uint8Array(await readFile(join(clientDir, file)))] as const,
    ),
  );
  const modules = await Promise.all(
    (await listFiles(modulesRoot))
      .filter((file) => /\.m?js$/.test(file))
      .map(async (file) => ({
        type: 'ESModule',
        path: join(modulesRoot, file),
        contents: await readFile(join(modulesRoot, file), 'utf8'),
      })),
  );
  return {
    clientDir,
    files: new Map(files),
    modulesRoot,
    modules: [
      { type: 'ESModule', path: join(modulesRoot, 'counted.js'), contents: COUNTED_ENTRY },
      ...modules,
    ],
    assetConfig: config.assets,
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags ?? [],
  };
}

async function bundleDispatch(): Promise<string> {
  const build = await rolldown({
    input: fileURLToPath(new URL('./fixtures/built-files/dispatch.ts', import.meta.url).href),
    external: [/^cloudflare:/, /^node:/],
    platform: 'neutral',
  });
  try {
    const { output } = await build.generate({ format: 'esm', codeSplitting: false });
    return output[0].code;
  } finally {
    await build.close();
  }
}

/** Both versions deployed and nothing cached yet; v1 is live. */
async function startPlatform(): Promise<void> {
  platform = new miniflare.Miniflare(
    miniflare.convertV4MiniflareOptions({
      workers: [
        {
          name: 'dispatch',
          modules: true,
          script: dispatchCode,
          compatibilityDate: '2026-02-12',
          kvNamespaces: ['ROUTING', 'STATIC_ASSETS'],
          r2Buckets: ['STATIC_ASSETS_R2'],
          serviceBindings: { v1: 'v1', v2: 'v2' },
        },
        ...Object.entries(built).map(([name, app]) => ({
          name,
          modulesRoot: app.modulesRoot,
          modules: app.modules,
          compatibilityDate: app.compatibilityDate,
          compatibilityFlags: app.compatibilityFlags,
          bindings: { __PROJECT_ID: PROJECT, __VOID_ACCESS_IDENTITY: '2' },
          assets: {
            directory: app.clientDir,
            binding: 'ASSETS',
            run_worker_first: app.assetConfig.run_worker_first,
            routerConfig: { has_user_worker: true },
            assetConfig: { not_found_handling: app.assetConfig.not_found_handling },
          },
        })),
      ],
    }),
  );
  await platform.ready;
  const [routing, bucket] = await Promise.all([
    platform.getKVNamespace('ROUTING', 'dispatch'),
    platform.getR2Bucket('STATIC_ASSETS_R2', 'dispatch'),
  ]);
  for (const [version, { files }] of Object.entries(built)) {
    const manifest: Record<string, string> = {};
    for (const [path, bytes] of files) {
      const hash = createHash('sha256').update(bytes).digest('hex');
      manifest[path] = '!' + hash;
      await bucket.put(`assets/${PROJECT}/${hash}`, bytes);
    }
    await routing.put(`manifest:${version}`, JSON.stringify(manifest));
  }
  await bucket.put(
    recentAssetDeploymentsKey(PROJECT),
    JSON.stringify({ deployments: ['v2', 'v1'] }),
  );
  await makeLive('v1');
}

async function makeLive(version: Version): Promise<void> {
  const routing = await platform.getKVNamespace('ROUTING', 'dispatch');
  await routing.put(
    SLUG,
    JSON.stringify({
      type: 'void',
      ssr: true,
      workerName: version,
      version,
      projectId: PROJECT,
      hashedAssetsPrefix: 'assets',
      assetManifestId: version,
      assetConfig: built[version].assetConfig,
    }),
  );
}

const visit = (path: string, headers: Record<string, string> = {}) =>
  platform.dispatchFetch(`https://${SLUG}.void.app${path}`, { headers });

/** How often the app's Worker ran since the last call. Prerendering aside, only the live one runs. */
async function takeWorkerRuns(): Promise<number> {
  const response = await visit('/__runs/take', { 'x-take-runs': '1' });
  return await response.json<number>();
}

const control = async (path: string) =>
  await (await platform.dispatchFetch(`https://control.test${path}`)).json<number>();

/** Loads a page the way a browser does: the document, then the files it links. */
async function loadPage(headers: Record<string, string> = {}): Promise<Array<Response>> {
  const document = await visit('/', { Accept: 'text/html', ...headers });
  const html = await document.text();
  expect(document.status, html).toBe(200);
  const linked = [...html.matchAll(/(?:src|href)="(\/(?:assets\/|favicon)[^"]+)"/g)].map(
    ([, path]) => path,
  );
  expect(linked.length).toBeGreaterThan(3);
  const files = await Promise.all([...new Set(linked)].map((path) => visit(path, headers)));
  for (const file of files) {
    expect(file.status).toBe(200);
    await file.arrayBuffer();
  }
  return files;
}

/** The fingerprinted scripts that v2 replaced. */
const replacedScripts = () =>
  [...built.v1.files.keys()].filter(
    (path) => /^\/assets\/.*\.js$/.test(path) && !built.v2.files.has(path),
  );

beforeAll(async () => {
  playground = await createIsolatedPlayground(workspaceRoot, 'playground/named-layouts');
  await mkdir(join(playground.root, 'public'), { recursive: true });
  await writeFile(
    join(playground.root, 'public/favicon.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg"/>',
  );
  const layout = join(playground.root, 'pages/layout.tsx');
  const source = await readFile(layout, 'utf8');
  const pageCode = (version: string) =>
    `import './built.css';\nglobalThis.__release = '${version}';\n${source}`;
  const styles = (color: string) => `.built { color: ${color}; }\n`;
  await writeFile(join(playground.root, 'pages/built.css'), styles('red'));
  await writeFile(layout, pageCode('one'));
  built.v1 = await buildVersion('v1');
  await writeFile(join(playground.root, 'pages/built.css'), styles('blue'));
  await writeFile(layout, pageCode('two'));
  // v2 also has middleware for one directory of public files.
  await mkdir(join(playground.root, 'public/files'));
  await writeFile(join(playground.root, 'public/files/report.js'), 'secret report');
  await mkdir(join(playground.root, 'middleware'));
  await writeFile(
    join(playground.root, 'middleware/01.files.ts'),
    "export const paths = ['/files/**'];\nexport default async (c) => c.text('denied', 401);\n",
  );
  built.v2 = await buildVersion('v2');

  dispatchCode = await bundleDispatch();
  const require = createRequire(import.meta.url);
  const miniflarePath = createRequire(require.resolve('wrangler')).resolve('miniflare');
  miniflare = (await import(pathToFileURL(miniflarePath).href)) as MiniflareModule;
}, 180_000);

afterAll(async () => {
  await playground?.cleanup();
});

beforeEach(startPlatform, 60_000);
afterEach(async () => {
  await platform?.dispose();
});

describe('built files on a platform', () => {
  it.each([
    ['a visitor', {}],
    ['someone signed in', { Cookie: 'session=1' }],
  ])("runs the app's Worker only for the page when %s loads it", async (_who, headers) => {
    await takeWorkerRuns();
    const files = await loadPage(headers);
    expect(await takeWorkerRuns()).toBe(1);
    for (const file of files) {
      expect(file.headers.get('Cache-Control')).toBe(IMMUTABLE);
    }

    const favicon = await visit('/favicon.svg', headers);
    expect(favicon.status).toBe(200);
    expect(favicon.headers.get('Cache-Control')).toBe('public, max-age=0, must-revalidate');
    expect(await takeWorkerRuns()).toBe(0);
  });

  it('answers every file of the replaced version at a location with nothing cached', async () => {
    await makeLive('v2');
    await control('/delay?ms=300');
    const scripts = replacedScripts();
    expect(scripts.length).toBeGreaterThan(0);
    const statuses = await Promise.all(
      scripts.map(async (path) => {
        const response = await visit(path);
        await response.arrayBuffer();
        return response.status;
      }),
    );
    expect(statuses.filter((status) => status !== 200)).toEqual([]);
  });

  it.each([
    ['a visitor', {}],
    ['someone signed in', { Cookie: 'session=1' }],
  ])('finds a replaced file once and then serves it cached to %s', async (_who, headers) => {
    await makeLive('v2');
    const [script] = replacedScripts();
    await takeWorkerRuns();
    await control('/reads');
    const requests: Array<{ status: number; storageReads: number }> = [];
    for (let i = 0; i < 3; i++) {
      const response = await visit(script, headers);
      expect(response.headers.get('Cache-Control')).toBe(IMMUTABLE);
      await response.arrayBuffer();
      requests.push({ status: response.status, storageReads: await control('/reads') });
    }
    expect(requests.map(({ status }) => status)).toEqual([200, 200, 200]);
    expect(requests.slice(1).map(({ storageReads }) => storageReads)).toEqual([0, 0]);
    expect(await takeWorkerRuns()).toBe(0);
  });

  it('runs middleware for a public file requested at any path that reaches it', async () => {
    await makeLive('v2');
    expect(built.v2.assetConfig.run_worker_first).toContain('!/assets/*.js');
    await takeWorkerRuns();
    const visitors: Array<Record<string, string>> = [{}, { Cookie: 'session=1' }];
    for (const headers of visitors) {
      for (const path of ['/files/report.js', '//files/report.js', '/files/%72eport.js']) {
        const response = await visit(path, headers);
        expect(response.status, path).toBe(401);
        expect(await response.text()).toBe('denied');
      }
      // These match the rule that skips the Worker, but no file under the assets folder.
      for (const path of ['/assets/..%2Ffiles%2Freport.js', '/assets//..%2Ffiles/report.js']) {
        const response = await visit(path, headers);
        expect(response.status, path).toBe(404);
        expect(await response.text()).not.toContain('secret');
      }
    }
    // `//files` redirects to `/files`, which runs the app again. The last two paths never run it.
    expect(await takeWorkerRuns()).toBe(8);
  });

  it('still sends a missing page and an unknown path in the assets folder to the app', async () => {
    await takeWorkerRuns();
    for (const path of ['/no-such-page', '/assets/no-extension']) {
      expect((await visit(path)).status).toBe(404);
    }
    expect(await takeWorkerRuns()).toBe(2);
  });
});

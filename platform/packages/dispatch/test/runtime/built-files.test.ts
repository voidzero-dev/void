/**
 * How a platform finds a built file that only the other side of a cutover has, end to end: two
 * versions of a real Pages app, each deployed by the built CLI and served behind Cloudflare's asset
 * layer with the rules that deploy sent, and the real dispatch Worker in front.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { recentAssetDeploymentsKey } from '@voidcloud/api/routing-records';
import { rolldown } from 'rolldown';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vite-plus/test';
import { savePlatformConnection } from '../../../../../packages/void/src/cli/platform-registry.ts';
import {
  startFakePlatform,
  successScenario,
} from '../../../../../packages/void/test/helpers/fake-platform.ts';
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
type DeployedManifest = {
  type?: string;
  ssr?: boolean;
  hashedAssetsPrefix?: string;
  headerRules?: Array<{ pattern: string; headers: Array<[string, string]> }>;
  assetConfig: { run_worker_first?: Array<string>; not_found_handling?: string };
  compatibilityDate?: string;
  compatibilityFlags?: Array<string>;
};
type BuiltApp = {
  clientDir: string;
  /** Every deployed file, from its URL path to its bytes. */
  files: Map<string, Uint8Array>;
  modulesRoot: string;
  modules: Array<WorkerFile>;
  manifest: DeployedManifest;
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

const NO_CACHE = 'no-cache';
const REVALIDATE = 'public, max-age=0, must-revalidate';
/**
 * The policy each kind of file gets with each kind of header rule, which has a file type of its own.
 * Only a file that no rule gives another policy can be `found` once another version replaced it.
 */
const RULE_CASES: Array<{
  rule: string;
  name?: string;
  type: string;
  fingerprinted: string;
  publicFile: string;
  found: boolean;
}> = [
  { rule: 'no rule', type: 'png', fingerprinted: IMMUTABLE, publicFile: REVALIDATE, found: true },
  {
    rule: 'a rule that repeats the default',
    type: 'svg',
    fingerprinted: IMMUTABLE,
    publicFile: IMMUTABLE,
    found: true,
  },
  {
    rule: 'a different rule',
    type: 'webp',
    fingerprinted: NO_CACHE,
    publicFile: NO_CACHE,
    found: false,
  },
  {
    rule: 'a policy that is removed',
    type: 'gif',
    fingerprinted: REVALIDATE,
    publicFile: REVALIDATE,
    found: false,
  },
  {
    rule: 'a policy that is removed, with a tab',
    type: 'bmp',
    fingerprinted: REVALIDATE,
    publicFile: REVALIDATE,
    found: false,
  },
  {
    rule: 'a different rule that a later one overrides with the default',
    type: 'avif',
    fingerprinted: IMMUTABLE,
    publicFile: IMMUTABLE,
    found: false,
  },
  {
    rule: 'the default that a later rule overrides',
    type: 'ico',
    fingerprinted: NO_CACHE,
    publicFile: NO_CACHE,
    found: false,
  },
  {
    rule: 'a different rule for another host only',
    type: 'jpg',
    fingerprinted: REVALIDATE,
    publicFile: REVALIDATE,
    found: false,
  },
  {
    rule: 'a different rule and a later default for a :name, which the router reads as text',
    type: 'ttf',
    fingerprinted: NO_CACHE,
    publicFile: NO_CACHE,
    found: false,
  },
  {
    rule: 'a different rule and a later default for a decoded name, which the router never matches',
    name: 'my case',
    type: 'apng',
    fingerprinted: NO_CACHE,
    publicFile: NO_CACHE,
    found: false,
  },
];
const HEADER_RULES = `{
  '/assets/*.svg': ['Cache-Control: ${IMMUTABLE}'],
  '/files/*.svg': ['Cache-Control: ${IMMUTABLE}'],
  '/*.webp': ['Cache-Control: ${NO_CACHE}'],
  '/*.avif': ['Cache-Control: ${NO_CACHE}'],
  '/assets/*.avif': ['Cache-Control: ${IMMUTABLE}'],
  '/files/*.avif': ['Cache-Control: ${IMMUTABLE}'],
  '/*.ico': ['Cache-Control: ${IMMUTABLE}'],
  '/assets/*.ico': ['Cache-Control: ${NO_CACHE}'],
  '/files/*.ico': ['Cache-Control: ${NO_CACHE}'],
  '/*.apng': ['Cache-Control: ${NO_CACHE}'],
  '/assets/my case-*': ['Cache-Control: ${IMMUTABLE}'],
  '/files/my case*': ['Cache-Control: ${IMMUTABLE}'],
}`;
const HEADERS_FILE = `/*.gif
  ! Cache-Control
/*.bmp
  !\tCache-Control
https://another.void.app/*.jpg
  Cache-Control: ${NO_CACHE}
/*.ttf
  Cache-Control: ${NO_CACHE}
/assets/:file.ttf
  Cache-Control: ${IMMUTABLE}
/files/:file.ttf
  Cache-Control: ${IMMUTABLE}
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

/** Deploys the app to a stand-in for the platform's API, and returns the manifest it was sent. */
async function deployToFakePlatform(cwd: string): Promise<DeployedManifest> {
  const api = await startFakePlatform({
    scenario: { ...successScenario(), workerModuleStore: {} },
    timeScale: 0.001,
  });
  try {
    await mkdir(join(cwd, '.void'), { recursive: true });
    await writeFile(
      join(cwd, '.void/project.json'),
      JSON.stringify({ projectId: api.projectId, slug: api.projectSlug, platformUrl: api.url }),
    );
    const registry = join(cwd, '.void/registry');
    savePlatformConnection(
      {
        accountId: null,
        apiUrl: api.url,
        applicationDomain: 'void.test',
        displayName: 'Fake platform',
        installationId: null,
        kind: 'connected',
        proxyUrl: api.url,
      },
      registry,
    );
    await new Promise<void>((resolve, reject) => {
      const cli = join(workspaceRoot, 'packages/void/dist/cli/cli.mjs');
      const child = spawn(process.execPath as string, [cli, 'deploy', '--platform', 'void'], {
        cwd,
        env: {
          ...process.env,
          NODE_ENV: 'production',
          VOID_API_URL: api.url,
          VOID_TOKEN: 'fake-token',
          VOID_PLATFORM_REGISTRY_DIR: registry,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
      child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(`void deploy exited with ${String(code)}\n${output}`));
        }
      });
    });
    const [request] = api.deployRequests as Array<{ manifest: DeployedManifest }>;
    return request.manifest;
  } finally {
    await api.close();
  }
}

async function buildVersion(version: Version): Promise<BuiltApp> {
  const manifest = await deployToFakePlatform(playground.root);
  const dist = join(playground.root, 'deployed', version);
  await cp(join(playground.root, 'dist'), dist, { recursive: true });
  const clientDir = join(dist, 'client');
  // Miniflare would apply this file. A platform leaves its rules to dispatch.
  await rm(join(clientDir, '_headers'));
  const modulesRoot = join(dist, 'ssr');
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
    manifest,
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
          compatibilityDate: app.manifest.compatibilityDate,
          compatibilityFlags: app.manifest.compatibilityFlags,
          bindings: { __PROJECT_ID: PROJECT, __VOID_ACCESS_IDENTITY: '2' },
          assets: {
            directory: app.clientDir,
            binding: 'ASSETS',
            run_worker_first: app.manifest.assetConfig.run_worker_first,
            routerConfig: { has_user_worker: true },
            assetConfig: { not_found_handling: app.manifest.assetConfig.not_found_handling },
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
    await Promise.all(
      Array.from(files, async ([path, bytes]) => {
        const hash = createHash('sha256').update(bytes).digest('hex');
        manifest[path] = '!' + hash;
        await bucket.put(`assets/${PROJECT}/${hash}`, bytes);
      }),
    );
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
      ssr: built[version].manifest.ssr,
      workerName: version,
      version,
      projectId: PROJECT,
      hashedAssetsPrefix: built[version].manifest.hashedAssetsPrefix,
      assetManifestId: version,
      headerRules: built[version].manifest.headerRules,
      assetConfig: built[version].manifest.assetConfig,
    }),
  );
}

type Answer = { status: number; headers: Headers; body: string };

/** Asks dispatch, and reads the body at once: Miniflare drops one that waits for other requests. */
async function ask(url: string, headers: Record<string, string> = {}): Promise<Answer> {
  const response = await platform.dispatchFetch(url, { headers });
  const body = await response.text();
  return { status: response.status, headers: response.headers, body };
}

const visit = (path: string, headers?: Record<string, string>) =>
  ask(`https://${SLUG}.void.app${path}`, headers);

/** How often the app's Worker ran since the last call. Prerendering aside, only the live one runs. */
async function takeWorkerRuns(): Promise<number> {
  return Number((await visit('/__runs/take', { 'x-take-runs': '1' })).body);
}

const control = async (path: string) => Number((await ask(`https://control.test${path}`)).body);

/** The fingerprinted scripts that only `version` has. */
const scriptsOnlyIn = (version: Version) => {
  const other = built[version === 'v1' ? 'v2' : 'v1'].files;
  return [...built[version].files.keys()].filter(
    (path) => /^\/assets\/.*\.js$/.test(path) && !other.has(path),
  );
};

beforeAll(async () => {
  playground = await createIsolatedPlayground(workspaceRoot, 'playground/named-layouts');
  await mkdir(join(playground.root, 'public'), { recursive: true });
  await writeFile(join(playground.root, 'public/_headers'), HEADERS_FILE);
  const config = join(playground.root, 'void.config.ts');
  await writeFile(
    config,
    (await readFile(config, 'utf8')).replace(
      'routing: {',
      `routing: {\n headers: ${HEADER_RULES},`,
    ),
  );
  const writeRuleCases = async (version: string) => {
    for (const directory of ['table', 'public/files']) {
      await mkdir(join(playground.root, directory), { recursive: true });
      for (const { name = 'case', type } of RULE_CASES) {
        await writeFile(join(playground.root, directory, `${name}.${type}`), `${type} ${version}`);
      }
    }
  };
  const layout = join(playground.root, 'pages/layout.tsx');
  const source = await readFile(layout, 'utf8');
  const pageCode = (version: string) =>
    `import './built.css';\nglobalThis.__chunks = import.meta.glob('../chunks/*.js');\nglobalThis.__table = import.meta.glob('../table/*', { query: '?url&no-inline', eager: true, import: 'default' });\nglobalThis.__release = '${version}';\n${source}`;
  const writeChunks = async (version: string) => {
    await mkdir(join(playground.root, 'chunks'), { recursive: true });
    for (let i = 0; i < 50; i++) {
      await writeFile(
        join(playground.root, `chunks/part-${i}.js`),
        `export default '${version} ${i}';`,
      );
    }
  };
  const styles = (color: string) => `.built { color: ${color}; }\n`;
  await writeFile(join(playground.root, 'pages/built.css'), styles('red'));
  await writeFile(layout, pageCode('one'));
  await writeChunks('one');
  await writeRuleCases('one');
  built.v1 = await buildVersion('v1');
  await writeFile(join(playground.root, 'pages/built.css'), styles('blue'));
  await writeFile(layout, pageCode('two'));
  await writeChunks('two');
  await writeRuleCases('two');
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

/** Asks for every script only `version` has at once, at a location with nothing cached. */
async function expectAllScripts(version: Version, headers: Record<string, string>): Promise<void> {
  await control('/delay?ms=600');
  const scripts = scriptsOnlyIn(version);
  expect(scripts.length).toBeGreaterThanOrEqual(50);
  const answers = await Promise.all(scripts.map((path) => visit(path, headers)));
  expect(answers.filter(({ status }) => status !== 200)).toEqual([]);
  for (const [index, { body }] of answers.entries()) {
    expect(body).toBe(new TextDecoder().decode(built[version].files.get(scripts[index])));
  }
}

describe('built files across a cutover', () => {
  it.each([
    ['a visitor', {}],
    ['someone signed in', { Cookie: 'session=1' }],
  ])(
    'answers many replaced files at once at a location with nothing cached, for %s',
    async (_who, headers) => {
      // A page that is still loading when the next version goes live.
      await makeLive('v2');
      await expectAllScripts('v1', headers);
    },
  );

  it.each([
    ['a visitor', {}],
    ['someone signed in', { Cookie: 'session=1' }],
  ])(
    'answers a new page whose files are asked of the old version during a cutover, for %s',
    async (_who, headers) => {
      // This location still has the old routing record, and the deploy has not committed.
      const bucket = await platform.getR2Bucket('STATIC_ASSETS_R2', 'dispatch');
      await bucket.put(
        recentAssetDeploymentsKey(PROJECT),
        JSON.stringify({
          deployments: ['v1'],
          pending: 'v2',
          pendingUntil: Date.now() + 60_000,
        }),
      );
      await expectAllScripts('v2', headers);
    },
  );

  it.each([
    ['a visitor', {}],
    ['someone signed in', { Cookie: 'session=1' }],
  ])('looks a replaced file up once, and asks the app each time, for %s', async (_who, headers) => {
    await makeLive('v2');
    const [script] = scriptsOnlyIn('v1');
    await takeWorkerRuns();
    await control('/reads');
    const storageReads: Array<number> = [];
    for (let i = 0; i < 3; i++) {
      const response = await visit(script, headers);
      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('private, no-store');
      storageReads.push(await control('/reads'));
    }
    expect(storageReads[0]).toBeGreaterThan(0);
    expect(storageReads.slice(1)).toEqual([0, 0]);
    expect(await takeWorkerRuns()).toBe(3);
  });

  it.each(RULE_CASES)(
    'keeps the policy of every kind of file, and finds a replaced one if it is immutable, with $rule',
    async ({ name = 'case', type, fingerprinted, publicFile, found }) => {
      const ask = async (path: string) => {
        const { status, headers, body } = await visit(encodeURI(path));
        return { status, cacheControl: headers.get('Cache-Control'), body };
      };
      const current = [...built.v1.files.keys()].find(
        (path) => path.startsWith(`/assets/${name}-`) && path.endsWith(`.${type}`),
      )!;
      const file = { status: 200, body: `${type} one` };
      expect(await ask(current)).toEqual({ ...file, cacheControl: fingerprinted });
      expect(await ask(`/files/${name}.${type}`)).toEqual({ ...file, cacheControl: publicFile });

      await makeLive('v2');
      const missing = { status: 404, cacheControl: 'no-store' };
      expect(await ask(current)).toMatchObject(
        found ? { ...file, cacheControl: 'private, no-store' } : missing,
      );
      expect(await ask(`/assets/gone-abcdefgh.${type}`)).toMatchObject(missing);
    },
  );
});

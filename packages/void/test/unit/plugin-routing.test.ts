import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, normalizePath } from 'vite';
import type { ConfigEnv, ResolvedConfig, RunnableDevEnvironment, UserConfig } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { createVitest } from 'vite-plus/test/node';
import { pathExists } from '../../../../test/path-exists.ts';
import { analyzeApplicationSync } from '../../src/application-analysis.ts';
import { GENERATED_ASSET_HEADERS_MARKER } from '../../src/asset-worker-bypass.ts';
// oxlint-disable-next-line import/no-namespace -- The test replaces or spies on members of the module object.
import * as authConfig from '../../src/auth/config.ts';
import { prepareProject } from '../../src/codegen/prepare.ts';
import { ensureProjectTsconfig } from '../../src/codegen/project-tsconfig.ts';
import { readConfig } from '../../src/config.ts';
import { scanDurableObjectModules } from '../../src/durable/scan.ts';
import { routingPlugin } from '../../src/plugin-routing.ts';
import { readProjectPaths } from '../../src/project-paths.ts';
import { getHookHandler } from '../helpers/vite-hooks.ts';

const tempDirs: Array<string> = [];

async function createTempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-routing-'));
  tempDirs.push(root);
  await mkdir(join(root, 'routes'), { recursive: true });
  await mkdir(join(root, 'src'), { recursive: true });
  return root;
}

async function createBareTempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-routing-'));
  tempDirs.push(root);
  return root;
}

type RoutingPlugin = ReturnType<typeof routingPlugin>;

function createRoutingPlugin(
  root: string,
  options: Omit<Parameters<typeof routingPlugin>[1], 'getApplicationAnalysis'>,
): RoutingPlugin {
  return routingPlugin(root, {
    ...options,
    getApplicationAnalysis: (environment) =>
      analyzeApplicationSync(root, { config: readConfig(root), environment }),
  });
}

function runConfig(plugin: RoutingPlugin, env: ConfigEnv): void {
  (getHookHandler(plugin.config) as (config: UserConfig, env: ConfigEnv) => unknown)({}, env);
}

function resolveConfig(
  plugin: RoutingPlugin,
  command: 'build' | 'serve',
  plugins: Array<{ name: string }> = [],
): void {
  getHookHandler<(config: ResolvedConfig) => void>(plugin.configResolved)({
    build: { assetsDir: 'assets' },
    command,
    mode: command === 'build' ? 'production' : 'development',
    plugins,
  } as unknown as ResolvedConfig);
}

async function runBuildStart(plugin: RoutingPlugin, warn = vi.fn()): Promise<void> {
  await (getHookHandler(plugin.buildStart) as () => Promise<void>).call({
    meta: { watchMode: false },
    warn,
  } as never);
}

function fakeDevServer(
  moduleIds: Array<string> = [],
  extraEnvironments: Record<string, unknown> = {},
) {
  const handlers = new Map<string, Array<(path: string) => Promise<void> | void>>();
  const invalidated: Array<string> = [];
  const restart = vi.fn(async () => {});
  const logError = vi.fn();
  const modules = new Map(moduleIds.map((id) => [id, { id }]));
  const server = {
    config: { root: tmpdir(), server: { watch: null }, logger: { error: logError } },
    watcher: {
      // Each test emits its own changes. With FSEvents, Void doesn't look for dropped ones.
      options: { useFsEvents: true },
      close: async () => {},
      on(event: string, handler: (path: string) => Promise<void> | void) {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      },
    },
    environments: {
      ...extraEnvironments,
      void_worker: {
        moduleGraph: {
          getModuleById(id: string) {
            return modules.get(id);
          },
          invalidateModule(mod: { id: string }) {
            invalidated.push(mod.id);
          },
        },
        hot: { send() {} },
      },
    },
    restart,
  };
  async function emit(event: string, path: string): Promise<void> {
    for (const handler of handlers.get(event) ?? []) {
      await handler(path);
    }
  }
  return { server, invalidated, restart, emit, logError };
}

async function startDevServer(
  plugin: RoutingPlugin,
  moduleIds?: Array<string>,
  extraEnvironments?: Record<string, unknown>,
) {
  const dev = fakeDevServer(moduleIds, extraEnvironments);
  await (getHookHandler(plugin.configureServer) as (server: unknown) => Promise<void>)(dev.server);
  return dev;
}

const PAGE_MODULE_IDS = [
  '\0virtual:void-pages-renderer',
  '\0virtual:void-pages-client',
  'virtual:void-routes',
];

describe('routingPlugin', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  // jiti runs void.config.ts as CommonJS, so a file the config requires is one of its inputs too.
  // Vite sets up a new plugin on each config load, as on a restart or the next build.
  it('routes from the sourceDir a file the config requires names, once that file changes', async () => {
    const root = await createBareTempRoot();
    await mkdir(join(root, 'routes'), { recursive: true });
    await mkdir(join(root, 'app', 'routes'), { recursive: true });
    await writeFile(join(root, 'routes', 'first.ts'), 'export const GET = () => new Response();\n');
    await writeFile(
      join(root, 'app', 'routes', 'second.ts'),
      'export const GET = () => new Response();\n',
    );
    await writeFile(
      join(root, 'source-dir.ts'),
      'export const sourceDir: string | undefined = undefined;\n',
    );
    await writeFile(
      join(root, 'void.config.ts'),
      "const { sourceDir } = require('./source-dir.ts');\nexport default { sourceDir };\n",
    );
    const routes = async () => {
      const plugin = createRoutingPlugin(root, { isAuthEnabled: () => false });
      runConfig(plugin, { command: 'build', mode: 'production' });
      resolveConfig(plugin, 'build');
      await runBuildStart(plugin);
      return getHookHandler(plugin.load as (id: string) => Promise<string>)('virtual:void-routes');
    };

    expect(await routes()).toContain('routes/first.ts');
    await writeFile(join(root, 'source-dir.ts'), "export const sourceDir = 'app';\n");
    const changed = await routes();
    expect(changed).toContain('app/routes/second.ts');
    expect(changed).not.toContain('routes/first.ts');
  });

  it('reports misplaced Pages middleware in the configured sourceDir at build start', async () => {
    const root = await createBareTempRoot();
    await writeFile(join(root, 'void.json'), JSON.stringify({ sourceDir: 'src' }));
    await mkdir(join(root, 'pages'), { recursive: true });
    await mkdir(join(root, 'src', 'pages', 'admin'), { recursive: true });
    await mkdir(join(root, 'src', 'routes'), { recursive: true });
    await writeFile(join(root, 'pages', '_middleware.ts'), 'export {};');
    await Promise.all(
      ['_middleware.dev.ts', '_middleware.tsx', '__root.tsx'].map(async (name) => {
        await writeFile(join(root, 'src', 'routes', name), 'export {};');
      }),
    );
    const plugin = createRoutingPlugin(root, { isAuthEnabled: () => false });
    resolveConfig(plugin, 'build');
    const warn = vi.fn();
    await runBuildStart(plugin, warn);
    expect(warn).not.toHaveBeenCalled();
    await writeFile(join(root, 'src', 'pages', 'admin', '_middleware.ts'), 'export {};');
    await runBuildStart(plugin, warn);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('src/pages/admin/_middleware.ts'));
  });

  it('keeps prepare declarations identical with misplaced Pages middleware', async () => {
    const root = await createTempRoot();
    const pageDir = join(root, 'pages', 'admin');
    await mkdir(pageDir, { recursive: true });
    await writeFile(join(pageDir, 'index.tsx'), 'export default () => null;');
    await writeFile(join(root, 'routes', 'api.ts'), 'export const GET = () => "ok";');
    await prepareProject(root);
    const typesPath = join(root, '.void', 'routes.d.ts');
    const prepared = await readFile(typesPath);
    await writeFile(join(pageDir, '_middleware.ts'), 'export {};');
    await prepareProject(root);
    expect(await readFile(typesPath)).toEqual(prepared);
  });

  it.each([
    ['export default {};', /default Worker export/],
    ['export { App as default } from "./app";', /default Worker export/],
    ['export * from "./app";', /list each named export/],
  ])('rejects ambiguous Worker exports in %s', async (source, message) => {
    const root = await createTempRoot();
    await writeFile(join(root, 'worker.exports.js'), source);
    expect(() => createRoutingPlugin(root, { isAuthEnabled: () => false })).toThrow(message);
  });

  it('names both files if the Worker exports convention is ambiguous', async () => {
    const root = await createTempRoot();
    await writeFile(join(root, 'worker.exports.ts'), 'export class A {}');
    await writeFile(join(root, 'worker.exports.mjs'), 'export class B {}');
    expect(() => createRoutingPlugin(root, { isAuthEnabled: () => false })).toThrow(
      /worker.exports.ts.*worker.exports.mjs/,
    );
  });

  it('rejects a Worker export that a generated class would shadow', async () => {
    const root = await createTempRoot();
    await writeFile(join(root, 'routes/chat.ws.ts'), 'export default {};');
    await writeFile(join(root, 'worker.exports.ts'), 'export class ChatWs {}');
    const plugin = createRoutingPlugin(root, { isAuthEnabled: () => false });
    resolveConfig(plugin, 'build');
    await expect(runBuildStart(plugin)).rejects.toThrow('Void already exports ChatWs');
  });

  it('lets a Worker export replace the tombstone of a removed Durable Object class', async () => {
    const root = await createTempRoot();
    await writeFile(join(root, 'worker.exports.ts'), 'export class RoomDurableObject {}');
    const plugin = createRoutingPlugin(root, {
      isAuthEnabled: () => false,
      durableObjectTombstones: ['CartDurableObject', 'RoomDurableObject'],
    });
    resolveConfig(plugin, 'build');
    await runBuildStart(plugin);
    const entry = await readFile(join(root, '.void', 'entry.ts'), 'utf8');
    expect(entry).toContain('export { CartDurableObject };');
    expect(entry).not.toContain('export { RoomDurableObject };');
  });

  it('preserves an entry another process scans during initial config resolution', async () => {
    const root = await createTempRoot();
    await writeFile(join(root, 'routes', 'chat.ws.ts'), 'export default {};');
    const plugin = createRoutingPlugin(root, { isAuthEnabled: () => false });
    resolveConfig(plugin, 'build');
    await runBuildStart(plugin);
    const entry = join(root, '.void', 'entry.ts');
    const scanned = await readFile(entry, 'utf8');
    expect(scanned).toContain('export { ChatWs };');
    await rm(entry);

    createRoutingPlugin(root, {
      isAuthEnabled: () => false,
      getVersionMetadataBinding() {
        // The other process finishes its scan while this one compiles its initial entry.
        writeFileSync(entry, scanned);
        return undefined;
      },
    });
    expect(await readFile(entry, 'utf8')).toBe(scanned);
  });

  it('enables the worker SPA fallback for websocket-only routes', async () => {
    const root = await createTempRoot();
    await writeFile(
      join(root, 'routes', 'notifications.ws.ts'),
      'export default defineWebSocket({});\n',
    );

    const plugin = createRoutingPlugin(root, { isAuthEnabled: () => false });
    resolveConfig(plugin, 'build');
    await runBuildStart(plugin);

    const entry = await readFile(join(root, '.void', 'entry.ts'), 'utf8');
    expect(entry).toContain('app, assets: serveWithAssets');
    expect(entry).toContain(
      'const serveWithAssets = __createAssetFallback({"assetsDir":"assets","serveSpaFallback":true,"notFound":"none"});',
    );
  });

  it('applies routing rules to the worker entry and the dev asset policy', async () => {
    const root = await createTempRoot();
    const onPolicyChange = vi.fn(() => false);
    const plugin = createRoutingPlugin(root, {
      isAuthEnabled: () => false,
      onDevAssetRoutingPolicyChange: onPolicyChange,
      routing: { fallbacks: { '/legacy/*': '/legacy.html' } },
    });
    resolveConfig(plugin, 'serve');
    const { emit } = await startDevServer(plugin);

    expect(await readFile(join(root, '.void', 'entry.ts'), 'utf8')).toContain(
      'const serveWithAssets = __createAssetFallback({"assetsDir":"assets","serveSpaFallback":true,"notFound":"none"});',
    );

    const routePath = join(root, 'routes', 'api', 'hello.ts');
    await mkdir(join(root, 'routes', 'api'), { recursive: true });
    await writeFile(routePath, 'export const GET = () => new Response();\n');
    await emit('add', routePath);
    expect(onPolicyChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        assetConfig: { not_found_handling: 'none', run_worker_first: ['/**'] },
      }),
    );
  });

  it('does not enable the worker SPA fallback for auth-only apps', async () => {
    const root = await createTempRoot();
    await writeFile(join(root, 'void.json'), JSON.stringify({ auth: { providers: ['email'] } }));

    const plugin = createRoutingPlugin(root, { isAuthEnabled: () => true });
    resolveConfig(plugin, 'build');
    await runBuildStart(plugin);

    const entry = await readFile(join(root, '.void', 'entry.ts'), 'utf8');
    expect(entry).toContain(
      'const serveWithAssets = __createAssetFallback({"assetsDir":"assets","serveSpaFallback":false,"notFound":"single-page-application"});',
    );
  });

  it.each([
    ['mysql', 'timestamp'],
    [{ dialect: 'mysql', authDateType: 'datetime' }, 'datetime'],
  ] as const)(
    'prepares and builds the same auth schema with database %j',
    async (database, dateType) => {
      const root = await createTempRoot();
      await writeFile(
        join(root, 'void.json'),
        JSON.stringify({ database, auth: { providers: ['email'] } }),
      );
      await prepareProject(root);
      const schemaPath = join(root, '.void', 'better-auth-schema.ts');
      const prepared = await readFile(schemaPath, 'utf8');
      expect(prepared).toContain(`"expiresAt": ${dateType}("expiresAt", { mode: "date", fsp: 3 })`);

      const plugin = createRoutingPlugin(root, { isAuthEnabled: () => true });
      resolveConfig(plugin, 'build');
      await rm(schemaPath);
      await runBuildStart(plugin);
      expect(await readFile(schemaPath, 'utf8')).toBe(prepared);
    },
  );

  it('uses the configured D1 binding for the auth database', async () => {
    const root = await createTempRoot();
    const plugin = createRoutingPlugin(root, {
      isAuthEnabled: () => true,
      bindingNames: { d1: 'AUTH_DB' },
    });
    resolveConfig(plugin, 'build');
    await runBuildStart(plugin);

    const database = await readFile(join(root, '.void', 'better-auth-db.ts'), 'utf8');
    expect(database).toContain('requireRuntimeBinding<D1Database>("AUTH_DB")');
  });

  it('writes auth files before later configureServer hooks can load the Worker', async () => {
    const root = await createTempRoot();
    await writeFile(
      join(root, 'auth.ts'),
      "export type {} from 'void/auth';\nexport default { user: { additionalFields: { nickname: { type: 'string' } } } };",
    );
    const plugin = createRoutingPlugin(root, { isAuthEnabled: () => true });
    resolveConfig(plugin, 'serve');
    const dev = fakeDevServer();

    await (getHookHandler(plugin.configureServer) as (server: unknown) => Promise<void>)(
      dev.server,
    );

    expect(await readFile(join(root, '.void', 'better-auth-schema.ts'), 'utf8')).toContain(
      '"nickname"',
    );
    expect(await pathExists(join(root, '.void', 'better-auth-db.ts'))).toBe(true);
  });

  it('resolves extensionless and Vite alias imports in auth.ts during a build', async () => {
    const root = await createTempRoot();
    await mkdir(join(root, 'lib'));
    await mkdir(join(root, 'fields'));
    await writeFile(
      join(root, 'auth.ts'),
      [
        "import type { VoidAuthConfig } from 'void/auth';",
        "import { nickname } from './lib/nickname';",
        "import { pronouns } from '@fields/pronouns';",
        'export default { user: { additionalFields: { nickname, pronouns } } } satisfies VoidAuthConfig;',
      ].join('\n'),
    );
    await writeFile(
      join(root, 'lib', 'nickname.ts'),
      "export const nickname = { type: 'string', required: false } as const;",
    );
    await writeFile(
      join(root, 'fields', 'pronouns.ts'),
      "export const pronouns = { type: 'string', required: false } as const;",
    );

    const plugin = createRoutingPlugin(root, { isAuthEnabled: () => true });
    getHookHandler<(config: ResolvedConfig) => void>(plugin.configResolved)({
      build: { assetsDir: 'assets' },
      command: 'build',
      mode: 'production',
      plugins: [],
      root,
      resolve: { alias: [{ find: '@fields', replacement: join(root, 'fields') }] },
    } as unknown as ResolvedConfig);
    await runBuildStart(plugin);

    const schema = await readFile(join(root, '.void', 'better-auth-schema.ts'), 'utf8');
    expect(schema).toContain('nickname');
    expect(schema).toContain('pronouns');
  });

  it('writes and removes auth.d.ts and lists it in the existing tsconfig only', async () => {
    const root = await createTempRoot();
    await writeFile(join(root, 'routes', 'health.ts'), 'export const GET = () => new Response();');
    await writeFile(
      join(root, 'auth.ts'),
      "import type { VoidAuthConfig } from 'void/auth';\nexport default {} satisfies VoidAuthConfig;\n",
    );
    const tsconfigPath = join(root, '.void', 'tsconfig.json');
    const readTsconfig = async () =>
      JSON.parse(await readFile(tsconfigPath, 'utf8')) as {
        files: Array<string>;
        compilerOptions?: { paths?: Record<string, Array<string>> };
      };

    // The Drizzle plugin wrote this tsconfig at startup, before auth.ts existed: no db.d.ts.
    ensureProjectTsconfig(root, true, false);
    const withAuth = createRoutingPlugin(root, { isAuthEnabled: () => true });
    resolveConfig(withAuth, 'serve');
    await startDevServer(withAuth);

    expect(await pathExists(join(root, '.void', 'auth.d.ts'))).toBe(true);
    expect((await readTsconfig()).files).toEqual(['routes.d.ts', 'auth.d.ts']);

    // A pg app keeps db.d.ts and its void/db path after auth is turned off.
    ensureProjectTsconfig(root, true, true);
    expect((await readTsconfig()).files).toEqual(['routes.d.ts', 'db.d.ts', 'auth.d.ts']);
    await rm(join(root, 'auth.ts'));
    const withoutAuth = createRoutingPlugin(root, { isAuthEnabled: () => false });
    resolveConfig(withoutAuth, 'build');
    await runBuildStart(withoutAuth);

    expect(await pathExists(join(root, '.void', 'auth.d.ts'))).toBe(false);
    expect((await readTsconfig()).files).toEqual(['routes.d.ts', 'db.d.ts']);
    expect((await readTsconfig()).compilerOptions?.paths?.['void/db']).toEqual(['./db.d.ts']);
  });

  it('bakes explicit page opt-outs into the native ISR policy', async () => {
    const root = await createTempRoot();
    await mkdir(join(root, 'pages'), { recursive: true });
    await writeFile(join(root, 'pages', 'private.tsx'), 'export default function Page() {}\n');
    await writeFile(join(root, 'pages', 'private.server.ts'), 'export const revalidate = 0;\n');
    await writeFile(
      join(root, 'void.json'),
      JSON.stringify({ routing: { revalidate: { '/private': 60 } } }),
    );

    const savedProjectId = process.env.VOID_DEPLOY_PROJECT_ID;
    delete process.env.VOID_DEPLOY_PROJECT_ID;
    try {
      const plugin = createRoutingPlugin(root, { isAuthEnabled: () => false });
      const load = getHookHandler(plugin.load) as (id: string) => Promise<string | undefined>;

      runConfig(plugin, { command: 'build', mode: 'production' });
      resolveConfig(plugin, 'build');
      await runBuildStart(plugin);
      const routes = await load('virtual:void-routes');

      expect(routes).toContain(
        'export const __VOID_ISR_PAGES = [{"pattern":"/private","revalidate":0}];',
      );
      expect(routes).toContain('export const __VOID_ISR_PATH_REVALIDATE = {"/private":60};');
    } finally {
      if (savedProjectId === undefined) {
        delete process.env.VOID_DEPLOY_PROJECT_ID;
      } else {
        process.env.VOID_DEPLOY_PROJECT_ID = savedProjectId;
      }
    }
  });

  it('resolves explicit framework client subpaths to framework auth clients', async () => {
    const root = await createBareTempRoot();
    const plugin = createRoutingPlugin(root, { isAuthEnabled: () => false });
    const resolveId = getHookHandler(plugin.resolveId) as (
      this: { environment?: { name?: string } },
      id: string,
    ) => string | undefined;
    const load = getHookHandler(plugin.load) as (id: string) => Promise<string | undefined>;

    resolveConfig(plugin, 'serve');

    expect(resolveId.call({ environment: { name: 'client' } }, 'void/client/react')).toBe(
      'virtual:void-client-browser:react',
    );
    expect(resolveId.call({ environment: { name: 'void_worker' } }, 'void/client/react')).toBe(
      'virtual:void-client-worker:react',
    );

    const browserCode = await load('virtual:void-client-browser:react');
    expect(browserCode).toContain('auth/client-react.mjs');
    expect(browserCode).not.toContain('cloudflare:workers');

    const workerCode = await load('virtual:void-client-worker:react');
    expect(workerCode).toContain('auth/client-react.mjs');
    expect(workerCode).toContain('cloudflare:workers');
  });

  it('refuses to load the route table in the client environment', async () => {
    const root = await createBareTempRoot();
    await mkdir(join(root, 'crons'));
    await writeFile(
      join(root, 'crons', 'heartbeat.ts'),
      "export const cron = '* * * * *'; export default () => {};",
    );
    const plugin = createRoutingPlugin(root, {
      isAuthEnabled: () => false,
      devTriggerToken: 'secret-dev-token',
    });
    const load = getHookHandler(plugin.load) as (
      this: { environment?: { name?: string } },
      id: string,
    ) => Promise<string | undefined>;

    runConfig(plugin, { command: 'serve', mode: 'development' });
    resolveConfig(plugin, 'serve');
    await startDevServer(plugin);

    await expect(
      load.call({ environment: { name: 'client' } }, 'virtual:void-routes'),
    ).rejects.toThrow('server-only');
    await expect(
      load.call({ environment: { name: 'void_worker' } }, 'virtual:void-routes'),
    ).resolves.toContain('secret-dev-token');
  });

  it.each([
    {
      change: 'a structural route change',
      initialRoute: 'api.ts',
      addedRoute: 'dashboard.ts',
      policy: {
        assetConfig: expect.objectContaining({ not_found_handling: 'none' }),
        workerFirst: true,
      },
    },
    {
      change: 'adding the first API route',
      initialRoute: undefined,
      addedRoute: 'api.ts',
      policy: {
        apiWorkerFirst: true,
        assetConfig: expect.objectContaining({
          not_found_handling: 'single-page-application',
          run_worker_first: ['/api', '/api/*', '/__void', '/__void/*'],
        }),
        workerFirst: false,
      },
    },
  ])(
    'restarts dev when $change changes the asset routing policy',
    async ({ initialRoute, addedRoute, policy }) => {
      const root = await createTempRoot();
      const routeSource = 'export const GET = () => new Response();\n';
      if (initialRoute) {
        await writeFile(join(root, 'routes', initialRoute), routeSource);
      }

      const onPolicyChange = vi.fn(() => true);
      const plugin = createRoutingPlugin(root, {
        isAuthEnabled: () => false,
        onDevAssetRoutingPolicyChange: onPolicyChange,
      });
      resolveConfig(plugin, 'serve');
      const { emit, restart } = await startDevServer(plugin);
      restart.mockImplementation(async () => {
        await startDevServer(plugin);
      });

      const addedPath = join(root, 'routes', addedRoute);
      await writeFile(addedPath, routeSource);
      await emit('add', addedPath);

      expect(onPolicyChange).toHaveBeenCalledWith(expect.objectContaining(policy));
      expect(restart).toHaveBeenCalledTimes(1);
    },
  );

  const durableState = (initial: number) =>
    `import { defineDurableState } from 'void/durable';\nexport default defineDurableState({ initialState: ${initial}, methods: {} });\n`;

  const startDev = async (root: string) => {
    const plugin = createRoutingPlugin(root, {
      isAuthEnabled: () => false,
      durableObjects: scanDurableObjectModules(root),
    });
    resolveConfig(plugin, 'serve');
    await runBuildStart(plugin);
    return startDevServer(plugin);
  };

  it.each([
    { file: 'durable-objects/cart.ts', source: durableState },
    {
      file: 'routes/chat.ws.ts',
      source: (value: number) =>
        `import { defineWebSocket } from 'void/ws';\nexport default defineWebSocket({ value: ${value} });\n`,
    },
  ])('restarts dev when $file adds a class to the Worker', async ({ file, source }) => {
    const root = await createTempRoot();
    const path = join(root, file);
    await mkdir(dirname(path), { recursive: true });

    const before = await startDev(root);
    await writeFile(path, source(0));
    await before.emit('add', path);
    expect(before.restart).toHaveBeenCalledTimes(1);

    const after = await startDev(root);
    await writeFile(path, source(1));
    await after.emit('change', path);
    expect(after.restart).not.toHaveBeenCalled();
  });

  it('restarts dev for new durable-objects files once each has a default export', async () => {
    const root = await createTempRoot();
    const path = join(root, 'durable-objects/cart.ts');
    await mkdir(dirname(path), { recursive: true });
    const server = await startDev(root);

    await writeFile(path, '');
    await server.emit('add', path);
    const ready = join(root, 'durable-objects/room.ts');
    await writeFile(ready, durableState(0));
    await server.emit('add', ready);
    expect(server.restart).not.toHaveBeenCalled();

    await writeFile(path, "export { default } from '../src/cart.ts';\n");
    await server.emit('change', path);
    expect(server.restart).toHaveBeenCalledTimes(1);
  });

  it('tries again to restart dev when a durable-objects file changes after a restart failed', async () => {
    const root = await createTempRoot();
    const path = join(root, 'durable-objects/cart.ts');
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, durableState(0));
    const server = await startDev(root);

    await rm(path);
    await server.emit('unlink', path);
    expect(server.restart).toHaveBeenCalledTimes(1);

    await server.emit('change', join(root, 'durable-objects/types.d.ts'));
    const handler = join(root, 'routes/ping.ts');
    await writeFile(handler, 'export const GET = () => new Response();\n');
    await server.emit('add', handler);
    expect(server.restart).toHaveBeenCalledTimes(1);

    await writeFile(path, durableState(0));
    await server.emit('add', path);
    expect(server.restart).toHaveBeenCalledTimes(2);
  });

  it('keeps the dev server when a renamed WebSocket route keeps its name', async () => {
    const root = await createTempRoot();
    const route = (name: string) =>
      `import { defineWebSocket } from 'void/ws';\nexport default defineWebSocket({ name: '${name}' });\n`;
    const path = join(root, 'routes/first.ws.ts');
    const renamed = join(root, 'routes/zebra.ws.ts');
    await writeFile(path, route('StableChat'));
    await writeFile(join(root, 'routes/middle.ws.ts'), route('OtherChat'));
    const server = await startDev(root);

    await rename(path, renamed);
    await server.emit('unlink', path);
    await server.emit('add', renamed);
    expect(server.restart).not.toHaveBeenCalled();
  });

  it('invalidates page renderer modules before route table reloads for new pages', async () => {
    const root = await createTempRoot();
    await mkdir(join(root, 'pages'), { recursive: true });
    await writeFile(
      join(root, 'pages', 'index.tsx'),
      'export default function Index() { return null; }',
    );

    const plugin = createRoutingPlugin(root, { isAuthEnabled: () => false });
    const { emit, invalidated } = await startDevServer(plugin, PAGE_MODULE_IDS);

    await writeFile(
      join(root, 'pages', 'test.tsx'),
      'export default function Test() { return null; }',
    );
    await emit('add', join(root, 'pages', 'test.tsx'));

    expect(invalidated).toEqual(PAGE_MODULE_IDS);
  });

  it.each([
    ['logs it', [], 1],
    ['leaves the log to the adapter pages plugin', [{ name: 'void-react:pages' }], 0],
  ])(
    'keeps the last route table when a page added in dev clashes, and %s',
    async (_, plugins, logs) => {
      const root = await createTempRoot();
      await mkdir(join(root, 'pages', 'about'), { recursive: true });
      const flatPath = join(root, 'pages', 'about.tsx');
      await writeFile(flatPath, 'export default function About() { return null; }');

      const plugin = createRoutingPlugin(root, { isAuthEnabled: () => false });
      resolveConfig(plugin, 'serve', plugins);
      const { emit, invalidated, logError } = await startDevServer(plugin, PAGE_MODULE_IDS);

      // Moving about.tsx to about/index.tsx adds the new file before the old one goes.
      const indexPath = join(root, 'pages', 'about', 'index.tsx');
      await writeFile(indexPath, 'export default function About() { return null; }');
      await emit('add', indexPath);

      expect(logError).toHaveBeenCalledTimes(logs);
      if (logs) {
        expect(logError.mock.calls[0][0]).toContain(
          'pages: Multiple page files resolve to the same route:',
        );
      }
      expect(invalidated).toEqual([]);

      await rm(flatPath);
      await emit('unlink', flatPath);

      expect(logError).toHaveBeenCalledTimes(logs);
      expect(invalidated).toEqual(PAGE_MODULE_IDS);
    },
  );

  it('ignores a .prod page added next to its .dev page in dev', async () => {
    const root = await createTempRoot();
    await mkdir(join(root, 'pages'), { recursive: true });
    const action = 'export const action = () => ({});';
    await writeFile(join(root, 'pages', 'home.dev.tsx'), 'export default () => null;');
    await writeFile(join(root, 'pages', 'home.dev.server.ts'), action);

    const plugin = createRoutingPlugin(root, { isAuthEnabled: () => false });
    runConfig(plugin, { command: 'serve', mode: 'development' });
    resolveConfig(plugin, 'serve');
    const { emit, logError } = await startDevServer(plugin, PAGE_MODULE_IDS);
    const typesPath = join(root, '.void', 'routes.d.ts');
    const before = await readFile(typesPath, 'utf8');
    expect(before).toContain('pages/home.dev.server.ts');

    await writeFile(join(root, 'pages', 'home.prod.server.ts'), action);
    const prodPath = join(root, 'pages', 'home.prod.tsx');
    await writeFile(prodPath, 'export default () => null;');
    await emit('add', prodPath);

    expect(logError).not.toHaveBeenCalled();
    expect(await readFile(typesPath, 'utf8')).toBe(before);
  });

  it('keeps page and route modules for saves that change no scanned facts', async () => {
    const root = await createTempRoot();
    await mkdir(join(root, 'pages'), { recursive: true });
    const pagePath = join(root, 'pages', 'index.tsx');
    const serverPath = join(root, 'pages', 'index.server.ts');
    const routePath = join(root, 'routes', 'health.ts');
    await writeFile(pagePath, 'export default function Index() { return null; }');
    await writeFile(serverPath, 'export const loader = () => ({ count: 1 });');
    await writeFile(routePath, 'export const GET = () => new Response("ok");');

    const plugin = createRoutingPlugin(root, { isAuthEnabled: () => false });
    resolveConfig(plugin, 'serve');
    const { emit, invalidated } = await startDevServer(plugin, PAGE_MODULE_IDS);

    await writeFile(pagePath, 'export default function Index() { return <h1>Updated</h1>; }');
    await emit('change', pagePath);

    await writeFile(serverPath, 'export const loader = () => ({ count: 2 });');
    await emit('change', serverPath);

    await writeFile(routePath, 'export const GET = () => new Response("still ok");');
    await emit('change', routePath);

    expect(invalidated).toEqual([]);
  });

  it('regenerates the route table when a save changes scanned facts', async () => {
    const root = await createTempRoot();
    await mkdir(join(root, 'pages'), { recursive: true });
    const serverPath = join(root, 'pages', 'index.server.ts');
    const routePath = join(root, 'routes', 'health.ts');
    await writeFile(
      join(root, 'pages', 'index.tsx'),
      'export default function Index() { return null; }',
    );
    await writeFile(serverPath, 'export const loader = () => ({});');
    await writeFile(routePath, 'export const GET = () => new Response("ok");');

    const plugin = createRoutingPlugin(root, { isAuthEnabled: () => false });
    resolveConfig(plugin, 'serve');
    const { emit, invalidated } = await startDevServer(plugin, PAGE_MODULE_IDS);

    await writeFile(
      serverPath,
      'export const loader = () => ({});\nexport const action = () => ({});',
    );
    await emit('change', serverPath);

    expect(invalidated).toEqual(['virtual:void-routes']);

    await writeFile(
      routePath,
      'export const GET = () => new Response("ok");\nexport const POST = () => new Response("ok");',
    );
    await emit('change', routePath);

    expect(invalidated).toEqual(['virtual:void-routes', 'virtual:void-routes']);
  });

  it.each([
    { change: 'route exports', failure: 'generated-file write' },
    { change: 'an environment file', failure: 'generated-file write' },
    { change: 'route exports', failure: 'module invalidation' },
    { change: 'an environment file', failure: 'module invalidation' },
    { change: 'route exports', failure: 'auth generation' },
  ])('retries after a failed $failure for $change', async ({ change, failure }) => {
    const root = await createTempRoot();
    const routePath = join(root, 'routes', 'health.ts');
    const envPath = readProjectPaths(root).envFileCandidates[0];
    const changesExports = change === 'route exports';
    const failsWrite = failure === 'generated-file write';

    await writeFile(routePath, 'export const GET = () => new Response("ok");');
    await writeFile(envPath, 'export default {};');

    const plugin = createRoutingPlugin(root, {
      isAuthEnabled: () => failure === 'auth generation',
    });
    resolveConfig(plugin, 'serve');

    const typesPath = join(root, '.void', 'routes.d.ts');
    const { server, emit, invalidated, logError } = await startDevServer(plugin, [
      'virtual:void-routes',
    ]);
    const previousTypes = await readFile(typesPath, 'utf8');

    expect(previousTypes).not.toContain('POST: {');

    if (failsWrite) {
      await rm(typesPath);
      await mkdir(typesPath);
    } else if (failure === 'auth generation') {
      vi.spyOn(authConfig, 'loadVoidAuthConfig').mockRejectedValueOnce(
        new Error('Transient auth generation failure'),
      );
    } else {
      vi.spyOn(
        server.environments.void_worker.moduleGraph,
        'invalidateModule',
      ).mockImplementationOnce(() => {
        throw new Error('Transient module invalidation failure');
      });
    }

    const postExport = changesExports ? '\nexport const POST = () => new Response("created");' : '';

    if (changesExports) {
      await writeFile(routePath, 'export const GET = () => new Response("ok");' + postExport);
    } else {
      await writeFile(envPath, 'export default { example: true };');
    }

    await expect(emit('change', changesExports ? routePath : envPath)).resolves.toBeUndefined();
    expect(logError).toHaveBeenCalledTimes(1);
    expect(invalidated).toEqual([]);

    if (failsWrite) {
      await rm(typesPath, { recursive: true });
      await writeFile(typesPath, previousTypes);
    }

    await writeFile(routePath, 'export const GET = () => new Response("updated");' + postExport);
    await emit('change', routePath);

    expect(invalidated).toEqual(['virtual:void-routes']);
    expect((await readFile(typesPath, 'utf8')).includes('POST: {')).toBe(changesExports);

    await writeFile(
      routePath,
      'export const GET = () => new Response("updated again");' + postExport,
    );
    await emit('change', routePath);

    expect(invalidated).toEqual(['virtual:void-routes']);
  });

  it('regenerates for an environment file save that leaves the scan unchanged', async () => {
    const root = await createTempRoot();
    const routePath = join(root, 'routes', 'health.ts');
    const envPath = readProjectPaths(root).envFileCandidates[0];
    await writeFile(routePath, 'export const GET = () => new Response("ok");');
    await writeFile(envPath, 'export default {};');

    const plugin = createRoutingPlugin(root, { isAuthEnabled: () => false });
    resolveConfig(plugin, 'serve');
    const { emit, invalidated } = await startDevServer(plugin, ['virtual:void-routes']);

    await writeFile(envPath, 'export default { example: true };');
    await emit('change', envPath);
    expect(invalidated).toEqual(['virtual:void-routes']);

    // A later body save is back on the fast path.
    await writeFile(routePath, 'export const GET = () => new Response("updated");');
    await emit('change', routePath);
    expect(invalidated).toEqual(['virtual:void-routes']);
  });

  it('types routing.rewrites sources as route URLs', async () => {
    const root = await createTempRoot();
    const plugin = createRoutingPlugin(root, {
      isAuthEnabled: () => false,
      routing: { rewrites: { '/@:handle': '/users/:handle' } },
    });
    resolveConfig(plugin, 'serve');
    await startDevServer(plugin);
    expect(await readFile(join(root, '.void', 'routes.d.ts'), 'utf8')).toContain(
      '"/@:handle": `/@${string}`;',
    );
  });

  it('regenerates a reverted edit after the update before it failed', async () => {
    const root = await createTempRoot();
    const routePath = join(root, 'routes', 'health.ts');
    const get = 'export const GET = () => new Response("ok");';
    await writeFile(routePath, get);

    const plugin = createRoutingPlugin(root, { isAuthEnabled: () => false });
    resolveConfig(plugin, 'serve');
    const { server, emit, invalidated, logError } = await startDevServer(plugin, [
      'virtual:void-routes',
    ]);
    vi.spyOn(
      server.environments.void_worker.moduleGraph,
      'invalidateModule',
    ).mockImplementationOnce(() => {
      throw new Error('Transient module invalidation failure');
    });

    await writeFile(routePath, get + '\nexport const POST = () => new Response("created");');
    await emit('change', routePath);
    expect(logError).toHaveBeenCalledTimes(1);

    // Back to the scan of the last good checkpoint: the files written for POST
    // must still be replaced.
    await writeFile(routePath, get);
    await emit('change', routePath);
    expect(await readFile(join(root, '.void', 'routes.d.ts'), 'utf8')).not.toContain('POST: {');
    expect(invalidated).toEqual(['virtual:void-routes']);
  });

  it('repairs a generated file another process rewrote', async () => {
    const root = await createTempRoot();
    const routePath = join(root, 'routes', 'health.ts');
    await writeFile(routePath, 'export const GET = () => new Response("ok");');

    const plugin = createRoutingPlugin(root, { isAuthEnabled: () => false });
    resolveConfig(plugin, 'serve');
    const { emit, invalidated } = await startDevServer(plugin, ['virtual:void-routes']);
    const typesPath = join(root, '.void', 'routes.d.ts');
    const types = await readFile(typesPath, 'utf8');

    // For example `void build` in another terminal, which writes production routes.
    await writeFile(typesPath, '// written by another process\n');
    await writeFile(routePath, 'export const GET = () => new Response("updated");');
    await emit('change', routePath);

    expect(await readFile(typesPath, 'utf8')).toBe(types);
    expect(invalidated).toEqual(['virtual:void-routes']);
    await emit('change', routePath);
    expect(invalidated).toEqual(['virtual:void-routes']);
  });

  it.each(['startup', 'another save'])('serializes regeneration with %s', async (overlap) => {
    const root = await createTempRoot();
    const routePath = join(root, 'routes', 'health.ts');
    const get = 'export const GET = () => new Response();';
    const post = get + '\nexport const POST = () => new Response();';
    const remove = get + '\nexport const DELETE = () => new Response();';
    await writeFile(routePath, get);

    const getApplicationAnalysis = vi.fn((environment: 'dev' | 'prod') =>
      analyzeApplicationSync(root, { config: readConfig(root), environment }),
    );
    const plugin = routingPlugin(root, { isAuthEnabled: () => true, getApplicationAnalysis });
    resolveConfig(plugin, 'serve');
    const { server, emit, invalidated } = fakeDevServer(['virtual:void-routes']);
    const configureServer = getHookHandler(plugin.configureServer) as (
      server: unknown,
    ) => Promise<void>;
    if (overlap === 'another save') {
      await configureServer(server);
    }
    getApplicationAnalysis.mockClear();

    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    let resume!: () => void;
    const pause = new Promise<undefined>((resolve) => {
      resume = () => resolve(undefined);
    });
    vi.spyOn(authConfig, 'loadVoidAuthConfig').mockImplementationOnce(() => {
      started();
      return pause;
    });
    await writeFile(routePath, post);
    const first = overlap === 'startup' ? configureServer(server) : emit('change', routePath);
    await entered;
    await writeFile(routePath, remove);
    const second = emit('change', routePath);
    try {
      // Give the second event every chance to start: a queue that only defers
      // by a microtask would rescan here.
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
      // The second event must not replace the shared scan while the first writer awaits auth.
      expect(getApplicationAnalysis).toHaveBeenCalledTimes(1);
    } finally {
      resume();
      await Promise.all([first, second]);
    }

    const typesPath = join(root, '.void', 'routes.d.ts');
    expect(await readFile(typesPath, 'utf8')).toContain('DELETE: {');
    invalidated.length = 0;
    await writeFile(routePath, post);
    await emit('change', routePath);
    expect(await readFile(typesPath, 'utf8')).toContain('POST: {');
    expect(await readFile(typesPath, 'utf8')).not.toContain('DELETE: {');
    expect(invalidated).toEqual(['virtual:void-routes']);
  });

  it.each([
    {
      change: 'providers',
      config: { auth: { providers: ['google'] } },
      expected: 'providers: ["google"]',
    },
    {
      change: 'database dialect',
      config: { database: 'pg', auth: { providers: ['email'] } },
      expected: 'auth/better-auth-postgres.mjs',
    },
  ])('refreshes auth $change on a body save', async ({ config, expected }) => {
    const root = await createTempRoot();
    const routePath = join(root, 'routes', 'health.ts');
    const configPath = join(root, 'void.config.ts');
    await writeFile(
      configPath,
      'export default ' + JSON.stringify({ auth: { providers: ['email'] } }),
    );
    await writeFile(routePath, 'export const GET = () => new Response();');
    const plugin = createRoutingPlugin(root, { isAuthEnabled: () => true });
    resolveConfig(plugin, 'serve');
    const { emit, invalidated } = await startDevServer(plugin, ['virtual:void-routes']);
    await writeFile(configPath, 'export default ' + JSON.stringify(config));
    await writeFile(routePath, 'export const GET = () => new Response("updated");');
    await emit('change', routePath);

    const load = getHookHandler(plugin.load) as (id: string) => Promise<string>;
    expect(await load('virtual:void-routes')).toContain(expected);
    expect(invalidated).toEqual(['virtual:void-routes']);
    await emit('change', routePath);
    expect(invalidated).toEqual(['virtual:void-routes']);
  });

  it.each([
    { target: undefined, auth: false, files: ['routes.d.ts', 'queues.d.ts', 'entry.ts'] },
    {
      target: 'node' as const,
      auth: false,
      files: ['routes.d.ts', 'queues.d.ts', 'app.ts', 'index.ts'],
    },
    { target: undefined, auth: true, files: ['better-auth-db.ts', 'better-auth-schema.ts'] },
  ])(
    'repairs deleted generated files for target $target with auth $auth',
    async ({ target, auth, files }) => {
      const root = await createTempRoot();
      const routePath = join(root, 'routes', 'health.ts');
      await writeFile(routePath, 'export const GET = () => new Response();');
      const plugin = createRoutingPlugin(root, { target, isAuthEnabled: () => auth });
      resolveConfig(plugin, 'serve');
      await runBuildStart(plugin);
      const { emit, invalidated } = await startDevServer(plugin, ['virtual:void-routes']);
      const outputs = await Promise.all(
        files.map(async (file) => {
          const path = join(root, '.void', file);
          const content = await readFile(path, 'utf8');
          await rm(path);
          return { path, content };
        }),
      );
      await writeFile(routePath, 'export const GET = () => new Response("updated");');
      await emit('change', routePath);
      await Promise.all(
        outputs.map(async ({ path, content }) => {
          expect(await readFile(path, 'utf8')).toBe(content);
        }),
      );
      expect(invalidated).toEqual(['virtual:void-routes']);
      await emit('change', routePath);
      expect(invalidated).toEqual(['virtual:void-routes']);
    },
  );

  it.each([
    { command: 'serve' as const, isPreview: false, declared: true },
    { command: 'serve' as const, isPreview: true, declared: false },
    { command: 'build' as const, isPreview: false, declared: false },
  ])(
    'declares the auth config environment for $command (preview $isPreview): $declared',
    async ({ command, isPreview, declared }) => {
      const plugin = createRoutingPlugin(await createTempRoot(), { isAuthEnabled: () => false });
      const config = (
        getHookHandler(plugin.config) as (config: UserConfig, env: ConfigEnv) => UserConfig | void
      )({}, { command, mode: 'development', isPreview });
      expect(Object.keys(config?.environments ?? {})).toEqual(declared ? ['void_auth_config'] : []);
    },
  );

  it('leaves the auth config environment out of Vite hot updates', async () => {
    const plugin = createRoutingPlugin(await createTempRoot(), { isAuthEnabled: () => true });
    const hotUpdate = getHookHandler(plugin.hotUpdate) as (this: {
      environment: { name: string };
    }) => unknown;
    expect(hotUpdate.call({ environment: { name: 'void_auth_config' } })).toEqual([]);
    expect(hotUpdate.call({ environment: { name: 'void_worker' } })).toBeUndefined();
  });

  it('resolves deeper better-auth subpaths past the dev client aliases', async () => {
    const root = await createTempRoot();
    await writeFile(join(root, 'routes', 'health.ts'), 'export const GET = () => new Response();');
    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [createRoutingPlugin(root, { isAuthEnabled: () => true })],
      optimizeDeps: { noDiscovery: true, exclude: ['better-auth'] },
      server: { middlewareMode: true, ws: false, watch: null, preTransformRequests: false },
    });
    try {
      const resolve = async (specifier: string, importer: string) =>
        (await server.environments.client.pluginContainer.resolveId(specifier, importer))?.id;
      const fileOf = (specifier: string) =>
        normalizePath(fileURLToPath(import.meta.resolve(specifier)));
      // The app has no better-auth of its own, so these resolve only through the aliases.
      const appFile = join(root, 'routes', 'health.ts');
      for (const specifier of ['better-auth/client', 'better-auth/react']) {
        expect(await resolve(specifier, appFile)).toBe(fileOf(specifier));
      }
      // A deeper subpath passes the aliases and resolves where better-auth is installed.
      expect(await resolve('better-auth/client/plugins', import.meta.filename)).toBe(
        fileOf('better-auth/client/plugins'),
      );
    } finally {
      await server.close();
    }
  });

  async function createCommonJSAuthRoot() {
    const root = await createTempRoot();
    const packageDir = join(root, 'node_modules', 'cjs-fields');
    await mkdir(packageDir, { recursive: true });
    await writeFile(join(packageDir, 'package.json'), '{ "name": "cjs-fields" }');
    await writeFile(join(packageDir, 'index.js'), "exports.field = 'nickname';");
    await writeFile(
      join(root, 'auth.ts'),
      "export type {} from 'void/auth';\n" +
        "import { field } from 'cjs-fields';\n" +
        "export default ({ defaults }) => ({ ...defaults, user: { additionalFields: { [field]: { type: 'string' } } } });",
    );
    return root;
  }

  it('preserves externals added by later plugins to the auth config in Vite', async () => {
    const root = await createCommonJSAuthRoot();
    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      server: { middlewareMode: true },
      resolve: { noExternal: true },
      plugins: [
        createRoutingPlugin(root, { isAuthEnabled: () => true }),
        {
          name: 'externalize-cjs-fields',
          enforce: 'post',
          configEnvironment: {
            order: 'post',
            handler(name) {
              if (name === 'void_auth_config') {
                return { resolve: { external: ['cjs-fields'] } };
              }
            },
          },
        },
      ],
    });
    try {
      expect(await readFile(join(root, '.void', 'better-auth-schema.ts'), 'utf8')).toContain(
        '"nickname"',
      );
    } finally {
      await server.close();
    }
  });

  it('loads a CommonJS package that the auth config imports under Vitest', async () => {
    const root = await createCommonJSAuthRoot();
    const vitest = await createVitest(
      'test',
      { root, config: false, watch: false },
      {
        plugins: [createRoutingPlugin(root, { isAuthEnabled: () => true })],
        resolve: { external: ['app-external'], noExternal: ['app-inlined'] },
      },
    );
    try {
      expect(await readFile(join(root, '.void', 'better-auth-schema.ts'), 'utf8')).toContain(
        '"nickname"',
      );
      // Vitest keeps its own externals everywhere else.
      const { ssr, void_auth_config: auth } = vitest.vite.environments;
      expect(auth.config.resolve).toMatchObject({
        external: ['app-external'],
        noExternal: ['app-inlined'],
      });
      expect(ssr.config.resolve.noExternal).toBe(true);
    } finally {
      await vitest.close();
    }
  });

  it('regenerates auth files when the auth config or a file it imports changes', async () => {
    // Vite's module graph keys files by real path, as the watcher reports them for a real root;
    // `.native` also expands Windows short names, as Vite does.
    const root = await realpath(await createTempRoot());
    const routePath = join(root, 'routes', 'health.ts');
    await writeFile(routePath, 'export const GET = () => new Response();');
    const authPath = readProjectPaths(root).authConfigCandidates[0];
    const helperPath = join(dirname(authPath), 'auth-fields.ts');
    const extraPath = join(dirname(authPath), 'auth-extra.ts');
    // The type-only export makes the file an auth config without loading void/auth.
    const authSource = (imports: string, fields: string) =>
      "export type {} from 'void/auth';\n" +
      imports +
      '\nexport default ({ defaults }) => ({ ...defaults, user: { additionalFields: { ' +
      fields +
      ' } } });';
    const helperImport = "import { field } from './auth-fields.ts';";
    await writeFile(helperPath, "export const field = 'nickname';");
    await writeFile(authPath, authSource(helperImport, "[field]: { type: 'string' }"));

    const plugin = createRoutingPlugin(root, { isAuthEnabled: () => true });
    // A real dev server, so Vite runs its own watcher handling for the auth
    // environment; events are sent by hand.
    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [
        plugin,
        // Holds back Vite's own handling of each save, so recovery cannot rely on it.
        {
          name: 'slow-watch-change',
          async watchChange() {
            await new Promise((resolve) => {
              setTimeout(resolve, 100);
            });
          },
        },
      ],
      optimizeDeps: { noDiscovery: true },
      server: { middlewareMode: true, ws: false, watch: null, preTransformRequests: false },
    });
    try {
      const logError = vi.spyOn(server.config.logger, 'error');
      const environment = server.environments.void_auth_config as RunnableDevEnvironment;
      const imports = vi.spyOn(environment.runner, 'import');
      const schemaPath = join(root, '.void', 'better-auth-schema.ts');
      const schema = async () => await readFile(schemaPath, 'utf8');
      const save = async (event: 'add' | 'change', path: string, source: string) => {
        await writeFile(path, source);
        server.watcher.emit(event, path);
      };
      await vi.waitFor(async () => expect(await schema()).toContain('"nickname"'));

      await save(
        'change',
        authPath,
        authSource(helperImport, "[field]: { type: 'string' }, bio: { type: 'string' }"),
      );
      await vi.waitFor(async () => expect(await schema()).toContain('"bio"'));

      await save('change', helperPath, "export const field = 'displayName';");
      await vi.waitFor(async () => expect(await schema()).toContain('"displayName"'));
      expect(await schema()).not.toContain('"nickname"');

      // A save outside the config's files does not load it again.
      const loads = imports.mock.calls.length;
      await writeFile(routePath, 'export const GET = () => new Response("updated");');
      server.watcher.emit('change', routePath);
      await new Promise((resolve) => {
        setTimeout(resolve, 100);
      });
      expect(imports).toHaveBeenCalledTimes(loads);

      // A syntax error in a helper is reported, and fixing it regenerates.
      await save('change', helperPath, 'export const field =');
      await vi.waitFor(() => expect(logError).toHaveBeenCalledTimes(1));
      await save('change', helperPath, "export const field = 'avatar';");
      await vi.waitFor(async () => expect(await schema()).toContain('"avatar"'));

      // A load that fails on a missing file retries once the file is created.
      await save(
        'change',
        authPath,
        authSource("import { extra } from './auth-extra.ts';", "[extra]: { type: 'string' }"),
      );
      await vi.waitFor(() => expect(logError).toHaveBeenCalledTimes(2));
      await save('add', extraPath, "export const extra = 'created';");
      await vi.waitFor(async () => expect(await schema()).toContain('"created"'));

      const lastGoodSchema = await schema();
      const updatedAuth = authSource('', "profile: { type: 'string' }");
      await save('change', authPath, `const = 1;\n${updatedAuth}`);
      await vi.waitFor(() => expect(logError).toHaveBeenCalledTimes(3));
      expect(logError.mock.lastCall?.[0]).toContain('auth.ts:1:7');
      expect(await schema()).toBe(lastGoodSchema);

      await save('change', authPath, updatedAuth);
      await vi.waitFor(async () => expect(await schema()).toContain('"profile"'));
    } finally {
      await server.close();
    }
  });

  it('rescans sourceDir route changes during dev', async () => {
    const root = await createBareTempRoot();
    await writeFile(join(root, 'void.json'), JSON.stringify({ sourceDir: 'src' }));
    await mkdir(join(root, 'src', 'routes'), { recursive: true });

    const onPolicyChange = vi.fn(() => false);
    const plugin = createRoutingPlugin(root, {
      isAuthEnabled: () => false,
      onDevAssetRoutingPolicyChange: onPolicyChange,
    });
    const { emit, invalidated } = await startDevServer(plugin, ['virtual:void-routes']);

    const routePath = join(root, 'src', 'routes', 'api.ts');
    await writeFile(routePath, 'export const GET = () => new Response("ok");\n');
    await emit('add', routePath);

    expect(onPolicyChange).toHaveBeenCalled();
    expect(invalidated).toEqual(['virtual:void-routes']);
    expect(await readFile(join(root, '.void', 'routes.d.ts'), 'utf8')).toContain(
      '../src/routes/api.ts',
    );
  });

  it('invalidates sourceDir page manifest changes during dev', async () => {
    const root = await createBareTempRoot();
    await writeFile(join(root, 'void.json'), JSON.stringify({ sourceDir: 'src' }));
    await mkdir(join(root, 'src', 'pages'), { recursive: true });

    const plugin = createRoutingPlugin(root, { isAuthEnabled: () => false });
    const { emit, invalidated } = await startDevServer(plugin, PAGE_MODULE_IDS);

    const pagePath = join(root, 'src', 'pages', 'test.tsx');
    await writeFile(pagePath, 'export default function Test() { return null; }');
    await emit('add', pagePath);

    expect(invalidated).toEqual(PAGE_MODULE_IDS);
  });

  // Manual trigger auth is baked into the route table: dev accepts only the
  // dev trigger header. `vite preview` reports `command: 'serve'` but runs
  // the built bundle, so it must keep the build rule.
  it.each([
    { command: 'serve' as const, isPreview: false, serve: true },
    { command: 'serve' as const, isPreview: true, serve: false },
    { command: 'build' as const, isPreview: false, serve: false },
  ])(
    'compiles trigger auth for $command (preview: $isPreview) as serve=$serve',
    async ({ command, isPreview, serve }) => {
      const root = await createTempRoot();
      await mkdir(join(root, 'crons'), { recursive: true });
      await writeFile(
        join(root, 'crons', 'sync.ts'),
        'export const cron = "0 * * * *";\nexport default async () => {};\n',
      );

      const plugin = createRoutingPlugin(root, { isAuthEnabled: () => false });
      const load = getHookHandler(plugin.load) as (id: string) => Promise<string | undefined>;

      runConfig(plugin, {
        command,
        mode: command === 'build' ? 'production' : 'development',
        isPreview,
      });
      resolveConfig(plugin, command);

      const code = await load('virtual:void-routes');
      expect(code).toContain('"/__void/scheduled": __scheduledHandler');
      expect(code).toContain(`const __VOID_SERVE = ${serve};`);
    },
  );

  // A plugin instance created later must not replace the dev server's WebSocket exports.
  it('keeps the scanned Worker entry when another plugin instance is created', async () => {
    const root = await createTempRoot();
    await writeFile(
      join(root, 'routes', 'presence.ws.ts'),
      'export default defineWebSocket({});\n',
    );
    const entryPath = join(root, '.void', 'entry.ts');
    const options = {
      isAuthEnabled: () => false,
      live: { bindingName: 'VOID_LIVE', className: 'VoidLiveStreamDurableObject' },
    };
    const plugin = createRoutingPlugin(root, options);
    runConfig(plugin, { command: 'serve', mode: 'development' });
    resolveConfig(plugin, 'serve');
    await startDevServer(plugin);
    const scanned = await readFile(entryPath, 'utf8');
    expect(scanned).toContain('export { PresenceWs };');
    expect(scanned).toContain('__setLiveDev(true);');

    // Another dev server, `void prepare` or an editor integration loads the same config.
    createRoutingPlugin(root, options);

    expect(await readFile(entryPath, 'utf8')).toBe(scanned);
  });

  // void/live sends the real error message only from the dev server's entry, and checks
  // stream ids only in built entries.
  it.each([
    { command: 'serve' as const, isPreview: false, dev: true },
    { command: 'serve' as const, isPreview: true, dev: false },
    { command: 'build' as const, isPreview: false, dev: false },
  ])(
    'writes the live dev flag for $command (preview: $isPreview) as $dev',
    async ({ command, isPreview, dev }) => {
      const root = await createTempRoot();
      const plugin = createRoutingPlugin(root, {
        isAuthEnabled: () => false,
        live: { bindingName: 'VOID_LIVE', className: 'VoidLiveStreamDurableObject' },
      });
      const entryPath = join(root, '.void', 'entry.ts');
      expect(await readFile(entryPath, 'utf8')).not.toContain('__setLiveDev');

      runConfig(plugin, { command, mode: 'development', isPreview });
      resolveConfig(plugin, command);
      await (command === 'serve' && !isPreview ? startDevServer(plugin) : runBuildStart(plugin));

      const entry = await readFile(entryPath, 'utf8');
      expect(entry).toContain('__setLiveBindingName("VOID_LIVE")');
      if (dev) {
        expect(entry).toContain('__setLiveDev(true);');
        expect(entry).not.toContain('__checkLiveStreamIds');
      } else {
        expect(entry).not.toContain('__setLiveDev');
        expect(entry).toContain('__checkLiveStreamIds();');
      }
    },
  );

  it.each([
    { name: 'a native build', command: 'build' as const, enabled: true, emitted: true },
    { name: 'the dev server', command: 'serve' as const, enabled: true, emitted: false },
    { name: 'a managed build', command: 'build' as const, enabled: true, managed: true },
    { name: 'an unset option', command: 'build' as const, enabled: false, emitted: false },
  ])('writes the HTTPS redirect into the Worker entry for $name', async (testCase) => {
    const { command, enabled, managed, emitted = false } = testCase;
    if (managed) {
      vi.stubEnv('VOID_DEPLOY_PROJECT_ID', 'project-id');
    }
    try {
      const root = await createTempRoot();
      const plugin = createRoutingPlugin(root, {
        isAuthEnabled: () => false,
        routing: enabled ? { alwaysUseHttps: true } : undefined,
      });
      runConfig(plugin, { command, mode: 'production' });
      resolveConfig(plugin, command);
      await (command === 'serve' ? startDevServer(plugin) : runBuildStart(plugin));

      const entry = await readFile(join(root, '.void', 'entry.ts'), 'utf8');
      expect(entry.includes('alwaysUseHttps: true')).toBe(emitted);
      // The app itself never redirects, so in-process `fetch` stays on HTTP.
      const load = getHookHandler(plugin.load) as (id: string) => Promise<string | undefined>;
      expect(await load('virtual:void-routes')).not.toContain('alwaysUseHttps');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    {
      name: 'a platform build using D1',
      command: 'build' as const,
      module: 'void/db',
      emitted: true,
    },
    {
      name: 'a platform build using KV',
      command: 'build' as const,
      module: 'void/kv',
      emitted: true,
    },
    {
      name: 'a platform build using R2',
      command: 'build' as const,
      module: 'void/storage',
      emitted: true,
    },
    { name: 'a platform build without data bindings', command: 'build' as const },
    { name: 'the dev server', command: 'serve' as const, module: 'void/kv' },
    {
      name: 'a native Cloudflare deploy build',
      command: 'build' as const,
      module: 'void/kv',
      native: true,
    },
  ])('injects the remote binding handler only for $name', async (testCase) => {
    const { command, module, native, emitted = false } = testCase;
    if (native) {
      vi.stubEnv('VOID_CLOUDFLARE_DEPLOY_BUILD', '1');
    }
    try {
      const root = await createTempRoot();
      const source = module
        ? `import * as binding from ${JSON.stringify(module)};\nexport const GET = () => String(binding);\n`
        : 'export const GET = () => "ok";\n';
      await writeFile(join(root, 'routes', 'index.ts'), source);
      const plugin = createRoutingPlugin(root, { isAuthEnabled: () => false });
      runConfig(plugin, { command, mode: 'production' });
      resolveConfig(plugin, command);
      await (command === 'serve' ? startDevServer(plugin) : runBuildStart(plugin));

      const load = getHookHandler(plugin.load) as (id: string) => Promise<string | undefined>;
      const routes = await load('virtual:void-routes');
      expect(routes?.includes('createBindingHandler')).toBe(emitted);
      expect(routes?.includes('return __voidHandleBindingCall(request);')).toBe(emitted);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('routingPlugin native asset Worker bypass', () => {
  const CHUNK = 'assets/main-abcdefgh.js';

  afterEach(async () => {
    vi.unstubAllEnvs();
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function createBuildRoot(options: { route?: boolean } = {}): Promise<string> {
    const root = await createTempRoot();
    if (options.route !== false) {
      await writeFile(join(root, 'routes', 'index.ts'), 'export const GET = () => "ok";\n');
    }
    await mkdir(join(root, 'dist', 'client', 'assets'), { recursive: true });
    return root;
  }

  function clientBundle() {
    return {
      [CHUNK]: { type: 'chunk', fileName: CHUNK, immutable: true },
      '.vite/manifest.json': {
        type: 'asset',
        fileName: '.vite/manifest.json',
        source: JSON.stringify({ 'main.js': { file: CHUNK, isEntry: true } }),
      },
    };
  }

  async function runClientBuild(
    root: string,
    options: Partial<Omit<Parameters<typeof routingPlugin>[1], 'getApplicationAnalysis'>> = {},
    base = '/',
    copyPublicDir = true,
  ): Promise<Array<string>> {
    const plugin = createRoutingPlugin(root, {
      isAuthEnabled: () => false,
      ...options,
    });
    runConfig(plugin, { command: 'build', mode: 'production' });
    getHookHandler<(config: ResolvedConfig) => void>(plugin.configResolved)({
      build: { assetsDir: 'assets' },
      base,
      root,
      publicDir: join(root, 'public'),
      command: 'build',
      mode: 'production',
      plugins: [],
    } as unknown as ResolvedConfig);
    await runBuildStart(plugin);
    const environment = {
      name: 'client',
      config: {
        build: { manifest: true, outDir: 'dist/client', assetsDir: 'assets', copyPublicDir },
      },
    };
    const bundle = clientBundle();
    (getHookHandler(plugin.generateBundle) as (...args: Array<unknown>) => void).call(
      { environment },
      {},
      bundle,
    );
    const dir = join(root, 'dist/client');
    await mkdir(join(dir, '.vite'), { recursive: true });
    await writeFile(join(dir, '.vite/manifest.json'), bundle['.vite/manifest.json'].source);
    await writeFile(join(dir, CHUNK), 'export {};');
    const assets = { run_worker_first: ['/**'], not_found_handling: 'none' as const };
    plugin.api.finalizeCloudflareAssets(normalizePath(join(root, 'dist/client')), 'assets', assets);
    return assets.run_worker_first;
  }

  const headersPath = (root: string) => join(root, 'dist', 'client', '_headers');

  it('excludes the hashed chunk from the Worker and lists it as immutable', async () => {
    const root = await createBuildRoot();
    expect(await runClientBuild(root)).toEqual(['/**', `!/${CHUNK}`]);
    const headers = await readFile(headersPath(root), 'utf8');
    expect(headers.split('\n')[0]).toBe(GENERATED_ASSET_HEADERS_MARKER);
    expect(headers).toContain(`/${CHUNK}\n  Cache-Control: public, max-age=31536000, immutable\n`);
  });

  it.each(['/_headers', '/assets/*.js'])(
    'keeps chunks on the Worker when .assetsignore excludes %s',
    async (pattern) => {
      const root = await createBuildRoot();
      await writeFile(join(root, 'dist/client/.assetsignore'), pattern);
      expect(await runClientBuild(root)).toEqual(['/**']);
      expect(await pathExists(headersPath(root))).toBe(false);
    },
  );

  it('only bypasses public files copied in the current build', async () => {
    const root = await createBuildRoot();
    const source = join(root, 'public');
    const output = join(root, 'dist/client');
    await mkdir(source);
    await Promise.all(
      [source, output].map(async (dir) => {
        await writeFile(join(dir, 'favicon.ico'), 'icon');
        await writeFile(join(dir, '.assetsignore'), 'ignored.txt');
        await writeFile(join(dir, 'ignored.txt'), 'ignored');
      }),
    );
    await writeFile(join(source, 'robots.txt'), 'not copied yet');
    await writeFile(join(output, 'stale.txt'), 'old');
    expect(await runClientBuild(root)).toEqual(['/**', '!/' + CHUNK, '!/favicon.ico']);
    expect(await readFile(headersPath(root), 'utf8')).not.toContain('favicon.ico');

    await rm(join(source, 'favicon.ico'));
    await writeFile(join(output, 'robots.txt'), 'copied');
    expect(await runClientBuild(root)).toEqual(['/**', '!/' + CHUNK, '!/robots.txt']);

    expect(await runClientBuild(root, {}, '/', false)).toEqual(['/**', '!/' + CHUNK]);
  });

  it.each<number | Record<string, number>>([60, { '*': 60 }, { '/favicon.ico': 60 }])(
    'preserves public file revalidation with %j',
    async (revalidate) => {
      const root = await createBuildRoot();
      await mkdir(join(root, 'public'));
      await Promise.all(
        ['public', 'dist/client'].map(async (dir) => {
          await writeFile(join(root, dir, 'favicon.ico'), 'icon');
        }),
      );
      expect(await runClientBuild(root, { routing: { revalidate } })).not.toContain(
        '!/favicon.ico',
      );
    },
  );

  it('keeps the bypass when HTTPS enforcement is the only rule', async () => {
    const root = await createBuildRoot();
    expect(await runClientBuild(root, { routing: { alwaysUseHttps: true } })).toEqual([
      '/**',
      `!/${CHUNK}`,
    ]);
    expect(await readFile(headersPath(root), 'utf8')).toContain(`/${CHUNK}\n`);
  });

  it('keeps the Worker in front when HTTPS enforcement comes with a header rule', async () => {
    const root = await createBuildRoot();
    expect(
      await runClientBuild(root, {
        routing: { alwaysUseHttps: true, headers: { '/*': ['X-Frame-Options: DENY'] } },
      }),
    ).toEqual(['/**']);
    expect(await pathExists(headersPath(root))).toBe(false);
  });

  it('rewrites its own _headers on the next build', async () => {
    const root = await createBuildRoot();
    await writeFile(
      headersPath(root),
      `${GENERATED_ASSET_HEADERS_MARKER}\n/assets/old-12345678.js\n`,
    );
    await runClientBuild(root);
    const headers = await readFile(headersPath(root), 'utf8');
    expect(headers).toContain(`/${CHUNK}`);
    expect(headers).not.toContain('old-12345678');
  });

  it.each<
    [string, (root: string) => Promise<void> | void, Parameters<typeof runClientBuild>[1]?, string?]
  >([
    [
      'managed builds',
      () => {
        vi.stubEnv('VOID_DEPLOY_PROJECT_ID', 'project-id');
      },
    ],
    [
      'global middleware',
      async (root) => {
        await mkdir(join(root, 'middleware'));
        await writeFile(
          join(root, 'middleware', '01.log.ts'),
          'export default async (_c, next) => next();\n',
        );
      },
    ],
    [
      'middleware scoped to the assets folder',
      async (root) => {
        await mkdir(join(root, 'middleware'));
        await writeFile(
          join(root, 'middleware', '01.log.ts'),
          "export const paths = ['/assets/**'];\nexport default async (_c, next) => next();\n",
        );
      },
    ],
    [
      'a routing header rule',
      () => {},
      { routing: { headers: { '/*': ['X-Frame-Options: DENY'] } } },
    ],
    [
      'a public _headers file',
      async (root) => {
        await mkdir(join(root, 'public'));
        await writeFile(join(root, 'public', '_headers'), '');
      },
    ],
    ['a non-root base', () => {}, {}, '/app/'],
    [
      'a route under the assets folder',
      async (root) => {
        await mkdir(join(root, 'routes', 'assets'));
        await writeFile(
          join(root, 'routes', 'assets', '[id].ts'),
          'export const GET = () => "";\n',
        );
      },
    ],
    [
      'a page under the assets folder',
      async (root) => {
        await mkdir(join(root, 'pages', 'assets'), { recursive: true });
        await writeFile(join(root, 'pages', 'assets', '[id].tsx'), 'export default () => null;\n');
      },
    ],
    ['a redirect rule', () => {}, { routing: { redirects: { '/old': '/new' } } }],
    ['a fallback rule', () => {}, { routing: { fallbacks: { '/*': '/index.html' } } }],
    [
      'a public _redirects file',
      async (root) => {
        await mkdir(join(root, 'public'));
        await writeFile(join(root, 'public', '_redirects'), '');
      },
    ],
    [
      'a _redirects file added during the build',
      async (root) => {
        await writeFile(join(root, 'dist/client/_redirects'), '/assets/* /new/:splat 302');
      },
    ],
    [
      'a revalidate key under the assets folder',
      () => {},
      { routing: { revalidate: { '/assets/*': 60 } } },
    ],
    ['a prerender path under the assets folder', () => {}, { prerenderPaths: ['/assets/page'] }],
  ])('leaves the output unchanged for %s', async (_name, prepare, options, base) => {
    const root = await createBuildRoot();
    await prepare(root);
    expect(await runClientBuild(root, options, base)).toEqual(['/**']);
    expect(await pathExists(headersPath(root))).toBe(false);
  });

  it('keeps a user-authored _headers file and the Worker in front', async () => {
    const root = await createBuildRoot();
    const userHeaders = '/assets/*\n  X-Frame-Options: DENY\n';
    await writeFile(headersPath(root), userHeaders);
    expect(await runClientBuild(root)).toEqual(['/**']);
    expect(await readFile(headersPath(root), 'utf8')).toBe(userHeaders);
  });

  it('removes its stale _headers when the app is no longer eligible', async () => {
    const root = await createBuildRoot();
    await writeFile(headersPath(root), `${GENERATED_ASSET_HEADERS_MARKER}\n/${CHUNK}\n`);
    expect(
      await runClientBuild(root, { routing: { headers: { '/*': ['X-Frame-Options: DENY'] } } }),
    ).toEqual(['/**']);
    expect(await pathExists(headersPath(root))).toBe(false);
  });

  describe('output: "static" pages', () => {
    const PAGE_RULE = ['/__void', '/__void/*', '/api/hello', '/contact', '/items/*', '/products'];

    async function createPagesRoot(output = 'static'): Promise<string> {
      const root = await createBuildRoot({ route: false });
      const page = 'export default () => null;\n';
      await Promise.all(
        Object.entries({
          'void.json': JSON.stringify({ output }),
          'pages/index.tsx': page,
          'pages/about.tsx': page,
          'pages/products.tsx': page,
          'pages/products.server.ts': 'export const loader = () => ({});\n',
          'pages/contact.tsx': page,
          'pages/contact.server.ts': 'export const action = () => ({});\n',
          'pages/items/[id].tsx': page,
          'routes/api/hello.ts': 'export const GET = () => "hi";\n',
        }).map(async ([file, source]) => {
          await mkdir(dirname(join(root, file)), { recursive: true });
          await writeFile(join(root, file), source);
        }),
      );
      return root;
    }

    it('lists only paths with server code for the Worker and keeps the immutable _headers', async () => {
      const root = await createPagesRoot();
      expect(await runClientBuild(root)).toEqual(PAGE_RULE);
      expect(await readFile(headersPath(root), 'utf8')).toContain(`/${CHUNK}\n`);
    });

    it.each<[string, string, Parameters<typeof runClientBuild>[1]]>([
      ['output: "server"', 'server', {}],
      ['routing.alwaysUseHttps', 'static', { routing: { alwaysUseHttps: true } }],
      ['live updates', 'static', { live: { bindingName: 'LIVE', className: 'Live' } }],
    ])('keeps every page on the Worker with %s', async (_name, output, options) => {
      const root = await createPagesRoot(output);
      expect(await runClientBuild(root, options)).toEqual(['/**', `!/${CHUNK}`]);
    });
  });
});

import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
  realpath,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  getRootConfigPath,
  getWorkerAssetsDir,
  readBuildOutput,
} from '@cloudflare/build-output-utils';
import { createBuilder, createServer, normalizePath, preview, resolveConfig } from 'vite';
import type { InlineConfig } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { voidPlugin } from 'void';
import { execFileAsync } from '../../../../test/child-process.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import { prepareNativeWorkerDeploy } from '../../src/cli/cf-worker-deploy-output.ts';
import { verifyGeneratedDeployConfig } from '../../src/cli/deploy-artifact-validation.ts';
import { prepareCfBuildOutput } from '../../src/deploy.ts';
import { getMiniflareDatabasePath, runMigrations } from '../../src/migrations/runner.ts';
import {
  nativeAuxiliaryWorkers,
  toNativeCloudflareConfig,
} from '../../src/plugin-cloudflare-config.ts';
import { cloudflare } from '../../src/plugin-cloudflare.ts';

const roots: Array<string> = [];
async function project(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'void-cf-v2-')));
  roots.push(root);
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', name: 'void-cf-v2' }),
  );
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  return root;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { force: true, recursive: true });
    }),
  );
});

describe('Cloudflare v2 compatibility', () => {
  it('previews a Void Auth app with a shell-only secret', async () => {
    const root = await project();
    await mkdir(join(root, 'node_modules'));
    await symlink(join(import.meta.dirname, '../..'), join(root, 'node_modules/void'), 'junction');
    await mkdir(join(root, 'routes'));
    await writeFile(
      join(root, 'void.config.ts'),
      'export default { auth: { providers: ["email"] } };',
    );
    await writeFile(
      join(root, 'routes/index.ts'),
      'export const GET = (c) => c.text("Auth preview");',
    );
    vi.stubEnv('BETTER_AUTH_SECRET', undefined);
    vi.stubEnv('VOID_CLOUDFLARE_DEPLOY_BUILD', undefined);
    vi.stubEnv('VOID_INSPECTOR_PORT', 'false');
    const config = (): InlineConfig => ({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: voidPlugin(),
    });
    await (await createBuilder(config())).buildApp();

    vi.stubEnv('BETTER_AUTH_SECRET', 'void-preview-test-secret-0123456789abcdef');
    const server = await preview({ ...config(), preview: { host: '127.0.0.1', port: 0 } });
    try {
      const response = await fetch(server.resolvedUrls!.local[0]);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('Auth preview');
    } finally {
      await server.close();
    }
  });

  it('uses local D1 IDs in dev and preview for entry and auxiliary Workers', async () => {
    const root = await project();
    const configPath = join(root, 'worker-config.json');
    const migrations = join(root, 'migrations');
    await mkdir(migrations);
    const persistRoot = join(root, '.void');
    const query =
      "return Response.json(await env.DB.prepare('SELECT name FROM users').first('name'));";
    await writeFile(
      join(root, 'entry.js'),
      `export default { async fetch(req, env) { if (new URL(req.url).pathname.startsWith('/lookup/')) return env.HELPER.fetch(req); ${query} } };`,
    );
    await writeFile(
      join(root, 'helper.js'),
      `export default { async fetch(req, env) { if (new URL(req.url).pathname === '/lookup/shared') return Response.json(await env.SHARED.prepare('SELECT name FROM users').first('name')); ${query} } };`,
    );
    for (const name of ['entry', 'helper']) {
      await writeFile(
        join(migrations, '0001_users.sql'),
        `CREATE TABLE users (name TEXT);
INSERT INTO users VALUES ('${name}');`,
      );
      await runMigrations(migrations, getMiniflareDatabasePath(persistRoot, name + '-preview'));
    }
    let usePreviewIds = true;
    const database = (name: string) => ({
      binding: 'DB',
      database_name: name,
      database_id: name + '-deploy',
      ...(usePreviewIds ? { preview_database_id: name + '-preview' } : {}),
    });
    const config = async (): Promise<InlineConfig> => {
      await writeFile(
        configPath,
        JSON.stringify({
          name: 'entry',
          main: './entry.js',
          compatibility_date: '2026-02-24',
          d1_databases: [database('entry')],
          services: [{ binding: 'HELPER', service: 'helper' }],
        }),
      );
      return {
        root,
        configFile: false,
        logLevel: 'silent',
        plugins: cloudflare({
          root: process.cwd(),
          configPath,
          config: () => ({}),
          inspectorPort: false,
          persistState: { path: persistRoot },
          viteEnvironment: { name: 'ssr' },
          auxiliaryWorkers: [
            {
              config: (_, { entryWorkerConfig }) => ({
                name: 'helper',
                main: './helper.js',
                compatibility_date: '2026-02-24',
                d1_databases: [
                  database('helper'),
                  { ...entryWorkerConfig.d1_databases![0], binding: 'SHARED' },
                ],
              }),
            },
          ],
        }),
      };
    };
    async function checkResponses(base: string) {
      for (const [path, name] of [
        ['/', 'entry'],
        ['/lookup/auxiliary', 'helper'],
        ['/lookup/shared', 'entry'],
      ]) {
        const response = await fetch(new URL(path, base));
        expect(response.status).toBe(200);
        expect(await response.json()).toBe(name);
      }
    }
    const dev = await createServer({ ...(await config()), server: { port: 0 } });
    try {
      await dev.listen();
      await checkResponses(dev.resolvedUrls!.local[0]);
    } finally {
      await dev.close();
    }
    await (await createBuilder(await config())).buildApp();
    const server = await preview({ ...(await config()), preview: { port: 0 } });
    try {
      await checkResponses(server.resolvedUrls!.local[0]);
    } finally {
      await server.close();
    }
    const upload = await prepareCfBuildOutput(root);
    expect(upload).not.toBeNull();
    try {
      const { workers } = await readBuildOutput(upload!.directory);
      expect(workers.default.config.env?.DB).toMatchObject({ id: 'entry-deploy' });
      expect(workers.helper.config.env?.SHARED).toMatchObject({ id: 'entry-deploy' });
      expect(workers.helper.config.env?.DB).toMatchObject({ id: 'helper-deploy' });
      expect(
        await pathExists(
          join(dirname(getRootConfigPath(upload!.directory)), 'void-d1-preview.json'),
        ),
      ).toBe(false);
    } finally {
      await upload?.dispose();
    }
    usePreviewIds = false;
    await (await createBuilder(await config())).buildApp();
    expect(await pathExists(join(dirname(getRootConfigPath(root)), 'void-d1-preview.json'))).toBe(
      false,
    );
  });

  it('includes split Worker modules in a Wrangler deployment', async () => {
    const root = await project();
    await writeFile(
      join(root, 'worker.js'),
      "export default { async fetch() { return new Response((await import('./chunk.js')).default); } };",
    );
    await writeFile(join(root, 'chunk.js'), "export default 'chunk-loaded';");
    const builder = await createBuilder({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: cloudflare({
        root: process.cwd(),
        config: () => ({ name: 'split-worker', main: './worker.js' }),
        viteEnvironment: { name: 'ssr' },
      }),
    });
    await builder.buildApp();
    const { manifest } = (await readBuildOutput(root)).workers.default.config;
    const chunks = Object.entries(manifest!.modules)
      .filter(([name, module]) => module.type === 'esm' && name !== manifest!.mainModule)
      .map(([name]) => name);
    expect(chunks.length).toBeGreaterThan(0);
    // Each Worker module ships with its source map unless the app turns maps off.
    for (const name of [manifest!.mainModule, ...chunks]) {
      expect(manifest!.modules[`${name}.map`]).toEqual({ type: 'sourcemap' });
    }

    const wranglerPackage = createRequire(
      new URL('../../../../platform/packages/dashboard/package.json', import.meta.url),
    ).resolve('wrangler/package.json');
    const wrangler = join(dirname(wranglerPackage), 'bin/wrangler.js');
    const uploadDir = join(root, 'upload');
    await execFileAsync(
      process.execPath,
      [
        wrangler,
        'deploy',
        '--config',
        join(root, 'dist/ssr/wrangler.json'),
        '--dry-run',
        '--outdir',
        uploadDir,
        '--autoconfig=false',
      ],
      { cwd: root, env: { ...process.env, WRANGLER_SEND_METRICS: 'false' }, timeout: 20_000 },
    );
    const uploaded = (await readdir(uploadDir, { recursive: true })).map((file) =>
      normalizePath(String(file)),
    );
    for (const chunk of chunks) {
      expect(uploaded).toContain(chunk);
    }
  });

  it.each<{
    name: string;
    app: InlineConfig;
    worker: boolean | 'inline' | 'hidden';
    observability?: boolean;
  }>([
    { name: 'by default', app: {}, worker: true },
    { name: 'with Workers Observability on', app: {}, worker: true, observability: true },
    {
      name: 'off when the app turns maps off with Workers Observability on',
      app: { build: { sourcemap: false } },
      worker: false,
      observability: true,
    },
    {
      name: 'off when the app turns maps off',
      app: { build: { sourcemap: false } },
      worker: false,
    },
    {
      name: 'as the Worker environment sets them',
      app: {
        build: { sourcemap: true },
        environments: { ssr: { build: { sourcemap: 'hidden' } } },
      },
      worker: 'hidden',
    },
  ])('emits Worker source maps $name, never for the client', async (row) => {
    const { app, worker, observability } = row;
    const root = await project();
    await writeFile(
      join(root, 'worker.js'),
      'export default { fetch() { return new Response(); } };',
    );
    await writeFile(
      join(root, 'auxiliary.js'),
      'export default { fetch() { return new Response(); } };',
    );
    const resolved = await resolveConfig(
      {
        ...app,
        root,
        configFile: false,
        logLevel: 'silent',
        plugins: cloudflare({
          root: process.cwd(),
          config: () => ({
            name: 'app',
            main: './worker.js',
            ...(observability ? { observability: { enabled: true } } : {}),
          }),
          viteEnvironment: { name: 'ssr', childEnvironments: ['child'] },
          auxiliaryWorkers: [{ config: { name: 'auxiliary-worker', main: './auxiliary.js' } }],
        }),
      },
      'build',
    );
    expect(resolved.environments.ssr?.build.sourcemap).toBe(worker);
    expect(resolved.environments.child?.build.sourcemap).toBe(app.build?.sourcemap ?? true);
    expect(resolved.environments.auxiliary_worker?.build.sourcemap).toBe(
      app.build?.sourcemap ?? true,
    );
    expect(resolved.environments.client?.build.sourcemap).toBe(app.build?.sourcemap ?? false);
  });

  it.each<{ name: string; enforce?: 'post'; off: InlineConfig }>([
    {
      name: 'a post plugin',
      enforce: 'post',
      off: { environments: { ssr: { build: { sourcemap: false } } } },
    },
    {
      name: 'a plugin listed after Void',
      off: { environments: { ssr: { build: { sourcemap: false } } } },
    },
    {
      name: 'a post plugin, at the top level,',
      enforce: 'post',
      off: { build: { sourcemap: false } },
    },
    { name: 'a plugin listed after Void, at the top level,', off: { build: { sourcemap: false } } },
  ])('lets $name turn Worker source maps off', async ({ enforce, off }) => {
    const root = await project();
    await writeFile(
      join(root, 'worker.js'),
      'export default { fetch() { return new Response(); } };',
    );
    await writeFile(
      join(root, 'auxiliary.js'),
      'export default { fetch() { return new Response(); } };',
    );
    const resolved = await resolveConfig(
      {
        root,
        configFile: false,
        logLevel: 'silent',
        plugins: [
          cloudflare({
            root: process.cwd(),
            config: () => ({ name: 'app', main: './worker.js' }),
            viteEnvironment: { name: 'ssr', childEnvironments: ['child'] },
            auxiliaryWorkers: [{ config: { name: 'auxiliary-worker', main: './auxiliary.js' } }],
          }),
          {
            name: 'test:no-worker-sourcemaps',
            enforce,
            config: () => off,
          },
        ],
      },
      'build',
    );
    expect(resolved.environments.ssr?.build.sourcemap).toBe(false);
    // A top-level value reaches every Worker; an `ssr` value only that one.
    expect(resolved.environments.child?.build.sourcemap).toBe(off.build?.sourcemap ?? true);
    expect(resolved.environments.auxiliary_worker?.build.sourcemap).toBe(
      off.build?.sourcemap ?? true,
    );
    expect(resolved.environments.client?.build.sourcemap).toBe(false);
  });

  it.each<{ first: boolean; later: boolean }>([
    { first: true, later: false },
    { first: false, later: true },
  ])(
    'lets a later top-level build.sourcemap $later replace the app value $first',
    async ({ first, later }) => {
      const root = await project();
      await writeFile(
        join(root, 'worker.js'),
        'export default { fetch() { return new Response(); } };',
      );
      const resolved = await resolveConfig(
        {
          root,
          configFile: false,
          logLevel: 'silent',
          build: { sourcemap: first },
          plugins: [
            cloudflare({
              root: process.cwd(),
              config: () => ({ name: 'app', main: './worker.js' }),
              viteEnvironment: { name: 'ssr' },
            }),
            {
              name: 'test:later-sourcemap',
              enforce: 'post',
              config: () => ({ build: { sourcemap: later } }),
            },
          ],
        },
        'build',
      );
      expect(resolved.build.sourcemap).toBe(later);
      expect(resolved.environments.ssr?.build.sourcemap).toBe(later);
    },
  );

  const excludeSources = (exclude: boolean) => ({
    rolldownOptions: { output: { sourcemapExcludeSources: exclude } },
  });

  it.each<{
    name: string;
    exclude?: boolean;
    viaPlugin?: boolean;
    mapsOff?: boolean;
    mapsKeepText: boolean;
    captured: boolean;
  }>([
    { name: 'by default', mapsKeepText: false, captured: true },
    {
      name: 'when the app keeps sourcesContent',
      exclude: false,
      mapsKeepText: true,
      captured: true,
    },
    {
      name: 'when a later plugin keeps sourcesContent',
      exclude: false,
      viaPlugin: true,
      mapsKeepText: true,
      captured: true,
    },
    { name: 'when the app excludes sources', exclude: true, mapsKeepText: false, captured: false },
    { name: 'when the app turns maps off', mapsOff: true, mapsKeepText: false, captured: false },
  ])(
    'moves Worker map text to the original sources file $name',
    async ({ exclude, viaPlugin, mapsOff, mapsKeepText, captured }) => {
      const root = await project();
      await writeFile(
        join(root, 'worker.js'),
        "import greeting from 'virtual:greeting';\n" +
          "export default { async fetch() { return new Response(greeting + (await import('./chunk.js')).default); } };",
      );
      await writeFile(join(root, 'chunk.js'), "export default 'chunk';");
      // Stale text from an earlier build must not survive.
      await mkdir(join(root, 'dist'), { recursive: true });
      await writeFile(
        join(root, 'dist/ssr.original-sources.json'),
        '{"version":1,"maps":{"old.js.map":{}}}',
      );
      const builder = await createBuilder({
        root,
        configFile: false,
        logLevel: 'silent',
        ...(mapsOff && { build: { sourcemap: false } }),
        ...(exclude === undefined || viaPlugin
          ? {}
          : { environments: { ssr: { build: excludeSources(exclude) } } }),
        plugins: [
          ...(viaPlugin
            ? [
                {
                  name: 'test:keep-sources',
                  enforce: 'post' as const,
                  configEnvironment: (name: string) =>
                    name === 'ssr' ? { build: excludeSources(exclude!) } : undefined,
                },
              ]
            : []),
          {
            name: 'test:virtual-greeting',
            resolveId: (id) => (id === 'virtual:greeting' ? id : undefined),
            load: (id) => (id === 'virtual:greeting' ? "export default 'hello ';" : undefined),
          },
          ...cloudflare({
            root: process.cwd(),
            config: () => ({ name: 'original-sources', main: './worker.js' }),
            viteEnvironment: { name: 'ssr' },
          }),
        ],
      });
      await builder.buildApp();
      const ssr = join(root, 'dist/ssr');
      const maps = (await readdir(ssr, { recursive: true }))
        .map((file) => normalizePath(String(file)))
        .filter((file) => file.endsWith('.map'));
      expect(maps.length > 1).toBe(!mapsOff);
      // A build with no original sources writes no file, so it deploys to a platform that
      // cannot keep one, and removes a file an earlier build left.
      expect(await pathExists(join(root, 'dist/ssr.original-sources.json'))).toBe(captured);
      if (!captured) {
        await Promise.all(
          maps.map(async (name) => {
            const map = JSON.parse(await readFile(join(ssr, name), 'utf8')) as object;
            expect('sourcesContent' in map).toBe(mapsKeepText);
          }),
        );
        expect(await pathExists(join(root, '.void/original-sources'))).toBe(false);
        return;
      }
      const scan = JSON.parse(
        await readFile(join(root, 'dist/ssr.original-sources.json'), 'utf8'),
      ) as {
        version: number;
        maps: Record<string, { sources: Array<string>; sourcesContent: Array<string | null> }>;
      };
      expect(scan.version).toBe(1);
      expect(Object.keys(scan.maps).sort()).toEqual([...maps].sort());
      await Promise.all(
        maps.map(async (name) => {
          const map = JSON.parse(await readFile(join(ssr, name), 'utf8')) as {
            sources: Array<string>;
            sourcesContent?: Array<string>;
          };
          expect(map.sourcesContent !== undefined).toBe(mapsKeepText);
          expect(scan.maps[name]?.sources).toEqual(map.sources);
        }),
      );
      const text = Object.values(scan.maps).flatMap((map) =>
        map.sources.map((source, index) => [source, map.sourcesContent[index]]),
      );
      expect(text).toContainEqual([
        expect.stringContaining('virtual:greeting'),
        "export default 'hello ';",
      ]);
      expect(text).toContainEqual([expect.stringContaining('chunk.js'), "export default 'chunk';"]);
      expect(await pathExists(join(root, '.void/original-sources'))).toBe(false);
    },
  );

  it('leaves a .map asset that is not JSON as a plugin emitted it', async () => {
    const root = await project();
    await writeFile(
      join(root, 'worker.js'),
      'export default { fetch() { return new Response(); } };',
    );
    const builder = await createBuilder({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [
        {
          name: 'test:binary-map',
          applyToEnvironment: (environment) => environment.name === 'ssr',
          generateBundle() {
            this.emitFile({ type: 'asset', fileName: 'tiles.map', source: 'not json' });
          },
        },
        ...cloudflare({
          root: process.cwd(),
          config: () => ({ name: 'binary-map', main: './worker.js' }),
          viteEnvironment: { name: 'ssr' },
        }),
      ],
    });
    await builder.buildApp();
    expect(await readFile(join(root, 'dist/ssr/tiles.map'), 'utf8')).toBe('not json');
  });

  it('emits no client source maps when the client resolves the workerd condition', async () => {
    const root = await project();
    await writeFile(
      join(root, 'worker.js'),
      'export default { fetch() { return new Response(); } };',
    );
    await writeFile(join(root, 'client.js'), "document.body.append('client');");
    const app = (): InlineConfig => ({
      root,
      configFile: false,
      logLevel: 'silent',
      environments: {
        client: {
          resolve: { conditions: ['workerd', 'browser'] },
          build: { rolldownOptions: { input: join(root, 'client.js') } },
        },
      },
      plugins: cloudflare({
        root: process.cwd(),
        config: () => ({ name: 'app', main: './worker.js' }),
        viteEnvironment: { name: 'ssr' },
      }),
    });
    const resolved = await resolveConfig(app(), 'build');
    expect(resolved.environments.client?.build.sourcemap).toBe(false);
    expect(resolved.environments.ssr?.build.sourcemap).toBe(true);

    await (await createBuilder(app())).buildApp();
    const files = async (directory: string) =>
      (await readdir(directory, { recursive: true })).map((file) => normalizePath(String(file)));
    const assets = await files(getWorkerAssetsDir(root));
    expect(assets.some((file) => file.endsWith('.js'))).toBe(true);
    expect(assets.filter((file) => file.endsWith('.map'))).toEqual([]);
    expect(
      (await files(join(root, 'dist/client'))).filter((file) => file.endsWith('.map')),
    ).toEqual([]);
    expect((await files(join(root, 'dist/ssr'))).some((file) => file.endsWith('.map'))).toBe(true);
  });

  it.each(['CACHE', 'TOKEN'])(
    'rejects a Worker var that would replace the %s binding',
    async (name) => {
      const root = await project();
      expect(() =>
        toNativeCloudflareConfig(
          {
            vars: { [name]: 'enabled' },
            kv_namespaces: [{ binding: 'CACHE', id: 'existing-cache' }],
            secrets: { required: ['TOKEN'] },
          },
          root,
        ),
      ).toThrow(`Worker var ${name} conflicts with a Cloudflare binding of the same name.`);
    },
  );

  it('lets local vars supply required secrets only in development', async () => {
    const root = await project();
    const raw = {
      name: 'app',
      main: 'virtual:entry',
      vars: { TOKEN: 'local-only' },
      secrets: { required: ['TOKEN', 'OTHER_SECRET'] },
    };
    expect(toNativeCloudflareConfig(raw, root, 'serve').worker.env).toMatchObject({
      TOKEN: { type: 'text', value: 'local-only' },
      OTHER_SECRET: { type: 'secret' },
    });
    expect(() =>
      toNativeCloudflareConfig(
        { vars: { CACHE: 'local-only' }, kv_namespaces: [{ binding: 'CACHE', id: 'cache' }] },
        root,
        'serve',
      ),
    ).toThrow('Worker var CACHE conflicts with a Cloudflare binding of the same name.');

    await expect(
      resolveConfig(
        {
          root,
          configFile: false,
          mode: 'development',
          plugins: cloudflare({
            root: process.cwd(),
            config: () => raw,
            viteEnvironment: { name: 'ssr' },
          }),
        },
        'build',
      ),
    ).rejects.toThrow('Worker var TOKEN conflicts with a Cloudflare binding of the same name.');
  });

  it('selects named environments explicitly without letting production mode select one', async () => {
    const root = await project();
    expect(toNativeCloudflareConfig({}, root).worker?.name).toBe('void-cf-v2');
    const raw = {
      name: 'base',
      vars: { COLOR: 'base' },
      env: {
        production: { name: 'production-app', vars: { COLOR: 'production' } },
        staging: { name: 'staging-app', vars: { COLOR: 'staging' } },
      },
    };
    vi.stubEnv('CLOUDFLARE_ENV', undefined);
    expect(toNativeCloudflareConfig(raw, root).worker?.name).toBe('base');
    vi.stubEnv('CLOUDFLARE_ENV', 'staging');
    expect(toNativeCloudflareConfig(raw, root).worker).toMatchObject({
      name: 'staging-app',
      env: { COLOR: { value: 'staging' } },
    });
    vi.stubEnv('CLOUDFLARE_ENV', 'production');
    expect(toNativeCloudflareConfig(raw, root).worker?.name).toBe('production-app');
  });

  it.each(['class_name', 'exports'])(
    'builds a managed sandbox without a named image via %s',
    async (link) => {
      const root = await project();
      await writeFile(
        join(root, 'worker.js'),
        "export class Box {}\nexport default { fetch: () => new Response('ok') };\n",
      );
      const builder = await createBuilder({
        root,
        configFile: false,
        logLevel: 'silent',
        plugins: cloudflare({
          root: process.cwd(),
          config: () => ({
            name: 'container-app',
            account_id: 'account-id',
            main: 'worker.js',
            durable_objects: { bindings: [{ name: 'BOX', class_name: 'Box' }] },
            ...(link === 'exports'
              ? {
                  exports: { Box: { type: 'durable-object', storage: 'sqlite', container: 'box' } },
                }
              : { migrations: [{ tag: 'v1', new_sqlite_classes: ['Box'] }] }),
            containers: [
              {
                name: 'box',
                scheduling_policy: 'durable_object',
                ...(link === 'class_name' && { class_name: 'Box' }),
              },
            ],
          }),
          viteEnvironment: { name: 'ssr' },
        }),
      });
      await builder.buildApp();
      const checkOutput = async (directory: string) => {
        const { workers, containers } = await readBuildOutput(directory);
        expect(workers.default.config.exports?.Box).toMatchObject({
          container: 'box',
          storage: 'sqlite',
        });
        expect(containers.map(({ config }) => config)).toEqual([
          { name: 'box', schedulingPolicy: 'durable-object' },
        ]);
      };
      await checkOutput(root);
      const deploy = await prepareNativeWorkerDeploy(
        root,
        join(root, 'dist/ssr/wrangler.json'),
        'account-id',
      );
      try {
        await deploy.output.verifySettings?.();
        await checkOutput(deploy.output.directory);
      } finally {
        await deploy.output.dispose();
      }
    },
  );

  it('defers only app-supplied images when building multiple containers', async () => {
    const root = await project();
    await writeFile(
      join(root, 'worker.js'),
      "export class Box {}\nexport class Managed {}\nexport default { fetch: () => new Response('ok') };\n",
    );
    await writeFile(
      join(root, 'helper.js'),
      "export default { fetch: () => new Response('helper') };",
    );
    const builder = await createBuilder({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: cloudflare({
        root: process.cwd(),
        config: () => ({
          name: 'container-app',
          account_id: 'account-id',
          main: 'worker.js',
          compatibility_date: '2026-02-24',
          durable_objects: {
            bindings: [
              { name: 'BOX', class_name: 'Box' },
              { name: 'MANAGED', class_name: 'Managed' },
            ],
          },
          migrations: [{ tag: 'v1', new_sqlite_classes: ['Box', 'Managed'] }],
          containers: [
            { name: 'box', class_name: 'Box', image: 'docker.io/example/box:1' },
            { name: 'managed', class_name: 'Managed', scheduling_policy: 'durable_object' },
          ],
        }),
        viteEnvironment: { name: 'ssr' },
        auxiliaryWorkers: [
          {
            config: { name: 'helper', main: 'helper.js', compatibility_date: '2026-02-24' },
            viteEnvironment: { name: 'helper' },
          },
        ],
      }),
    });
    await builder.buildApp();
    const built = await readBuildOutput(root);
    expect(built.containers.map(({ config }) => config.name)).toEqual(['managed']);
    const helper = Object.values(built.workers).find((worker) => worker.config.name === 'helper')!;
    await writeFile(join(helper.bundleDir!, 'undeclared.txt'), 'must not be uploaded');
    const artifact = await prepareCfBuildOutput(root);
    expect(artifact).not.toBeNull();
    try {
      const prepared = await readBuildOutput(artifact!.directory);
      expect(Object.values(prepared.workers).map((worker) => worker.config.name)).toContain(
        'helper',
      );
      const preparedHelper = Object.values(prepared.workers).find(
        (worker) => worker.config.name === 'helper',
      )!;
      expect(await pathExists(join(preparedHelper.bundleDir!, 'undeclared.txt'))).toBe(false);
      expect(prepared.containers.map(({ config }) => config.name).sort()).toEqual([
        'box',
        'managed',
      ]);
      expect(prepared.containers.find(({ config }) => config.name === 'box')?.config).toMatchObject(
        {
          name: 'box',
          image: { reference: 'docker.io/example/box:1' },
        },
      );
    } finally {
      await artifact?.dispose();
    }
    const deploy = await prepareNativeWorkerDeploy(
      root,
      join(root, 'dist/ssr/wrangler.json'),
      'account-id',
    );
    try {
      await deploy.output.verifySettings?.();
      const staged = await readBuildOutput(deploy.output.directory);
      expect(Object.keys(staged.workers)).toEqual(['default']);
      expect(staged.workers.default.config.exports?.Box).toMatchObject({ container: 'box' });
      expect(staged.workers.default.config.exports?.Managed).toMatchObject({
        container: 'managed',
      });
      expect(staged.containers.map(({ config }) => config.name).sort()).toEqual(['box', 'managed']);
    } finally {
      await deploy.output.dispose();
    }
    await writeFile(
      built.containers[0].configPath,
      JSON.stringify({ ...built.containers[0].config, name: 'other' }),
    );
    await expect(
      prepareNativeWorkerDeploy(root, join(root, 'dist/ssr/wrangler.json'), 'account-id'),
    ).rejects.toThrow('does not match');
    const metadataPath = join(dirname(getRootConfigPath(root)), 'void-containers.json');
    await writeFile(metadataPath, JSON.stringify({ workerDirectory: '../outside' }));
    await expect(prepareCfBuildOutput(root)).rejects.toThrow('Invalid Void Container');
  });

  it('preserves app-relative Container image paths when writing the built Worker config', async () => {
    const root = await project();
    await writeFile(
      join(root, 'worker.js'),
      "export class Box {}\nexport default { fetch: () => new Response('ok') };\n",
    );
    await mkdir(join(root, 'sandbox'));
    await writeFile(join(root, 'sandbox', 'Dockerfile'), 'FROM scratch\n');
    const images = {
      default: { dockerfile: './sandbox/Dockerfile', build_context: './sandbox' },
      absolute: { dockerfile: join(root, 'sandbox', 'Dockerfile') },
      remote: { image: 'docker.io/example/box:1' },
    };
    const containers = [
      { name: 'box', class_name: 'Box', scheduling_policy: 'durable_object', images },
    ] as const;
    const builder = await createBuilder({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: cloudflare({
        root: process.cwd(),
        config: () => ({
          name: 'container-app',
          account_id: 'account-id',
          main: 'worker.js',
          durable_objects: { bindings: [{ name: 'BOX', class_name: 'Box' }] },
          migrations: [{ tag: 'v1', new_sqlite_classes: ['Box'] }],
          containers: [...containers],
        }),
        viteEnvironment: { name: 'ssr' },
      }),
    });
    await builder.buildApp();
    expect(
      verifyGeneratedDeployConfig(root, {
        accountId: 'account-id',
        workerName: 'container-app',
        expectedContainers: [...containers],
      }),
    ).toEqual({ ok: true });
    const output = join(root, 'dist', 'ssr');
    const built = JSON.parse(await readFile(join(output, 'wrangler.json'), 'utf8')) as {
      containers: Array<{ images: typeof images }>;
    };
    const emitted = built.containers[0].images;
    expect(resolve(output, emitted.default.dockerfile)).toBe(join(root, 'sandbox', 'Dockerfile'));
    expect(resolve(output, emitted.default.build_context)).toBe(join(root, 'sandbox'));
    expect(emitted.absolute).toEqual(images.absolute);
    expect(emitted.remote).toEqual(images.remote);
    expect(images.default).toEqual({
      dockerfile: './sandbox/Dockerfile',
      build_context: './sandbox',
    });
  });

  // The plugin does not support local Containers on Windows.
  it.skipIf(process.platform === 'win32')(
    'binds Container Durable Objects in the dev server and keeps their upload form in builds',
    async () => {
      const root = await project();
      await writeFile(
        join(root, 'worker.js'),
        `export class Box {}
export class Sandbox {}
export class Plain {}
export default {
  fetch: (_, env) =>
    Response.json(
      Object.fromEntries(
        ['BOX', 'SANDBOX', 'PLAIN', 'REMOTE', 'AUTHORED'].map((name) => [
          name,
          typeof env[name]?.getByName,
        ]),
      ),
      { headers: { 'x-sandbox-unavailable': String(env.__VOID_SANDBOX_DEV_UNAVAILABLE) } },
    ),
};
`,
      );
      await writeFile(join(root, 'Dockerfile'), 'FROM scratch\n');
      // The dev server prepares images at startup but starts no Container until one is
      // used, so a stub lets this test run the real plugin and Miniflare without Docker.
      // `docker build -f -` receives the Dockerfile on stdin. The stub reads it, because
      // a stub that exits first makes that write fail with an uncaught EPIPE.
      const docker = join(root, 'docker-stub');
      await writeFile(docker, '#!/bin/sh\nif [ "$1" = build ]; then cat >/dev/null; fi\nexit 0\n', {
        mode: 0o755,
      });
      vi.stubEnv('WRANGLER_DOCKER_BIN', docker);
      const plugins = () =>
        cloudflare({
          root: process.cwd(),
          config: () => ({
            name: 'container-app',
            main: 'worker.js',
            compatibility_date: '2026-02-24',
            durable_objects: {
              bindings: [
                { name: 'BOX', class_name: 'Box' },
                { name: 'SANDBOX', class_name: 'Sandbox' },
                { name: 'PLAIN', class_name: 'Plain' },
              ],
            },
            migrations: [{ tag: 'v1', new_sqlite_classes: ['Box', 'Sandbox', 'Plain'] }],
            containers: [
              { name: 'box', class_name: 'Box', image: 'docker.io/example/box:1' },
              {
                name: 'sandbox',
                class_name: 'Sandbox',
                scheduling_policy: 'durable_object',
                images: { default: { dockerfile: join(root, 'Dockerfile') } },
              },
            ],
            unsafe: {
              bindings: [
                // Another Worker's class, named like a local Container class.
                {
                  name: 'REMOTE',
                  type: 'durable_object_namespace',
                  class_name: 'Box',
                  script_name: 'another-worker',
                },
                { name: 'AUTHORED', type: 'durable_object_namespace', class_name: 'Elsewhere' },
              ],
            },
          }),
          viteEnvironment: { name: 'ssr' },
          // The stub answers `docker info`, so the Sandbox keeps its container.
          sandboxClassName: 'Sandbox',
        });

      const server = await createServer({
        root,
        configFile: false,
        logLevel: 'silent',
        server: { port: 0 },
        plugins: plugins(),
      });
      try {
        await server.listen();
        const response = await fetch(server.resolvedUrls!.local[0]);
        expect(response.headers.get('x-sandbox-unavailable')).toBe('undefined');
        expect(await response.json()).toEqual({
          BOX: 'function',
          SANDBOX: 'function',
          PLAIN: 'function',
          REMOTE: 'undefined',
          AUTHORED: 'undefined',
        });
      } finally {
        await server.close();
      }

      const builder = await createBuilder({
        root,
        configFile: false,
        logLevel: 'silent',
        plugins: plugins(),
      });
      await builder.buildApp();
      expect((await readBuildOutput(root)).workers.default.config.env).toMatchObject({
        BOX: { type: 'unsafe:durable_object_namespace', class_name: 'Box' },
        SANDBOX: { type: 'unsafe:durable_object_namespace', class_name: 'Sandbox' },
        PLAIN: { type: 'durable-object', worker: 'container-app', exportName: 'Plain' },
        REMOTE: {
          type: 'unsafe:durable_object_namespace',
          class_name: 'Box',
          script_name: 'another-worker',
        },
        AUTHORED: { type: 'unsafe:durable_object_namespace', class_name: 'Elsewhere' },
      });
    },
  );

  it('preserves resource identities, required secrets and compatibility settings', async () => {
    const root = await project();
    const config = toNativeCloudflareConfig(
      {
        name: 'existing-app',
        main: './worker.ts',
        account_id: 'account-id',
        compatibility_date: '2026-02-24',
        compatibility_flags: ['nodejs_compat'],
        d1_databases: [{ binding: 'DB', database_name: 'existing', database_id: 'existing-id' }],
        kv_namespaces: [{ binding: 'CACHE', id: 'existing-cache' }],
        secrets: { required: ['API_KEY'] },
      },
      root,
    );
    expect(config.accountId).toBe('account-id');
    expect(config.worker).toMatchObject({
      name: 'existing-app',
      entrypoint: normalizePath(join(root, 'worker.ts')),
      compatibilityFlags: ['nodejs_compat'],
      env: {
        DB: { id: 'existing-id' },
        CACHE: { id: 'existing-cache' },
        API_KEY: { type: 'secret' },
      },
    });
  });

  it('adapts file and callback auxiliary worker options without executing the entry', async () => {
    const root = await project();
    await mkdir(join(root, 'aux'));
    await writeFile(
      join(root, 'aux/wrangler.toml'),
      'name = "helper"\nmain = "./worker.ts"\ncompatibility_date = "2026-02-24"\n',
    );
    const callback = vi.fn((_config, { entryWorkerConfig }) => ({
      vars: { OWNER: entryWorkerConfig.name },
    }));
    const workers = nativeAuxiliaryWorkers(
      [{ configPath: 'aux/wrangler.toml', config: callback, devOnly: true }],
      root,
    )!;
    const config = (
      workers[0].config as (input: {
        entryWorkerConfig: {
          name: string;
          compatibilityDate: string;
          compatibilityFlags: Array<string>;
        };
      }) => unknown
    )({
      entryWorkerConfig: { name: 'entry', compatibilityDate: '2026-02-24', compatibilityFlags: [] },
    });
    expect(config).toMatchObject({
      name: 'helper',
      entrypoint: normalizePath(join(root, 'aux/worker.ts')),
      env: { OWNER: { type: 'text', value: 'entry' } },
    });
    expect(workers[0].devOnly).toBe(true);
  });

  it('passes local values and account settings in memory without creating a root config', async () => {
    const root = await project();
    const plugins = cloudflare({
      root: process.cwd(),
      config: () => ({
        name: 'app',
        main: 'virtual:entry',
        account_id: 'account-id',
        vars: { LOCAL_SECRET: 'local-only' },
      }),
      viteEnvironment: { name: 'ssr' },
    });
    await resolveConfig({ root, configFile: false, plugins }, 'serve');
    expect(await pathExists(join(root, 'cloudflare.config.ts'))).toBe(false);
    expect(await pathExists(join(root, '.gitignore'))).toBe(false);
  });

  it('keeps inferred local producers out of auxiliary Worker config callbacks', async () => {
    const root = await project();
    vi.stubEnv('CLOUDFLARE_VITE_BUILD', undefined);
    const helperProducers = vi.fn();
    const plugins = cloudflare({
      root: process.cwd(),
      config: () => ({ name: 'entry', main: 'virtual:entry' }),
      viteEnvironment: { name: 'ssr' },
      localQueueProducers: () => ({
        queues: [{ filePath: 'inbox.ts', name: 'inbox', bindingName: 'QUEUE_INBOX' }],
        reserved: [],
      }),
      auxiliaryWorkers: [
        {
          config(_config, { entryWorkerConfig }) {
            const producers = entryWorkerConfig.queues?.producers ?? [
              { binding: 'QUEUE_INBOX', queue: 'helper-original' },
            ];
            helperProducers(producers);
            return { name: 'helper', main: 'helper.js', queues: { producers } };
          },
        },
      ],
    });
    await resolveConfig({ root, configFile: false, plugins }, 'serve');
    expect(helperProducers).toHaveBeenCalledExactlyOnceWith([
      { binding: 'QUEUE_INBOX', queue: 'helper-original' },
    ]);
  });

  it("starts no Worker in Vitest's server, in any mode, but keeps it in servers that tests start", async () => {
    const root = await project();
    const plugins = () =>
      cloudflare({
        root: process.cwd(),
        config: () => ({
          name: 'app',
          main: 'virtual:entry',
          compatibility_date: '2026-02-24',
          compatibility_flags: ['nodejs_compat'],
        }),
        viteEnvironment: { name: 'ssr' },
      });
    const pluginNames = async (config: InlineConfig) =>
      (await resolveConfig({ root, configFile: false, ...config }, 'serve')).plugins.map(
        (plugin) => plugin.name,
      );
    // Vitest adds plugins of its own to the server that runs the tests.
    const vitest = { name: 'vitest:config' };
    for (const mode of ['test', 'staging']) {
      const names = await pluginNames({ mode, plugins: [vitest, plugins()] });
      expect(names.filter((name) => name.includes('cloudflare'))).toEqual([]);
    }
    expect(await pluginNames({ mode: 'test', plugins: plugins() })).toContain(
      'vite-plugin-cloudflare',
    );
  });

  it('uses local bindings in a prerender and restores remote bindings for a subsequent preview', async () => {
    const root = await project();
    vi.stubEnv('CLOUDFLARE_API_BASE_URL', 'http://127.0.0.1:1');
    vi.stubEnv('CLOUDFLARE_API_TOKEN', 'test-token');
    vi.stubEnv('CLOUDFLARE_VITE_BUILD', undefined);
    await writeFile(join(root, 'index.html'), '<p>asset</p>');
    await writeFile(
      join(root, 'worker.js'),
      `export default {
      async fetch(request, env) { return new Response(await env.CONTENT.get('message') ?? 'local KV'); }
    };`,
    );
    const config = () =>
      ({
        root,
        configFile: false,
        logLevel: 'silent',
        plugins: cloudflare({
          root: process.cwd(),
          config: () => ({
            name: 'app',
            main: './worker.js',
            account_id: 'a'.repeat(32),
            compatibility_date: '2026-02-24',
            kv_namespaces: [{ binding: 'CONTENT', id: 'b'.repeat(32), remote: true }],
          }),
          inspectorPort: false,
          viteEnvironment: { name: 'ssr' },
        }),
      }) satisfies InlineConfig;
    async function readPreview() {
      const server = await preview({ ...config(), preview: { port: 0 } });
      try {
        return await (await fetch(new URL('/message', server.resolvedUrls!.local[0]))).text();
      } finally {
        await server.close();
      }
    }
    const build = config();
    build.plugins.push({
      name: 'test:prerender',
      enforce: 'post',
      buildApp: {
        order: 'post',
        async handler() {
          expect(await readPreview()).toBe('local KV');
        },
      },
    });
    const builder = await createBuilder(build);
    await builder.buildApp();
    await expect(readPreview()).rejects.toThrow(/remote/i);
  });

  it('builds native output and the existing dist layout, then previews the native artifact', async () => {
    const root = await project();
    // Upgrading a checkout must replace v0 instead of leaving two versions that
    // the RC CLI refuses to publish.
    const oldOutput = join(root, '.cloudflare/output/v0');
    await mkdir(oldOutput, { recursive: true });
    await writeFile(join(oldOutput, 'config.json'), '{}');
    await writeFile(
      join(root, 'worker.js'),
      `export default { async fetch(_request, env) {
        await env.QUEUE_INBOX?.send({ test: true });
        return Response.json({
          value: env.PREVIEW_VALUE ?? 'built-worker',
          sent: Boolean(env.QUEUE_INBOX),
          dotenv: env.QUEUE_DOTENV,
          reserved: 'QUEUE_RESERVED' in env,
          collision: 'QUEUE_TWO_NAMES' in env,
        });
      } };`,
    );
    await writeFile(join(root, 'index.html'), '<p>asset</p>');
    const plugins = () =>
      cloudflare({
        root: process.cwd(),
        config: () => ({
          name: 'app',
          main: './worker.js',
          account_id: 'account-id',
          compatibility_date: '2026-02-24',
          assets: { binding: 'ASSETS', directory: './public', run_worker_first: true },
        }),
        inspectorPort: false,
        viteEnvironment: { name: 'ssr' },
        localQueueProducers: () => ({
          queues: [
            { filePath: 'inbox.ts', name: 'inbox', bindingName: 'QUEUE_INBOX' },
            { filePath: 'dotenv.ts', name: 'dotenv', bindingName: 'QUEUE_DOTENV' },
            { filePath: 'reserved.ts', name: 'reserved', bindingName: 'QUEUE_RESERVED' },
            { filePath: 'two-names.ts', name: 'two-names', bindingName: 'QUEUE_TWO_NAMES' },
            { filePath: 'two_names.ts', name: 'two_names', bindingName: 'QUEUE_TWO_NAMES' },
          ],
          reserved: ['QUEUE_RESERVED'],
        }),
      });
    const builder = await createBuilder({
      root,
      configFile: false,
      plugins: plugins(),
      logLevel: 'silent',
    });
    await builder.buildApp();
    const output = await readBuildOutput(root);
    expect(await pathExists(oldOutput)).toBe(false);
    expect(output.rootConfig.settings?.accountId).toBe('account-id');
    expect(await pathExists(join(root, 'cloudflare.config.ts'))).toBe(false);
    expect(output.workers.default.config.manifest?.mainModule).toBe('index.js');
    expect(await pathExists(join(root, 'dist/ssr/index.js'))).toBe(true);
    expect(await pathExists(join(root, 'dist/client/index.html'))).toBe(true);
    expect(await pathExists(join(getWorkerAssetsDir(root), 'index.html'))).toBe(true);
    const files = [output.workers.default.configPath, join(root, 'dist/ssr/wrangler.json')];
    const buildConfigs = await Promise.all(files.map((file) => readFile(file, 'utf8')));
    expect(buildConfigs[1]).toContain('"main": "index.js"');
    expect(buildConfigs.every((text) => !text.includes('QUEUE_INBOX'))).toBe(true);
    await writeFile(join(root, '.env'), 'PREVIEW_VALUE=local-preview-only\nQUEUE_DOTENV=kept');
    // Framework prerendering opens preview while the build flag is set.
    // Clear the flag for the second check to simulate a separate CLI invocation.
    for (const building of [true, false]) {
      vi.stubEnv('CLOUDFLARE_VITE_BUILD', building ? 'true' : undefined);
      const server = await preview({
        root,
        configFile: false,
        plugins: plugins(),
        logLevel: 'silent',
        server: { port: 0 },
      });
      try {
        const response = await fetch(server.resolvedUrls!.local[0]);
        expect(await response.json()).toEqual({
          value: 'local-preview-only',
          sent: !building,
          dotenv: 'kept',
          reserved: false,
          collision: false,
        });
      } finally {
        await server.close();
      }
      expect(await Promise.all(files.map((file) => readFile(file, 'utf8')))).toEqual(buildConfigs);
    }
  });
});

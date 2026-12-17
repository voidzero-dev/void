import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile, realpath } from 'node:fs/promises';
import module, { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getWorkerBundleDir } from '@cloudflare/build-output-utils';
import type { Plugin, PluginOption } from 'vite';
import { createBuilder, createServer, normalizePath, resolveConfig } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';
import { pagesPlugin as reactPagesPlugin } from '../../../react/src/plugin-pages.ts';
import { writeFileIfChanged } from '../../src/codegen/write-if-changed.ts';
import { voidPlugin } from '../../src/index.ts';
import { findVoidDependentPackages } from '../../src/installed-packages.ts';
import { getHookHandler, loadVirtualModule } from '../helpers/vite-hooks.ts';

vi.mock('../../src/codegen/write-if-changed.ts', { spy: true });

const roots: Array<string> = [];

async function createProjectRoot(prefix = 'void-vite-env-'): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  roots.push(root);
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({
      type: 'module',
      dependencies: {},
    }),
  );
  await writeFile(
    join(root, 'void.json'),
    JSON.stringify({ worker: { compatibility_date: '2026-02-24' } }),
  );
  return root;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(
    roots.splice(0, roots.length).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

describe('voidPlugin Vite environments', () => {
  it('generates Flagship types during plugin setup and writes them once during dev startup', async () => {
    const root = await createProjectRoot();
    await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: { astro: '*' } }));
    await writeFile(
      join(root, 'void.json'),
      JSON.stringify({ cloudflare: { ratelimits: [{ name: 'CUSTOM_LIMITER' }] } }),
    );
    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'src/flags.ts'), "import 'void/flags';");
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    const write = vi.mocked(writeFileIfChanged);
    write.mockClear();

    const bindings = join(root, '.void/bindings.d.ts');
    const plugins = voidPlugin();
    expect.soft(await readFile(bindings, 'utf8')).toContain('"FLAGS"?: Flagship;');
    expect(JSON.parse(await readFile(join(root, '.void/tsconfig.json'), 'utf8')).files).toContain(
      'bindings.d.ts',
    );

    await resolveConfig({ root, configFile: false, plugins }, 'serve', 'development');

    const bindingWrites = write.mock.calls.filter(
      ([path], index) =>
        path === normalizePath(bindings) && write.mock.results[index]?.value === true,
    );
    expect(bindingWrites).toHaveLength(1);
  });

  it('does not create void.json during Vite config resolution', async () => {
    const root = await createProjectRoot();
    await rm(join(root, 'void.json'), { force: true });
    vi.spyOn(process, 'cwd').mockReturnValue(root);

    await resolveConfig(
      {
        root,
        plugins: [voidPlugin()],
      },
      'serve',
      'development',
    );

    expect(await pathExists(join(root, 'void.json'))).toBe(false);
  });

  it('does not claim Vite SSR environments configured by test runners', async () => {
    const root = await createProjectRoot();
    vi.spyOn(process, 'cwd').mockReturnValue(root);

    await expect(
      resolveConfig(
        {
          root,
          plugins: [voidPlugin()],
          environments: {
            ssr: {
              resolve: {
                external: ['node:fs'],
              },
            },
          },
        },
        'serve',
        'test',
      ),
    ).resolves.toMatchObject({
      environments: {
        void_worker: {
          build: {
            outDir: getWorkerBundleDir(await realpath(root)),
          },
        },
      },
    });
  });

  it('clears resolve.external from the worker environment configured by test runners', async () => {
    const root = await createProjectRoot();
    vi.spyOn(process, 'cwd').mockReturnValue(root);

    const config = await resolveConfig(
      {
        root,
        plugins: [voidPlugin()],
        environments: {
          void_worker: {
            resolve: {
              external: ['node:fs'],
              conditions: ['workerd'],
            },
            build: {
              emptyOutDir: false,
            },
          },
        },
      },
      'serve',
      'test',
    );

    expect(config.environments.void_worker.resolve.external).toEqual([]);
    expect(config.environments.void_worker.resolve.conditions).toContain('workerd');
    expect(config.environments.void_worker.build).toMatchObject({
      emptyOutDir: false,
      outDir: getWorkerBundleDir(await realpath(root)),
    });
  });

  it('clears resolve.external from class A framework worker environments', async () => {
    const root = await createProjectRoot();
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({
        type: 'module',
        dependencies: {
          '@tanstack/react-start': '^1.0.0',
        },
      }),
    );

    const config = await resolveConfig(
      {
        root,
        plugins: [voidPlugin()],
        environments: {
          ssr: {
            resolve: {
              external: ['node:fs'],
              conditions: ['workerd'],
            },
          },
        },
      },
      'serve',
      'test',
    );

    expect(config.environments.ssr.resolve.external).toEqual([]);
    expect(config.environments.ssr.resolve.conditions).toContain('workerd');
  });

  it('scans native route and Durable Object dependencies before starting the Worker', async () => {
    vi.stubEnv('VOID_INSPECTOR_PORT', 'false');
    const root = await createProjectRoot('void-vite env (test)-');
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    await rm(join(root, 'void.json'));
    await writeFile(join(root, 'void.config.ts'), "export default { sourceDir: 'src' };");
    await mkdir(join(root, 'src/routes'), { recursive: true });
    await mkdir(join(root, 'durable-objects'));
    await Promise.all(
      ['route-dependency', 'durable-dependency', 'production-dependency'].map(
        async (dependency) => {
          const pkg = join(root, 'node_modules', dependency);
          await mkdir(pkg, { recursive: true });
          await writeFile(
            join(pkg, 'package.json'),
            JSON.stringify({ name: dependency, main: 'index.js' }),
          );
          await writeFile(join(pkg, 'index.js'), 'module.exports = 42;');
        },
      ),
    );
    await writeFile(
      join(root, 'src/routes/[id].ts'),
      "import value from 'route-dependency'; export const GET = () => Response.json(value);",
    );
    await writeFile(
      join(root, 'src/routes/only.prod.ts'),
      "import value from 'production-dependency'; export const GET = () => Response.json(value);",
    );
    const durableRuntime = join(import.meta.dirname, '../../src/runtime/durable/index.ts');
    await writeFile(
      join(root, 'durable-objects/counter.ts'),
      `import { defineDurableState } from ${JSON.stringify(normalizePath(durableRuntime))};
import count from 'durable-dependency';
export default defineDurableState({ initialState: { count }, methods: { get(c) { return c.state.count; } } });`,
    );

    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [voidPlugin()],
      server: { middlewareMode: true, ws: false, watch: null, preTransformRequests: false },
    });
    try {
      const optimizer = server.environments.void_worker.depsOptimizer;
      expect(optimizer).toBeDefined();
      await optimizer?.scanProcessing;
      const scanned = {
        ...optimizer?.metadata.optimized,
        ...optimizer?.metadata.discovered,
      };
      expect(Object.keys(scanned)).toEqual(
        expect.arrayContaining(['route-dependency', 'durable-dependency']),
      );
      expect(scanned).not.toHaveProperty('production-dependency');
    } finally {
      await server.close();
    }
  });

  it('adds native routes, auth and dev page loaders to the React Worker optimizer', async () => {
    const root = await createProjectRoot();
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    await mkdir(join(root, 'routes'));
    await mkdir(join(root, 'pages'));
    await writeFile(join(root, 'routes/api.ts'), 'export const GET = () => new Response();');
    await writeFile(
      join(root, 'auth.ts'),
      "import { defineAuth } from 'void/auth'; export default defineAuth({});",
    );
    await writeFile(
      join(root, 'pages/index.tsx'),
      'export default function Page() { return null; }',
    );
    await writeFile(join(root, 'pages/index.server.ts'), 'export const loader = () => ({});');
    await writeFile(
      join(root, 'pages/only.prod.tsx'),
      'export default function Page() { return null; }',
    );
    await writeFile(join(root, 'pages/only.prod.server.ts'), 'export const loader = () => ({});');
    await writeFile(
      join(root, 'pages/_error.tsx'),
      'export default function Error() { return null; }',
    );
    await writeFile(join(root, 'pages/_error.server.ts'), 'export const head = () => ({});');
    await writeFile(
      join(root, 'pages/_not-found.prod.tsx'),
      'export default function NotFound() { return null; }',
    );
    await writeFile(
      join(root, 'pages/_not-found.prod.server.ts'),
      'export const head = () => ({});',
    );
    const config = await resolveConfig(
      { root, configFile: false, plugins: [reactPagesPlugin(join(root, 'pages')), voidPlugin()] },
      'serve',
      'development',
    );

    expect(config.environments.void_worker.optimizeDeps.entries).toEqual(
      expect.arrayContaining([
        'pages/**/*.{js,jsx,ts,tsx}',
        normalizePath(join(root, '.void/entry.ts')),
        normalizePath(join(root, 'routes/api.ts')),
        normalizePath(join(root, 'auth.ts')),
        normalizePath(join(root, 'pages/index.server.ts')),
        normalizePath(join(root, 'pages/_error.server.ts')),
      ]),
    );
    for (const file of ['pages/only.prod.server.ts', 'pages/_not-found.prod.server.ts']) {
      expect(config.environments.void_worker.optimizeDeps.entries).not.toContain(
        normalizePath(join(root, file)),
      );
    }
  });

  it('preserves an explicitly configured scalar Worker optimizer entry', async () => {
    const root = await createProjectRoot();
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    await mkdir(join(root, 'routes'));
    await writeFile(join(root, 'routes/api.ts'), 'export const GET = () => new Response();');
    const config = await resolveConfig(
      {
        root,
        configFile: false,
        plugins: [voidPlugin()],
        environments: { void_worker: { optimizeDeps: { entries: 'custom.ts' } } },
      },
      'serve',
      'development',
    );

    expect(config.environments.void_worker.optimizeDeps.entries).toContain('custom.ts');
    expect(config.environments.void_worker.optimizeDeps.entries).not.toContain(
      normalizePath(join(root, 'routes/api.ts')),
    );
  });

  it('prebundles void CommonJS dependencies only in the worker environment', async () => {
    const root = await createProjectRoot();
    await writeFile(
      join(root, 'void.json'),
      JSON.stringify({ database: 'pg', worker: { compatibility_date: '2026-02-24' } }),
    );
    vi.spyOn(process, 'cwd').mockReturnValue(root);

    const config = await resolveConfig({ root, plugins: [voidPlugin()] }, 'serve', 'development');

    expect(config.environments.void_worker.optimizeDeps.include).toEqual(
      expect.arrayContaining(['void > email-validator', 'void > pg']),
    );
    expect(config.environments.void_worker.optimizeDeps.exclude).toEqual(
      expect.arrayContaining(['void', 'better-auth']),
    );
    expect(config.environments.ssr.optimizeDeps.include).toEqual([]);
    expect(config.environments.ssr.optimizeDeps.exclude ?? []).not.toContain('better-auth');
  });

  it('prebundles the runtime modules an app loads in the worker environment', async () => {
    const plain = await createProjectRoot();
    vi.spyOn(process, 'cwd').mockReturnValue(plain);
    const plainConfig = await resolveConfig(
      { root: plain, configFile: false, plugins: [voidPlugin()] },
      'serve',
      'development',
    );
    const plainIncludes = plainConfig.environments.void_worker.optimizeDeps.include;
    expect(plainIncludes).toContain('void > hono/utils/url');
    expect(plainIncludes).not.toContain('void > hono/http-exception');
    expect(plainIncludes).not.toContain('void > drizzle-orm/sqlite-core');

    const withAuth = await createProjectRoot();
    vi.spyOn(process, 'cwd').mockReturnValue(withAuth);
    await writeFile(
      join(withAuth, 'auth.ts'),
      "import { defineAuth } from 'void/auth'; export default defineAuth({});",
    );
    const authConfig = await resolveConfig(
      { root: withAuth, configFile: false, plugins: [voidPlugin()] },
      'serve',
      'development',
    );
    expect(authConfig.environments.void_worker.optimizeDeps.include).toEqual(
      expect.arrayContaining(['void > hono/http-exception', 'void > drizzle-orm/sqlite-core']),
    );
  });

  it.each(['before', 'after'])(
    'prebundles them in an adapter-owned workerd environment with Void listed %s it',
    async (order) => {
      const root = await createProjectRoot();
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ type: 'module', dependencies: { astro: '^7.0.0' } }),
      );
      await writeFile(
        join(root, 'void.json'),
        JSON.stringify({ database: 'mysql', worker: { compatibility_date: '2026-02-24' } }),
      );
      await writeFile(join(root, 'worker.ts'), 'export default {};\n');
      await writeFile(
        join(root, '.void-wrangler.jsonc'),
        JSON.stringify({
          name: 'adapter-app',
          main: './worker.ts',
          compatibility_date: '2026-02-24',
        }),
      );
      vi.spyOn(process, 'cwd').mockReturnValue(root);
      // @astrojs/cloudflare runs Astro's ssr environment in workerd this way.
      // Astro retains its own stable plugin dependency; exercise that adapter,
      // independently of the v2 plugin bundled by Void.
      const astroRequire = createRequire(
        new URL('../../../../playground/astro/package.json', import.meta.url),
      );
      const pluginManifest = module.findPackageJSON(
        '@cloudflare/vite-plugin',
        pathToFileURL(astroRequire.resolve('@astrojs/cloudflare')),
      )!;
      const { exports: pluginExports } = JSON.parse(await readFile(pluginManifest, 'utf8'));
      const { cloudflare: astroCloudflare } = (await import(
        new URL(pluginExports['.'].import, pathToFileURL(pluginManifest)).href
      )) as {
        cloudflare(config: { configPath: string; viteEnvironment: { name: string } }): PluginOption;
      };
      const adapter = astroCloudflare({
        configPath: join(root, '.void-wrangler.jsonc'),
        viteEnvironment: { name: 'ssr' },
      });

      const config = await resolveConfig(
        { root, plugins: order === 'before' ? [voidPlugin(), adapter] : [adapter, voidPlugin()] },
        'serve',
        'development',
      );

      expect(config.environments.ssr.optimizeDeps.include).toEqual(
        expect.arrayContaining(['void > email-validator', 'void > mysql2']),
      );
    },
  );

  it.each([
    ['sveltekit', '@sveltejs/kit', 'serve', true],
    ['sveltekit', '@sveltejs/kit', 'build', false],
    ['nuxt', 'nuxt', 'serve', false],
    ['analog', '@analogjs/platform', 'serve', false],
    ['astro', 'astro', 'serve', false],
  ] as const)(
    'keeps void in the Node SSR graph for %s (%s, %s): %s',
    async (_name, dependency, command, inlined) => {
      const root = await createProjectRoot();
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ type: 'module', dependencies: { [dependency]: '*' } }),
      );
      vi.spyOn(process, 'cwd').mockReturnValue(root);

      const config = await resolveConfig({ root, plugins: [voidPlugin()] }, command, 'development');

      expect(config.ssr.noExternal).toEqual(
        inlined ? expect.arrayContaining(['void']) : expect.not.arrayContaining(['void']),
      );
    },
  );

  it.each([
    ['a Pages app', {}],
    ['a class A framework', { '@tanstack/react-start': '*' }],
    ['a class B framework', { '@sveltejs/kit': '*' }],
  ])('passes database.casing to the void/db client of %s', async (_, dependencies) => {
    const root = await createProjectRoot();
    await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module', dependencies }));
    await writeFile(
      join(root, 'void.json'),
      JSON.stringify({
        database: { dialect: 'pg', casing: 'snake_case' },
        worker: { compatibility_date: '2026-02-24' },
      }),
    );
    await mkdir(join(root, 'db'));
    await writeFile(join(root, 'db/schema.ts'), 'export {};\n');
    vi.spyOn(process, 'cwd').mockReturnValue(root);

    const config = await resolveConfig({ root, plugins: [voidPlugin()] }, 'serve', 'development');
    const plugin = config.plugins.find((candidate) => candidate.name === 'void:drizzle');

    expect(loadVirtualModule(plugin?.load, '\0virtual:void-db')).toContain(
      'drizzle(connectionString, { schema, casing: "snake_case" })',
    );
  });

  it('serves the void/db virtual module to SvelteKit server code from an installed void', async () => {
    // Windows runners report a short-name temp path, which Vite refuses to serve.
    const root = await realpath(await createProjectRoot());
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ type: 'module', devDependencies: { '@sveltejs/kit': '*', void: '*' } }),
    );
    await writeFile(
      join(root, 'void.json'),
      JSON.stringify({ database: 'pg', worker: { compatibility_date: '2026-02-24' } }),
    );
    await mkdir(join(root, 'db'));
    await writeFile(
      join(root, 'db/schema.ts'),
      "import { pgTable, serial } from 'void/schema-pg';\nexport const users = pgTable('users', { id: serial('id') });\n",
    );
    // A packed install: Vite externalizes bare SSR imports that resolve into node_modules.
    const installed = join(root, 'node_modules/void');
    await mkdir(installed, { recursive: true });
    await writeFile(
      join(installed, 'package.json'),
      JSON.stringify({
        name: 'void',
        type: 'module',
        exports: { './db': './db.mjs', './_env': './env.mjs', './schema-pg': './schema-pg.mjs' },
      }),
    );
    await Promise.all(
      ['db.mjs', 'env.mjs', 'schema-pg.mjs'].map(async (file) => {
        await writeFile(join(installed, file), 'export {};\n');
      }),
    );
    await mkdir(join(root, 'src'));
    await writeFile(
      join(root, 'src/server.ts'),
      "import { db } from 'void/db';\nimport { withRuntimeEnv } from 'void/_env';\nexport { db, withRuntimeEnv };\n",
    );
    vi.spyOn(process, 'cwd').mockReturnValue(root);

    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [voidPlugin()],
      optimizeDeps: { noDiscovery: true },
      server: { middlewareMode: true, ws: false, preTransformRequests: false },
    });
    try {
      const result = await server.environments.ssr.transformRequest('/src/server.ts');

      expect(result?.code).toContain('virtual:void-db');
      expect(result?.code).not.toMatch(/__vite_ssr_import__\("void\/(?:db|_env)"/);
    } finally {
      await server.close();
    }
  });

  it('rejects Cloudflare-only imports from an installed void on the Node target dev server', async () => {
    const root = await realpath(await createProjectRoot());
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ type: 'module', devDependencies: { void: '*' } }),
    );
    await writeFile(join(root, 'void.json'), JSON.stringify({ target: 'node' }));
    const installed = join(root, 'node_modules/void');
    await mkdir(installed, { recursive: true });
    await writeFile(
      join(installed, 'package.json'),
      JSON.stringify({ name: 'void', type: 'module', exports: { './kv': './kv.mjs' } }),
    );
    await writeFile(join(installed, 'kv.mjs'), 'export const kv = {};\n');
    await mkdir(join(root, 'routes/api'), { recursive: true });
    await writeFile(
      join(root, 'routes/api/cache.ts'),
      "import { kv } from 'void/kv';\nexport const GET = () => Response.json({ kv: typeof kv });\n",
    );
    vi.spyOn(process, 'cwd').mockReturnValue(root);

    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [voidPlugin()],
      optimizeDeps: { noDiscovery: true },
      server: { middlewareMode: true, ws: false, preTransformRequests: false },
    });
    try {
      await expect(
        server.environments.ssr.transformRequest('/routes/api/cache.ts'),
      ).rejects.toThrow("target: 'void/kv' is not available with target 'node'.");
    } finally {
      await server.close();
    }
  });

  /** An installed package with the given manifest and `index.js`. */
  async function installPackage(
    root: string,
    name: string,
    manifest: Record<string, unknown>,
    index: string,
  ): Promise<void> {
    const dir = join(root, 'node_modules', name);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ name, main: 'index.js', ...manifest }),
    );
    await writeFile(join(dir, 'index.js'), index);
  }

  it('serves the app void/db to installed ES module packages that depend on void in SvelteKit dev', async () => {
    const root = await realpath(await createProjectRoot());
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({
        type: 'module',
        dependencies: {
          'db-lib': '*',
          'cjs-db-lib': '*',
          'wrapped-db-lib': '*',
          'esm-wrapped-db-lib': '*',
        },
        devDependencies: { '@sveltejs/kit': '*', void: '*' },
      }),
    );
    await writeFile(
      join(root, 'void.json'),
      JSON.stringify({ database: 'pg', worker: { compatibility_date: '2026-02-24' } }),
    );
    await mkdir(join(root, 'db'));
    await writeFile(
      join(root, 'db/schema.ts'),
      "import { pgTable, serial } from 'void/schema-pg';\nexport const users = pgTable('users', { id: serial('id') });\n",
    );
    await installPackage(
      root,
      'void',
      { type: 'module', exports: { './db': './db.mjs', './schema-pg': './schema-pg.mjs' } },
      '',
    );
    await Promise.all(
      ['db.mjs', 'schema-pg.mjs'].map(async (file) => {
        await writeFile(join(root, 'node_modules/void', file), 'export {};\n');
      }),
    );
    await installPackage(
      root,
      'db-lib',
      { type: 'module', peerDependencies: { void: '*' } },
      "export { db } from 'void/db';\n",
    );
    // Vite's module runner cannot evaluate CommonJS, so these stay with Node: one CommonJS
    // package, and one with an ES module wrapper that imports its CommonJS build.
    await installPackage(
      root,
      'cjs-db-lib',
      { peerDependencies: { void: '*' } },
      "exports.db = require('void/db').db;\n",
    );
    await installPackage(
      root,
      'wrapped-db-lib',
      {
        exports: { import: './wrapper.mjs', require: './index.js' },
        peerDependencies: { void: '*' },
      },
      "exports.db = require('void/db').db;\n",
    );
    await writeFile(
      join(root, 'node_modules/wrapped-db-lib/wrapper.mjs'),
      "import lib from './index.js';\nexport const db = lib.db;\n",
    );
    // The same wrapper in an ES module package, as in Node's dual-package guide.
    await installPackage(
      root,
      'esm-wrapped-db-lib',
      {
        type: 'module',
        exports: { import: './wrapper.mjs', require: './index.cjs' },
        peerDependencies: { void: '*' },
      },
      '',
    );
    await writeFile(
      join(root, 'node_modules/esm-wrapped-db-lib/index.cjs'),
      "exports.db = require('void/db').db;\n",
    );
    await writeFile(
      join(root, 'node_modules/esm-wrapped-db-lib/wrapper.mjs'),
      "import lib from './index.cjs';\nexport const db = lib.db;\n",
    );
    await mkdir(join(root, 'src'));
    await writeFile(
      join(root, 'src/server.ts'),
      "import { db } from 'db-lib';\nimport { db as cjsDb } from 'cjs-db-lib';\nimport { db as wrappedDb } from 'wrapped-db-lib';\nimport { db as esmWrappedDb } from 'esm-wrapped-db-lib';\nexport { db, cjsDb, wrappedDb, esmWrappedDb };\n",
    );
    vi.spyOn(process, 'cwd').mockReturnValue(root);

    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [voidPlugin()],
      optimizeDeps: { noDiscovery: true },
      server: { middlewareMode: true, ws: false, preTransformRequests: false },
    });
    try {
      const app = await server.environments.ssr.transformRequest('/src/server.ts');
      const lib = await server.environments.ssr.transformRequest('/node_modules/db-lib/index.js');

      expect(app?.code).not.toContain('__vite_ssr_import__("db-lib"');
      expect(app?.code).toContain('__vite_ssr_import__("cjs-db-lib"');
      expect(app?.code).toContain('__vite_ssr_import__("wrapped-db-lib"');
      expect(app?.code).toContain('__vite_ssr_import__("esm-wrapped-db-lib"');
      expect(lib?.code).toContain('virtual:void-db');
    } finally {
      await server.close();
    }
  });

  it('leaves installed packages that depend on void to Node in SvelteKit D1 dev', async () => {
    const root = await realpath(await createProjectRoot());
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({
        type: 'module',
        dependencies: { 'db-lib': '*' },
        devDependencies: { '@sveltejs/kit': '*', void: '*' },
      }),
    );
    await installPackage(root, 'void', { type: 'module', exports: { './db': './db.mjs' } }, '');
    await writeFile(join(root, 'node_modules/void/db.mjs'), 'export {};\n');
    await installPackage(
      root,
      'db-lib',
      { type: 'module', peerDependencies: { void: '*' } },
      "export { db } from 'void/db';\n",
    );
    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'src/server.ts'), "export { db } from 'db-lib';\n");
    vi.spyOn(process, 'cwd').mockReturnValue(root);

    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [voidPlugin()],
      optimizeDeps: { noDiscovery: true },
      server: { middlewareMode: true, ws: false, preTransformRequests: false },
    });
    try {
      const app = await server.environments.ssr.transformRequest('/src/server.ts');

      expect(app?.code).toContain('__vite_ssr_import__("db-lib"');
    } finally {
      await server.close();
    }
  });

  it('serves the app void/db to installed packages that depend on void in SvelteKit D1 dev with casing', async () => {
    const root = await realpath(await createProjectRoot());
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({
        type: 'module',
        dependencies: { 'db-lib': '*' },
        devDependencies: { '@sveltejs/kit': '*', void: '*' },
      }),
    );
    await writeFile(
      join(root, 'void.json'),
      JSON.stringify({ database: { casing: 'snake_case' } }),
    );
    await installPackage(root, 'void', { type: 'module', exports: { './db': './db.mjs' } }, '');
    await writeFile(join(root, 'node_modules/void/db.mjs'), 'export {};\n');
    await installPackage(
      root,
      'db-lib',
      { type: 'module', peerDependencies: { void: '*' } },
      "export { db } from 'void/db';\n",
    );
    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'src/server.ts'), "export { db } from 'db-lib';\n");
    vi.spyOn(process, 'cwd').mockReturnValue(root);

    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [voidPlugin()],
      optimizeDeps: { noDiscovery: true },
      server: { middlewareMode: true, ws: false, preTransformRequests: false },
    });
    try {
      const app = await server.environments.ssr.transformRequest('/src/server.ts');
      const lib = await server.environments.ssr.transformRequest('/node_modules/db-lib/index.js');

      expect(app?.code).not.toContain('__vite_ssr_import__("db-lib"');
      expect(lib?.code).toContain('virtual:void-db');
    } finally {
      await server.close();
    }
  });

  it.each<[string, { casing?: string }]>([
    ['bundles', { casing: 'snake_case' }],
    ['leaves out', {}],
  ])(
    '%s installed packages that depend on void in a SvelteKit D1 build with database %j',
    async (_, database) => {
      const root = await createProjectRoot();
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({
          type: 'module',
          dependencies: { 'db-lib': '*' },
          devDependencies: { '@sveltejs/kit': '*' },
        }),
      );
      await writeFile(join(root, 'void.json'), JSON.stringify({ database }));
      await installPackage(root, 'db-lib', { type: 'module', peerDependencies: { void: '*' } }, '');
      vi.spyOn(process, 'cwd').mockReturnValue(root);

      // Kit's plugin adds the ssr environment that builds the server.
      const config = await resolveConfig(
        {
          root,
          configFile: false,
          logLevel: 'silent',
          plugins: [voidPlugin()],
          environments: { ssr: {} },
        },
        'build',
        'production',
      );

      expect(config.environments.ssr.resolve.noExternal).toEqual(
        database.casing
          ? expect.arrayContaining(['db-lib'])
          : expect.not.arrayContaining(['db-lib']),
      );
    },
  );

  // The rule vite-plugin-svelte applies to Svelte libraries.
  it("finds installed ES module packages that depend on void among the app's dependencies and theirs", async () => {
    const root = await createProjectRoot();
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({
        type: 'module',
        dependencies: {
          'db-lib': '*',
          'plain-lib': '*',
          'module-db-lib': '*',
          'mjs-db-lib': '*',
        },
        devDependencies: { 'dev-db-lib': '*' },
      }),
    );
    const usesVoid = { peerDependencies: { void: '*' } };
    await installPackage(
      root,
      'db-lib',
      { type: 'module', dependencies: { 'inner-db-lib': '*' }, ...usesVoid },
      '',
    );
    await installPackage(root, 'inner-db-lib', { type: 'module', ...usesVoid }, '');
    await installPackage(root, 'dev-db-lib', { type: 'module', ...usesVoid }, '');
    // Packages that a package without void depends on stay with it.
    await installPackage(
      root,
      'plain-lib',
      { type: 'module', dependencies: { 'hidden-db-lib': '*' } },
      '',
    );
    await installPackage(root, 'hidden-db-lib', { type: 'module', ...usesVoid }, '');
    // ES module entries outside a `type: "module"` package.
    await installPackage(root, 'module-db-lib', { module: './index.mjs', ...usesVoid }, '');
    await installPackage(root, 'mjs-db-lib', { exports: './index.mjs', ...usesVoid }, '');
    await Promise.all(
      ['module-db-lib', 'mjs-db-lib'].map(async (name) => {
        await writeFile(join(root, 'node_modules', name, 'index.mjs'), '');
      }),
    );

    expect(findVoidDependentPackages(root)).toEqual([
      'db-lib',
      'dev-db-lib',
      'inner-db-lib',
      'mjs-db-lib',
      'module-db-lib',
    ]);
  });

  it('finds packages that depend on void through the Yarn PnP runtime', async () => {
    const root = await createProjectRoot();
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ type: 'module', dependencies: { 'db-lib': '*' } }),
    );
    // No node_modules: Yarn serves each package from its cache, and `exports` may hide its
    // package.json, so the runtime's unqualified resolution finds the package.
    const store = join(root, '.yarn/cache');
    const usesVoid = { type: 'module', exports: './index.js', peerDependencies: { void: '*' } };
    await Promise.all(
      (
        [
          ['db-lib', { ...usesVoid, dependencies: { 'inner-db-lib': '*' } }],
          ['inner-db-lib', usesVoid],
        ] as const
      ).map(async ([name, manifest]) => {
        await mkdir(join(store, name), { recursive: true });
        await writeFile(join(store, name, 'package.json'), JSON.stringify({ name, ...manifest }));
        await writeFile(join(store, name, 'index.js'), "export { db } from 'void/db';\n");
      }),
    );
    // Yarn's API reads a Windows path with either separator, and the crawler passes
    // forward slashes.
    const inRoot = (path: string) => normalizePath(path).startsWith(normalizePath(root));
    const pnp = {
      resolveToUnqualified(request: string, issuer: string) {
        expect(inRoot(issuer)).toBe(true);
        const [name] = request.split('/package.json');
        if (!existsSync(join(store, name))) {
          throw new Error(`${name} is not a dependency of ${issuer}`);
        }
        return join(store, request);
      },
    };
    const runtime = module as { findPnpApi?: (path: string) => typeof pnp | null };
    runtime.findPnpApi = (path) => (inRoot(path) ? pnp : null);
    try {
      expect(findVoidDependentPackages(root)).toEqual(['db-lib', 'inner-db-lib']);
    } finally {
      delete runtime.findPnpApi;
    }
  });

  // Vite's module runner evaluates an inlined package as ES modules, so a package whose import
  // entry reaches CommonJS through relative imports stays with Node.
  const wrapper = {
    'wrapper.mjs': "import lib from './index.cjs';\nexport const db = lib.db;\n",
    'index.cjs': 'exports.db = 1;\n',
  };
  it.each([
    {
      shape: 'separate ES module and CommonJS entries',
      manifest: { exports: { '.': { import: './index.mjs', require: './index.cjs' } } },
      files: { 'index.mjs': 'export const db = 1;\n', 'index.cjs': 'exports.db = 1;\n' },
      found: true,
    },
    {
      shape: 'a nested type: module folder',
      manifest: { exports: { import: './esm/index.js', require: './index.js' } },
      files: { 'esm/package.json': '{"type":"module"}', 'esm/index.js': 'export const db = 1;\n' },
      found: true,
    },
    {
      shape: "Node's dual-package wrapper",
      manifest: { exports: { import: './wrapper.mjs', require: './index.cjs' } },
      files: wrapper,
      found: false,
    },
    {
      shape: 'that wrapper under type: module',
      manifest: { type: 'module', exports: { import: './wrapper.mjs', require: './index.cjs' } },
      files: wrapper,
      found: false,
    },
    {
      shape: 'an ES module entry that imports .cjs',
      manifest: { type: 'module' },
      files: {
        'index.js': "import vendor from './vendor.cjs';\nexport const db = vendor.db;\n",
        'vendor.cjs': 'module.exports = { db: 1 };\n',
      },
      found: false,
    },
    ...[
      "export * from './vendor.cjs';\n",
      "export {} from './vendor.cjs';\n",
      "import './vendor.cjs';\n",
      "export const db = await import('./vendor.cjs');\n",
    ].map((entry) => ({
      shape: `an ES module entry with \`${entry.trim()}\``,
      manifest: { type: 'module' },
      files: { 'index.js': entry, 'vendor.cjs': 'module.exports = { db: 1 };\n' },
      found: false,
    })),
    {
      shape: 'CommonJS imports only in comments and strings',
      manifest: { type: 'module' },
      files: {
        'index.js': [
          "// Before 2.0 this file did `import './legacy.cjs'`.",
          "/* export * from './legacy.cjs'; */",
          'export const note = "import legacy from \'./legacy.cjs\'";',
          "export const hint = `await import('./legacy.cjs')`;",
          'export const db = 1;',
          '',
        ].join('\n'),
        'legacy.cjs': 'module.exports = { db: 1 };\n',
      },
      found: true,
    },
    // Vite's module runner parses the entry with the same parser, and cannot load it either.
    {
      shape: 'an entry that does not parse',
      manifest: { type: 'module' },
      files: { 'index.js': 'export const db = ;\n' },
      found: false,
    },
    {
      shape: 'a CommonJS file that a relative ES module imports',
      manifest: { type: 'module' },
      files: {
        'index.js': "export { db } from './internal.js';\n",
        'internal.js': "import legacy from './legacy.cjs';\nexport const db = legacy.db;\n",
        'legacy.cjs': 'module.exports = { db: 1 };\n',
      },
      found: false,
    },
    {
      shape: 'a CommonJS folder that a dynamically imported ES module imports',
      manifest: { type: 'module' },
      files: {
        'index.js': "export const load = () => import('./lib/internal.js');\n",
        'lib/internal.js': "export { db } from '../cjs/db.js';\n",
        'cjs/package.json': '{"type":"commonjs"}',
        'cjs/db.js': 'exports.db = 1;\n',
      },
      found: false,
    },
    {
      shape: 'a relative ES module that does not parse',
      manifest: { type: 'module' },
      files: {
        'index.js': "export * from './internal.js';\n",
        'internal.js': 'export const db = ;\n',
      },
      found: false,
    },
    {
      shape: 'ES modules that import each other and CommonJS of another package',
      manifest: { type: 'module' },
      files: {
        'index.js': "export * from './a.js';\n",
        'a.js': "export * from './b.mjs';\nexport const a = 1;\n",
        'b.mjs':
          "import { a } from './a.js';\nimport 'other-lib/legacy.cjs';\nexport const db = () => a;\n",
      },
      found: true,
    },
    {
      shape: 'more relative modules than the check reads',
      manifest: { type: 'module' },
      files: {
        'index.js': Array.from({ length: 2000 }, (_, i) => `import './${i}.js';\n`).join(''),
        ...Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`${i}.js`, ''])),
      },
      found: false,
    },
    // Vite also matches `development`, or `production` when NODE_ENV is production, as in a build.
    {
      shape: 'ES modules only under development',
      manifest: { exports: { development: './dev.mjs', default: './index.cjs' } },
      files: { 'dev.mjs': 'export const db = 1;\n', 'index.cjs': 'exports.db = 1;\n' },
      found: true,
    },
    {
      shape: 'ES modules only under development, in production',
      nodeEnv: 'production',
      manifest: { exports: { development: './dev.mjs', default: './index.cjs' } },
      files: { 'dev.mjs': 'export const db = 1;\n', 'index.cjs': 'exports.db = 1;\n' },
      found: false,
    },
    {
      shape: 'CommonJS under development',
      manifest: { exports: { development: './dev.cjs', default: './index.mjs' } },
      files: { 'dev.cjs': 'exports.db = 1;\n', 'index.mjs': 'export const db = 1;\n' },
      found: false,
    },
  ])(
    'finds an installed package with $shape: $found',
    async ({ manifest, files, found, nodeEnv }) => {
      if (nodeEnv) {
        vi.stubEnv('NODE_ENV', nodeEnv);
      }
      const root = await createProjectRoot();
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ type: 'module', dependencies: { 'db-lib': '*' } }),
      );
      await installPackage(
        root,
        'db-lib',
        { ...manifest, peerDependencies: { void: '*' } },
        'exports.db = 1;\n',
      );
      await Promise.all(
        Object.entries(files).map(async ([path, content]) => {
          await mkdir(join(root, 'node_modules/db-lib', path, '..'), { recursive: true });
          await writeFile(join(root, 'node_modules/db-lib', path), content);
        }),
      );

      expect(findVoidDependentPackages(root)).toEqual(found ? ['db-lib'] : []);
    },
  );

  // Nitro bundles a Nuxt or Analog server build's output, and serves it the app's void/db.
  it.each([
    ['nuxt', 'nuxt', true],
    ['analog', '@analogjs/platform', true],
    ['sveltekit', '@sveltejs/kit', false],
  ] as const)(
    'leaves a PostgreSQL void/db to Nitro in a %s build (dependency %s): %s',
    async (_name, dependency, external) => {
      const root = await createProjectRoot();
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ type: 'module', dependencies: { [dependency]: '*' } }),
      );
      await writeFile(
        join(root, 'void.json'),
        JSON.stringify({ database: 'pg', worker: { compatibility_date: '2026-02-24' } }),
      );
      await mkdir(join(root, 'db'));
      await writeFile(join(root, 'db/schema.ts'), 'export {};\n');
      vi.spyOn(process, 'cwd').mockReturnValue(root);

      const config = await resolveConfig(
        { root, configFile: false, logLevel: 'silent', plugins: [voidPlugin()] },
        'build',
        'production',
      );
      const plugin = config.plugins.find((candidate) => candidate.name === 'void:drizzle')!;
      const resolveId = getHookHandler(plugin.resolveId) as (
        this: { environment: { name: string; mode: string } },
        source: string,
        importer: string,
        options: { isEntry: boolean },
      ) => unknown;

      expect(
        await resolveId.call(
          { environment: { name: 'ssr', mode: 'build' } },
          'void/db',
          join(root, 'src/server/users.ts'),
          { isEntry: false },
        ),
      ).toEqual(external ? { id: 'void/db', external: true } : '\0virtual:void-db');
    },
  );

  it('rejects Cloudflare-only imports from installed packages on the Node target dev server', async () => {
    const root = await realpath(await createProjectRoot());
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({
        type: 'module',
        dependencies: { 'kv-lib': '*' },
        devDependencies: { void: '*' },
      }),
    );
    await writeFile(join(root, 'void.json'), JSON.stringify({ target: 'node' }));
    await installPackage(root, 'void', { type: 'module', exports: { './kv': './kv.mjs' } }, '');
    await writeFile(join(root, 'node_modules/void/kv.mjs'), 'export const kv = {};\n');
    await installPackage(
      root,
      'kv-lib',
      { type: 'module', peerDependencies: { void: '*' } },
      "export { kv } from 'void/kv';\n",
    );
    await mkdir(join(root, 'routes/api'), { recursive: true });
    await writeFile(
      join(root, 'routes/api/cache.ts'),
      "import { kv } from 'kv-lib';\nexport const GET = () => Response.json({ kv: typeof kv });\n",
    );
    vi.spyOn(process, 'cwd').mockReturnValue(root);

    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [voidPlugin()],
      optimizeDeps: { noDiscovery: true },
      server: { middlewareMode: true, ws: false, preTransformRequests: false },
    });
    try {
      await expect(server.ssrLoadModule('/routes/api/cache.ts')).rejects.toThrow(
        "target: 'void/kv' is not available with target 'node'. CF bindings require target: \"cloudflare\". Imported by node_modules/kv-lib/index.js.",
      );
    } finally {
      await server.close();
    }
  });

  it('loads a table file outside db/ that imports sql from void/db after a route loads void/db', async () => {
    // #472: db/schema.ts re-exports a table file outside db/, which imports void/db while
    // void/db is still loading db/schema.ts.
    const root = await realpath(await createProjectRoot());
    await mkdir(join(root, 'db'));
    await writeFile(
      join(root, 'db/schema.ts'),
      'export * from "../src/resources/projects/projects.schema";\n',
    );
    await mkdir(join(root, 'src/resources/projects'), { recursive: true });
    // A top-level sql`` call, as in a column default, is enough to need the helper.
    await writeFile(
      join(root, 'src/resources/projects/projects.schema.ts'),
      "import { sql } from 'void/db';\nexport const projects = sql`(datetime('now'))`;\n",
    );
    await mkdir(join(root, 'routes/api'), { recursive: true });
    await writeFile(
      join(root, 'routes/api/projects.ts'),
      [
        "import { db } from 'void/db';",
        "import { projects } from '@schema';",
        'export const GET = () => Response.json({ db: typeof db, projects: typeof projects });',
        '',
      ].join('\n'),
    );
    vi.spyOn(process, 'cwd').mockReturnValue(root);

    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [voidPlugin()],
      optimizeDeps: { noDiscovery: true },
      // No watcher: macOS can report the files just written as changed, which
      // reloads void/db while the route is still loading it.
      server: { middlewareMode: true, ws: false, watch: null, preTransformRequests: false },
    });
    try {
      const route = await server.ssrLoadModule('/routes/api/projects.ts');
      const response = (route.GET as () => Response)();

      await expect(response.json()).resolves.toEqual({ db: 'object', projects: 'object' });
    } finally {
      await server.close();
    }
  }, 30_000);

  describe('Node target builds with an installed void', () => {
    /** An API-only Node-target app whose route imports void and an adapter from node_modules. */
    async function createNodeApp(route: string): Promise<string> {
      const root = await realpath(await createProjectRoot());
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({
          type: 'module',
          dependencies: { 'kv-lib': '*' },
          devDependencies: { void: '*', '@void/adapter': '*' },
        }),
      );
      await writeFile(join(root, 'void.json'), JSON.stringify({ target: 'node' }));
      await installPackage(
        root,
        'void',
        { type: 'module', exports: { './handler': './handler.mjs', './_env': './env.mjs' } },
        '',
      );
      await writeFile(
        join(root, 'node_modules/void/handler.mjs'),
        'export class ValidationError extends Error {}\n',
      );
      // Void's runtime imports cloudflare:workers only when it runs in workerd.
      await writeFile(
        join(root, 'node_modules/void/env.mjs'),
        "export const workers = () => typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers' ? import('cloudflare:workers') : null;\n",
      );
      await installPackage(
        root,
        '@void/adapter',
        { type: 'module' },
        "export { ValidationError } from 'void/handler';\n",
      );
      await installPackage(
        root,
        'kv-lib',
        { type: 'module', peerDependencies: { void: '*' } },
        "export { kv } from 'void/kv';\n",
      );
      await mkdir(join(root, 'routes/api'), { recursive: true });
      await writeFile(join(root, 'routes/api/ping.ts'), route);
      vi.spyOn(process, 'cwd').mockReturnValue(root);
      return root;
    }

    async function buildApp(root: string): Promise<string> {
      // The CLI's builder, which runs the plugins' buildApp hooks.
      const builder = await createBuilder(
        { root, configFile: false, logLevel: 'silent', plugins: [voidPlugin()] },
        null,
      );
      await builder.buildApp();
      const output = join(root, 'dist/ssr');
      return (
        await Promise.all(
          (await readdir(output, { recursive: true }))
            .map(String)
            .filter((file) => file.endsWith('.js'))
            .map((file) => readFile(join(output, file), 'utf8')),
        )
      ).join('\n');
    }

    it('bundles void and its adapters, as the dev server inlines them', async () => {
      const root = await createNodeApp(
        "import { ValidationError } from 'void/handler';\nimport { ValidationError as AdapterError } from '@void/adapter';\nimport { workers } from 'void/_env';\nexport const GET = () => Response.json({ same: ValidationError === AdapterError, workers: typeof workers });\n",
      );

      const code = await buildApp(root);

      expect(code).toContain('ValidationError = class extends Error');
      expect(code).not.toMatch(/from\s*"(?:void|@void)\//);
      expect(code).toContain('import("cloudflare:workers")');
    });

    // A Pages app's build has a client environment too.
    it('inlines void, its adapters and the packages that depend on it in a Pages app build', async () => {
      const root = await createNodeApp('export const GET = () => Response.json({});\n');
      await mkdir(join(root, 'pages'));

      const config = await resolveConfig(
        { root, configFile: false, logLevel: 'silent', plugins: [voidPlugin()] },
        'build',
        'production',
      );

      expect(config.environments.ssr.resolve.noExternal).toEqual(
        expect.arrayContaining(['void', /^@void\//, 'kv-lib']),
      );
    });

    it('rejects Cloudflare-only imports from installed packages', async () => {
      const root = await createNodeApp(
        "import { kv } from 'kv-lib';\nexport const GET = () => Response.json({ kv: typeof kv });\n",
      );

      await expect(buildApp(root)).rejects.toThrow(
        "target: 'void/kv' is not available with target 'node'. CF bindings require target: \"cloudflare\". Imported by node_modules/kv-lib/index.js.",
      );
    });

    it('rejects a static cloudflare: import, which Node cannot load', async () => {
      const root = await createNodeApp(
        "import { env } from 'cloudflare:workers';\nexport const GET = () => Response.json({ env: typeof env });\n",
      );

      await expect(buildApp(root)).rejects.toThrow(
        "target: 'cloudflare:workers' is not available with target 'node'. CF bindings require target: \"cloudflare\". Imported by routes/api/ping.ts.",
      );
    });
  });

  // The package entry is the whole Vite plugin; server code needs only its handler helpers.
  it.each([
    ['sveltekit', '@sveltejs/kit', 'ssr', true],
    ['sveltekit', '@sveltejs/kit', 'client', false],
    ['astro', 'astro', 'ssr', true],
    ['astro', 'astro', 'client', false],
  ] as const)(
    'sends bare void from %s %s code in the %s environment to the handler entry: %s',
    async (_name, dependency, environment, redirected) => {
      const root = await realpath(await createProjectRoot());
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ type: 'module', devDependencies: { [dependency]: '*', void: '*' } }),
      );
      const installed = join(root, 'node_modules/void');
      await mkdir(installed, { recursive: true });
      await writeFile(
        join(installed, 'package.json'),
        JSON.stringify({ name: 'void', type: 'module', exports: { '.': './index.mjs' } }),
      );
      await writeFile(join(installed, 'index.mjs'), 'export {};\n');
      vi.spyOn(process, 'cwd').mockReturnValue(root);

      const server = await createServer({
        root,
        configFile: false,
        logLevel: 'silent',
        plugins: [voidPlugin()],
        optimizeDeps: { noDiscovery: true },
        server: { middlewareMode: true, ws: false, preTransformRequests: false },
      });
      try {
        const resolved = await server.environments[environment].pluginContainer.resolveId(
          'void',
          join(root, 'src/hooks.server.ts'),
        );

        expect(resolved?.id).toBe(
          normalizePath(
            redirected
              ? createRequire(import.meta.url).resolve('void/handler')
              : join(installed, 'index.mjs'),
          ),
        );
      } finally {
        await server.close();
      }
    },
  );
});

describe('deploy-build preview', () => {
  it.each(['vite', 'astro'])(
    'preserves the fresh deploy pointer when %s previews inside a deploy build',
    async (command) => {
      const root = await createProjectRoot();
      await rm(join(root, 'void.json'));
      await writeFile(join(root, 'void.config.ts'), 'export default {};\n');
      if (command === 'astro') {
        await writeFile(
          join(root, 'package.json'),
          JSON.stringify({ type: 'module', dependencies: { astro: '*' } }),
        );
      }
      const stash = '{"configPath":"../../old-build/wrangler.json"}';
      const fresh = '{"configPath":"../../dist/server/wrangler.json"}';
      await mkdir(join(root, '.void'), { recursive: true });
      await writeFile(join(root, '.void/preview-deploy-config.json'), stash);
      const pointer = join(root, '.wrangler/deploy/config.json');
      await mkdir(join(root, '.wrangler/deploy'), { recursive: true });
      await writeFile(pointer, fresh);
      vi.spyOn(process, 'cwd').mockReturnValue(root);
      vi.stubEnv('VOID_CLOUDFLARE_DEPLOY_BUILD', '1');
      const once = vi.spyOn(process, 'once').mockReturnValue(process);
      const argv = process.argv;
      process.argv = [argv[0], command, command === 'astro' ? 'preview' : 'build'];
      try {
        const guard = voidPlugin().find(
          (plugin) => plugin.name === 'void:remove-implicit-cloudflare-deploy-pointer',
        )!;
        const configure = getHookHandler(guard.config) as (
          config: import('vite').UserConfig,
          env: { command: string; mode: string; isPreview: boolean },
        ) => void;
        configure({}, { command: 'serve', mode: 'production', isPreview: true });
        for (const [event, listener] of once.mock.calls) {
          if (event === 'exit') {
            (listener as () => void)();
          }
        }
        expect(await pathExists(pointer)).toBe(true);
        expect(await readFile(pointer, 'utf8')).toBe(fresh);
        expect(await readFile(join(root, '.void/preview-deploy-config.json'), 'utf8')).toBe(stash);
      } finally {
        process.argv = argv;
      }
    },
  );
});

describe('Astro preview', () => {
  // `astro preview` loads the Astro config, which calls voidPlugin(), but runs none of its hooks.
  it.each([
    ['preview', true],
    ['dev', false],
  ] as const)(
    "puts back the build's Wrangler deploy config for `astro %s`: %s",
    async (command, restored) => {
      const root = await createProjectRoot();
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ type: 'module', dependencies: { astro: '*' } }),
      );
      await rm(join(root, 'void.json'));
      await writeFile(join(root, 'void.config.ts'), 'export default {};\n');
      const pointer = '{"configPath":"../../dist/server/wrangler.json"}';
      await mkdir(join(root, '.void'));
      await writeFile(join(root, '.void/preview-deploy-config.json'), pointer);
      vi.spyOn(process, 'cwd').mockReturnValue(root);
      // Run the process exit cleanup below, before the temp root is removed.
      const once = vi.spyOn(process, 'once').mockReturnValue(process);
      const argv = process.argv;
      process.argv = [argv[0], 'astro.mjs', command];
      try {
        voidPlugin();
      } finally {
        process.argv = argv;
      }

      const deployConfig = join(root, '.wrangler/deploy/config.json');
      expect(
        (await pathExists(deployConfig)) ? await readFile(deployConfig, 'utf8') : undefined,
      ).toBe(restored ? pointer : undefined);
      // As after a Vite preview, a deploy then finds no implicit Wrangler config.
      for (const [event, listener] of once.mock.calls) {
        if (event === 'exit') {
          (listener as () => void)();
        }
      }
      expect(await pathExists(deployConfig)).toBe(false);
    },
  );
});

describe('Astro server entry', () => {
  const entry = '@astrojs/cloudflare/entrypoints/server';
  const scopedEntry = '\0void:astro-server-entry';
  // An app's own Worker entry calls handle() from this module.
  const handler = '@astrojs/cloudflare/handler';
  const scopedHandler = '\0void:astro-handler';
  const requestLocalUrl = new URL('../../src/runtime/request-local.ts', import.meta.url).href;
  const envUrl = new URL('../../src/runtime/env/runtime.ts', import.meta.url).href;

  type Respond = (request: Request, env: unknown, ctx: unknown) => Promise<Response>;
  type WrapperModule = {
    named: string;
    default?: { marker: string; fetch: Respond };
    handle: Respond;
  };

  // The adapter modules that Void wraps, each with the id of its wrapper and the function of the
  // wrapper that answers a request.
  const wrapped = [
    {
      name: 'the Cloudflare adapter entry',
      source: entry,
      scoped: scopedEntry,
      respondWith:
        (wrapper: WrapperModule): Respond =>
        (request, env, ctx) =>
          wrapper.default!.fetch(request, env, ctx),
    },
    {
      name: "the Cloudflare adapter's handle()",
      source: handler,
      scoped: scopedHandler,
      respondWith: (wrapper: WrapperModule): Respond => wrapper.handle,
    },
  ];

  /** Each wrapped module with each database. */
  function casesFor<Database>(databases: ReadonlyArray<Database>) {
    return wrapped.flatMap((module) => databases.map((database) => ({ ...module, database })));
  }

  async function createAstroRoot(database: 'pg' | 'mysql' | undefined): Promise<string> {
    const root = await realpath(await createProjectRoot());
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ type: 'module', dependencies: { astro: '*' } }),
    );
    await writeFile(
      join(root, 'void.json'),
      JSON.stringify({ database, worker: { compatibility_date: '2026-02-24' } }),
    );
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    return root;
  }

  function startDevServer(root: string) {
    return createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [voidPlugin()],
      optimizeDeps: { noDiscovery: true },
      server: { middlewareMode: true, ws: false, preTransformRequests: false },
    });
  }

  /**
   * Import a wrapper with stand-ins for the adapter module it wraps and the generated trigger
   * dispatch.
   */
  async function importWrapper(
    root: string,
    code: string,
    adapter: string,
    dispatch: string,
  ): Promise<WrapperModule> {
    await writeFile(join(root, 'adapter-module.mjs'), adapter);
    await writeFile(join(root, 'dispatch.mjs'), dispatch);
    await writeFile(
      join(root, 'wrapper.mjs'),
      code
        .replaceAll(JSON.stringify(entry), '"./adapter-module.mjs"')
        .replaceAll(JSON.stringify(handler), '"./adapter-module.mjs"')
        .replace(
          /^import \{ withFrameworkRequest \} from .*;$/m,
          `import { withFrameworkRequest } from ${JSON.stringify(envUrl)};`,
        )
        .replace(
          /^import \{ handleDevTrigger \} from .*;$/m,
          'import { handleDevTrigger } from "./dispatch.mjs";',
        ),
    );
    return (await import(pathToFileURL(join(root, 'wrapper.mjs')).href)) as WrapperModule;
  }

  const loadedCode = (loaded: unknown): string =>
    typeof loaded === 'string' ? loaded : ((loaded as { code?: string } | null)?.code ?? '');

  const APP_MIDDLEWARE = 'export const onRequest = (_context, next) => next();\n';

  async function writeAppMiddleware(root: string): Promise<void> {
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src/middleware.ts'), APP_MIDDLEWARE);
  }

  // Void adds its own middleware for the dev triggers when the app has none, as it also runs for a
  // custom Worker entry. The wrapper answers the triggers only next to the app's own middleware.
  it.each([
    ['pg', false],
    ['mysql', false],
    [undefined, false],
    ['pg', true],
    [undefined, true],
  ] as const)(
    'wraps the Cloudflare adapter entry and its handle() in dev (database: %s, app middleware: %s)',
    async (database, appMiddleware) => {
      const root = await createAstroRoot(database);
      if (appMiddleware) {
        await writeAppMiddleware(root);
      }
      const server = await startDevServer(root);
      try {
        const middleware = await readFile(join(root, 'src/middleware.ts'), 'utf8');
        expect(middleware.includes('Auto-generated by Void in dev')).toBe(!appMiddleware);
        const container = server.environments.ssr.pluginContainer;
        for (const { source, scoped } of wrapped) {
          // The adapter's entry is the Worker entry; the app's own entry imports handle().
          const importer = source === handler ? join(root, 'src/worker.ts') : undefined;
          expect((await container.resolveId(source, importer))?.id, source).toBe(scoped);
          // The wrapper imports the adapter's own module.
          expect((await container.resolveId(source, scoped))?.id, source).not.toBe(scoped);
          const code = loadedCode(await container.load(scoped));
          expect(code.includes('handleDevTrigger'), source).toBe(appMiddleware);
        }
      } finally {
        await server.close();
      }
    },
  );

  it.each(casesFor(['pg', 'mysql', undefined] as const))(
    'runs $name in a Void request scope (database: $database)',
    async ({ scoped, respondWith, database }) => {
      const root = await createAstroRoot(database);
      const server = await startDevServer(root);
      try {
        const container = server.environments.ssr.pluginContainer;
        const wrapper = await importWrapper(
          root,
          loadedCode(await container.load(scoped)),
          `import { getRuntimeBinding, getRuntimeRequestResource } from ${JSON.stringify(envUrl)};
import { waitUntil } from ${JSON.stringify(requestLocalUrl)};
export const named = "kept";
export function handle(request, env, ctx) {
  // Throws outside a request scope.
  getRuntimeRequestResource({}, () => ({}));
  waitUntil(Promise.resolve());
  return Response.json({ url: request.url, database: getRuntimeBinding("DATABASE_URL"), id: ctx.id });
}
export default { marker: "kept", fetch: handle };
`,
          'export async function handleDevTrigger() {\n  return null;\n}\n',
        );

        // The module's other exports pass through, and so do the entry's other members.
        expect(wrapper.named).toBe('kept');
        expect(wrapper.default?.marker).toBe(scoped === scopedEntry ? 'kept' : undefined);
        const waitUntil = vi.fn();
        const response = await respondWith(wrapper)(
          new Request('http://localhost/api'),
          { DATABASE_URL: 'postgres://request' },
          { id: 'ctx', waitUntil },
        );
        expect(await response.json()).toEqual({
          url: 'http://localhost/api',
          database: 'postgres://request',
          id: 'ctx',
        });
        // The wrapper hands the request's own waitUntil to the scope.
        expect(waitUntil).toHaveBeenCalledOnce();
      } finally {
        await server.close();
      }
    },
  );

  // Void cannot add its middleware next to the app's own, so the wrapper answers the triggers. A
  // build never imports the dev-only dispatch.
  it.each(casesFor(['pg', undefined] as const))(
    'sends dev triggers to the generated dispatch before $name, only in dev (database: $database)',
    async ({ source, scoped, respondWith, database }) => {
      const root = await createAstroRoot(database);
      await writeAppMiddleware(root);
      const server = await startDevServer(root);
      let code: string;
      try {
        code = loadedCode(await server.environments.ssr.pluginContainer.load(scoped));
      } finally {
        await server.close();
      }
      expect(code).toContain(JSON.stringify(normalizePath(join(root, '.void/dev-triggers.ts'))));
      const wrapper = await importWrapper(
        root,
        code,
        'export function handle() {\n  return new Response("astro");\n}\nexport default { fetch: handle };\n',
        `export async function handleDevTrigger(request, env, ctx) {
  const { pathname } = new URL(request.url);
  if (request.method !== "POST" || pathname !== "/__void/scheduled") return null;
  return Response.json({ pathname, env, ctx });
}
`,
      );
      const respond = respondWith(wrapper);
      const trigger = await respond(
        new Request('http://localhost/__void/scheduled', { method: 'POST' }),
        { DB: 'binding' },
        { id: 'ctx' },
      );
      expect(await trigger.json()).toEqual({
        pathname: '/__void/scheduled',
        env: { DB: 'binding' },
        ctx: { id: 'ctx' },
      });
      const page = await respond(new Request('http://localhost/'), {}, {});
      expect(await page.text()).toBe('astro');

      const config = await resolveConfig(
        { root, configFile: false, logLevel: 'silent', plugins: [voidPlugin()] },
        'build',
        'production',
      );
      const plugin = config.plugins.find(
        (candidate) => candidate.name === 'void:astro-server-entry',
      )!;
      const resolveId = getHookHandler(plugin.resolveId) as (
        this: { environment: { name: string } },
        source: string,
        importer: string | undefined,
      ) => unknown;
      const resolved = await resolveId.call({ environment: { name: 'ssr' } }, source, undefined);
      // A build keeps only the request scope.
      expect(resolved).toBe(scoped);
      const load = getHookHandler(plugin.load) as (id: string) => unknown;
      const buildCode = loadedCode(await load(scoped));
      expect(buildCode).toContain('withFrameworkRequest(env, respond, ctx)');
      expect(buildCode).not.toContain('dev-triggers');
      expect(buildCode).not.toContain('handleDevTrigger');
    },
  );

  // The dependency scan stops at the wrapper, so it cannot find the module that the wrapper
  // imports. The stand-in configures the Worker environment as the adapter does, after Void's
  // plugins: workerd conditions, and no discovery in the server that `astro build` and
  // `astro sync` start to generate types.
  it.each([
    ['serve', false, true],
    ['serve', true, false],
    ['build', false, false],
  ] as const)(
    "names handle()'s module for the dependency optimizer of a Worker environment that discovers dependencies (command: %s, discovery off: %s)",
    async (command, noDiscovery, named) => {
      const root = await createAstroRoot(undefined);
      const adapter: Plugin = {
        name: 'adapter-stand-in',
        config: () => ({
          environments: { ssr: { resolve: { conditions: ['workerd', 'worker'] } }, node: {} },
        }),
        configEnvironment: (name) =>
          name === 'ssr' ? { optimizeDeps: { noDiscovery, include: [] } } : undefined,
      };
      const config = await resolveConfig(
        { root, configFile: false, logLevel: 'silent', plugins: [voidPlugin(), adapter] },
        command,
        command === 'build' ? 'production' : 'development',
      );
      expect(config.environments.ssr.optimizeDeps.include?.includes(handler)).toBe(named);
      // An environment that does not run in workerd is left alone.
      expect(config.environments.node.optimizeDeps.include ?? []).not.toContain(handler);
    },
  );
});

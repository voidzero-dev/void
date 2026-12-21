import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cloudflare } from '@cloudflare/vite-plugin';
import type { UserConfig } from 'vite';
import { mergeConfig, parseSync, resolveConfig } from 'vite';
import { describe, expect, it } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';
import type { DatabaseDialect } from '../../src/config.ts';
import { createServerRuntimeOptimizerPlugin } from '../../src/plugin-worker-environment.ts';
import type { WorkerRuntimeFeatures } from '../../src/plugin-worker-environment.ts';
import { staticModuleReferences } from '../../src/shared/module-references.ts';

const runtimeDir = fileURLToPath(new URL('../../src/runtime/', import.meta.url));

async function workerOptimizer(
  features: WorkerRuntimeFeatures,
  dialect: DatabaseDialect = 'sqlite',
  optimizeDeps?: UserConfig['optimizeDeps'],
): Promise<NonNullable<UserConfig['optimizeDeps']>> {
  const plugin = createServerRuntimeOptimizerPlugin(
    dialect,
    () => ({ compatibilityDate: '2026-02-24' }),
    null,
    undefined,
    () => features,
  );
  const config = await resolveConfig(
    {
      configFile: false,
      root: fileURLToPath(new URL('../..', import.meta.url)),
      plugins: [
        plugin,
        cloudflare({
          config: () => ({
            worker: {
              name: 'optimizer-test',
              entrypoint: './src/index.ts',
              compatibilityDate: '2026-02-24',
              compatibilityFlags: ['nodejs_compat'],
            },
          }),
          viteEnvironment: { name: 'void_worker' },
          types: { generate: false },
        }),
        {
          name: 'app:late-optimizer-options',
          configResolved: {
            order: 'post',
            async handler(config) {
              await Promise.resolve();
              const worker = config.environments.void_worker;
              worker.optimizeDeps = mergeConfig(worker.optimizeDeps, optimizeDeps ?? {});
            },
          },
        },
      ],
    },
    'serve',
  );
  return config.environments.void_worker.optimizeDeps;
}

async function workerIncludes(
  features: WorkerRuntimeFeatures,
  dialect: DatabaseDialect = 'sqlite',
): Promise<Array<string>> {
  return (await workerOptimizer(features, dialect)).include ?? [];
}

async function resolveSource(specifier: string, importer: string): Promise<string> {
  const base = resolve(dirname(importer), specifier);
  const candidates = [
    base,
    base.replace(/\.js$/, '.ts'),
    `${base}.ts`,
    join(base, 'index.ts'),
  ].filter((candidate) => candidate.endsWith('.ts'));
  const exists = await Promise.all(candidates.map((candidate) => pathExists(candidate)));
  const file = candidates.find((_, index) => exists[index]);
  if (!file) {
    throw new Error(`Cannot resolve ${specifier} from ${importer}`);
  }
  return file;
}

/** The packages that these runtime modules and the modules they import load at runtime. */
async function runtimeImports(modules: Array<string>): Promise<Set<string>> {
  const packages = new Set<string>();
  const pending = modules.map((module) => join(runtimeDir, module));
  const seen = new Set<string>();
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (seen.has(file)) {
      continue;
    }
    seen.add(file);
    const code = await readFile(file, 'utf8');
    const parsed = parseSync(file, code);
    const specifiers = staticModuleReferences(parsed, code).map(({ source }) => source);
    for (const { moduleRequest } of parsed.module.dynamicImports) {
      const literal = /^(["'])([^"'`]+)\1$/.exec(
        code.slice(moduleRequest.start, moduleRequest.end),
      );
      if (literal) {
        specifiers.push(literal[2]);
      }
    }
    for (const specifier of specifiers) {
      if (specifier.startsWith('.')) {
        // Queried imports such as `?raw` load assets, not modules.
        if (!specifier.includes('?')) {
          pending.push(await resolveSource(specifier, file));
        }
      } else if (!/^(?:node:|cloudflare:|#)/.test(specifier)) {
        packages.add(specifier);
      }
    }
  }
  return packages;
}

// Void's own packages are linked in a workspace and installed beside void otherwise, so Vite
// serves them as source.
const NOT_PREBUNDLED = /^@void\//;

async function expectPrebundled(
  modules: Array<string>,
  includes: Array<string>,
  exclude: Array<string> = [],
): Promise<void> {
  const missing = [...(await runtimeImports(modules))].filter(
    (specifier) =>
      !NOT_PREBUNDLED.test(specifier) &&
      !includes.includes(`void > ${specifier}`) &&
      !exclude.some((name) => specifier === name || specifier.startsWith(`${name}/`)),
  );
  expect(missing).toEqual([]);
}

describe('Worker runtime dependency optimizer', () => {
  it('prebundles what the routing runtime imports in every Worker', async () => {
    const includes = await workerIncludes({ auth: false, authContext: false, database: false });

    await expectPrebundled(['routing/index.ts', 'env/runtime.ts'], includes);
    expect(includes).not.toContain('void > hono/http-exception');
    expect(includes.filter((include) => include.startsWith('void > drizzle-orm'))).toEqual([]);
  });

  it("prebundles the auth context's imports for auth, void/live and WebSocket routes", async () => {
    const optimizer = await workerOptimizer({ auth: false, authContext: true, database: false });

    await expectPrebundled(
      [
        'auth/index.ts',
        'auth/cloudflare-access.ts',
        'live/index.ts',
        'live/server.ts',
        'ws/room.ts',
        'ws/server.ts',
      ],
      optimizer.include ?? [],
      optimizer.exclude,
    );
  });

  it.each([
    ['sqlite', 'schema/d1.ts'],
    ['postgresql', 'schema/postgres.ts'],
    ['mysql', 'schema/mysql.ts'],
  ] as const)(
    'prebundles the %s schema builders for an app with a database',
    async (dialect, schema) => {
      const includes = await workerIncludes(
        { auth: false, authContext: false, database: true },
        dialect,
      );

      await expectPrebundled([`db/${schema}`], includes);
    },
  );

  it("prebundles a D1 app's void/db client", async () => {
    const includes = await workerIncludes({ auth: false, authContext: false, database: true });

    await expectPrebundled(['db/index.ts'], includes);
  });

  it.each([
    { setting: 'a package exclusion', options: { exclude: ['better-auth'] } },
    { setting: 'a subpath exclusion', options: { exclude: ['better-auth/plugins'] } },
    { setting: 'disabled discovery', options: { noDiscovery: true } },
  ])('keeps Better Auth on source with $setting', async ({ options }) => {
    const optimizer = await workerOptimizer(
      { auth: true, authContext: true, database: true },
      'sqlite',
      options,
    );
    expect(optimizer.noDiscovery).toBe(options.noDiscovery ?? false);
    expect(
      optimizer.include?.filter((include) => include.startsWith('void > better-auth')),
    ).toEqual([]);
    expect(optimizer.exclude).toContain('better-auth');
  });

  it("keeps void/db's D1 client on source when the app excludes drizzle-orm", async () => {
    const { include } = await workerOptimizer(
      { auth: false, authContext: false, database: true },
      'sqlite',
      { exclude: ['drizzle-orm'] },
    );

    expect(include).not.toContain('void > drizzle-orm');
    expect(include).not.toContain('void > drizzle-orm/d1');
  });
});

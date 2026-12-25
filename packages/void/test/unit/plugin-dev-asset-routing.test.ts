import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { normalizePath } from 'vite';
import type { Plugin } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { savePlatformConnection } from '../../src/cli/platform-registry.ts';
import { resolveDevSourceRoutingExclusions } from '../../src/plugin-worker-environment.ts';
import { getHookHandler } from '../helpers/vite-hooks.ts';

type MockCloudflarePluginConfig = {
  config: (resolved: Record<string, unknown>) => Record<string, unknown>;
};

type MockCloudflarePlugin = Omit<Plugin, 'api'> & {
  api: {
    pluginConfig: MockCloudflarePluginConfig;
  };
};

vi.mock('../../src/plugin-cloudflare.ts', () => import('../helpers/cloudflare-vite-plugin.ts'));

const tempDirs: Array<string> = [];

async function createProjectRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-dev-assets-'));
  tempDirs.push(root);
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  await writeFile(
    join(root, 'void.json'),
    JSON.stringify({ worker: { compatibility_date: '2026-02-24' } }),
  );
  return root;
}

async function createPagesProjectRoot(): Promise<string> {
  const root = await createProjectRoot();
  await mkdir(join(root, 'pages'), { recursive: true });
  await writeFile(
    join(root, 'pages', 'index.tsx'),
    'export default function Page() { return null; }',
  );
  return root;
}

async function createApiOnlyProjectRoot(): Promise<string> {
  const root = await createProjectRoot();
  await mkdir(join(root, 'routes/api'), { recursive: true });
  await writeFile(join(root, 'routes/api/hello.ts'), 'export const GET = () => Response.json({});');
  return root;
}

async function createConfiguredEdgeRulesProjectRoot(): Promise<string> {
  const root = await createApiOnlyProjectRoot();
  await writeFile(
    join(root, 'void.json'),
    JSON.stringify({
      worker: { compatibility_date: '2026-02-24' },
      routing: {
        headers: { '/asset.txt': ['X-Edge: yes'] },
        redirects: { '/old.txt': '/new.txt' },
      },
    }),
  );
  return root;
}

async function createFrameworkProjectRoot(): Promise<string> {
  const root = await createProjectRoot();
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', dependencies: { vinext: '^0.0.5', react: '^19.0.0' } }),
  );
  return root;
}

async function createFrameworkOwnedRuntimeProjectRoot(): Promise<string> {
  const root = await createProjectRoot();
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', dependencies: { '@analogjs/platform': '^2.0.0' } }),
  );
  return root;
}

async function createAstroProjectRoot(): Promise<string> {
  const root = await createProjectRoot();
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', dependencies: { astro: '^7.0.0' } }),
  );
  return root;
}

async function createNodeProjectRoot(): Promise<string> {
  const root = await createProjectRoot();
  await writeFile(
    join(root, 'void.json'),
    JSON.stringify({ target: 'node', worker: { compatibility_date: '2026-02-24' } }),
  );
  return root;
}

async function useDatabase(root: string, database: 'pg' | 'mysql'): Promise<string> {
  const configPath = join(root, 'void.json');
  const config = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>;
  await writeFile(configPath, JSON.stringify({ ...config, database }));
  return root;
}

async function createDevOnlyApiProjectRoot(): Promise<string> {
  const root = await createProjectRoot();
  await mkdir(join(root, 'routes/api'), { recursive: true });
  await writeFile(
    join(root, 'routes/api/debug.dev.ts'),
    'export const GET = () => Response.json({});',
  );
  return root;
}

async function createBindingProjectRoot(): Promise<string> {
  const root = await createProjectRoot();
  await mkdir(join(root, 'routes/api'), { recursive: true });
  await writeFile(
    join(root, 'routes/api/bindings.ts'),
    `
import { db } from "void/db";
import { storage } from "void/storage";

export async function GET() {
  await db.select();
  await storage.head("key");
  return Response.json({});
}
`,
  );
  return root;
}

async function createAiProjectRoot(platform: 'cloudflare' | 'void'): Promise<string> {
  const root = await createProjectRoot();
  await mkdir(join(root, 'routes/api'), { recursive: true });
  await writeFile(
    join(root, 'routes/api/ai.ts'),
    'import { ai } from "void/ai"; export const GET = () => ai.run("model", {});',
  );
  await mkdir(join(root, '.void'), { recursive: true });
  await writeFile(
    join(root, '.void/project.json'),
    JSON.stringify({
      platform,
      ...(platform === 'void' && {
        projectId: 'managed-project',
        proxyUrl: 'https://proxy.void.cloud',
        slug: 'managed-project',
      }),
    }),
  );
  return root;
}

async function saveDeploymentPlatform(
  root: string,
  platform: 'cloudflare' | 'void',
): Promise<void> {
  await mkdir(join(root, '.void'), { recursive: true });
  await writeFile(join(root, '.void/project.json'), JSON.stringify({ platform }));
}

async function createCustomBindingProjectRoot(): Promise<string> {
  const root = await createBindingProjectRoot();
  await writeFile(
    join(root, 'void.json'),
    JSON.stringify({
      inference: { bindings: { db: 'myapp_db', kv: 'myapp_kv', storage: 'myapp_storage' } },
      worker: { compatibility_date: '2026-02-24' },
    }),
  );
  return root;
}

async function createApiWebSocketOnlyProjectRoot(): Promise<string> {
  const root = await createProjectRoot();
  await mkdir(join(root, 'routes/api'), { recursive: true });
  await writeFile(
    join(root, 'routes/api/chat.ws.ts'),
    'export default defineWebSocket({ onMessage() {} });',
  );
  return root;
}

async function createAuthOnlyProjectRoot(): Promise<string> {
  const root = await createProjectRoot();
  await writeFile(
    join(root, 'void.json'),
    JSON.stringify({
      auth: { providers: ['email'] },
      worker: { compatibility_date: '2026-02-24' },
    }),
  );
  return root;
}

async function createDocumentRouteProjectRoot(): Promise<string> {
  const root = await createProjectRoot();
  await mkdir(join(root, 'routes'), { recursive: true });
  await writeFile(join(root, 'routes/hello.ts'), "export const GET = () => new Response('hello');");
  return root;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
  vi.resetModules();
  vi.unstubAllEnvs();
});

const viteInternals = [
  '!/@vite/*',
  '!/@id/*',
  '!/@fs/*',
  '!/@react-refresh',
  '!/@solid-refresh',
  '!/@svelte/*',
  '!/node_modules/*',
  '!/__uno.css',
];

/** The dev exclusions that let a directory's source modules skip the Worker. */
const sourceModules = (...directories: Array<string>) =>
  directories.flatMap((name) =>
    ['ts', 'tsx', 'jsx', 'vue', 'svelte'].map((extension) => `!/${name}/*.${extension}`),
  );

describe('voidPlugin dev asset routing', () => {
  async function runEnvConfig(root: string): Promise<void> {
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    const { voidPlugin } = await import('../../src/index.ts');
    const plugins = voidPlugin();
    const envPlugin = plugins.find((plugin) => plugin.name === 'void:env');
    const config = getHookHandler<
      (config: import('vite').UserConfig, env: import('vite').ConfigEnv) => void
    >(envPlugin?.config);
    config({}, { command: 'build', mode: 'production' });
  }

  // The Cloudflare plugin gives each environment it runs in workerd these conditions.
  const workerd = { resolve: { conditions: ['workerd', 'worker', 'module', 'browser'] } };
  const node = { resolve: { conditions: ['module', 'node'] } };
  const workerdIncludes = [
    'void > email-validator',
    'void > devalue',
    'void > hono',
    'void > hono/route',
    'void > hono/utils/url',
  ];

  async function resolveRuntimeOptimizerConfig(
    root: string,
    environmentName: string,
    environment: import('vite').EnvironmentOptions = {},
  ): Promise<unknown> {
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    const { voidPlugin } = await import('../../src/index.ts');
    const plugin = voidPlugin().find((entry) => entry.name === 'void:server-runtime-optimizer');
    const configEnvironment = getHookHandler(plugin?.configEnvironment) as (
      name: string,
      environment: import('vite').EnvironmentOptions,
    ) => unknown;
    return configEnvironment(environmentName, environment);
  }

  it('runs the env config hook for framework and Node early-return plugin paths', async () => {
    await expect(runEnvConfig(await createFrameworkProjectRoot())).resolves.toBeUndefined();
    vi.restoreAllMocks();
    await expect(runEnvConfig(await createNodeProjectRoot())).resolves.toBeUndefined();
  });

  it('converts void CommonJS dependencies only in environments that run in workerd', async () => {
    const workerdOptimizer = {
      optimizeDeps: {
        exclude: ['void', 'better-auth'],
        include: workerdIncludes,
      },
    };
    const nodeOptimizer = { optimizeDeps: { exclude: ['void'] } };
    const cases = [
      [createApiOnlyProjectRoot, 'void_worker', workerd, workerdOptimizer],
      // Default mode never runs Vite's own ssr environment.
      [createApiOnlyProjectRoot, 'ssr', node, nodeOptimizer],
      [createFrameworkProjectRoot, 'ssr', workerd, workerdOptimizer],
      // @astrojs/cloudflare runs Astro's ssr environment in workerd.
      [createAstroProjectRoot, 'ssr', workerd, workerdOptimizer],
      [createFrameworkOwnedRuntimeProjectRoot, 'ssr', node, nodeOptimizer],
      [createNodeProjectRoot, 'ssr', {}, nodeOptimizer],
    ] as const;
    for (const [createRoot, name, environment, expected] of cases) {
      vi.restoreAllMocks();
      await expect(
        resolveRuntimeOptimizerConfig(await createRoot(), name, environment),
        `${createRoot.name} ${name}`,
      ).resolves.toMatchObject(expected);
    }
  });

  it('prebundles the void/db driver wherever workerd runs it', async () => {
    const cases = [
      [createApiOnlyProjectRoot, 'mysql', workerd, ['void > mysql2']],
      [createApiOnlyProjectRoot, 'pg', workerd, ['void > pg']],
      [createAstroProjectRoot, 'mysql', workerd, ['void > mysql2']],
      [createAstroProjectRoot, 'pg', workerd, ['void > pg']],
      [createFrameworkOwnedRuntimeProjectRoot, 'mysql', node, undefined],
      [createNodeProjectRoot, 'pg', {}, undefined],
    ] as const;
    for (const [createRoot, database, environment, drivers] of cases) {
      vi.restoreAllMocks();
      await expect(
        resolveRuntimeOptimizerConfig(
          await useDatabase(await createRoot(), database),
          'ssr',
          environment,
        ),
        `${createRoot.name} ${database}`,
      ).resolves.toEqual({
        optimizeDeps: drivers
          ? {
              exclude: ['void', 'better-auth'],
              include: [...workerdIncludes, ...drivers],
            }
          : { exclude: ['void'] },
      });
    }
  });

  it('scans the SSR entry for dependencies of the Worker', async () => {
    const root = await createApiOnlyProjectRoot();
    const ssrEntry = join(root, 'src/main.ssr.tsx');
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(ssrEntry, 'export function render() { return new Response(null); }');
    await writeFile(join(root, 'src/main.client.tsx'), 'export {};');

    await expect(
      resolveRuntimeOptimizerConfig(root, 'void_worker', workerd),
    ).resolves.toMatchObject({
      optimizeDeps: { entries: expect.arrayContaining([normalizePath(ssrEntry)]) },
    });
  });

  it('leaves client dependency optimization unchanged', async () => {
    await expect(
      resolveRuntimeOptimizerConfig(await createPagesProjectRoot(), 'client'),
    ).resolves.toBeUndefined();
  });

  async function resolveCloudflareConfig(
    root: string,
    resolved: Record<string, unknown> = {},
    configEnv: import('vite').ConfigEnv = { command: 'serve', mode: 'development' },
    { envSchema = false }: { envSchema?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    vi.spyOn(process, 'cwd').mockReturnValue(root);

    const { voidPlugin } = await import('../../src/index.ts');
    const plugins = voidPlugin();

    if (envSchema) {
      const schemaPlugin = plugins.find((plugin) => plugin.name === 'void:env-schema');
      const schemaConfig = getHookHandler(schemaPlugin?.config) as (
        config: import('vite').UserConfig,
        env: import('vite').ConfigEnv,
      ) => Promise<void>;
      await schemaConfig({}, configEnv);
    }

    const envPlugin = plugins.find((plugin) => plugin.name === 'void:env');
    const config = getHookHandler<
      (config: import('vite').UserConfig, env: import('vite').ConfigEnv) => void
    >(envPlugin?.config);
    config({}, configEnv);

    const cloudflarePlugin = plugins.find(
      (plugin): plugin is MockCloudflarePlugin => plugin.name === 'mock:cloudflare',
    );
    if (!cloudflarePlugin) {
      throw new Error('Expected mocked Cloudflare plugin.');
    }

    return cloudflarePlugin.api.pluginConfig.config(resolved);
  }

  async function resolveVoidPluginAssets(
    root: string,
    resolved: Record<string, unknown> = {},
    configEnv?: import('vite').ConfigEnv,
  ): Promise<{ not_found_handling?: string; run_worker_first?: Array<string> }> {
    const merged = await resolveCloudflareConfig(root, resolved, configEnv);
    return merged.assets as { not_found_handling?: string; run_worker_first?: Array<string> };
  }

  it('keeps page requests on the worker while letting Vite internals and app modules bypass it', async () => {
    const root = await createPagesProjectRoot();
    const assets = await resolveVoidPluginAssets(root);

    expect(assets?.run_worker_first).toEqual([...viteInternals, ...sourceModules('pages'), '/**']);
    expect(assets?.not_found_handling).toBe('none');
  });

  it('lets source modules in each top-level directory bypass the worker unless the app answers paths under it', async () => {
    const root = await createPagesProjectRoot();
    await writeFile(
      join(root, 'void.json'),
      JSON.stringify({
        worker: { compatibility_date: '2026-02-24' },
        routing: {
          redirects: { '/components/old': '/' },
          headers: {
            '/workers/*': ['Cross-Origin-Embedder-Policy: require-corp'],
            '/*.html': ['Cache-Control: no-cache'],
          },
        },
      }),
    );
    await mkdir(join(root, 'pages/docs'), { recursive: true });
    await writeFile(join(root, 'pages/docs/index.tsx'), 'export default () => null;');
    await mkdir(join(root, 'routes/api'), { recursive: true });
    await writeFile(
      join(root, 'routes/api/hello.ts'),
      'export const GET = () => Response.json({});',
    );
    for (const directory of [
      'src',
      'components',
      'workers',
      'docs',
      'api',
      'public',
      '.cache',
      '__generated',
      'node_modules',
      'two words',
    ]) {
      await mkdir(join(root, directory), { recursive: true });
    }
    const assets = await resolveVoidPluginAssets(root);

    expect(assets?.run_worker_first).toEqual([
      ...viteInternals,
      ...sourceModules('pages', 'routes', 'src'),
      '/**',
    ]);
  });

  it('keeps the auth endpoints on the worker', async () => {
    const root = await createAuthOnlyProjectRoot();
    await mkdir(join(root, 'pages'));
    await writeFile(join(root, 'pages/index.tsx'), 'export default () => null;');
    await mkdir(join(root, 'api'));
    await mkdir(join(root, 'src'));
    const assets = await resolveVoidPluginAssets(root);

    expect(assets?.run_worker_first).toEqual([
      ...viteInternals,
      ...sourceModules('pages', 'src'),
      '/**',
    ]);
  });

  it.each([
    ['a dynamic top-level page', 'pages/[slug].tsx'],
    ['a catch-all route', 'routes/[...path].ts'],
  ])('keeps every directory on the worker for %s', async (_, file) => {
    const root = await createPagesProjectRoot();
    await mkdir(join(root, 'src'));
    await mkdir(join(root, dirname(file)), { recursive: true });
    await writeFile(
      join(root, file),
      file.endsWith('.tsx')
        ? 'export default () => null;'
        : "export const GET = () => new Response('');",
    );
    const assets = await resolveVoidPluginAssets(root);

    expect(assets?.run_worker_first).toEqual([...viteInternals, '/**']);
  });

  // Middleware runs for every path the worker sees, so only source module URLs skip it: the
  // middleware still answers `/src/protected`.
  it('lets source modules bypass the worker when global middleware runs', async () => {
    const root = await createPagesProjectRoot();
    await mkdir(join(root, 'src'));
    await mkdir(join(root, 'middleware'));
    await writeFile(
      join(root, 'middleware/auth.ts'),
      "import { defineMiddleware } from 'void'; export default defineMiddleware((c) => c.text('blocked', 403));",
    );

    const assets = await resolveVoidPluginAssets(root);
    expect(assets?.run_worker_first).toEqual([
      ...viteInternals,
      ...sourceModules('middleware', 'pages', 'src'),
      '/**',
    ]);
  });

  // A custom SSR entry sends a path with an extension to the assets binding and never renders it.
  it('lets source modules bypass the worker with a custom SSR entry', async () => {
    const root = await createProjectRoot();
    await mkdir(join(root, 'src'));
    await writeFile(
      join(root, 'src/main.ssr.tsx'),
      'export function render() { return new Response(null); }',
    );
    await writeFile(join(root, 'src/main.client.tsx'), 'export {};');

    const assets = await resolveVoidPluginAssets(root);
    expect(assets?.run_worker_first).toEqual([...viteInternals, ...sourceModules('src'), '/**']);
  });

  it('leaves the build alone', async () => {
    const root = await createPagesProjectRoot();
    await mkdir(join(root, 'src'));
    const assets = await resolveVoidPluginAssets(
      root,
      {},
      { command: 'build', mode: 'production' },
    );

    expect(assets?.run_worker_first?.some((rule) => rule.startsWith('!'))).not.toBe(true);
  });

  it.each([
    ['API-only projects', createApiOnlyProjectRoot, undefined],
    ['a dev-only API route in dev', createDevOnlyApiProjectRoot, undefined],
    [
      'a prod-only API route in a preview run',
      async () => {
        const root = await createProjectRoot();
        await mkdir(join(root, 'routes/api'), { recursive: true });
        await writeFile(
          join(root, 'routes/api/health.prod.ts'),
          'export const GET = () => Response.json({});',
        );
        return root;
      },
      { command: 'serve', mode: 'production', isPreview: true },
    ],
    ['API websocket-only projects', createApiWebSocketOnlyProjectRoot, undefined],
    ['auth-only projects', createAuthOnlyProjectRoot, undefined],
    [
      'an API-only project with an inactive middleware directory',
      async () => {
        const root = await createApiOnlyProjectRoot();
        await mkdir(join(root, 'middleware'), { recursive: true });
        await writeFile(join(root, 'middleware', '_ignored.ts'), 'export default () => undefined;');
        return root;
      },
      undefined,
    ],
  ] as const)(
    'routes API requests to the worker and keeps documents static-first for %s',
    async (_label, createRoot, configEnv) => {
      const assets = await resolveVoidPluginAssets(await createRoot(), {}, configEnv);

      expect(assets?.not_found_handling).toBe('single-page-application');
      expect(assets?.run_worker_first).toEqual(['/api', '/api/*', '/__void', '/__void/*']);
    },
  );

  it('drops the API worker-first rules in a build when the only route is dev-only', async () => {
    const root = await createDevOnlyApiProjectRoot();
    const assets = await resolveVoidPluginAssets(
      root,
      {},
      {
        command: 'build',
        mode: 'production',
      },
    );

    expect(assets?.not_found_handling).toBe('single-page-application');
    expect(assets?.run_worker_first).toEqual(['/__void', '/__void/*']);
  });

  it('runs configured edge rules before existing assets in native production builds', async () => {
    const root = await createConfiguredEdgeRulesProjectRoot();
    const assets = await resolveVoidPluginAssets(
      root,
      {},
      { command: 'build', mode: 'production' },
    );

    expect(assets?.run_worker_first).toEqual(['/**']);
  });

  it.each([
    { name: 'sends every path to the Worker in native builds', managed: false, expected: ['/**'] },
    {
      name: 'keeps the inferred policy in managed builds',
      managed: true,
      expected: ['/api', '/api/*', '/__void', '/__void/*'],
    },
  ])('routing.alwaysUseHttps alone $name', async ({ managed, expected }) => {
    if (managed) {
      vi.stubEnv('VOID_DEPLOY_PROJECT_ID', 'managed-project');
    }
    const root = await createApiOnlyProjectRoot();
    await writeFile(join(root, 'void.json'), JSON.stringify({ routing: { alwaysUseHttps: true } }));
    const assets = await resolveVoidPluginAssets(
      root,
      {},
      { command: 'build', mode: 'production' },
    );

    expect(assets?.run_worker_first).toEqual(expected);
    expect(assets?.not_found_handling).toBe('single-page-application');
  });

  it('runs merged public routing files before existing assets in native production builds', async () => {
    const root = await createApiOnlyProjectRoot();
    await mkdir(join(root, 'public'), { recursive: true });
    await writeFile(join(root, 'public/_headers'), '/asset.txt\n  X-Edge: yes\n');
    await writeFile(join(root, 'public/_redirects'), '/old.txt /new.txt 302\n');

    const assets = await resolveVoidPluginAssets(
      root,
      {},
      { command: 'build', mode: 'production' },
    );

    expect(assets?.run_worker_first).toEqual(['/**']);
  });

  it('preserves native fallback ordering ahead of the SPA shell', async () => {
    const root = await createApiOnlyProjectRoot();
    await writeFile(
      join(root, 'void.json'),
      JSON.stringify({
        worker: { compatibility_date: '2026-02-24' },
        routing: { fallbacks: { '/legacy/*': '/legacy.html' } },
      }),
    );

    const assets = await resolveVoidPluginAssets(
      root,
      {},
      { command: 'build', mode: 'production' },
    );

    expect(assets?.run_worker_first).toEqual(['/**']);
    expect(assets?.not_found_handling).toBe('none');
  });

  it('lets managed production dispatch keep the inferred asset-first policy', async () => {
    vi.stubEnv('VOID_DEPLOY_PROJECT_ID', 'managed-project');
    const assets = await resolveVoidPluginAssets(
      await createConfiguredEdgeRulesProjectRoot(),
      {},
      { command: 'build', mode: 'production' },
    );

    expect(assets?.run_worker_first).toEqual(['/api', '/api/*', '/__void', '/__void/*']);
  });

  it('ignores an ambient managed project marker during native development', async () => {
    vi.stubEnv('VOID_DEPLOY_PROJECT_ID', 'managed-project');
    const assets = await resolveVoidPluginAssets(
      await createConfiguredEdgeRulesProjectRoot(),
      {},
      { command: 'serve', mode: 'development' },
    );

    expect(assets?.run_worker_first).toContain('/**');
  });

  it('does not return existing D1 or R2 bindings when adding inferred defaults', async () => {
    const root = await createBindingProjectRoot();
    const config = await resolveCloudflareConfig(root, {
      d1_databases: [{ binding: 'myapp_db', database_name: 'prod', database_id: 'real-id' }],
      r2_buckets: [{ binding: 'myapp_storage', bucket_name: 'prod' }],
    });

    expect(config.d1_databases).toEqual([
      { binding: 'DB', database_name: 'default', database_id: 'local' },
    ]);
    expect(config.r2_buckets).toEqual([{ binding: 'STORAGE', bucket_name: 'default' }]);
  });

  it('uses custom inference binding names for generated D1 and R2 bindings', async () => {
    const root = await createCustomBindingProjectRoot();
    const config = await resolveCloudflareConfig(root);

    expect(config.d1_databases).toEqual([
      { binding: 'myapp_db', database_name: 'default', database_id: 'local' },
    ]);
    expect(config.kv_namespaces).toEqual([{ binding: 'myapp_kv', id: 'local' }]);
    expect(config.r2_buckets).toEqual([{ binding: 'myapp_storage', bucket_name: 'default' }]);
  });

  it('uses the owner Cloudflare account for Workers AI during direct local development', async () => {
    vi.stubEnv('CLOUDFLARE_API_TOKEN', 'cloudflare-token');
    vi.stubEnv('CLOUDFLARE_CF_AUTH', undefined);
    vi.stubEnv('CLOUDFLARE_AUTH_USE_KEYRING', 'false');
    vi.stubEnv('VOID_TOKEN', 'void-token-that-must-not-be-used');
    const config = await resolveCloudflareConfig(await createAiProjectRoot('cloudflare'));

    expect(config.ai).toEqual({ binding: 'AI', remote: true });
    expect(config.vars).not.toMatchObject({
      __VOID_TOKEN: expect.anything(),
      __VOID_PROJECT_ID: expect.anything(),
      __VOID_PROXY_URL: expect.anything(),
    });
    expect(process.env.CLOUDFLARE_API_TOKEN).toBe('cloudflare-token');
    expect(process.env.CLOUDFLARE_CF_AUTH).toBe('true');
    expect(process.env.CLOUDFLARE_AUTH_USE_KEYRING).toBe('true');
  });

  it.each([
    ['preview', { command: 'serve', mode: 'production', isPreview: true }],
    ['build', { command: 'build', mode: 'production' }],
  ] as const)(
    'uses the Void Cloudflare login when a direct %s opens a remote session',
    async (_label, configEnv) => {
      vi.stubEnv('CLOUDFLARE_CF_AUTH', undefined);
      vi.stubEnv('CLOUDFLARE_AUTH_USE_KEYRING', undefined);
      await resolveCloudflareConfig(await createAiProjectRoot('cloudflare'), {}, configEnv);

      expect(process.env.CLOUDFLARE_CF_AUTH).toBe('true');
      expect(process.env.CLOUDFLARE_AUTH_USE_KEYRING).toBe('true');
    },
  );

  it('passes schema-declared shell values to the dev Worker without copying unrelated shell values', async () => {
    const root = await createProjectRoot();
    await writeFile(join(root, 'env.ts'), 'export default {};\n');
    await writeFile(
      join(root, '.env'),
      'VOID_TEST_TOKEN=from-file\nVOID_TEST_FILE_ONLY=local\nVOID_TEST_UNDECLARED=from-file\n',
    );
    vi.stubEnv('VOID_TEST_TOKEN', 'from-shell');
    vi.stubEnv('VOID_TEST_SHELL_ONLY', 'shell-only');
    vi.stubEnv('VOID_TEST_UNDECLARED', 'from-shell');
    vi.stubEnv('VOID_TEST_UNRELATED', 'must-stay-out');

    const { defineEnv } = await import('../../src/runtime/env/public.ts');
    const { string } = await import('../../src/runtime/env/helpers.ts');
    defineEnv({
      VOID_TEST_TOKEN: string(),
      VOID_TEST_FILE_ONLY: string(),
      VOID_TEST_SHELL_ONLY: string(),
    });

    const config = await resolveCloudflareConfig(root, {}, undefined, { envSchema: true });
    expect(config.vars).toMatchObject({
      VOID_TEST_TOKEN: 'from-shell',
      VOID_TEST_FILE_ONLY: 'local',
      VOID_TEST_SHELL_ONLY: 'shell-only',
      VOID_TEST_UNDECLARED: 'from-shell',
    });
    expect(config.vars).not.toHaveProperty('VOID_TEST_UNRELATED');
  });

  async function createSvelteKitProjectRoot(): Promise<string> {
    const root = await createProjectRoot();
    await mkdir(join(root, 'src/routes'), { recursive: true });
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ type: 'module', dependencies: { '@sveltejs/kit': '2.0.0' } }),
    );
    return root;
  }

  it.each([
    ['native', createProjectRoot],
    ['Class A framework', createFrameworkProjectRoot],
    ['Class B/C framework', createSvelteKitProjectRoot],
    ['Node target', createNodeProjectRoot],
  ] as const)('stops a %s app on a reserved .env name', async (_label, createRoot) => {
    const root = await createRoot();
    await writeFile(join(root, '.env'), 'API_KEY=k\n__VOID_PROXY_TOKEN=local\n');
    vi.spyOn(process, 'cwd').mockReturnValue(root);

    const { voidPlugin } = await import('../../src/index.ts');
    const schemaPlugins = voidPlugin().filter((plugin) => plugin.name === 'void:env-schema');
    expect(schemaPlugins).toHaveLength(1);
    const schemaConfig = getHookHandler(schemaPlugins[0].config) as (
      config: import('vite').UserConfig,
      env: import('vite').ConfigEnv,
    ) => Promise<void>;
    await expect(schemaConfig({}, { command: 'serve', mode: 'development' })).rejects.toThrow(
      '.env defines names reserved for Void: __VOID_PROXY_TOKEN. Void sets these itself',
    );
  });

  it('enables remote mode on an explicit Workers AI binding during direct development', async () => {
    vi.stubEnv('CLOUDFLARE_CF_AUTH', undefined);
    vi.stubEnv('CLOUDFLARE_AUTH_USE_KEYRING', 'false');
    const config = await resolveCloudflareConfig(await createAiProjectRoot('cloudflare'), {
      ai: { binding: 'AI', staging: true },
    });

    expect(config.ai).toEqual({ binding: 'AI', remote: true, staging: true });
  });

  it('keeps managed Workers AI development on the Void proxy', async () => {
    vi.stubEnv('CLOUDFLARE_CF_AUTH', undefined);
    vi.stubEnv('CLOUDFLARE_AUTH_USE_KEYRING', undefined);
    vi.stubEnv('VOID_TOKEN', 'managed-token');
    const root = await createAiProjectRoot('void');
    vi.stubEnv('VOID_API_URL', 'https://platform.example.test');
    vi.stubEnv('VOID_PLATFORM_REGISTRY_DIR', join(root, 'registry'));
    savePlatformConnection({
      accountId: null,
      apiUrl: 'https://platform.example.test',
      applicationDomain: 'apps.example.test',
      displayName: 'Test',
      installationId: null,
      kind: 'connected',
      proxyUrl: 'https://proxy.example.test',
    });
    await writeFile(
      join(root, '.void/project.json'),
      JSON.stringify({
        platform: 'void',
        projectId: 'managed-project',
        slug: 'managed-app',
        platformUrl: 'https://platform.example.test',
      }),
    );
    const config = await resolveCloudflareConfig(root);

    expect(config.ai).toBeUndefined();
    expect(config.vars).toMatchObject({
      __VOID_TOKEN: 'managed-token',
      __VOID_PROJECT_ID: 'managed-project',
      __VOID_PROXY_URL: 'https://proxy.example.test',
    });
    expect(process.env.CLOUDFLARE_CF_AUTH).toBeUndefined();
    expect(process.env.CLOUDFLARE_AUTH_USE_KEYRING).toBeUndefined();
  });

  it('adds no remote AI to a direct non-AI app but keeps its remote bindings on the Void login', async () => {
    vi.stubEnv('CLOUDFLARE_CF_AUTH', undefined);
    vi.stubEnv('CLOUDFLARE_AUTH_USE_KEYRING', 'false');
    const root = await createApiOnlyProjectRoot();
    await saveDeploymentPlatform(root, 'cloudflare');
    const config = await resolveCloudflareConfig(root);

    expect(config.ai).toBeUndefined();
    expect(process.env.CLOUDFLARE_CF_AUTH).toBe('true');
    expect(process.env.CLOUDFLARE_AUTH_USE_KEYRING).toBe('true');
  });

  it('passes worker.limits.cpu_ms from void.json into the generated worker config', async () => {
    const root = await createProjectRoot();
    await writeFile(
      join(root, 'void.json'),
      JSON.stringify({
        worker: { compatibility_date: '2026-02-24', limits: { cpu_ms: 120_000 } },
      }),
    );

    const config = await resolveCloudflareConfig(root);

    expect(config.limits).toEqual({ cpu_ms: 120_000 });
  });

  it('emits no limits key when worker.limits is not configured', async () => {
    const root = await createProjectRoot();

    const config = await resolveCloudflareConfig(root);

    expect('limits' in config).toBe(false);
  });

  it('routes document routes through the worker before SPA fallback HTML', async () => {
    const root = await createDocumentRouteProjectRoot();
    const assets = await resolveVoidPluginAssets(root);

    expect(assets?.not_found_handling).toBe('none');
    expect(assets?.run_worker_first).toEqual([...viteInternals, ...sourceModules('routes'), '/**']);
  });
});

describe('resolveDevSourceRoutingExclusions', () => {
  it('keeps a directory on the worker only when a claim starts with its name', () => {
    expect(
      resolveDevSourceRoutingExclusions(
        ['src', 'docs', 'lib'],
        ['/', '/docs/:slug', '/src.json', '/lib-old/*'],
      ),
    ).toEqual(sourceModules('lib', 'src'));
  });

  it('pairs each source extension with a directory and leaves other paths on the worker', () => {
    // The Cloudflare plugin's dev matcher: `*` matches anything, the rest literally.
    const rules = resolveDevSourceRoutingExclusions(['src'], []).map(
      (rule) =>
        new RegExp(
          '^' +
            rule
              .slice(1)
              .split('*')
              .map((part) => part.replaceAll('.', String.raw`\.`))
              .join('.*') +
            '$',
        ),
    );
    const skipsWorker = (path: string) => rules.some((rule) => rule.test(path));

    for (const path of ['/src/main.tsx', '/src/lib/util.ts', '/src/App.vue', '/src/Card.svelte']) {
      expect(skipsWorker(path), path).toBe(true);
    }
    for (const path of [
      '/src/protected',
      '/src/data.json',
      '/src/styles.css',
      '/src/legacy.js',
      '/src/guide.md',
      '/video/segment.ts',
      '/main.tsx',
    ]) {
      expect(skipsWorker(path), path).toBe(false);
    }
  });

  it.each(['/:slug', '/*', '/:path{.+}', '/[id].json', '/~[user]', 'docs'])(
    'keeps every directory on the worker for %s',
    (claim) => {
      expect(resolveDevSourceRoutingExclusions(['src'], ['/docs', claim])).toEqual([]);
    },
  );
});

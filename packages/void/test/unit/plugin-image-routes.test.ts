import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConfigEnv, Plugin, ResolvedConfig, UserConfig } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ImagePluginApi } from '../../src/plugin-image.ts';
import { getHookHandler } from '../helpers/vite-hooks.ts';

type MockCloudflarePlugin = Omit<Plugin, 'api'> & {
  api: { pluginConfig: { config: (resolved: Record<string, unknown>) => Record<string, unknown> } };
};

vi.mock('../../src/plugin-cloudflare.ts', () => import('../helpers/cloudflare-vite-plugin.ts'));

const tempDirs: Array<string> = [];

const IMAGE_COMPONENT = `
import { Image } from "@void/react";

export function Hero() {
  return <Image src="/hero.png" alt="" width={640} height={320} />;
}
`;

const SERVE: ConfigEnv = { command: 'serve', mode: 'development' };
const BUILD: ConfigEnv = { command: 'build', mode: 'production' };

function createProjectRoot(
  voidConfig: Record<string, unknown> = {},
  sources: Record<string, string> = { 'src/components/Hero.tsx': IMAGE_COMPONENT },
): string {
  const root = mkdtempSync(join(tmpdir(), 'void-image-routes-'));
  tempDirs.push(root);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  writeFileSync(
    join(root, 'void.json'),
    JSON.stringify({ worker: { compatibility_date: '2026-02-24' }, ...voidConfig }),
  );
  mkdirSync(join(root, 'routes/api'), { recursive: true });
  writeFileSync(join(root, 'routes/api/health.ts'), 'export const GET = () => Response.json({});');
  for (const [file, code] of Object.entries(sources)) {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), code);
  }
  return root;
}

async function createPlugins(root: string): Promise<Array<Plugin>> {
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  const { voidPlugin } = await import('../../src/index.ts');
  return voidPlugin();
}

function findPlugin(plugins: Array<Plugin>, name: string): Plugin {
  const plugin = plugins.find((entry) => entry.name === name);
  if (!plugin) {
    throw new Error(`Expected plugin ${name}.`);
  }
  return plugin;
}

/** Run the config hooks in Vite's order (`enforce: 'pre'` first). */
function runConfigHooks(plugins: Array<Plugin>, env: ConfigEnv): void {
  const ordered = [
    ...plugins.filter((plugin) => plugin.enforce === 'pre'),
    ...plugins.filter((plugin) => plugin.enforce === undefined),
  ];
  for (const plugin of ordered) {
    if (plugin.name === 'void:env-schema' || !plugin.config) {
      continue;
    }
    (getHookHandler(plugin.config) as (config: UserConfig, env: ConfigEnv) => unknown).call(
      {},
      {},
      env,
    );
  }
}

/** Compile the route table and worker entry through the routing plugin's hooks. */
async function compileRoutes(root: string, plugins: Array<Plugin>, env: ConfigEnv) {
  runConfigHooks(plugins, env);
  const routing = findPlugin(plugins, 'void:routing');
  getHookHandler<(config: ResolvedConfig) => void>(routing.configResolved)({
    build: { assetsDir: 'assets' },
    command: env.command,
    mode: env.mode,
    plugins: [],
    publicDir: '',
  } as unknown as ResolvedConfig);
  await (getHookHandler(routing.buildStart) as () => Promise<void>).call({
    meta: { watchMode: false },
    warn() {},
  } as never);
  const routes = await (
    getHookHandler(routing.load) as (
      this: { environment: { name: string } },
      id: string,
    ) => Promise<string>
  ).call({ environment: { name: 'void_worker' } }, 'virtual:void-routes');
  // Node targets write `.void/app.ts` instead of a Worker entry.
  const entryPath = join(root, '.void', 'entry.ts');
  const entry = existsSync(entryPath) ? readFileSync(entryPath, 'utf8') : '';
  return { routes, entry };
}

function resolveAssets(plugins: Array<Plugin>, env: ConfigEnv) {
  const envPlugin = findPlugin(plugins, 'void:env');
  getHookHandler<(config: UserConfig, env: ConfigEnv) => void>(envPlugin.config)({}, env);
  const cloudflarePlugin = plugins.find(
    (plugin): plugin is MockCloudflarePlugin => plugin.name === 'mock:cloudflare',
  )!;
  return cloudflarePlugin.api.pluginConfig.config({}).assets as {
    run_worker_first?: Array<string>;
  };
}

function imageApi(plugins: Array<Plugin>): ImagePluginApi {
  return findPlugin(plugins, 'void:image').api as ImagePluginApi;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
  vi.resetModules();
  vi.unstubAllEnvs();
});

const ENDPOINT = 'image: __createImageEndpoint(';
const WORKER_FIRST = ['/api', '/api/*', '/__void', '/__void/*'];

describe('voidPlugin image optimizer wiring', () => {
  it.each([
    ['dev', SERVE],
    ['build', BUILD],
  ] as const)('serves the endpoint from the Worker entry for Image (%s)', async (_name, env) => {
    const root = createProjectRoot();
    const plugins = await createPlugins(root);
    const { routes, entry } = await compileRoutes(root, plugins, env);

    expect(entry).toContain(`${ENDPOINT}{"config":{`);
    expect(entry).toContain('"path":"/_void/image"');
    expect(routes).not.toContain('/_void/image');
    expect(imageApi(plugins).getConfig()?.dev).toBe(env.command === 'serve');
    // Endpoint errors stay errors instead of becoming the SPA shell.
    expect(resolveAssets(plugins, env).run_worker_first).toEqual([...WORKER_FIRST, '/_void/image']);
  });

  it('generates the same entry, route table and asset rules without Image', async () => {
    vi.stubEnv('VOID_DEPLOY_PROJECT_ID', '');
    const withoutImage = createProjectRoot({}, {});
    const optedOut = createProjectRoot({ image: { unoptimized: true } });
    const outputs = [];
    for (const root of [withoutImage, optedOut]) {
      const plugins = await createPlugins(root);
      const { routes, entry } = await compileRoutes(root, plugins, BUILD);
      const normalize = (code: string) =>
        code.replaceAll(root, '<root>').replaceAll(/"[0-9a-f-]{36}"/g, '"<id>"');
      outputs.push({
        routes: normalize(routes),
        entry: normalize(entry),
        workerFirst: resolveAssets(plugins, BUILD).run_worker_first,
      });
      vi.restoreAllMocks();
      vi.resetModules();
    }
    expect(outputs[0].entry).not.toContain('Image');
    expect(outputs[0].workerFirst).toEqual(WORKER_FIRST);
    expect(outputs[1]).toEqual(outputs[0]);
  });

  it('mounts an absolute image.path at its pathname', async () => {
    const root = createProjectRoot({ image: { path: 'https://cdn.example.com/_next/image' } });
    const plugins = await createPlugins(root);
    const { entry } = await compileRoutes(root, plugins, BUILD);

    expect(entry).toContain('"path":"/_next/image"');
    expect(imageApi(plugins).getConfig()?.path).toBe('https://cdn.example.com/_next/image');
    expect(resolveAssets(plugins, BUILD).run_worker_first).toContain('/_next/image');
  });

  it('mounts the endpoint for inference.bindings.images without detected usage', async () => {
    const root = createProjectRoot({ inference: { bindings: { images: true } } }, {});
    const { entry } = await compileRoutes(root, await createPlugins(root), BUILD);
    expect(entry).toContain(ENDPOINT);
  });

  it('opens a named cache in Void Platform builds', async () => {
    vi.stubEnv('VOID_DEPLOY_PROJECT_ID', 'proj_1');
    const root = createProjectRoot();
    const { entry } = await compileRoutes(root, await createPlugins(root), BUILD);
    expect(entry).toContain('"cacheName":"void:image"');
  });

  it('registers the image plugin for Void apps only', async () => {
    expect((await createPlugins(createProjectRoot())).map((plugin) => plugin.name)).toContain(
      'void:image',
    );
    vi.restoreAllMocks();
    const framework = createProjectRoot();
    writeFileSync(
      join(framework, 'package.json'),
      JSON.stringify({ type: 'module', dependencies: { vinext: '^0.0.5', react: '^19.0.0' } }),
    );
    expect((await createPlugins(framework)).map((plugin) => plugin.name)).not.toContain(
      'void:image',
    );
  });

  it('reports invalid loader combinations as config errors', async () => {
    const root = createProjectRoot({ image: { loader: 'cloudflare', loaderFile: './loader.ts' } });
    writeFileSync(join(root, 'loader.ts'), 'export default ({ src }) => src;\n');
    const plugins = await createPlugins(root);
    expect(() => runConfigHooks(plugins, BUILD)).toThrow(
      'config: Invalid "image" in void.json. Specified image.loader property (cloudflare) cannot be used with image.loaderFile property.',
    );
  });
});

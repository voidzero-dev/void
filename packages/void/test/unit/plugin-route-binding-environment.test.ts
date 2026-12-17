import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConfigEnv, UserConfig } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

type MockCloudflareConfig = {
  config: (resolved: Record<string, unknown>) => Record<string, unknown>;
};

vi.mock('../../src/plugin-cloudflare.ts', () => import('../helpers/cloudflare-vite-plugin.ts'));

// Binding inference must not consult a developer's system keychain.
vi.mock('../../src/cli/auth.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/cli/auth.ts')>()),
  getToken: () => null,
}));

const roots: Array<string> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

async function createProject(ext: string, sourceDir = ''): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-route-binding-env-'));
  roots.push(root);
  await mkdir(join(root, sourceDir, 'routes', 'api'), { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  await writeFile(
    join(root, 'void.json'),
    JSON.stringify({
      sourceDir: sourceDir || undefined,
      worker: { compatibility_date: '2026-02-24' },
    }),
  );
  await writeFile(
    join(root, sourceDir, 'routes', 'api', `debug.dev.${ext}`),
    `import { db } from 'void/db';
import { kv } from 'void/kv';
import { storage } from 'void/storage';
import { ai } from 'void/ai';
export const GET = () => ({ db, kv, storage, ai });`,
  );
  return root;
}

async function generatedBindings(
  root: string,
  environment: ConfigEnv,
): Promise<Record<string, unknown>> {
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  const { voidPlugin } = await import('../../src/index.ts');
  const plugins = voidPlugin();
  const envPlugin = plugins.find((plugin) => plugin.name === 'void:env');
  const envHook = envPlugin?.config;
  // oxlint-disable-next-line typescript/no-unnecessary-type-assertion -- This synchronous fixture hook is called without a Vite plugin context.
  const configure = (typeof envHook === 'function' ? envHook : envHook?.handler) as
    | ((config: UserConfig, environment: ConfigEnv) => void)
    | undefined;
  if (!configure) {
    throw new Error('Expected Void environment plugin.');
  }
  configure({}, environment);
  const cloudflarePlugin = plugins.find((plugin) => plugin.name === 'mock:cloudflare');
  if (!cloudflarePlugin) {
    throw new Error('Expected mocked Cloudflare plugin.');
  }
  return (cloudflarePlugin.api as { pluginConfig: MockCloudflareConfig }).pluginConfig.config({});
}

describe('environment-specific route binding inference', () => {
  it.each([
    { ext: 'tsx', sourceDir: '' },
    { ext: 'jsx', sourceDir: 'src' },
  ])(
    'emits .well-known and helper bindings in .$ext under sourceDir=$sourceDir',
    async ({ ext, sourceDir }) => {
      const root = await createProject(ext, sourceDir);
      const routesDir = join(root, sourceDir, 'routes');
      await rm(join(routesDir, 'api', `debug.dev.${ext}`));
      await mkdir(join(routesDir, '.well-known'));
      await mkdir(join(routesDir, '_components'));
      await writeFile(
        join(routesDir, '.well-known', `status.prod.${ext}`),
        "import { kv } from 'void/kv'; export const GET = () => <p>{kv.get('status')}</p>;",
      );
      await writeFile(
        join(routesDir, '_components', `Toolbar.prod.${ext}`),
        "import { storage } from 'void/storage'; export const Toolbar = () => <p>Toolbar</p>;",
      );

      const development = await generatedBindings(root, { command: 'serve', mode: 'development' });
      expect(development.kv_namespaces).toBeUndefined();
      expect(development.r2_buckets).toBeDefined();
      const production = await generatedBindings(root, { command: 'build', mode: 'production' });
      expect(production.kv_namespaces).toBeDefined();
      expect(production.r2_buckets).toBeDefined();
    },
  );

  it.each(['tsx', 'jsx'])(
    'emits JSX WebSocket bindings only in the selected environment for .ws.%s',
    async (ext) => {
      const root = await createProject(ext);
      await rm(join(root, 'routes', 'api', `debug.dev.${ext}`));
      await writeFile(
        join(root, 'routes', 'api', `debug.dev.ws.${ext}`),
        `import { kv } from 'void/kv';
import { defineWebSocket } from 'void/ws';
export default defineWebSocket({ onMessage() { return <p>{kv.get('debug')}</p>; } });`,
      );

      const production = await generatedBindings(root, { command: 'build', mode: 'production' });
      expect(production.kv_namespaces).toBeUndefined();
      expect(production.durable_objects).toBeUndefined();

      const development = await generatedBindings(root, { command: 'serve', mode: 'development' });
      expect(development.kv_namespaces).toBeDefined();
      expect(development.durable_objects).toEqual({
        bindings: [{ name: 'ApiDebugWs', class_name: 'ApiDebugWs' }],
      });
    },
  );

  it.each(['ts', 'tsx', 'jsx'])(
    'does not emit production bindings for a dev .%s route',
    async (ext) => {
      const root = await createProject(ext);
      const config = await generatedBindings(root, { command: 'build', mode: 'production' });

      expect(config.d1_databases).toBeUndefined();
      expect(config.kv_namespaces).toBeUndefined();
      expect(config.r2_buckets).toBeUndefined();
      expect(config.ai).toBeUndefined();
    },
  );

  it.each(['ts', 'tsx', 'jsx'])(
    'keeps the same bindings when serving the dev .%s route',
    async (ext) => {
      const root = await createProject(ext);
      const config = await generatedBindings(root, { command: 'serve', mode: 'development' });

      expect(config.d1_databases).toBeDefined();
      expect(config.kv_namespaces).toBeDefined();
      expect(config.r2_buckets).toBeDefined();
    },
  );

  it.each(['ts', 'tsx', 'jsx'])(
    'does not emit container or live bindings from a dev .%s route',
    async (ext) => {
      const root = await createProject(ext);
      await writeFile(
        join(root, 'routes', 'api', `debug.dev.${ext}`),
        "import { getSandbox } from 'void/sandbox'; import { defineLiveStream } from 'void/live'; export const GET = () => ({ getSandbox, defineLiveStream });",
      );

      const config = await generatedBindings(root, { command: 'build', mode: 'production' });
      expect(config.containers).toBeUndefined();
      expect(config.durable_objects).toBeUndefined();
    },
  );
});

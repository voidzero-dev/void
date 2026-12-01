import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConfigEnv, UserConfig } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { getHookHandler } from '../helpers/vite-hooks.ts';

vi.mock('../../src/plugin-cloudflare.ts', () => import('../helpers/cloudflare-vite-plugin.ts'));

const roots: Array<string> = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function createProject(
  config: Record<string, unknown> = {},
  dependencies: Record<string, string> = {},
): string {
  const root = mkdtempSync(join(tmpdir(), 'void-dev-cors-'));
  roots.push(root);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', dependencies }));
  writeFileSync(
    join(root, 'void.json'),
    JSON.stringify({ worker: { compatibility_date: '2026-02-24' }, ...config }),
  );
  mkdirSync(join(root, 'routes', 'api'), { recursive: true });
  writeFileSync(join(root, 'routes', 'api', 'hello.ts'), 'export const GET = () => ({});');
  return root;
}

async function envConfig(root: string, userConfig: UserConfig, env: ConfigEnv) {
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  const { voidPlugin } = await import('../../src/index.ts');
  const envPlugin = voidPlugin().find((plugin) => plugin.name === 'void:env');
  const config = getHookHandler<(config: UserConfig, env: ConfigEnv) => unknown>(envPlugin?.config);
  return config(userConfig, env);
}

const dev: ConfigEnv = { command: 'serve', mode: 'development' };
const preview: ConfigEnv = { command: 'serve', mode: 'production', isPreview: true };

describe("Vite's CORS middleware in dev and preview", () => {
  it.each([
    ['a Cloudflare app in dev', {}, dev],
    ['a Cloudflare app in preview', {}, preview],
    ['a Node app in dev', { target: 'node' }, dev],
    ['a Node app in preview', { target: 'node' }, preview],
  ] as const)('is turned off for %s', async (_, config, env) => {
    const result = await envConfig(createProject(config), {}, env);
    expect(result).toMatchObject({ server: { cors: false } });
    // Preview falls back to `server.cors`, so a `preview.cors` from the config still applies.
    expect(result).not.toHaveProperty('preview');
  });

  it.each([true, { origin: 'https://example.com' }])(
    'is left to the config when it sets server.cors to %j',
    async (cors) => {
      const result = await envConfig(createProject(), { server: { cors } }, dev);
      expect(result).not.toHaveProperty('server.cors');
    },
  );

  it('keeps its default in a framework app', async () => {
    const root = createProject({}, { vinext: '^0.0.5', react: '^19.0.0' });
    const result = await envConfig(root, {}, dev);
    expect(result).not.toHaveProperty('server.cors');
  });
});

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ConfigEnv, Plugin, UserConfig } from 'vite';
import { vi } from 'vite-plus/test';
import { getHookHandler } from './vite-hooks.ts';

// The Cloudflare plugin defu-merges the returned patch over `resolved`, so a key
// can only be removed by mutating `resolved`.
type MockCloudflarePlugin = Omit<Plugin, 'api'> & {
  api: {
    pluginConfig: { config: (resolved: Record<string, unknown>) => Record<string, unknown> };
  };
};

export const SERVE: ConfigEnv = { command: 'serve', mode: 'development' };
export const BUILD: ConfigEnv = { command: 'build', mode: 'production' };

const tempDirs: Array<string> = [];

/** Writes an app with the given `void.json` settings and source files to a temp directory. */
export function createVoidProject(
  voidConfig: Record<string, unknown>,
  files: Record<string, string>,
): string {
  const root = mkdtempSync(join(tmpdir(), 'void-plugin-config-'));
  tempDirs.push(root);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  writeFileSync(
    join(root, 'void.json'),
    JSON.stringify({ worker: { compatibility_date: '2026-02-24' }, ...voidConfig }),
  );
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

/** Removes projects from {@link createVoidProject}; call it from `afterEach`. */
export function removeVoidProjects(): void {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Runs the real `voidPlugin()` and returns the Worker config patch it gives the
 * Cloudflare plugin. The calling test file must mock `src/plugin-cloudflare.ts`
 * with `test/helpers/cloudflare-vite-plugin.ts`.
 */
export async function resolveCloudflareConfig(
  root: string,
  resolved: Record<string, unknown>,
  configEnv: ConfigEnv,
): Promise<Record<string, unknown>> {
  vi.spyOn(process, 'cwd').mockReturnValue(root);

  const { voidPlugin } = await import('../../src/index.ts');
  const plugins = voidPlugin();

  const envPlugin = plugins.find((plugin) => plugin.name === 'void:env');
  const config = getHookHandler<(config: UserConfig, env: ConfigEnv) => void>(envPlugin?.config);
  config({}, configEnv);

  const cloudflarePlugin = plugins.find(
    (plugin): plugin is MockCloudflarePlugin => plugin.name === 'mock:cloudflare',
  );
  if (!cloudflarePlugin) {
    throw new Error('Expected mocked Cloudflare plugin.');
  }

  return cloudflarePlugin.api.pluginConfig.config(resolved);
}

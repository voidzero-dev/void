import { resolve } from 'node:path';
import { toSlash } from 'pathslash';
import type { ConfigEnv, Plugin, UserConfig } from 'vite';
import { describe, expect, it } from 'vite-plus/test';
import { cloudflare } from '../../src/plugin-cloudflare.ts';
import { getHookHandler } from '../helpers/vite-hooks.ts';

const SERVE: ConfigEnv = { command: 'serve', mode: 'development', isPreview: false };
const BUILD: ConfigEnv = { command: 'build', mode: 'production' };
const PREVIEW: ConfigEnv = { command: 'serve', mode: 'production', isPreview: true };
const VITEST: UserConfig = { plugins: [{ name: 'vitest' }] };

/** Whether Vite keeps the plugin for this command, as its `apply` decides. */
function applies(plugin: Plugin, environment: ConfigEnv, config: UserConfig = {}): boolean {
  const { apply } = plugin;
  return typeof apply === 'function'
    ? apply(config, environment)
    : apply === undefined || apply === environment.command;
}

function plugins(preview?: boolean): Array<Plugin> {
  return cloudflare({
    config: () => ({}),
    viteEnvironment: { name: 'ssr' },
    ...(preview !== undefined && { preview }),
  });
}

describe('cloudflare({ preview: false })', () => {
  it('leaves every plugin out of vite preview, so another plugin serves the build', () => {
    for (const plugin of plugins(false)) {
      expect(applies(plugin, PREVIEW), plugin.name).toBe(false);
    }
  });

  it('keeps each plugin where it applied before in dev, a build and Vitest', () => {
    const before = plugins();
    const after = plugins(false);
    expect(after.map(({ name }) => name)).toEqual(before.map(({ name }) => name));
    for (const [environment, config] of [
      [SERVE, {}],
      [BUILD, {}],
      [SERVE, VITEST],
    ] as const) {
      expect(after.map((plugin) => applies(plugin, environment, config))).toEqual(
        before.map((plugin) => applies(plugin, environment, config)),
      );
    }
    expect(after.some((plugin) => applies(plugin, SERVE))).toBe(true);
    expect(after.some((plugin) => applies(plugin, SERVE, VITEST))).toBe(false);
  });

  it('is not the default: the Cloudflare plugin serves vite preview', () => {
    const names = plugins()
      .filter((plugin) => applies(plugin, PREVIEW))
      .map(({ name }) => name);
    expect(names).toEqual(
      expect.arrayContaining(['vite-plugin-cloudflare', 'void:cloudflare-preview-cleanup']),
    );
  });
});

describe('cloudflare({ onOutputDirectories })', () => {
  /** What the plugin reports for a Vite config, once every plugin has added to it. */
  function outputDirectories(config: UserConfig): Record<string, string> {
    const reported: Array<Record<string, string>> = [];
    const directories = cloudflare({
      config: () => ({}),
      viteEnvironment: { name: 'void_worker' },
      onOutputDirectories: (map) => reported.push(Object.fromEntries(map)),
    }).find(({ name }) => name === 'void:cloudflare-output-directories');
    // A `config` hook: Vite calls it before it resolves the config, so before any build.
    expect(directories?.enforce).toBe('post');
    getHookHandler<(config: UserConfig) => void>(
      directories?.config as ((config: UserConfig) => void) | undefined,
    )(config);
    expect(reported).toHaveLength(1);
    return reported[0];
  }

  it('reports the directory that a build empties and fills for each environment', () => {
    expect(outputDirectories({})).toEqual({
      void_worker: toSlash(resolve('dist/void_worker')),
      client: toSlash(resolve('dist/client')),
    });
    expect(
      outputDirectories({
        build: { outDir: 'out' },
        environments: { void_worker: { build: { outDir: '.void/workerd/worker' } } },
      }),
    ).toEqual({
      void_worker: toSlash(resolve('.void/workerd/worker')),
      client: toSlash(resolve('out/client')),
    });
  });
});

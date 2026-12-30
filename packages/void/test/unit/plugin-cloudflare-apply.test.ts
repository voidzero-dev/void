import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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

describe('cloudflare({ onDevConfig })', () => {
  type Reported = { config: Record<string, unknown>; declared: Record<string, unknown> };

  /** What the plugin reports for an app whose own Cloudflare config is `own`. */
  async function devConfigs(
    own: Record<string, unknown>,
    environment: ConfigEnv,
  ): Promise<Array<Reported>> {
    const directory = await mkdtemp(join(tmpdir(), 'void-cloudflare-dev-config-'));
    try {
      const configPath = join(directory, 'wrangler.jsonc');
      await writeFile(configPath, JSON.stringify(own));
      const reported: Array<Reported> = [];
      const bridge = cloudflare({
        configPath,
        // As Void's callback does: it adds a binding, and takes one out of the config it gets.
        config(resolved) {
          delete (resolved as Record<string, unknown>).send_email;
          return { kv_namespaces: [{ binding: 'KV', id: 'local' }] };
        },
        viteEnvironment: { name: 'void_worker' },
        onDevConfig: (config, declared) => reported.push({ config, declared }),
      }).find(({ name }) => name === 'void:cloudflare-config');
      getHookHandler<(config: UserConfig, environment: ConfigEnv) => void>(bridge?.config)(
        {},
        environment,
      );
      return reported;
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  const own = {
    name: 'app',
    compatibility_date: '2026-03-24',
    send_email: [{ name: 'SEND_EMAIL' }],
    kv_namespaces: [{ binding: 'CACHE', id: 'cache-id' }],
  };

  it('reports the Worker config of the dev server, and the config of the app from before the callback changed it', async () => {
    expect(await devConfigs(own, SERVE)).toEqual([
      {
        config: {
          name: 'app',
          compatibility_date: '2026-03-24',
          kv_namespaces: [
            { binding: 'KV', id: 'local' },
            { binding: 'CACHE', id: 'cache-id' },
          ],
        },
        declared: own,
      },
    ]);
  });

  it('reports nothing for a build, whose config is checked when it is written', async () => {
    expect(await devConfigs(own, BUILD)).toEqual([]);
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

import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import {
  getRootConfigPath,
  getWorkerConfigPath,
  readBuildOutput,
} from '@cloudflare/build-output-utils';
import type { CloudflareConfig } from '@cloudflare/vite-plugin';
import { dirname, join, resolve } from 'pathslash';
import type { Plugin } from 'vite';
import {
  addLocalQueueProducers,
  applyLocalD1PreviewIds,
  restoreLocalD1Binding,
} from './plugin-cloudflare-config.ts';
import type { D1PreviewIds, LocalQueueProducers } from './plugin-cloudflare-config.ts';
import { writeFileAtomic } from './shared/atomic-write.ts';
import { loadLocalEnv } from './shared/env.ts';

export const D1_PREVIEW_FILE = 'void-d1-preview.json';

/** Give preview local bindings without changing the deployable build or storing their values. */
export function withLocalPreviewBindings(
  plugins: Array<Plugin>,
  root: string,
  d1BindingName: string,
  shouldBindAuthSecret: () => boolean,
  localQueueProducers?: LocalQueueProducers,
  readBuildOutputCopy?: (directory: string) => Promise<void>,
): Array<Plugin> {
  let directory: string | undefined;
  const cleanup = () => {
    if (directory) {
      rmSync(directory, { recursive: true, force: true });
      directory = undefined;
    }
    process.removeListener('exit', cleanup);
  };
  // Only the entry plugin reads Build Output during config resolution. Its other
  // hooks and the remaining plugins continue to see the application's real root.
  const entry = plugins.find((plugin) => plugin.name === 'vite-plugin-cloudflare');
  if (!entry?.config) {
    throw new Error('The Cloudflare plugin no longer exposes its configuration hook.');
  }
  const hook = typeof entry.config === 'function' ? entry.config : entry.config.handler;
  entry.config = async function (config, environment) {
    if (!environment.isPreview) {
      return hook.call(this, config, environment);
    }
    cleanup();
    const parent = join(root, '.void');
    mkdirSync(parent, { recursive: true });
    directory = mkdtempSync(join(parent, 'preview-'));
    process.once('exit', cleanup);
    try {
      const output = dirname(getRootConfigPath(resolve(config.root ?? root)));
      cpSync(output, dirname(getRootConfigPath(directory)), { recursive: true });
      await readBuildOutputCopy?.(directory);
      const d1Overrides = join(output, D1_PREVIEW_FILE);
      if (existsSync(d1Overrides)) {
        const ids = new Map(
          JSON.parse(readFileSync(d1Overrides, 'utf8')) as Array<[string, D1PreviewIds]>,
        );
        const { workers } = await readBuildOutput(directory);
        for (const { config, configPath } of Object.values(workers)) {
          const overrides = config.name && ids.get(config.name);
          if (overrides) {
            applyLocalD1PreviewIds(config, overrides);
            writeFileAtomic(configPath, JSON.stringify(config));
          }
        }
      }
      const path = getWorkerConfigPath(directory);
      const worker = JSON.parse(readFileSync(path, 'utf8')) as Pick<
        CloudflareConfig['worker'],
        'env'
      >;
      worker.env ??= {};
      const inlineBindingTypes = new Set<unknown>(['text', 'json', 'secret']);
      for (const name of Object.keys(loadLocalEnv(root))) {
        const binding = worker.env[name];
        if (!binding || inlineBindingTypes.has(binding.type)) {
          worker.env[name] = { type: 'secret' };
        }
      }
      if (
        shouldBindAuthSecret() &&
        process.env.BETTER_AUTH_SECRET &&
        worker.env.BETTER_AUTH_SECRET === undefined
      ) {
        worker.env.BETTER_AUTH_SECRET = { type: 'secret' };
      }
      restoreLocalD1Binding(worker, d1BindingName);
      addLocalQueueProducers(worker, localQueueProducers);
      writeFileAtomic(path, JSON.stringify(worker));
      // The upstream preview resolves declared secrets from this env directory.
      // A private artifact copy isolates local-only declarations from deployment
      // and from other previews, including when the original build had no .env.
      return await hook.call(this, { ...config, root: directory, envDir: root }, environment);
    } catch (error) {
      cleanup();
      throw error;
    }
  };
  return [
    ...plugins,
    {
      name: 'void:cloudflare-preview-cleanup',
      configurePreviewServer(server) {
        server.httpServer.once('close', cleanup);
      },
    },
  ];
}

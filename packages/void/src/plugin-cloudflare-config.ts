import { existsSync, readFileSync } from 'node:fs';
import { bindings, convertToWranglerConfig } from '@cloudflare/config';
import type { CloudflareConfig, PluginConfig } from '@cloudflare/vite-plugin';
import { resolve, dirname, basename, join } from 'pathslash';
import { parse as parseToml } from 'smol-toml';
import { migrateBuiltWranglerConfig } from './cli/cf-config-migrate.ts';
import { readGeneratedWranglerConfigFile } from './cli/generated-wrangler-config.ts';
import { voidWarn } from './log.ts';
import type { QueueDefinition } from './queues/scan.ts';
import { DEFAULT_WORKER_COMPAT_DATE } from './shared/browser-compat.ts';

/** Void keeps its Wrangler-shaped public options independently of the upstream plugin. */
export type WorkerConfig = ReturnType<typeof convertToWranglerConfig>;
export type WorkerConfigFields = Record<string, unknown>;

export type LocalQueueProducers = () => {
  queues: ReadonlyArray<Pick<QueueDefinition, 'filePath' | 'name' | 'bindingName'>>;
  reserved: ReadonlyArray<string>;
};

export function addLocalQueueProducers(
  worker: Pick<CloudflareConfig['worker'], 'env'>,
  read: LocalQueueProducers | undefined,
  warn: (message: string) => void = voidWarn,
): Array<string> | undefined {
  // A framework can open a dev or preview server while building its pages.
  if (!read || process.env.CLOUDFLARE_VITE_BUILD === 'true') {
    return;
  }
  const { queues, reserved } = read();
  if (queues.length === 0) {
    return;
  }
  const taken = new Set(reserved);
  const byBinding = new Map<string, Array<(typeof queues)[number]>>();
  for (const queue of queues) {
    const group = byBinding.get(queue.bindingName) ?? [];
    group.push(queue);
    byBinding.set(queue.bindingName, group);
  }
  let added: Array<string> | undefined;
  for (const [binding, group] of byBinding) {
    if (group.length > 1) {
      const files = group.map(({ filePath }) => filePath).join(', ');
      warn(
        `Queue files ${files} share binding ${binding}. Void skips inference for this binding. Rename the conflicting files so each queue has a distinct binding.`,
      );
      continue;
    }
    if (!taken.has(binding) && !Object.hasOwn(worker.env ?? {}, binding)) {
      (worker.env ??= {})[binding] = bindings.queue({ name: group[0].name });
      (added ??= []).push(binding);
    }
  }
  return added;
}

type AuxiliaryConfig =
  | Partial<WorkerConfig>
  | ((
      config: WorkerConfig,
      context: { entryWorkerConfig: WorkerConfig },
    ) => Partial<WorkerConfig> | void);
export type AuxiliaryWorkerConfig = (
  | { configPath: string; config?: AuxiliaryConfig }
  | { configPath?: string; config: AuxiliaryConfig }
) & {
  viteEnvironment?: PluginConfig['viteEnvironment'];
  devOnly?: boolean | (() => boolean);
};

/** Match the old plugin's patch semantics, including its array concatenation. */
// oxlint-disable-next-line quality/no-object-parameters -- The merge preserves the provider's enumerable configuration fields.
export function mergeCloudflareConfig(patch: object, fallback: object): WorkerConfigFields {
  // oxlint-disable-next-line quality/no-known-value-widening -- The merge preserves arbitrary fallback keys and adds arbitrary patch keys.
  const result: WorkerConfigFields = { ...fallback };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) {
      continue;
    }
    const previous = result[key];
    result[key] =
      Array.isArray(value) && Array.isArray(previous)
        ? [...(value as Array<unknown>), ...(previous as Array<unknown>)]
        : value &&
            previous &&
            typeof value === 'object' &&
            typeof previous === 'object' &&
            !Array.isArray(value) &&
            !Array.isArray(previous)
          ? mergeCloudflareConfig(value as Record<string, unknown>, previous)
          : value;
  }
  // oxlint-disable-next-line quality/no-known-value-widening -- The merged fields are interpreted by the Cloudflare config adapter.
  return result;
}

/** The Worker name a Void app gets when its config does not set one: its package or directory name. */
export function defaultCloudflareWorkerName(root: string): string {
  const packagePath = join(root, 'package.json');
  const packageName = existsSync(packagePath)
    ? (JSON.parse(readFileSync(packagePath, 'utf8')) as { name?: unknown }).name
    : undefined;
  return (
    String(packageName ?? basename(root))
      .replaceAll('_', '-')
      .replaceAll(/[^a-z0-9- ]/g, '-')
      .replaceAll(/^(-+)|(-+)$/g, '')
      .slice(0, 63) || 'my-worker'
  );
}

/** Translate Void's Wrangler-shaped settings to the configuration that the Cloudflare plugin takes. */
export function toNativeCloudflareConfig(
  raw: WorkerConfig,
  root: string,
  command: 'build' | 'serve' = 'build',
): CloudflareConfig {
  const name = defaultCloudflareWorkerName(root);
  const { env, vars, ...base } = raw;
  const selected = process.env.CLOUDFLARE_ENV ? env?.[process.env.CLOUDFLARE_ENV] : undefined;
  const values = selected ? selected.vars : vars;
  // Wrangler environments are selected explicitly, independently of Vite's mode.
  // Give the codemod distinct mode names so `env.production` cannot accidentally
  // replace the top-level configuration during an ordinary production build.
  const environments =
    env &&
    Object.fromEntries(
      Object.entries(env).map(([name, { vars: _vars, ...config }]) => [
        `void-environment-${name}`,
        config,
      ]),
    );
  const config = migrateBuiltWranglerConfig(
    {
      name,
      compatibility_date: DEFAULT_WORKER_COMPAT_DATE,
      ...base,
      ...(environments && process.env.CLOUDFLARE_ENV ? { env: environments } : {}),
    },
    process.env.CLOUDFLARE_ENV
      ? `void-environment-${process.env.CLOUDFLARE_ENV}`
      : 'void-top-level',
  );
  if (!config.worker) {
    throw new Error('Void requires a Cloudflare Worker configuration.');
  }
  // `vars` was left out of the translation above; add the values here.
  for (const [name, value] of Object.entries(values ?? {})) {
    config.worker.env ??= {};
    // Local env values supply required secrets in dev. Builds and deploys still
    // reject every collision, and local vars must never replace resource bindings.
    if (
      Object.hasOwn(config.worker.env, name) &&
      (command !== 'serve' || config.worker.env[name].type !== 'secret')
    ) {
      throw new Error(`Worker var ${name} conflicts with a Cloudflare binding of the same name.`);
    }
    config.worker.env[name] =
      typeof value === 'string' ? { type: 'text', value } : { type: 'json', value };
  }
  const main = selected?.main ?? raw.main;
  if (main) {
    config.worker.entrypoint = main.startsWith('virtual:') ? main : resolve(root, main);
  }
  return { ...config, worker: config.worker };
}

/**
 * Give the dev server the same local D1 database as `void db` commands. Like Wrangler, they
 * use a binding's `preview_database_id` locally; the deployable config keeps `database_id`.
 * The first settings that declare a binding decide its local ID, so a selected environment
 * comes before the top-level settings.
 */
export function applyLocalD1PreviewIds(
  worker: Pick<CloudflareConfig['worker'], 'env'>,
  settings: ReadonlyArray<{ d1_databases?: unknown } | undefined>,
): void {
  const env = worker.env;
  if (!env) {
    return;
  }
  const declared = new Set<string>();
  for (const databases of settings.map((item) => item?.d1_databases)) {
    if (!Array.isArray(databases)) {
      continue;
    }
    for (const database of databases as Array<Record<string, unknown> | null>) {
      const name = database?.binding;
      if (typeof name !== 'string' || declared.has(name)) {
        continue;
      }
      declared.add(name);
      const binding = env[name];
      const previewId = database?.preview_database_id;
      if (binding?.type === 'd1' && typeof previewId === 'string' && previewId.length > 0) {
        binding.id = previewId;
      }
    }
  }
}

/**
 * Give Container Durable Objects a regular binding in the dev server. Their unsafe
 * binding from `migrateBuiltWranglerConfig()` exists only for the Worker upload, and
 * Miniflare skips unsafe bindings without a dev plugin. Match only that generated form:
 * any other unsafe binding comes from the user's config and may name another Worker,
 * even one with a class of the same name, so it stays as written.
 */
export function restoreLocalContainerBindings(worker: CloudflareConfig['worker']): void {
  const env = worker.env;
  if (!env) {
    return;
  }
  for (const [name, binding] of Object.entries(env)) {
    if (
      binding.type !== 'unsafe:durable_object_namespace' ||
      Object.keys(binding).some((key) => !['type', 'class_name'].includes(key))
    ) {
      continue;
    }
    const className = binding.class_name as string;
    const declaration = worker.exports?.[className];
    if (declaration && 'container' in declaration) {
      env[name] = { type: 'durable-object', worker: worker.name, exportName: className };
    }
  }
}

export function nativeAuxiliaryWorkers(
  workers: Array<AuxiliaryWorkerConfig> | undefined,
  root: string,
  readLocalQueueBindings?: () => ReadonlyArray<string> | undefined,
): PluginConfig['auxiliaryWorkers'] {
  return workers?.map(({ configPath, config, ...options }) => ({
    ...options,
    config({ entryWorkerConfig }) {
      const path = configPath ? resolve(root, configPath) : undefined;
      const base = (
        path
          ? path.endsWith('.toml')
            ? parseToml(readFileSync(path, 'utf8'))
            : readGeneratedWranglerConfigFile(path)
          : {}
      ) as WorkerConfig;
      let worker = entryWorkerConfig;
      const localBindings = readLocalQueueBindings?.();
      if (localBindings && typeof config === 'function') {
        const env = { ...entryWorkerConfig.env };
        for (const name of localBindings) {
          delete env[name];
        }
        worker = { ...entryWorkerConfig, env };
      }
      const patch =
        typeof config === 'function'
          ? config(base, {
              entryWorkerConfig: convertToWranglerConfig({
                worker,
                containers: [],
              }),
            })
          : config;
      const native = toNativeCloudflareConfig(
        mergeCloudflareConfig(patch ?? {}, base),
        path ? dirname(path) : root,
      );
      return native.worker;
    },
  }));
}

import { existsSync, readFileSync } from 'node:fs';
import { bindings, convertToWranglerConfig } from '@cloudflare/config';
import type { CloudflareConfig, PluginConfig } from '@cloudflare/vite-plugin';
import type { RawConfig } from '@cloudflare/workers-utils/config';
import { resolve, dirname, basename, join } from 'pathslash';
import { parse as parseToml } from 'smol-toml';
import { migrateBuiltWranglerConfig } from './cli/cf-config-migrate.ts';
import { readGeneratedWranglerConfigFile } from './cli/generated-wrangler-config.ts';
import { voidWarn } from './log.ts';
import type { QueueDefinition } from './queues/scan.ts';
import { DEFAULT_WORKER_COMPAT_DATE } from './shared/browser-compat.ts';

/** Void keeps its Wrangler-shaped public options independently of the upstream plugin. */
export type WorkerConfig = RawConfig;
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
  | { configPath: string; config?: AuxiliaryConfig | undefined }
  | { configPath?: string | undefined; config: AuxiliaryConfig }
) & {
  viteEnvironment?: PluginConfig['viteEnvironment'];
  devOnly?: boolean | (() => boolean) | undefined;
};

/** Match the old plugin's patch semantics, including its array concatenation. */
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

// Let the Cloudflare plugin emit sandboxes that use its managed image. Only
// containers with app-supplied images need Void's deploy-time image preparation.
export function deferContainerImages(
  config: CloudflareConfig,
): NonNullable<CloudflareConfig['containers']> {
  const deferred = (config.containers ?? []).filter(
    (container) =>
      container.schedulingPolicy !== 'durable-object' || container.images !== undefined,
  );
  if (deferred.length) {
    config.containers = config.containers?.filter((container) => !deferred.includes(container));
    for (const declaration of Object.values(config.worker.exports ?? {})) {
      if (
        'container' in declaration &&
        deferred.some(({ name }) => name === declaration.container)
      ) {
        delete declaration.container;
      }
    }
  }
  return deferred;
}

export type D1PreviewIds = Array<[binding: string, id: string]>;

export function applyLocalD1PreviewIds(
  worker: Pick<CloudflareConfig['worker'], 'env'>,
  ids: D1PreviewIds,
): void {
  for (const [name, id] of ids) {
    const binding = worker.env?.[name];
    if (binding?.type === 'd1') {
      binding.id = id;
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

/**
 * Leave a Durable Object class's container out of the dev server, so it starts without building
 * the image. The class and its binding stay, and other containers are unaffected.
 */
export function removeLocalContainer(config: CloudflareConfig, className: string): void {
  const declaration = config.worker.exports?.[className];
  if (!declaration || !('container' in declaration)) {
    return;
  }
  const name = declaration.container;
  delete declaration.container;
  config.containers = config.containers?.filter((container) => container.name !== name);
}

/** Match the local migration target while leaving other D1 bindings scoped to their Worker. */
export function restoreLocalD1Binding(
  worker: Pick<CloudflareConfig['worker'], 'env'>,
  bindingName: string,
): void {
  const env = worker.env;
  const binding = env?.[bindingName];
  if (env && binding?.type === 'd1' && !binding.id) {
    env[bindingName] = { ...binding, id: bindingName };
  }
}

export function nativeAuxiliaryWorkers(
  workers: Array<AuxiliaryWorkerConfig> | undefined,
  root: string,
  readLocalQueueBindings?: () => ReadonlyArray<string> | undefined,
  d1?: {
    configure: (worker: CloudflareConfig['worker'], settings: WorkerConfig) => void;
    restoreEntryPreviewIds: (entryConfig: WorkerConfig) => void;
  },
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
      let patch: Partial<WorkerConfig> | void;
      if (typeof config === 'function') {
        let worker = entryWorkerConfig;
        const localBindings = readLocalQueueBindings?.();
        if (localBindings) {
          const env = { ...worker.env };
          for (const name of localBindings) {
            delete env[name];
          }
          worker = { ...worker, env };
        }
        const entry = convertToWranglerConfig({ worker, containers: [] });
        d1?.restoreEntryPreviewIds(entry);
        patch = config(base, { entryWorkerConfig: entry });
      } else {
        patch = config;
      }
      const settings = mergeCloudflareConfig(patch ?? {}, base);
      const native = toNativeCloudflareConfig(settings, path ? dirname(path) : root);
      d1?.configure(native.worker, settings);
      return native.worker;
    },
  }));
}

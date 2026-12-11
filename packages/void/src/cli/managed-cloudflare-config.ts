import { isRecord } from '@void/deploy-core';
import { resolveBindingNames } from '../config.ts';
import type { VoidConfig } from '../config.ts';
import { scanDurableObjectModules } from '../durable/scan.ts';
import { resolveProjectPaths } from '../project-paths.ts';
import { scanWebSocketRoutesSync } from '../router/websocket.ts';
import { isSandboxEnabled, resolveSandboxConfig } from '../sandbox/config.ts';
import { isGeneratedLiveBinding } from './wrangler.ts';

/**
 * `cloudflare` keys a Void platform deploy accounts for. Anything else in `void.config.ts`
 * `cloudflare` reaches only direct Cloudflare deploys.
 */
const MANAGED_CLOUDFLARE_KEYS = new Set([
  // Read by the managed build and manifest.
  'name',
  'main',
  'compatibility_date',
  'compatibility_flags',
  'workflows',
  'exports',
  'browser',
  // Void writes these for local development, and the platform provisions its own
  // database, KV, storage, AI, Durable Objects and sandbox containers for what the app uses.
  // Entries Void does not provide are reported one binding at a time below.
  'd1_databases',
  'kv_namespaces',
  'r2_buckets',
  'hyperdrive',
  'ai',
  'durable_objects',
  'migrations',
  'containers',
  // Local tooling only.
  '$schema',
  'dev',
]);

/** The authored entries of a binding array that name a binding in `field`. */
function bindingsOf(entries: unknown, field: 'binding' | 'name'): Array<Record<string, unknown>> {
  return Array.isArray(entries)
    ? entries.filter(
        (entry): entry is Record<string, unknown> =>
          isRecord(entry) && typeof entry[field] === 'string',
      )
    : [];
}

/** Durable Object bindings Void deploys, as `binding class` pairs. */
function voidDurableObjects(root: string, config: VoidConfig): Set<string> {
  const pairs = [
    ...scanDurableObjectModules(root),
    ...scanWebSocketRoutesSync(root, resolveProjectPaths(root, config)),
  ].map(({ bindingName, className }) => `${bindingName} ${className}`);
  if (isSandboxEnabled(config)) {
    const sandbox = resolveSandboxConfig(config, root);
    pairs.push(`${sandbox.binding} ${sandbox.className}`);
  }
  return new Set(pairs);
}

/**
 * The authored `cloudflare` settings a Void platform deploy drops, in config order. A whole
 * key reads `cloudflare.<key>`. A single binding reads `cloudflare.<key> binding <NAME>`.
 */
export function findIgnoredManagedCloudflareSettings(
  root: string,
  config: VoidConfig,
): Array<string> {
  const names = resolveBindingNames(config.inference?.bindings);
  const voidNames = new Map([
    ['d1_databases', names?.d1 ?? 'DB'],
    ['kv_namespaces', names?.kv ?? 'KV'],
    ['r2_buckets', names?.r2 ?? 'STORAGE'],
  ]);
  const ignored: Array<string> = [];
  for (const [key, value] of Object.entries(config.cloudflare ?? {})) {
    if (!MANAGED_CLOUDFLARE_KEYS.has(key)) {
      ignored.push(`cloudflare.${key}`);
      continue;
    }
    const voidName = voidNames.get(key);
    if (voidName !== undefined) {
      for (const { binding } of bindingsOf(value, 'binding')) {
        if (binding !== voidName) {
          ignored.push(`cloudflare.${key} binding ${String(binding)}`);
        }
      }
    }
    if (key === 'durable_objects' && isRecord(value)) {
      const durableObjects = bindingsOf(value.bindings, 'name');
      const deployed = durableObjects.length ? voidDurableObjects(root, config) : new Set();
      for (const entry of durableObjects) {
        const name = String(entry.name);
        const className = typeof entry.class_name === 'string' ? entry.class_name : '';
        if (
          !deployed.has(`${name} ${className}`) &&
          !isGeneratedLiveBinding({ name, class_name: className })
        ) {
          ignored.push(`cloudflare.durable_objects binding ${name}`);
        }
      }
    }
  }
  return ignored;
}

/** A warning naming the ignored settings, or `undefined` when the managed deploy honors them all. */
export function formatIgnoredManagedCloudflareWarning(
  ignored: ReadonlyArray<string>,
): string | undefined {
  if (!ignored.length) {
    return undefined;
  }
  const lines = [
    `Void platform deploys ignore ${ignored.join(', ')} in void.config.ts, so the deployed Worker gets none of those settings or bindings. They apply only to \`void deploy --platform cloudflare\`.`,
  ];
  if (ignored.includes('cloudflare.vars')) {
    lines.push('Move cloudflare.vars to worker.vars to use them on a Void platform.');
  }
  if (
    ignored.some((setting) => /^cloudflare\.(d1_databases|kv_namespaces|r2_buckets) /.test(setting))
  ) {
    lines.push(
      'A Void platform provides one D1 database, KV namespace and R2 bucket. Set inference.bindings to rename their bindings.',
    );
  }
  if (ignored.some((setting) => setting.startsWith('cloudflare.durable_objects '))) {
    lines.push('Define Durable Objects in durable-objects/ to deploy them on a Void platform.');
  }
  return lines.join('\n');
}

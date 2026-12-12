import { isRecord } from '@void/deploy-core';
import type { DeployManifest } from '@void/deploy-core';
import type { VoidConfig } from '../config.ts';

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
  'images',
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

/**
 * The authored `cloudflare` settings a Void platform deploy drops, in config order. A whole
 * key reads `cloudflare.<key>`. A single binding reads `cloudflare.<key> binding <NAME>`.
 */
export function findIgnoredManagedCloudflareSettings(
  config: VoidConfig,
  manifest: DeployManifest,
): Array<string> {
  const bindings = manifest.bindings;
  const names = new Map<string, ReadonlyArray<string>>([
    ['d1_databases', bindings.d1 ?? []],
    ['kv_namespaces', bindings.kv ?? []],
    ['r2_buckets', bindings.r2 ?? []],
    ['hyperdrive', bindings.hyperdrive ?? []],
  ]);
  const ignored: Array<string> = [];
  for (const [key, value] of Object.entries(config.cloudflare ?? {})) {
    if (!MANAGED_CLOUDFLARE_KEYS.has(key)) {
      ignored.push(`cloudflare.${key}`);
      continue;
    }
    const deployedNames = names.get(key);
    if (deployedNames) {
      for (const { binding } of bindingsOf(value, 'binding')) {
        if (!deployedNames.includes(String(binding))) {
          ignored.push(`cloudflare.${key} binding ${String(binding)}`);
        }
      }
    }
    // The platform serves AI through its proxy. The app Worker gets no native AI binding.
    if (
      (key === 'ai' || key === 'browser' || key === 'images') &&
      isRecord(value) &&
      typeof value.binding === 'string'
    ) {
      if (key === 'ai' || value.binding !== bindings[key]) {
        ignored.push(`cloudflare.${key} binding ${value.binding}`);
      }
    }
    if (key === 'durable_objects' && isRecord(value)) {
      const classes = new Map<string, string>();
      for (const entry of [
        ...(manifest.durableObjects?.bindings ?? []),
        ...(manifest.websocket?.routes ?? []),
        manifest.live,
        manifest.sandbox,
      ]) {
        if (entry) {
          classes.set(entry.bindingName ?? entry.className, entry.className);
        }
      }
      for (const { name, class_name } of bindingsOf(value.bindings, 'name')) {
        if (typeof class_name !== 'string' || classes.get(String(name)) !== class_name) {
          ignored.push(`cloudflare.durable_objects binding ${String(name)}`);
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
      'Void provisions D1, KV and R2 when enabled or inferred. Set inference.bindings to rename their bindings.',
    );
  }
  if (ignored.some((setting) => setting.startsWith('cloudflare.durable_objects '))) {
    lines.push('Define Durable Objects in durable-objects/ to deploy them on a Void platform.');
  }
  return lines.join('\n');
}

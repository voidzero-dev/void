import type { CloudflareConfig } from '../config.ts';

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

/** The authored `cloudflare` keys a Void platform deploy drops, in config order. */
export function findIgnoredManagedCloudflareKeys(
  cloudflare: CloudflareConfig | undefined,
): Array<string> {
  return Object.keys(cloudflare ?? {}).filter((key) => !MANAGED_CLOUDFLARE_KEYS.has(key));
}

/** A warning naming the ignored keys, or `undefined` when the managed deploy honors them all. */
export function formatIgnoredManagedCloudflareWarning(
  cloudflare: CloudflareConfig | undefined,
): string | undefined {
  const ignored = findIgnoredManagedCloudflareKeys(cloudflare);
  if (!ignored.length) {
    return undefined;
  }
  const names = ignored.map((key) => `cloudflare.${key}`).join(', ');
  const lines = [
    `Void platform deploys ignore ${names} in void.config.ts, so the deployed Worker gets none of those settings or bindings. They apply only to \`void deploy --platform cloudflare\`.`,
  ];
  if (ignored.includes('vars')) {
    lines.push('Move cloudflare.vars to worker.vars to use them on a Void platform.');
  }
  return lines.join('\n');
}

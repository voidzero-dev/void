import { isRecord } from '@void/deploy-core';
import type { DeployManifest } from '@void/deploy-core';
import type { VoidConfig } from '../config.ts';
import { managedCloudflareKeySupport } from './managed-cloudflare-support.ts';

export const MANAGED_CLOUDFLARE_SUPPORT_DOCS =
  'https://void.cloud/reference/cloudflare-platform-support';

/**
 * Authored `cloudflare` keys a Void platform refuses, in config order. It reads only the
 * config, so `void deploy` checks it before building.
 */
export function findRefusedManagedCloudflareKeys(config: VoidConfig): Array<string> {
  return Object.entries(config.cloudflare ?? {})
    .filter(
      ([key, value]) =>
        value !== undefined && managedCloudflareKeySupport(key).status === 'refused',
    )
    .map(([key]) => `cloudflare.${key}`);
}

/**
 * One line per authored key that only says where a direct deploy goes. A platform deploy skips
 * these keys, and each line names the platform's equivalent. Keys with nothing to say get none.
 */
export function managedCloudflareNativeOnlyNotes(config: VoidConfig): Array<string> {
  return Object.entries(config.cloudflare ?? {}).flatMap(([key, value]) => {
    const { status, note } = managedCloudflareKeySupport(key);
    return value !== undefined && status === 'native-only' && note
      ? [
          `Skipping cloudflare.${key}, which applies only to \`void deploy --platform cloudflare\`. ${note}`,
        ]
      : [];
  });
}

/** The authored entries of a binding array that name a binding in `field`. */
function bindingsOf(entries: unknown, field: string): Array<Record<string, unknown>> {
  return Array.isArray(entries)
    ? entries.filter(
        (entry): entry is Record<string, unknown> =>
          isRecord(entry) && typeof entry[field] === 'string',
      )
    : [];
}

/**
 * Entries of `per-project` and `proxied` keys that the platform does not bind for this app,
 * in config order. What the platform binds depends on the packaged app, so this reads the
 * manifest. A single binding reads `cloudflare.<key> binding <NAME>`.
 */
export function findUnprovidedManagedCloudflareBindings(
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
  const unprovided: Array<string> = [];
  for (const [key, value] of Object.entries(config.cloudflare ?? {})) {
    const deployedNames = names.get(key);
    if (deployedNames) {
      for (const { binding } of bindingsOf(value, 'binding')) {
        if (!deployedNames.includes(String(binding))) {
          unprovided.push(`cloudflare.${key} binding ${String(binding)}`);
        }
      }
    }
    if (
      (key === 'browser' || key === 'images') &&
      isRecord(value) &&
      typeof value.binding === 'string' &&
      value.binding !== bindings[key]
    ) {
      unprovided.push(`cloudflare.${key} binding ${value.binding}`);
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
          unprovided.push(`cloudflare.durable_objects binding ${String(name)}`);
        }
      }
    }
    // The platform runs only the sandbox's container.
    if (key === 'containers') {
      for (const { class_name } of bindingsOf(value, 'class_name')) {
        if (class_name !== manifest.sandbox?.className) {
          unprovided.push(`cloudflare.containers class ${String(class_name)}`);
        }
      }
    }
  }
  return unprovided;
}

/**
 * The error for `cloudflare` settings a Void platform cannot honor, or `undefined` when there
 * are none. A deploy that dropped them would leave the bindings undefined in production.
 */
export function managedCloudflareRefusal(settings: ReadonlyArray<string>): Error | undefined {
  if (!settings.length) {
    return undefined;
  }
  const lines = [
    `Void platforms don't support ${settings.join(', ')} in void.config.ts. These settings work with \`void deploy --platform cloudflare\`. Remove them to deploy to a Void platform.`,
  ];
  if (settings.includes('cloudflare.vars')) {
    lines.push('Move cloudflare.vars to worker.vars to use them on both.');
  }
  if (settings.includes('cloudflare.ai')) {
    lines.push('Use void/ai for Workers AI on a Void platform.');
  }
  if (
    settings.some((setting) =>
      /^cloudflare\.(d1_databases|kv_namespaces|r2_buckets) /.test(setting),
    )
  ) {
    lines.push(
      'Void provisions D1, KV and R2 when enabled or inferred. Set inference.bindings to rename their bindings.',
    );
  }
  if (settings.some((setting) => setting.startsWith('cloudflare.durable_objects '))) {
    lines.push('Define Durable Objects in durable-objects/ to deploy them on a Void platform.');
  }
  if (settings.some((setting) => setting.startsWith('cloudflare.containers '))) {
    lines.push('Void platforms run only the sandbox container.');
  }
  lines.push(`See ${MANAGED_CLOUDFLARE_SUPPORT_DOCS} for each key.`);
  return new Error(lines.join('\n'));
}

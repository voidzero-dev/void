import { isRecord } from '@void/deploy-core';
import type { DeployManifest } from '@void/deploy-core';
import type { VoidConfig } from '../config.ts';
import { managedCloudflareKeySupport } from './managed-cloudflare-support.ts';
import { coversWorkerFirstRule } from './worker-first-rules.ts';

export const MANAGED_CLOUDFLARE_SUPPORT_DOCS =
  'https://void.cloud/reference/cloudflare-platform-support';

/** Variables Void writes into `cloudflare.vars` for local development. */
const VOID_VAR = /^__VOID_/;

/** Migration tags Void writes for WebSocket routes and live updates, and their numbered successors. */
const VOID_MIGRATION_TAG = /^(?:void-ws-v1|live-v1)(?:-\d+)?$/;

/**
 * Authored `cloudflare` keys a Void platform refuses, in config order. It reads only the
 * config, so `void deploy` checks it before building.
 */
export function findRefusedManagedCloudflareKeys(config: VoidConfig): Array<string> {
  const refused: Array<string> = [];
  for (const [key, value] of Object.entries(config.cloudflare ?? {})) {
    if (value === undefined) {
      continue;
    }
    const { status, fields, fieldValues, otherFieldsSkipped } = managedCloudflareKeySupport(key);
    if (status === 'refused') {
      refused.push(`cloudflare.${key}`);
      continue;
    }
    if (!isRecord(value)) {
      continue;
    }
    if (fields && !otherFieldsSkipped) {
      refused.push(...otherFields(value, fields).map((field) => `cloudflare.${key}.${field}`));
    }
    for (const [field, accepted] of Object.entries(fieldValues ?? {})) {
      const fieldValue = value[field];
      if (
        fieldValue !== undefined &&
        (typeof fieldValue !== 'string' || !accepted.includes(fieldValue))
      ) {
        refused.push(`cloudflare.${key}.${field} ${JSON.stringify(fieldValue)}`);
      }
    }
  }
  return refused;
}

/** The fields set in a key's value that the platform doesn't honor. */
function otherFields(value: Record<string, unknown>, fields: ReadonlyArray<string>): Array<string> {
  return Object.keys(value).filter(
    (field) => value[field] !== undefined && !fields.includes(field),
  );
}

/**
 * The config a Void platform deploy builds from: `cloudflare.vars` merged into `worker.vars`
 * and `cloudflare.limits.cpu_ms` read as `worker.limits.cpu_ms`, so every managed path reads
 * one place. A name set differently in both is an error rather than a silent winner.
 */
export function managedVoidConfig(config: VoidConfig): VoidConfig {
  const vars = config.cloudflare?.vars;
  const limits = config.cloudflare?.limits;
  if (vars === undefined && limits === undefined) {
    return config;
  }
  const worker = { ...config.worker };
  if (vars !== undefined) {
    if (!isRecord(vars)) {
      throw new Error('deploy: cloudflare.vars in void.config.ts must be an object.');
    }
    const merged = { ...worker.vars };
    for (const [name, value] of Object.entries(vars)) {
      if (VOID_VAR.test(name)) {
        continue;
      }
      if (typeof value !== 'string') {
        throw new Error(
          `deploy: Void platforms take only string variables, so cloudflare.vars.${name} must be a string.`,
        );
      }
      if (merged[name] !== undefined && merged[name] !== value) {
        throw new Error(
          `deploy: cloudflare.vars.${name} and worker.vars.${name} differ in void.config.ts. Keep one.`,
        );
      }
      merged[name] = value;
    }
    worker.vars = merged;
  }
  if (limits !== undefined) {
    if (!isRecord(limits)) {
      throw new Error('deploy: cloudflare.limits in void.config.ts must be an object.');
    }
    for (const field of ['cpu_ms', 'subrequests'] as const) {
      const value = limits[field];
      if (
        value !== undefined &&
        (typeof value !== 'number' || !Number.isInteger(value) || value < 1)
      ) {
        throw new Error(
          `deploy: cloudflare.limits.${field} in void.config.ts must be a positive integer.`,
        );
      }
    }
    if (typeof limits.cpu_ms === 'number') {
      if (worker.limits?.cpu_ms !== undefined && worker.limits.cpu_ms !== limits.cpu_ms) {
        throw new Error(
          'deploy: cloudflare.limits.cpu_ms and worker.limits.cpu_ms differ in void.config.ts. Keep one.',
        );
      }
      worker.limits = { ...worker.limits, cpu_ms: limits.cpu_ms };
    }
  }
  return { ...config, worker };
}

/**
 * The settings in `cloudflare` that need a platform accepting manifest v10, so `void deploy`
 * can check before building.
 */
export function findManagedWorkerSettings(config: VoidConfig): Array<string> {
  const { placement, version_metadata, limits, ai } = config.cloudflare ?? {};
  return [
    placement !== undefined && 'cloudflare.placement',
    version_metadata !== undefined && 'cloudflare.version_metadata',
    isRecord(limits) && limits.subrequests !== undefined && 'cloudflare.limits.subrequests',
    isRecord(ai) && typeof ai.binding === 'string' && 'cloudflare.ai',
  ].filter((setting): setting is string => typeof setting === 'string');
}

/**
 * One line per `cloudflare` key a platform deploy skips before building: keys that only say
 * where a direct deploy goes, with the platform's equivalent, and variables Void writes for
 * local development.
 */
export function managedCloudflareSkipNotes(config: VoidConfig): Array<string> {
  return Object.entries(config.cloudflare ?? {}).flatMap(([key, value]) => {
    if (value === undefined) {
      return [];
    }
    const native = 'which applies only to `void deploy --platform cloudflare`.';
    if (key === 'vars' && isRecord(value)) {
      const names = Object.keys(value)
        .filter((name) => VOID_VAR.test(name))
        .map((name) => `cloudflare.vars.${name}`);
      return names.length
        ? [`Skipping ${names.join(', ')}, which Void writes for local development.`]
        : [];
    }
    const { status, note, fields, otherFieldsSkipped } = managedCloudflareKeySupport(key);
    if (fields && otherFieldsSkipped && isRecord(value)) {
      // Void's runtime reads ASSETS, so naming that binding changes nothing.
      const skipped = otherFields(value, fields).filter(
        (field) => !(key === 'assets' && field === 'binding' && value.binding === 'ASSETS'),
      );
      return skipped.map(
        (field) => `Skipping cloudflare.${key}.${field}, ${native} ${otherFieldsSkipped}`,
      );
    }
    return status === 'native-only' && note
      ? [`Skipping cloudflare.${key}, ${native} ${note}`]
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
 * The name dev binding sync writes for a kind, if any: its default, while `inference.bindings`
 * leaves the kind inferred or enabled. A custom name forces the kind on, so the platform always
 * binds it. With the kind turned off, sync writes nothing, so an entry is the app's own.
 */
function voidBindingName(override: boolean | string | undefined, name: string): Array<string> {
  return override === undefined || override === true ? [name] : [];
}

export type ManagedCloudflareBindingCheck = {
  /** Entries the platform does not bind, which code may read. The deploy refuses them. */
  readonly unprovided: ReadonlyArray<string>;
  /**
   * Entries under a name Void writes that this app doesn't use. Dev binding sync and
   * `void migrate` leave them behind, so the deploy skips them with a note.
   */
  readonly leftovers: ReadonlyArray<string>;
};

/**
 * Entries of `per-project` and `proxied` keys that the platform does not bind for this app,
 * in config order. What the platform binds depends on the packaged app, so this reads the
 * manifest. A single binding reads `cloudflare.<key> binding <NAME>`.
 */
export function checkManagedCloudflareBindings(
  config: VoidConfig,
  manifest: DeployManifest,
): ManagedCloudflareBindingCheck {
  const bindings = manifest.bindings;
  const inferred = config.inference?.bindings ?? {};
  // Per key: the names the platform binds for this app, and the names Void writes.
  const kinds = new Map<string, [ReadonlyArray<string | undefined>, ReadonlyArray<string>]>([
    ['d1_databases', [bindings.d1 ?? [], voidBindingName(inferred.db, 'DB')]],
    ['kv_namespaces', [bindings.kv ?? [], voidBindingName(inferred.kv, 'KV')]],
    ['r2_buckets', [bindings.r2 ?? [], voidBindingName(inferred.storage, 'STORAGE')]],
    // Dev sync never writes these, so every unbound entry is the app's own.
    ['hyperdrive', [bindings.hyperdrive ?? [], []]],
    ['browser', [[bindings.browser], []]],
    ['images', [[bindings.images], []]],
    ['ai', [[bindings.workersAi], []]],
  ]);
  const unprovided: Array<string> = [];
  const leftovers: Array<string> = [];
  for (const [key, value] of Object.entries(config.cloudflare ?? {})) {
    const kind = kinds.get(key);
    if (kind) {
      const [deployed, voidNames] = kind;
      const entries = Array.isArray(value) ? value : [value];
      for (const { binding } of bindingsOf(entries, 'binding')) {
        if (!deployed.includes(String(binding))) {
          (voidNames.includes(String(binding)) ? leftovers : unprovided).push(
            `cloudflare.${key} binding ${String(binding)}`,
          );
        }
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
      // Dev sync never removes a WebSocket or live binding, so a route the app dropped
      // leaves one behind, with its class in a Void migration.
      const voidClasses = new Set(
        bindingsOf(config.cloudflare?.migrations, 'tag')
          .filter(({ tag }) => VOID_MIGRATION_TAG.test(String(tag)))
          .flatMap(({ new_sqlite_classes }): Array<unknown> =>
            Array.isArray(new_sqlite_classes) ? new_sqlite_classes : [],
          ),
      );
      for (const { name, class_name } of bindingsOf(value.bindings, 'name')) {
        if (typeof class_name === 'string' && classes.get(String(name)) === class_name) {
          continue;
        }
        const leftover = !classes.has(String(name)) && voidClasses.has(class_name);
        (leftover ? leftovers : unprovided).push(
          `cloudflare.durable_objects binding ${String(name)}`,
        );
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
  return { unprovided, leftovers };
}

/** The note for entries Void wrote that this app doesn't use, or `undefined` for none. */
export function managedCloudflareLeftoverNote(
  leftovers: ReadonlyArray<string>,
): string | undefined {
  return leftovers.length
    ? `Skipping ${leftovers.join(', ')}, which Void wrote for local development and this app doesn't use.`
    : undefined;
}

/**
 * The error for `cloudflare` settings a Void platform cannot honor, or `undefined` when there
 * are none. A deploy that dropped them would leave the bindings undefined in production.
 */
export function managedCloudflareRefusal(settings: ReadonlyArray<string>): Error | undefined {
  if (!settings.length) {
    return undefined;
  }
  const buildOwned = settings.filter(
    (setting) => managedCloudflareKeySupport(setting.split(/[ .]/)[1] ?? '').voidBuildOwns,
  );
  const native = settings.filter((setting) => !buildOwned.includes(setting));
  const lines: Array<string> = [];
  if (native.length) {
    lines.push(
      `Void platforms don't support ${native.join(', ')} in void.config.ts. These settings work with \`void deploy --platform cloudflare\`. Remove them to deploy to a Void platform.`,
    );
  }
  if (buildOwned.length) {
    lines.push(
      `Void builds the Worker itself and ignores ${buildOwned.join(', ')} in void.config.ts on every deploy. Remove them to deploy to a Void platform.`,
    );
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

/**
 * The note for authored `run_worker_first` exclusions the packaged Worker dropped because
 * they could match a path Void sends to the Worker, or `undefined` for none.
 */
export function managedWorkerFirstNote(
  config: VoidConfig,
  manifest: DeployManifest,
): string | undefined {
  const authored = config.cloudflare?.assets?.run_worker_first;
  const packaged = manifest.assetConfig?.run_worker_first;
  const kept = Array.isArray(packaged) ? packaged : [];
  // A kept exclusion ending in `*` also covers the narrower ones Cloudflare calls redundant.
  const dropped = (Array.isArray(authored) ? authored : []).filter(
    (rule) =>
      rule.startsWith('!') &&
      !kept.some((other) => other === rule || coversWorkerFirstRule(other, rule)),
  );
  return dropped.length
    ? `Skipping cloudflare.assets.run_worker_first ${dropped.join(', ')}, which could match a path Void sends to the Worker. Those requests run the Worker first.`
    : undefined;
}

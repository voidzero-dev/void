import { isDeepStrictEqual } from 'node:util';
import { convertWranglerConfig } from '@cloudflare/autoconfig/wrangler-to-cf';
import type { MigrationFollowUp, OutputValue } from '@cloudflare/autoconfig/wrangler-to-cf';
import {
  bindings,
  CloudflareConfigSchema,
  exports as workerExports,
  triggers,
} from '@cloudflare/config';
import { isRecord } from '@void/deploy-core';
import { configuredBindingEntries } from './binding-entries.ts';
import { withoutVectorizeSettings } from './vectorize-indexes.ts';

type JsonObject = Record<string, unknown>;

export function record(value: unknown): JsonObject | null {
  return isRecord(value) ? value : null;
}

function empty(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (Array.isArray(value) && value.length === 0) ||
    (record(value) !== null && Object.keys(value).length === 0)
  );
}

function normalizeQueueConcurrency(raw: JsonObject) {
  const result = { ...raw };
  const queues = record(result.queues);
  if (Array.isArray(queues?.consumers)) {
    result.queues = {
      ...queues,
      consumers: queues.consumers.map((value: unknown) => {
        const consumer = record(value);
        // Wrangler's null and cf's omitted limit both mean automatic concurrency.
        if (consumer?.max_concurrency !== null) {
          return value;
        }
        const { max_concurrency: _automatic, ...rest } = consumer;
        return rest;
      }),
    };
  }
  return result;
}

/**
 * A deployment uses `database_id`. Void selects the local D1 database, including a
 * `preview_database_id`, itself (see `local-d1.ts` and `applyLocalD1PreviewIds()`).
 */
function withoutD1PreviewIds(raw: JsonObject) {
  if (!Array.isArray(raw.d1_databases)) {
    return raw;
  }
  return {
    ...raw,
    d1_databases: raw.d1_databases.map((value: unknown) => {
      const database = record(value);
      if (!database || !('preview_database_id' in database)) {
        return value;
      }
      const { preview_database_id: _local, ...rest } = database;
      return rest;
    }),
  };
}

// cf applies this at deployment time. Its Worker build format has no field for it.
export function codeUpdateStrategy(
  raw: JsonObject,
): { mode: 'immediate' | 'deferred'; max_delay?: number } | undefined {
  const value = record(raw.durable_objects)?.code_update_strategy;
  if (value === undefined) {
    return undefined;
  }
  const strategy = record(value);
  if (strategy?.mode === 'immediate') {
    return { mode: 'immediate' };
  }
  const delay = strategy?.max_delay;
  if (
    strategy?.mode !== 'deferred' ||
    (delay !== undefined &&
      (typeof delay !== 'number' ||
        !Number.isFinite(delay) ||
        delay < 0 ||
        delay > 86_400 ||
        Number(delay.toFixed(3)) !== delay))
  ) {
    throw new Error(
      'durable_objects.code_update_strategy requires immediate or deferred mode and an optional max_delay of 0–86400 seconds with millisecond precision.',
    );
  }
  return { mode: 'deferred', max_delay: delay };
}

/** Stands in for a stream the config leaves out. A Void platform binds the project's own. */
export const PLATFORM_PIPELINE_STREAM = 'void-platform-stream';

/** Only a Void platform creates a stream, so a direct deploy stops for an entry without one. */
export function requirePipelineStreams(config: JsonObject): void {
  for (const { binding, stream, pipeline } of configuredBindingEntries(config, 'pipelines')) {
    const id = stream ?? pipeline;
    if (typeof id !== 'string' || !id) {
      throw new Error(
        `deploy: The ${binding} entry of cloudflare.pipelines in void.config.ts has no \`stream\`. Create a stream in your Cloudflare account and set its ID. Only a Void platform creates one for you.`,
      );
    }
  }
}

/** cf's format requires a stream, which an app that only deploys to a Void platform can't name. */
function withPipelineStreams(raw: JsonObject) {
  if (!Array.isArray(raw.pipelines)) {
    return raw;
  }
  return {
    ...raw,
    pipelines: raw.pipelines.map((value: unknown) => {
      const pipeline = record(value);
      return pipeline && pipeline.stream === undefined && pipeline.pipeline === undefined
        ? { ...pipeline, stream: PLATFORM_PIPELINE_STREAM }
        : value;
    }),
  };
}

function normalizeBindings(raw: JsonObject) {
  if (codeUpdateStrategy(raw)) {
    const { code_update_strategy: _strategy, ...objects } = record(raw.durable_objects) ?? {};
    raw = { ...raw, durable_objects: objects };
  }
  return withPipelineStreams(
    normalizeContainerLinks(
      withoutD1PreviewIds(normalizeQueueConcurrency(withoutVectorizeSettings(raw))),
    ),
  );
}

function normalizeEnvironments(raw: JsonObject) {
  const result = normalizeBindings(raw);
  const environments = record(result.env);
  if (environments) {
    result.env = Object.fromEntries(
      Object.entries(environments).map(([name, value]) => [
        name,
        record(value) ? normalizeBindings(value as JsonObject) : value,
      ]),
    );
  }
  return result;
}

/** Remove build-only fields and settings translated into cf's typed config below. */
function migrationInput(raw: JsonObject) {
  const result = { ...raw };
  if (
    !empty(result.rules) &&
    !isDeepStrictEqual(result.rules, [{ type: 'ESModule', globs: ['**/*.js', '**/*.mjs'] }])
  ) {
    throw new Error('cf cannot yet preserve custom Worker module rules in a prebuilt bundle.');
  }
  if (empty(result.logfwdr) || isDeepStrictEqual(result.logfwdr, { bindings: [] })) {
    delete result.logfwdr;
  }
  for (const key of [
    'configPath',
    'userConfigPath',
    'topLevelName',
    'main',
    'jsx_factory',
    'jsx_fragment',
    'rules',
    'python_modules',
    'dev',
    'no_bundle',
    'build',
    'keep_vars',
    'keep_secrets',
    'keep_assets',
    'send_metrics',
    'workflows',
  ]) {
    delete result[key];
  }
  for (const [key, value] of Object.entries(result)) {
    if (empty(value)) {
      delete result[key];
    }
  }
  return result;
}

function applyPreservationFlags(raw: JsonObject, worker: JsonObject): void {
  // cf forwards unsafe.metadata to the Worker upload metadata, including these API flags.
  // A written keep_bindings replaces cf's default, which keeps secrets. Wrangler always adds the
  // secret types next to keep_vars, so keep_vars alone must not drop secrets either.
  const keepBindings =
    raw.keep_vars === true || raw.keep_secrets === true
      ? [...(raw.keep_vars === true ? ['plain_text', 'json'] : []), 'secret_text', 'secret_key']
      : [];
  if (keepBindings.length === 0 && raw.keep_assets !== true) {
    return;
  }
  const unsafe = record(worker.unsafe) ?? {};
  const metadata = record(unsafe.metadata) ?? {};
  const previous = metadata.keep_bindings;
  if (
    previous !== undefined &&
    (!Array.isArray(previous) || !previous.every((value) => typeof value === 'string'))
  ) {
    throw new Error('Invalid keep_bindings in the built Cloudflare config.');
  }
  worker.unsafe = {
    ...unsafe,
    metadata: {
      ...metadata,
      ...(keepBindings.length > 0
        ? { keep_bindings: [...new Set([...(previous ?? []), ...keepBindings])] }
        : {}),
      ...(raw.keep_assets === true ? { keep_assets: true } : {}),
    },
  };
}

function applyWorkflows(raw: JsonObject, worker: JsonObject): void {
  if (empty(raw.workflows)) {
    return;
  }
  if (!Array.isArray(raw.workflows)) {
    throw new Error('Invalid Workflow bindings in the built Cloudflare config.');
  }
  const env = record(worker.env) ?? {};
  const exports = record(worker.exports) ?? {};
  for (const item of raw.workflows) {
    const workflow = record(item);
    if (
      !workflow ||
      typeof workflow.binding !== 'string' ||
      typeof workflow.name !== 'string' ||
      typeof workflow.class_name !== 'string' ||
      (workflow.script_name !== undefined && typeof workflow.script_name !== 'string')
    ) {
      throw new Error('Invalid Workflow binding in the built Cloudflare config.');
    }
    const allowed = new Set([
      'binding',
      'name',
      'class_name',
      'script_name',
      'limits',
      'concurrency',
      'schedules',
      'default_retention',
      'jurisdiction',
    ]);
    for (const key of Object.keys(workflow)) {
      if (!allowed.has(key)) {
        throw new Error(`cf cannot migrate Workflow setting ${key}.`);
      }
    }
    if (Object.hasOwn(env, workflow.binding)) {
      throw new Error(`Duplicate Worker binding ${workflow.binding}.`);
    }
    env[workflow.binding] = {
      type: 'workflow',
      name: workflow.name,
      worker: workflow.script_name ?? worker.name,
      exportName: workflow.class_name,
    };
    if (workflow.script_name !== undefined && workflow.script_name !== worker.name) {
      if (
        Object.values(exports).some(
          (value) => isRecord(value) && value.type === 'workflow' && value.name === workflow.name,
        )
      ) {
        throw new Error(
          `External Workflow ${workflow.name} conflicts with a local Workflow export.`,
        );
      }
      continue;
    }
    const retention = record(workflow.default_retention);
    const schedules =
      Array.isArray(workflow.schedules) && workflow.schedules.length === 0
        ? undefined
        : workflow.schedules;
    const declaration = {
      type: 'workflow',
      name: workflow.name,
      ...(workflow.jurisdiction !== undefined ? { jurisdiction: workflow.jurisdiction } : {}),
      ...(workflow.limits !== undefined ? { limits: workflow.limits } : {}),
      ...(workflow.concurrency !== undefined ? { concurrency: workflow.concurrency } : {}),
      ...(schedules !== undefined ? { schedules } : {}),
      ...(retention
        ? {
            defaultRetention: {
              ...(retention.success_retention !== undefined
                ? { successRetention: retention.success_retention }
                : {}),
              ...(retention.error_retention !== undefined
                ? { errorRetention: retention.error_retention }
                : {}),
            },
          }
        : {}),
    };
    const existing = record(exports[workflow.class_name]);
    if (
      existing &&
      Object.entries(declaration).some(
        ([key, value]) => Object.hasOwn(existing, key) && !isDeepStrictEqual(existing[key], value),
      )
    ) {
      throw new Error(
        `Conflicting Worker export ${workflow.class_name} for Workflow ${workflow.name}.`,
      );
    }
    exports[workflow.class_name] = { ...existing, ...declaration };
  }
  worker.env = env;
  worker.exports = exports;
}

function assertHandledFollowUps(followUps: Array<MigrationFollowUp>): void {
  for (const item of followUps) {
    if (!item.blocking) {
      continue;
    }
    const path = item.sourcePath ?? item.code;
    const handled =
      ((path === 'assets.directory' || /^env\.[^.]+\.assets\.directory$/.test(path)) &&
        item.message.includes('assets directory')) ||
      (/^d1_databases\.\d+$/.test(path) && /`migrations_(?:dir|table)`/.test(item.message)) ||
      /^durable_objects\.bindings\.\d+$/.test(path) ||
      path === 'migrations' ||
      path === 'containers' ||
      /^env\.[^.]+\.containers$/.test(path);
    if (!handled) {
      throw new Error(`cf cannot migrate Cloudflare setting ${path}: ${item.message}`);
    }
  }
}

type DurableObjectExport = { type: 'durable-object' } & (
  | { storage: 'legacy-kv' | 'sqlite' }
  | { state: 'renamed'; renamedTo: string }
  | { state: 'deleted' }
);

function durableObjectExports(raw: JsonObject) {
  const exports: Record<string, DurableObjectExport> = {};
  const migrations = raw.migrations;
  if (migrations === undefined || (Array.isArray(migrations) && migrations.length === 0)) {
    return exports;
  }
  if (!Array.isArray(migrations) || !migrations.every((entry) => record(entry))) {
    throw new Error('Invalid Durable Object migrations in the built Cloudflare config.');
  }
  for (const migration of migrations as Array<JsonObject>) {
    const known = new Set([
      'tag',
      'new_classes',
      'new_sqlite_classes',
      'renamed_classes',
      'deleted_classes',
    ]);
    for (const key of Object.keys(migration)) {
      if (!known.has(key)) {
        throw new Error(`cf cannot migrate Durable Object migration setting ${key}.`);
      }
    }
    for (const [field, storage] of [
      ['new_classes', 'legacy-kv'],
      ['new_sqlite_classes', 'sqlite'],
    ] as const) {
      const classes = migration[field] ?? [];
      if (!Array.isArray(classes) || !classes.every((name) => typeof name === 'string')) {
        throw new Error(`Invalid ${field} in the built Cloudflare config.`);
      }
      for (const name of classes) {
        exports[name] = { type: 'durable-object', storage };
      }
    }
    const renamed = migration.renamed_classes ?? [];
    if (!Array.isArray(renamed) || !renamed.every((entry) => record(entry))) {
      throw new Error('Invalid renamed_classes in the built Cloudflare config.');
    }
    for (const item of renamed as Array<JsonObject>) {
      if (typeof item.from !== 'string' || typeof item.to !== 'string') {
        throw new Error('Invalid Durable Object class rename in the built Cloudflare config.');
      }
      const old = record(exports[item.from]);
      if (!old || (old.storage !== 'sqlite' && old.storage !== 'legacy-kv')) {
        throw new Error(`Cannot determine the storage of renamed Durable Object ${item.from}.`);
      }
      exports[item.from] = { type: 'durable-object', state: 'renamed', renamedTo: item.to };
      exports[item.to] = { type: 'durable-object', storage: old.storage };
    }
    const deleted = migration.deleted_classes ?? [];
    if (!Array.isArray(deleted) || !deleted.every((name) => typeof name === 'string')) {
      throw new Error('Invalid deleted_classes in the built Cloudflare config.');
    }
    for (const name of deleted) {
      exports[name] = { type: 'durable-object', state: 'deleted' };
    }
  }
  return exports;
}

// convertToWranglerConfig puts the link on the export. Normalize it to Wrangler's
// class_name form before the codemod drops the link and asks for manual migration.
function normalizeContainerLinks(raw: JsonObject) {
  const declarations = record(raw.exports);
  if (!Array.isArray(raw.containers) || !declarations) {
    return raw;
  }
  const containers = (raw.containers as Array<unknown>).slice();
  const exports = { ...declarations };
  for (const [className, value] of Object.entries(exports)) {
    const declaration = record(value);
    if (declaration?.type !== 'durable-object' || typeof declaration.container !== 'string') {
      continue;
    }
    const { container, ...rest } = declaration;
    const index = containers.findIndex((entry) => record(entry)?.name === container);
    const target = record(containers[index]);
    if (!target || target.class_name !== undefined) {
      throw new Error(`Container ${container} must have exactly one Durable Object link.`);
    }
    containers[index] = { ...target, class_name: className };
    exports[className] = rest;
  }
  return { ...raw, containers, exports };
}

function containersFromWrangler(raw: JsonObject, exports: JsonObject): Array<JsonObject> {
  const values = raw.containers;
  if (values === undefined) {
    return [];
  }
  if (!Array.isArray(values) || !values.every((value) => record(value))) {
    throw new Error('Invalid Containers in the built Cloudflare config.');
  }
  return (values as Array<JsonObject>).map((value) => {
    if (typeof value.name !== 'string' || typeof value.class_name !== 'string') {
      throw new Error('cf requires a name and class_name for each Container.');
    }
    const managed = value.scheduling_policy === 'durable_object';
    const fields = new Set(
      managed
        ? ['name', 'class_name', 'scheduling_policy', 'images']
        : ['name', 'class_name', 'image', 'max_instances', 'instance_type'],
    );
    for (const key of Object.keys(value)) {
      if (!fields.has(key)) {
        throw new Error(`cf cannot migrate Container setting ${key}.`);
      }
    }
    const declaration = record(exports[value.class_name]);
    if (!declaration || declaration.storage !== 'sqlite') {
      throw new Error(`Container ${value.name} needs a SQLite Durable Object export.`);
    }
    declaration.container = value.name;
    if (managed) {
      if (value.images === undefined) {
        return { name: value.name, schedulingPolicy: 'durable-object' };
      }
      const images = record(value.images);
      if (!images) {
        throw new Error('Invalid Sandbox images.');
      }
      return {
        name: value.name,
        schedulingPolicy: 'durable-object',
        images: Object.fromEntries<Record<string, unknown>>(
          Object.entries(images).map(([name, image]) => {
            const source = record(image);
            if (
              !source ||
              Object.keys(source).some(
                (key) => !['dockerfile', 'build_context', 'image'].includes(key),
              ) ||
              (source.dockerfile !== undefined && source.image !== undefined) ||
              (source.build_context !== undefined && typeof source.build_context !== 'string')
            ) {
              throw new Error('Invalid Sandbox image.');
            }
            if (typeof source.dockerfile === 'string') {
              return [
                name,
                {
                  dockerfile: source.dockerfile,
                  ...(typeof source.build_context === 'string'
                    ? { buildContext: source.build_context }
                    : {}),
                },
              ];
            }
            if (typeof source.image === 'string') {
              return [name, { reference: source.image }];
            }
            throw new Error('Invalid Sandbox image source.');
          }),
        ),
      };
    }
    if (typeof value.image !== 'string') {
      throw new Error('A Container requires an image.');
    }
    return {
      name: value.name,
      image: { reference: value.image },
      ...(typeof value.max_instances === 'number' ? { maxInstances: value.max_instances } : {}),
      ...(typeof value.instance_type === 'string' ? { instanceType: value.instance_type } : {}),
    };
  });
}

// oxlint-disable-next-line quality/no-chained-type-assertions, quality/no-known-value-widening -- The config converter supplies the arguments for the dynamically selected Cloudflare helper.
const configHelpers = { bindings, exports: workerExports, triggers } as unknown as Record<
  string,
  // oxlint-disable-next-line quality/no-unknown-returns -- The selected helper determines its output at runtime.
  Record<string, (...args: Array<unknown>) => unknown>
>;

/** Build the value that the converter describes, calling cf's config helpers where it names one. */
// oxlint-disable-next-line quality/no-unknown-returns -- Preserve the selected helper's output in the generated config.
function outputValue(value: OutputValue): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(outputValue);
  }
  if (value.kind === 'call') {
    const [namespace, name] = value.callee.split('.');
    const helper = Object.hasOwn(configHelpers, namespace)
      ? configHelpers[namespace][name]
      : undefined;
    if (typeof helper !== 'function') {
      throw new Error(`cf has no configuration helper ${value.callee}.`);
    }
    return helper(...value.args.map(outputValue));
  }
  return Object.fromEntries(
    value.properties.map(({ key, value: item }) => [key, outputValue(item)]),
  );
}

interface WranglerTranslation {
  config: unknown;
  followUps: Array<MigrationFollowUp>;
}

/**
 * Translate Wrangler-format settings to a parsed cf configuration and the follow-ups that the
 * converter could not translate. `mode` selects a Wrangler environment by name.
 */
export function translateWranglerConfig(raw: JsonObject, mode: string): WranglerTranslation {
  // Settings are JSON: a key without a value is absent. The copy also keeps the converter from
  // sharing objects with the caller.
  // oxlint-disable-next-line unicorn/prefer-structured-clone -- Normalize the value to the JSON configuration written to disk.
  const serialized = JSON.parse(JSON.stringify(raw)) as JsonObject;
  const converted = convertWranglerConfig(serialized, { bundler: 'vite' });
  const branch = converted.environments.get(mode) ?? converted.base;
  const input = record(outputValue(branch.config));
  const worker = record(input?.worker);
  const env = record(worker?.env);
  if (input && worker && env) {
    // A binding that is switched off is absent from the parsed configuration.
    input.worker = {
      ...worker,
      env: Object.fromEntries(
        Object.entries(env).filter(
          ([, binding]) => binding !== false && binding !== null && binding !== undefined,
        ),
      ),
    };
  }
  const parsed = CloudflareConfigSchema.safeParse(input);
  if (!parsed.success) {
    throw new Error('Void could not translate the built Cloudflare configuration.');
  }
  // Only JSON values, as the settings will be written to a file.
  // oxlint-disable-next-line unicorn/prefer-structured-clone -- Normalize the value to the JSON configuration written to disk.
  return { config: JSON.parse(JSON.stringify(parsed.data)), followUps: converted.followUps };
}

type MigratedConfig = ReturnType<typeof CloudflareConfigSchema.parse>;

export function migrateBuiltWranglerConfig(raw: JsonObject, mode = 'production'): MigratedConfig {
  raw = normalizeEnvironments(raw);
  const environment = record(record(raw.env)?.[mode]);
  const effective = environment ? { ...raw, ...environment } : raw;
  if (environment) {
    for (const key of ['durable_objects', 'workflows', 'containers']) {
      if (!(key in environment)) {
        delete effective[key];
      }
    }
  }
  const migration = translateWranglerConfig(migrationInput(raw), mode);
  assertHandledFollowUps(migration.followUps);
  const result = record(migration.config);
  const worker = record(result?.worker);
  if (!result || !worker) {
    throw new Error('Void did not generate a Worker configuration.');
  }
  applyPreservationFlags(effective, worker);
  applyWorkflows(effective, worker);
  const exports = { ...record(worker.exports), ...durableObjectExports(effective) };
  const containers = containersFromWrangler(effective, exports);
  if (containers.length > 0) {
    const envBindings = record(worker.env);
    const durableBindings = record(effective.durable_objects)?.bindings;
    if (!envBindings || !Array.isArray(durableBindings)) {
      throw new Error('A Container Durable Object binding was not found in the built config.');
    }
    for (const container of containers) {
      const className = (effective.containers as Array<JsonObject>).find(
        (entry) => entry.name === container.name,
      )?.class_name;
      const binding = record(
        (durableBindings as Array<unknown>).find(
          (entry) => record(entry)?.class_name === className,
        ),
      );
      if (
        !binding ||
        typeof binding.name !== 'string' ||
        (binding.script_name !== undefined && binding.script_name !== worker.name)
      ) {
        throw new Error(`Container ${container.name} must use a local Durable Object binding.`);
      }
      // cf's typed Durable Object binding currently serializes even a self
      // reference with script_name. Its Container uploader interprets any
      // script_name as an external Worker. The unsafe binding is the same
      // upload metadata without that external-script marker.
      envBindings[binding.name] = {
        type: 'unsafe:durable_object_namespace',
        class_name: className,
      };
    }
    result.containers = containers;
  }
  if (Object.keys(exports).length > 0) {
    worker.exports = exports;
  }
  return CloudflareConfigSchema.parse(result);
}

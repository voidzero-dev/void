import { isRecord } from '@void/deploy-core';
import { isAbsolute, join, normalize } from 'pathslash';
import type { WorkerConfigFields } from './plugin-cloudflare-config.ts';

/** Where a `target: "workerd"` build is written, relative to the app root. */
export const WORKERD_OUTPUT_DIR = '.void/workerd';
/** Directory of the Worker modules in a workerd build, relative to its `wrangler.json`. */
export const WORKERD_WORKER_DIR = 'worker';
/** Directory of the static assets in a workerd build, relative to its `wrangler.json`. */
export const WORKERD_ASSETS_DIR = 'assets';

// workerd stops at a config field it does not know, and a field dropped here is a setting the app
// loses without notice. So every field of the build's `wrangler.json` belongs to one of these
// lists, and a field in none of them fails the build. The dev server warns with the same lists
// (`findUnsupportedWorkerdFields`). Add a field only after checking how workerd treats it
// (`workerd -h` lists the fields the installed binary reads).

/**
 * Written in this order, and as they are but for these: `main` and `assets` are rewritten for
 * the new layout, and `name`, `kv_namespaces`, `r2_buckets` and `workflows` get the identifiers
 * under which workerd keeps data (`WORKER_NAME`, `withLocalIdentifier`). `kv_namespaces` also
 * gets the namespace of a Worker that revalidates pages (`withPageCache`).
 */
const WRITTEN_FIELDS = [
  'name',
  'main',
  'compatibility_date',
  'compatibility_flags',
  'no_bundle',
  'vars',
  'assets',
  'durable_objects',
  'migrations',
  'kv_namespaces',
  'r2_buckets',
  'triggers',
  'queues',
  'workflows',
];

/** Settings of a deployment to Cloudflare. Nothing reads them at run time. */
const DEPLOY_ONLY_FIELDS = new Set([
  'account_id',
  'workers_dev',
  'routes',
  'route',
  'observability',
  'targetEnvironment',
]);

/**
 * The name of the Worker in every workerd build. workerd keeps Durable Object data under the
 * name of the Worker, so an app whose name on Cloudflare changes would start with empty Durable
 * Objects, without an error. A change to this name does the same to every app that runs
 * somewhere: do not change it.
 */
const WORKER_NAME = 'app';

/** The `assets` keys workerd reads, in the order they are written. */
const ASSET_KEYS = [
  'binding',
  'directory',
  'html_handling',
  'not_found_handling',
  'run_worker_first',
  'base_path',
];

/**
 * The keys workerd reads in `durable_objects`, `migrations`, `triggers`, `queues` and
 * `workflows`, by the path of the record that has them. A record in a list has the path of the
 * list. workerd does not start with another key, such as the `script_name` of a Durable Object
 * binding to a class of another Worker. Nor does it start with the `script_name` and the
 * `schedules` of a Workflow, which it reads only to refuse them.
 */
const NESTED_KEYS: ReadonlyArray<readonly [path: string, keys: ReadonlyArray<string>]> = [
  ['durable_objects', ['bindings']],
  ['durable_objects.bindings', ['name', 'class_name']],
  [
    'migrations',
    ['tag', 'new_classes', 'new_sqlite_classes', 'renamed_classes', 'deleted_classes'],
  ],
  ['migrations.renamed_classes', ['from', 'to']],
  ['triggers', ['crons']],
  ['queues', ['producers', 'consumers']],
  ['queues.producers', ['binding', 'queue', 'remote']],
  [
    'queues.consumers',
    [
      'queue',
      'max_batch_size',
      'max_batch_timeout',
      'max_retries',
      'dead_letter_queue',
      'retry_delay',
      'max_concurrency',
    ],
  ],
  [
    'workflows',
    ['binding', 'name', 'class_name', 'limits', 'concurrency', 'default_retention', 'jurisdiction'],
  ],
  ['workflows.limits', ['steps']],
  ['workflows.default_retention', ['success_retention', 'error_retention']],
];

/**
 * The `secrets` keys that are converted. workerd reads `secrets.required` too, but does not start
 * while one of those has no value, and has no such field for a value that can stay unset. So each
 * server env value is written as a Secrets Store binding (`secrets_store_secrets`), whose value
 * workerd takes from its environment as well.
 */
const SECRETS_KEYS = ['required'];

/** workerd keeps variables with this prefix for its own settings, and refuses a secret with it. */
const RESERVED_VARIABLE_PREFIX = 'WORKERD_';

/** A name that workerd turns into a variable name by changing only the case of its letters. */
const SERVER_ENV_KEY = /^[A-Za-z0-9_]+$/;

/** With `no_bundle`, workerd loads these files as ES modules without a rule. */
const DEFAULT_ES_MODULE_GLOBS = new Set(['**/*.js', '**/*.mjs']);

/** True for a rule that asks for what workerd does anyway, so removing it changes nothing. */
function isDefaultEsModuleRule(rule: unknown): boolean {
  if (!isRecord(rule)) {
    return false;
  }
  const { type, globs, ...rest } = rule;
  return (
    Object.keys(rest).length === 0 &&
    type === 'ESModule' &&
    Array.isArray(globs) &&
    globs.every((glob) => typeof glob === 'string' && DEFAULT_ES_MODULE_GLOBS.has(glob))
  );
}

function isStringArray(value: unknown): value is Array<string> {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/**
 * The key of each entry of these fields under which workerd keeps data: that of a KV namespace
 * under its `id`, that of an R2 bucket under its `bucket_name`, and the instances of a Workflow
 * under its `name`. `area` and `resource` name the entries in a message.
 */
const LOCAL_IDENTIFIERS = {
  kv_namespaces: { key: 'id', area: 'kv', resource: 'KV namespace' },
  r2_buckets: { key: 'bucket_name', area: 'storage', resource: 'R2 bucket' },
  workflows: { key: 'name', area: 'workflows', resource: 'Workflow' },
} as const;

type LocalIdentifierKey = (typeof LOCAL_IDENTIFIERS)[keyof typeof LOCAL_IDENTIFIERS]['key'];

/** True for a field whose entries get the name of their binding as their identifier. */
function hasLocalIdentifier(field: string): field is keyof typeof LOCAL_IDENTIFIERS {
  return Object.hasOwn(LOCAL_IDENTIFIERS, field);
}

/**
 * The KV binding in which the Worker of a build keeps the pages that it revalidates
 * (`createWorkerFetch`, `handleIsr`). Without the binding the Worker renders every request.
 */
const PAGE_CACHE_BINDING = 'ISR_CACHE';

/**
 * `config` with a KV namespace for `PAGE_CACHE_BINDING`, unless the app declares one. The
 * Cloudflare build adds none, because a deployment needs the `id` of a namespace that the
 * account has: `void deploy --platform cloudflare` creates it. workerd keeps a namespace under
 * any `id`, and this one gets the name of its binding like the others (`withLocalIdentifier`).
 */
function withPageCache(config: Readonly<WorkerConfigFields>): Readonly<WorkerConfigFields> {
  const declared: unknown = config.kv_namespaces ?? [];
  if (
    !Array.isArray(declared) ||
    declared.some((namespace) => isRecord(namespace) && namespace.binding === PAGE_CACHE_BINDING)
  ) {
    return config;
  }
  return {
    ...config,
    kv_namespaces: [...(declared as Array<unknown>), { binding: PAGE_CACHE_BINDING }],
  };
}

const list = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' });

/**
 * A KV namespace, R2 bucket or Workflow of a config, with the name of its binding as the
 * identifier `key`. The identifiers of the build's config belong to a Cloudflare account, and
 * data that followed them would be gone, without an error, once the app is deployed there or
 * gets another name. The name of the binding changes only with the code that uses it. Another
 * choice of identifier would empty the data of every app that runs somewhere: do not change it.
 */
function withLocalIdentifier(
  resource: Readonly<WorkerConfigFields>,
  key: LocalIdentifierKey,
): WorkerConfigFields {
  return { ...structuredClone(resource), [key]: resource.binding };
}

/** The sentence that names the fields a build for `target: "workerd"` refuses. */
export function unsupportedWorkerdFieldsMessage(fields: ReadonlyArray<string>): string {
  const names = fields.map((field) => `"${field}"`).join(', ');
  return fields.length === 1
    ? `workerd: the Worker config field ${names} requires target: "cloudflare". It is not available with target: 'workerd'.`
    : `workerd: the Worker config fields ${names} require target: "cloudflare". They are not available with target: 'workerd'.`;
}

/** The records at `path` in `config`. A list on the way stands for each of its entries. */
function recordsAt(config: Readonly<WorkerConfigFields>, path: string): Array<WorkerConfigFields> {
  let values: Array<unknown> = [config];
  for (const key of path.split('.')) {
    values = values.flatMap((value) => {
      const next: unknown = isRecord(value) ? value[key] : undefined;
      return Array.isArray(next) ? (next as Array<unknown>) : [next];
    });
  }
  return values.filter(isRecord);
}

/**
 * The keys of the records at `path` in `config` that are not in `known`, as `<path>.<key>`. A
 * key that several entries of a list have is named once.
 */
function unknownKeys(
  config: Readonly<WorkerConfigFields>,
  path: string,
  known: ReadonlyArray<string>,
): Array<string> {
  return [
    ...new Set(
      recordsAt(config, path).flatMap((record) =>
        Object.keys(record)
          .filter((key) => record[key] !== undefined && !known.includes(key))
          .map((key) => `${path}.${key}`),
      ),
    ),
  ];
}

/**
 * The fields of a Worker config that the lists above do not let through, in the order of the
 * config. Then the keys below a field that workerd does not read, as `<field>.<key>`: those of
 * `secrets`, `assets` and `NESTED_KEYS`. A field without a value counts as absent.
 */
export function findUnsupportedWorkerdFields(config: Readonly<WorkerConfigFields>): Array<string> {
  const unsupported: Array<string> = [];
  for (const [field, value] of Object.entries(config)) {
    if (value === undefined || WRITTEN_FIELDS.includes(field) || DEPLOY_ONLY_FIELDS.has(field)) {
      continue;
    }
    // A `secrets` of another shape names no secret that could be converted.
    if (field === 'secrets' && isRecord(value) && isStringArray(value.required ?? [])) {
      continue;
    }
    // Void writes one rule, which tells Wrangler to load `.js` files as ES modules.
    const removable =
      field === 'rules' &&
      config.no_bundle === true &&
      Array.isArray(value) &&
      value.every(isDefaultEsModuleRule);
    if (!removable) {
      unsupported.push(field);
    }
  }
  unsupported.push(
    ...unknownKeys(config, 'secrets', SECRETS_KEYS),
    ...unknownKeys(config, 'assets', ASSET_KEYS),
    ...NESTED_KEYS.flatMap(([path, known]) => unknownKeys(config, path, known)),
  );
  return unsupported;
}

/**
 * Why a build could not keep the data that bindings of `config` share, one message each. Two KV
 * bindings with one `id`, two R2 bindings with one `bucket_name` and two Workflow bindings with
 * one `name` are one resource on Cloudflare and in the dev server. A build names each resource
 * after its own binding (`withLocalIdentifier`), so each binding would get data of its own,
 * without an error. Do not give such bindings one identifier instead: which binding names it
 * would change with the list of bindings, and move the data.
 */
export function findWorkerdSharedDataProblems(config: Readonly<WorkerConfigFields>): Array<string> {
  const problems: Array<string> = [];
  for (const [field, { key, area, resource }] of Object.entries(LOCAL_IDENTIFIERS)) {
    const entries: unknown = config[field];
    if (!Array.isArray(entries)) {
      continue;
    }
    const bindingsByIdentifier = new Map<string, Array<string>>();
    for (const entry of entries as Array<unknown>) {
      const identifier = isRecord(entry) ? entry[key] : undefined;
      if (!isRecord(entry) || typeof entry.binding !== 'string' || typeof identifier !== 'string') {
        continue;
      }
      const bindings = bindingsByIdentifier.get(identifier) ?? [];
      // An entry that the config lists twice is still one binding.
      if (!bindings.includes(entry.binding)) {
        bindings.push(entry.binding);
      }
      bindingsByIdentifier.set(identifier, bindings);
    }
    for (const [identifier, bindings] of bindingsByIdentifier) {
      if (bindings.length > 1) {
        const names = list.format(bindings.map((binding) => JSON.stringify(binding)));
        problems.push(
          `${area}: target: 'workerd' cannot give the bindings ${names} the one ${resource} that they share (${JSON.stringify(identifier)}). workerd keeps the data of each binding under the name of the binding, so each would get data of its own. Use one binding for the ${resource}.`,
        );
      }
    }
  }
  return problems;
}

/** The environment variable from which standalone workerd reads the server env value `key`. */
export function workerdServerEnvVariable(key: string): string {
  return key.toUpperCase();
}

/** A server env value of a workerd build. The app does not start without a `required` one. */
export type WorkerdServerEnvKey = { key: string; required: boolean };

/**
 * The server env values that workerd passes to the app of a `target: "workerd"` build: the
 * secrets that the Worker config requires, then the other server keys of `env.ts`. A value that
 * is optional or has a default is among them, so that it can be set where the app runs.
 */
export function workerdServerEnvKeys(
  config: Readonly<WorkerConfigFields>,
  serverEnvKeys: ReadonlyArray<string> = [],
): Array<WorkerdServerEnvKey> {
  const { secrets } = config;
  const required = new Set(
    isRecord(secrets) && isStringArray(secrets.required) ? secrets.required : [],
  );
  return [...new Set([...required, ...serverEnvKeys])].map((key) => ({
    key,
    required: required.has(key),
  }));
}

/**
 * Why workerd could not pass the server env values `keys` to the app, one message each. workerd
 * reads the variable `<NAME>` for a name in any case. It does not start when two names share a
 * variable, or when the variable is one of its own.
 */
export function findWorkerdServerEnvKeyProblems(keys: ReadonlyArray<string>): Array<string> {
  const problems: Array<string> = [];
  const byVariable = new Map<string, Array<string>>();
  for (const key of keys) {
    if (!SERVER_ENV_KEY.test(key)) {
      problems.push(
        `env: target: 'workerd' cannot pass the server value ${JSON.stringify(key)} to the app. workerd reads it from an environment variable, so its name can have only letters, digits and underscores.`,
      );
      continue;
    }
    const variable = workerdServerEnvVariable(key);
    if (variable.startsWith(RESERVED_VARIABLE_PREFIX)) {
      problems.push(
        `env: target: 'workerd' cannot pass the server value ${JSON.stringify(key)} to the app. workerd keeps the environment variables that start with ${RESERVED_VARIABLE_PREFIX} for its own settings, so give the value another name.`,
      );
      continue;
    }
    byVariable.set(variable, [...(byVariable.get(variable) ?? []), key]);
  }
  for (const [variable, sharing] of byVariable) {
    if (sharing.length > 1) {
      problems.push(
        `env: target: 'workerd' cannot tell the server values ${sharing.join(', ')} apart. workerd reads each of them from the environment variable ${variable}.`,
      );
    }
  }
  return problems;
}

/**
 * The compatibility settings of workerd that must be on for the Worker to read a server env
 * value, the one with the later date first. The Worker reads a value with the `get()` of its
 * binding, an RPC method (`createServerEnvLoader`). A setting is on from the date `since`. The
 * flag `on` turns it on for an earlier date, and the flag `off` turns it off for any date, with
 * the effect `effect`.
 */
const SERVER_ENV_COMPATIBILITY = [
  // RPC. Without it a binding has no `get()`: the Worker takes the binding for a value and leaves
  // it in `env`, and the app reads it in place of the value, as the text `[object Object]`
  // through a `string()` of `env.ts`, without an error.
  { since: '2024-04-03', on: 'rpc', off: 'no_rpc', effect: 'turns RPC off' },
  // No `get()` of the binding's own. Before this date a binding has one, a helper for HTTP
  // requests, in place of the RPC method. It throws without a URL, so the Worker answers every
  // request with 500.
  {
    since: '2024-03-26',
    on: 'fetcher_no_get_put_delete',
    off: 'fetcher_has_get_put_delete',
    effect: 'puts a helper for HTTP requests in its place',
  },
] as const;

/**
 * Why the app could not read the server env values `keys` with the compatibility settings of
 * `config`, one message each: for a flag that turns a setting of `SERVER_ENV_COMPATIBILITY`
 * off, and for a date before such a setting is on. The second names every flag that the date
 * lacks.
 *
 * A config without a date, or with a flag and the flag that takes it back, is left to workerd,
 * which does not start with it. `vp dev` passes the values themselves, so it runs with the
 * older `get()` and warns with these messages. Without RPC it does not start, because the
 * Cloudflare plugin runs the modules of the Worker through RPC.
 */
export function findWorkerdServerEnvCompatibilityProblems(
  config: Readonly<WorkerConfigFields>,
  keys: ReadonlyArray<string>,
): Array<string> {
  if (keys.length === 0) {
    return [];
  }
  const date = config.compatibility_date;
  const flags = isStringArray(config.compatibility_flags) ? config.compatibility_flags : [];
  const cannot = `env: target: 'workerd' cannot pass server values to the app with the compatibility`;
  const reads = 'The Worker reads them from workerd with the RPC method get()';
  // With the flag `on`, a setting is on whatever the date.
  const open = SERVER_ENV_COMPATIBILITY.filter(({ on }) => !flags.includes(on));
  const problems = open.flatMap(({ off, effect }) =>
    flags.includes(off)
      ? [
          `${cannot} flag "${off}". ${reads}, and the flag ${effect}. Remove the flag from the compatibility flags in void.config.ts.`,
        ]
      : [],
  );
  if (typeof date === 'string') {
    const late = open.filter(({ since }) => date < since);
    if (late.length > 0) {
      // From the later date, every setting is on.
      const { since } = late[0];
      const missing = list.format(late.map(({ on }) => `"${on}"`));
      problems.push(
        `${cannot} date ${date}. ${reads}, which needs a compatibility date of ${since} or later, or the compatibility ${late.length > 1 ? 'flags' : 'flag'} ${missing}. Set worker.compatibility_date in void.config.ts to ${since} or later.`,
      );
    }
  }
  return problems;
}

/**
 * Derive the config that standalone workerd reads from the `wrangler.json` a Cloudflare build
 * writes. The result belongs next to a `worker/` directory with the Worker modules and an
 * `assets/` directory with the static assets.
 *
 * `serverEnvKeys` are the server keys of the app's `env.ts`. Each of them, and each secret that
 * the config requires, becomes a Secrets Store binding (`workerdServerEnvKeys`). The Worker
 * replaces such a binding with its value before the app reads it (`createServerEnvLoader`).
 *
 * `cachesPages` says that the Worker of the build revalidates pages. The config then gets the
 * KV namespace in which the Worker keeps them (`withPageCache`).
 *
 * Throws when the config has a field that would be lost: the error names every such field.
 * Throws too when workerd could not read a server env value, when the app could not read one
 * with the compatibility settings of the config, or when bindings share data.
 */
export function deriveWorkerdConfig(
  config: Readonly<WorkerConfigFields>,
  serverEnvKeys: ReadonlyArray<string> = [],
  cachesPages = false,
): WorkerConfigFields {
  const unsupported = findUnsupportedWorkerdFields(config);
  const { main, assets } = config;
  if (
    typeof main !== 'string' ||
    main === '' ||
    isAbsolute(main) ||
    normalize(main).split('/').includes('..')
  ) {
    throw new Error(
      `workerd: target: 'workerd' needs "main" in the Worker config to be a path inside the Worker output, not ${JSON.stringify(main)}.`,
    );
  }
  if (assets !== undefined && !isRecord(assets)) {
    throw new Error(
      `workerd: target: 'workerd' needs "assets" in the Worker config to be an object, not ${JSON.stringify(assets)}.`,
    );
  }
  if (unsupported.length > 0) {
    throw new Error(unsupportedWorkerdFieldsMessage(unsupported));
  }
  const keys = workerdServerEnvKeys(config, serverEnvKeys).map(({ key }) => key);
  const problems = [
    ...findWorkerdServerEnvKeyProblems(keys),
    ...findWorkerdServerEnvCompatibilityProblems(config, keys),
    ...findWorkerdSharedDataProblems(config),
  ];
  if (problems.length > 0) {
    throw new Error(problems.join('\n'));
  }

  const source = cachesPages ? withPageCache(config) : config;
  const derived: WorkerConfigFields = {};
  for (const field of WRITTEN_FIELDS) {
    if (field === 'name') {
      // Also for a config without a name, where workerd would choose one.
      derived.name = WORKER_NAME;
      continue;
    }
    if (source[field] === undefined) {
      continue;
    }
    if (field === 'main') {
      derived.main = join(WORKERD_WORKER_DIR, main);
    } else if (field === 'assets' && isRecord(assets)) {
      const written: WorkerConfigFields = { ...assets, directory: WORKERD_ASSETS_DIR };
      derived.assets = Object.fromEntries(
        ASSET_KEYS.flatMap((key) =>
          written[key] === undefined ? [] : [[key, structuredClone(written[key])]],
        ),
      );
    } else if (hasLocalIdentifier(field)) {
      const { key } = LOCAL_IDENTIFIERS[field];
      const resources = source[field];
      derived[field] = Array.isArray(resources)
        ? resources.map((resource: unknown) =>
            // An entry without a binding is left to workerd, which refuses it.
            isRecord(resource) && typeof resource.binding === 'string'
              ? withLocalIdentifier(resource, key)
              : structuredClone(resource),
          )
        : structuredClone(resources);
    } else {
      derived[field] = structuredClone(source[field]);
    }
  }
  if (keys.length > 0) {
    // workerd requires a store and ignores which one: a secret has one value in every store.
    derived.secrets_store_secrets = keys.map((key) => ({
      binding: key,
      store_id: 'local',
      secret_name: key,
    }));
  }
  return derived;
}

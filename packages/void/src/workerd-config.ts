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
 * under which workerd keeps data (`WORKER_NAME`, `withLocalIdentifier`).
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
 * The name of the Worker in every workerd build. workerd keeps the data of a Durable Object class
 * under the name of its Worker. In the build's config that is the name of the Worker on
 * Cloudflare (`cloudflare.name`, or else the name of the package), and an app whose name changes
 * would start with empty Durable Objects, without an error.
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
 * The keys workerd reads in `triggers`, `queues` and `workflows`, by the path of the record that
 * has them. A record in a list has the path of the list. workerd does not start with another
 * key, such as the `delivery_delay` of a queue producer, and then names the keys that it reads
 * there. It does not start either with a key that it reads only to refuse it: the `script_name`
 * and the `schedules` of a Workflow.
 */
const NESTED_KEYS: ReadonlyArray<readonly [path: string, keys: ReadonlyArray<string>]> = [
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

/** The names that workerd accepts for a Workflow. It does not start with another. */
const WORKFLOW_NAME = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/;

/**
 * The `secrets` keys that are converted. workerd does not read `secrets`, where a build names
 * the secrets that the Worker requires. Each name is written as a Secrets Store binding instead
 * (`secrets_store_secrets`), the one binding whose value workerd takes from its environment.
 */
const SECRETS_KEYS = ['required'];

/** workerd reads the secret `<name>` from the environment variable `WORKERD_SECRET_<NAME>`. */
const SECRET_VARIABLE_PREFIX = 'WORKERD_SECRET_';

/**
 * A name that workerd turns into a variable name by changing only the case of its letters. It
 * replaces every other character with `_`.
 */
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

const list = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' });

/**
 * A KV namespace, R2 bucket or Workflow of a config, with the name of its binding as the
 * identifier `key`. In the build's config, the `id` of a namespace and the `bucket_name` of a
 * bucket identify resources of a Cloudflare account, or are placeholders until the app has such
 * resources. The `name` of a Workflow is its name in that account: the name of the Worker and of
 * its file, or the one that the app's Cloudflare config sets. Data that followed them would be
 * gone, without an error, once the app is also deployed to Cloudflare or gets another name
 * there. The name of the binding changes only with the code that uses it.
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
 * `secrets` that are not converted, those of `assets`, and those of `NESTED_KEYS`, where a key
 * of an entry of a list is named after the list, as `queues.consumers.<key>`. A field without a
 * value counts as absent.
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
 * Why workerd could not keep the instances of a Workflow of `config` under the name of its
 * binding, one message each. A build names every Workflow after its binding
 * (`withLocalIdentifier`), and workerd does not start with a Workflow name that is longer than
 * 64 characters or has a character other than letters, digits, underscores and hyphens.
 */
export function findWorkerdWorkflowNameProblems(
  config: Readonly<WorkerConfigFields>,
): Array<string> {
  const { workflows } = config;
  if (!Array.isArray(workflows)) {
    return [];
  }
  return workflows.flatMap((workflow: unknown) =>
    isRecord(workflow) &&
    typeof workflow.binding === 'string' &&
    !WORKFLOW_NAME.test(workflow.binding)
      ? [
          `workflows: target: 'workerd' cannot keep the instances of the Workflow with the binding ${JSON.stringify(workflow.binding)}. workerd keeps them under the name of the binding, which can have up to 64 letters, digits, underscores and hyphens. Rename the file of the Workflow in workflows/, or set a shorter name in its definition.`,
        ]
      : [],
  );
}

/**
 * Why a build could not keep the data that bindings of `config` share, one message each. Two KV
 * bindings with one `id`, two R2 bindings with one `bucket_name` and two Workflow bindings with
 * one `name` are one resource on Cloudflare and in the dev server. A build names each resource
 * after its own binding (`withLocalIdentifier`), so each binding would get data of its own,
 * without an error. Entries without an identifier share nothing.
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

/**
 * Why workerd could not start with the queue consumers of `config`, one message each. It does
 * not start when a queue has more than one consumer (`queue "jobs" has more than one consumer`),
 * and neither does the dev server. A build adds the consumer of each queue in `queues/` to those
 * of the app's own Cloudflare config, so a consumer there for the same queue is a second one.
 */
export function findWorkerdQueueConsumerProblems(
  config: Readonly<WorkerConfigFields>,
): Array<string> {
  const consumers: unknown = isRecord(config.queues) ? config.queues.consumers : undefined;
  if (!Array.isArray(consumers)) {
    return [];
  }
  const counts = new Map<string, number>();
  for (const consumer of consumers as Array<unknown>) {
    if (isRecord(consumer) && typeof consumer.queue === 'string') {
      counts.set(consumer.queue, (counts.get(consumer.queue) ?? 0) + 1);
    }
  }
  return [...counts].flatMap(([queue, count]) =>
    count > 1
      ? [
          `queues: target: 'workerd' cannot run the queue ${JSON.stringify(queue)} with ${count} consumers. workerd does not start with more than one consumer of a queue. A file in queues/ is the consumer of its queue: remove the other consumer of ${JSON.stringify(queue)} from the "cloudflare" settings in void.config.ts.`,
        ]
      : [],
  );
}

/**
 * Why workerd could not run the KV namespaces, R2 buckets, queues and Workflows of `config` as a
 * build writes them, one message each. No list of fields or keys finds these: each field is one
 * that workerd reads.
 */
export function findWorkerdResourceProblems(config: Readonly<WorkerConfigFields>): Array<string> {
  return [
    ...findWorkerdSharedDataProblems(config),
    ...findWorkerdQueueConsumerProblems(config),
    ...findWorkerdWorkflowNameProblems(config),
  ];
}

/**
 * The environment variable from which standalone workerd reads the server env value `key`: the
 * name of its secret, in upper case, after a fixed prefix.
 */
export function workerdServerEnvVariable(key: string): string {
  return `${SECRET_VARIABLE_PREFIX}${key.toUpperCase()}`;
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
 * reads the variable `WORKERD_SECRET_<NAME>` for a name in any case, and does not start when
 * two names share a variable.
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
 * Derive the config that standalone workerd reads from the `wrangler.json` a Cloudflare build
 * writes. The result belongs next to a `worker/` directory with the Worker modules and an
 * `assets/` directory with the static assets.
 *
 * The data of the app does not follow its Cloudflare config: the Worker gets one name in every
 * build, and each KV namespace, R2 bucket and Workflow the name of its binding as its identifier.
 *
 * `serverEnvKeys` are the server keys of the app's `env.ts`. Each of them, and each secret that
 * the config requires, becomes a Secrets Store binding (`workerdServerEnvKeys`). The Worker
 * replaces such a binding with its value before the app reads it (`createServerEnvLoader`).
 *
 * Throws when the config has a field that would be lost: the error names every such field.
 * Throws too when workerd could not read a server env value, or could not run a resource as it
 * is written (`findWorkerdResourceProblems`).
 */
export function deriveWorkerdConfig(
  config: Readonly<WorkerConfigFields>,
  serverEnvKeys: ReadonlyArray<string> = [],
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
    ...findWorkerdResourceProblems(config),
  ];
  if (problems.length > 0) {
    throw new Error(problems.join('\n'));
  }

  const derived: WorkerConfigFields = {};
  for (const field of WRITTEN_FIELDS) {
    if (field === 'name') {
      // Also for a config without a name, where workerd would choose one.
      derived.name = WORKER_NAME;
      continue;
    }
    if (config[field] === undefined) {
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
      const resources = config[field];
      derived[field] = Array.isArray(resources)
        ? resources.map((resource: unknown) =>
            // An entry without a binding is left to workerd, which refuses it.
            isRecord(resource) && typeof resource.binding === 'string'
              ? withLocalIdentifier(resource, key)
              : structuredClone(resource),
          )
        : structuredClone(resources);
    } else {
      derived[field] = structuredClone(config[field]);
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

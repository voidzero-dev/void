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
 * the new layout, and `name`, `kv_namespaces` and `r2_buckets` get the identifiers under which
 * workerd keeps data (`WORKER_NAME`, `withLocalIdentifier`).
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
 * A KV namespace or R2 bucket of a config, with the name of its binding as the identifier
 * `key`. workerd keeps the data of a namespace under its `id` and that of a bucket under its
 * `bucket_name`. In the build's config, both identify resources of a Cloudflare account, or are
 * placeholders until the app has such resources. Data that followed them would be gone, without
 * an error, once the app is also deployed to Cloudflare. The name of the binding changes only
 * with the code that uses it.
 */
function withLocalIdentifier(
  resource: Readonly<WorkerConfigFields>,
  key: 'id' | 'bucket_name',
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

/** The keys of the record `config[field]` that are not in `known`, as `<field>.<key>`. */
function unknownKeys(
  config: Readonly<WorkerConfigFields>,
  field: string,
  known: ReadonlyArray<string>,
): Array<string> {
  const record = config[field];
  return isRecord(record)
    ? Object.keys(record)
        .filter((key) => record[key] !== undefined && !known.includes(key))
        .map((key) => `${field}.${key}`)
    : [];
}

/**
 * The fields of a Worker config that the lists above do not let through, in the order of the
 * config, then the `secrets` keys that are not converted and the `assets` keys that workerd
 * does not read, as `secrets.<key>` and `assets.<key>`. A field without a value counts as
 * absent.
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
  );
  return unsupported;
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
 * build, and each KV namespace and R2 bucket the name of its binding as its identifier.
 *
 * `serverEnvKeys` are the server keys of the app's `env.ts`. Each of them, and each secret that
 * the config requires, becomes a Secrets Store binding (`workerdServerEnvKeys`). The Worker
 * replaces such a binding with its value before the app reads it (`createServerEnvLoader`).
 *
 * Throws when the config has a field that would be lost: the error names every such field.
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
  const keyProblems = findWorkerdServerEnvKeyProblems(keys);
  if (keyProblems.length > 0) {
    throw new Error(keyProblems.join('\n'));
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
    } else if (field === 'kv_namespaces' || field === 'r2_buckets') {
      const key = field === 'kv_namespaces' ? 'id' : 'bucket_name';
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

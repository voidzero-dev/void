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

/** Written as they are, in this order. `main` and `assets` are rewritten for the new layout. */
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

/** The `assets` keys workerd reads, in the order they are written. */
const ASSET_KEYS = [
  'binding',
  'directory',
  'html_handling',
  'not_found_handling',
  'run_worker_first',
  'base_path',
];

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

/** The sentence that names the fields a build for `target: "workerd"` refuses. */
export function unsupportedWorkerdFieldsMessage(fields: ReadonlyArray<string>): string {
  const names = fields.map((field) => `"${field}"`).join(', ');
  return fields.length === 1
    ? `workerd: the Worker config field ${names} requires target: "cloudflare". It is not available with target: 'workerd'.`
    : `workerd: the Worker config fields ${names} require target: "cloudflare". They are not available with target: 'workerd'.`;
}

/**
 * The fields of a Worker config that the lists above do not let through, in the order of the
 * config, then the `assets` keys that workerd does not read, as `assets.<key>`. A field without
 * a value counts as absent.
 */
export function findUnsupportedWorkerdFields(config: Readonly<WorkerConfigFields>): Array<string> {
  const unsupported: Array<string> = [];
  for (const [field, value] of Object.entries(config)) {
    if (value === undefined || WRITTEN_FIELDS.includes(field) || DEPLOY_ONLY_FIELDS.has(field)) {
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
  const { assets } = config;
  if (isRecord(assets)) {
    unsupported.push(
      ...Object.keys(assets)
        .filter((key) => assets[key] !== undefined && !ASSET_KEYS.includes(key))
        .map((key) => `assets.${key}`),
    );
  }
  return unsupported;
}

/**
 * Derive the config that standalone workerd reads from the `wrangler.json` a Cloudflare build
 * writes. The result belongs next to a `worker/` directory with the Worker modules and an
 * `assets/` directory with the static assets.
 *
 * Throws when the config has a field that would be lost: the error names every such field.
 */
export function deriveWorkerdConfig(config: Readonly<WorkerConfigFields>): WorkerConfigFields {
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

  const derived: WorkerConfigFields = {};
  for (const field of WRITTEN_FIELDS) {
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
    } else {
      derived[field] = structuredClone(config[field]);
    }
  }
  return derived;
}

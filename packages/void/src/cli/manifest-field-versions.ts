import {
  AI_SEARCH_MANIFEST_VERSION,
  ANALYTICS_AND_MEDIA_MANIFEST_VERSION,
  APP_CALLS_MANIFEST_VERSION,
  APP_CALL_SOCKETS_MANIFEST_VERSION,
  ARTIFACTS_MANIFEST_VERSION,
  BROWSER_MANIFEST_VERSION,
  DURABLE_OBJECTS_MANIFEST_VERSION,
  FLAGS_MANIFEST_VERSION,
  IMAGES_MANIFEST_VERSION,
  PIPELINES_MANIFEST_VERSION,
  RATE_LIMITS_MANIFEST_VERSION,
  SANDBOX_IMAGES_MANIFEST_VERSION,
  STORAGE_MANIFEST_VERSION,
  VECTORIZE_MANIFEST_VERSION,
  WORKER_LOADERS_MANIFEST_VERSION,
  WORKER_SETTINGS_MANIFEST_VERSION,
  WORKFLOWS_MANIFEST_VERSION,
  isRecord,
} from '@void/deploy-core';
import type { DeployManifest } from '@void/deploy-core';

/** A manifest under construction. Its version follows from the finished fields. */
export type UnversionedManifest = Omit<DeployManifest, 'version'>;

/** The object whose fields a value holds: itself, or each item of a list or a map (`*`). */
type ManifestObject<Value> = Value extends string | number | boolean
  ? never
  : Value extends ReadonlyArray<infer Item>
    ? ManifestObject<Item>
    : string extends keyof Value
      ? [ManifestObject<Value[string]>] extends [never]
        ? never
        : { '*': Value[string] }
      : Value;

/**
 * A value's version. An object can't have one number for all of its fields: it lists each of them,
 * at any depth. A boolean can have one for each value.
 */
type ManifestVersions<Value> = [Value] extends [boolean]
  ? number | { readonly true: number; readonly false: number }
  : [ManifestObject<Value>] extends [never]
    ? number
    : {
        readonly [Field in keyof Required<ManifestObject<Value>>]: ManifestVersions<
          NonNullable<ManifestObject<Value>[Field]>
        >;
      };

const ROUTING_RULE_VERSIONS = { source: 3, destination: 3, status: 3, host: 3 };

/**
 * The manifest version a build needs for each field it sets. A platform ignores fields it doesn't
 * know but refuses versions it doesn't know, and a prepared build reaches it without the
 * `/capabilities` checks of `void deploy`. So every field is listed here, also inside other
 * fields, and a new one doesn't compile until it is.
 *
 * Every platform that accepts a deploy knows version 3. Fields it may ignore without harm have it
 * too. A field that came without a version of its own takes the first version released with it or
 * after it. A later one also refuses the releases in between, which do know the field.
 */
const MANIFEST_VERSIONS: ManifestVersions<UnversionedManifest> = {
  assetManifestVersion: 3,
  emailProtocolVersion: 3,
  auth: 3,
  migrations: {
    dialect: 3,
    pending: 3,
    // An older platform saves a restore point more often, and doesn't check rollbacks with it.
    names: 3,
    protocolVersion: 3,
    classifierVersion: 3,
    migrationListHash: 3,
    stability: 3,
  },
  schedules: { name: 3, cron: 3 },
  ssr: 3,
  framework: 3,
  type: 3,
  static: 3,
  revalidate: 3,
  revalidateQueryAllowlist: 3,
  pages: { pattern: 3, revalidate: 3 },
  pathRevalidate: 3,
  // A platform that ignores it sends stored pages without middleware, as before it was added.
  pageMiddleware: 3,
  prerender: 3,
  assetConfig: { not_found_handling: 3, html_handling: 3, run_worker_first: 3 },
  vars: 3,
  workerMain: 3,
  compatibilityDate: 3,
  compatibilityFlags: 3,
  // A platform that ignores it treats every deployment the same way.
  filesFirst: 3,
  hashedAssetsPrefix: 3,
  headerRules: { pattern: 3, headers: 3 },
  redirectRules: ROUTING_RULE_VERSIONS,
  fallbackRules: ROUTING_RULE_VERSIONS,
  websocket: {
    routes: {
      pattern: 3,
      filePath: 3,
      className: 3,
      bindingName: 3,
      mode: 3,
      hasAuthGate: 3,
    },
    classes: 3,
    migrations: { tag: 3, newClasses: 3, newSqliteClasses: 3, deletedClasses: 3 },
  },
  live: {
    bindingName: 3,
    className: 3,
    storage: 3,
    classes: 3,
    migrations: { tag: 3, newSqliteClasses: 3 },
  },
  // Only a hint: a platform that ignores it waits for the Worker another way.
  workerReadiness: 3,
  // Only `void deploy --skip-migrations` sets it, after it checked the platform.
  migrationMode: 3,
  bindings: {
    d1: 3,
    kv: 3,
    r2: 3,
    ai: 3,
    hyperdrive: 3,
    browser: BROWSER_MANIFEST_VERSION,
    images: IMAGES_MANIFEST_VERSION,
    workersAi: WORKER_SETTINGS_MANIFEST_VERSION,
    versionMetadata: WORKER_SETTINGS_MANIFEST_VERSION,
    flagship: FLAGS_MANIFEST_VERSION,
    artifacts: ARTIFACTS_MANIFEST_VERSION,
    aiSearch: AI_SEARCH_MANIFEST_VERSION,
    rateLimits: {
      name: RATE_LIMITS_MANIFEST_VERSION,
      namespace_id: RATE_LIMITS_MANIFEST_VERSION,
      simple: { limit: RATE_LIMITS_MANIFEST_VERSION, period: RATE_LIMITS_MANIFEST_VERSION },
      scope: RATE_LIMITS_MANIFEST_VERSION,
    },
    analyticsEngine: {
      name: ANALYTICS_AND_MEDIA_MANIFEST_VERSION,
      dataset: ANALYTICS_AND_MEDIA_MANIFEST_VERSION,
    },
    media: ANALYTICS_AND_MEDIA_MANIFEST_VERSION,
    workerLoaders: { name: WORKER_LOADERS_MANIFEST_VERSION },
    vectorize: {
      name: VECTORIZE_MANIFEST_VERSION,
      indexName: VECTORIZE_MANIFEST_VERSION,
      dimensions: VECTORIZE_MANIFEST_VERSION,
      metric: VECTORIZE_MANIFEST_VERSION,
      metadataIndexes: VECTORIZE_MANIFEST_VERSION,
    },
    pipeline: PIPELINES_MANIFEST_VERSION,
  },
  durableObjects: {
    bindings: {
      bindingName: DURABLE_OBJECTS_MANIFEST_VERSION,
      className: DURABLE_OBJECTS_MANIFEST_VERSION,
      storage: DURABLE_OBJECTS_MANIFEST_VERSION,
    },
    // Only the platform writes it.
    runtime: {
      protocol: DURABLE_OBJECTS_MANIFEST_VERSION,
      namespaces: DURABLE_OBJECTS_MANIFEST_VERSION,
    },
  },
  storage: { locationHint: STORAGE_MANIFEST_VERSION },
  queues: {
    name: 3,
    bindingName: 3,
    maxBatchSize: 3,
    maxBatchTimeout: 3,
    // Released in 1.10.0, as was version 5.
    maxConcurrency: 5,
    maxRetries: 3,
    retryDelay: 3,
  },
  // Released in 1.4.0; version 5 followed in 1.10.0. Older platforms never redirect.
  alwaysUseHttps: { true: 5, false: 3 },
  // Released in 1.11.0; version 6 followed in 1.13.0. Older platforms always turn it on.
  database: { readReplication: { true: 3, false: 6 } },
  workflows: {
    bindingName: WORKFLOWS_MANIFEST_VERSION,
    className: WORKFLOWS_MANIFEST_VERSION,
    settings: {
      limits: { steps: WORKFLOWS_MANIFEST_VERSION },
      concurrency: { limit: WORKFLOWS_MANIFEST_VERSION },
      default_retention: {
        success_retention: WORKFLOWS_MANIFEST_VERSION,
        error_retention: WORKFLOWS_MANIFEST_VERSION,
      },
      schedules: { cron: WORKFLOWS_MANIFEST_VERSION },
      jurisdiction: WORKFLOWS_MANIFEST_VERSION,
    },
  },
  limits: { cpuMs: 3, subRequests: WORKER_SETTINGS_MANIFEST_VERSION },
  placement: { mode: WORKER_SETTINGS_MANIFEST_VERSION, hint: WORKER_SETTINGS_MANIFEST_VERSION },
  apps: { '*': { project: APP_CALLS_MANIFEST_VERSION } },
  callers: { '*': { project: APP_CALLS_MANIFEST_VERSION } },
  appCallRoutes: {
    pattern: APP_CALLS_MANIFEST_VERSION,
    methods: APP_CALLS_MANIFEST_VERSION,
    apps: APP_CALLS_MANIFEST_VERSION,
  },
  appCallSocketRoutes: {
    pattern: APP_CALL_SOCKETS_MANIFEST_VERSION,
    methods: APP_CALL_SOCKETS_MANIFEST_VERSION,
    apps: APP_CALL_SOCKETS_MANIFEST_VERSION,
  },
  // Released in 1.21.0, as was version 19.
  subdomains: 19,
  sandbox: {
    bindingName: 3,
    className: 3,
    containerName: 3,
    image: 3,
    images: SANDBOX_IMAGES_MANIFEST_VERSION,
    // Platforms that only know named sizes refuse numbers by themselves.
    instanceType: { vcpu: 3, memoryMib: 3, diskMb: 3 },
    maxInstances: 3,
    migrations: { tag: 3, newSqliteClasses: 3, deletedClasses: 3 },
    runtime: { protocol: 3, controller: 3 },
    controllerProtocol: 3,
  },
};

type VersionTable = { readonly [field: string]: number | VersionTable };

/** The newest version among the fields a value sets, and at least the oldest in its table. */
function newestVersion(value: unknown, versions: number | VersionTable): number {
  if (typeof versions === 'number') {
    return versions;
  }
  const oldest = Math.min(
    ...Object.values(versions).map((version) => newestVersion(undefined, version)),
  );
  if (Array.isArray(value)) {
    return Math.max(oldest, ...value.map((item: unknown) => newestVersion(item, versions)));
  }
  if (!isRecord(value)) {
    return newestVersion(undefined, versions[String(value)] ?? oldest);
  }
  const used = Object.entries(value).filter(([, field]) => field !== undefined && field !== null);
  return Math.max(
    oldest,
    ...used.map(([name, field]) => newestVersion(field, versions['*'] ?? versions[name] ?? oldest)),
  );
}

/** The lowest version that makes every platform without one of the manifest's features refuse it. */
export function requiredManifestVersion(manifest: UnversionedManifest): number {
  return newestVersion(manifest, MANIFEST_VERSIONS);
}

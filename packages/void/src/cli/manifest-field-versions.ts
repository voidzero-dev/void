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
} from '@void/deploy-core';
import type { DeployManifest } from '@void/deploy-core';

/** A manifest under construction. Its version follows from the finished fields. */
export type UnversionedManifest = Omit<DeployManifest, 'version'>;

/** For fields every platform that accepts a deploy knows, and ones it may ignore without harm. */
const FIRST_MANIFEST_VERSION = 3;

/** A field's version, or how to tell it from the value when only some values need a newer one. */
type ManifestFieldVersions<Fields> = {
  readonly [Field in keyof Required<Fields>]:
    | number
    | ((value: NonNullable<Fields[Field]>) => number);
};

const BINDING_VERSIONS: ManifestFieldVersions<DeployManifest['bindings']> = {
  d1: FIRST_MANIFEST_VERSION,
  kv: FIRST_MANIFEST_VERSION,
  r2: FIRST_MANIFEST_VERSION,
  ai: FIRST_MANIFEST_VERSION,
  hyperdrive: FIRST_MANIFEST_VERSION,
  browser: BROWSER_MANIFEST_VERSION,
  images: IMAGES_MANIFEST_VERSION,
  workersAi: WORKER_SETTINGS_MANIFEST_VERSION,
  versionMetadata: WORKER_SETTINGS_MANIFEST_VERSION,
  flagship: FLAGS_MANIFEST_VERSION,
  artifacts: ARTIFACTS_MANIFEST_VERSION,
  aiSearch: AI_SEARCH_MANIFEST_VERSION,
  rateLimits: RATE_LIMITS_MANIFEST_VERSION,
  analyticsEngine: ANALYTICS_AND_MEDIA_MANIFEST_VERSION,
  media: ANALYTICS_AND_MEDIA_MANIFEST_VERSION,
  workerLoaders: WORKER_LOADERS_MANIFEST_VERSION,
  vectorize: VECTORIZE_MANIFEST_VERSION,
  pipeline: PIPELINES_MANIFEST_VERSION,
};

/**
 * The manifest version a build needs for each field it sets. A platform ignores fields it doesn't
 * know but refuses versions it doesn't know, and a prepared build reaches it without the
 * `/capabilities` checks of `void deploy`. So every field is listed here, and a new one doesn't
 * compile until it is.
 *
 * A field that came without a version of its own takes the first version released with it or after
 * it. A later one also refuses the releases in between, which do know the field.
 */
const MANIFEST_FIELD_VERSIONS: ManifestFieldVersions<UnversionedManifest> = {
  assetManifestVersion: FIRST_MANIFEST_VERSION,
  emailProtocolVersion: FIRST_MANIFEST_VERSION,
  auth: FIRST_MANIFEST_VERSION,
  migrations: FIRST_MANIFEST_VERSION,
  schedules: FIRST_MANIFEST_VERSION,
  ssr: FIRST_MANIFEST_VERSION,
  framework: FIRST_MANIFEST_VERSION,
  type: FIRST_MANIFEST_VERSION,
  static: FIRST_MANIFEST_VERSION,
  revalidate: FIRST_MANIFEST_VERSION,
  revalidateQueryAllowlist: FIRST_MANIFEST_VERSION,
  pages: FIRST_MANIFEST_VERSION,
  pathRevalidate: FIRST_MANIFEST_VERSION,
  prerender: FIRST_MANIFEST_VERSION,
  assetConfig: FIRST_MANIFEST_VERSION,
  vars: FIRST_MANIFEST_VERSION,
  workerMain: FIRST_MANIFEST_VERSION,
  compatibilityDate: FIRST_MANIFEST_VERSION,
  compatibilityFlags: FIRST_MANIFEST_VERSION,
  hashedAssetsPrefix: FIRST_MANIFEST_VERSION,
  headerRules: FIRST_MANIFEST_VERSION,
  redirectRules: FIRST_MANIFEST_VERSION,
  fallbackRules: FIRST_MANIFEST_VERSION,
  websocket: FIRST_MANIFEST_VERSION,
  live: FIRST_MANIFEST_VERSION,
  // Only a hint: a platform that ignores it waits for the Worker another way.
  workerReadiness: FIRST_MANIFEST_VERSION,
  // Only `void deploy --skip-migrations` sets it, after it checked the platform.
  migrationMode: FIRST_MANIFEST_VERSION,
  bindings: (bindings) => newestFieldVersion(bindings, BINDING_VERSIONS),
  durableObjects: DURABLE_OBJECTS_MANIFEST_VERSION,
  storage: STORAGE_MANIFEST_VERSION,
  // Released in 1.10.0, as was version 5.
  queues: (queues) =>
    queues.some((queue) => queue.maxConcurrency !== undefined) ? 5 : FIRST_MANIFEST_VERSION,
  // Released in 1.4.0; version 5 followed in 1.10.0. Older platforms never redirect.
  alwaysUseHttps: (enabled) => (enabled ? 5 : FIRST_MANIFEST_VERSION),
  // Released in 1.11.0; version 6 followed in 1.13.0. Older platforms always turn it on.
  database: ({ readReplication }) => (readReplication === false ? 6 : FIRST_MANIFEST_VERSION),
  workflows: WORKFLOWS_MANIFEST_VERSION,
  limits: ({ subRequests }) =>
    subRequests === undefined ? FIRST_MANIFEST_VERSION : WORKER_SETTINGS_MANIFEST_VERSION,
  placement: WORKER_SETTINGS_MANIFEST_VERSION,
  apps: APP_CALLS_MANIFEST_VERSION,
  callers: APP_CALLS_MANIFEST_VERSION,
  appCallRoutes: APP_CALLS_MANIFEST_VERSION,
  appCallSocketRoutes: APP_CALL_SOCKETS_MANIFEST_VERSION,
  // Released in 1.21.0, as was version 19.
  subdomains: 19,
  // Platforms that only know named sizes refuse numbers in `instanceType` by themselves.
  sandbox: ({ images }) => (images ? SANDBOX_IMAGES_MANIFEST_VERSION : FIRST_MANIFEST_VERSION),
};

function newestFieldVersion<Fields extends object>(
  fields: Fields,
  versions: ManifestFieldVersions<Fields>,
): number {
  let newest = FIRST_MANIFEST_VERSION;
  for (const field in versions) {
    const value = fields[field];
    if (value !== undefined && value !== null) {
      const version = versions[field];
      newest = Math.max(newest, typeof version === 'function' ? version(value) : version);
    }
  }
  return newest;
}

/** The lowest version that makes every platform without one of the manifest's features refuse it. */
export function requiredManifestVersion(manifest: UnversionedManifest): number {
  return newestFieldVersion(manifest, MANIFEST_FIELD_VERSIONS);
}

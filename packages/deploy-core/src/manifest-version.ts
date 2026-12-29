/**
 * Manifest versions a platform accepts. A client sends the lowest version that
 * covers the features its app uses, so an app keeps deploying to older
 * platforms until it uses a newer feature.
 *
 * Add a version when a platform that predates a manifest field would accept
 * the manifest and silently ignore the field. The new version makes that
 * platform reject the deployment instead. Void's `manifest-field-versions.ts`
 * lists every field with the version it needs.
 */
export const SUPPORTED_MANIFEST_VERSIONS: ReadonlyArray<number> = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
];

/** The first version that can declare custom Durable Objects. */
export const DURABLE_OBJECTS_MANIFEST_VERSION = 4;

/** The first version that can carry R2 creation preferences. */
export const STORAGE_MANIFEST_VERSION = 5;

/** The first version that can declare a Browser Run binding. */
export const BROWSER_MANIFEST_VERSION = 6;

/** The first version that provisions application Workflows. */
export const WORKFLOWS_MANIFEST_VERSION = 7;

/** The first version that provisions a Flagship binding. */
export const FLAGS_MANIFEST_VERSION = 8;

/** The first version that can declare a Cloudflare Images binding. */
export const IMAGES_MANIFEST_VERSION = 9;

/**
 * The first version that can carry Smart Placement, a subrequest limit, a version metadata
 * binding and a named Workers AI binding.
 */
export const WORKER_SETTINGS_MANIFEST_VERSION = 10;

/** The first version that provisions a per-project Cloudflare Artifacts namespace. */
export const ARTIFACTS_MANIFEST_VERSION = 11;

/** The first version that provisions a per-project AI Search namespace. */
export const AI_SEARCH_MANIFEST_VERSION = 12;

/** The first version that binds rate limiters. */
export const RATE_LIMITS_MANIFEST_VERSION = 13;

/** The first version that binds Analytics Engine datasets and Media Transformations. */
export const ANALYTICS_AND_MEDIA_MANIFEST_VERSION = 14;

/** The first version that binds Worker Loaders. */
export const WORKER_LOADERS_MANIFEST_VERSION = 15;

/** The first version that can declare app-to-app calls: `apps` and `callers` (record 0105). */
export const APP_CALLS_MANIFEST_VERSION = 16;

/** The first version that provisions per-project Vectorize indexes. */
export const VECTORIZE_MANIFEST_VERSION = 17;

/** The first version that provisions a per-project pipeline. */
export const PIPELINES_MANIFEST_VERSION = 18;

/** The first version that can let other apps open WebSockets: `appCallSocketRoutes`. */
export const APP_CALL_SOCKETS_MANIFEST_VERSION = 19;

/** The first version that can list several Sandbox images: `sandbox.images`. */
export const SANDBOX_IMAGES_MANIFEST_VERSION = 20;

export function isSupportedManifestVersion(version: unknown): version is number {
  return typeof version === 'number' && SUPPORTED_MANIFEST_VERSIONS.includes(version);
}

/**
 * The error for a version this platform does not support. A version above the
 * lowest, including one skipped in the list, comes from a client ahead of the
 * platform, so the message asks for a platform upgrade; anything else comes
 * from an outdated client.
 */
export function unsupportedManifestVersionMessage(version: unknown): string {
  if (Number.isInteger(version) && Number(version) > Math.min(...SUPPORTED_MANIFEST_VERSIONS)) {
    return `This Void platform does not support deploy manifest version ${version}. Ask its administrator to upgrade the platform runtime with \`void platform upgrade\`.`;
  }
  return 'Unsupported deploy manifest version. Please update void.';
}

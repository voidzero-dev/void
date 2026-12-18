import { isDeepStrictEqual } from 'node:util';
import { isRecord } from '@void/deploy-core';

/**
 * `wrangler secret put` creates a fetch-only draft before attaching a first secret to a Worker.
 * Accept that draft as first-deployment proof only when its complete deployable shape contains no
 * application code configuration or non-secret resource that an ordinary deploy could own.
 */
export function isWranglerSecretOnlyDraft(entry: Record<string, unknown>): boolean {
  if (!isRecord(entry.annotations)) {
    return false;
  }
  const annotationKeys = Object.keys(entry.annotations);
  if (
    entry.annotations['workers/triggered_by'] !== 'secret' ||
    annotationKeys.some((key) => key !== 'workers/triggered_by')
  ) {
    return false;
  }

  if (!isRecord(entry.resources)) {
    return false;
  }
  const { bindings, script, script_runtime: scriptRuntime } = entry.resources;
  if (
    !Array.isArray(bindings) ||
    bindings.length === 0 ||
    !bindings.every(
      (binding) =>
        isRecord(binding) &&
        typeof binding.name === 'string' &&
        binding.name.length > 0 &&
        binding.type === 'secret_text' &&
        Object.keys(binding).every((key) => key === 'name' || key === 'type'),
    )
  ) {
    return false;
  }

  if (
    !isRecord(script) ||
    !Array.isArray(script.handlers) ||
    script.handlers.length !== 1 ||
    script.handlers[0] !== 'fetch' ||
    script.placement_mode !== undefined
  ) {
    return false;
  }

  if (!isRecord(scriptRuntime)) {
    return false;
  }
  const runtimeKeys = Object.keys(scriptRuntime);
  return (
    scriptRuntime.usage_model === 'standard' &&
    // Cloudflare may omit unset limits instead of returning an empty object.
    (scriptRuntime.limits === undefined ||
      (isRecord(scriptRuntime.limits) && Object.keys(scriptRuntime.limits).length === 0)) &&
    runtimeKeys.every((key) => key === 'usage_model' || key === 'limits')
  );
}

// Keep these bytes aligned with the private placeholder written by Void's
// Cloudflare secret transport. Unlike the legacy Wrangler placeholder, cf
// uploads include a compatibility date, so metadata alone cannot distinguish
// them from an existing fetch-only application after a secret update.
export const VOID_SECRET_DRAFT_SOURCE =
  'export default { fetch() { return new Response(""); } };\n';

/** Message on the placeholder that Void's secret transport deploys to a Worker without code. */
export const VOID_SECRET_DRAFT_MESSAGE = 'void:secret-draft';

/**
 * Annotations of a Void secret placeholder, checked before its source is inspected:
 * - the secret transport uploaded and deployed the placeholder and its first secrets in one
 *   Workers API request. Cloudflare labels that `cf_cli` since Void's client sends cf's User-Agent,
 *   and `api` for placeholders that earlier versions uploaded with plain fetch.
 * - `cf_cli`: a later secret change added secrets to the deployed placeholder.
 */
export function isVoidSecretDraftHeader(entry: Record<string, unknown>): boolean {
  if (!isRecord(entry.annotations)) {
    return false;
  }
  const annotations = entry.annotations;
  const keys = Object.keys(annotations);
  if (keys.length === 1) {
    return entry.source === 'cf_cli' && annotations['workers/triggered_by'] === 'secret';
  }
  return (
    (entry.source === 'cf_cli' || entry.source === 'api') &&
    keys.length === 2 &&
    annotations['workers/message'] === VOID_SECRET_DRAFT_MESSAGE &&
    annotations['workers/triggered_by'] === 'create_version_api'
  );
}

/** Prove a Void secret placeholder from the exact immutable version's source. */
export function isVoidSecretOnlyDraft(
  entry: Record<string, unknown>,
): entry is Record<string, unknown> & { bindings: Array<{ name: string; type: 'secret_text' }> } {
  const metadataFields = new Set([
    'id',
    'number',
    'startup_time_ms',
    'created_on',
    'source',
    'author_id',
    'author_email',
    'urls',
    'annotations',
    'compatibility_date',
    'usage_model',
    'main_module',
    'modules',
    'bindings',
    'env',
    // Void's version reader adds the scripts API's view of the same version.
    'resources',
  ]);
  if (
    Object.keys(entry).some((key) => !metadataFields.has(key)) ||
    !isVoidSecretDraftHeader(entry) ||
    entry.main_module !== 'index.js' ||
    !Array.isArray(entry.urls) ||
    entry.urls.length !== 0 ||
    !Array.isArray(entry.modules) ||
    entry.modules.length !== 1 ||
    !Array.isArray(entry.bindings) ||
    entry.bindings.length === 0
  ) {
    return false;
  }
  const module: unknown = entry.modules[0];
  if (
    !isRecord(module) ||
    Object.keys(module).length !== 3 ||
    module.name !== 'index.js' ||
    module.content_type !== 'application/javascript+module' ||
    module.content_base64 !== btoa(VOID_SECRET_DRAFT_SOURCE)
  ) {
    return false;
  }
  const names = new Set<string>();
  for (const binding of entry.bindings) {
    if (
      !isRecord(binding) ||
      Object.keys(binding).length !== 2 ||
      typeof binding.name !== 'string' ||
      binding.name.length === 0 ||
      names.has(binding.name) ||
      binding.type !== 'secret_text'
    ) {
      return false;
    }
    names.add(binding.name);
  }
  if (
    entry.env !== undefined &&
    (!isRecord(entry.env) ||
      Object.keys(entry.env).length !== names.size ||
      Object.entries(entry.env).some(
        ([name, binding]) =>
          !names.has(name) ||
          !isRecord(binding) ||
          Object.keys(binding).length !== 1 ||
          binding.type !== 'secret_text',
      ))
  ) {
    return false;
  }
  // Never use a scripts API view that contradicts the placeholder as proof of an empty application.
  return entry.resources === undefined || isPlaceholderResources(entry.resources, entry);
}

/**
 * The scripts API's view of a placeholder version: the same secret bindings, a lone fetch
 * handler, and a standard runtime with no limits, placement or Durable Object migrations.
 */
function isPlaceholderResources(resources: unknown, entry: Record<string, unknown>): boolean {
  if (
    !isRecord(resources) ||
    Object.keys(resources).some(
      (key) => key !== 'bindings' && key !== 'script' && key !== 'script_runtime',
    ) ||
    !Array.isArray(resources.bindings) ||
    !isDeepStrictEqual(resources.bindings, entry.bindings)
  ) {
    return false;
  }
  const { script, script_runtime: runtime } = resources;
  if (
    script !== undefined &&
    (!isRecord(script) ||
      !isDeepStrictEqual(script.handlers, ['fetch']) ||
      script.placement_mode !== undefined ||
      script.named_handlers !== undefined)
  ) {
    return false;
  }
  return (
    runtime === undefined ||
    (isRecord(runtime) &&
      runtime.usage_model === 'standard' &&
      (runtime.limits === undefined ||
        (isRecord(runtime.limits) && Object.keys(runtime.limits).length === 0)) &&
      (runtime.compatibility_date === undefined ||
        runtime.compatibility_date === entry.compatibility_date) &&
      Object.keys(runtime).every(
        (key) => key === 'usage_model' || key === 'limits' || key === 'compatibility_date',
      ))
  );
}

/**
 * One Worker upload model for every way Void uploads a Worker: native version uploads
 * (the Workers beta API, JSON), and script, dispatch-script and preview uploads (multipart).
 * Bindings and settings are shared; only the encoding differs.
 */

/** A module type, as `@cloudflare/config` and Wrangler name them. */
export type CloudflareWorkerModuleType =
  | 'esm'
  | 'cjs'
  | 'wasm'
  | 'text'
  | 'data'
  | 'json'
  | 'sourcemap';

const MODULE_CONTENT_TYPES: Readonly<Record<CloudflareWorkerModuleType, string>> = {
  esm: 'application/javascript+module',
  cjs: 'application/javascript',
  wasm: 'application/wasm',
  text: 'text/plain',
  data: 'application/octet-stream',
  // Cloudflare classifies JSON modules by name and stores them as text, as cf uploads them.
  json: 'text/plain',
  sourcemap: 'application/source-map',
};

/** The Content-Type Cloudflare uses to classify a module of this type. */
export function cloudflareModuleContentType(type: CloudflareWorkerModuleType): string {
  return MODULE_CONTENT_TYPES[type];
}

export type CloudflareWorkerModule = Readonly<{
  /** The module's path relative to the bundle root, with forward slashes. */
  name: string;
  type: CloudflareWorkerModuleType;
  content: Uint8Array<ArrayBuffer> | Blob | string;
}>;

type Named<Type extends string, Fields = unknown> = Readonly<{ name: string; type: Type }> &
  Readonly<Fields>;

/** Bindings that carry nothing but their name. */
type CloudflareSimpleBindingType =
  | 'ai'
  | 'analytics'
  | 'assets'
  | 'browser'
  | 'images'
  | 'media'
  | 'otlp'
  | 'stream'
  | 'version_metadata'
  | 'worker_loader';

/**
 * A binding in Cloudflare's upload metadata, in Cloudflare's own field names. Covers every
 * binding native deploys, the installer and the platform send; a binding type Void does not
 * know goes in `unsafeBindings` instead.
 */
export type CloudflareWorkerBinding =
  | Named<CloudflareSimpleBindingType>
  | Named<'plain_text', { text: string }>
  | Named<'secret_text', { text: string }>
  | Named<'json', { json: unknown }>
  /** Keeps the binding of the same name from the live version, or from `version_id`. */
  | Named<'inherit', { version_id?: string; old_name?: string }>
  // Cloudflare accepts the database as `id`, as Wrangler sends it, or as `database_id`.
  | Named<'d1', { database_id: string } | { id: string }>
  | Named<'kv_namespace', { namespace_id: string }>
  | Named<'r2_bucket', { bucket_name: string; jurisdiction?: string }>
  | Named<'queue', { queue_name: string; delivery_delay?: number }>
  | Named<'hyperdrive', { id: string }>
  | Named<
      'service',
      {
        service: string;
        entrypoint?: string;
        environment?: string;
        /** Fixed by Cloudflare on the binding; the callee reads it as `ctx.props`. */
        props?: Readonly<Record<string, unknown>>;
      }
    >
  | Named<
      'durable_object_namespace',
      {
        class_name?: string;
        script_name?: string;
        namespace_id?: string;
        environment?: string;
        dispatch_namespace?: string;
      }
    >
  | Named<'workflow', { workflow_name: string; class_name?: string; script_name?: string }>
  | Named<
      'dispatch_namespace',
      {
        namespace: string;
        outbound?: Readonly<{
          worker?: Readonly<{ service?: string; environment?: string; entrypoint?: string }>;
          params?: ReadonlyArray<Readonly<{ name: string }>>;
        }>;
      }
    >
  | Named<'analytics_engine', { dataset?: string }>
  | Named<
      'send_email',
      {
        destination_address?: string;
        allowed_destination_addresses?: ReadonlyArray<string>;
        allowed_sender_addresses?: ReadonlyArray<string>;
      }
    >
  | Named<
      'ratelimit',
      {
        namespace_id: string;
        simple: Readonly<{ limit: number; period: number; mitigation_timeout?: number }>;
        /** Count requests across all of Cloudflare's locations, not in each one. */
        scope?: 'global';
      }
    >
  | Named<'secrets_store_secret', { store_id: string; secret_name: string }>
  | Named<'vectorize', { index_name: string }>
  | Named<'mtls_certificate', { certificate_id: string }>
  | Named<'pipelines', { stream: string }>
  | Named<'flagship', { app_id: string }>
  | Named<'artifacts', { namespace: string }>
  | Named<'agent_memory', { namespace: string }>
  | Named<'ai_search', { instance_name: string; namespace?: string }>
  | Named<'ai_search_namespace', { namespace: string }>
  | Named<'federated_credential', { provider: string } & Readonly<Record<string, unknown>>>
  | Named<'k2', { stream: string }>
  | Named<'logfwdr', { destination: string }>
  | Named<'oidc_token', { audience: string; alg?: string }>
  | Named<'realtimekit', { app_id: string }>
  | Named<'vpc_network', { network_id: string } | { tunnel_id: string }>
  | Named<'vpc_service', { service_id: string }>;

/**
 * A binding sent exactly as given, for binding types Void has no model of (cf's `unsafe:`
 * bindings). Kept apart from `bindings` so a typo in a known binding still fails type checking.
 */
export type CloudflareUnsafeWorkerBinding = Readonly<{ name: string; type: string }> &
  Readonly<Record<string, unknown>>;

export type CloudflareWorkerMigrationStep = Readonly<{
  new_classes?: ReadonlyArray<string>;
  new_sqlite_classes?: ReadonlyArray<string>;
  deleted_classes?: ReadonlyArray<string>;
  renamed_classes?: ReadonlyArray<Readonly<{ from: string; to: string }>>;
  transferred_classes?: ReadonlyArray<Readonly<{ from: string; from_script: string; to: string }>>;
}>;

/** Durable Object migrations for a script upload. Version uploads do not take them. */
export type CloudflareWorkerMigrations = Readonly<{
  old_tag?: string;
  new_tag?: string;
  steps?: ReadonlyArray<CloudflareWorkerMigrationStep>;
}> &
  CloudflareWorkerMigrationStep;

export type CloudflareWorkerAssets = Readonly<{
  /** The completion token of an asset upload session. */
  jwt: string;
  config?: Readonly<{
    base_path?: string;
    html_handling?: string;
    not_found_handling?: string;
    run_worker_first?: boolean | ReadonlyArray<string>;
  }>;
}>;

export type CloudflareWorkerObservability = Readonly<{
  enabled: boolean;
  head_sampling_rate?: number;
  logs?: Readonly<{
    enabled?: boolean;
    head_sampling_rate?: number;
    invocation_logs?: boolean;
    persist?: boolean;
    destinations?: ReadonlyArray<string>;
  }>;
  traces?: Readonly<{
    enabled?: boolean;
    head_sampling_rate?: number;
    persist?: boolean;
    destinations?: ReadonlyArray<string>;
  }>;
}>;

export type CloudflareWorkerPlacement = Readonly<{
  mode?: 'smart' | 'off' | 'targeted';
  hint?: string;
  region?: string;
  host?: string;
  hostname?: string;
}>;

export type CloudflareWorkerTailConsumer = Readonly<{
  service: string;
  environment?: string;
  namespace?: string;
}>;

export type CloudflareWorkerContainer = Readonly<{
  name: string;
  class_name: string;
  /** Prepared image references by name. */
  images?: Readonly<Record<string, string>>;
}>;

/** How Durable Objects move to new code when a version is deployed. */
export type CloudflareWorkerCodeUpdateStrategy = Readonly<
  { mode: 'immediate' } | { mode: 'deferred'; max_delay?: number }
>;

export type CloudflarePackageDependency = Readonly<{
  name: string;
  packageJsonVersion: string;
  installedVersion: string;
}>;

/** Everything about a Worker upload except its module bytes. */
export type CloudflareWorkerScript = Readonly<{
  mainModule: string;
  compatibilityDate?: string;
  compatibilityFlags?: ReadonlyArray<string>;
  bindings?: ReadonlyArray<CloudflareWorkerBinding>;
  unsafeBindings?: ReadonlyArray<CloudflareUnsafeWorkerBinding>;
  /** Binding types Cloudflare keeps from the current version when this upload omits them. */
  keepBindings?: ReadonlyArray<string>;
  /** Cloudflare's `exports` map, as `@cloudflare/config` resolves it. */
  exports?: Readonly<Record<string, unknown>>;
  containers?: ReadonlyArray<CloudflareWorkerContainer>;
  assets?: CloudflareWorkerAssets;
  /** Keep the current version's assets instead of attaching new ones. */
  keepAssets?: boolean;
  observability?: CloudflareWorkerObservability;
  logpush?: boolean;
  tailConsumers?: ReadonlyArray<CloudflareWorkerTailConsumer>;
  placement?: CloudflareWorkerPlacement;
  limits?: Readonly<{ cpu_ms?: number; subrequests?: number }>;
  cacheOptions?: Readonly<{ enabled?: boolean; cross_version_cache?: boolean }>;
  migrations?: CloudflareWorkerMigrations;
  tags?: ReadonlyArray<string>;
  annotations?: Readonly<{ 'workers/message'?: string; 'workers/tag'?: string }>;
  usageModel?: 'standard' | 'bundled' | 'unbound';
  codeUpdateStrategy?: CloudflareWorkerCodeUpdateStrategy;
  packageDependencies?: ReadonlyArray<CloudflarePackageDependency>;
}>;

export type CloudflareWorkerUpload = CloudflareWorkerScript &
  Readonly<{ modules: ReadonlyArray<CloudflareWorkerModule> }>;

/** The upload metadata Cloudflare reads, in its own field names. */
export type CloudflareWorkerMetadata = Readonly<{
  main_module: string;
  bindings: Array<CloudflareWorkerBinding | CloudflareUnsafeWorkerBinding>;
}> &
  Readonly<Record<string, unknown>>;

function optional(key: string, value: unknown): Record<string, unknown> {
  return value === undefined ? {} : { [key]: value };
}

/**
 * The metadata of a Worker upload, shared by the multipart and JSON encoders and by the
 * platform's streamed upload body. Unset settings are left out, so Cloudflare applies its
 * own defaults.
 */
export function cloudflareWorkerMetadata(script: CloudflareWorkerScript): CloudflareWorkerMetadata {
  return {
    main_module: script.mainModule,
    ...optional('compatibility_date', script.compatibilityDate),
    ...optional('compatibility_flags', script.compatibilityFlags),
    bindings: [...(script.bindings ?? []), ...(script.unsafeBindings ?? [])],
    ...optional('keep_bindings', script.keepBindings),
    ...optional('migrations', script.migrations),
    ...optional('assets', script.assets),
    ...optional('keep_assets', script.keepAssets),
    ...optional('observability', script.observability),
    ...optional('logpush', script.logpush),
    ...optional('tail_consumers', script.tailConsumers),
    ...optional('placement', script.placement),
    ...optional('limits', script.limits),
    ...optional('cache_options', script.cacheOptions),
    ...optional('exports', script.exports),
    ...optional('containers', script.containers),
    ...optional('tags', script.tags),
    ...optional('annotations', script.annotations),
    ...optional('usage_model', script.usageModel),
    ...optional('code_update_strategy', script.codeUpdateStrategy),
    ...optional('package_dependencies', script.packageDependencies),
  };
}

/**
 * Base64 of `bytes`. Node 24 has no `toBase64`, so it converts in chunks, and a large module never
 * becomes one huge argument list.
 */
export function encodeBase64(bytes: Uint8Array & { toBase64?: () => string }): string {
  if (bytes.toBase64) {
    return bytes.toBase64();
  }
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x80_00) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x80_00));
  }
  return btoa(binary);
}

async function moduleBytes(content: CloudflareWorkerModule['content']): Promise<Uint8Array> {
  if (typeof content === 'string') {
    return new TextEncoder().encode(content);
  }
  if (content instanceof Uint8Array) {
    return content;
  }
  return new Uint8Array(await content.arrayBuffer());
}

/**
 * The JSON body of `POST /accounts/{account}/workers/workers/{worker}/versions`: the
 * metadata with each module inline as base64. This is the only upload endpoint that takes a
 * version ID as the source of inherited bindings.
 */
export async function encodeWorkerVersionBody(
  upload: CloudflareWorkerUpload,
): Promise<Record<string, unknown>> {
  const modules: Array<{ name: string; content_type: string; content_base64: string }> = [];
  for (const module of upload.modules) {
    modules.push({
      name: module.name,
      content_type: cloudflareModuleContentType(module.type),
      content_base64: encodeBase64(await moduleBytes(module.content)),
    });
  }
  return { ...cloudflareWorkerMetadata(upload), modules };
}

/**
 * The multipart body of a script upload (`PUT .../workers/scripts/{script}`, dispatch-script
 * PUTs and preview uploads): a `metadata` part, then one part per module named by its path.
 */
export function encodeWorkerScriptForm(upload: CloudflareWorkerUpload): FormData {
  const form = new FormData();
  form.append(
    'metadata',
    new Blob([JSON.stringify(cloudflareWorkerMetadata(upload))], { type: 'application/json' }),
  );
  for (const module of upload.modules) {
    form.append(
      module.name,
      new Blob([module.content], { type: cloudflareModuleContentType(module.type) }),
      module.name,
    );
  }
  return form;
}

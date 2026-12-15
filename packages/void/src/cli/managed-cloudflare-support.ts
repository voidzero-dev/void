/**
 * How a Void platform deploy treats each `cloudflare` key in `void.config.ts`.
 *
 * - `supported`: the deploy accepts the setting. The note says when it has no effect on a platform.
 * - `proxied`: the platform binds the name to its own proxy, which meters and isolates each project.
 * - `per-project`: the platform provides one resource of this kind per project, under the name
 *   Void infers. Other entries are refused.
 * - `native-only`: the key doesn't change what the app's code receives, so a platform deploy skips it.
 *   The note names the platform's equivalent and `void deploy` prints it.
 * - `refused`: `void deploy` to a platform stops before building. The key works on
 *   `void deploy --platform cloudflare`.
 *
 * A key missing from this table is refused, so a new Wrangler key never ships silently.
 * `docs/reference/cloudflare-platform-support.md` renders this table; a test keeps them equal.
 */
export type ManagedCloudflareKeyStatus =
  | 'supported'
  | 'proxied'
  | 'per-project'
  | 'native-only'
  | 'refused';

export type ManagedCloudflareKeySupport = {
  readonly status: ManagedCloudflareKeyStatus;
  /**
   * Markdown for the docs page, relative to `docs/reference/`. A `native-only` note is also printed
   * by `void deploy`, so it stays plain text.
   */
  readonly note?: string;
  /**
   * The fields the platform honors, when it honors only some. Any other field is refused
   * as `cloudflare.<key>.<field>`, unless `otherFieldsSkipped` is set.
   */
  readonly fields?: ReadonlyArray<string>;
  /** Values the platform accepts for a field. Any other value is refused. */
  readonly fieldValues?: Readonly<Record<string, ReadonlyArray<string>>>;
  /**
   * When set, fields outside `fields` are skipped rather than refused, and `void deploy` prints
   * this note for them. Plain text.
   */
  readonly otherFieldsSkipped?: string;
  /**
   * Void's build sets or drops the key on every target, so a direct deploy ignores it too, and
   * the refusal must not send the user to `--platform cloudflare`.
   */
  readonly voidBuildOwns?: true;
};

const VOID_BUILD_OWNS = {
  status: 'refused',
  note: 'Void builds the Worker itself, so this has no effect on any deploy.',
  voidBuildOwns: true,
} as const;

const SUPPORT = {
  $schema: { status: 'supported', note: 'Editor tooling only.' },
  access: { status: 'refused' },
  // Destination keys never change what the app's code receives, so refusing them would only force
  // apps that deploy to both targets to branch in void.config.ts.
  account_id: { status: 'native-only', note: 'A Void platform deploys to its own account.' },
  addresses: { status: 'refused' },
  agent_memory: { status: 'refused' },
  ai: {
    status: 'proxied',
    note: 'Bound to the platform’s Workers AI proxy, which shares the [`void/ai`](../guide/ai.md) allowance, when the platform enables AI. `run()`, `models()` and `toMarkdown()` work.',
    fields: ['binding', 'remote'],
  },
  ai_search: { status: 'refused' },
  ai_search_namespaces: { status: 'refused' },
  alias: VOID_BUILD_OWNS,
  analytics: { status: 'refused' },
  analytics_engine_datasets: { status: 'refused' },
  artifacts: { status: 'refused' },
  assets: {
    status: 'supported',
    note: "Adds `run_worker_first` rules to the ones Void infers, dropping exclusions that could match a path Void sends to the Worker. The platform serves assets itself under the `ASSETS` binding, which Void's runtime reads, and skips other fields. Configure serving with [`routing`](./config.md#routing).",
    fields: ['run_worker_first'],
    otherFieldsSkipped:
      'The platform serves assets itself. Configure serving with `routing` in void.config.ts.',
  },
  base_dir: VOID_BUILD_OWNS,
  browser: {
    status: 'proxied',
    note: 'Bound to the platform’s Browser Run proxy. See [Image generation](../guide/image-generation.md).',
  },
  build: VOID_BUILD_OWNS,
  cache: { status: 'refused' },
  cloudchamber: { status: 'refused' },
  compatibility_date: { status: 'supported' },
  compatibility_flags: { status: 'supported' },
  compliance_region: { status: 'refused' },
  connect: { status: 'refused' },
  containers: {
    status: 'per-project',
    note: 'Only the [sandbox](../guide/sandboxes.md) container. Other containers are refused.',
  },
  d1_databases: {
    status: 'per-project',
    note: 'Only the D1 binding Void infers: `DB`, or the name in [`inference.bindings`](./config.md#inference-bindings).',
  },
  data_blobs: { status: 'refused' },
  define: VOID_BUILD_OWNS,
  dependencies_instrumentation: { status: 'refused' },
  dev: { status: 'supported', note: 'Local development only.' },
  dispatch_namespaces: { status: 'refused' },
  durable_objects: {
    status: 'per-project',
    note: 'Only classes in `durable-objects/`, WebSocket routes, live updates and the sandbox.',
  },
  env: { status: 'refused' },
  exports: { status: 'supported' },
  federated_credentials: { status: 'refused' },
  find_additional_modules: VOID_BUILD_OWNS,
  first_party_worker: { status: 'refused' },
  flagship: {
    status: 'refused',
    note: 'Use [`void/flags`](../guide/flags.md).',
  },
  hyperdrive: {
    status: 'per-project',
    note: 'Only `HYPERDRIVE`, for [PostgreSQL and MySQL apps](../guide/database.md).',
  },
  images: {
    status: 'proxied',
    note: 'Bound to the platform’s Images proxy. See [Images](../guide/images.md#void-platform).',
  },
  jsx_factory: VOID_BUILD_OWNS,
  jsx_fragment: VOID_BUILD_OWNS,
  k2: { status: 'refused' },
  keep_names: { status: 'refused' },
  keep_vars: { status: 'refused' },
  kv_namespaces: {
    status: 'per-project',
    note: 'Only the KV binding Void infers: `KV`, or the name in [`inference.bindings`](./config.md#inference-bindings).',
  },
  limits: {
    status: 'supported',
    note: '`cpu_ms` works like [`worker.limits`](./config.md#worker). The platform’s plan caps both `cpu_ms` and `subrequests`.',
    fields: ['cpu_ms', 'subrequests'],
  },
  logfwdr: { status: 'refused' },
  logpush: { status: 'refused' },
  main: { status: 'supported' },
  media: {
    status: 'refused',
    note: 'Not supported on a Void platform yet.',
  },
  migrations: {
    status: 'per-project',
    note: 'The platform writes migrations for the Durable Objects it provides.',
  },
  minify: VOID_BUILD_OWNS,
  mtls_certificates: { status: 'refused' },
  name: { status: 'supported' },
  no_bundle: VOID_BUILD_OWNS,
  // create-cloudflare scaffolds observability and upload_source_maps into most Wrangler configs.
  observability: {
    status: 'native-only',
    note: "The platform keeps every project's logs. Read them with `void project logs`.",
  },
  oidc_tokens: { status: 'refused' },
  otlp: { status: 'refused' },
  pages_build_output_dir: { status: 'refused' },
  pipelines: { status: 'refused' },
  placement: {
    status: 'supported',
    note: 'Smart Placement only: `mode` (`smart` or `off`) and `hint`.',
    fields: ['mode', 'hint'],
    fieldValues: { mode: ['smart', 'off'] },
  },
  preserve_file_names: VOID_BUILD_OWNS,
  preview_urls: { status: 'native-only', note: 'The platform gives every project its own URL.' },
  previews: { status: 'refused' },
  python_modules: VOID_BUILD_OWNS,
  queues: {
    status: 'refused',
    note: 'Define consumers in [`queues/`](../guide/queues.md).',
  },
  r2_buckets: {
    status: 'per-project',
    note: 'Only the R2 binding Void infers: `STORAGE`, or the name in [`inference.bindings`](./config.md#inference-bindings).',
  },
  ratelimits: { status: 'refused' },
  realtimekit: { status: 'refused' },
  route: { status: 'native-only', note: 'Add domains with `void domain add`.' },
  routes: { status: 'native-only', note: 'Add domains with `void domain add`.' },
  rules: VOID_BUILD_OWNS,
  secrets: {
    status: 'refused',
    note: 'Use [`void secrets`](./cli/secrets.md).',
  },
  secrets_store_secrets: { status: 'refused' },
  send_email: {
    status: 'refused',
    note: 'Not supported on a Void platform yet. Send email with [`void/email`](../guide/email.md).',
  },
  send_metrics: { status: 'refused' },
  services: { status: 'refused' },
  site: VOID_BUILD_OWNS,
  stream: { status: 'refused' },
  streaming_tail_consumers: { status: 'refused' },
  tail_consumers: { status: 'refused' },
  text_blobs: { status: 'refused' },
  triggers: {
    status: 'refused',
    note: 'Define schedules in [`crons/`](../guide/jobs.md).',
  },
  tsconfig: VOID_BUILD_OWNS,
  unsafe: { status: 'refused' },
  unsafe_hello_world: { status: 'refused' },
  upload_source_maps: { status: 'native-only', note: "Void platforms don't upload source maps." },
  vars: {
    status: 'supported',
    note: 'String values, merged with [`worker.vars`](./config.md#worker). Deploys skip the `__VOID_*` variables Void writes for local development.',
  },
  vectorize: { status: 'refused' },
  version_metadata: { status: 'supported' },
  vpc_networks: { status: 'refused' },
  vpc_services: { status: 'refused' },
  wasm_modules: { status: 'refused' },
  websearch: { status: 'refused' },
  worker_loaders: { status: 'refused' },
  workers_dev: { status: 'native-only', note: 'The platform gives every project its own URL.' },
  workflows: {
    status: 'supported',
    note: 'Only workflows defined in [`workflows/`](../guide/workflows.md).',
  },
} satisfies Readonly<Record<string, ManagedCloudflareKeySupport>>;

const SUPPORT_BY_KEY = new Map<string, ManagedCloudflareKeySupport>(Object.entries(SUPPORT));

/** Every `cloudflare` key Void knows. */
export const MANAGED_CLOUDFLARE_KEYS: ReadonlyArray<string> = Object.keys(SUPPORT);

/** The support entry for a `cloudflare` key. Keys Void does not know are refused. */
export function managedCloudflareKeySupport(key: string): ManagedCloudflareKeySupport {
  return SUPPORT_BY_KEY.get(key) ?? { status: 'refused' };
}

import {
  AI_SEARCH_MANIFEST_VERSION,
  ANALYTICS_AND_MEDIA_MANIFEST_VERSION,
  ARTIFACTS_MANIFEST_VERSION,
  BROWSER_MANIFEST_VERSION,
  IMAGES_MANIFEST_VERSION,
  MAX_PLATFORM_VECTORIZE_INDEX_NAME,
  PIPELINES_MANIFEST_VERSION,
  RATE_LIMITS_MANIFEST_VERSION,
  VECTORIZE_MANIFEST_VERSION,
  WORKER_LOADERS_MANIFEST_VERSION,
  WORKER_SETTINGS_MANIFEST_VERSION,
  isRecord,
} from '@void/deploy-core';
import type { DeployManifest } from '@void/deploy-core';
import type { VoidConfig } from '../config.ts';
import type { InferredBindings } from '../inference/walk.ts';
import { configuredBindingEntries } from './binding-entries.ts';
import type { PlatformCapability } from './client.ts';
import { configuredVectorizeIndexes } from './vectorize-indexes.ts';

/**
 * How a Void platform deploy treats each `cloudflare` key in `void.config.ts`.
 *
 * - `supported`: the deploy accepts the setting. The note says when it has no effect on a platform.
 * - `proxied`: the platform binds the name to its own proxy, which meters and isolates each project.
 * - `per-project`: the platform provides one resource of this kind per project, under the name
 *   Void infers or, for Artifacts, for each binding the app declares. Other entries are refused.
 * - `native-only`: the key doesn't change what the app's code receives, so a platform deploy skips it.
 *   The note names the platform's equivalent and `void deploy` prints it.
 * - `refused`: `void deploy` to a platform stops before building. The key works on
 *   `void deploy --platform cloudflare`.
 *
 * A key missing from this table is refused, so a new Wrangler key never ships silently.
 * `docs/reference/cloudflare-platform-support.md` renders this table; a test keeps them equal.
 *
 * A key the platform applies also carries its `platform` entry here, so its capability check,
 * its manifest fields and the manifest version it needs can't drift apart.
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
   * as `cloudflare.<key>.<field>`.
   */
  readonly fields?: ReadonlyArray<string>;
  /** Fields the platform needs, with the values it accepts. A missing field or other value is refused. */
  readonly fieldValues?: Readonly<Record<string, ReadonlyArray<string>>>;
  /**
   * Void's build sets or drops the key on every target, so a direct deploy ignores it too, and
   * the refusal must not send the user to `--platform cloudflare`.
   */
  readonly voidBuildOwns?: true;
  /** How a platform applies the key. Every key with an entry is checked and written the same way. */
  readonly platform?: ManagedCloudflareKeyPlatform;
};

/** The deploy manifest fields a `cloudflare` key sets on a Void platform. */
type ManagedCloudflareManifestFields = {
  readonly bindings?: Partial<DeployManifest['bindings']>;
  readonly limits?: DeployManifest['limits'];
  readonly placement?: DeployManifest['placement'];
};

/** What the app uses, which some keys depend on. */
type ManagedSettingInputs = Pick<InferredBindings, 'needsBrowser' | 'needsR2'>;

type ManagedCloudflareKeyPlatform = {
  /** The `/capabilities` flag a platform reports when it can apply the key. */
  readonly capability: PlatformCapability;
  /** The deploy error from a platform without that capability, thrown before the build. */
  readonly unavailable: string;
  /** The oldest manifest version that carries the key, so an older platform refuses it. */
  readonly manifestVersion: number;
  /** The manifest fields for this app, or `undefined` when it doesn't use the key. */
  readonly resolve: (
    config: VoidConfig,
    bindings: ManagedSettingInputs,
  ) => ManagedCloudflareManifestFields | undefined;
};

/** Platform settings that need manifest v10, from a platform that reports `workerSettings`. */
function workerSetting(
  setting: string,
  resolve: ManagedCloudflareKeyPlatform['resolve'],
): ManagedCloudflareKeyPlatform {
  return {
    capability: 'workerSettings',
    unavailable: `deploy: This Void platform cannot apply ${setting} from void.config.ts. Ask its administrator to upgrade with \`void platform upgrade\`.`,
    manifestVersion: WORKER_SETTINGS_MANIFEST_VERSION,
    resolve,
  };
}

/** A key's configured `binding` name, when it has one. */
function configuredBinding(config: VoidConfig, key: string): string | undefined {
  const value: unknown = config.cloudflare?.[key];
  return isRecord(value) && typeof value.binding === 'string' ? value.binding : undefined;
}

/** The `binding` name of each entry in a key's list. */
function configuredBindings(config: VoidConfig, key: string): Array<string> {
  const entries: unknown = config.cloudflare?.[key];
  return (Array.isArray(entries) ? entries : []).flatMap((entry: unknown) =>
    isRecord(entry) && typeof entry.binding === 'string' ? [entry.binding] : [],
  );
}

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
    note: 'Bound to the platform’s Workers AI proxy, which shares the [`void/ai`](../guide/ai.md) allowance, when the platform enables AI. `run()`, `models()` and `toMarkdown()` work. `websearch()` works when the platform enables [Web Search](../guide/ai.md#web-search).',
    fields: ['binding', 'remote'],
    // The platform release that reports `workersAi` also applies the other manifest v10 settings.
    platform: {
      capability: 'workersAi',
      unavailable:
        'deploy: This Void platform does not enable Workers AI, which `cloudflare.ai` in void.config.ts binds. Ask its administrator to enable AI or upgrade with `void platform upgrade`, or deploy with `void deploy --platform cloudflare`.',
      manifestVersion: WORKER_SETTINGS_MANIFEST_VERSION,
      resolve(config) {
        const workersAi = configuredBinding(config, 'ai');
        return workersAi === undefined ? undefined : { bindings: { workersAi } };
      },
    },
  },
  ai_search: {
    status: 'refused',
    note: 'It binds an index that must already exist. Use `ai_search_namespaces` instead.',
  },
  ai_search_namespaces: {
    status: 'per-project',
    note: 'One binding, to the project’s own namespace, when the platform enables AI Search. The platform ignores `namespace`. See [AI Search](../guide/ai-search.md#void-platform).',
    platform: {
      capability: 'aiSearch',
      unavailable:
        'deploy: This Void platform does not enable AI Search, which `cloudflare.ai_search_namespaces` in void.config.ts binds. Ask its administrator to run `void platform upgrade --ai-search`, or deploy with `void deploy --platform cloudflare`.',
      manifestVersion: AI_SEARCH_MANIFEST_VERSION,
      resolve(config) {
        const [name, ...others] = configuredBindings(config, 'ai_search_namespaces');
        if (others.length > 0) {
          throw new Error(
            'deploy: A Void platform gives each project one AI Search namespace, so `cloudflare.ai_search_namespaces` in void.config.ts can have only one entry. Keep separate indexes in it instead, such as `blog` and `support`.',
          );
        }
        return name === undefined ? undefined : { bindings: { aiSearch: name } };
      },
    },
  },
  alias: VOID_BUILD_OWNS,
  analytics: { status: 'refused' },
  analytics_engine_datasets: {
    status: 'per-project',
    note: 'Datasets of the project’s own, when the platform enables Analytics Engine. Apps can write but not read. See [Analytics Engine](../guide/analytics-engine.md#void-platform).',
    platform: {
      capability: 'analyticsEngine',
      unavailable:
        'deploy: This Void platform does not enable Analytics Engine, which `cloudflare.analytics_engine_datasets` in void.config.ts binds. Ask its administrator to run `void platform upgrade --analytics-engine`, or deploy with `void deploy --platform cloudflare`.',
      manifestVersion: ANALYTICS_AND_MEDIA_MANIFEST_VERSION,
      resolve(config) {
        const entries: unknown = config.cloudflare?.analytics_engine_datasets;
        // Wrangler names the dataset after the binding when it isn't set.
        const analyticsEngine = (Array.isArray(entries) ? entries : []).flatMap((entry: unknown) =>
          isRecord(entry) && typeof entry.binding === 'string'
            ? [{ name: entry.binding, dataset: String(entry.dataset ?? entry.binding) }]
            : [],
        );
        return analyticsEngine.length ? { bindings: { analyticsEngine } } : undefined;
      },
    },
  },
  artifacts: {
    status: 'per-project',
    note: 'Each binding gets its own Artifacts namespace for the project when the platform enables Artifacts, and the platform ignores `namespace`. See [Artifacts](../guide/artifacts.md#void-platform).',
    platform: {
      capability: 'artifacts',
      unavailable:
        'deploy: This Void platform does not enable Cloudflare Artifacts, which `cloudflare.artifacts` in void.config.ts binds. Ask its administrator to run `void platform upgrade --artifacts`, or deploy with `void deploy --platform cloudflare`.',
      manifestVersion: ARTIFACTS_MANIFEST_VERSION,
      resolve(config) {
        const artifacts = configuredBindings(config, 'artifacts');
        return artifacts.length ? { bindings: { artifacts } } : undefined;
      },
    },
  },
  assets: {
    status: 'native-only',
    note: 'The platform serves assets itself and sets `run_worker_first`, so setting that field stops the deploy for every app type, framework apps included. Configure serving with `routing` in void.config.ts.',
  },
  base_dir: VOID_BUILD_OWNS,
  browser: {
    status: 'proxied',
    note: 'Bound to the platform’s Browser Run proxy. See [Image generation](../guide/image-generation.md).',
    platform: {
      capability: 'browserRun',
      unavailable:
        'deploy: This Void platform does not support Browser Run, which void/image renders with. Ask its administrator to upgrade with `void platform upgrade`, or set `inference.bindings.browser: false` in void.config.ts if the app renders only with a third-party renderer.',
      manifestVersion: BROWSER_MANIFEST_VERSION,
      // `cloudflare.browser` when configured, otherwise the inferred name for an app that imports
      // `void/image`.
      resolve(config, bindings) {
        const inferred = config.inference?.bindings?.browser;
        const browser =
          configuredBinding(config, 'browser') ??
          (bindings.needsBrowser
            ? typeof inferred === 'string'
              ? inferred
              : 'BROWSER'
            : undefined);
        return browser === undefined ? undefined : { bindings: { browser } };
      },
    },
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
    platform: {
      capability: 'images',
      unavailable:
        'deploy: This Void platform does not enable Cloudflare Images, which `cloudflare.images` in void.config.ts binds. Ask its administrator to run `void platform upgrade --images`, or deploy with `void deploy --platform cloudflare`.',
      manifestVersion: IMAGES_MANIFEST_VERSION,
      resolve(config) {
        const images = configuredBinding(config, 'images');
        return images === undefined ? undefined : { bindings: { images } };
      },
    },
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
    note: '`cpu_ms` works like [`worker.limits`](./config.md#worker). A deploy that asks for more `cpu_ms` or `subrequests` than the platform’s plan allows is refused.',
    fields: ['cpu_ms', 'subrequests'],
    // `cpu_ms` becomes `worker.limits.cpu_ms` in `managedVoidConfig`, which older platforms apply.
    platform: workerSetting('cloudflare.limits.subrequests', (config) => {
      const limits = config.cloudflare?.limits;
      return isRecord(limits) && typeof limits.subrequests === 'number'
        ? { limits: { subRequests: limits.subrequests } }
        : undefined;
    }),
  },
  logfwdr: { status: 'refused' },
  logpush: { status: 'refused' },
  main: { status: 'supported' },
  media: {
    status: 'supported',
    note: 'When the platform enables Media Transformations. See [Video](../guide/video.md#void-platform).',
    platform: {
      capability: 'media',
      unavailable:
        'deploy: This Void platform does not enable Media Transformations, which `cloudflare.media` in void.config.ts binds. Ask its administrator to run `void platform upgrade --media`, or deploy with `void deploy --platform cloudflare`.',
      manifestVersion: ANALYTICS_AND_MEDIA_MANIFEST_VERSION,
      resolve(config) {
        const media = configuredBinding(config, 'media');
        return media === undefined ? undefined : { bindings: { media } };
      },
    },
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
  pipelines: {
    status: 'per-project',
    note: 'One binding, to the project’s own pipeline, when the platform enables Basin Pipelines. The platform ignores `stream` and writes to the project’s storage. See [Pipelines](../guide/pipelines.md#void-platform).',
    platform: {
      capability: 'pipelines',
      unavailable:
        'deploy: This Void platform does not enable Basin Pipelines, which `cloudflare.pipelines` in void.config.ts binds. Ask its administrator to run `void platform upgrade --pipelines`, or deploy with `void deploy --platform cloudflare`.',
      manifestVersion: PIPELINES_MANIFEST_VERSION,
      resolve(config, { needsR2 }) {
        const entries = configuredBindingEntries(config.cloudflare ?? {}, 'pipelines');
        const [pipeline, ...others] = entries;
        if (!pipeline) {
          return undefined;
        }
        if (others.length > 0) {
          throw new Error(
            'deploy: A Void platform gives each project one pipeline, so `cloudflare.pipelines` in void.config.ts can have only one entry. Send different kinds of events through it with a field such as `type`.',
          );
        }
        if (!needsR2) {
          throw new Error(
            'deploy: A Void platform writes the events of `cloudflare.pipelines` to your project’s storage, and this app doesn’t use storage. Read the files with `void/storage`, or set `inference.bindings.storage` to `true` in void.config.ts.',
          );
        }
        return { bindings: { pipeline: pipeline.binding } };
      },
    },
  },
  placement: {
    status: 'supported',
    note: 'Smart Placement only: `mode` (`smart` or `off`) and `hint`.',
    fields: ['mode', 'hint'],
    fieldValues: { mode: ['smart', 'off'] },
    platform: workerSetting('cloudflare.placement', (config) => {
      const placement = config.cloudflare?.placement;
      if (!isRecord(placement) || (placement.mode !== 'smart' && placement.mode !== 'off')) {
        return undefined;
      }
      const hint = typeof placement.hint === 'string' ? { hint: placement.hint } : {};
      return { placement: { mode: placement.mode, ...hint } };
    }),
  },
  preserve_file_names: VOID_BUILD_OWNS,
  preview_urls: { status: 'native-only', note: 'The platform gives every project its own URL.' },
  previews: { status: 'native-only', note: "Void platforms don't create Cloudflare Previews." },
  python_modules: VOID_BUILD_OWNS,
  queues: {
    status: 'refused',
    note: 'Define consumers in [`queues/`](../guide/queues.md).',
  },
  r2_buckets: {
    status: 'per-project',
    note: 'Only the R2 binding Void infers: `STORAGE`, or the name in [`inference.bindings`](./config.md#inference-bindings).',
  },
  ratelimits: {
    status: 'supported',
    note: 'The platform keeps each project’s counts apart, so `namespace_id` is private to your project. See [Rate Limiting](../guide/rate-limiting.md#void-platform).',
    platform: {
      capability: 'rateLimits',
      unavailable:
        'deploy: This Void platform cannot apply cloudflare.ratelimits from void.config.ts. Ask its administrator to upgrade with `void platform upgrade`.',
      manifestVersion: RATE_LIMITS_MANIFEST_VERSION,
      resolve(config) {
        const rateLimits: unknown = config.cloudflare?.ratelimits;
        return Array.isArray(rateLimits) && rateLimits.length
          ? { bindings: { rateLimits } }
          : undefined;
      },
    },
  },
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
  vectorize: {
    status: 'per-project',
    note: 'Indexes of the project’s own, when the platform enables Vectorize. Needs `dimensions` and `metric`. See [Vectorize](../guide/vectorize.md#void-platform).',
    platform: {
      capability: 'vectorize',
      unavailable:
        'deploy: This Void platform does not enable Vectorize, which `cloudflare.vectorize` in void.config.ts binds. Ask its administrator to run `void platform upgrade --vectorize`, or deploy with `void deploy --platform cloudflare`.',
      manifestVersion: VECTORIZE_MANIFEST_VERSION,
      resolve(config) {
        const vectorize = configuredVectorizeIndexes(
          config.cloudflare ?? {},
          MAX_PLATFORM_VECTORIZE_INDEX_NAME,
        ).map(({ binding, indexName, settings }) => {
          if (!settings) {
            throw new Error(
              `deploy: A Void platform creates the Vectorize index "${indexName}" for your project, so its entry in cloudflare.vectorize in void.config.ts needs \`dimensions\` and \`metric\`.`,
            );
          }
          return { name: binding, indexName, ...settings };
        });
        return vectorize.length ? { bindings: { vectorize } } : undefined;
      },
    },
  },
  version_metadata: {
    status: 'supported',
    platform: workerSetting('cloudflare.version_metadata', (config) => {
      const versionMetadata = configuredBinding(config, 'version_metadata');
      return versionMetadata === undefined ? undefined : { bindings: { versionMetadata } };
    }),
  },
  vpc_networks: { status: 'refused' },
  vpc_services: { status: 'refused' },
  wasm_modules: { status: 'refused' },
  websearch: { status: 'refused' },
  worker_loaders: {
    status: 'supported',
    note: 'When the platform enables Dynamic Workers. See [Dynamic Workers](../guide/dynamic-workers.md#void-platform).',
    platform: {
      capability: 'dynamicWorkers',
      unavailable:
        'deploy: This Void platform does not enable Dynamic Workers, which `cloudflare.worker_loaders` in void.config.ts binds. Ask its administrator to run `void platform upgrade --dynamic-workers`, or deploy with `void deploy --platform cloudflare`.',
      manifestVersion: WORKER_LOADERS_MANIFEST_VERSION,
      resolve(config) {
        const workerLoaders = configuredBindings(config, 'worker_loaders').map((name) => ({
          name,
        }));
        return workerLoaders.length ? { bindings: { workerLoaders } } : undefined;
      },
    },
  },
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

/** A `cloudflare` key this app uses that the platform applies, with its manifest fields. */
export type ResolvedManagedCloudflareSetting = {
  readonly key: string;
  readonly platform: ManagedCloudflareKeyPlatform;
  readonly fields: ManagedCloudflareManifestFields;
};

/** Every platform-applied `cloudflare` key this app uses. */
export function resolveManagedCloudflareSettings(
  config: VoidConfig,
  bindings: ManagedSettingInputs,
): Array<ResolvedManagedCloudflareSetting> {
  const settings: Array<ResolvedManagedCloudflareSetting> = [];
  for (const [key, { platform }] of SUPPORT_BY_KEY) {
    const fields = platform?.resolve(config, bindings);
    if (platform && fields) {
      settings.push({ key, platform, fields });
    }
  }
  return settings;
}

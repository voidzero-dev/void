import type { AppCallRoute, CallerProject } from './app-calls.ts';
import type { SandboxInstanceType } from './sandbox-size.ts';
import type { VectorizeIndexSettings } from './vectorize.ts';
import type { WorkflowDefinition } from './workflows.ts';
export { isWorkflowSettings, type WorkflowDefinition, type WorkflowSettings } from './workflows.ts';
import type { StorageConfig } from './storage.ts';
export {
  R2_LOCATION_HINTS,
  isR2LocationHint,
  type R2LocationHint,
  type StorageConfig,
} from './storage.ts';

export {
  APP_NAME_PATTERN,
  PROJECT_SLUG_PATTERN,
  appCallBindingName,
  appCallDevUrlVariable,
} from './app-calls.ts';
export type { AppCallGate, AppCallRoute, CallerProject } from './app-calls.ts';

export {
  AI_SEARCH_MANIFEST_VERSION,
  ANALYTICS_AND_MEDIA_MANIFEST_VERSION,
  APP_CALLS_MANIFEST_VERSION,
  APP_CALL_SOCKETS_MANIFEST_VERSION,
  SANDBOX_IMAGES_MANIFEST_VERSION,
  ARTIFACTS_MANIFEST_VERSION,
  BROWSER_MANIFEST_VERSION,
  DURABLE_OBJECTS_MANIFEST_VERSION,
  FLAGS_MANIFEST_VERSION,
  IMAGES_MANIFEST_VERSION,
  PIPELINES_MANIFEST_VERSION,
  RATE_LIMITS_MANIFEST_VERSION,
  STORAGE_MANIFEST_VERSION,
  VECTORIZE_MANIFEST_VERSION,
  WORKER_LOADERS_MANIFEST_VERSION,
  WORKER_SETTINGS_MANIFEST_VERSION,
  WORKFLOWS_MANIFEST_VERSION,
  SUPPORTED_MANIFEST_VERSIONS,
} from './manifest-version.ts';

export {
  isVectorizeIndexName,
  MAX_PLATFORM_VECTORIZE_INDEX_NAME,
  MAX_VECTORIZE_METADATA_INDEXES,
  type VectorizeIndexSettings,
  vectorizeSettingsProblem,
} from './vectorize.ts';

export {
  FLAGS_BINDING,
  type FlagValue,
  isFlagKey,
  isFlagValue,
  isWorkerManifestWithFlags,
} from './flags.ts';

export type MigrationMeta = {
  name: string;
  destructive: boolean;
};

export type ScheduleMeta = {
  name: string;
  cron: string;
};

export type QueueMeta = {
  name: string;
  bindingName: string;
  maxBatchSize?: number;
  maxBatchTimeout?: number;
  maxConcurrency?: number;
  maxRetries?: number;
  retryDelay?: number;
};

export type HeaderRule = {
  pattern: string;
  headers: Array<[string, string]>;
};

/** Public wire shape of a redirect, rewrite, or fallback rule. */
export type RedirectRule = {
  source: string;
  destination: string;
  status: number;
  /** Lowercase literal hostname. Path-only rules omit this field. */
  host?: string | undefined;
};

export type AssetConfig = {
  not_found_handling?: 'none' | 'single-page-application' | '404-page' | undefined;
  html_handling?:
    | 'auto-trailing-slash'
    | 'force-trailing-slash'
    | 'drop-trailing-slash'
    | 'none'
    | undefined;
  /**
   * Cloudflare Workers Assets routing. Managed dispatch also keeps matching
   * worker-first paths out of its shared static asset caches so middleware runs.
   */
  run_worker_first?: boolean | Array<string> | undefined;
};

export type WebSocketRouteMeta = {
  pattern: string;
  filePath: string;
  className: string;
  bindingName?: string;
  mode: 'room' | 'socket';
  hasAuthGate: boolean;
};

export type WebSocketMigrationMeta = {
  tag: string;
  newClasses?: ReadonlyArray<string>;
  newSqliteClasses?: ReadonlyArray<string>;
  deletedClasses?: ReadonlyArray<string>;
};

export type DurableObjectMigrationStep = {
  tag?: string;
  new_classes?: ReadonlyArray<string>;
  new_sqlite_classes?: ReadonlyArray<string>;
  deleted_classes?: ReadonlyArray<string>;
  renamed_classes?: ReadonlyArray<{ from: string; to: string }>;
  transferred_classes?: ReadonlyArray<{ from: string; from_script: string; to: string }>;
};

/** @deprecated Only {@link planWebSocketMigrations} returns this. */
export type PlannedWebSocketMigrations = {
  classes: ReadonlyArray<string>;
  migrations: ReadonlyArray<WebSocketMigrationMeta>;
  changed: boolean;
  nextVersion: number;
};

/**
 * Preserve an existing WebSocket class history while assigning every genuinely
 * new class to SQLite-backed Durable Object storage.
 *
 * @deprecated Nothing in Void plans from a WebSocket history any more. A managed deployment
 * uploads a new script, which has none, and direct Cloudflare deploys use
 * {@link appendSqliteClassMigration}.
 */
export function planWebSocketMigrations(input: {
  nextClasses: ReadonlyArray<string> | undefined;
  previousClasses: ReadonlyArray<string> | undefined;
  previousMigrations: ReadonlyArray<WebSocketMigrationMeta> | undefined;
  currentVersion: number;
  tagPrefix?: string;
}): PlannedWebSocketMigrations {
  const nextClasses = sortUniqueStrings(input.nextClasses);
  const previousClasses = sortUniqueStrings(input.previousClasses);
  const previousMigrations = input.previousMigrations ?? [];
  const changed = !sameStringSet(nextClasses, previousClasses);
  if (!changed) {
    return {
      classes: nextClasses,
      migrations: previousMigrations,
      changed: false,
      nextVersion: input.currentVersion,
    };
  }

  const existingClasses = new Set(previousClasses);
  for (const migration of previousMigrations) {
    for (const name of migration.newClasses ?? []) {
      existingClasses.add(name);
    }
    for (const name of migration.newSqliteClasses ?? []) {
      existingClasses.add(name);
    }
    for (const name of migration.deletedClasses ?? []) {
      existingClasses.delete(name);
    }
  }
  const additions = nextClasses.filter((name) => !existingClasses.has(name));
  if (additions.length === 0) {
    return {
      classes: nextClasses,
      migrations: previousMigrations,
      changed: true,
      nextVersion: input.currentVersion,
    };
  }

  const nextVersion = input.currentVersion + 1;
  return {
    classes: nextClasses,
    migrations: [
      ...previousMigrations,
      {
        tag: `${input.tagPrefix ?? 'ws'}-v${nextVersion}`,
        newSqliteClasses: additions,
      },
    ],
    changed: true,
    nextVersion,
  };
}

type SqliteClassMigrationResult = {
  migrations: ReadonlyArray<DurableObjectMigrationStep>;
  added: boolean;
};

/** Append one SQLite class step without reclassifying an existing namespace. */
export function appendSqliteClassMigration(
  migrations: ReadonlyArray<DurableObjectMigrationStep>,
  classes: ReadonlyArray<string>,
  baseTag: string,
  knownExistingClasses: ReadonlyArray<string> = [],
): SqliteClassMigrationResult {
  const existingClasses = new Set<string>(knownExistingClasses);
  for (const migration of migrations) {
    for (const name of migration.new_classes ?? []) {
      existingClasses.add(name);
    }
    for (const name of migration.new_sqlite_classes ?? []) {
      existingClasses.add(name);
    }
    for (const rename of migration.renamed_classes ?? []) {
      existingClasses.delete(rename.from);
      existingClasses.add(rename.to);
    }
    for (const transfer of migration.transferred_classes ?? []) {
      existingClasses.add(transfer.to);
    }
    for (const name of migration.deleted_classes ?? []) {
      existingClasses.delete(name);
    }
  }
  const additions = sortUniqueStrings(classes).filter((name) => !existingClasses.has(name));
  if (additions.length === 0) {
    return { migrations, added: false };
  }

  const tags = new Set(
    migrations.flatMap((migration) => {
      const value = migration.tag;
      return value ? [value] : [];
    }),
  );
  let tag = baseTag;
  for (let suffix = 2; tags.has(tag); suffix++) {
    tag = `${baseTag}-${suffix}`;
  }
  return {
    migrations: [...migrations, { tag, new_sqlite_classes: additions }],
    added: true,
  };
}

function sortUniqueStrings(values: ReadonlyArray<string> | undefined): Array<string> {
  return [...new Set(values ?? [])].sort((a, b) => a.localeCompare(b));
}

function sameStringSet(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

export type WebSocketManifestMeta = {
  // Hosted deployments only require binding metadata. Older manifests can omit the other fields.
  routes: ReadonlyArray<
    Pick<WebSocketRouteMeta, 'className' | 'bindingName'> &
      Partial<Omit<WebSocketRouteMeta, 'className' | 'bindingName'>>
  >;
  classes: ReadonlyArray<string>;
  migrations?: ReadonlyArray<WebSocketMigrationMeta>;
};

export type SandboxMigrationMeta = {
  tag: string;
  newSqliteClasses?: ReadonlyArray<string>;
  deletedClasses?: ReadonlyArray<string>;
};

export type SandboxManifestMeta = {
  bindingName: string;
  className: string;
  containerName: string;
  image: string;
  /** The images besides the default, by name. Absent when the app lists none. */
  images?: Readonly<Record<string, string>>;
  instanceType?: SandboxInstanceType;
  maxInstances?: number;
  migrations?: ReadonlyArray<SandboxMigrationMeta>;
  /** Written by the managed platform, never accepted from deployment clients. */
  runtime?: {
    protocol: 1 | 2;
    /** The deployment whose controller Worker serves the project. Absent: its own. */
    controller?: string;
  };
  /** Managed transport implemented by the application's bundled Void runtime. */
  controllerProtocol?: 1 | 2;
};

export type LiveMigrationMeta = {
  tag: string;
  newSqliteClasses?: ReadonlyArray<string>;
};

export type LiveManifestMeta = {
  bindingName: string;
  className: string;
  storage: 'sqlite';
  classes: ReadonlyArray<string>;
  migrations?: ReadonlyArray<LiveMigrationMeta>;
};

/** Smart Placement for the app Worker, as in Wrangler's `placement`. */
export type WorkerPlacement = { mode: 'smart' | 'off'; hint?: string };

export type DurableObjectManifestMeta = {
  bindings: ReadonlyArray<{ bindingName: string; className: string; storage: 'sqlite' }>;
  /** Verified by the platform; never accepted from a deployment client. */
  runtime?: { protocol: 1; namespaces: Record<string, string> };
};

/** A rate limiter binding, as `cloudflare.ratelimits` declares it. */
export type RateLimitManifestBinding = {
  name: string;
  /** The app's own ID. Bindings with the same one share their counts. */
  namespace_id: string;
  simple: { limit: number; period: 10 | 60 };
  /** Count requests across all of Cloudflare's locations, not in each one. */
  scope?: 'global';
};

/** A Vectorize binding, with the settings to create its index from. */
export type VectorizeManifestBinding = VectorizeIndexSettings & {
  name: string;
  /** The app's own name for the index. */
  indexName: string;
};

export type DeployManifest = {
  version: number;
  /** D1 provisioning preferences. Omitted preserves existing replication; false disables it. */
  database?: { readReplication?: boolean };
  /** R2 creation preferences. Requires manifest version 5 or later. */
  storage?: StorageConfig;
  assetManifestVersion?: 1 | 2;
  /** Authenticated framed HTTP delivery for managed inbound email. */
  emailProtocolVersion?: 1;
  auth?: boolean;
  /** SQL execution policy; omitted means apply pending application and auth migrations. */
  migrationMode?: 'apply' | 'skip';
  bindings: {
    d1?: Array<string>;
    kv?: Array<string>;
    r2?: Array<string>;
    ai?: boolean;
    hyperdrive?: Array<string>;
    /** Browser Run binding name. Requires manifest version 6 or later. */
    browser?: string;
    /** Cloudflare Images binding name. Requires manifest version 9 or later. */
    images?: string;
    /** Workers AI binding name, bound to the platform proxy. Requires manifest version 10 or later. */
    workersAi?: string;
    /** Worker version metadata binding name. Requires manifest version 10 or later. */
    versionMetadata?: string;
    /** Provisions the FLAGS binding on a manifest v8 Worker. */
    flagship?: true;
    /**
     * Cloudflare Artifacts binding names. Each is bound to its own namespace for the project.
     * Requires manifest version 11 or later.
     */
    artifacts?: Array<string>;
    /**
     * AI Search namespace binding name, bound to the project's own namespace. Requires manifest
     * version 12 or later.
     */
    aiSearch?: string;
    /**
     * Rate limiter bindings, each in Wrangler's shape. The platform binds an ID of its own in place
     * of `namespace_id`, because Cloudflare shares IDs across an account. Requires manifest version
     * 13 or later.
     */
    rateLimits?: Array<RateLimitManifestBinding>;
    /**
     * Analytics Engine bindings, each to a dataset the app names. The platform puts the project
     * in front of that name. Requires manifest version 14 or later.
     */
    analyticsEngine?: Array<{ name: string; dataset: string }>;
    /** Media Transformations binding name. Requires manifest version 14 or later. */
    media?: string;
    /** Worker Loader bindings. Requires manifest version 15 or later. */
    workerLoaders?: Array<{ name: string }>;
    /**
     * Vectorize bindings, each to an index the platform creates for the project under `indexName`.
     * Requires manifest version 17 or later.
     */
    vectorize?: Array<VectorizeManifestBinding>;
    /**
     * Basin Pipelines binding name. The platform writes its events to files in the project's R2
     * bucket, so it needs one. Requires manifest version 18 or later.
     */
    pipeline?: string;
  };
  migrations?: {
    dialect: 'sqlite' | 'postgresql' | 'mysql';
    pending: number;
    /** The SQLite files that `pending` counts. An older CLI doesn't send them. */
    names?: Array<string>;
    protocolVersion?: 2;
    classifierVersion?: number;
    migrationListHash?: string;
    stability?: 'stable' | 'legacy';
  };
  schedules?: Array<ScheduleMeta>;
  queues?: Array<QueueMeta>;
  ssr?: boolean;
  framework?: string;
  type?: 'void' | 'spa' | 'static' | 'framework';
  /** @deprecated Legacy v1 static deployment discriminator. */
  static?: 'spa' | 'ssg';
  revalidate?: number | Record<string, number>;
  revalidateQueryAllowlist?: Record<string, Array<string>>;
  pages?: Array<{ pattern: string; revalidate?: number }>;
  /**
   * The paths of each middleware that runs before a stored page is sent: a list for every file in
   * `middleware/`, and one for the pages and routes with middleware of their own. An app that sends
   * this takes a stored page from the router and says which headers are the page's own. For any other
   * app, the router answers with the stored page itself.
   */
  pageMiddleware?: Array<Array<string>>;
  pathRevalidate?: Record<string, number>;
  prerender?: Array<string>;
  assetConfig?: AssetConfig;
  vars?: Record<string, string>;
  /** The packaged Worker answers GET /__void/ready. Older platforms ignore this hint. */
  workerReadiness?: true;
  workerMain?: string;
  compatibilityDate?: string;
  compatibilityFlags?: Array<string>;
  /** `subRequests` requires manifest version 10 or later. */
  limits?: { cpuMs?: number; subRequests?: number };
  /** Smart Placement. Requires manifest version 10 or later. */
  placement?: WorkerPlacement;
  /**
   * The build resolves static files before routes and pages, and matches `:name` in header rules.
   * Without it, a platform keeps the order and the rules that the deployment was made with.
   */
  filesFirst?: true;
  hashedAssetsPrefix?: string;
  headerRules?: Array<HeaderRule>;
  redirectRules?: Array<RedirectRule>;
  /** Omitted values inherit the platform default; preserve explicit false. */
  alwaysUseHttps?: boolean;
  /**
   * Also answer every `<name>.<project>.<domain>`, one level deep. New builds that set it use
   * manifest version 19 or later, because older platforms ignore it. Saved builds can have it on 3.
   */
  subdomains?: boolean;
  fallbackRules?: Array<RedirectRule>;
  websocket?: WebSocketManifestMeta;
  sandbox?: SandboxManifestMeta;
  live?: LiveManifestMeta;
  durableObjects?: DurableObjectManifestMeta;
  workflows?: Array<WorkflowDefinition>;
  /**
   * The apps this Worker calls with `callApp()`, by the name its code uses, each with the platform
   * project it calls. Requires manifest version 16 or later.
   */
  apps?: Record<string, AppCallTarget>;
  /**
   * The projects that may call this Worker, by the name its route files use in `allowApps`.
   * Requires manifest version 16 or later, and comes with `appCallRoutes`.
   */
  callers?: Record<string, CallerProject>;
  /**
   * The Worker's routes in the order its router tries them, each with the `callers` names it
   * grants, so a call is checked against the route that would run it. Routes past the last one
   * that grants a name are left off: they can only refuse. Requires manifest version 16 or later.
   */
  appCallRoutes?: Array<AppCallRoute>;
  /**
   * The same for the Worker's WebSocket routes, which only a call that opens a WebSocket can reach.
   * Unset when no app may open one. Requires manifest version 19 or later.
   */
  appCallSocketRoutes?: Array<AppCallRoute>;
};

/** An app a Worker calls: the platform project's slug. */
export type AppCallTarget = { project: string };

export type DeployEvent =
  | { event: 'start'; deploymentId: string }
  | {
      event: 'heartbeat';
      deploymentId?: string;
      step: string;
      status?: 'queued' | 'running' | 'recovering';
      recoveryAt?: string;
      /**
       * How long the executor has not reported, measured by the platform.
       * Older platforms omit it.
       */
      quietMs?: number;
    }
  | { event: 'asset_upload'; total: number; new: number; cached: number }
  | { event: 'asset_upload_done' }
  | { event: 'provisioning'; bindings: Array<string> }
  | { event: 'provisioning_done' }
  | { event: 'worker_readiness' }
  | { event: 'migration_start'; pending: number }
  /** The D1 bookmark from right before the migrations. Older CLIs ignore it. */
  | { event: 'migration_restore_point'; bookmark: string }
  | { event: 'migration'; name: string; durationMs: number; stability?: 'stable' | 'legacy' }
  | { event: 'migration_warning'; message: string }
  | { event: 'worker_upload'; modules: number }
  /**
   * Saving the release snapshot of a Worker with Durable Objects, before its
   * upload. Older CLIs ignore it.
   */
  | { event: 'snapshot'; modules: number }
  | { event: 'snapshot_done' }
  | { event: 'worker_upload_done' }
  | { event: 'queue_setup'; queues: Array<string> }
  | { event: 'queue_consumer_conflict'; queue: string; ownerScript: string }
  | { event: 'prerender'; pages: number; completed?: number }
  | { event: 'prerender_warning'; message: string }
  | { event: 'prerender_done' }
  | {
      event: 'done';
      deployment: string;
      url: string;
      urls: Array<string>;
      assets: number;
      workers: number;
      migrations?: number;
      published?: boolean;
      /** Opening project subdomains required a certificate check at admission. */
      certificateWarning?: string;
    }
  | {
      event: 'error';
      message: string;
      step: string;
      /** Why it failed, outermost to root: one sanitized line per entry. */
      causes?: Array<string>;
    };

export {
  MANIFEST_REDIRECT_RULE_STATUSES,
  MAX_REVALIDATE_QUERY_ALLOWLIST_ENTRIES,
  MAX_ROUTING_RULES,
  manifestBindingNames,
  validateManifestShape,
} from './validate.ts';
export {
  createDeployResourcePlan,
  type DeployResource,
  type DeployResourcePlan,
} from './resource-plan.ts';
export { createDeployIntent, type DeployIntent, type DeployRuntimeFeatures } from './intent.ts';
export type {
  DeployArtifact,
  DeployAssetManifestEntry,
  DeployAssetSegment,
  DeployAssetSegmentUrlsRequest,
  DeployAssetSegmentUrlsResponse,
  DeployAssetUploadRequest,
  DeployOriginalSources,
  DeploySourceMetadata,
  DeployUploadPayload,
  DeployWorkerInput,
  DeployWorkerModule,
  DeployWorkerStoreModule,
  DeployWorkerStoreUploadResponse,
  DeployWorkerUploadRequest,
  DeployWorkerUploadResponse,
  DeployWorkerUploadUrl,
} from './artifact.ts';
export {
  ASSET_SEGMENT_MAX_ASSETS,
  ASSET_SEGMENT_TARGET_BYTES,
  ASSET_SEGMENT_URLS_BATCH_LIMIT,
  DEPLOY_ARTIFACT_VERSION,
  DEPLOY_ASSET_LIMIT,
  DEPLOY_UPLOAD_URLS_BATCH_LIMIT,
  createDeployArtifact,
  createDeployUploadPayload,
} from './artifact.ts';
export type {
  DeployAppType,
  DeployCapabilitySupport,
  DeployTarget,
  DeployTargetAdapter,
  DeployTargetCapabilities,
} from './target.ts';

export { canonicalJson } from './canonical-json.ts';
export { deployArtifactDigest } from './artifact-digest.ts';
export { hex, sha256Hex } from './digest.ts';
export { errorMessage } from './error-message.ts';
export { isRecord } from './is-record.ts';
export {
  DEFAULT_SANDBOX_IMAGE_NAME,
  isSandboxPlatformImage,
  isSandboxRegistryImage,
  SANDBOX_NODE_IMAGE,
  sandboxImageNamesError,
  sortedSandboxImageNames,
} from './sandbox-images.ts';
export {
  DEFAULT_SANDBOX_INSTANCE_TYPE,
  DEFAULT_SANDBOX_MAX_INSTANCE_TYPE,
  formatSandboxInstanceType,
  isSandboxInstanceType,
  isSandboxMaxInstanceType,
  SANDBOX_INSTANCE_TYPE_RULE,
  SANDBOX_SIZE_NAMES,
  sandboxInstanceTypeText,
  sandboxSize,
  sandboxSizeLimitError,
  type SandboxInstanceType,
  type SandboxMaxInstanceType,
} from './sandbox-size.ts';
export { DISCONNECTED_REQUEST_OUTCOMES, NON_ERROR_REQUEST_OUTCOMES } from './request-outcome.ts';
export { isDestructiveSql } from './destructive-sql.ts';
export type { DestructiveSqlDialect } from './destructive-sql.ts';
export { tokenizeSql, type SqlSegment } from './sql-tokenize.ts';
export {
  canonicalSql,
  classifySqlMigration,
  getMigrationPlanHashInput,
  hasStandalonePragma,
  isSingleStatement,
  MIGRATION_CLASSIFIER_VERSION,
  splitSqlStatements,
  UNSPLIT_MULTI_STATEMENT_PRAGMA,
  type MigrationPlanHashInput,
  type SqlMigrationClassification,
} from './migration-plan.ts';

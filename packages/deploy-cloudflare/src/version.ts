import { Buffer as NodeBuffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { inflateRawSync } from 'node:zlib';
import { canonicalJson, isRecord } from '@void/deploy-core';
import { join } from 'pathslash';
import { parseRootWranglerConfig } from './config.ts';
import { commandDiagnosticFields } from './diagnostics.ts';
import {
  isCleanCommandExit,
  isCompletedCommand,
  isVersionHistoryChanged,
  isWorkerNotFound,
} from './execute.ts';
import type { CloudflareCommandResult, CloudflareCommandRunner } from './execute.ts';
import type { CloudflareUploadResult, WorkflowScheduleCleanup } from './operations.ts';
import {
  isVoidSecretDraftHeader,
  isVoidSecretOnlyDraft,
  isWranglerSecretOnlyDraft,
  VOID_SECRET_DRAFT_MESSAGE,
  VOID_SECRET_DRAFT_SOURCE,
} from './secret-draft.ts';
import { cloudflareStagingPairGuidance } from './staging-guidance.ts';
import {
  inspectWorkflowSchedule,
  isLocalWorkflow,
  readWorkflowDeclarations,
  workflowScheduleCount,
} from './workflows.ts';

const DURABLE_MIGRATION_VERSION_ERROR = 10_211;
const CLOUDFLARE_SECRET_CHANGED_ERROR = 10_220;

type MigrationSummary = Readonly<{ count: number; digest: string }>;

export function summarizeCloudflareMigrations(names: ReadonlyArray<string>): MigrationSummary {
  return {
    count: names.length,
    digest: createHash('sha256').update(JSON.stringify(names)).digest('hex'),
  };
}

export type CloudflareVersionMetadata =
  | Readonly<{
      schema: 1;
      migrations: ReadonlyArray<string> | null;
      migrationSummary?: MigrationSummary;
    }>
  | Readonly<{
      schema: 2;
      migrations: ReadonlyArray<string> | null;
      migrationSummary?: MigrationSummary;
      triggerConfig: CloudflareTriggerConfig;
      /** Digest of the complete Worker upload input, when supplied by the caller. */
      contentHash?: string;
      /** The commit and branch this version was built from, when CI reports them. */
      source?: CloudflareVersionSource;
    }>;

export function cloudflareMigrationSummary(
  metadata: CloudflareVersionMetadata | null | undefined,
): MigrationSummary | undefined {
  return metadata?.migrations
    ? summarizeCloudflareMigrations(metadata.migrations)
    : metadata?.migrationSummary;
}

export type CloudflareVersionSource = Readonly<{
  /** Full 40-character commit SHA. */
  commit?: string;
  branch?: string;
}>;

export type CloudflareTriggerConfig = Readonly<{
  /** This version retained the existing triggers instead of publishing a snapshot. */
  preserve?: boolean;
  preserveRoutes?: boolean;
  preserveWorkersDev?: boolean;
  preservePreviewUrls?: boolean;
  /** Fingerprint of explicit non-versioned settings while remote triggers stay opaque. */
  settingsHash?: string;
  /** Explicit Worker-wide observability settings, published after version activation. */
  observability?: Readonly<Record<string, unknown>>;
  /** Explicit Worker-wide Logpush setting, published after version activation. */
  logpush?: boolean;
  workers_dev: boolean;
  preview_urls: boolean;
  routes: ReadonlyArray<unknown>;
  crons: ReadonlyArray<unknown>;
  queueConsumers: ReadonlyArray<unknown>;
  workflows: ReadonlyArray<unknown>;
  /** Replay a previous name's schedule removal until the provider confirms it is clear. */
  workflowScheduleCleanup?: ReadonlyArray<WorkflowScheduleCleanup>;
  /** Scheduled names waiting for the old names to release capacity, including on an atomic retry. */
  deferredWorkflowSchedules?: ReadonlyArray<string>;
  /**
   * Email Routing addresses (`addresses` in Wrangler config). The Cloudflare CLI applies its
   * Email Routing plan inside `triggers deploy` — `undefined` skips the plan entirely, while
   * `[]` is a destructive plan that deletes every rule this Worker owns — so the two must stay
   * distinct through the snapshot. Absent from annotations written before this field existed.
   */
  addresses?: ReadonlyArray<string>;
}>;

export type CloudflareTrafficConfig = Pick<
  CloudflareTriggerConfig,
  'workers_dev' | 'preview_urls' | 'routes'
>;

/**
 * Result of an account workers.dev subdomain lookup. `uploader-changed` means the lookup refused
 * to run a changed uploader with the session credentials.
 */
export type CloudflareWorkersDevSubdomainLookup =
  | { ok: true; subdomain: string }
  | { ok: false; reason: 'unavailable' | 'uploader-changed' };

export type CloudflareVersionActivation =
  | {
      ok: true;
      versionId: string;
      previewUrl?: string;
      previousVersionId: string | null;
      workersDevSubdomain?: string;
      preservedTriggers?: boolean;
      trafficConfig?: CloudflareTrafficConfig;
    }
  | {
      ok: false;
      reason:
        | 'uploader-changed'
        | 'status-failed'
        | 'deployment-changed'
        | 'inheritance-source-unavailable'
        | 'inheritance-source-changed'
        | 'traffic-preservation-unavailable'
        | 'traffic-split-unsupported'
        | 'upload-failed'
        | 'upload-output-invalid'
        | 'preview-unavailable'
        | 'readiness-staging-failed'
        | 'readiness-failed'
        | 'readiness-access-denied'
        | 'bootstrap-failed'
        | 'bootstrap-output-invalid'
        | 'bootstrap-readiness-failed'
        | 'bootstrap-readiness-access-denied'
        | 'atomic-failed'
        | 'atomic-output-invalid'
        | 'atomic-readiness-failed'
        | 'atomic-readiness-access-denied'
        | 'activation-failed'
        | 'triggers-failed';
      status?: number;
      cloudflareErrorCode?: number;
      diagnostic?: string;
      /** Wrangler reached Cloudflare's Containers entitlement endpoint and received a 403. */
      containersUnavailable?: boolean;
      /** The deployment stopped after upload and before activation. */
      beforeActivation?: true;
      versionId?: string;
      previousVersionId?: string | null;
      rollback?: 'not-needed' | 'succeeded' | 'failed' | 'unavailable' | 'unsafe';
      /**
       * Cloudflare refused to restore the previous version because a secret
       * changed with this deploy, so Void forced it. The previous version runs
       * with its earlier secret values.
       */
      restoredOlderSecrets?: true;
      /**
       * Version serving 100% of production when this command stopped, or null when Void could
       * not read it. Set when a concurrent operation superseded this command, on every
       * `triggers-failed` result, and after any automatic traffic restoration that read status.
       */
      activeVersionId?: string | null;
      /**
       * Set on `triggers-failed`. `yes`: Void re-applied the live version's own trigger snapshot.
       * `no`: the live version runs with partly updated triggers. `unknown`: Void replayed a
       * snapshot but could not confirm the outcome.
       */
      triggersRestored?: 'yes' | 'no' | 'unknown';
      /**
       * Set on `triggers-failed` when Void kept this deploy's version live instead of switching
       * back. `placeholder`: the previous version is an empty placeholder or secret-only draft.
       * `no-trigger-snapshot`: the previous version has no Void trigger snapshot to replay.
       * `atomic`: the deploy published without a staged version, so Void does not switch back.
       * Absent when there was no previous version or Void could not inspect it.
       */
      restoreSkipped?: 'placeholder' | 'no-trigger-snapshot' | 'atomic';
      /** Whether Void restored the active version's immutable trigger snapshot. */
      triggerRepair?: 'succeeded' | 'failed' | 'unavailable';
      /**
       * Access denied a readiness probe to this custom-route origin. The probe carried no Access
       * credentials because `readinessHeadersOrigin` did not name the origin.
       */
      customRouteReadinessOrigin?: string;
      workersDev?: boolean;
    };

type ProductionVersionPercentage = Readonly<{ versionId: string; percentage: number }>;

type CurrentProductionVersion =
  | {
      kind: 'ok';
      versionId: string | null;
      versions: ReadonlyArray<ProductionVersionPercentage>;
      deploymentId?: string;
    }
  | { kind: 'failed'; status?: number; diagnostic?: string }
  | { kind: 'split' };

type RecentCloudflareVersion = Readonly<{
  id: string;
  number: number;
  inspection: Record<string, unknown>;
}>;

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- workers-types declares Buffer as any in this Node package.
const Buffer = NodeBuffer as BufferConstructor;
const MAX_VERSION_MESSAGE_BYTES = 1000;

/** Encode migration state into Cloudflare's version annotation for safe rollback diagnostics. */
export function encodeCloudflareVersionMessage(
  history: ReadonlyArray<string> | MigrationSummary | null,
  triggerConfig?: CloudflareTriggerConfig,
  options?: Readonly<{ contentHash?: string; source?: CloudflareVersionSource }>,
): string;
/** @deprecated Pass `{ contentHash }` as the third argument instead of a string. */
export function encodeCloudflareVersionMessage(
  history: ReadonlyArray<string> | MigrationSummary | null,
  triggerConfig: CloudflareTriggerConfig | undefined,
  contentHash: string,
): string;
export function encodeCloudflareVersionMessage(
  history: ReadonlyArray<string> | MigrationSummary | null,
  triggerConfig?: CloudflareTriggerConfig,
  options: string | Readonly<{ contentHash?: string; source?: CloudflareVersionSource }> = {},
): string {
  const extra = typeof options === 'string' ? { contentHash: options } : options;
  const source = parseVersionSource(extra.source);
  const migrationState =
    history && 'digest' in history
      ? { migrations: null, migrationSummary: history }
      : { migrations: history };
  const metadata: CloudflareVersionMetadata = triggerConfig
    ? {
        schema: 2,
        ...migrationState,
        triggerConfig,
        ...(extra.contentHash ? { contentHash: extra.contentHash } : {}),
        ...(source ? { source } : {}),
      }
    : { schema: 1, ...migrationState };
  return `void:${JSON.stringify(metadata)}`;
}

/** The immutable Worker version annotation shared by the deployment and installer APIs. */
export function cloudflareVersionAnnotation(version: unknown): string | null {
  const message =
    isRecord(version) && isRecord(version.annotations) && version.annotations['workers/message'];
  return typeof message === 'string' ? message : null;
}

const VERSION_REFERENCE = /^void:ref:([a-f0-9]{64})(?::(0|[1-9]\d*):([a-f0-9]{64})|:unknown)?$/;

/** The provider annotation for a recovery record that needs its own Worker module. */
export function cloudflareVersionMessageReference(message: string): string | undefined {
  if (Buffer.byteLength(message) <= MAX_VERSION_MESSAGE_BYTES) {
    return undefined;
  }
  const metadata = parseCloudflareVersionMessage(message);
  if (!metadata) {
    return undefined;
  }
  const summary = cloudflareMigrationSummary(metadata);
  const digest = createHash('sha256').update(message).digest('hex');
  return 'void:ref:' + digest + (summary ? ':' + summary.count + ':' + summary.digest : ':unknown');
}

export function cloudflareVersionMessageModule(reference: string): string {
  const match = VERSION_REFERENCE.exec(reference);
  if (!match) {
    throw new Error('Invalid Cloudflare recovery metadata reference.');
  }
  return '__void_recovery_' + match[1] + '.txt';
}

class CloudflareVersionRecoveryError extends Error {}

/** Resolve only references written by Void, using the exact immutable Worker's modules. */
export async function resolveCloudflareVersionMessage(
  message: string | null,
  versionId: string,
  // oxlint-disable-next-line quality/no-unknown-returns -- Validate the provider response before reading module bytes.
  source: VersionReader | (() => Promise<unknown>),
): Promise<string | null> {
  if (!message || !VERSION_REFERENCE.test(message)) {
    return message;
  }
  try {
    const name = cloudflareVersionMessageModule(message);
    const version =
      typeof source === 'function' ? await source() : await readVersionSource(source, versionId);
    if (isRecord(version) && version.id === versionId && Array.isArray(version.modules)) {
      const modules: Array<unknown> = version.modules;
      const matching = modules.filter((module) => isRecord(module) && module.name === name);
      const module = matching[0];
      if (
        matching.length === 1 &&
        isRecord(module) &&
        module.content_type === 'text/plain' &&
        typeof module.content_base64 === 'string'
      ) {
        const value = Buffer.from(module.content_base64, 'base64').toString('utf8');
        const expected = cloudflareVersionMessageReference(value);
        // Early references contained only the full record's SHA-256.
        if (expected === message || expected?.startsWith(message + ':')) {
          return value;
        }
      }
    }
  } catch (cause) {
    throw new CloudflareVersionRecoveryError(
      `Could not read the recovery metadata for Cloudflare Worker version ${versionId}.`,
      { cause },
    );
  }
  throw new CloudflareVersionRecoveryError(
    `Could not verify the recovery metadata for Cloudflare Worker version ${versionId}.`,
  );
}

/** Read migration state written by {@link encodeCloudflareVersionMessage}. */
export function parseCloudflareVersionMessage(
  message: string | null | undefined,
): CloudflareVersionMetadata | null {
  if (!message?.startsWith('void:')) {
    return null;
  }
  const reference = VERSION_REFERENCE.exec(message);
  if (reference) {
    if (message.endsWith(':unknown')) {
      return { schema: 1, migrations: null };
    }
    const count = Number(reference[2]);
    return reference[2] && Number.isSafeInteger(count)
      ? { schema: 1, migrations: null, migrationSummary: { count, digest: reference[3] } }
      : null;
  }
  try {
    const json =
      message.startsWith('void:z:') && message.length <= MAX_VERSION_MESSAGE_BYTES
        ? inflateRawSync(Buffer.from(message.slice(7), 'base64url'), {
            maxOutputLength: 1024 * 1024,
          }).toString('utf8')
        : message.slice(5);
    const value: unknown = JSON.parse(json);
    if (
      !isRecord(value) ||
      (value.schema !== 1 && value.schema !== 2) ||
      (value.migrations !== null &&
        (!Array.isArray(value.migrations) ||
          !value.migrations.every(
            (migration): migration is string => typeof migration === 'string',
          )))
    ) {
      return null;
    }
    const summary = value.migrationSummary;
    let migrationSummary: MigrationSummary | undefined;
    if (
      value.migrations === null &&
      isRecord(summary) &&
      typeof summary.count === 'number' &&
      Number.isSafeInteger(summary.count) &&
      summary.count >= 0 &&
      typeof summary.digest === 'string' &&
      /^[a-f0-9]{64}$/.test(summary.digest)
    ) {
      migrationSummary = { count: summary.count, digest: summary.digest };
    }
    const migrationState = {
      migrations: value.migrations,
      ...(migrationSummary && { migrationSummary }),
    };
    if (value.schema === 1) {
      // Schema 1 did not capture preview_urls and represented an omitted
      // workers_dev ambiguously. Keep its migration history, but never expose
      // its incomplete trigger state to rollback.
      return { schema: 1, ...migrationState };
    }
    const triggerConfig = parseTriggerConfig(value.triggerConfig);
    if (!triggerConfig) {
      return null;
    }
    const source = parseVersionSource(value.source);
    return {
      schema: 2,
      ...migrationState,
      triggerConfig,
      ...(typeof value.contentHash === 'string' && /^[a-f0-9]{64}$/.test(value.contentHash)
        ? { contentHash: value.contentHash }
        : {}),
      ...(source ? { source } : {}),
    };
  } catch {
    return null;
  }
}

/** Keep only a full commit SHA and a bounded branch name; drop anything else. */
function parseVersionSource(value: unknown): CloudflareVersionSource | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const commit =
    typeof value.commit === 'string' && /^[a-f0-9]{40}$/.test(value.commit)
      ? value.commit
      : undefined;
  const branch =
    typeof value.branch === 'string' && value.branch.length > 0 && value.branch.length <= 255
      ? value.branch
      : undefined;
  return commit || branch
    ? { ...(commit ? { commit } : {}), ...(branch ? { branch } : {}) }
    : undefined;
}

/**
 * Capture shared configuration published after activation: routes, workers.dev / preview flags,
 * crons, queue consumers, workflows, Email Routing addresses, and explicit observability.
 */
export function readCloudflareTriggerConfig(
  configPath: string,
  sourceConfigPath?: string,
): CloudflareTriggerConfig {
  const config = parseRootWranglerConfig(configPath);
  // Build tooling can supply defaults; only authored settings may change the live Worker.
  const source = sourceConfigPath ? parseRootWranglerConfig(sourceConfigPath) : config;
  const result = triggerConfigFromWrangler({
    ...config,
    observability: source.observability,
    logpush: source.logpush,
  });
  if (!sourceConfigPath) {
    return result;
  }
  return {
    ...result,
    settingsHash: nonVersionedSettingsHash(source),
    ...(source.route === undefined && source.routes === undefined ? { preserveRoutes: true } : {}),
    ...(source.workers_dev === undefined ? { preserveWorkersDev: true } : {}),
    ...(source.preview_urls === undefined ? { preservePreviewUrls: true } : {}),
  };
}

/** Apply a version's persisted triggers and Worker settings using an isolated temporary config. */
export async function deployCloudflareVersionTriggers(options: {
  runWrangler: CloudflareCommandRunner;
  workerName: string;
  configPath?: string;
  triggerConfig: CloudflareTriggerConfig;
  /** Exact trigger state active before this transition, used to remove stale state. */
  previousTriggerConfig?: CloudflareTriggerConfig;
  /** Wrangler skips an empty Custom Domain set, so the caller may publish it directly. */
  publishEmptyCustomDomains?: () => Promise<CloudflareCommandResult>;
  /** cf skips an empty Cron Trigger set, so the caller may publish it directly. */
  publishEmptyCrons?: () => Promise<CloudflareCommandResult>;
  manageRoutes?: boolean;
}): Promise<CloudflareCommandResult> {
  if (options.triggerConfig.preserve) {
    return { status: 0, stdout: '', stderr: '' };
  }
  const source = options.configPath ? parseRootWranglerConfig(options.configPath) : {};
  // `triggers deploy` still validates unrelated upload configuration. Build a trigger-only
  // config so an ephemeral assets directory (or another bundle-only field) cannot break the
  // post-activation reconciliation after `versions upload` has already consumed it.
  const base = pickWranglerTriggerContext(source);
  const config = triggerWranglerConfig(base, options.triggerConfig, options.manageRoutes);
  const directory = mkdtempSync(join(tmpdir(), 'void-version-triggers-'));
  const configPath = join(directory, 'wrangler.json');
  try {
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    // Workflow schedules share an account quota. Release the retired names before registering replacements.
    const scheduled = scheduledWorkflows(
      options.workerName,
      options.previousTriggerConfig?.workflows,
    );
    const removed = removedWorkflowSchedules(
      options.triggerConfig,
      options.previousTriggerConfig,
      scheduled,
    );
    for (const workflow of removed.values()) {
      const cleared = await options.runWrangler(
        {
          ...workflow,
          type: 'triggers.clear-workflow-schedules',
          workerName: options.workerName,
          configPath,
          inspectOnly: false,
        },
        { capture: true },
      );
      if (!isCleanCommandExit(cleared)) {
        return cleared;
      }
    }
    const deployed = await options.runWrangler(
      { type: 'triggers.deploy', configPath, workerName: options.workerName },
      { capture: false },
    );
    if (!isCleanCommandExit(deployed)) {
      return deployed;
    }
    if (options.triggerConfig.crons.length === 0 && options.publishEmptyCrons) {
      const published = await options.publishEmptyCrons();
      if (!isCleanCommandExit(published)) {
        return published;
      }
    }
    for (const queue of removedQueueConsumers(
      options.triggerConfig,
      options.previousTriggerConfig,
    )) {
      const removed = await options.runWrangler(
        {
          type: 'queues.consumer.remove',
          queueName: queue,
          workerName: options.workerName,
          configPath,
        },
        { capture: false },
      );
      if (!isCleanCommandExit(removed)) {
        return removed;
      }
    }
    if (
      options.manageRoutes !== false &&
      !options.triggerConfig.preserveRoutes &&
      hasCustomDomains(options.previousTriggerConfig?.routes) &&
      !hasCustomDomains(options.triggerConfig.routes)
    ) {
      if (!options.publishEmptyCustomDomains) {
        return {
          status: 1,
          stdout: '',
          stderr:
            'Cloudflare could not publish an empty Custom Domain set and no direct publisher was available.',
        };
      }
      const published = await options.publishEmptyCustomDomains();
      if (!isCleanCommandExit(published)) {
        return published;
      }
    }
    return deployed;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function pickWranglerTriggerContext(source: Record<string, unknown>) {
  const result: Partial<
    Record<'account_id' | 'name' | 'legacy_env' | 'send_metrics' | 'compliance_region', unknown>
  > = {};
  for (const key of [
    'account_id',
    'name',
    'legacy_env',
    'send_metrics',
    'compliance_region',
  ] as const) {
    if (Object.hasOwn(source, key)) {
      result[key] = source[key];
    }
  }
  return result;
}

export type CloudflareTriggerStabilization =
  | Readonly<{
      ok: true;
      activeVersionId: string;
      targetOwnsTraffic: boolean;
    }>
  | Readonly<{
      ok: false;
      reason: 'status-failed' | 'traffic-split' | 'metadata-unavailable' | 'triggers-failed';
      status?: number;
      activeVersionId?: string | null;
      /** Bounded trigger command error text, redacted like other uploader diagnostics. */
      diagnostic?: string;
    }>;

type ActivationStatusOptions = VersionReader & {
  targetVersionId: string;
  /** Deployment IDs observed before the successful activation write. */
  staleDeploymentIds?: ReadonlyArray<string>;
  statusRetryDelaysMs?: ReadonlyArray<number>;
  sleep?: (milliseconds: number) => Promise<void>;
};

async function readPostActivationOwner(
  options: ActivationStatusOptions,
): Promise<CurrentProductionVersion> {
  const delays = options.statusRetryDelaysMs ?? STALE_VERSION_HISTORY_DELAYS_MS;
  for (let attempt = 0; ; attempt++) {
    const owner = await readCurrentProductionVersion(options);
    if (
      owner.kind !== 'ok' ||
      owner.versionId === options.targetVersionId ||
      !owner.deploymentId ||
      !options.staleDeploymentIds?.includes(owner.deploymentId)
    ) {
      return owner;
    }
    const wait = delays[attempt];
    if (wait === undefined) {
      return {
        kind: 'failed',
        diagnostic: `Cloudflare accepted activation of Worker version ${options.targetVersionId}, but its status still shows the earlier deployment ${owner.deploymentId}.`,
      };
    }
    await (options.sleep ?? delay)(wait);
  }
}

/**
 * Reconcile triggers to the version that actually owns production traffic.
 *
 * Worker Version activation and `wrangler triggers deploy` are separate Cloudflare operations.
 * Another deploy or rollback can therefore take ownership between them. Re-read ownership before
 * and after every trigger publication and, when it changes, repair the new owner's immutable
 * schema-2 snapshot. The bounded loop fails closed if traffic never stabilizes.
 */
export async function stabilizeCloudflareVersionTriggers(
  options: ActivationStatusOptions & {
    targetTriggerConfig: CloudflareTriggerConfig;
    previousTriggerConfig?: CloudflareTriggerConfig;
    knownTriggerConfigs?: Readonly<Record<string, CloudflareTriggerConfig>>;
    publishEmptyCustomDomains?: () => Promise<CloudflareCommandResult>;
    publishEmptyCrons?: () => Promise<CloudflareCommandResult>;
    manageRoutes?: boolean;
    attempts?: number;
  },
): Promise<CloudflareTriggerStabilization> {
  let cleanupBaseline = mergeTriggerCleanupBaselines(
    options.previousTriggerConfig,
    options.targetTriggerConfig,
  );
  const attempts = Math.max(1, options.attempts ?? 4);

  for (let attempt = 0; attempt < attempts; attempt++) {
    const owner = await readPostActivationOwner(options);
    if (owner.kind === 'failed') {
      return {
        ok: false,
        reason: 'status-failed',
        status: owner.status,
        diagnostic: owner.diagnostic,
      };
    }
    if (owner.kind === 'split') {
      return { ok: false, reason: 'traffic-split' };
    }
    if (!owner.versionId) {
      return { ok: false, reason: 'metadata-unavailable', activeVersionId: null };
    }

    const activeVersionId = owner.versionId;
    let activeTriggerConfig =
      activeVersionId === options.targetVersionId
        ? options.targetTriggerConfig
        : options.knownTriggerConfigs?.[activeVersionId];
    if (!activeTriggerConfig && activeVersionId !== options.targetVersionId) {
      const metadata = await readCloudflareVersionMetadata(options, activeVersionId);
      activeTriggerConfig = metadata?.schema === 2 ? metadata.triggerConfig : undefined;
    }
    if (!activeTriggerConfig) {
      return { ok: false, reason: 'metadata-unavailable', activeVersionId };
    }

    const triggers = await deployCloudflareVersionTriggers({
      runWrangler: options.runWrangler,
      workerName: options.workerName,
      configPath: options.configPath,
      triggerConfig: activeTriggerConfig,
      previousTriggerConfig: cleanupBaseline,
      publishEmptyCustomDomains: options.publishEmptyCustomDomains,
      publishEmptyCrons: options.publishEmptyCrons,
      manageRoutes: options.manageRoutes,
    });
    if (!isCleanCommandExit(triggers)) {
      return {
        ok: false,
        reason: 'triggers-failed',
        status: triggers.status,
        activeVersionId,
        ...commandDiagnosticFields(triggers),
      };
    }

    cleanupBaseline = mergeTriggerCleanupBaselines(cleanupBaseline, activeTriggerConfig);
    const after = await readPostActivationOwner(options);
    if (after.kind === 'failed') {
      return {
        ok: false,
        reason: 'status-failed',
        status: after.status,
        diagnostic: after.diagnostic,
      };
    }
    if (after.kind === 'split') {
      return { ok: false, reason: 'traffic-split' };
    }
    if (after.versionId === activeVersionId) {
      return {
        ok: true,
        activeVersionId,
        targetOwnsTraffic: activeVersionId === options.targetVersionId,
      };
    }
  }

  return { ok: false, reason: 'status-failed' };
}

function triggerRepairOutcome(
  result: CloudflareTriggerStabilization,
): 'succeeded' | 'failed' | 'unavailable' {
  if (result.ok) {
    return 'succeeded';
  }
  return result.reason === 'metadata-unavailable' ? 'unavailable' : 'failed';
}

const unique = (values: ReadonlyArray<unknown>): Array<unknown> => {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = JSON.stringify(value);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
};

function mergeTriggerCleanupBaselines(
  ...configs: Array<CloudflareTriggerConfig | undefined>
): CloudflareTriggerConfig {
  const present = configs.filter(
    (config): config is CloudflareTriggerConfig => config !== undefined,
  );
  // Keep `addresses` absent when no config carried a plan (see CloudflareTriggerConfig).
  const withAddresses = present.filter((config) => config.addresses !== undefined);
  return {
    workers_dev: present.some((config) => config.workers_dev),
    preview_urls: present.some((config) => config.preview_urls),
    routes: unique(present.flatMap((config) => config.routes)),
    crons: unique(present.flatMap((config) => config.crons)),
    queueConsumers: unique(present.flatMap((config) => config.queueConsumers)),
    workflows: unique(present.flatMap((config) => config.workflows)),
    workflowScheduleCleanup: present.flatMap((config) => config.workflowScheduleCleanup ?? []),
    ...(withAddresses.length === 0
      ? {}
      : { addresses: [...new Set(withAddresses.flatMap((config) => config.addresses ?? []))] }),
  };
}

function removedQueueConsumers(
  desired: CloudflareTriggerConfig,
  previous: CloudflareTriggerConfig | undefined,
): Array<string> {
  if (!previous) {
    return [];
  }
  const desiredQueues = new Set(queueConsumerNames(desired.queueConsumers));
  return queueConsumerNames(previous.queueConsumers)
    .filter((queue) => !desiredQueues.has(queue))
    .sort();
}

function queueConsumerNames(consumers: ReadonlyArray<unknown>): Array<string> {
  return [
    ...new Set(
      consumers.flatMap((consumer) =>
        isRecord(consumer) && typeof consumer.queue === 'string' ? [consumer.queue] : [],
      ),
    ),
  ];
}

function triggerConfigWithQueueConsumerCleanup(
  previous: CloudflareTriggerConfig | undefined,
  cleanup: ReadonlyArray<string> | undefined,
): CloudflareTriggerConfig | undefined {
  const queues = [...new Set((cleanup ?? []).filter((queue) => queue.length > 0))];
  if (queues.length === 0) {
    return previous;
  }
  // A concurrent rollback replays this copy verbatim, so spread every snapshot field.
  const base: CloudflareTriggerConfig = previous ?? {
    workers_dev: false,
    preview_urls: false,
    routes: [],
    crons: [],
    queueConsumers: [],
    workflows: [],
  };
  return {
    ...base,
    queueConsumers: [
      ...base.queueConsumers,
      ...queues.flatMap((queue) =>
        !queueConsumerNames(base.queueConsumers).includes(queue) ? [{ queue }] : [],
      ),
    ],
  };
}

/** Local schedules, keyed by the account-scoped Workflow name. */
function scheduledWorkflows(workerName: string, workflows: ReadonlyArray<unknown> = []) {
  const result = new Map<string, { count: number; cleanup: WorkflowScheduleCleanup }>();
  for (const workflow of workflows) {
    if (
      isLocalWorkflow(workflow, workerName) &&
      typeof workflow.name === 'string' &&
      typeof workflow.class_name === 'string'
    ) {
      const count = workflowScheduleCount(workflow.schedules);
      if (count) {
        result.set(workflow.name, {
          count,
          cleanup: {
            workflowName: workflow.name,
            className: workflow.class_name,
            limits: workflow.limits,
            concurrency: workflow.concurrency,
            default_retention: workflow.default_retention,
          },
        });
      }
    }
  }
  return result;
}

function removedWorkflowSchedules(
  desired: CloudflareTriggerConfig,
  previous: CloudflareTriggerConfig | undefined,
  scheduled: ReturnType<typeof scheduledWorkflows>,
) {
  const pending = new Map<string, WorkflowScheduleCleanup>();
  for (const entry of [
    ...(previous?.workflowScheduleCleanup ?? []),
    ...(desired.workflowScheduleCleanup ?? []),
  ]) {
    pending.set(entry.workflowName, entry);
  }
  for (const [name, { cleanup }] of scheduled) {
    pending.set(name, cleanup);
  }
  for (const workflow of desired.workflows) {
    if (isRecord(workflow) && typeof workflow.name === 'string') {
      pending.delete(workflow.name);
    }
  }
  return pending;
}

// A failed atomic publication can leave code live before its schedules have been reconciled.
async function recordWorkflowScheduleCleanup(
  options: CloudflareVersionActivationOptions,
  desired: CloudflareTriggerConfig,
  previous: CloudflareTriggerConfig,
): Promise<CloudflareTriggerConfig> {
  const scheduled = scheduledWorkflows(options.workerName, previous.workflows);
  const pending = removedWorkflowSchedules(desired, previous, scheduled);
  for (const [name, entry] of pending) {
    if (!scheduled.has(name) && (await inspectWorkflowSchedule(options, entry)) === false) {
      pending.delete(name);
    }
  }
  if (!pending.size) {
    return desired;
  }
  // Retain unregistered replacements on retries; older snapshots only identify the removals.
  const deferredWorkflowSchedules: Array<string> = [];
  for (const [name, { count }] of scheduledWorkflows(options.workerName, desired.workflows)) {
    if (
      count > (scheduled.get(name)?.count ?? 0) ||
      (previous.deferredWorkflowSchedules?.includes(name) ??
        Boolean(previous.workflowScheduleCleanup?.length))
    ) {
      deferredWorkflowSchedules.push(name);
    }
  }
  return { ...desired, workflowScheduleCleanup: [...pending.values()], deferredWorkflowSchedules };
}

function hasCustomDomains(routes: ReadonlyArray<unknown> | undefined): boolean {
  return routes?.some((route) => isRecord(route) && route.custom_domain === true) === true;
}

/** Select a configured HTTPS route that is guaranteed to cover /__void/ready. */
function customRouteReadinessUrl(routes: ReadonlyArray<unknown>): string | undefined {
  for (const route of routes) {
    const record = isRecord(route) ? route : undefined;
    const pattern =
      typeof route === 'string'
        ? route
        : typeof record?.pattern === 'string'
          ? record.pattern
          : undefined;
    if (!pattern) {
      continue;
    }
    const customDomain = record?.custom_domain === true;
    const withoutScheme = pattern.replace(/^https?:\/\//i, '');
    const slash = withoutScheme.indexOf('/');
    const hostname = (slash < 0 ? withoutScheme : withoutScheme.slice(0, slash)).trim();
    const path = slash < 0 ? '' : withoutScheme.slice(slash);
    if (!hostname || hostname.includes('*') || (!customDomain && path !== '/*' && path !== '*')) {
      continue;
    }
    return `https://${hostname}`;
  }
  return undefined;
}

function triggerConfigFromWrangler(config: Record<string, unknown>): CloudflareTriggerConfig {
  const triggers = isRecord(config.triggers) ? config.triggers : {};
  const queues = isRecord(config.queues) ? config.queues : {};
  const routes = Array.isArray(config.routes)
    ? config.routes
    : config.route === undefined
      ? []
      : [config.route];
  // Wrangler disables workers.dev by default when an explicit route is
  // configured. Persist the effective value so trigger publication and
  // rollback do not accidentally reopen the public workers.dev hostname.
  const workersDev =
    typeof config.workers_dev === 'boolean' ? config.workers_dev : routes.length === 0;
  const addresses = readStringArray(config.addresses);
  return {
    ...(config.routes === undefined && config.route === undefined ? { preserveRoutes: true } : {}),
    ...(config.workers_dev === undefined ? { preserveWorkersDev: true } : {}),
    ...(config.preview_urls === undefined ? { preservePreviewUrls: true } : {}),
    settingsHash: nonVersionedSettingsHash(config),
    ...(isRecord(config.observability) ? { observability: config.observability } : {}),
    ...(typeof config.logpush === 'boolean' ? { logpush: config.logpush } : {}),
    workers_dev: workersDev,
    preview_urls: typeof config.preview_urls === 'boolean' ? config.preview_urls : workersDev,
    routes,
    crons: Array.isArray(triggers.crons) ? triggers.crons : [],
    queueConsumers: Array.isArray(queues.consumers) ? queues.consumers : [],
    workflows: readWorkflowDeclarations(config),
    ...(addresses === undefined ? {} : { addresses }),
  };
}

/** Trigger state recorded by a schema-2 version message, otherwise read from local config. */
function desiredTriggerConfigFor(
  metadata: CloudflareVersionMetadata | null,
  configPath: string | undefined,
): CloudflareTriggerConfig {
  if (metadata?.schema === 2) {
    return metadata.triggerConfig;
  }
  return configPath ? readCloudflareTriggerConfig(configPath) : triggerConfigFromWrangler({});
}

/** A string array, or undefined when the field is absent or malformed. */
function readStringArray(value: unknown): ReadonlyArray<string> | undefined {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
    ? value
    : undefined;
}

function nonVersionedSettingsHash(config: Record<string, unknown>): string {
  const settings = Object.fromEntries(
    ['logpush', 'observability', 'tail_consumers', 'streaming_tail_consumers'].flatMap((key) =>
      config[key] !== undefined ? [[key, config[key]]] : [],
    ),
  );
  return createHash('sha256').update(canonicalJson(settings)).digest('hex');
}

function parseTriggerConfig(value: unknown): CloudflareTriggerConfig | null {
  if (!isRecord(value)) {
    return null;
  }
  const addresses = readStringArray(value.addresses);
  const cleanup = value.workflowScheduleCleanup;
  const deferred = readStringArray(value.deferredWorkflowSchedules);
  if (
    ['preserve', 'preserveRoutes', 'preserveWorkersDev', 'preservePreviewUrls', 'logpush'].some(
      (key) => value[key] !== undefined && typeof value[key] !== 'boolean',
    ) ||
    (value.settingsHash !== undefined && typeof value.settingsHash !== 'string') ||
    (value.observability !== undefined && !isRecord(value.observability)) ||
    typeof value.workers_dev !== 'boolean' ||
    typeof value.preview_urls !== 'boolean' ||
    !Array.isArray(value.routes) ||
    !Array.isArray(value.crons) ||
    !Array.isArray(value.queueConsumers) ||
    !Array.isArray(value.workflows) ||
    (value.deferredWorkflowSchedules !== undefined && deferred === undefined) ||
    (cleanup !== undefined &&
      (!Array.isArray(cleanup) ||
        !cleanup.every(
          (entry): entry is WorkflowScheduleCleanup =>
            isRecord(entry) &&
            typeof entry.workflowName === 'string' &&
            typeof entry.className === 'string',
        ))) ||
    (value.addresses !== undefined && addresses === undefined)
  ) {
    return null;
  }
  return {
    ...(value.preserve === true ? { preserve: true } : {}),
    ...(value.preserveRoutes === true ? { preserveRoutes: true } : {}),
    ...(value.preserveWorkersDev === true ? { preserveWorkersDev: true } : {}),
    ...(value.preservePreviewUrls === true ? { preservePreviewUrls: true } : {}),
    ...(typeof value.settingsHash === 'string' ? { settingsHash: value.settingsHash } : {}),
    ...(isRecord(value.observability) ? { observability: value.observability } : {}),
    ...(typeof value.logpush === 'boolean' ? { logpush: value.logpush } : {}),
    workers_dev: value.workers_dev,
    preview_urls: value.preview_urls,
    routes: value.routes,
    crons: value.crons,
    queueConsumers: value.queueConsumers,
    workflows: value.workflows,
    ...(cleanup && { workflowScheduleCleanup: cleanup }),
    ...(deferred && { deferredWorkflowSchedules: deferred }),
    ...(addresses === undefined ? {} : { addresses }),
  };
}

interface WranglerTriggerConfig extends Record<string, unknown> {
  routes?: CloudflareTriggerConfig['routes'];
  addresses?: CloudflareTriggerConfig['addresses'];
  workers_dev?: boolean;
  preview_urls?: boolean;
}

function triggerWranglerConfig(
  base: Record<string, unknown>,
  triggerConfig: CloudflareTriggerConfig,
  manageRoutes = true,
) {
  const triggers = isRecord(base.triggers) ? { ...base.triggers } : {};
  const queues = isRecord(base.queues) ? { ...base.queues } : {};
  triggers.crons = [...triggerConfig.crons];
  queues.consumers = [...triggerConfig.queueConsumers];
  const workflowExports = new Map<string, unknown>();
  const workflows: Array<unknown> = [];
  for (const entry of triggerConfig.workflows) {
    if (
      isRecord(entry) &&
      entry.type === 'workflow' &&
      typeof entry.class_name === 'string' &&
      entry.binding === undefined
    ) {
      const { class_name: className, ...declaration } = entry;
      workflowExports.set(className, declaration);
    } else {
      workflows.push(entry);
    }
  }
  const config: WranglerTriggerConfig = {
    ...base,
    ...(triggerConfig.observability === undefined
      ? {}
      : { observability: triggerConfig.observability }),
    ...(triggerConfig.logpush === undefined ? {} : { logpush: triggerConfig.logpush }),
    triggers,
    queues,
    workflows,
    ...(workflowExports.size ? { exports: Object.fromEntries(workflowExports) } : {}),
    workers_dev: triggerConfig.workers_dev,
    preview_urls: triggerConfig.preview_urls,
  };
  if (manageRoutes && !triggerConfig.preserveRoutes) {
    config.routes = [...triggerConfig.routes];
  }
  // Replay only a recorded plan; `[]` would delete every Email Routing rule this Worker owns.
  if (triggerConfig.addresses !== undefined) {
    config.addresses = [...triggerConfig.addresses];
  }
  if (triggerConfig.preserveWorkersDev) {
    delete config.workers_dev;
  }
  if (triggerConfig.preservePreviewUrls) {
    delete config.preview_urls;
  }
  delete config.route;
  return config;
}

function resolvePreservedTraffic(
  desired: CloudflareTriggerConfig,
  previous: CloudflareTrafficConfig | undefined,
  workerExists: boolean,
): CloudflareTriggerConfig | null {
  const preservesTraffic =
    desired.preserveRoutes || desired.preserveWorkersDev || desired.preservePreviewUrls;
  if (preservesTraffic && workerExists && !previous) {
    return null;
  }
  return {
    ...(desired.preserve ? { preserve: true } : {}),
    ...(desired.settingsHash ? { settingsHash: desired.settingsHash } : {}),
    ...(desired.observability === undefined ? {} : { observability: desired.observability }),
    ...(desired.logpush === undefined ? {} : { logpush: desired.logpush }),
    workers_dev: desired.preserveWorkersDev
      ? (previous?.workers_dev ?? desired.workers_dev)
      : desired.workers_dev,
    preview_urls: desired.preservePreviewUrls
      ? (previous?.preview_urls ?? desired.preview_urls)
      : desired.preview_urls,
    routes: desired.preserveRoutes ? (previous?.routes ?? desired.routes) : desired.routes,
    crons: desired.crons,
    queueConsumers: desired.queueConsumers,
    workflows: desired.workflows,
    // Not a traffic surface, but dropping it would skip Wrangler's Email Routing plan.
    ...(desired.addresses === undefined ? {} : { addresses: desired.addresses }),
  };
}

function isCandidatePreviewUrl(
  value: string,
  workerName: string,
  versionId: string,
  alias: string,
): boolean {
  try {
    const url = new URL(value);
    const label = url.hostname.split('.')[0];
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      extractWorkersDevSubdomain(value) !== undefined &&
      (label === `${versionId.slice(0, 8)}-${workerName}` || label === `${alias}-${workerName}`)
    );
  } catch {
    return false;
  }
}

export type CloudflareVersionActivationOptions = {
  accountId?: string;
  /** Human-readable deployment phases; the caller owns terminal rendering. */
  onProgress?: (message: string) => void;
  /** Reuse an inspected Worker without republishing its domains or other triggers. */
  preserveTriggers?: boolean;
  expectedPreviousVersionId?: string;
  trustedInheritanceVersionIds?: ReadonlyArray<string>;
  recordVerifiedCandidate?: (
    versionId: string,
    parentVersionId: string | null,
  ) => void | Promise<void>;
  validateUploadedVersion?: (versionId: string) => Promise<void>;
  runWrangler: CloudflareCommandRunner;
  verifyUploader: () => boolean;
  workerName: string;
  configPath?: string;
  /** Override only the asset directory for this upload, leaving the persisted config intact. */
  assetsDirectoryOverride?: string;
  /** Optional Cloudflare Access headers used only by the readiness probe. */
  readinessHeaders?: Readonly<Record<string, string>>;
  /** Account workers.dev subdomain used when this Worker cannot expose version preview URLs. */
  workersDevSubdomain?: string;
  /**
   * Look up the account workers.dev subdomain when an upload reports no URL, workers.dev is
   * configured and `workersDevSubdomain` is not set. The subdomain includes the compliance-region label, for
   * example `team.fed` for FedRAMP High. A thrown error counts as `unavailable`.
   */
  resolveWorkersDevSubdomain?: () => Promise<CloudflareWorkersDevSubdomainLookup>;
  /**
   * Operator-provided workers.dev subdomain that may receive readiness credentials even when
   * Wrangler cannot report a preview URL. Cached/project-controlled values must not be used here.
   */
  readinessHeadersWorkersDevSubdomain?: string;
  /**
   * Operator-provided HTTPS origin that may receive readiness credentials when the probe uses a
   * configured custom route. A route hostname is not guaranteed to reach this Worker, so only an
   * exact origin match receives them. Project-controlled values must not be used here.
   */
  readinessHeadersOrigin?: string;
  message: string;
  /** Apply database migrations after verifying the recovery state and inherited secrets, before upload. */
  beforeUpload?: () => Promise<void>;
  /** Direct empty-domain publisher for the Wrangler reconciliation gap. */
  publishEmptyCustomDomains?: () => Promise<CloudflareCommandResult>;
  publishEmptyCrons?: () => Promise<CloudflareCommandResult>;
  /** Last successfully published traffic state, newer than immutable version annotations. */
  previousTrafficConfig?: CloudflareTrafficConfig;
  /** Explicitly Void-owned queue consumers retained for schema-1 cleanup and failed retries. */
  queueConsumerCleanup?: ReadonlyArray<string>;
  /**
   * The caller proved that the Worker did not exist before this deploy provisioned its secrets.
   * Wrangler creates an active placeholder version when attaching the first secret, so the status
   * read below can legitimately observe a version even though no application was ever deployed.
   */
  allowFirstDeploymentBootstrap?: boolean;
  /**
   * Production version that the caller proved is a disposable placeholder with no traffic to
   * keep, such as the hello-world Worker the Cloudflare dashboard creates before the first
   * Workers Builds deploy. While it still serves all traffic, activation publishes over it as a
   * first deployment. When another version owns traffic, activation stops with
   * `deployment-changed`.
   */
  adoptPlaceholderVersionId?: string;
  fetch?: typeof globalThis.fetch;
  sleep?: (milliseconds: number) => Promise<void>;
  /**
   * Waits between reads while Cloudflare's Worker version list or staged deployment status lags.
   * Defaults to {@link STALE_VERSION_HISTORY_DELAYS_MS}.
   */
  versionHistoryRetryDelaysMs?: ReadonlyArray<number>;
  readinessAttempts?: number;
  /** Require readiness to report the uploaded Worker's actual version UUID. */
  requireVersionMetadata?: boolean;
  /** A binding-preserving handoff without metadata may use only a genuine version preview. */
  requirePreviewForReadiness?: boolean;
  /** Verify that omitted remote secrets come from the active Worker Version before uploading. */
  verifyInheritedSecrets?: boolean;
  /** Pin inherited opaque secret bindings to the inspected live version before uploading. */
  pinActiveSecrets?: (
    activeVersionId: string,
    bindings: ReadonlyArray<{ name: string; type: 'secret_text' | 'secret_key' }>,
  ) => Promise<boolean> | boolean;
  /** Explicitly publish an existing Worker in one atomic operation. */
  atomic?: boolean;
  /**
   * Plaintext secrets to attach only to the uploaded candidate version. Supplying every remote
   * `secret_text` binding lets a deployment recover safely when an inactive upload is newer than
   * production; `secret_key` bindings cannot be replaced through this option.
   */
  candidateSecrets?: Readonly<Record<string, string>>;
};

type InternalCloudflareVersionActivationOptions = CloudflareVersionActivationOptions & {
  candidateSecretsFilePath?: string;
};

/**
 * Report, before remote changes such as database migrations, whether activation can keep the
 * live traffic settings. It is false only when the authored config leaves `routes`,
 * `workers_dev`, or `preview_urls` unset, nothing recorded their published values, and the
 * active version is neither a Void deployment, an empty secret draft, nor the adopted
 * placeholder. A failed read returns true, so activation still decides.
 */
export async function canPreserveCloudflareTraffic(options: {
  runWrangler: CloudflareCommandRunner;
  workerName: string;
  configPath: string;
  sourceConfigPath: string;
  previousTrafficConfig?: CloudflareTrafficConfig;
  adoptPlaceholderVersionId?: string;
}): Promise<boolean> {
  const desired = readCloudflareTriggerConfig(options.configPath, options.sourceConfigPath);
  if (
    (!desired.preserveRoutes && !desired.preserveWorkersDev && !desired.preservePreviewUrls) ||
    options.previousTrafficConfig
  ) {
    return true;
  }
  const current = await readCurrentProductionVersion(options);
  if (
    current.kind !== 'ok' ||
    current.versionId === null ||
    current.versionId === options.adoptPlaceholderVersionId
  ) {
    return true;
  }
  const inspection = await readCloudflareVersionInspection(options, current.versionId);
  return (
    !inspection ||
    inspection.metadata?.schema === 2 ||
    inspection.isSecretOnlyDraft ||
    inspection.draftUnknown
  );
}

/** Upload, probe, and atomically activate a verified Worker Version. */
export async function activateCloudflareVersion(
  options: CloudflareVersionActivationOptions,
): Promise<CloudflareVersionActivation> {
  const candidateSecrets = Object.entries(options.candidateSecrets ?? {});
  if (candidateSecrets.length === 0) {
    return activateCloudflareVersionWithSecretsFile(options);
  }

  const directory = mkdtempSync(join(tmpdir(), 'void-version-secrets-'));
  const path = join(directory, 'secrets.json');
  try {
    writeFileSync(path, `${JSON.stringify(Object.fromEntries(candidateSecrets))}\n`, {
      mode: 0o600,
    });
    return await activateCloudflareVersionWithSecretsFile({
      ...options,
      candidateSecretsFilePath: path,
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function activateCloudflareVersionWithSecretsFile(
  options: InternalCloudflareVersionActivationOptions,
): Promise<CloudflareVersionActivation> {
  if (!options.verifyUploader()) {
    return { ok: false, reason: 'uploader-changed' };
  }
  options.onProgress?.('Checking the current Worker deployment...');
  const previous = await readCurrentProductionVersion(options);
  if (previous.kind === 'failed') {
    return { ok: false, reason: 'status-failed', status: previous.status };
  }
  if (previous.kind === 'split') {
    return { ok: false, reason: 'traffic-split-unsupported' };
  }
  if (
    options.expectedPreviousVersionId !== undefined &&
    previous.versionId !== options.expectedPreviousVersionId
  ) {
    return {
      ok: false,
      reason: 'deployment-changed',
      activeVersionId: previous.versionId,
      rollback: 'not-needed',
    };
  }
  if (!options.verifyUploader()) {
    return { ok: false, reason: 'uploader-changed' };
  }
  const previousVersionId = previous.versionId;
  const adoptsPlaceholder =
    options.adoptPlaceholderVersionId !== undefined &&
    !options.preserveTriggers &&
    !options.requirePreviewForReadiness;
  if (adoptsPlaceholder && previousVersionId !== options.adoptPlaceholderVersionId) {
    return {
      ok: false,
      reason: 'deployment-changed',
      beforeActivation: true,
      previousVersionId: options.adoptPlaceholderVersionId,
      activeVersionId: previousVersionId,
      rollback: 'not-needed',
    };
  }
  if (options.atomic && options.requirePreviewForReadiness) {
    return {
      ok: false,
      reason: 'preview-unavailable',
      previousVersionId,
      rollback: 'not-needed',
      diagnostic:
        'This binding-preserving handoff requires a candidate preview before activation. Configure version metadata on the existing Worker or retry without atomic publication; production traffic is unchanged.',
    };
  }
  // Activation can succeed before trigger synchronization or the local receipt
  // cleanup fails. Once its last recorded candidate owns all live traffic, the
  // receipt no longer authorizes any *inactive* successor. The history checks
  // below still reject a newer upload from another operation.
  const trustedInheritanceVersionIds =
    previousVersionId && options.trustedInheritanceVersionIds?.at(-1) === previousVersionId
      ? []
      : options.trustedInheritanceVersionIds;
  let inheritanceBaseline: Array<RecentCloudflareVersion> | undefined;
  let trustedCandidateChain = false;
  let pinnedActiveSecrets: Array<{ name: string; type: 'secret_key' | 'secret_text' }> | undefined;
  if (options.expectedPreviousVersionId !== undefined || options.verifyInheritedSecrets === true) {
    let read = await readRecentCloudflareVersionHistory(options);
    // The deployment status above names the active Worker Version. A version list that does not
    // contain it is behind that write, so wait for it instead of failing the lineage check below.
    // Pages that disagree mean a write landed between the two page reads, so that read is retried
    // on the same schedule. A list that never settles still fails below, as before.
    const delays = options.versionHistoryRetryDelaysMs ?? STALE_VERSION_HISTORY_DELAYS_MS;
    // A rollback can make a version older than the listed ones active. The list will never show
    // that version, so only an active version that is not older than the list is waited for.
    let activeNumber: number | null = null;
    const listIsBehind = async (versions: ReadonlyArray<RecentCloudflareVersion>) => {
      if (
        previous.versionId === null ||
        versions.some((version) => version.id === previous.versionId)
      ) {
        return false;
      }
      if (versions.length === 0) {
        return true;
      }
      // Retry an unavailable number along with the list. A brief detail read failure
      // should not keep a rollback to an older version waiting for the full schedule.
      activeNumber ??= await readCloudflareVersionNumber(options, previous.versionId);
      return (
        activeNumber === null ||
        activeNumber >= Math.min(...versions.map((version) => version.number))
      );
    };
    let listBehind = read.versions !== null && (await listIsBehind(read.versions));
    let waited = false;
    for (let attempt = 0; (read.changing || listBehind) && attempt < delays.length; attempt++) {
      if (attempt === 0) {
        options.onProgress?.("Waiting for Cloudflare's Worker version list to catch up...");
      }
      await (options.sleep ?? delay)(delays[attempt]);
      waited = true;
      if (!options.verifyUploader()) {
        return { ok: false, reason: 'uploader-changed' };
      }
      read = await readRecentCloudflareVersionHistory(options);
      listBehind = read.versions !== null && (await listIsBehind(read.versions));
    }
    if (waited) {
      // A rollback or another deploy during the wait must not be built on, or recorded as the
      // parent of a candidate that would then break the next deploy.
      const owner = await readCurrentProductionVersion(options);
      if (owner.kind === 'failed') {
        return { ok: false, reason: 'status-failed', status: owner.status };
      }
      if (
        owner.kind !== 'ok' ||
        owner.versionId !== previous.versionId ||
        !productionVersionPercentagesEqual(owner.versions, previous.versions)
      ) {
        return {
          ok: false,
          reason: 'deployment-changed',
          activeVersionId: owner.kind === 'ok' ? owner.versionId : null,
          rollback: 'not-needed',
          ...cloudflareStagingPairGuidance(owner.deployment, options),
        };
      }
    }
    const recent = read.versions;
    if (recent === null || listBehind) {
      return { ok: false, reason: 'inheritance-source-unavailable' };
    }
    const latestVersionId = recent.at(-1)?.id ?? null;
    if (
      options.expectedPreviousVersionId !== undefined ||
      trustedInheritanceVersionIds !== undefined
    ) {
      const activeIndex = recent.findIndex((version) => version.id === previous.versionId);
      const inheritedChain = activeIndex < 0 ? [] : recent.slice(activeIndex);
      const inheritedCandidates = inheritedChain.slice(1).map((version) => version.id);
      trustedCandidateChain =
        trustedInheritanceVersionIds !== undefined &&
        trustedInheritanceVersionIds.length > 0 &&
        arraysEqual(inheritedCandidates, trustedInheritanceVersionIds);
      const safeInheritanceChain =
        inheritedChain.length > 0 &&
        inheritedChain.every(
          (version, index) =>
            index === 0 || version.number === inheritedChain[index - 1].number + 1,
        ) &&
        (arraysEqual(inheritedCandidates, trustedInheritanceVersionIds ?? []) ||
          options.pinActiveSecrets !== undefined);
      if (!safeInheritanceChain) {
        return {
          ok: false,
          reason: 'inheritance-source-changed',
          activeVersionId: recent.at(-1)?.id ?? null,
          rollback: 'not-needed',
        };
      }
    }
    if (
      options.verifyInheritedSecrets === true &&
      previous.versionId !== latestVersionId &&
      !trustedCandidateChain
    ) {
      const replacesAllRemoteSecrets = await candidateReplacesAllRemoteSecrets(
        options,
        previous.versionId,
        latestVersionId,
      );
      if (replacesAllRemoteSecrets === null) {
        return { ok: false, reason: 'inheritance-source-unavailable' };
      }
      if (!replacesAllRemoteSecrets) {
        const activeSecrets = previousVersionId
          ? await readCloudflareVersionSecretBindings(options, previousVersionId)
          : null;
        if (
          !previousVersionId ||
          !activeSecrets ||
          !options.pinActiveSecrets ||
          !(await options.pinActiveSecrets(previousVersionId, activeSecrets))
        ) {
          return {
            ok: false,
            reason: 'inheritance-source-changed',
            activeVersionId: latestVersionId,
            rollback: 'not-needed',
          };
        }
        pinnedActiveSecrets = activeSecrets;
      }
    }
    inheritanceBaseline = recent;
  }
  const desiredMetadata = parseCloudflareVersionMessage(options.message);
  let desiredTriggerConfig = desiredTriggerConfigFor(desiredMetadata, options.configPath);
  let previousVersion =
    previousVersionId && desiredMetadata?.schema === 2
      ? await readCloudflareVersionInspection(
          options,
          previousVersionId,
          inheritanceBaseline?.map((version) => version.inspection),
        )
      : null;
  async function previousIsSecretOnlyDraft(): Promise<boolean> {
    if (!previousVersionId) {
      return false;
    }
    previousVersion ??= await readCloudflareVersionInspection(
      options,
      previousVersionId,
      inheritanceBaseline?.map((version) => version.inspection),
    );
    return previousVersion?.isSecretOnlyDraft === true;
  }
  // Recovery only: true when the previous version is an empty Worker that must never get traffic
  // back. Unlike `isVoidSecretOnlyDraft`, this also accepts Void's zero-binding placeholder, which
  // the bootstrap path must not treat as first-deployment proof.
  async function previousIsRestorePlaceholder(): Promise<boolean | null> {
    if (!previousVersionId) {
      return false;
    }
    if (await previousIsSecretOnlyDraft()) {
      return true;
    }
    if (!previousVersion || previousVersion.draftUnknown) {
      return null;
    }
    if (previousVersion.message !== VOID_SECRET_DRAFT_MESSAGE) {
      return false;
    }
    return await isVoidSecretDraftPlaceholderVersion(options, previousVersionId);
  }
  const previousMetadata = desiredMetadata?.schema === 2 ? previousVersion?.metadata : null;
  const continuesOpaqueTriggerPreservation =
    !options.preserveTriggers &&
    !options.previousTrafficConfig &&
    previousMetadata?.schema === 2 &&
    previousMetadata.triggerConfig.preserve === true &&
    desiredTriggerConfig.settingsHash === previousMetadata.triggerConfig.settingsHash &&
    (desiredTriggerConfig.preserveRoutes === true ||
      desiredTriggerConfig.preserveWorkersDev === true ||
      desiredTriggerConfig.preservePreviewUrls === true) &&
    (desiredTriggerConfig.preserveRoutes === true ||
      isDeepStrictEqual(desiredTriggerConfig.routes, previousMetadata.triggerConfig.routes)) &&
    (desiredTriggerConfig.preserveWorkersDev === true ||
      desiredTriggerConfig.workers_dev === previousMetadata.triggerConfig.workers_dev) &&
    (desiredTriggerConfig.preservePreviewUrls === true ||
      desiredTriggerConfig.preview_urls === previousMetadata.triggerConfig.preview_urls) &&
    desiredTriggerConfig.crons.length === 0 &&
    desiredTriggerConfig.queueConsumers.length === 0 &&
    desiredTriggerConfig.workflows.length === 0;
  const previousTrafficConfig =
    options.previousTrafficConfig ??
    (previousMetadata?.schema === 2 && previousMetadata.triggerConfig.preserve !== true
      ? {
          workers_dev: previousMetadata.triggerConfig.workers_dev,
          preview_urls: previousMetadata.triggerConfig.preview_urls,
          routes: previousMetadata.triggerConfig.routes,
        }
      : undefined);
  const preserveRoutesRequested = desiredTriggerConfig.preserveRoutes === true;
  if (continuesOpaqueTriggerPreservation) {
    desiredTriggerConfig = { ...desiredTriggerConfig, preserve: true };
  } else if (!options.preserveTriggers && desiredMetadata?.schema === 2) {
    const resolved = resolvePreservedTraffic(
      desiredTriggerConfig,
      previousTrafficConfig,
      previous.versionId !== null && !adoptsPlaceholder && !(await previousIsSecretOnlyDraft()),
    );
    if (!resolved) {
      return {
        ok: false,
        reason: 'traffic-preservation-unavailable',
        previousVersionId: previous.versionId,
        rollback: 'not-needed',
      };
    }
    desiredTriggerConfig = resolved;
  }
  const versionedPreviousTriggerConfig =
    previousMetadata?.schema === 2 ? previousMetadata.triggerConfig : undefined;
  if (
    versionedPreviousTriggerConfig &&
    !desiredTriggerConfig.preserve &&
    !options.preserveTriggers
  ) {
    desiredTriggerConfig = await recordWorkflowScheduleCleanup(
      options,
      desiredTriggerConfig,
      versionedPreviousTriggerConfig,
    );
  }
  const message =
    desiredMetadata?.schema === 2
      ? encodeCloudflareVersionMessage(
          desiredMetadata.migrations ?? desiredMetadata.migrationSummary ?? null,
          desiredTriggerConfig,
          { contentHash: desiredMetadata.contentHash, source: desiredMetadata.source },
        )
      : options.message;
  const versionedPreviousTriggerConfigWithTraffic =
    versionedPreviousTriggerConfig && previousTrafficConfig
      ? { ...versionedPreviousTriggerConfig, ...previousTrafficConfig }
      : versionedPreviousTriggerConfig;
  const previousTriggerConfig = triggerConfigWithQueueConsumerCleanup(
    versionedPreviousTriggerConfigWithTraffic,
    options.queueConsumerCleanup,
  );

  const alias = `void-ready-${Date.now().toString(36)}`;
  if (adoptsPlaceholder) {
    if (options.beforeUpload) {
      if (!options.verifyUploader()) {
        return { ok: false, reason: 'uploader-changed' };
      }
      await options.beforeUpload();
    }
    // The placeholder serves nothing to keep, so publish over it as a new Worker would be.
    return bootstrapFirstDeployment(
      { ...options, message },
      previous.versionId,
      options.atomic === true,
      previousTriggerConfig,
      previousIsRestorePlaceholder,
    );
  }
  const bootstrapVoidDraft =
    !options.preserveTriggers &&
    !options.requirePreviewForReadiness &&
    previousVersion?.isVoidSecretOnlyDraft === true;
  const atomicUpload = previousVersionId !== null && (options.atomic || bootstrapVoidDraft);
  if (atomicUpload) {
    // The exact private cf placeholder has no serving preview. Publish its first
    // application once through the bootstrap path, pinning its active secrets
    // just as for an explicitly atomic release.
    if (bootstrapVoidDraft && !pinnedActiveSecrets && !options.pinActiveSecrets) {
      return { ok: false, reason: 'inheritance-source-unavailable' };
    }
    if (bootstrapVoidDraft || (!pinnedActiveSecrets && options.pinActiveSecrets)) {
      let activeSecrets: Awaited<ReturnType<typeof readCloudflareVersionSecretBindings>>;
      try {
        activeSecrets = await readCloudflareVersionSecretBindings(options, previousVersionId);
      } catch {
        return { ok: false, reason: 'inheritance-source-unavailable' };
      }
      if (activeSecrets === null) {
        return { ok: false, reason: 'inheritance-source-unavailable' };
      }
      const draftSecretNames = previousVersion?.voidDraftSecretNames;
      if (
        bootstrapVoidDraft &&
        (!draftSecretNames ||
          activeSecrets.length === 0 ||
          activeSecrets.some((secret) => secret.type !== 'secret_text') ||
          !arraysEqual(
            activeSecrets.map((secret) => secret.name).sort(),
            [...draftSecretNames].sort(),
          ) ||
          (pinnedActiveSecrets &&
            !isDeepStrictEqual(
              [...activeSecrets].sort((a, b) => a.name.localeCompare(b.name)),
              [...pinnedActiveSecrets].sort((a, b) => a.name.localeCompare(b.name)),
            )))
      ) {
        return { ok: false, reason: 'inheritance-source-changed' };
      }
      if (!pinnedActiveSecrets && activeSecrets.length) {
        if (!options.pinActiveSecrets) {
          return { ok: false, reason: 'inheritance-source-unavailable' };
        }
        let pinned: boolean;
        try {
          pinned = await options.pinActiveSecrets(previousVersionId, activeSecrets);
        } catch {
          return { ok: false, reason: 'inheritance-source-unavailable' };
        }
        if (!pinned) {
          return { ok: false, reason: 'inheritance-source-changed' };
        }
      }
    }
  } else if (
    previous.versionId !== null &&
    !pinnedActiveSecrets &&
    options.pinActiveSecrets &&
    options.candidateSecretsFilePath === undefined
  ) {
    // The ordinary cf uploader refuses a non-interactive revision of an API-origin
    // Worker. Keep inherited secrets on the same UUID-pinned upload path used by
    // bootstrap, rather than bypassing cf's general overwrite confirmation. An
    // explicitly supplied replacement retains its existing upload semantics.
    let activeSecrets: Awaited<ReturnType<typeof readCloudflareVersionSecretBindings>>;
    try {
      activeSecrets = await readCloudflareVersionSecretBindings(options, previous.versionId);
    } catch {
      return { ok: false, reason: 'inheritance-source-unavailable' };
    }
    if (activeSecrets === null) {
      return { ok: false, reason: 'inheritance-source-unavailable' };
    }
    if (
      activeSecrets.some((secret) => !secret.name.trim() || secret.name.trim() !== secret.name) ||
      new Set(activeSecrets.map((secret) => secret.name)).size !== activeSecrets.length
    ) {
      return { ok: false, reason: 'inheritance-source-changed' };
    }
    if (activeSecrets.length) {
      let pinned: boolean;
      try {
        pinned = await options.pinActiveSecrets(previous.versionId, activeSecrets);
      } catch {
        return { ok: false, reason: 'inheritance-source-unavailable' };
      }
      if (!pinned) {
        return { ok: false, reason: 'inheritance-source-changed' };
      }
      pinnedActiveSecrets = activeSecrets;
    }
  }
  if (options.beforeUpload) {
    if (!options.verifyUploader()) {
      return { ok: false, reason: 'uploader-changed' };
    }
    await options.beforeUpload();
  }
  if (atomicUpload) {
    return bootstrapFirstDeployment(
      { ...options, message },
      previousVersionId,
      options.atomic === true,
      previousTriggerConfig,
      previousIsRestorePlaceholder,
    );
  }
  if (pinnedActiveSecrets || options.beforeUpload) {
    const blocked = await checkUploadOwnership(
      options,
      previousVersionId,
      pinnedActiveSecrets ? undefined : previous.versions,
    );
    if (blocked) {
      return blocked;
    }
  }
  options.onProgress?.('Uploading the Worker and assets...');
  const upload = await options.runWrangler(
    {
      type: 'versions.upload',
      configPath: options.configPath,
      workerName: options.workerName,
      message,
      secretsFilePath: options.candidateSecretsFilePath,
      assetsDirectory: options.assetsDirectoryOverride,
      previewAlias: alias,
    },
    { capture: true },
  );
  if (!isCleanCommandExit(upload)) {
    const cloudflareErrorCode = upload.errorCode;
    const isBootstrapError =
      isCompletedCommand(upload) &&
      (upload.failure === 'durable-migration' ||
        upload.failure === 'not-found' ||
        cloudflareErrorCode === DURABLE_MIGRATION_VERSION_ERROR ||
        cloudflareErrorCode === 10_007);
    if (
      !options.preserveTriggers &&
      isBootstrapError &&
      (previous.versionId === null ||
        options.allowFirstDeploymentBootstrap === true ||
        (await previousIsSecretOnlyDraft()))
    ) {
      return bootstrapFirstDeployment(
        { ...options, message },
        previous.versionId,
        false,
        previousTriggerConfig,
        previousIsRestorePlaceholder,
      );
    }
    return {
      ok: false,
      reason: 'upload-failed',
      status: upload.status,
      ...commandDiagnosticFields(upload),
      ...(cloudflareErrorCode === undefined ? {} : { cloudflareErrorCode }),
      ...(isContainersUnavailable(upload) ? { containersUnavailable: true } : {}),
    };
  }

  const uploaded = readUploadResult(upload);
  const versionId = uploaded?.versionId;
  if (!versionId) {
    return { ok: false, reason: 'upload-output-invalid' };
  }
  options.onProgress?.('Verifying the uploaded Worker...');
  const baseline = inheritanceBaseline;
  let waitedAfterUpload = false;
  if (baseline) {
    // The list can still show the exact pre-upload history after a successful upload, or an
    // older snapshot of it, since reads can alternate between snapshots. Wait for a fresh read,
    // but pass any other history straight to the lineage check.
    let stale = false;
    const baselineIdsByNumber = new Map(baseline.map((version) => [version.number, version.id]));
    const baselineLatestNumber = baseline.at(-1)?.number ?? 0;
    const readUpdatedHistory = async () => {
      const { versions: read, changing } = await readRecentCloudflareVersionHistory(options);
      const unchanged =
        read?.length === baseline.length &&
        read.every(
          (version, index) =>
            version.id === baseline[index].id && version.number === baseline[index].number,
        );
      // Versions are never removed and new ones get higher numbers, so a list that ends below
      // the baseline and agrees with it on every shared number is behind, not a concurrent write.
      // It must share a number, which an empty list from a deleted Worker does not, and cannot
      // hold the upload, which a recreated Worker's list can.
      const older =
        read !== null &&
        (read.at(-1)?.number ?? 0) < baselineLatestNumber &&
        read.some((version) => baselineIdsByNumber.has(version.number)) &&
        read.every(
          (version) =>
            version.id !== versionId &&
            (baselineIdsByNumber.get(version.number) ?? version.id) === version.id,
        );
      // Pages that disagree are a read that raced a write, so they wait like a stale list does.
      stale = unchanged || older || changing;
      return unchanged || older ? null : read;
    };
    const historyDelays = options.versionHistoryRetryDelaysMs ?? STALE_VERSION_HISTORY_DELAYS_MS;
    let recent = await readUpdatedHistory();
    let reportedWait = false;
    for (
      let attempt = 0;
      recent === null &&
      attempt < historyDelays.length &&
      (stale || attempt < UNAVAILABLE_VERSION_HISTORY_RETRIES);
      attempt++
    ) {
      if (stale && !reportedWait) {
        reportedWait = true;
        options.onProgress?.("Waiting for Cloudflare's Worker version list to catch up...");
      }
      // Only a wait for a lagging list reads production again below. The quick retries of a
      // failed read keep their earlier behavior.
      if (stale) {
        waitedAfterUpload = true;
      }
      await (options.sleep ?? delay)(historyDelays[attempt]);
      if (!options.verifyUploader()) {
        return {
          ok: false,
          reason: 'uploader-changed',
          versionId,
          previousVersionId: previous.versionId,
          rollback: 'not-needed',
        };
      }
      recent = await readUpdatedHistory();
    }
    const previousLatest = baseline.at(-1);
    const expected = [...baseline.map((version) => version.id), versionId].slice(-10);
    if (recent === null) {
      return {
        ok: false,
        reason: 'inheritance-source-unavailable',
        versionId,
        previousVersionId: previous.versionId,
        rollback: 'not-needed',
      };
    }
    const uploadedVersion = recent.at(-1);
    if (
      !uploadedVersion ||
      uploadedVersion.id !== versionId ||
      uploadedVersion.number !== (previousLatest?.number ?? 0) + 1 ||
      !arraysEqual(
        recent.map((version) => version.id),
        expected,
      )
    ) {
      return {
        ok: false,
        reason: 'inheritance-source-changed',
        versionId,
        previousVersionId: previous.versionId,
        activeVersionId: uploadedVersion?.id ?? null,
        rollback: 'not-needed',
      };
    }
  }
  await options.validateUploadedVersion?.(versionId);
  const ownerAfterWait = waitedAfterUpload
    ? await readCurrentProductionVersion(options)
    : undefined;
  if (ownerAfterWait && ownerAfterWait.kind !== 'failed') {
    // The receipt names the live version as the candidate's parent. A rollback during the wait
    // above would make that parent wrong and break the next deploy, so stop before saving it.
    if (
      ownerAfterWait.kind !== 'ok' ||
      ownerAfterWait.versionId !== previous.versionId ||
      !productionVersionPercentagesEqual(ownerAfterWait.versions, previous.versions)
    ) {
      return {
        ok: false,
        reason: 'deployment-changed',
        versionId,
        previousVersionId: previous.versionId,
        activeVersionId: ownerAfterWait.kind === 'ok' ? ownerAfterWait.versionId : null,
        rollback: 'not-needed',
        triggerRepair: 'succeeded',
        ...cloudflareStagingPairGuidance(ownerAfterWait.deployment, options),
      };
    }
  }
  // A handoff can reuse verified uploads after a status failure because it inspects
  // production again and accepts the receipt only if the original parent still owns traffic.
  if (
    options.recordVerifiedCandidate &&
    (ownerAfterWait?.kind !== 'failed' || options.expectedPreviousVersionId !== undefined)
  ) {
    if (!options.validateUploadedVersion && !inheritanceBaseline) {
      throw new Error(
        'A Worker candidate cannot be recorded without validating its upload and version sequence.',
      );
    }
    await options.recordVerifiedCandidate(versionId, previous.versionId);
  }
  if (ownerAfterWait?.kind === 'failed') {
    return {
      ok: false,
      reason: 'status-failed',
      status: ownerAfterWait.status,
      versionId,
      previousVersionId: previous.versionId,
      rollback: 'not-needed',
    };
  }
  const reportedPreviewUrl =
    desiredTriggerConfig.preview_urls ||
    desiredTriggerConfig.preservePreviewUrls ||
    desiredTriggerConfig.preserve
      ? uploaded?.previewUrl
      : undefined;
  if (
    options.requirePreviewForReadiness &&
    (!reportedPreviewUrl ||
      !isCandidatePreviewUrl(reportedPreviewUrl, options.workerName, versionId, alias))
  ) {
    return {
      ok: false,
      reason: 'preview-unavailable',
      versionId,
      previousVersionId,
      rollback: 'not-needed',
      diagnostic:
        'This existing Worker has no version metadata binding and no genuine candidate preview URL. Keep its bindings unchanged; configure version metadata on the existing Worker or use an admitted version preview, then retry the handoff. Production traffic is unchanged.',
    };
  }
  let authenticatedWorkersDevSubdomain = reportedPreviewUrl
    ? extractWorkersDevSubdomain(reportedPreviewUrl)
    : undefined;
  let readinessUrl = reportedPreviewUrl;
  let readinessUsesCustomRoute = false;
  let stagedVersionOverride: Extract<ReadinessStagingResult, { ok: true }> | undefined;
  const stagedOwnership = (staging: { deploymentId: string }): OwnedDeployment => ({
    traffic: stagedVersionPercentages(previous.versionId, versionId),
    deploymentId: staging.deploymentId,
  });
  if (!readinessUrl) {
    if (
      !options.preserveTriggers &&
      (previous.versionId === null ||
        options.allowFirstDeploymentBootstrap === true ||
        (await previousIsSecretOnlyDraft()))
    ) {
      return bootstrapFirstDeployment(
        { ...options, message },
        previous.versionId,
        false,
        previousTriggerConfig,
        previousIsRestorePlaceholder,
      );
    }
    let workersDevSubdomain = options.workersDevSubdomain;
    if (
      desiredTriggerConfig.workers_dev &&
      !workersDevSubdomain &&
      options.resolveWorkersDevSubdomain
    ) {
      // A fresh checkout, such as a Workers Builds clone, has no cached account subdomain.
      if (!options.verifyUploader()) {
        return {
          ok: false,
          reason: 'uploader-changed',
          versionId,
          previousVersionId,
          rollback: 'not-needed',
        };
      }
      let lookup: CloudflareWorkersDevSubdomainLookup;
      try {
        lookup = await options.resolveWorkersDevSubdomain();
      } catch {
        lookup = { ok: false, reason: 'unavailable' };
      }
      if (!lookup.ok && lookup.reason === 'uploader-changed') {
        return {
          ok: false,
          reason: 'uploader-changed',
          versionId,
          previousVersionId,
          rollback: 'not-needed',
        };
      }
      workersDevSubdomain = lookup.ok ? lookup.subdomain : undefined;
    }
    readinessUrl = desiredTriggerConfig.workers_dev
      ? workersDevReadinessUrl(options.workerName, workersDevSubdomain)
      : customRouteReadinessUrl(desiredTriggerConfig.routes);
    readinessUsesCustomRoute = !desiredTriggerConfig.workers_dev && readinessUrl !== undefined;
    if (readinessUrl) {
      const fallbackSubdomain = extractWorkersDevSubdomain(readinessUrl);
      if (fallbackSubdomain && fallbackSubdomain === options.readinessHeadersWorkersDevSubdomain) {
        authenticatedWorkersDevSubdomain = fallbackSubdomain;
      }
      const staging = await stageCandidateForReadiness(
        options,
        previous.versionId,
        versionId,
        message,
      );
      if (!staging.ok) {
        return staging;
      }
      stagedVersionOverride = staging;
    } else if (
      desiredTriggerConfig.workers_dev ||
      desiredTriggerConfig.routes.length > 0 ||
      preserveRoutesRequested ||
      options.preserveTriggers ||
      desiredTriggerConfig.preserve
    ) {
      // Preserved triggers may still expose HTTP routes absent from the local configuration.
      return {
        ok: false,
        reason: 'preview-unavailable',
        versionId,
        previousVersionId: previous.versionId,
        workersDev: desiredTriggerConfig.workers_dev,
      };
    }
  }

  if (readinessUrl) {
    const trustedReadinessOrigin = normalizeReadinessAccessOrigin(options.readinessHeadersOrigin);
    // A route hostname is not guaranteed to reach this Worker. Send Access credentials to a custom
    // route only when the operator named its exact origin.
    const withholdsCustomRouteHeaders = (url: string) =>
      readinessUsesCustomRoute && !isTrustedReadinessOrigin(url, trustedReadinessOrigin);
    const probe = (url: string) =>
      probeReadiness(
        `${url.replace(/\/$/, '')}/__void/ready`,
        options.workerName,
        withholdsCustomRouteHeaders(url) ? undefined : options.readinessHeaders,
        authenticatedWorkersDevSubdomain,
        readinessUsesCustomRoute ? trustedReadinessOrigin : undefined,
        stagedVersionOverride ? versionId : undefined,
        options.fetch ?? globalThis.fetch,
        options.sleep ?? delay,
        // Version overrides can reach the previous version while the 0% deployment propagates.
        // Bound the default wait. An explicit attempt count sets its own retry budget.
        options.readinessAttempts ?? (stagedVersionOverride ? 30 : 6),
        stagedVersionOverride && options.readinessAttempts === undefined
          ? 60_000
          : Number.POSITIVE_INFINITY,
        options.requireVersionMetadata ? versionId : undefined,
      );
    options.onProgress?.('Waiting for the Worker to become ready...');
    let ready = await probe(readinessUrl);

    // Account-wide Access default-deny commonly blocks Wrangler's generated preview alias even
    // when the stable `<worker>.<account>.workers.dev` destination has an application admitting the
    // operator or a service token. The preview response gives us the account subdomain, so preserve
    // the same no-traffic readiness invariant by staging the uploaded version at 0% and selecting it
    // explicitly through the stable, policy-covered hostname. This requires a prior active version
    // whose traffic can remain untouched while the new version is staged; a truly empty first
    // deployment has no safe zero-percent fallback.
    if (
      ready.status === 'access-denied' &&
      !stagedVersionOverride &&
      previous.versionId !== null &&
      !options.requirePreviewForReadiness
    ) {
      const stableReadinessUrl = desiredTriggerConfig.workers_dev
        ? workersDevReadinessUrl(
            options.workerName,
            extractWorkersDevSubdomain(readinessUrl) ?? options.workersDevSubdomain,
          )
        : customRouteReadinessUrl(desiredTriggerConfig.routes);
      if (stableReadinessUrl && stableReadinessUrl !== readinessUrl) {
        const staging = await stageCandidateForReadiness(
          options,
          previous.versionId,
          versionId,
          message,
        );
        if (!staging.ok) {
          return staging;
        }
        readinessUrl = stableReadinessUrl;
        authenticatedWorkersDevSubdomain = extractWorkersDevSubdomain(stableReadinessUrl);
        readinessUsesCustomRoute = !desiredTriggerConfig.workers_dev;
        stagedVersionOverride = staging;
        ready = await probe(readinessUrl);
      }
    }
    if (ready.status !== 'ready') {
      return {
        ok: false,
        reason: ready.status === 'access-denied' ? 'readiness-access-denied' : 'readiness-failed',
        versionId,
        previousVersionId: previous.versionId,
        ...(ready.status === 'failed' && ready.diagnostic ? { diagnostic: ready.diagnostic } : {}),
        ...(ready.status === 'access-denied' && withholdsCustomRouteHeaders(readinessUrl)
          ? customRouteReadinessOriginField(readinessUrl)
          : {}),
        ...(stagedVersionOverride
          ? await restorePreviousVersion(options, previous.versionId, 'readiness failed', [
              stagedOwnership(stagedVersionOverride),
            ])
          : { rollback: 'not-needed' as const }),
      };
    }
  }
  if (!options.verifyUploader()) {
    return {
      ok: false,
      reason: 'uploader-changed',
      beforeActivation: true,
      versionId,
      previousVersionId: previous.versionId,
      ...(stagedVersionOverride
        ? await restorePreviousVersion(
            options,
            previous.versionId,
            'uploader verification failed',
            [stagedOwnership(stagedVersionOverride)],
          )
        : { rollback: 'not-needed' as const }),
    };
  }

  // Readiness can take long enough for another deploy or rollback to finish. Never flatten that
  // newer operation using the stale `previous` snapshot captured before this upload began.
  // Cloudflare's create-deployment API has no conditional write, so a deployment made after this
  // read, or not listed yet, can still be overwritten. Requiring the exact staging deployment ID
  // narrows that window; nothing on Void's side can close it.
  const previousTraffic = previous.versionId
    ? [{ versionId: previous.versionId, percentage: 100 }]
    : [];
  const stagedTraffic = stagedVersionOverride
    ? stagedVersionPercentages(previous.versionId, versionId)
    : undefined;
  let ownerBeforeActivation = await readCurrentProductionVersion(options);
  let laggingStagingStatus = false;
  let previousTrafficUnderNewerId = false;
  if (stagedVersionOverride && stagedTraffic?.length) {
    const { previousDeploymentId } = stagedVersionOverride;
    // Cloudflare's status can lag behind the staging write and still show the pre-staging
    // deployment, or a read can fail. Wait for either to clear. The previous version under any
    // other deployment ID is not lag: it can be someone's rollback, which Void must not wait out
    // or overwrite.
    const isLaggingStagingStatus = (owner: CurrentProductionVersion) =>
      owner.kind === 'failed' ||
      (owner.kind === 'ok' &&
        previousDeploymentId !== undefined &&
        owner.deploymentId === previousDeploymentId &&
        productionVersionPercentagesEqual(owner.versions, previousTraffic));
    const statusDelays = options.versionHistoryRetryDelaysMs ?? STALE_VERSION_HISTORY_DELAYS_MS;
    for (
      let attempt = 0;
      attempt < statusDelays.length && isLaggingStagingStatus(ownerBeforeActivation);
      attempt++
    ) {
      if (attempt === 0) {
        options.onProgress?.(
          "Waiting for Cloudflare's deployment status to show the staged version...",
        );
      }
      await (options.sleep ?? delay)(statusDelays[attempt]);
      if (!options.verifyUploader()) {
        return {
          ok: false,
          reason: 'uploader-changed',
          beforeActivation: true,
          versionId,
          previousVersionId: previous.versionId,
          rollback: 'unsafe',
        };
      }
      ownerBeforeActivation = await readCurrentProductionVersion(options);
    }
    laggingStagingStatus = isLaggingStagingStatus(ownerBeforeActivation);
    // An earlier stale read can also hide the real previous deployment, so this may still be lag.
    // Void can't tell which, so it doesn't claim that nothing was left behind.
    previousTrafficUnderNewerId =
      ownerBeforeActivation.kind === 'ok' &&
      ownerBeforeActivation.deploymentId !== previousDeploymentId &&
      productionVersionPercentagesEqual(ownerBeforeActivation.versions, previousTraffic);
  }
  if (ownerBeforeActivation.kind === 'split') {
    return {
      ok: false,
      reason: 'traffic-split-unsupported',
      versionId,
      previousVersionId: previous.versionId,
    };
  }
  if (
    ownerBeforeActivation.kind === 'failed' ||
    ownerBeforeActivation.versionId !== previous.versionId ||
    (stagedVersionOverride !== undefined &&
      ownerBeforeActivation.deploymentId !== stagedVersionOverride.deploymentId) ||
    !productionVersionPercentagesEqual(
      ownerBeforeActivation.versions,
      stagedTraffic ?? previousTraffic,
    )
  ) {
    const failure =
      ownerBeforeActivation.kind === 'failed'
        ? { reason: 'status-failed' as const, status: ownerBeforeActivation.status }
        : { reason: 'deployment-changed' as const };
    // Status that never caught up may hide Void's staging deployment, so remove it if a fresh
    // read shows it. Any other deployment is newer than Void's and is left alone.
    const restore: Omit<PreviousVersionRestore, 'rollback'> & {
      rollback?: PreviousVersionRestore['rollback'] | 'not-needed';
    } =
      stagedVersionOverride && laggingStagingStatus
        ? await restorePreviousVersion(
            options,
            previous.versionId,
            'pre-activation status check failed',
            [stagedOwnership(stagedVersionOverride)],
          )
        : ownerBeforeActivation.kind === 'ok'
          ? {
              activeVersionId: ownerBeforeActivation.versionId,
              rollback: previousTrafficUnderNewerId ? 'unsafe' : 'not-needed',
            }
          : {};
    // Describe Void's pair only when the last read can still hide it: the read failed, showed
    // the previous version alone, or the cleanup write failed after ownership was confirmed.
    const stagingLeft =
      (restore.rollback === 'unsafe' &&
        !previousTrafficUnderNewerId &&
        (restore.activeVersionId === undefined ||
          restore.activeVersionId === null ||
          restore.activeVersionId === previous.versionId)) ||
      restore.rollback === 'failed'
        ? stagedVersionOverride
        : undefined;
    return {
      ok: false,
      ...failure,
      beforeActivation: true,
      versionId,
      previousVersionId: previous.versionId,
      ...restore,
      ...cloudflareStagingPairGuidance(
        stagingLeft
          ? stagedPairDeployment(stagingLeft.deploymentId, previous.versionId, versionId)
          : ownerBeforeActivation.kind === 'ok'
            ? ownerBeforeActivation.deployment
            : undefined,
        options,
      ),
    };
  }

  options.onProgress?.('Activating the Worker...');
  const activate = await deployVersionPercentages(options, [`${versionId}@100`], message);
  if (!isCleanCommandExit(activate)) {
    return {
      ok: false,
      reason: 'activation-failed',
      status: activate.status,
      versionId,
      previousVersionId: previous.versionId,
      ...(stagedVersionOverride
        ? await restorePreviousVersion(options, previous.versionId, 'version activation failed', [
            stagedOwnership(stagedVersionOverride),
            // A failed write may still have applied. Only this deploy has the new version, so
            // new@100 is Void's; match its ID too when Cloudflare returned one.
            {
              traffic: [{ versionId, percentage: 100 }],
              ...(isRecord(activate.data) && typeof activate.data.id === 'string'
                ? { deploymentId: activate.data.id }
                : {}),
            },
          ])
        : { rollback: 'not-needed' as const }),
    };
  }

  if (!options.verifyUploader()) {
    return {
      ok: false,
      reason: 'uploader-changed',
      versionId,
      previousVersionId: previous.versionId,
      // Never invoke a binary that just failed integrity verification, even to
      // restore traffic. The active version must be repaired with a trusted
      // Wrangler installation instead.
      rollback: previous.versionId ? 'unsafe' : 'unavailable',
    };
  }
  const activationStatus = {
    runWrangler: options.runWrangler,
    workerName: options.workerName,
    configPath: options.configPath,
    targetVersionId: versionId,
    staleDeploymentIds: [
      previous.deploymentId,
      stagedVersionOverride?.previousDeploymentId,
      ownerBeforeActivation.deploymentId,
    ].filter((id) => id !== undefined),
    statusRetryDelaysMs: options.versionHistoryRetryDelaysMs,
    sleep: options.sleep,
  };
  if (options.preserveTriggers) {
    const owner = await readPostActivationOwner(activationStatus);
    if (owner.kind === 'failed') {
      return {
        ok: false,
        reason: 'status-failed',
        status: owner.status,
        diagnostic: owner.diagnostic,
        versionId,
        previousVersionId,
        activeVersionId: null,
        rollback: 'unsafe',
      };
    }
    if (owner.kind !== 'ok' || owner.versionId !== versionId) {
      return {
        ok: false,
        reason: 'deployment-changed',
        versionId,
        previousVersionId: previous.versionId,
        ...(owner.kind === 'ok' ? { activeVersionId: owner.versionId } : {}),
        rollback: 'not-needed',
      };
    }
    return {
      ok: true,
      versionId,
      previousVersionId: previous.versionId,
      preservedTriggers: true,
      ...activationUrlFields(options.workerName, desiredTriggerConfig, readinessUrl),
    };
  }
  const knownTriggerConfigs = {
    [versionId]: desiredTriggerConfig,
  };
  if (previous.versionId && previousTriggerConfig) {
    knownTriggerConfigs[previous.versionId] = previousTriggerConfig;
  }
  options.onProgress?.('Updating routes and triggers...');
  const triggerOptions = {
    ...activationStatus,
    targetTriggerConfig: desiredTriggerConfig,
    previousTriggerConfig,
    knownTriggerConfigs,
    publishEmptyCustomDomains: options.publishEmptyCustomDomains,
    publishEmptyCrons: options.publishEmptyCrons,
  };
  const triggers = await stabilizeCloudflareVersionTriggers(triggerOptions);
  if (!triggers.ok) {
    if (triggers.activeVersionId && triggers.activeVersionId !== versionId) {
      return {
        ok: false,
        reason: 'deployment-changed',
        status: triggers.status,
        versionId,
        previousVersionId: previous.versionId,
        activeVersionId: triggers.activeVersionId,
        rollback: 'not-needed',
        triggerRepair: triggerRepairOutcome(triggers),
      };
    }
    if (!triggers.activeVersionId) {
      return {
        ok: false,
        reason: 'triggers-failed',
        status: triggers.status,
        ...(triggers.diagnostic ? { diagnostic: triggers.diagnostic } : {}),
        versionId,
        previousVersionId: previous.versionId,
        activeVersionId: null,
        rollback: 'unsafe',
        triggersRestored: 'no',
      };
    }
    const ownerBeforeCompensation = await readPostActivationOwner(activationStatus);
    if (ownerBeforeCompensation.kind !== 'ok' || ownerBeforeCompensation.versionId === null) {
      return {
        ok: false,
        reason: 'triggers-failed',
        status: triggers.status,
        ...(triggers.diagnostic ? { diagnostic: triggers.diagnostic } : {}),
        versionId,
        previousVersionId: previous.versionId,
        activeVersionId: null,
        rollback: 'unsafe',
        triggersRestored: 'no',
      };
    }
    if (ownerBeforeCompensation.versionId !== versionId) {
      const repair = await stabilizeCloudflareVersionTriggers(triggerOptions);
      return {
        ok: false,
        reason: 'deployment-changed',
        status: triggers.status,
        versionId,
        previousVersionId: previous.versionId,
        activeVersionId: repair.activeVersionId ?? ownerBeforeCompensation.versionId,
        rollback: 'not-needed',
        triggerRepair: triggerRepairOutcome(repair),
      };
    }
    // This deploy owns 100%. Switch back only when Void can restore the previous version's
    // triggers too. An empty placeholder or a version without a Void trigger snapshot stays
    // inactive: moving traffic to it would serve an empty Worker or code with this deploy's
    // partly applied triggers.
    const placeholder = await previousIsRestorePlaceholder();
    const previousSnapshot =
      placeholder === false
        ? (versionedPreviousTriggerConfigWithTraffic ??
          (previousVersion?.metadata?.schema === 2
            ? previousVersion.metadata.triggerConfig
            : undefined))
        : undefined;
    if (!previous.versionId || !previousSnapshot || previousSnapshot.preserve) {
      return {
        ok: false,
        reason: 'triggers-failed',
        status: triggers.status,
        ...(triggers.diagnostic ? { diagnostic: triggers.diagnostic } : {}),
        versionId,
        previousVersionId: previous.versionId,
        activeVersionId: versionId,
        rollback: 'unavailable',
        triggersRestored: 'no',
        ...(previous.versionId && placeholder !== null
          ? { restoreSkipped: placeholder ? 'placeholder' : 'no-trigger-snapshot' }
          : {}),
      };
    }
    const restore = await restorePreviousVersionAndTriggers(
      options,
      previous.versionId,
      'trigger activation failed',
      desiredTriggerConfig,
      versionId,
      previousSnapshot,
    );
    return {
      ok: false,
      reason: 'triggers-failed',
      status: triggers.status,
      ...(triggers.diagnostic ? { diagnostic: triggers.diagnostic } : {}),
      versionId,
      previousVersionId: previous.versionId,
      ...restore,
    };
  }

  if (!triggers.targetOwnsTraffic) {
    return {
      ok: false,
      reason: 'deployment-changed',
      versionId,
      previousVersionId: previous.versionId,
      activeVersionId: triggers.activeVersionId,
      rollback: 'not-needed',
      triggerRepair: 'succeeded',
    };
  }

  return {
    ok: true,
    versionId,
    previousVersionId: previous.versionId,
    ...(desiredTriggerConfig.preserve ? { preservedTriggers: true } : {}),
    ...(!desiredTriggerConfig.preserve
      ? {
          trafficConfig: {
            workers_dev: desiredTriggerConfig.workers_dev,
            preview_urls: desiredTriggerConfig.preview_urls,
            routes: desiredTriggerConfig.routes,
          },
        }
      : {}),
    ...activationUrlFields(options.workerName, desiredTriggerConfig, readinessUrl),
  };
}

async function restorePreviousVersionAndTriggers(
  options: Pick<
    Parameters<typeof activateCloudflareVersion>[0],
    | 'configPath'
    | 'runWrangler'
    | 'verifyUploader'
    | 'workerName'
    | 'publishEmptyCustomDomains'
    | 'publishEmptyCrons'
  >,
  previousVersionId: string,
  cause: string,
  failedTriggerConfig: CloudflareTriggerConfig,
  failedVersionId: string,
  targetTriggerConfig: CloudflareTriggerConfig,
): Promise<PreviousVersionRestore> {
  const traffic = await restorePreviousVersion(options, previousVersionId, cause, [
    { traffic: [{ versionId: failedVersionId, percentage: 100 }] },
  ]);
  if (traffic.rollback !== 'succeeded') {
    // Without a status read, the failed version still owns traffic: the caller saw it at 100%
    // just before, and no restore command ran.
    return {
      ...traffic,
      activeVersionId:
        traffic.activeVersionId === undefined ? failedVersionId : traffic.activeVersionId,
      triggersRestored: 'no',
    };
  }
  // Traffic attachments can change between uploads (for example `void domain
  // add`), so the caller passes the snapshot captured before this deployment,
  // not the older immutable version annotation. Cleanup-only queue names are
  // deliberately not part of this target snapshot.
  if (!options.verifyUploader()) {
    return { ...traffic, rollback: 'unsafe', triggersRestored: 'no' };
  }
  const triggers = await stabilizeCloudflareVersionTriggers({
    runWrangler: options.runWrangler,
    workerName: options.workerName,
    configPath: options.configPath,
    targetVersionId: previousVersionId,
    targetTriggerConfig,
    previousTriggerConfig: failedTriggerConfig,
    knownTriggerConfigs: { [previousVersionId]: targetTriggerConfig },
    publishEmptyCustomDomains: options.publishEmptyCustomDomains,
    publishEmptyCrons: options.publishEmptyCrons,
  });
  if (triggers.ok) {
    return {
      ...traffic,
      rollback: triggers.targetOwnsTraffic ? 'succeeded' : 'failed',
      activeVersionId: triggers.activeVersionId,
      triggersRestored: 'yes',
    };
  }
  // A status read or traffic split during the replay leaves both owner and triggers unknown.
  const ownerUnknown = triggers.reason === 'status-failed' || triggers.reason === 'traffic-split';
  return {
    ...traffic,
    rollback: 'failed',
    activeVersionId: ownerUnknown ? null : (triggers.activeVersionId ?? null),
    triggersRestored: ownerUnknown ? 'unknown' : 'no',
  };
}

type VersionReader = Pick<
  CloudflareVersionActivationOptions,
  'configPath' | 'runWrangler' | 'workerName'
>;

async function readVersionSource(
  { runWrangler, configPath, workerName }: VersionReader,
  versionId: string,
) {
  const response = await runWrangler(
    { type: 'versions.view', versionId, configPath, workerName, includeSource: true },
    { capture: true },
  );
  const version = response.data;
  return isCleanCommandExit(response) && isRecord(version) && version.id === versionId
    ? version
    : null;
}

async function readCloudflareVersionMetadata(
  options: VersionReader,
  versionId: string,
): Promise<CloudflareVersionMetadata | null> {
  return (await readCloudflareVersionInspection(options, versionId))?.metadata ?? null;
}

type CloudflareVersionInspection = Readonly<{
  metadata: CloudflareVersionMetadata | null;
  message: string | null;
  isSecretOnlyDraft: boolean;
  isVoidSecretOnlyDraft: boolean;
  voidDraftSecretNames: ReadonlyArray<string> | null;
  // A Wrangler `secret put` version whose resources could not be read, so it may still be an
  // empty draft. Recovery must not offer traffic back to it.
  draftUnknown: boolean;
}>;

async function readCloudflareVersionInspection(
  options: VersionReader,
  versionId: string,
  knownVersions?: ReadonlyArray<unknown>,
): Promise<CloudflareVersionInspection | null> {
  try {
    // Version metadata is immutable. Reuse the pre-upload inheritance snapshot,
    // but keep ownership and the post-upload inheritance checks as fresh reads.
    let versions: unknown = knownVersions;
    if (versions === undefined) {
      const result = await options.runWrangler(
        { type: 'versions.list', configPath: options.configPath, workerName: options.workerName },
        { capture: true },
      );
      if (!isCleanCommandExit(result)) {
        return null;
      }
      versions = result.data;
    }
    if (!Array.isArray(versions)) {
      return null;
    }
    for (const entry of versions) {
      if (!isRecord(entry) || entry.id !== versionId) {
        continue;
      }
      const annotations = isRecord(entry.annotations) ? entry.annotations : undefined;
      // The list endpoint omits resources. Inspect the exact active version before deciding
      // whether secret provisioning left a placeholder rather than an existing application.
      let draft = entry;
      let draftUnknown = false;
      if (
        ((annotations?.['workers/triggered_by'] === 'secret' &&
          Object.keys(annotations).length === 1) ||
          isVoidSecretDraftHeader(entry)) &&
        !isWranglerSecretOnlyDraft(entry)
      ) {
        const inspected = await readVersionSource(options, versionId);
        draftUnknown = inspected === null;
        draft = inspected ?? entry;
      }
      const resolvedMessage = await resolveCloudflareVersionMessage(
        cloudflareVersionAnnotation(entry),
        versionId,
        options,
      );
      const inspectedDraft = draft;
      const isVoidDraft = isVoidSecretOnlyDraft(inspectedDraft);
      return {
        metadata: parseCloudflareVersionMessage(resolvedMessage),
        message: resolvedMessage,
        isSecretOnlyDraft: isWranglerSecretOnlyDraft(draft) || isVoidDraft,
        isVoidSecretOnlyDraft: isVoidDraft,
        voidDraftSecretNames: isVoidDraft
          ? inspectedDraft.bindings.map((binding) => binding.name)
          : null,
        draftUnknown,
      };
    }
  } catch (error) {
    if (error instanceof CloudflareVersionRecoveryError) {
      throw error;
    }
    return null;
  }
  return null;
}

/**
 * Recovery-only proof that a version is Void's secret placeholder: its marker plus the exact
 * placeholder source, with no binding other than secrets. It may have zero bindings, so it is
 * deliberately not `isVoidSecretOnlyDraft`, which bootstrap uses as first-deployment proof.
 * Returns null when the version could not be read.
 */
async function isVoidSecretDraftPlaceholderVersion(
  options: VersionReader,
  versionId: string,
): Promise<boolean | null> {
  try {
    const entry = await readVersionSource(options, versionId);
    if (!entry) {
      return null;
    }
    if (
      !isRecord(entry.annotations) ||
      entry.annotations['workers/message'] !== VOID_SECRET_DRAFT_MESSAGE ||
      !Array.isArray(entry.modules) ||
      entry.modules.length !== 1 ||
      !Array.isArray(entry.bindings)
    ) {
      return false;
    }
    const module: unknown = entry.modules[0];
    return (
      isRecord(module) &&
      module.name === entry.main_module &&
      module.content_base64 === btoa(VOID_SECRET_DRAFT_SOURCE) &&
      entry.bindings.every((binding) => isRecord(binding) && binding.type === 'secret_text')
    );
  } catch {
    return null;
  }
}

/**
 * Cloudflare's Worker version list can trail a write by minutes (1.5 to 4 minutes were measured
 * for a small Worker). The waits double up to 30 seconds and add up to about five and a half minutes.
 */
export const STALE_VERSION_HISTORY_DELAYS_MS: ReadonlyArray<number> = [
  250, 500, 1000, 2000, 4000, 8000, 16_000, 30_000, 30_000, 30_000, 30_000, 30_000, 30_000, 30_000,
  30_000, 30_000, 30_000,
];

/** The Worker Version's sequential number, or null when it cannot be read. */
async function readCloudflareVersionNumber(
  options: VersionReader,
  versionId: string,
): Promise<number | null> {
  try {
    const result = await options.runWrangler(
      {
        type: 'versions.view',
        versionId,
        configPath: options.configPath,
        workerName: options.workerName,
      },
      { capture: true },
    );
    if (!isCleanCommandExit(result)) {
      return null;
    }
    const version = result.data;
    return isRecord(version) &&
      version.id === versionId &&
      typeof version.number === 'number' &&
      Number.isSafeInteger(version.number)
      ? version.number
      : null;
  } catch {
    return null;
  }
}

/** A failed read, as opposed to a stale one, is retried only this many times. */
const UNAVAILABLE_VERSION_HISTORY_RETRIES = 2;

/** `changing` marks a read that failed only because the list's pages moved during the read. */
type RecentCloudflareVersionHistory = {
  versions: Array<RecentCloudflareVersion> | null;
  changing: boolean;
};

async function readRecentCloudflareVersionHistory(
  options: VersionReader,
): Promise<RecentCloudflareVersionHistory> {
  const result = await options.runWrangler(
    { type: 'versions.list', configPath: options.configPath, workerName: options.workerName },
    { capture: true },
  );
  if (!isCleanCommandExit(result)) {
    if (isWorkerNotFound(result)) {
      return { versions: [], changing: false };
    }
    return { versions: null, changing: isVersionHistoryChanged(result) };
  }
  return { versions: parseRecentCloudflareVersions(result.data), changing: false };
}

function parseRecentCloudflareVersions(data: unknown): Array<RecentCloudflareVersion> | null {
  if (!Array.isArray(data)) {
    return null;
  }
  const versions: Array<unknown> = data;
  if (
    !versions.every(
      (version): version is Record<string, unknown> & { id: string; number: number } =>
        isRecord(version) &&
        typeof version.id === 'string' &&
        typeof version.number === 'number' &&
        Number.isSafeInteger(version.number),
    )
  ) {
    return null;
  }
  return versions.map((version) => ({
    id: version.id,
    number: version.number,
    inspection: version,
  }));
}

function arraysEqual(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

async function candidateReplacesAllRemoteSecrets(
  options: Pick<
    Parameters<typeof activateCloudflareVersion>[0],
    'candidateSecrets' | 'configPath' | 'runWrangler' | 'workerName'
  >,
  activeVersionId: string | null,
  latestVersionId: string | null,
): Promise<boolean | null> {
  const versionIds = new Set(
    [activeVersionId, latestVersionId].filter((id): id is string => Boolean(id)),
  );
  const secretBindings: Array<Array<{ name: string; type: 'secret_key' | 'secret_text' }>> = [];
  for (const versionId of versionIds) {
    const bindings = await readCloudflareVersionSecretBindings(options, versionId);
    if (bindings === null) {
      return null;
    }
    secretBindings.push(bindings);
  }
  return secretBindings.every((bindings) =>
    bindings.every(
      (binding) =>
        binding.type === 'secret_text' &&
        Object.hasOwn(options.candidateSecrets ?? {}, binding.name),
    ),
  );
}

async function readCloudflareVersionSecretBindings(
  options: VersionReader,
  versionId: string,
): Promise<Array<{ name: string; type: 'secret_key' | 'secret_text' }> | null> {
  const result = await options.runWrangler(
    {
      type: 'versions.view',
      versionId,
      configPath: options.configPath,
      workerName: options.workerName,
    },
    { capture: true },
  );
  if (!isCleanCommandExit(result)) {
    return null;
  }
  const version = result.data;
  if (!isRecord(version) || version.id !== versionId || !isRecord(version.resources)) {
    return null;
  }
  const bindings = version.resources.bindings;
  if (!Array.isArray(bindings) || !bindings.every(isRecord)) {
    return null;
  }
  const secrets: Array<{ name: string; type: 'secret_key' | 'secret_text' }> = [];
  for (const binding of bindings) {
    if (binding.type !== 'secret_text' && binding.type !== 'secret_key') {
      continue;
    }
    if (typeof binding.name !== 'string') {
      return null;
    }
    secrets.push({ name: binding.name, type: binding.type });
  }
  return secrets;
}

/** Confirm the uploader and the exact traffic split immediately before publication. */
async function checkUploadOwnership(
  options: CloudflareVersionActivationOptions,
  previousVersionId: string | null,
  expectedVersions: ReadonlyArray<ProductionVersionPercentage> = previousVersionId
    ? [{ versionId: previousVersionId, percentage: 100 }]
    : [],
): Promise<Extract<CloudflareVersionActivation, { ok: false }> | undefined> {
  if (!options.verifyUploader()) {
    return { ok: false, reason: 'uploader-changed' };
  }
  const current = await readCurrentProductionVersion(options);
  if (current.kind === 'failed') {
    return { ok: false, reason: 'status-failed', status: current.status };
  }
  if (
    current.kind !== 'ok' ||
    current.versionId !== previousVersionId ||
    !productionVersionPercentagesEqual(current.versions, expectedVersions)
  ) {
    return {
      ok: false,
      reason: 'deployment-changed',
      activeVersionId: current.kind === 'ok' ? current.versionId : null,
      rollback: 'not-needed',
      ...cloudflareStagingPairGuidance(current.deployment, options),
    };
  }
}

/**
 * The Versions API cannot create a Worker or its initial Durable Object migration history, and
 * some accounts do not expose a version preview until their first ordinary deployment. A
 * brand-new Worker can therefore need one ordinary deploy before later releases use preview-first
 * version activation. This fallback requires prior proof that no application had been deployed.
 */
async function bootstrapFirstDeployment(
  options: InternalCloudflareVersionActivationOptions,
  previousVersionId: string | null,
  atomic = false,
  previousTriggerConfig?: CloudflareTriggerConfig,
  previousIsRestorePlaceholder?: () => Promise<boolean | null>,
): Promise<CloudflareVersionActivation> {
  const blocked = await checkUploadOwnership(options, previousVersionId);
  if (blocked) {
    return blocked;
  }
  options.onProgress?.(
    atomic ? 'Publishing the Worker atomically...' : 'Publishing the first Worker deployment...',
  );
  const desiredMetadata = parseCloudflareVersionMessage(options.message);
  const desiredTriggerConfig = desiredTriggerConfigFor(desiredMetadata, options.configPath);
  const bootstrap = await options.runWrangler(
    {
      type: 'worker.deploy',
      configPath: options.configPath,
      workerName: options.workerName,
      message: options.message,
      ...(desiredTriggerConfig.deferredWorkflowSchedules?.length && {
        deferWorkflowSchedules: desiredTriggerConfig.deferredWorkflowSchedules,
      }),
      secretsFilePath: options.candidateSecretsFilePath,
      assetsDirectory: options.assetsDirectoryOverride,
    },
    { capture: true },
  );
  if (!isCleanCommandExit(bootstrap)) {
    const cloudflareErrorCode = bootstrap.errorCode;
    return {
      ok: false,
      reason: atomic ? 'atomic-failed' : 'bootstrap-failed',
      status: bootstrap.status,
      ...commandDiagnosticFields(bootstrap),
      ...(cloudflareErrorCode === undefined ? {} : { cloudflareErrorCode }),
      ...(isContainersUnavailable(bootstrap) ? { containersUnavailable: true } : {}),
    };
  }
  const published = readUploadResult(bootstrap);
  const versionId = published?.versionId;
  const reportedUrl = published?.previewUrl ?? published?.workersDevUrl;
  let reportedOrConfiguredUrl =
    reportedUrl ??
    (desiredTriggerConfig.workers_dev
      ? workersDevReadinessUrl(options.workerName, options.workersDevSubdomain)
      : customRouteReadinessUrl(desiredTriggerConfig.routes));
  if (
    versionId &&
    !reportedOrConfiguredUrl &&
    desiredTriggerConfig.workers_dev &&
    !desiredTriggerConfig.preserve &&
    !desiredTriggerConfig.preserveWorkersDev &&
    !options.preserveTriggers &&
    options.resolveWorkersDevSubdomain
  ) {
    // A publish over a Worker with workers.dev disabled, such as the draft that
    // `secret put` creates, reports no URL. Trigger synchronization below
    // publishes `workers_dev: true` when no trigger is preserved, so the
    // readiness URL needs only the account subdomain. The lookup can run the
    // uploader to read the session token.
    if (!options.verifyUploader()) {
      return {
        ok: false,
        reason: 'uploader-changed',
        versionId,
        previousVersionId,
        rollback: 'unsafe',
      };
    }
    let lookup: CloudflareWorkersDevSubdomainLookup;
    try {
      lookup = await options.resolveWorkersDevSubdomain();
    } catch {
      lookup = { ok: false, reason: 'unavailable' };
    }
    if (!lookup.ok && lookup.reason === 'uploader-changed') {
      return {
        ok: false,
        reason: 'uploader-changed',
        versionId,
        previousVersionId,
        rollback: 'unsafe',
      };
    }
    reportedOrConfiguredUrl = lookup.ok
      ? workersDevReadinessUrl(options.workerName, lookup.subdomain)
      : undefined;
  }
  if (!versionId || !reportedOrConfiguredUrl) {
    return {
      ok: false,
      reason: atomic ? 'atomic-output-invalid' : 'bootstrap-output-invalid',
      previousVersionId,
      ...(versionId ? { versionId } : {}),
      workersDev: desiredTriggerConfig.workers_dev,
    };
  }
  if (!options.verifyUploader()) {
    return {
      ok: false,
      reason: 'uploader-changed',
      versionId,
      previousVersionId,
      rollback: 'unsafe',
    };
  }
  const triggerOptions = {
    runWrangler: options.runWrangler,
    workerName: options.workerName,
    configPath: options.configPath,
    targetVersionId: versionId,
    targetTriggerConfig: options.preserveTriggers
      ? { ...desiredTriggerConfig, preserve: true }
      : desiredTriggerConfig,
    previousTriggerConfig,
    ...(previousVersionId && previousTriggerConfig
      ? { knownTriggerConfigs: { [previousVersionId]: previousTriggerConfig } }
      : {}),
    publishEmptyCustomDomains: options.publishEmptyCustomDomains,
    publishEmptyCrons: options.publishEmptyCrons,
  };
  const verifyPublishedOwner = async (): Promise<CloudflareVersionActivation | null> => {
    const owner = await readCurrentProductionVersion(options);
    if (owner.kind === 'failed') {
      return {
        ok: false,
        reason: 'status-failed',
        status: owner.status,
        versionId,
        previousVersionId,
        rollback: 'unsafe',
      };
    }
    if (
      owner.kind !== 'ok' ||
      owner.versionId !== versionId ||
      !productionVersionPercentagesEqual(owner.versions, [{ versionId, percentage: 100 }])
    ) {
      // Another deployment may have published its code while this uploader was
      // still applying bootstrap settings. Repair only that owner's immutable
      // snapshot. If our code regains ownership, preserve all triggers until
      // its upload validation and checkpoint have completed.
      const repair =
        owner.kind === 'ok' &&
        owner.versionId &&
        owner.versionId !== versionId &&
        options.verifyUploader()
          ? await stabilizeCloudflareVersionTriggers({
              ...triggerOptions,
              targetTriggerConfig: { ...desiredTriggerConfig, preserve: true },
            })
          : null;
      return {
        ok: false,
        reason: 'deployment-changed',
        versionId,
        previousVersionId,
        activeVersionId: repair?.activeVersionId ?? (owner.kind === 'ok' ? owner.versionId : null),
        rollback: 'not-needed',
        ...(repair
          ? {
              triggerRepair:
                repair.ok && !repair.targetOwnsTraffic
                  ? 'succeeded'
                  : !repair.ok && repair.reason !== 'metadata-unavailable'
                    ? 'failed'
                    : 'unavailable',
            }
          : {}),
      };
    }
    return null;
  };
  const publishedOwnerFailure = await verifyPublishedOwner();
  if (publishedOwnerFailure) {
    return publishedOwnerFailure;
  }
  if (options.validateUploadedVersion || options.recordVerifiedCandidate) {
    options.onProgress?.('Verifying the uploaded Worker...');
    try {
      await options.validateUploadedVersion?.(versionId);
      const validatedOwnerFailure = await verifyPublishedOwner();
      if (validatedOwnerFailure) {
        return validatedOwnerFailure;
      }
      if (options.recordVerifiedCandidate) {
        if (
          !options.validateUploadedVersion &&
          !options.verifyInheritedSecrets &&
          options.expectedPreviousVersionId === undefined
        ) {
          throw new Error('The bootstrap upload has no verified candidate checkpoint.');
        }
        await options.recordVerifiedCandidate(versionId, previousVersionId);
      }
    } catch {
      return {
        ok: false,
        reason: atomic ? 'atomic-failed' : 'bootstrap-failed',
        versionId,
        previousVersionId,
        rollback: 'unavailable',
        diagnostic: `Worker version ${versionId} was published, but its upload validation or candidate checkpoint failed. Inspect the current Worker deployment before retrying.`,
      };
    }
    const checkpointOwnerFailure = await verifyPublishedOwner();
    if (checkpointOwnerFailure) {
      return checkpointOwnerFailure;
    }
  }
  // A version-aware atomic upload activates code without publishing routes.
  // Publish only the active owner's snapshot before probing a first Custom
  // Domain; enabling an unrequested workers.dev URL would expose the app.
  options.onProgress?.('Updating routes and triggers...');
  const triggers = await stabilizeCloudflareVersionTriggers(triggerOptions);
  if (!triggers.ok || !triggers.targetOwnsTraffic) {
    const superseded =
      triggers.activeVersionId !== undefined &&
      triggers.activeVersionId !== null &&
      triggers.activeVersionId !== versionId;
    if (superseded) {
      return {
        ok: false,
        reason: 'deployment-changed',
        ...(!triggers.ok ? { status: triggers.status } : {}),
        versionId,
        previousVersionId,
        activeVersionId: triggers.activeVersionId,
        rollback: 'not-needed',
        triggerRepair: triggerRepairOutcome(triggers),
      };
    }
    // A non-versioned publish has no staged predecessor to switch back to, so this version
    // stays live with whatever triggers were applied.
    const placeholder =
      previousVersionId && triggers.activeVersionId === versionId
        ? await previousIsRestorePlaceholder?.()
        : null;
    return {
      ok: false,
      reason: 'triggers-failed',
      ...(!triggers.ok
        ? {
            status: triggers.status,
            ...(triggers.diagnostic ? { diagnostic: triggers.diagnostic } : {}),
          }
        : {}),
      versionId,
      previousVersionId,
      activeVersionId: triggers.activeVersionId ?? null,
      rollback: triggers.activeVersionId ? 'unavailable' : 'unsafe',
      triggersRestored: 'no',
      ...(placeholder === true
        ? { restoreSkipped: 'placeholder' }
        : placeholder === false
          ? { restoreSkipped: 'atomic' }
          : {}),
    };
  }
  const previewUrl = publishedCloudflareUrl(
    options.workerName,
    desiredTriggerConfig,
    reportedOrConfiguredUrl,
  );
  const usesCustomDomain =
    !desiredTriggerConfig.workers_dev &&
    desiredTriggerConfig.routes.some((route) => isRecord(route) && route.custom_domain === true);
  const customDomainBootstrap = !atomic && usesCustomDomain;
  const readinessTimeoutMs = customDomainBootstrap ? 300_000 : 60_000;
  const previewSubdomain = extractWorkersDevSubdomain(previewUrl);
  // Outside workers.dev, the probe reaches a configured custom route. Apply the same exact-origin
  // opt-in as a staged custom-route probe.
  const trustedReadinessOrigin = previewSubdomain
    ? undefined
    : normalizeReadinessAccessOrigin(options.readinessHeadersOrigin);
  const withholdsCustomRouteHeaders =
    !previewSubdomain && !isTrustedReadinessOrigin(previewUrl, trustedReadinessOrigin);
  options.onProgress?.('Waiting for the Worker to become ready...');
  const ready = await probeReadiness(
    `${previewUrl.replace(/\/$/, '')}/__void/ready`,
    options.workerName,
    withholdsCustomRouteHeaders ? undefined : options.readinessHeaders,
    previewSubdomain,
    trustedReadinessOrigin,
    undefined,
    options.fetch ?? globalThis.fetch,
    options.sleep ?? delay,
    // A first Custom Domain needs DNS and certificate propagation. Existing
    // previews and explicitly atomic releases retain their shorter window.
    // Keep an overall deadline even when requests time out individually.
    options.readinessAttempts ?? (customDomainBootstrap ? 150 : 30),
    readinessTimeoutMs,
    options.requireVersionMetadata ? versionId : undefined,
  );
  if (ready.status !== 'ready') {
    const customDomainDiagnostic =
      'The Custom Domain may still be propagating DNS or its TLS certificate. Check the configured domain in Cloudflare, then retry `void deploy --platform cloudflare` once its /__void/ready endpoint is reachable.';
    const diagnostic =
      ready.status === 'failed'
        ? usesCustomDomain
          ? ready.diagnostic
            ? `${customDomainDiagnostic}\n\n${ready.diagnostic}`
            : customDomainDiagnostic
          : ready.diagnostic
        : undefined;
    return {
      ok: false,
      reason:
        ready.status === 'access-denied'
          ? atomic
            ? 'atomic-readiness-access-denied'
            : 'bootstrap-readiness-access-denied'
          : atomic
            ? 'atomic-readiness-failed'
            : 'bootstrap-readiness-failed',
      versionId,
      previousVersionId,
      rollback: 'unavailable',
      ...(ready.status === 'access-denied' && withholdsCustomRouteHeaders
        ? customRouteReadinessOriginField(previewUrl)
        : {}),
      ...(diagnostic ? { diagnostic } : {}),
    };
  }
  if (!options.verifyUploader()) {
    return {
      ok: false,
      reason: 'uploader-changed',
      versionId,
      previousVersionId,
      rollback: 'unsafe',
    };
  }
  // DNS propagation can outlast another deploy. A successful response alone
  // must not record this version as live after a newer owner took over.
  const ownerAfterReadiness = await readCurrentProductionVersion(options);
  if (ownerAfterReadiness.kind === 'failed') {
    return {
      ok: false,
      reason: 'status-failed',
      status: ownerAfterReadiness.status,
      versionId,
      previousVersionId,
      rollback: 'unsafe',
    };
  }
  if (ownerAfterReadiness.kind !== 'ok' || ownerAfterReadiness.versionId !== versionId) {
    const repair = await stabilizeCloudflareVersionTriggers(triggerOptions);
    return {
      ok: false,
      reason: 'deployment-changed',
      versionId,
      previousVersionId,
      activeVersionId: repair.activeVersionId,
      rollback: 'not-needed',
      triggerRepair: triggerRepairOutcome(repair),
    };
  }
  return {
    ok: true,
    versionId,
    previewUrl,
    previousVersionId,
    ...(atomic
      ? {
          trafficConfig: {
            workers_dev: desiredTriggerConfig.workers_dev,
            preview_urls: desiredTriggerConfig.preview_urls,
            routes: desiredTriggerConfig.routes,
          },
        }
      : {}),
    ...workersDevSubdomainResult(previewUrl),
  };
}

function readUploadResult(result: CloudflareCommandResult): CloudflareUploadResult | null {
  const data = result.data;
  if (
    !isRecord(data) ||
    typeof data.versionId !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(data.versionId)
  ) {
    return null;
  }
  if (
    (data.previewUrl !== undefined && typeof data.previewUrl !== 'string') ||
    (data.workersDevUrl !== undefined && typeof data.workersDevUrl !== 'string')
  ) {
    return null;
  }
  return {
    versionId: data.versionId,
    previewUrl: data.previewUrl,
    workersDevUrl: data.workersDevUrl,
  };
}

function versionPercentages(
  values: Array<string>,
): Array<{ versionId: string; percentage: number }> {
  return values.map((value) => {
    const [versionId, percentage] = value.split('@');
    return { versionId, percentage: Number(percentage) };
  });
}

function isContainersUnavailable(result: CloudflareCommandResult): boolean {
  return (
    result.failure === 'containers-unavailable' ||
    (result.errors?.some(
      ({ message }) =>
        /Cloudflare Containers[^\n]*(?:Workers Paid|not (?:enabled|available)|subscription)/i.test(
          message,
        ) ||
        (/\/containers\/me(?:\b|\?)/i.test(message) && /\b403\b/.test(message)),
    ) ??
      false)
  );
}

async function readCurrentProductionVersion(
  options: VersionReader,
): Promise<CurrentProductionVersion & { deployment?: Record<string, unknown> }> {
  const result = await options.runWrangler(
    { type: 'deployments.status', configPath: options.configPath, workerName: options.workerName },
    { capture: true },
  );
  if (!isCleanCommandExit(result)) {
    if (isWorkerNotFound(result)) {
      return { kind: 'ok', versionId: null, versions: [] };
    }
    return { kind: 'failed', status: result.status };
  }
  try {
    const deployment = result.data;
    if (!isRecord(deployment)) {
      return { kind: 'failed', status: result.status };
    }
    const entries = deployment.versions ?? [];
    if (!Array.isArray(entries)) {
      return { kind: 'failed', status: result.status };
    }
    const versions: Array<ProductionVersionPercentage> = [];
    for (const entry of entries) {
      if (!isRecord(entry) || typeof entry.version_id !== 'string') {
        return { kind: 'failed', status: result.status };
      }
      versions.push({ versionId: entry.version_id, percentage: Number(entry.percentage) });
    }
    if (
      versions.some(
        (version) =>
          version.versionId.length === 0 ||
          !Number.isFinite(version.percentage) ||
          version.percentage < 0 ||
          version.percentage > 100,
      )
    ) {
      return { kind: 'failed', status: result.status };
    }
    const activeVersions = versions.filter((version) => version.percentage > 0);
    if (
      activeVersions.length > 1 ||
      (activeVersions.length === 1 && activeVersions[0]?.percentage !== 100)
    ) {
      return { kind: 'split' };
    }
    const active = activeVersions[0];
    return {
      kind: 'ok',
      versionId: active?.versionId ?? null,
      versions,
      deployment,
      deploymentId: typeof deployment.id === 'string' ? deployment.id : undefined,
    };
  } catch {
    return { kind: 'failed', status: result.status };
  }
}

function productionVersionPercentagesEqual(
  actual: ReadonlyArray<ProductionVersionPercentage>,
  expected: ReadonlyArray<ProductionVersionPercentage>,
): boolean {
  return (
    actual.length === expected.length &&
    expected.every((entry) =>
      actual.some(
        (candidate) =>
          candidate.versionId === entry.versionId && candidate.percentage === entry.percentage,
      ),
    )
  );
}

function stagedVersionPercentages(
  previousVersionId: string | null,
  versionId: string,
): Array<ProductionVersionPercentage> {
  return previousVersionId
    ? [
        { versionId: previousVersionId, percentage: 100 },
        { versionId, percentage: 0 },
      ]
    : [];
}

/** The 0% staging deployment Void wrote, in the shape `deployments.status` returns. */
function stagedPairDeployment(
  deploymentId: string,
  previousVersionId: string | null,
  versionId: string,
) {
  return {
    id: deploymentId,
    versions: stagedVersionPercentages(previousVersionId, versionId).map((entry) => ({
      version_id: entry.versionId,
      percentage: entry.percentage,
    })),
  };
}

type ReadinessStagingResult =
  | { ok: true; previousDeploymentId: string | undefined; deploymentId: string }
  | Extract<CloudflareVersionActivation, { ok: false }>;

/** Stage the candidate at 0% beside the unchanged previous version so readiness can select it. */
async function stageCandidateForReadiness(
  options: CloudflareVersionActivationOptions,
  previousVersionId: string | null,
  versionId: string,
  message: string,
): Promise<ReadinessStagingResult> {
  if (!options.verifyUploader()) {
    return {
      ok: false,
      reason: 'uploader-changed',
      versionId,
      previousVersionId,
      rollback: 'not-needed',
    };
  }
  const owner = await verifyReadinessStagingOwner(options, previousVersionId, versionId);
  if (!owner.ok) {
    return owner;
  }
  const staged = await deployVersionPercentages(
    options,
    [`${previousVersionId}@100`, `${versionId}@0`],
    message,
  );
  if (!isCleanCommandExit(staged)) {
    const cloudflareErrorCode = staged.errorCode;
    return {
      ok: false,
      reason: 'readiness-staging-failed',
      status: staged.status,
      ...commandDiagnosticFields(staged),
      ...(cloudflareErrorCode === undefined ? {} : { cloudflareErrorCode }),
      versionId,
      previousVersionId,
      rollback: 'not-needed',
    };
  }
  const deploymentId = isRecord(staged.data) ? staged.data.id : undefined;
  if (typeof deploymentId !== 'string' || !deploymentId.trim()) {
    // Without the ID, Void can't tell its own deployment from a later one with the same split,
    // so it leaves the pair in place rather than risk overwriting someone else's deployment.
    const guidance = cloudflareStagingPairGuidance(
      stagedPairDeployment('(unknown)', previousVersionId, versionId),
      options,
    );
    return {
      ok: false,
      reason: 'status-failed',
      beforeActivation: true,
      diagnostic: [
        "Cloudflare accepted Void's 0% staging deployment but did not return its ID, so Void stopped and left it in place.",
        guidance?.diagnostic,
      ]
        .filter(Boolean)
        .join('\n'),
      versionId,
      previousVersionId,
    };
  }
  return { ...owner, deploymentId };
}

async function verifyReadinessStagingOwner(
  options: Pick<
    Parameters<typeof activateCloudflareVersion>[0],
    'accountId' | 'configPath' | 'runWrangler' | 'workerName'
  >,
  previousVersionId: string | null,
  versionId: string,
): Promise<
  | { ok: true; previousDeploymentId: string | undefined }
  | Extract<CloudflareVersionActivation, { ok: false }>
> {
  const owner = await readCurrentProductionVersion(options);
  if (owner.kind === 'failed') {
    return {
      ok: false,
      reason: 'status-failed',
      status: owner.status,
      versionId,
      previousVersionId,
      rollback: 'not-needed',
    };
  }
  if (owner.kind === 'split') {
    return {
      ok: false,
      reason: 'traffic-split-unsupported',
      versionId,
      previousVersionId,
      rollback: 'not-needed',
    };
  }
  const expected = previousVersionId ? [{ versionId: previousVersionId, percentage: 100 }] : [];
  if (
    owner.versionId !== previousVersionId ||
    !productionVersionPercentagesEqual(owner.versions, expected)
  ) {
    return {
      ok: false,
      reason: 'deployment-changed',
      versionId,
      previousVersionId,
      activeVersionId: owner.versionId,
      rollback: 'not-needed',
      ...cloudflareStagingPairGuidance(owner.deployment, options),
    };
  }
  return { ok: true, previousDeploymentId: owner.deploymentId };
}

type ReadinessProbeResult =
  | { status: 'ready' }
  | { status: 'access-denied' }
  | { status: 'failed'; diagnostic?: string };

function formatReadinessProbeValue(value: unknown): string {
  if (typeof value === 'string') {
    return JSON.stringify(value.slice(0, 128));
  }
  return value === null || typeof value !== 'object' ? String(value) : '[invalid]';
}

async function probeReadiness(
  url: string,
  workerName: string,
  readinessHeaders: Readonly<Record<string, string>> | undefined,
  authenticatedWorkersDevSubdomain: string | undefined,
  trustedReadinessOrigin: string | undefined,
  versionOverride: string | undefined,
  fetcher: typeof globalThis.fetch,
  sleep: (milliseconds: number) => Promise<void>,
  attempts: number,
  timeoutMs = Number.POSITIVE_INFINITY,
  expectedVersionId?: string,
): Promise<ReadinessProbeResult> {
  const headers = guardedReadinessHeaders(
    url,
    workerName,
    readinessHeaders,
    authenticatedWorkersDevSubdomain,
    trustedReadinessOrigin,
  );
  if (headers === null) {
    return { status: 'failed' };
  }
  const deadline = Date.now() + timeoutMs;
  const history: Array<string> = [];
  for (let attempt = 0; attempt < Math.max(1, attempts); attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      break;
    }
    let reply: string;
    let response: Response | undefined;
    try {
      response = await fetcher(url, {
        headers: {
          'user-agent': 'void-deploy-readiness/1',
          ...headers,
          ...(versionOverride
            ? {
                'Cloudflare-Workers-Version-Overrides': `${workerName}="${versionOverride}"`,
              }
            : {}),
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(Math.max(1, Math.min(10_000, remaining))),
      });
      if (response.ok) {
        const body = await response.json<unknown>().catch(() => undefined);
        if (isRecord(body)) {
          if (
            body.ready === true &&
            (expectedVersionId === undefined || body.versionId === expectedVersionId)
          ) {
            return { status: 'ready' };
          }
          reply = `HTTP ${response.status} (ready=${formatReadinessProbeValue(body.ready)}, versionId=${formatReadinessProbeValue(body.versionId)})`;
        } else {
          reply = `HTTP ${response.status} (invalid readiness body)`;
        }
      } else if (await isCloudflareAccessDenial(response)) {
        return { status: 'access-denied' };
      } else {
        reply = `HTTP ${response.status}`;
      }
    } catch (error) {
      // Preview propagation is eventually consistent; retry below.
      reply = `Request failed: ${formatReadinessProbeValue(error instanceof Error ? error.message : String(error))}`;
    } finally {
      if (response && !response.bodyUsed) {
        await response.body?.cancel().catch(() => {});
      }
    }
    history.push(`  ${attempt + 1}. ${reply}`);
    if (history.length > 10) {
      history.shift();
    }
    if (attempt + 1 < attempts) {
      const waitMs = Math.min(250 * 2 ** attempt, 2000, deadline - Date.now());
      if (waitMs > 0) {
        await sleep(waitMs);
      }
    }
  }
  const expected =
    expectedVersionId === undefined ? '' : ` (expected versionId ${expectedVersionId})`;
  return {
    status: 'failed',
    ...(history.length && {
      diagnostic: `Readiness probes to ${url}${expected}:\n${history.join('\n')}`,
    }),
  };
}

/**
 * Never forward Access headers to a hostname that cannot be this Worker, unless the operator
 * named that exact origin.
 */
function guardedReadinessHeaders(
  url: string,
  workerName: string,
  headers: Readonly<Record<string, string>> | undefined,
  authenticatedWorkersDevSubdomain: string | undefined,
  trustedReadinessOrigin: string | undefined,
): Readonly<Record<string, string>> | null {
  if (!headers || Object.keys(headers).length === 0) {
    return {};
  }
  if (isTrustedReadinessOrigin(url, trustedReadinessOrigin)) {
    return headers;
  }
  try {
    const parsed = new URL(url);
    const hostname = parsed.hostname.toLowerCase();
    const firstLabel = hostname.split('.')[0] ?? '';
    const normalizedWorkerName = workerName.toLowerCase();
    const subdomain = extractWorkersDevSubdomain(url);
    if (
      parsed.protocol !== 'https:' ||
      !subdomain ||
      subdomain !== authenticatedWorkersDevSubdomain ||
      (firstLabel !== normalizedWorkerName && !firstLabel.endsWith(`-${normalizedWorkerName}`))
    ) {
      return null;
    }
    return headers;
  } catch {
    return null;
  }
}

/**
 * Normalize an operator-selected readiness origin. Returns `undefined` unless the value is one
 * exact `https:` origin without a wildcard, credentials, a path, a query, or a fragment. A probe
 * URL never has a wildcard host, so a wildcard value could never match.
 */
export function normalizeReadinessAccessOrigin(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  try {
    const url = new URL(value);
    return url.protocol === 'https:' &&
      !url.hostname.includes('*') &&
      !url.username &&
      !url.password &&
      url.pathname === '/' &&
      !url.search &&
      !url.hash
      ? url.origin
      : undefined;
  } catch {
    return undefined;
  }
}

function isTrustedReadinessOrigin(url: string, trustedOrigin: string | undefined): boolean {
  if (trustedOrigin === undefined) {
    return false;
  }
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      !parsed.username &&
      !parsed.password &&
      parsed.origin === trustedOrigin
    );
  } catch {
    return false;
  }
}

function customRouteReadinessOriginField(url: string) {
  try {
    return { customRouteReadinessOrigin: new URL(url).origin };
  } catch {
    return {};
  }
}

async function isCloudflareAccessDenial(response: Response): Promise<boolean> {
  if (
    response.status >= 300 &&
    response.status < 400 &&
    response.headers.get('location')?.includes('/cdn-cgi/access/')
  ) {
    return true;
  }
  if (response.status !== 403) {
    return false;
  }
  if (response.headers.get('cf-mitigated') === 'challenge') {
    return true;
  }
  try {
    return /(?:error\s+code:\s*)?1050\b/i.test(await response.text());
  } catch {
    return false;
  }
}

async function deployVersionPercentages(
  options: Pick<
    Parameters<typeof activateCloudflareVersion>[0],
    'runWrangler' | 'workerName' | 'preserveTriggers' | 'configPath'
  > & { bypassDeploymentChecks?: boolean },
  percentages: Array<string>,
  message: string,
): Promise<CloudflareCommandResult> {
  const metadata = parseCloudflareVersionMessage(message);
  if (
    (options.preserveTriggers || (metadata?.schema === 2 && metadata.triggerConfig.preserve)) &&
    options.configPath
  ) {
    return deployCloudflareVersionTraffic({
      ...options,
      configPath: options.configPath,
      percentages,
      message,
    });
  }
  return options.runWrangler(
    {
      type: 'versions.deploy',
      versions: versionPercentages(percentages),
      configPath: options.configPath,
      workerName: options.workerName,
      message,
      ...(options.bypassDeploymentChecks ? { bypassDeploymentChecks: true } : {}),
    },
    { capture: false },
  );
}

/** Change version traffic without synchronizing Worker settings from local config. */
export async function deployCloudflareVersionTraffic(options: {
  runWrangler: CloudflareCommandRunner;
  configPath: string;
  workerName: string;
  percentages: Array<string>;
  message: string;
  bypassDeploymentChecks?: boolean;
}): Promise<CloudflareCommandResult> {
  const config = pickWranglerTriggerContext(parseRootWranglerConfig(options.configPath));
  const directory = mkdtempSync(join(tmpdir(), 'void-version-traffic-'));
  const path = join(directory, 'wrangler.json');
  try {
    writeFileSync(path, JSON.stringify(config), { mode: 0o600 });
    return await options.runWrangler(
      {
        type: 'versions.deploy',
        versions: versionPercentages(options.percentages),
        configPath: path,
        workerName: options.workerName,
        message: options.message,
        ...(options.bypassDeploymentChecks ? { bypassDeploymentChecks: true } : {}),
      },
      { capture: false },
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

type PreviousVersionRestore = Readonly<{
  rollback: 'succeeded' | 'failed' | 'unavailable' | 'unsafe';
  restoredOlderSecrets?: true;
  /**
   * Version serving 100% after the attempt, from the restore command or the last status read;
   * null when that read failed or found no single owner. Absent when nothing was read.
   */
  activeVersionId?: string | null;
  triggersRestored?: 'yes' | 'no' | 'unknown';
}>;

/**
 * A deployment Void wrote. With `deploymentId`, only that exact deployment counts: another
 * deployment can have the same split. Leave it out only for traffic no one else can write,
 * such as a version this deploy just uploaded at 100%.
 */
type OwnedDeployment = {
  traffic: ReadonlyArray<ProductionVersionPercentage>;
  deploymentId?: string;
};

async function restorePreviousVersion(
  options: Pick<
    Parameters<typeof activateCloudflareVersion>[0],
    'configPath' | 'runWrangler' | 'verifyUploader' | 'workerName'
  >,
  previousVersionId: string | null,
  cause: string,
  expectedOwned: ReadonlyArray<OwnedDeployment>,
): Promise<PreviousVersionRestore> {
  if (!previousVersionId) {
    return { rollback: 'unavailable' };
  }
  if (!options.verifyUploader()) {
    return { rollback: 'unsafe' };
  }
  const readOwner = async () => {
    const owner = await readCurrentProductionVersion(options);
    return {
      owns:
        owner.kind === 'ok' &&
        expectedOwned.some(
          (expected) =>
            (expected.deploymentId === undefined || owner.deploymentId === expected.deploymentId) &&
            productionVersionPercentagesEqual(owner.versions, expected.traffic),
        ),
      activeVersionId: owner.kind === 'ok' ? owner.versionId : null,
    };
  };
  let owner = await readOwner();
  if (!owner.owns) {
    return { rollback: 'unsafe', activeVersionId: owner.activeVersionId };
  }
  const restore = (bypassDeploymentChecks: boolean) =>
    deployVersionPercentages(
      { ...options, bypassDeploymentChecks },
      [`${previousVersionId}@100`],
      `Void automatic rollback after ${cause}.`,
    );
  // A restore that did not exit cleanly may still have moved traffic (a killed child, or a lost
  // response after Cloudflare applied it), so read the owner again instead of reusing the
  // earlier read. A failed read reports the owner as unknown.
  const failed = async (): Promise<PreviousVersionRestore> => ({
    rollback: 'failed',
    activeVersionId: (await readOwner()).activeVersionId,
  });
  const result = await restore(false);
  // Cloudflare refuses to move traffic back to a version older than a secret
  // change (10220). When the failed version made that change, force the
  // restore, as Wrangler's rollback does. Check again first that Void still
  // owns traffic, so a deployment made by someone else is not overwritten.
  if (result.errorCode === CLOUDFLARE_SECRET_CHANGED_ERROR) {
    owner = await readOwner();
    if (!owner.owns) {
      return { rollback: 'unsafe', activeVersionId: owner.activeVersionId };
    }
    return isCleanCommandExit(await restore(true))
      ? { rollback: 'succeeded', restoredOlderSecrets: true, activeVersionId: previousVersionId }
      : await failed();
  }
  return isCleanCommandExit(result)
    ? { rollback: 'succeeded', activeVersionId: previousVersionId }
    : await failed();
}

function workersDevReadinessUrl(workerName: string, value: string | undefined): string | undefined {
  const subdomain = normalizeWorkersDevSubdomain(value);
  if (!subdomain || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(workerName)) {
    return undefined;
  }
  return `https://${workerName}.${subdomain}.workers.dev`;
}

function activationUrlFields(
  workerName: string,
  triggerConfig: CloudflareTriggerConfig,
  readinessUrl: string | undefined,
): Pick<Extract<CloudflareVersionActivation, { ok: true }>, 'previewUrl' | 'workersDevSubdomain'> {
  if (!readinessUrl) {
    return {};
  }
  return {
    previewUrl: publishedCloudflareUrl(workerName, triggerConfig, readinessUrl),
    ...workersDevSubdomainResult(readinessUrl),
  };
}

/** Resolve the stable URL that owns production traffic after triggers are published. */
function publishedCloudflareUrl(
  workerName: string,
  triggerConfig: CloudflareTriggerConfig,
  fallbackUrl: string,
): string {
  if (triggerConfig.workers_dev) {
    return (
      workersDevReadinessUrl(workerName, extractWorkersDevSubdomain(fallbackUrl)) ?? fallbackUrl
    );
  }
  return customRouteReadinessUrl(triggerConfig.routes) ?? fallbackUrl;
}

/** Normalize an account workers.dev subdomain supplied by config or the environment. */
export function normalizeWorkersDevSubdomain(value: string | undefined): string | undefined {
  const normalized = value
    ?.trim()
    .toLowerCase()
    .replace(/\.workers\.dev\/?$/, '');
  if (!normalized || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.fed)?$/.test(normalized)) {
    return undefined;
  }
  return normalized;
}

/** Extract the account subdomain from a Wrangler-reported workers.dev URL. */
export function extractWorkersDevSubdomain(url: string): string | undefined {
  try {
    const labels = new URL(url).hostname.toLowerCase().split('.');
    if (labels.at(-2) !== 'workers' || labels.at(-1) !== 'dev') {
      return undefined;
    }
    if (labels.length === 4) {
      return normalizeWorkersDevSubdomain(labels[1]);
    }
    if (labels.length === 5 && labels[2] === 'fed') {
      return normalizeWorkersDevSubdomain(`${labels[1]}.fed`);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function workersDevSubdomainResult(url: string): { workersDevSubdomain?: string } {
  const workersDevSubdomain = extractWorkersDevSubdomain(url);
  return workersDevSubdomain ? { workersDevSubdomain } : {};
}

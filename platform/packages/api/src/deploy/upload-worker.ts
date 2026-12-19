import {
  apiPath,
  CLOUDFLARE_API_BASE_URL,
  cloudflareWorkerMetadata,
} from '@void/deploy-cloudflare/api';
import type {
  CloudflareApiAnswer,
  CloudflareWorkerBinding,
  CloudflareWorkerScript,
} from '@void/deploy-cloudflare/api';
import { deadline } from '@void/deploy-core/async';
import { eq } from 'drizzle-orm';
import type { Context } from 'hono';
import { revokedAssetsPrefix } from '../asset-inventory.ts';
import {
  AssetDigestError,
  assetReadTimer,
  createAssetUploadSession,
  normalizeForCfAssetSession,
  uploadAssetBuckets,
  resolveAssetTypes,
} from '../assets.ts';
import type { AssetEntry, AssetManifestEntry } from '../assets.ts';
import { retryWithBackoff } from '../cf-api.ts';
import { platformCloudflareApi } from '../cloudflare-client.ts';
import { getProjectSecrets, upsertProjectSecret } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import type { InvocationBudget } from '../invocation-budget.ts';
import type { DeployLogger } from '../observability/logger.ts';
import { SYSTEM_ACTOR } from '../project-audit.ts';
import {
  BETTER_AUTH_SECRET_NAME,
  decryptProjectSecret,
  generateManagedAuthSecret,
  encryptProjectSecret,
} from '../project-secrets.ts';
import {
  prepareManagedDurableObjects,
  managedDurableObjectBindings,
  releasePackEntries,
  storeDurableObjectSnapshot,
  verifyManagedDurableObjectApplicationBindings,
} from '../provisioning/durable-objects.ts';
import { provisionBindings } from '../provisioning/provision.ts';
import type { WorkerBinding } from '../provisioning/provision.ts';
import {
  ReleasePackError,
  basePackModules,
  releasePackKey,
  storeReading,
  writeReleasePack,
} from '../provisioning/release-pack.ts';
import type { ReleasePackEntry, ReleasePackWriter } from '../provisioning/release-pack.ts';
import {
  provisionDeploymentSandboxController,
  sandboxControllerWorkerName,
} from '../provisioning/sandbox-controller.ts';
import type { DeploymentSandboxControllers } from '../provisioning/sandbox-controller.ts';
import { prepareManagedWorkflows } from '../provisioning/workflows.ts';
import { issueProjectProxyToken } from '../proxy-token-rotation.ts';
import { RESERVED_BINDING_NAMES } from '../reserved-bindings.ts';
import { ensureProjectUsagePolicy } from '../routing.ts';
import { deployments } from '../schema.ts';
import type { DeployManifest, DeployEvent, Deployment, Project } from '../types.ts';
import {
  WORKER_UPLOAD_READ_AHEAD,
  WORKER_UPLOAD_BUDGET_MS,
  WORKER_UPLOAD_IDLE_MS,
  durableSnapshotBudget,
  WORKER_UPLOAD_MIN_ATTEMPT_MS,
  WORKER_UPLOAD_RESPONSE_MS,
  WorkerModuleIntegrityError,
  readR2Bytes,
  uploadWatchdog,
  withKnownLength,
  workerUploadBody,
  workerUploadBudget,
} from '../worker-upload.ts';
import type {
  TrackedStream,
  UploadTimeout,
  UploadWatchdog,
  WorkerModule,
} from '../worker-upload.ts';
import { ASSET_PACK_MAX_BYTES, assetPackKey, readAssetPack, writeAssetPack } from './asset-pack.ts';
import {
  buildWebSocketUploadBindings,
  buildSandboxUploadBindings,
  buildLiveUploadBindings,
  buildDurableObjectUploadMigrations,
} from './durable-bindings.ts';
import { assertDeploymentCanProceed } from './guards.ts';
import { isCfAssetPlainText } from './migrations.ts';
import { rateLimitUploadBindings } from './rate-limits.ts';
import { StaticAssetDisappearedError, attachServingStoreMetadata } from './serving-assets.ts';
import {
  DEFAULT_TAIL_SERVICE_NAME,
  CF_RETRY,
  DEFAULT_WORKER_MAIN_MODULE,
  projectObservability,
} from './shared.ts';

const UNEXPECTED_UPLOAD_RESPONSE = 'worker upload returned an unexpected Cloudflare response';

function uploadTimeoutMessage(
  kind: UploadTimeout | undefined,
  watchdog: UploadWatchdog,
  runLimited: boolean,
): string {
  switch (kind) {
    case 'idle':
      switch (watchdog.stalledOn()) {
        case 'storage':
          return `The Worker upload stalled: no module bytes were read from storage for ${WORKER_UPLOAD_IDLE_MS / 1000} seconds. Deploy again.`;
        default:
          return `The Worker upload stalled: Cloudflare accepted no bytes for ${WORKER_UPLOAD_IDLE_MS / 1000} seconds. Deploy again.`;
      }
    case 'response':
      return `Cloudflare did not answer the Worker upload within ${WORKER_UPLOAD_RESPONSE_MS / 1000} seconds after receiving it. Deploy again.`;
    case 'deadline':
      return runLimited
        ? 'The deployment reached its time limit during the Worker upload. Deploy again.'
        : `The Worker upload did not finish within ${WORKER_UPLOAD_BUDGET_MS / 60_000} minutes. Deploy again.`;
    default:
      return 'The Worker upload timed out. Deploy again.';
  }
}

/** Where an upload attempt got to, for its log records. Counts and times only. */
function uploadFields(
  upload: TrackedStream & Readonly<{ length: number }>,
  watchdog: UploadWatchdog,
  attemptStart: number,
  budget: InvocationBudget,
) {
  const progress = upload.progress();
  const timeout = watchdog.fired() ?? null;
  return {
    timeout,
    // Not `phase`: the logger keeps that key for the deploy step.
    uploadPhase: progress.done ? 'response' : 'sending',
    ...(timeout === 'idle' ? { stalledOn: watchdog.stalledOn() } : {}),
    bytesSent: progress.bytes,
    bodyBytes: upload.length,
    modulesStarted: progress.sourcesStarted,
    modules: progress.sourcesTotal,
    sourceWaitMs: progress.sourceWaitMs,
    sendMs: progress.doneAt === undefined ? null : progress.doneAt - attemptStart,
    budgetRemainingMs: budget.remainingMs(),
  };
}

/** The pack of the live release, and its modules in pack order. */
type LiveReleasePack = Readonly<{
  deploymentId: string;
  key: string;
  entries: ReadonlyArray<ReleasePackEntry>;
}>;

/**
 * The live release's pack, as a base for this upload (design doc 0098). The
 * project row read at admission names the live release; a release that
 * changed since, or has no version 2 snapshot, only costs the base. Its
 * snapshot read gets at most `limitMs`, so the first attempt keeps its time.
 */
async function liveReleasePack(
  env: ApiEnv['Bindings'],
  projectId: string,
  project: Project,
  deploymentId: string,
  modules: ReadonlyArray<WorkerModule>,
  limitMs: number,
  logger: DeployLogger,
): Promise<LiveReleasePack | undefined> {
  const live = project.active_deployment_id;
  // Inline modules from older CLIs have no digest, so none can match the base.
  if (!live || live === deploymentId || !modules.some((module) => module.sha256 !== undefined)) {
    return undefined;
  }
  if (limitMs <= 0) {
    logger.warn('worker_upload', 'base_pack_skipped', {
      baseDeploymentId: live,
      err: 'No time is left to read the live release snapshot.',
    });
    return undefined;
  }
  using signal = deadline(limitMs, {
    reason: () => new DOMException('The live release snapshot read timed out.', 'TimeoutError'),
  });
  try {
    const entries = await releasePackEntries(env, projectId, live, signal);
    return entries && { deploymentId: live, key: releasePackKey(projectId, live), entries };
  } catch (error) {
    logger.warn('worker_upload', 'base_pack_skipped', {
      baseDeploymentId: live,
      err: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

/**
 * A provisioned binding in the upload model. Provisioning also records fields
 * Cloudflare does not take, such as a queue's ID for its consumer.
 */
function uploadBinding(binding: WorkerBinding): CloudflareWorkerBinding {
  const { name } = binding;
  const field = (value: string | undefined) => {
    if (value === undefined) {
      throw new Error(`Provisioned binding ${name} has no resource identifier.`);
    }
    return value;
  };
  switch (binding.type) {
    case 'd1':
      return { type: 'd1', name, id: field(binding.id) };
    case 'hyperdrive':
      return { type: 'hyperdrive', name, id: field(binding.id) };
    case 'kv_namespace':
      return { type: 'kv_namespace', name, namespace_id: field(binding.namespace_id) };
    case 'r2_bucket':
      return { type: 'r2_bucket', name, bucket_name: field(binding.bucket_name) };
    case 'queue':
      return { type: 'queue', name, queue_name: field(binding.queue_name) };
    case 'flagship':
      return { type: 'flagship', name, app_id: field(binding.app_id) };
    case 'artifacts':
      return { type: 'artifacts', name, namespace: field(binding.namespace) };
    case 'ai_search_namespace':
      return { type: 'ai_search_namespace', name, namespace: field(binding.namespace) };
    case 'vectorize':
      return { type: 'vectorize', name, index_name: field(binding.index_name) };
    case 'plain_text':
      return { type: 'plain_text', name, text: field(binding.text) };
    case 'service':
      return {
        type: 'service',
        name,
        service: field(binding.service),
        ...(binding.entrypoint ? { entrypoint: binding.entrypoint } : {}),
        ...(binding.props ? { props: binding.props } : {}),
      };
    default:
      return binding.type satisfies never;
  }
}

/** The Cloudflare error code of a rejected replay of a saved upload, if the body has one. */
function savedUploadReplayCode(body: string): number | undefined {
  let errors: unknown;
  try {
    errors = (JSON.parse(body) as { errors?: unknown } | null)?.errors;
  } catch {
    return undefined;
  }
  if (!Array.isArray(errors)) {
    return undefined;
  }
  for (const error of errors) {
    const code = (error as { code?: unknown } | null)?.code;
    // 100312: the assets completion token was used. 10079: the migration tag moved.
    if (code === 100_312 || code === 10_079) {
      return code;
    }
  }
  return undefined;
}

/** Whether the dispatch script exists and carries the uploaded migration tag. */
async function workerScriptSaved(
  apiToken: string,
  path: string,
  migrationTag: string | undefined,
): Promise<boolean> {
  try {
    const saved = await platformCloudflareApi(apiToken, { deadlineMs: 30_000 }).request<{
      script?: { migration_tag?: unknown } | null;
    } | null>('GET', path);
    const script = saved?.script;
    return !!script && (migrationTag === undefined || script.migration_tag === migrationTag);
  } catch {
    return false;
  }
}

export async function uploadDeploymentWorker(input: {
  currentStep: string;
  readonly markPhase: (next: string) => void;
  readonly manifest: DeployManifest;
  readonly emit: (event: DeployEvent) => void;
  readonly context: Context<ApiEnv>;
  readonly projectId: string;
  readonly project: Project;
  readonly deployment: Deployment;
  readonly assetCount: number;
  readonly deployedAssetCount: number;
  readonly dispatchNamespace: string;
  readonly workerName: string;
  readonly assetManifest: Record<string, AssetManifestEntry>;
  readonly logger: DeployLogger;
  readonly assetsByHash: Map<string, AssetEntry>;
  readonly incomingAssetManifest: Record<string, AssetManifestEntry>;
  wfpMirroredManifestDeploymentId: string | null;
  readonly workerFiles: ReadonlyArray<WorkerModule>;
  sandboxControllerAttempted: boolean;
  readonly owner: ApiEnv['Variables']['user'];
  workerUploadUrl: string | undefined;
  workerUploaded: boolean;
  /** What is left for the uploads of a queued deployment run; undefined outside one. */
  readonly budget: InvocationBudget | undefined;
}) {
  const {
    markPhase,
    manifest,
    emit,
    context,
    projectId,
    project,
    deployment,
    assetCount,
    deployedAssetCount,
    dispatchNamespace,
    workerName,
    assetManifest,
    logger,
    assetsByHash,
    incomingAssetManifest,
    workerFiles,
    owner,
  } = input;

  input.currentStep = 'provisioning';
  markPhase('provisioning');

  const bindingLabels: Array<string> = [];
  for (const name of manifest.bindings.d1 ?? []) {
    bindingLabels.push(`d1:${name}`);
  }
  for (const name of manifest.bindings.kv ?? []) {
    bindingLabels.push(`kv:${name}`);
  }
  for (const name of manifest.bindings.r2 ?? []) {
    bindingLabels.push(`r2:${name}`);
  }
  for (const queue of manifest.queues ?? []) {
    bindingLabels.push(`queue:${queue.name}`);
  }
  if (bindingLabels.length > 0) {
    emit({ event: 'provisioning', bindings: bindingLabels });
  }

  // Recorded before the upload: this deployment's Worker does not exist until
  // the upload creates it holding this token, and only a rotation changes it.
  const proxyToken = await issueProjectProxyToken(
    context.get('db'),
    context.env.JWT_SECRET,
    projectId,
  );
  await context
    .get('db')
    .update(deployments)
    .set({ proxy_token_gen: proxyToken.gen })
    .where(eq(deployments.id, deployment.id));
  if (manifest.bindings.browser) {
    await ensureProjectUsagePolicy(context.env.USAGE_COUNTER, project, owner);
  }
  const workerBindings = await provisionBindings(
    context.get('db'),
    context.env.CF_ACCOUNT_ID,
    context.env.CF_API_TOKEN,
    projectId,
    manifest,
    context.env.VOID_PROXY_SERVICE ?? 'void-proxy',
    {
      projectSlug: project.slug,
      proxyToken: proxyToken.token,
      emailSenderDomain: context.env.EMAIL_SENDER_DOMAIN,
      storageLocationHint: context.env.R2_LOCATION_HINT,
      deploymentId: deployment.id,
    },
  );
  await assertDeploymentCanProceed(context.get('db'), deployment.id, projectId);

  if (bindingLabels.length > 0) {
    emit({ event: 'provisioning_done' });
  }

  if (typeof manifest.vars?.[BETTER_AUTH_SECRET_NAME] === 'string') {
    throw new Error(
      `${BETTER_AUTH_SECRET_NAME} must be configured via project secrets, not manifest.vars`,
    );
  }

  let projectSecretRows = await getProjectSecrets(context.get('db'), projectId);
  if (manifest.auth) {
    const existingAuthSecret = projectSecretRows.find(
      (row) => row.name === BETTER_AUTH_SECRET_NAME,
    );
    if (!existingAuthSecret) {
      const managedSecret = generateManagedAuthSecret();
      const encrypted = await encryptProjectSecret(
        context.env,
        projectId,
        BETTER_AUTH_SECRET_NAME,
        managedSecret,
      );
      await upsertProjectSecret(context.get('db'), {
        projectId,
        name: BETTER_AUTH_SECRET_NAME,
        ciphertext: encrypted.ciphertext,
        iv: encrypted.iv,
        keyVersion: encrypted.keyVersion,
        managedReason: 'auth-default',
        // The platform generates this secret; no user chose its value.
        actor: SYSTEM_ACTOR,
      });
      projectSecretRows = await getProjectSecrets(context.get('db'), projectId);
    }
  }
  const secretBindings = await Promise.all(
    projectSecretRows.map(async (row) => ({
      type: 'secret_text' as const,
      name: row.name,
      text: await decryptProjectSecret(context.env, projectId, row),
    })),
  );

  let completionJwt: string | undefined;
  if (assetCount > 0) {
    input.currentStep = 'asset_upload';
    markPhase('asset_upload');
    const session = await createAssetUploadSession(
      context.env.CF_ACCOUNT_ID,
      context.env.CF_API_TOKEN,
      dispatchNamespace,
      workerName,
      // Strip extras (e.g. v2 `blake3`/`md5`) at the CF API boundary —
      // CF documents only `{ hash, size }` and may strictly validate.
      normalizeForCfAssetSession(assetManifest),
    );
    logger.info('asset_upload', 'session_created', {
      manifestEntries: Object.keys(assetManifest).length,
      manifestBytes: Object.values(assetManifest).reduce((sum, entry) => sum + entry.size, 0),
      requestedHashes: session.buckets.flat().length,
      buckets: session.buckets.length,
      blobsAvailable: assetsByHash.size,
    });

    // Every declared asset was verified in scoped R2 before provisioning.
    // Read only the bytes Cloudflare actually requests, as the upload reaches
    // each bucket; the cachebuster already has its deploy-local bytes in
    // assetsByHash.
    const hashesNeedingBytes = Array.from(new Set(session.buckets.flat())).filter(
      (hash) => !assetsByHash.has(hash),
    );
    const typeOf = resolveAssetTypes(incomingAssetManifest, hashesNeedingBytes);
    // Keep the requested bytes in one object, and read those the live
    // release kept from its own (design doc 0099).
    const sizes = new Map(
      Object.values(incomingAssetManifest).map((entry) => [entry.hash, entry.size]),
    );
    const packKey = assetPackKey(projectId, deployment.id);
    const pack = writeAssetPack(
      context.env.STATIC_ASSETS_R2,
      packKey,
      hashesNeedingBytes.map((hash) => [hash, sizes.get(hash) ?? 0]),
    );
    const baseId = project.active_deployment_id;
    const baseKey =
      baseId && baseId !== deployment.id ? assetPackKey(projectId, baseId) : undefined;
    let base: ReturnType<typeof readAssetPack> | undefined;
    const fromPack = new Set<string>();
    const readTimer = assetReadTimer();
    const readStoredAsset = async (hash: string, signal: AbortSignal): Promise<Uint8Array> => {
      const bytes = await readR2Bytes(
        context.env.STATIC_ASSETS_R2,
        `assets/${projectId}/${hash}`,
        signal,
      );
      if (!bytes) {
        throw new StaticAssetDisappearedError([hash]);
      }
      return bytes;
    };
    const loadAsset = async (hash: string, signal: AbortSignal) => {
      const local = assetsByHash.get(hash);
      if (local) {
        return local;
      }
      base ??= baseKey
        ? readAssetPack(context.env.STATIC_ASSETS_R2, baseKey)
        : Promise.resolve({ fallback: 'missing' as const });
      const read = await base;
      const basePack = 'slices' in read ? read : undefined;
      const slice = basePack?.slices.get(hash);
      if (slice) {
        fromPack.add(hash);
      }
      const bytes = slice ?? (await readTimer.time(readStoredAsset(hash, signal)));
      // The base pack and the copies the new pack holds share one budget.
      pack?.add(hash, bytes, !fromPack.has(hash), ASSET_PACK_MAX_BYTES - (basePack?.size ?? 0));
      return { bytes, ...typeOf(hash) };
    };
    // Every byte was pre-uploaded direct-to-R2 by the CLI, so none are new
    // to this request.
    emit({
      event: 'asset_upload',
      total: deployedAssetCount,
      new: 0,
      cached: deployedAssetCount,
    });

    try {
      completionJwt = await uploadAssetBuckets(
        context.env.CF_ACCOUNT_ID,
        session.jwt,
        session.buckets,
        loadAsset,
        { readTimer },
      );
    } catch (error) {
      if (error instanceof AssetDigestError) {
        // Remove the bad copy, so the next deploy reads or uploads it again.
        // A store object is marked first: the live deployment may still list
        // it, and preflight must ask for it again.
        const bad = (fromPack.has(error.hash) && baseKey) || `assets/${projectId}/${error.hash}`;
        try {
          if (bad !== baseKey) {
            await context.env.STATIC_ASSETS_R2.put(
              `${revokedAssetsPrefix(projectId)}${error.hash}`,
              '',
            );
          }
          await context.env.STATIC_ASSETS_R2.delete(bad);
        } catch (removal) {
          // The next deploy finds the same bytes and removes them again.
          throw new Error(`${error.message} Removing it from storage failed. Deploy again.`, {
            cause: removal,
          });
        }
        throw new Error(`${error.message} It was removed from storage. Deploy again.`, {
          cause: error,
        });
      }
      throw error;
    } finally {
      pack?.end();
      const read = await base;
      logger.info('asset_upload', 'asset_pack', {
        baseDeploymentId: baseKey ? baseId : null,
        packHits: fromPack.size,
        packFallback: read && 'fallback' in read ? read.fallback : null,
        packWritten: pack !== undefined,
      });
      // Drop the base pack before the Worker upload.
      base = undefined;
    }
    // Cloudflare holds the requested asset bytes now. Keep only the
    // deploy-local cache buster, which a Durable Object snapshot stores, so
    // asset bytes are not held through the Worker upload.
    const deployLocalHashes = new Set(
      Object.entries(assetManifest)
        .filter(([path]) => path.startsWith('/.void-deploy/'))
        .map(([, entry]) => entry.hash),
    );
    for (const hash of assetsByHash.keys()) {
      if (!deployLocalHashes.has(hash)) {
        assetsByHash.delete(hash);
      }
    }
    await assertDeploymentCanProceed(context.get('db'), deployment.id, projectId);
    logger.info('asset_upload', 'upload_complete', {
      hasCompletionJwt: completionJwt !== undefined,
    });
    emit({ event: 'asset_upload_done' });

    // Mirror serving manifest. Direct-to-R2 already lands assets
    // in our R2; we just need to write the per-deploy serving
    // manifest so dispatch's WfP fallback can read them when CF's
    // asset store returns the dedupe-poisoning stub.
    const servingManifest = Object.fromEntries(
      Object.entries(assetManifest)
        .filter(([path]) => !path.startsWith('/.void-deploy/'))
        .map(([path, entry]) => [path, `!${entry.hash}`]),
    );
    const persistedAssetManifest = attachServingStoreMetadata(assetManifest, servingManifest, true);
    // Persist exact placement before the serving manifest/ready marker.
    // GC protects every nonterminal row with asset_hashes, and recovery
    // can reconstruct a lagging KV manifest without probing 5,000 keys.
    await context
      .get('db')
      .update(deployments)
      .set({ asset_hashes: JSON.stringify(persistedAssetManifest) })
      .where(eq(deployments.id, deployment.id));
    await context.env.ROUTING.put(`manifest:${deployment.id}`, JSON.stringify(servingManifest));
    input.wfpMirroredManifestDeploymentId = deployment.id;
  }

  input.currentStep = 'worker_upload';
  markPhase('worker_upload');
  emit({ event: 'worker_upload', modules: workerFiles.length });

  // Reserved-name set lives in `../reserved-bindings.ts` so the secrets
  // route can reject before persisting; see the invariant test there.
  const userVarNames = Object.keys(manifest.vars ?? {});
  const userSecretNames = secretBindings.map((s) => s.name);
  // Vars and secrets share metadata.bindings with platform bindings. Reject
  // reserved names before Cloudflare rejects the duplicate binding. The secrets
  // route rejects these at PUT time, but older stored rows can still reach here.
  const reserved = [
    ...userVarNames.filter((n) => RESERVED_BINDING_NAMES.has(n)).map((n) => `vars.${n}`),
    ...userSecretNames.filter((n) => RESERVED_BINDING_NAMES.has(n)).map((n) => `secret.${n}`),
  ];
  if (reserved.length > 0) {
    throw new Error(`reserved binding names: ${reserved.join(', ')}`);
  }
  const secretNames = new Set(userSecretNames);
  // A secret with a resource binding's name (for example `BROWSER`) would be a
  // duplicate binding that Cloudflare rejects with a less actionable error.
  const applicationBindings = [
    ...workerBindings.map((binding) => binding.name),
    ...(manifest.workflows ?? []).map((binding) => binding.bindingName),
    ...(manifest.bindings.versionMetadata ? [manifest.bindings.versionMetadata] : []),
    ...(manifest.bindings.rateLimits ?? []).map((binding) => binding.name),
    ...(manifest.bindings.analyticsEngine ?? []).map((binding) => binding.name),
    ...(manifest.bindings.media ? [manifest.bindings.media] : []),
    ...(manifest.bindings.workerLoaders ?? []).map((binding) => binding.name),
  ];
  const shadowedBindings = applicationBindings.filter((name) => secretNames.has(name));
  if (shadowedBindings.length > 0) {
    throw new Error(
      `project secrets use binding names: ${shadowedBindings.join(', ')}. Remove or rename these project secrets, then deploy again.`,
    );
  }
  const collisions = userVarNames.filter((n) => secretNames.has(n));
  if (collisions.length > 0) {
    logger.warn('worker_upload', 'var_secret_collisions', { collisions });
  }
  const plainTextBindings = Object.entries(manifest.vars ?? {})
    .filter(([name]) => !secretNames.has(name))
    .map(([name, text]) => ({
      type: 'plain_text' as const,
      name,
      text,
    }));
  const durableObjects = await prepareManagedDurableObjects(
    context.env,
    context.get('db'),
    projectId,
    deployment.id,
    manifest,
  );
  if (durableObjects) {
    manifest.durableObjects = durableObjects;
    await context
      .get('db')
      .update(deployments)
      .set({ manifest: JSON.stringify(manifest) })
      .where(eq(deployments.id, deployment.id));
  }
  const workflowBindings = await prepareManagedWorkflows(
    context.env,
    context.get('db'),
    projectId,
    deployment.id,
    manifest.workflows ?? [],
    input.budget?.endsAt,
  );
  const customDurableBindings = managedDurableObjectBindings(manifest);
  const websocketBindings = buildWebSocketUploadBindings(manifest.websocket);
  let sandboxControllers: DeploymentSandboxControllers | undefined;
  if (manifest.sandbox) {
    input.currentStep = 'sandbox_container';
    markPhase('sandbox_container');
    input.sandboxControllerAttempted = true;
    sandboxControllers = await provisionDeploymentSandboxController({
      accountId: context.env.CF_ACCOUNT_ID,
      apiToken: context.env.CF_API_TOKEN,
      apiService: context.env.SANDBOX_CONTROL_SERVICE ?? 'void-api',
      counters: context.env.SANDBOX_CONCURRENCY_COUNTER,
      db: context.get('db'),
      projectId,
      deploymentId: deployment.id,
      userId: owner.id,
      slug: project.slug,
      sandbox: manifest.sandbox,
    });
    // Authority and cleanup find the controller a deployment uses here.
    manifest.sandbox = {
      ...manifest.sandbox,
      runtime: {
        protocol: manifest.sandbox.runtime?.protocol ?? 2,
        controller: sandboxControllers.deployment,
      },
    };
    await context
      .get('db')
      .update(deployments)
      .set({ manifest: JSON.stringify(manifest) })
      .where(eq(deployments.id, deployment.id));
    await assertDeploymentCanProceed(context.get('db'), deployment.id, projectId);
  }
  const sandboxBindings = buildSandboxUploadBindings(
    manifest.sandbox,
    sandboxControllers && sandboxControllerWorkerName(projectId, sandboxControllers.deployment),
  );
  const liveBindings = buildLiveUploadBindings(manifest.live);
  // No per-project `send_email` binding is uploaded. The framework's
  // `sendEmail()` POSTs MIME + recipients to `__VOID_PROXY/email/send`;
  // the proxy holds the account-level send_email binding and enforces
  // the per-project verified-destination policy through SQL admission. See
  // `meta/design-docs/0078-email-cf-native.md` and `packages/proxy/src/email.ts`.
  const allBindings: Array<CloudflareWorkerBinding> = [
    ...plainTextBindings,
    ...secretBindings,
    ...workerBindings.map(uploadBinding),
    ...workflowBindings,
    ...websocketBindings,
    ...customDurableBindings.map((binding) => ({
      type: 'durable_object_namespace' as const,
      name: binding.name,
      namespace_id: String(binding.namespace_id),
    })),
    ...sandboxBindings,
    ...liveBindings,
    ...(completionJwt ? [{ name: 'ASSETS', type: 'assets' as const }] : []),
    ...(manifest.bindings.versionMetadata
      ? [{ name: manifest.bindings.versionMetadata, type: 'version_metadata' as const }]
      : []),
    ...rateLimitUploadBindings(projectId, manifest.bindings.rateLimits),
    // Cloudflare creates a dataset on its first write and can't delete one, so nothing is stored
    // or cleaned up. The project's ID keeps it apart from other projects' and the platform's own.
    ...(manifest.bindings.analyticsEngine ?? []).map(({ name, dataset }) => ({
      type: 'analytics_engine' as const,
      name,
      dataset: `${projectId}_${dataset}`,
    })),
    // Takes only the video the app sends and stores nothing, so projects can share the binding.
    ...(manifest.bindings.media ? [{ type: 'media' as const, name: manifest.bindings.media }] : []),
    // Cloudflare keeps loaded Workers apart by the script that loads them, so projects that use
    // the same ID never share one.
    ...(manifest.bindings.workerLoaders ?? []).map(({ name }) => ({
      type: 'worker_loader' as const,
      name,
    })),
  ];

  if (!manifest.compatibilityDate) {
    logger.warn('worker_upload', 'missing_compatibility_date');
  }
  const assetConfig = manifest.assetConfig ?? { not_found_handling: 'none' };
  const durableObjectMigrations = buildDurableObjectUploadMigrations(
    manifest.websocket?.migrations,
    manifest.live?.migrations,
  );
  const tailServiceName = context.env.TAIL_SERVICE_NAME ?? DEFAULT_TAIL_SERVICE_NAME;
  const script: CloudflareWorkerScript = {
    mainModule: manifest.workerMain ?? DEFAULT_WORKER_MAIN_MODULE,
    compatibilityDate: manifest.compatibilityDate ?? '2026-02-12',
    compatibilityFlags: manifest.compatibilityFlags ?? ['nodejs_compat'],
    bindings: allBindings,
    ...(durableObjectMigrations ? { migrations: durableObjectMigrations } : {}),
    ...(completionJwt ? { assets: { jwt: completionJwt, config: assetConfig } } : {}),
    observability: projectObservability(context.env),
    tailConsumers: [{ service: tailServiceName }],
    ...(manifest.placement ? { placement: manifest.placement } : {}),
  };
  const metadata = cloudflareWorkerMetadata(script);
  if (manifest.durableObjects?.bindings.length) {
    const tenantSandboxNames = new Set(sandboxBindings.map((binding) => binding.name));
    const customNames = new Set(customDurableBindings.map((binding) => binding.name));
    for (const name of customNames) {
      if (allBindings.filter((binding) => binding.name === name).length !== 1) {
        throw new Error('Custom Durable Object binding collides with another application binding.');
      }
    }
    // The snapshot copies every module before the upload starts. Without its
    // own limit, a bundle of many modules held the step for longer than the run.
    const snapshotBudget = durableSnapshotBudget(input.budget);
    emit({ event: 'snapshot', modules: workerFiles.length });
    await storeDurableObjectSnapshot(
      context.env,
      context.get('db'),
      projectId,
      deployment.id,
      {
        ...metadata,
        // Custom Durable Object hosts serve the live app once they move, which
        // is before cutover rebinds a candidate's Worker to the project's
        // controller, so they bind the project's controller from the start.
        bindings: [
          ...allBindings.filter((binding) => !tenantSandboxNames.has(binding.name)),
          ...buildSandboxUploadBindings(
            manifest.sandbox,
            sandboxControllers &&
              sandboxControllerWorkerName(projectId, sandboxControllers.project),
          ),
        ],
        assetManifest,
        appWorker: workerName,
        logProject: `user-${project.slug}`,
        customClasses: Object.fromEntries(
          manifest.durableObjects.bindings.map((binding) => [
            binding.bindingName,
            binding.className,
          ]),
        ),
      },
      workerFiles,
      assetsByHash,
      snapshotBudget,
    );
    emit({ event: 'snapshot_done' });
  }

  const workerUploadPath = apiPath`/accounts/${context.env.CF_ACCOUNT_ID}/workers/dispatch/namespaces/${dispatchNamespace}/scripts/${workerName}`;
  input.workerUploadUrl = `${CLOUDFLARE_API_BASE_URL}${workerUploadPath}`;
  const maxAttempts = CF_RETRY.maxRetries + 1;
  // Set once an attempt fails after Cloudflare may already have saved it.
  let maybeSaved = false;
  // A replay only rewrites this deployment's own script: the name is unique
  // per deployment. Every attempt sends the same body, so a saved script with
  // the uploaded migration tag is this upload.
  const savedDespiteFailure = async (fields: Record<string, unknown>) => {
    const saved = await workerScriptSaved(
      context.env.CF_API_TOKEN,
      workerUploadPath,
      durableObjectMigrations?.new_tag,
    );
    if (saved) {
      logger.warn('worker_upload', 'saved_despite_failure', fields);
    }
    return saved;
  };
  // Cloudflare sets no subrequest time limit. An attempt is cut when it stops
  // moving (WORKER_UPLOAD_IDLE_MS, WORKER_UPLOAD_RESPONSE_MS) and retried like
  // a network error; all attempts together share WORKER_UPLOAD_BUDGET_MS, cut
  // short by the end of a queued deployment run. Another attempt starts only
  // when at least WORKER_UPLOAD_MIN_ATTEMPT_MS is left after its backoff.
  const budget = workerUploadBudget(input.budget);
  const runLimited = budget.endsAt === input.budget?.endsAt;
  // How long an attempt that reads the live release pack may send its body,
  // so that one attempt from the store still fits.
  const baseCutoff = budget.share(budget.remainingMs() - WORKER_UPLOAD_MIN_ATTEMPT_MS);
  // A release with custom Durable Objects also keeps its modules in one pack,
  // so each host replay takes one read (design doc 0098). Attempts write it
  // until one stores it. The pack is only a cache: a write that fails or
  // stalls drops it without failing the attempt.
  const writesPack = !!manifest.durableObjects?.bindings.length;
  const packLength = workerFiles.reduce((sum, module) => sum + module.size, 0);
  let packStored = false;
  // A redeploy reads the modules it shares with the live release from that
  // release's pack, in one read. The pack is a cache: when it differs or
  // stalls, the attempt runs again without it.
  // Its snapshot read must leave the first attempt WORKER_UPLOAD_MIN_ATTEMPT_MS.
  let liveBase = writesPack
    ? await liveReleasePack(
        context.env,
        projectId,
        project,
        deployment.id,
        workerFiles,
        Math.min(WORKER_UPLOAD_IDLE_MS, baseCutoff.remainingMs()),
        logger,
      )
    : undefined;
  const uploadAttempt = async (attempt: number, base: LiveReleasePack | undefined) => {
    const attemptStart = Date.now();
    // A streamed body is sent once, so each attempt reopens the modules.
    const pack: ReleasePackWriter | undefined =
      writesPack && !packStored
        ? writeReleasePack(
            context.env.STATIC_ASSETS_R2,
            releasePackKey(projectId, deployment.id),
            packLength,
          )
        : undefined;
    const baseProgress = { reading: false };
    const reading = base
      ? basePackModules(
          context.env.STATIC_ASSETS_R2,
          base.key,
          base.entries,
          workerFiles,
          baseProgress,
        )
      : storeReading(workerFiles);
    const upload = workerUploadBody(metadata, reading.modules, WORKER_UPLOAD_READ_AHEAD, pack);
    // An attempt that reads the base ends early enough to leave one attempt
    // from the store: a pack that dribbles keeps the idle timer quiet. Once
    // the body has ended the pack is fully read, so the attempt may wait for
    // Cloudflare's answer until the budget ends.
    const usesBase = base !== undefined && reading.reused > 0;
    const sendingBase = () => usesBase && !upload.progress().done;
    const watchdog = uploadWatchdog(upload.progress, {
      idleMs: WORKER_UPLOAD_IDLE_MS,
      responseMs: WORKER_UPLOAD_RESPONSE_MS,
      deadline: budget.signal,
      sendBy: usesBase ? baseCutoff.signal : undefined,
    });
    // No retry once the attempts so far leave too little budget for another.
    const isFinal = () =>
      attempt === CF_RETRY.maxRetries ||
      watchdog.fired() === 'deadline' ||
      budget.remainingMs() < WORKER_UPLOAD_MIN_ATTEMPT_MS + CF_RETRY.delayMs * 2 ** attempt;
    // Set when Cloudflare's answer arrives, so a body that drops still has its status.
    let cfStatus: number | undefined;
    let cfResponse: CloudflareApiAnswer;
    let cfBody: string;
    // The fields of a transport failure this attempt hands to a retry.
    let retried: Record<string, unknown> | undefined;
    // The request and its response body are retried together: a connection
    // that drops while the body is read fails like one that drops earlier.
    try {
      // The watchdog bounds the request and its answer, so the client adds no deadline.
      cfResponse = await platformCloudflareApi(context.env.CF_API_TOKEN).requestAnswer(
        'PUT',
        workerUploadPath,
        {
          rawBody: {
            body: withKnownLength(upload.stream, upload.length),
            contentType: upload.contentType,
          },
          signal: watchdog.signal,
          deadlineMs: Number.POSITIVE_INFINITY,
          inspectResponse: (response) => {
            cfStatus = response.status;
            return response;
          },
        },
      );
      cfBody = new TextDecoder().decode(cfResponse.body);
    } catch (error) {
      const failure = upload.failure();
      // A base pack slice that fails, or a stall while the base is read, stops
      // the body before its closing boundary, so Cloudflare saved nothing. It
      // is not the release's problem: the caller runs the attempt again without it.
      // The base cutoff ends the attempt the same way, wherever it was.
      if (
        usesBase &&
        (failure instanceof ReleasePackError ||
          (watchdog.fired() === 'deadline' && sendingBase()) ||
          (watchdog.fired() === 'idle' &&
            watchdog.stalledOn() === 'storage' &&
            baseProgress.reading))
      ) {
        const packFailure =
          failure instanceof ReleasePackError
            ? failure
            : new ReleasePackError(
                watchdog.fired() === 'deadline'
                  ? 'The upload from the live release pack reached its cutoff.'
                  : 'The live release pack stopped providing bytes.',
                false,
                { cause: error },
              );
        logger.warn('worker_upload', 'base_pack_failed', {
          attempt,
          baseDeploymentId: base.deploymentId,
          corrupt: packFailure.corrupt,
          err: packFailure.message,
          ...uploadFields(upload, watchdog, attemptStart, budget),
        });
        throw packFailure;
      }
      // A module that fails its size or digest check stops the body before
      // its closing boundary. Report that, not the transport error it causes,
      // and never retry it: the same bytes fail every attempt.
      if (failure instanceof WorkerModuleIntegrityError) {
        throw failure;
      }
      const timeout = watchdog.fired();
      const timedOut =
        timeout !== undefined || (error as { name?: unknown } | null)?.name === 'TimeoutError';
      const cause = failure ?? error;
      const fields = {
        attempt,
        maxAttempts,
        latencyMs: Date.now() - attemptStart,
        code: timedOut ? 'timeout' : 'transport',
        status: cfStatus,
        err: cause instanceof Error ? cause.message : String(cause),
        ...uploadFields(upload, watchdog, attemptStart, budget),
      };
      // A 4xx stays final even when its body drops, unless it replays an
      // upload that was saved. Any other failure is retried.
      if (cfStatus !== undefined && !isOkStatus(cfStatus) && cfStatus < 500) {
        if (maybeSaved && (await savedDespiteFailure(fields))) {
          return true;
        }
        throw new Error(`worker upload failed (HTTP ${cfStatus})`, { cause: error });
      }
      if (isFinal()) {
        // This attempt or an earlier one may have been saved.
        if (await savedDespiteFailure(fields)) {
          return true;
        }
        // The watchdog also covers the module reads that feed the body.
        throw (
          failure ??
          (timedOut
            ? new Error(uploadTimeoutMessage(timeout, watchdog, runLimited), { cause: error })
            : error)
        );
      }
      maybeSaved = true;
      // Logged once the pack write settles, below, so it says whether it stored.
      retried = fields;
      return undefined;
    } finally {
      // Frees the storage reads of a failed attempt before the backoff.
      upload.release();
      const fallback = reading.fallback();
      if (base && fallback) {
        // The matched modules read the store: the base pack is gone, has
        // another size than its snapshot lists, or could not be opened.
        logger.warn('worker_upload', 'base_pack_unused', {
          attempt,
          baseDeploymentId: base.deploymentId,
          reason: fallback,
        });
      }
      // A body that ended stored the pack, whatever Cloudflare answered.
      // The body has closed or aborted the copy by now, so the pack takes at
      // most RELEASE_PACK_IDLE_MS more.
      if (pack) {
        packStored = await pack.stored();
      }
      watchdog.dispose();
      if (retried) {
        logger.warn('worker_upload', 'attempt_failed', {
          ...retried,
          ...(writesPack && { packStored }),
        });
      }
    }

    if (!isOkStatus(cfResponse.status)) {
      const fields = {
        attempt,
        maxAttempts,
        latencyMs: Date.now() - attemptStart,
        status: cfResponse.status,
        bodyPreview: cfBody.slice(0, 500),
        ...(writesPack && { packStored }),
        ...uploadFields(upload, watchdog, attemptStart, budget),
      };
      // Only 5xx is retried. A 429 stays final: the install shares one API
      // token, and Cloudflare blocks it for minutes once it hits the limit.
      if (cfResponse.status >= 500 && !isFinal()) {
        maybeSaved = true;
        logger.warn('worker_upload', 'attempt_failed', fields);
        return undefined;
      }
      // A replay of a saved upload fails: the assets completion token is
      // single-use and the migration tag has already moved. A 5xx here ends
      // the last attempt, which may itself have been saved.
      const code = maybeSaved ? savedUploadReplayCode(cfBody) : undefined;
      if (
        (cfResponse.status >= 500 || code !== undefined) &&
        (await savedDespiteFailure({ ...fields, cfCode: code }))
      ) {
        return true;
      }
      logger.error('worker_upload', 'attempt_failed', new Error(cfBody), fields);
      throw new Error(`worker upload failed: ${cfBody}`);
    }

    if (isCfAssetPlainText(cfBody)) {
      // Cloudflare accepted the request, so it may have saved the script.
      maybeSaved = true;
      logger.warn('worker_upload', 'attempt_failed', {
        attempt,
        maxAttempts,
        latencyMs: Date.now() - attemptStart,
        code: 'cf_plain_text',
        bodyPreview: cfBody.slice(0, 100),
        ...uploadFields(upload, watchdog, attemptStart, budget),
      });
      if (isFinal()) {
        throw new Error(UNEXPECTED_UPLOAD_RESPONSE);
      }
      return undefined;
    }
    const progress = upload.progress();
    logger.info('worker_upload', 'attempt_done', {
      attempt,
      latencyMs: Date.now() - attemptStart,
      bodyBytes: upload.length,
      modules: progress.sourcesTotal,
      sendMs: progress.doneAt === undefined ? null : progress.doneAt - attemptStart,
      sourceWaitMs: progress.sourceWaitMs,
      responseMs: progress.doneAt === undefined ? null : Date.now() - progress.doneAt,
      ...(writesPack ? { packStored } : {}),
      // Modules the base pack gave; the others read the store.
      ...(base ? { baseModules: reading.served() } : {}),
    });
    return true;
  };
  await retryWithBackoff(
    async (attempt) => {
      // A base attempt needs time before its cutoff.
      if (liveBase && baseCutoff.signal.aborted) {
        liveBase = undefined;
      }
      if (liveBase) {
        try {
          return await uploadAttempt(attempt, liveBase);
        } catch (error) {
          if (!(error instanceof ReleasePackError)) {
            throw error;
          }
          // Bytes that differ from the live release's own snapshot prove the
          // pack wrong for every reader; a stall or read error proves nothing.
          // The delete is not awaited: the attempt from the store needs the time.
          if (error.corrupt) {
            void context.env.STATIC_ASSETS_R2.delete(liveBase.key).catch(() => {});
          }
          liveBase = undefined;
        }
      }
      return uploadAttempt(attempt, undefined);
    },
    {
      ...CF_RETRY,
      errorMessage: UNEXPECTED_UPLOAD_RESPONSE,
    },
  );
  input.workerUploaded = true;
  await verifyManagedDurableObjectApplicationBindings(context.env, workerName, manifest, {
    budget: input.budget,
  });

  await assertDeploymentCanProceed(context.get('db'), deployment.id, projectId);

  emit({ event: 'worker_upload_done' });
  return { workerBindings, assetConfig };
}

function isOkStatus(status: number): boolean {
  return status >= 200 && status < 300;
}

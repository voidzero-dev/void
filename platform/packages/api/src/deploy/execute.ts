import {
  DEFAULT_SANDBOX_INSTANCE_TYPE,
  DEPLOY_ASSET_LIMIT,
  FLAGS_BINDING,
  MIGRATION_CLASSIFIER_VERSION,
  validateManifestShape,
  isSandboxPlatformImage,
  isWorkerManifestWithFlags,
  sandboxSizeLimitError,
} from '@void/deploy-core';
import type { PlatformCapabilityName } from '@void/platform';
import { and, eq, sql as drizzleSql } from 'drizzle-orm';
import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { apiError, apiErrorSentence } from '../api-error.ts';
import type { ApiErrorCode } from '../api-error.ts';
import { appCallProjectIds, AppCallProjectError, withAppCallProjects } from '../app-calls.ts';
import { bindDeploymentSegments, findAssetLocations } from '../asset-segments/store.ts';
import { paginatedR2Delete } from '../assets.ts';
import type { AssetManifestEntry } from '../assets.ts';
import { verifyOAuthDeployment, OAuthError } from '../auth/oauth.ts';
import { capabilityUnavailable, getPlatformCapabilities } from '../capabilities.ts';
import {
  getProject,
  getDeployment,
  createDeployment,
  updateDeploymentStatus,
  releaseDeploymentCompensation,
  markDeploymentCompensationRetryable,
  updateProjectType,
  getActiveDeployment,
  beginDeploymentCompensation,
  getProjectResources,
  holdsDeploymentCompensation,
  listProjectSecretNames,
  setActiveDeployment,
  markDeploymentRetained,
  getBuild,
  ACTIVE_BUILD_STATUSES,
} from '../db.ts';
import type { Tx } from '../db.ts';
import {
  assertDeploymentExecutionAuthority,
  deploymentInputModule,
  deploymentInputPrefix,
  deploymentReceiptResponse,
  dispatchDeploymentOperation,
  findDeploymentOperation,
  getDeploymentOperation,
  inlineDeploymentInput,
  installationDeploymentAdmissionClosed,
  prepareDeploymentInput,
  recordUploadedDeploymentInput,
  uploadedDeploymentInput,
  uploadedWorkerInputProblem,
} from '../deployment-execution.ts';
import {
  getSharedEmailRecipientReadiness,
  reconcileSharedEmailRecipient,
} from '../email/shared-recipient-service.ts';
import type { ApiEnv } from '../env.ts';
import type { InvocationBudget } from '../invocation-budget.ts';
import { checkCliVersionOrRespond } from '../middleware/cli-version.ts';
import { databaseRestoreUnsettled, settleDatabaseRestore } from '../migrations/database-restore.ts';
import { createDeployLogger } from '../observability/logger.ts';
import type { DeployLogger } from '../observability/logger.ts';
import {
  resolvePlan,
  resolvePlanLimits,
  resourceLimitError,
  workflowScheduleLimitError,
} from '../plans.ts';
import { ProjectAccessDeniedError, projectAccessErrorResponse } from '../project-access.ts';
import { ProjectRequiresNormalizationError, requireNormalizedProject } from '../project-state.ts';
import { inspectProjectSubdomains, projectDomainChangedMessage } from '../project-subdomains.ts';
import type { ProjectSubdomainPlacement } from '../project-subdomains.ts';
import {
  DurableObjectHostsNotInPlaceError,
  finishAfterHostMoves,
  moveDurableObjectHosts,
} from '../provisioning/durable-objects.ts';
import { assertManagedSandboxEntitlement } from '../provisioning/sandbox-controller.ts';
import { requestRotationIfReplacingUntrustedCode } from '../proxy-token-rotation.ts';
import { projectDeleting } from '../routes/project-access.ts';
import { deploymentOperations } from '../schema.ts';
import { enqueueSecurityScanInTx, finishSecurityScanEnqueue } from '../security/enqueue.ts';
import type { SecurityScanEnqueued } from '../security/enqueue.ts';
import { recheckPublicRequestBestEffort } from '../security/public-gate-flow.ts';
import type { DeployManifest, Deployment, Project } from '../types.ts';
import {
  missingWorkerModules,
  workerModuleKey,
  writeWorkerModuleIndex,
} from '../worker-modules.ts';
import { blobWorkerModule } from '../worker-upload.ts';
import type { WorkerModule } from '../worker-upload.ts';
import { zeroTrustNotReadyMessage } from '../zero-trust/errors.ts';
import { markUnusedProjectSubdomains } from '../zero-trust/project.ts';
import { resolveProjectZeroTrustRouting } from '../zero-trust/routing.ts';
import {
  PROJECT_DELETING_ERROR_MESSAGE,
  ConcurrentDeployError,
  assertBoundBuildStillActive,
  SUPERSEDED_BUILD_ERROR_MESSAGE,
  UnsettledDatabaseRestoreError,
} from './guards.ts';
import { runDeploymentPipeline } from './pipeline.ts';
import { prerenderLimitError } from './prerender.ts';
import {
  requireActiveDeployAccess,
  cutoverIntentKey,
  cutoverReadyKey,
  cutoverCompensatedKey,
  parseCutoverMarker,
  resolvePersistedDeploymentType,
  databaseTimestampMs,
  CUTOVER_RECOVERY_STALE_MS,
  hostRestoreBudget,
  replayDeploymentCutover,
  publishRecentAssetDeployments,
  clearProjectExternalState,
} from './recovery.ts';
import type { CutoverMarker } from './recovery.ts';
import {
  assertPersistedDeploymentServingAssetsExist,
  StaticAssetDisappearedError,
} from './serving-assets.ts';
import {
  MAX_JSON_DEPLOY_BODY_BYTES,
  HEX_32_REGEX,
  decodeBase64ToBytes,
  MAX_WORKER_FILE_BYTES,
  moduleContentType,
  workerFilesError,
  workerInputProblem,
} from './shared.ts';
import type { WorkerInput } from './shared.ts';

const WORKER_UPLOAD_CLAIMED_MESSAGE =
  'this Worker upload belongs to another deployment; run the deploy again';

/** Admission failures thrown out of the claim transaction, with the code each answers. */
const ADMISSION_CONFLICTS = {
  'deployment admission closed for platform maintenance': {
    code: 'deployment_admission_closed',
    message: 'Deployments are paused for platform maintenance. Retry the deploy later.',
  },
  'deployment idempotency key was reused for different input': {
    code: 'idempotency_key_reused',
    message:
      'This deployment idempotency key was already used for a different deploy. Run the deploy again.',
  },
  [WORKER_UPLOAD_CLAIMED_MESSAGE]: {
    code: 'worker_upload_claimed',
    message: 'This Worker upload belongs to another deployment. Run the deploy again.',
  },
} as const;

export const WRONG_PROJECT_CREDENTIAL_MESSAGE =
  'This deploy credential belongs to a different project. Use a credential issued for the project you want to deploy.';

/** Prose from validators shared with other callers, as a sentence for an error message. */
/**
 * A refused deploy request. Its body keeps `event: 'error'`, which deploy
 * responses carried before they had codes.
 */
function deployRejected<
  const Code extends string,
  Status extends ContentfulStatusCode,
  const Extra extends Record<string, unknown> = Record<never, never>,
>(
  context: Context,
  status: Status,
  code: Code & ApiErrorCode<Code>,
  message: string,
  extra?: Extra,
) {
  return apiError<Context, Code, Status, Extra & { event: 'error' }>(
    context,
    status,
    code,
    message,
    {
      ...(extra as Extra),
      event: 'error',
    },
  );
}

/**
 * An abandoned cutover this admission claimed to take over: its hosts move to
 * `target` outside the lock before the next admission transaction promotes
 * the cutover (`promote`) or compensates it.
 */
type AdmissionTakeover = Readonly<{
  deploymentId: string;
  /** The compensation claim, checked by `holdsDeploymentCompensation`. */
  claim: string;
  promote: boolean;
  target: Deployment | null;
  /** The time its host moves may take. */
  hostMoves: InvocationBudget;
  /** The intent marker the claiming admission wrote, which later ones reuse. */
  marker: CutoverMarker;
}>;

/** Manifest bindings that a platform must enable, with the capability that does. */
const BINDING_CAPABILITIES = [
  ['images', 'images'],
  ['artifacts', 'artifacts'],
  ['aiSearch', 'aiSearch'],
  ['workersAi', 'ai'],
  ['analyticsEngine', 'analyticsEngine'],
  ['media', 'media'],
  ['workerLoaders', 'dynamicWorkers'],
  ['vectorize', 'vectorize'],
  ['pipeline', 'pipelines'],
] as const satisfies ReadonlyArray<
  readonly [keyof DeployManifest['bindings'], PlatformCapabilityName]
>;

/**
 * JSON-mode (manifest-only) deploy handler — direct-to-R2 asset upload flow.
 *
 * Operates on a JSON request body. The CLI uploads asset bytes directly
 * to R2 via presigned PUTs (issued by the `/deploy/upload-urls` endpoint)
 * BEFORE calling this handler, so the request body carries only:
 *   - `manifest` (DeployManifest, must declare `assetManifestVersion: 2`)
 *   - `assetManifest` (path → { blake3, md5, size })
 *   - `source`, `commit`, `repositoryUrl`, `commitUrl`, `gitRef`, `preflight`
 *   - for WfP deploys, either `workerInput` (the id and module list of a
 *     Worker upload the CLI made through `/deploy/worker-upload-urls`) or,
 *     from older CLIs and connected apps, `workerFiles` (base64-encoded
 *     module bytes). Static-only deploys send neither.
 *
 * The bytes for declared assets MUST already be in `STATIC_ASSETS_R2` under
 * `assets/${projectId}/${blake3}`; the deploy verifies them before it
 * proceeds and fails on a missing hash.
 *
 * For static deploys, every asset's serving-manifest entry is `!{hash}` —
 * direct-to-R2 always lands in R2. For WfP deploys, asset bytes are fetched
 * back from `STATIC_ASSETS_R2` to populate the in-memory `assetsByHash` map
 * that `uploadAssetBuckets` consumes — server-internal R2-to-CF traffic
 * bypasses the user's request pipe, which is the whole point of the
 * direct-to-R2 flow.
 */
export async function handleManifestOnlyDeploy(context: Context<ApiEnv>): Promise<Response> {
  // `projectAccess('deploy')` runs before this handler on every route that mounts it.
  const access = context.get('projectAccess');
  const projectId = access.project.id;
  const startedAt = Date.now();
  let project = access.project;
  // Scoped deploy tokens (aud:'deploy') are pinned to a single project. Reject
  // any attempt to use one against a different project. Full api tokens leave
  // deployScope unset and skip this guard.
  const deployScope = context.get('deployScope');
  if (deployScope && deployScope !== projectId) {
    return apiError(context, 403, 'forbidden', WRONG_PROJECT_CREDENTIAL_MESSAGE);
  }
  // A scoped deploy token may carry the build it was minted for. Reject it once
  // that build is no longer active (e.g. superseded/cancelled by a newer push or
  // run), so a stale runner can't deploy an older commit after being superseded.
  // Tokens without a build claim (full-API tokens, CI credential tokens) skip this.
  const deployBuild = context.get('deployBuild');
  if (deployBuild) {
    const build = await getBuild(context.get('db'), deployBuild);
    if (!build || !ACTIVE_BUILD_STATUSES.includes(build.status)) {
      return apiError(
        context,
        403,
        'forbidden',
        'This build is no longer active. Start a new build to deploy the current version.',
      );
    }
  }
  if (project.status === 'deleting') {
    return projectDeleting(
      context,
      410,
      'Wait for deletion to finish before creating a replacement.',
    );
  }
  // CLI version gate runs AFTER project authz so a stale CLI hitting a
  // missing/foreign/deleting project still gets the more specific
  // 404/403/410 first. The multipart sniff inside the helper is
  // header-only — it does not read the request body, so calling it
  // here does not interfere with the streaming JSON parse below.
  const versionReject = checkCliVersionOrRespond(context);
  if (versionReject) {
    return versionReject;
  }
  try {
    await requireNormalizedProject(context.get('db'), project);
  } catch (error) {
    if (error instanceof ProjectRequiresNormalizationError) {
      return apiError(context, 409, error.code, error.message);
    }
    throw error;
  }
  const cliVersion = context.req.header('x-void-cli-version') ?? null;

  const actor = context.get('user');

  const logger: DeployLogger = createDeployLogger({
    projectId,
    projectSlug: project.slug,
    userId: actor.id,
    branch: null,
  });

  // Parse + validate the JSON body BEFORE the precheck-and-claim transaction.
  // A malformed body should not consume the project's active-deploy slot —
  // the JSON body can be validated up-front and rejected without ever
  // inserting a placeholder row.
  //
  // Stream the body through a counting TransformStream and let
  // `Response.json()` parse it incrementally. Buffering, decoding, and
  // JSON.parse-ing a body that can reach 64 MiB would hold several copies of
  // it at once; native parsing retains only the parsed object.
  if (!context.req.raw.body) {
    return apiError(context, 400, 'invalid_request', 'Send a JSON request body.');
  }
  let totalBytes = 0;
  let overflowed = false;
  const limited = context.req.raw.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        totalBytes += chunk.byteLength;
        if (totalBytes > MAX_JSON_DEPLOY_BODY_BYTES) {
          overflowed = true;
          controller.error(new Error('body too large'));
          return;
        }
        controller.enqueue(chunk);
      },
    }),
  );
  let parsedBody: unknown;
  try {
    parsedBody = await new Response(limited, {
      headers: { 'Content-Type': 'application/json' },
    }).json();
  } catch (err) {
    if (overflowed) {
      return apiError(
        context,
        413,
        'request_body_too_large',
        `The request body is larger than ${MAX_JSON_DEPLOY_BODY_BYTES} bytes: the Worker modules, including source maps, are too large to send inside the deploy request. Upgrade the void CLI; current versions upload Worker modules to storage directly.`,
      );
    }
    return apiError(
      context,
      400,
      'invalid_json',
      `The request body is not valid JSON (${err instanceof Error ? err.message : String(err)}).`,
    );
  }
  if (
    parsedBody === null ||
    parsedBody === undefined ||
    typeof parsedBody !== 'object' ||
    Array.isArray(parsedBody)
  ) {
    return apiError(context, 400, 'invalid_request', 'The request body must be a JSON object.');
  }
  const body = parsedBody as Record<string, unknown>;

  // Manifest validation. `validateManifestShape` is the canonical source of
  // truth for what's accepted; the `assetManifestVersion === 2` check below
  // requires the v2 wire shape (blake3 + md5 + size per asset) that
  // direct-to-R2 deploys depend on.
  if (
    body.manifest === null ||
    body.manifest === undefined ||
    typeof body.manifest !== 'object' ||
    Array.isArray(body.manifest)
  ) {
    return deployRejected(
      context,
      400,
      'invalid_manifest',
      'The manifest is required and must be an object.',
    );
  }
  const shapeError = validateManifestShape(body.manifest);
  if (shapeError) {
    return deployRejected(context, 400, 'invalid_manifest', apiErrorSentence(shapeError));
  }
  const incomingManifest = body.manifest as DeployManifest;
  const prerenderError = prerenderLimitError(incomingManifest);
  if (prerenderError) {
    return deployRejected(context, 400, 'prerender_limit_exceeded', prerenderError);
  }
  if (incomingManifest.workflows?.length) {
    const scheduleError = workflowScheduleLimitError(
      incomingManifest.workflows,
      await resolvePlanLimits(context.get('db'), access.owner.plan),
    );
    if (scheduleError) {
      return deployRejected(context, 400, 'workflow_schedule_limit_exceeded', scheduleError);
    }
  }
  if (
    context.get('oauthApproval') &&
    !context.env.DEPLOYMENTS_QUEUE &&
    !context.get('deploymentExecution')
  ) {
    return deployRejected(
      context,
      503,
      'deployment_queue_unavailable',
      'Connected app publishing requires the platform deployment Queue.',
    );
  }
  const oauthApproval = context.get('oauthApproval');
  if (oauthApproval && !context.get('deploymentExecution')) {
    // The approved artifact digest commits to inline `workerFiles` bytes, so
    // an uploaded `workerInput` could not be checked against it.
    if (body.workerInput !== undefined) {
      return deployRejected(
        context,
        403,
        'inline_worker_files_required',
        'Connected app publishes must send Worker modules in workerFiles.',
      );
    }
    try {
      await verifyOAuthDeployment(
        context.get('db'),
        oauthApproval,
        projectId,
        context.req.header('x-void-deploy-idempotency-key'),
        body,
        context.get('companyIdentity'),
      );
    } catch (error) {
      return deployRejected(
        context,
        error instanceof OAuthError ? error.status : 403,
        'publish_approval_invalid',
        apiErrorSentence(error instanceof Error ? error.message : 'Publish approval is invalid.'),
      );
    }
  }
  // Stored deployment manifests remain readable without this contract. Only
  // new SQLite builds that run migrations must include their verified plan.
  const migrations = incomingManifest.migrations;
  if (
    migrations &&
    migrations.pending > 0 &&
    (migrations.dialect === 'sqlite' || migrations.dialect === undefined) &&
    (migrations.protocolVersion !== 2 ||
      migrations.classifierVersion !== MIGRATION_CLASSIFIER_VERSION ||
      !/^sha256:[a-f0-9]{64}$/.test(migrations.migrationListHash ?? '') ||
      (migrations.stability !== 'stable' && migrations.stability !== 'legacy'))
  ) {
    return deployRejected(
      context,
      400,
      'void_runtime_outdated',
      'SQLite migrations require an updated Void runtime. Upgrade void, rebuild the app, and deploy again.',
    );
  }
  if (
    incomingManifest.emailProtocolVersion === 1 &&
    getPlatformCapabilities(context.env).email &&
    context.env.EMAIL_SENDER_DOMAIN
  ) {
    await reconcileSharedEmailRecipient(
      context.get('db'),
      context.env,
      projectId,
      incomingManifest,
    );
    // Only the slug gates a deploy: an alias rule that fails must not block
    // a deploy that would pass without the alias, which cannot be removed.
    const readiness = await getSharedEmailRecipientReadiness(
      context.get('db'),
      context.env,
      projectId,
      false,
      project.slug,
    );
    if (readiness?.status !== 'ready') {
      return deployRejected(
        context,
        409,
        'shared_email_recipient_not_ready',
        apiErrorSentence(
          readiness?.reason ??
            'Shared email recipient routing is not ready; ask a platform administrator to reconcile shared email',
        ),
      );
    }
  }
  if (incomingManifest.durableObjects?.runtime !== undefined) {
    return deployRejected(
      context,
      400,
      'reserved_manifest_field',
      'The durableObjects.runtime field is reserved for the platform.',
    );
  }

  if (incomingManifest.sandbox && incomingManifest.sandbox.controllerProtocol !== 2) {
    return deployRejected(
      context,
      400,
      'void_runtime_outdated',
      'Managed Sandboxes require an updated Void runtime. Upgrade void, rebuild the app, and deploy again.',
    );
  }
  if (incomingManifest.sandbox && !isSandboxPlatformImage(incomingManifest.sandbox.image)) {
    return deployRejected(
      context,
      400,
      'invalid_sandbox_configuration',
      'Sandbox requires a digest-pinned Cloudflare registry image.',
    );
  }
  if (incomingManifest.sandbox && 'runtime' in incomingManifest.sandbox) {
    return deployRejected(
      context,
      400,
      'reserved_manifest_field',
      'The sandbox.runtime field is reserved for the platform.',
    );
  }
  if (incomingManifest.sandbox && !getPlatformCapabilities(context.env).sandbox) {
    return capabilityUnavailable(context, 'sandbox');
  }
  // Reject before any paid or slow work (Sandbox controllers, uploads,
  // migrations) when routing could not carry this project's protection yet.
  // The cutover fence repeats this check with the authoritative lock.
  try {
    await resolveProjectZeroTrustRouting(context.get('db'), projectId);
  } catch (error) {
    const message = zeroTrustNotReadyMessage(error);
    if (!message) {
      throw error;
    }
    return deployRejected(context, 409, 'zero_trust_not_ready', message);
  }
  if (incomingManifest.sandbox) {
    try {
      await assertManagedSandboxEntitlement(context.env.CF_ACCOUNT_ID, context.env.CF_API_TOKEN);
    } catch (error) {
      return deployRejected(
        context,
        403,
        'containers_access_unverified',
        error instanceof Error
          ? error.message
          : 'Cloudflare Containers access could not be verified.',
      );
    }
  }
  if (incomingManifest.assetManifestVersion !== 2) {
    return deployRejected(
      context,
      400,
      'asset_manifest_version_unsupported',
      'Deploys require assetManifestVersion 2. Upgrade the void CLI.',
    );
  }

  // Validate the v2 asset manifest. Each entry MUST carry a 32-hex blake3
  // (storage key), 32-hex md5 (R2 PUT integrity check), and a non-negative
  // integer size. We translate the v2 entries into the v1 shape
  // (`{ hash: blake3, size }`) the rest of the pipeline expects — this
  // keeps the existing dedupe / retention / serving-manifest code paths
  // unchanged. The md5 isn't carried into the persisted manifest because
  // BLAKE3 is the storage-key identifier and md5 is purely a write-time
  // R2 integrity primitive.
  if (
    body.assetManifest === null ||
    body.assetManifest === undefined ||
    typeof body.assetManifest !== 'object' ||
    Array.isArray(body.assetManifest)
  ) {
    return deployRejected(
      context,
      400,
      'invalid_asset_manifest',
      'The assetManifest is required and must be an object.',
    );
  }
  const rawAssetManifest = body.assetManifest as Record<string, unknown>;
  const assetEntries = Object.entries(rawAssetManifest);
  if (assetEntries.length > DEPLOY_ASSET_LIMIT) {
    return deployRejected(
      context,
      400,
      'too_many_assets',
      `The assetManifest has ${assetEntries.length} entries, over the limit of ${DEPLOY_ASSET_LIMIT} per deploy.`,
    );
  }
  const incomingAssetManifest: Record<string, AssetManifestEntry> = {};
  for (const [path, raw] of assetEntries) {
    if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
      return deployRejected(
        context,
        400,
        'invalid_asset_manifest',
        `Invalid assetManifest entry for ${path}: it must be an object.`,
      );
    }
    const entry = raw as Record<string, unknown>;
    if (typeof entry.blake3 !== 'string' || !HEX_32_REGEX.test(entry.blake3)) {
      return deployRejected(
        context,
        400,
        'invalid_asset_manifest',
        `Invalid assetManifest entry for ${path}: blake3 must be 32 lowercase hex characters.`,
      );
    }
    if (typeof entry.md5 !== 'string' || !HEX_32_REGEX.test(entry.md5)) {
      return deployRejected(
        context,
        400,
        'invalid_asset_manifest',
        `Invalid assetManifest entry for ${path}: md5 must be 32 lowercase hex characters.`,
      );
    }
    if (typeof entry.size !== 'number' || !Number.isInteger(entry.size) || entry.size < 0) {
      return deployRejected(
        context,
        400,
        'invalid_asset_manifest',
        `Invalid assetManifest entry for ${path}: size must be a non-negative integer.`,
      );
    }
    incomingAssetManifest[path] = { hash: entry.blake3, size: entry.size };
  }

  // Optional metadata fields.
  const source = typeof body.source === 'string' ? body.source : null;
  const commit = typeof body.commit === 'string' ? body.commit : null;
  const repositoryUrl = typeof body.repositoryUrl === 'string' ? body.repositoryUrl : null;
  const commitUrl = typeof body.commitUrl === 'string' ? body.commitUrl : null;
  const gitRef = typeof body.gitRef === 'string' ? body.gitRef : null;

  // Worker modules arrive one of two ways. Current CLIs upload them to R2
  // first and send `workerInput` (names, sizes, and digests). Older CLIs and
  // connected apps send base64 `workerFiles` keyed by relative path, each
  // capped at MAX_WORKER_FILE_BYTES (32 MiB). Neither means a static-only
  // deploy. The Queue executor passes the modules of the admitted input.
  const execution = context.get('deploymentExecution');
  const workerFiles: Array<WorkerModule> = execution?.workerFiles ?? [];
  // Decoded inline modules, which durable admission stages in R2.
  const inlineFiles: Array<{ name: string; content: Blob }> = [];
  let workerInput: WorkerInput | null = null;
  if (!execution && body.workerFiles !== undefined && body.workerInput !== undefined) {
    return deployRejected(
      context,
      400,
      'invalid_worker_input',
      'Send Worker modules in workerInput or workerFiles, not both.',
    );
  }
  if (!execution && body.workerInput !== undefined) {
    const problem = workerInputProblem(body.workerInput);
    if (problem) {
      return deployRejected(
        context,
        problem.status,
        problem.error ?? 'invalid_worker_input',
        problem.error ? problem.message : `Invalid Worker input: ${problem.message}.`,
      );
    }
    workerInput = body.workerInput as WorkerInput;
  }
  // Keys derive from the authenticated project and the validated upload id,
  // so a request can only name objects under its own project's prefix.
  const uploadPrefix = workerInput ? deploymentInputPrefix(projectId, workerInput.id) : null;
  // A store upload names content-addressed objects the CLI found or put in
  // this project's module store (design doc 0097).
  const storeInput = workerInput?.store === true;
  const uploadedModules = (workerInput?.modules ?? []).map((module, index) => ({
    name: module.name,
    key: storeInput ? workerModuleKey(projectId, module.sha256) : `${uploadPrefix}${index}`,
    digest: module.sha256,
    type: moduleContentType(module.name),
    size: module.size,
  }));
  for (const module of uploadedModules) {
    workerFiles.push(deploymentInputModule(context.env.STATIC_ASSETS_R2, module, module.size));
  }
  if (!execution && body.workerFiles !== undefined) {
    if (
      body.workerFiles === null ||
      body.workerFiles === undefined ||
      typeof body.workerFiles !== 'object' ||
      Array.isArray(body.workerFiles)
    ) {
      return deployRejected(
        context,
        400,
        'invalid_worker_files',
        'The workerFiles field must be an object that maps relative paths to base64.',
      );
    }
    // Decode each base64 module and `delete` its source string from the
    // parsed body before the next entry so V8 can reclaim it. A near-cap
    // module's base64 string is ~86 MiB as UTF-16; holding every source string
    // for the whole loop can push the isolate past 128 MiB on a single 32 MiB
    // module. `decodeBase64ToBytes` avoids a second intermediate string where
    // the runtime supports it.
    const workerFilesMap = body.workerFiles as Record<string, unknown>;
    for (const filePath of Object.keys(workerFilesMap)) {
      const raw = workerFilesMap[filePath];
      if (typeof raw !== 'string') {
        return deployRejected(
          context,
          400,
          'invalid_worker_files',
          `The workerFiles entry for ${filePath} must be a base64-encoded string.`,
        );
      }
      let decoded: Uint8Array;
      try {
        decoded = decodeBase64ToBytes(raw);
      } catch (err) {
        return deployRejected(
          context,
          400,
          'invalid_worker_files',
          `The workerFiles entry for ${filePath} is not valid base64 (${err instanceof Error ? err.message : String(err)}).`,
        );
      }
      // Release the source string back to GC now that the bytes are
      // materialized — see the block comment above.
      delete workerFilesMap[filePath];
      if (decoded.byteLength > MAX_WORKER_FILE_BYTES) {
        return deployRejected(
          context,
          413,
          'worker_file_too_large',
          `The workerFiles entry for ${filePath} is larger than ${MAX_WORKER_FILE_BYTES} bytes.`,
        );
      }
      // Hand the bytes directly to a `Blob` so we never name the
      // `Uint8Array` past this scope — keeps per-iteration memory residency
      // bounded by one decoded module at a time.
      const content = new Blob([decoded as BlobPart], {
        type: moduleContentType(filePath),
      });
      inlineFiles.push({ name: filePath, content });
      workerFiles.push(blobWorkerModule(filePath, content));
    }
  }
  const hasWorkerFiles = workerFiles.length > 0;
  const usesFlags = isWorkerManifestWithFlags(incomingManifest);
  if (usesFlags) {
    if (!hasWorkerFiles) {
      return deployRejected(
        context,
        400,
        'worker_required',
        'Feature flags require a Worker deployment.',
      );
    }
    if (!getPlatformCapabilities(context.env).flagship) {
      return capabilityUnavailable(context, 'flagship');
    }
  }
  for (const [binding, capability] of BINDING_CAPABILITIES) {
    if (
      incomingManifest.bindings[binding] !== undefined &&
      !getPlatformCapabilities(context.env)[capability]
    ) {
      return capabilityUnavailable(context, capability);
    }
  }

  // Reject worker files for static manifest types. Without this check a
  // malformed CLI could send `workerFiles` for a `'spa'` / `'static'`
  // manifest and end up deploying a WfP worker, breaking the project type
  // invariants. Done BEFORE placeholder insert so a rejected request
  // doesn't leave a phantom row to reap.
  if (hasWorkerFiles && (incomingManifest.type === 'spa' || incomingManifest.type === 'static')) {
    return deployRejected(
      context,
      400,
      'worker_not_allowed',
      'Worker modules are not allowed when manifest.type is spa or static.',
    );
  }

  // Module names become multipart part names in the Cloudflare upload. This
  // also covers modules restored from a staged deployment input.
  if (incomingManifest.durableObjects?.bindings.length && workerFiles.length === 0) {
    return deployRejected(
      context,
      400,
      'worker_required',
      'Durable Objects require a Worker deployment.',
    );
  }
  const workerFilesProblem = workerFilesError(
    workerFiles.map(({ name }) => name),
    incomingManifest.workerMain,
  );
  if (workerFilesProblem) {
    return deployRejected(
      context,
      400,
      'invalid_worker_files',
      `Invalid Worker modules: ${workerFilesProblem}.`,
    );
  }
  const durable = !execution && context.env.DEPLOYMENTS_QUEUE !== undefined;
  const idempotencyKey = context.req.header('x-void-deploy-idempotency-key') ?? crypto.randomUUID();
  if (durable && !/^[A-Za-z0-9_-]{1,128}$/.test(idempotencyKey)) {
    return apiError(
      context,
      400,
      'invalid_idempotency_key',
      'The deployment idempotency key must be 1 to 128 letters, digits, hyphens or underscores.',
    );
  }
  const inputOptions = {
    appType: incomingManifest.type,
    credentialId: context.get('deployCredential'),
    oauthApproval: context.get('oauthApproval'),
  };
  const uploadedInput =
    durable && uploadPrefix !== null
      ? await uploadedDeploymentInput(uploadPrefix, body, uploadedModules, inputOptions)
      : null;
  // The original sources stay in the store with the deployment; the input digest leaves them out.
  const originalSources = storeInput ? workerInput?.originalSources : undefined;
  const storeObjects = [
    ...(workerInput?.modules ?? []),
    ...(originalSources ? [originalSources] : []),
  ];
  if (uploadedInput && originalSources) {
    uploadedInput.input.originalSources = {
      key: workerModuleKey(projectId, originalSources.sha256),
      digest: originalSources.sha256,
      size: originalSources.size,
    };
  }
  if (uploadedInput || (durable && incomingManifest.subdomains)) {
    // A retry of an admitted deploy gets its receipt even after the
    // operation's input cleanup deleted the upload. The precheck below
    // rejects the same key with different input.
    const existing = await findDeploymentOperation(
      context.get('db'),
      projectId,
      actor.id,
      idempotencyKey,
    );
    if (existing) {
      // Static and inline Worker retries can match before any certificate read or R2 write.
      const input =
        uploadedInput ?? (await inlineDeploymentInput(projectId, body, inlineFiles, inputOptions));
      if (existing.input_digest === input.digest && existing.build_id === (deployBuild ?? null)) {
        return deploymentReceiptResponse(context.get('db'), existing.id);
      }
    }
  }
  // Admission decides. The queued run checks protection again under the cutover lock.
  let certificateWarning = execution?.operation.payload.certificateWarning;
  let inspectedSubdomains: ProjectSubdomainPlacement | undefined;
  if (incomingManifest.subdomains && !execution) {
    const inspected = await inspectProjectSubdomains(context.env, context.get('db'), project);
    if ('refusal' in inspected) {
      const { status, code, message } = inspected.refusal;
      return deployRejected(context, status, code, message);
    }
    certificateWarning = inspected.certificateWarning;
    inspectedSubdomains = inspected.placement;
  }
  if (workerInput && uploadPrefix !== null && !storeInput) {
    const uploadProblem = await uploadedWorkerInputProblem(
      context.env.STATIC_ASSETS_R2,
      uploadPrefix,
      workerInput.modules,
    );
    if (uploadProblem) {
      return deployRejected(context, 400, 'worker_input_upload_incomplete', uploadProblem);
    }
  }

  // Pre-validation done — now run the atomic precheck-and-claim
  // transaction. FOR UPDATE on the project row, 10-minute stale-deploy
  // reaper, placeholder insert. Once the placeholder row exists, every
  // later failure must route through the catch / finally below to avoid
  // leaving it stranded in `pending`.
  const stagingStartedAt = Date.now();
  const stagedInput = !durable
    ? null
    : uploadedInput
      ? await recordUploadedDeploymentInput(
          context.env.STATIC_ASSETS_R2,
          uploadedInput,
          incomingManifest.type,
        )
      : await prepareDeploymentInput(
          context.env.STATIC_ASSETS_R2,
          projectId,
          body,
          inlineFiles,
          inputOptions,
        );
  const cutoverOwnerId = execution?.operation.owner_id ?? crypto.randomUUID();
  let precheckResult:
    | {
        deployment: Awaited<ReturnType<typeof createDeployment>>;
        currentLiveDeployment: Awaited<ReturnType<typeof getDeployment>>;
        project: Project;
        owner: typeof access.owner;
        reconciledMarkerKeys?: ReadonlyArray<string>;
      }
    | { receipt: string }
    | { canceling: string }
    | { projectDomainChanged: string }
    | { conflictingFlagSecret: string }
    | { recoveryFailed: string }
    | {
        planLimit: Readonly<{
          field: 'limits.cpuMs' | 'limits.subRequests';
          requested: number;
          maximum: number;
        }>;
      }
    | { sandboxSizeLimit: string }
    | { resourceLimit: string }
    | { appCallProject: AppCallProjectError }
    | { missingWorkerModules: ReadonlyArray<string> };
  // The manifest with the project IDs its `apps` and `callers` name, resolved once under the
  // project lock; the deployment stores it, and nothing looks the slugs up again (record 0105).
  let manifestWithAppCallProjects = incomingManifest;
  // Set only inside the admission transaction; read only after it commits.
  let recoveredSecurityScan: SecurityScanEnqueued | null = null;
  let recoveredDeploymentId: string | null = null;
  let replacedDeploymentId: string | null = null;
  // A takeover of an abandoned cutover in a project with Durable Objects
  // is claimed in one admission transaction, its hosts move outside
  // the lock, and the next transaction finishes it.
  let takeover: AdmissionTakeover | undefined;
  // Whether this admission is the takeover's last try to find its hosts in
  // place; before it, one not in place sends them back to the mover.
  let lastHostAttempt = false;
  const transactionStartedAt = Date.now();
  try {
    const admission = async (tx: Tx) => {
      recoveredSecurityScan = null;
      recoveredDeploymentId = null;
      if (
        durable &&
        (await installationDeploymentAdmissionClosed(tx, context.env.PLATFORM_INSTALLATION_ID))
      ) {
        throw new Error('deployment admission closed for platform maintenance');
      }
      await tx.execute(drizzleSql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
      const lockedProject = await getProject(tx, projectId);
      if (!lockedProject || lockedProject.status === 'deleting') {
        throw new Error(PROJECT_DELETING_ERROR_MESSAGE);
      }
      const lockedAccess = await requireActiveDeployAccess(tx, projectId, actor.id);
      // Before anything that may have changed since the deploy was accepted, such as its limits or
      // the projects it names: a retry gets the receipt of the deploy it already made.
      if (stagedInput) {
        const existing = await findDeploymentOperation(tx, projectId, actor.id, idempotencyKey);
        if (existing) {
          if (
            existing.input_digest !== stagedInput.digest ||
            existing.build_id !== (deployBuild ?? null)
          ) {
            throw new Error('deployment idempotency key was reused for different input');
          }
          return { receipt: existing.id } as const;
        }
      }
      if (usesFlags) {
        const secrets = await listProjectSecretNames(tx, projectId);
        const collision = secrets.find(({ name }) => name === FLAGS_BINDING);
        if (collision) {
          return { conflictingFlagSecret: collision.name } as const;
        }
      }
      const { limits: planLimits, sandboxMaxInstanceType } = await resolvePlan(
        tx,
        lockedAccess.owner.plan,
      );
      if (incomingManifest.sandbox) {
        const sandboxSizeLimit = sandboxSizeLimitError(
          incomingManifest.sandbox.instanceType ?? DEFAULT_SANDBOX_INSTANCE_TYPE,
          sandboxMaxInstanceType,
        );
        if (sandboxSizeLimit) {
          return { sandboxSizeLimit } as const;
        }
      }
      // A plan value of 0 sets no ceiling. Rollback clamps instead; see computeDispatchLimits.
      for (const [field, requested, maximum] of [
        ['limits.cpuMs', incomingManifest.limits?.cpuMs, planLimits.maxCpuMsPerRequest],
        [
          'limits.subRequests',
          incomingManifest.limits?.subRequests,
          planLimits.subRequestsPerInvocation,
        ],
      ] as const) {
        if (requested !== undefined && maximum > 0 && requested > maximum) {
          return { planLimit: { field, requested, maximum } } as const;
        }
      }
      // A project runs one deployment at a time (ConcurrentDeployError), and this claim
      // holds the project row lock, so no other deploy adds resources between this count
      // and provisioning.
      const resourceLimit = await resourceLimitError(tx, projectId, incomingManifest, planLimits);
      if (resourceLimit) {
        return { resourceLimit } as const;
      }
      try {
        manifestWithAppCallProjects = await withAppCallProjects(
          tx,
          lockedProject,
          incomingManifest,
          // Every platform that accepts a manifest with `apps` or `callers` stores these.
          execution && (execution.operation.payload.appCallProjects ?? {}),
        );
      } catch (error) {
        if (error instanceof AppCallProjectError) {
          return { appCallProject: error } as const;
        }
        throw error;
      }
      await requireNormalizedProject(tx, lockedProject);
      if (execution) {
        await assertDeploymentExecutionAuthority(tx, execution.operation);
        const operation = await getDeploymentOperation(tx, execution.operation.id);
        const deployment = await getDeployment(tx, execution.operation.id);
        if (
          !operation ||
          operation.owner_id !== execution.operation.owner_id ||
          operation.status !== 'running' ||
          !deployment ||
          deployment.status !== 'pending'
        ) {
          throw new Error('deployment execution claim is no longer active');
        }
        return {
          deployment,
          currentLiveDeployment: operation.original_active_id
            ? await getDeployment(tx, operation.original_active_id)
            : null,
          project: lockedAccess.project,
          owner: lockedAccess.owner,
        } as const;
      }
      if (stagedInput && workerInput) {
        // One operation owns an uploaded prefix, and its input cleanup
        // deletes it. A retry of the same deploy matched the key above.
        const [claimed] = await tx
          .select({ id: deploymentOperations.id })
          .from(deploymentOperations)
          .where(
            and(
              eq(deploymentOperations.project_id, projectId),
              eq(deploymentOperations.input_prefix, stagedInput.prefix),
            ),
          )
          .limit(1);
        if (claimed) {
          throw new Error(WORKER_UPLOAD_CLAIMED_MESSAGE);
        }
      }
      const [unfinishedOperation] = await tx
        .select({ id: deploymentOperations.id })
        .from(deploymentOperations)
        .where(
          and(
            eq(deploymentOperations.project_id, projectId),
            drizzleSql`${deploymentOperations.status} NOT IN ('cleaning', 'terminal')`,
          ),
        )
        .limit(1);
      if (unfinishedOperation) {
        throw new ConcurrentDeployError(unfinishedOperation.id);
      }
      const committedActiveDeploymentId = lockedProject.active_deployment_id;
      const unsettled = await settleDatabaseRestore(tx, context.env, projectId);
      if (unsettled) {
        throw new UnsettledDatabaseRestoreError(unsettled);
      }
      let activeDeploy = await getActiveDeployment(tx, projectId);
      if (activeDeploy) {
        const operation = await getDeploymentOperation(tx, activeDeploy.id);
        if (operation && operation.status !== 'terminal') {
          throw new ConcurrentDeployError(activeDeploy.id);
        }
      }
      let recoveredCutover: Deployment | null = null;
      let recoveryFailedDeploymentId: string | null = null;
      const reconciledMarkerKeys: Array<string> = [];
      if (
        activeDeploy &&
        (activeDeploy.status === 'cutover' || activeDeploy.status === 'compensating')
      ) {
        const protectedDeployment = activeDeploy;
        const boundBuildIsActive = async (buildId: string): Promise<boolean> => {
          try {
            await assertBoundBuildStillActive(tx, buildId, projectId);
            return true;
          } catch (error) {
            if (error instanceof Error && error.message === SUPERSEDED_BUILD_ERROR_MESSAGE) {
              return false;
            }
            throw error;
          }
        };
        const promoteProtectedDeployment = async (): Promise<void> => {
          const { manifest } = protectedDeployment;
          if (!manifest) {
            throw new Error('Protected deployment is missing its manifest.');
          }
          const cutoverManifest = JSON.parse(manifest) as DeployManifest;
          await updateDeploymentStatus(tx, protectedDeployment.id, 'live', undefined, {
            force: true,
          });
          await updateProjectType(
            tx,
            projectId,
            resolvePersistedDeploymentType(cutoverManifest, protectedDeployment),
          );
          await requestRotationIfReplacingUntrustedCode(tx, projectId, protectedDeployment.id);
          await setActiveDeployment(tx, projectId, protectedDeployment.id);
          await markDeploymentRetained(tx, protectedDeployment.id, true);
          // New code went live inside this admission: it is scanned (spec §6.1, edge #41).
          recoveredSecurityScan = await enqueueSecurityScanInTx(tx, context.env, {
            projectId,
            deploymentId: protectedDeployment.id,
            trigger: 'recovery',
          });
          await markUnusedProjectSubdomains(tx, projectId, cutoverManifest.subdomains === true);
          recoveredCutover = { ...protectedDeployment, status: 'live', retained: true };
          recoveredDeploymentId = protectedDeployment.id;
          replacedDeploymentId = committedActiveDeploymentId;
        };
        const [intentRaw, readyRaw, compensated] = await Promise.all([
          context.env.ROUTING.get(cutoverIntentKey(protectedDeployment.id)),
          context.env.ROUTING.get(cutoverReadyKey(protectedDeployment.id)),
          context.env.ROUTING.get(cutoverCompensatedKey(protectedDeployment.id)),
        ]);
        const intent = parseCutoverMarker(intentRaw);
        const ready = parseCutoverMarker(readyRaw);
        const readyMatchesIntent =
          protectedDeployment.status === 'cutover' &&
          intent?.projectId === projectId &&
          ready?.projectId === projectId &&
          ready.ownerId === intent.ownerId;
        let protectedBuildInactive = false;
        let protectedAssetsMissing = false;

        if (compensated === projectId) {
          await updateDeploymentStatus(
            tx,
            protectedDeployment.id,
            'failed',
            'cutover compensation completed',
            { force: true },
          );
          reconciledMarkerKeys.push(
            cutoverIntentKey(protectedDeployment.id),
            cutoverReadyKey(protectedDeployment.id),
            cutoverCompensatedKey(protectedDeployment.id),
          );
          activeDeploy = null;
        }

        if (activeDeploy && readyMatchesIntent) {
          let buildIsActive = true;
          if (ready.buildId && !(await boundBuildIsActive(ready.buildId))) {
            buildIsActive = false;
            protectedBuildInactive = true;
          }
          if (buildIsActive) {
            try {
              await assertPersistedDeploymentServingAssetsExist(context.env, protectedDeployment);
            } catch (error) {
              if (error instanceof StaticAssetDisappearedError) {
                buildIsActive = false;
                protectedAssetsMissing = true;
              } else {
                throw error;
              }
            }
            if (buildIsActive) {
              await promoteProtectedDeployment();
              reconciledMarkerKeys.push(
                cutoverIntentKey(protectedDeployment.id),
                cutoverReadyKey(protectedDeployment.id),
              );
              activeDeploy = null;
            }
          }
        }

        if (activeDeploy) {
          if (
            !protectedBuildInactive &&
            intent?.buildId &&
            !(await boundBuildIsActive(intent.buildId))
          ) {
            protectedBuildInactive = true;
          }
          const protectedUpdatedAtMs = databaseTimestampMs(protectedDeployment.updated_at);
          const protectedFresh =
            protectedUpdatedAtMs === null ||
            Date.now() - protectedUpdatedAtMs < CUTOVER_RECOVERY_STALE_MS;
          // This admission's own claim, taken by an earlier transaction that
          // then moved the hosts.
          const ownTakeover =
            takeover?.deploymentId === protectedDeployment.id &&
            (await holdsDeploymentCompensation(tx, protectedDeployment.id, takeover.claim))
              ? takeover
              : undefined;
          // A compensating deployment moves Durable Object hosts back outside
          // the project lock. Taking over then could publish this deploy while
          // a delayed restore still lands on top of it.
          if (
            !ownTakeover &&
            protectedFresh &&
            (protectedDeployment.status === 'compensating' ||
              (!protectedBuildInactive && !protectedAssetsMissing))
          ) {
            throw new ConcurrentDeployError(protectedDeployment.id);
          }

          // Take ownership from a request that has exceeded the platform's
          // maximum build lifetime. The old owner validates this marker before
          // every later external/final/compensation step and must stand down.
          // An admission finishing its own takeover wrote the marker when it
          // claimed it: Workers KV takes one write per key each second, so it
          // writes nothing again.
          const recoveryMarker: CutoverMarker = ownTakeover?.marker ?? {
            projectId,
            ownerId: cutoverOwnerId,
            buildId: intent?.buildId ?? null,
          };
          if (!ownTakeover) {
            await context.env.ROUTING.put(
              cutoverIntentKey(protectedDeployment.id),
              JSON.stringify(recoveryMarker),
            );
          }

          const committedActive = committedActiveDeploymentId
            ? await getDeployment(tx, committedActiveDeploymentId)
            : null;
          // Hosts are only verified under the lock. Until the last attempt, one
          // not in place rolls this admission back and moves them again.
          const hostsNotInPlace = (error: unknown) =>
            ownTakeover !== undefined &&
            !lastHostAttempt &&
            error instanceof DurableObjectHostsNotInPlaceError;
          const compensateRecovery = async (
            reason: string,
            originalError?: unknown,
          ): Promise<boolean> => {
            try {
              if (committedActive) {
                await replayDeploymentCutover(
                  context.env,
                  tx,
                  lockedProject,
                  committedActive,
                  lockedProject.type,
                  { restoreCommitted: true, verifyHosts: true },
                );
              } else {
                await clearProjectExternalState(context.env, tx, lockedProject, {
                  verifyHosts: true,
                });
              }
              // Write the durable marker before the PostgreSQL transition. If
              // COMMIT acknowledgement is lost, the next recovery knows the
              // authoritative deployment was already restored and must never
              // replay the abandoned target again.
              await context.env.ROUTING.put(
                cutoverCompensatedKey(protectedDeployment.id),
                projectId,
              );
            } catch (compensationError) {
              if (hostsNotInPlace(compensationError)) {
                throw compensationError;
              }
              // Nothing of this recovery is in flight: it wrote only under the
              // lock, and a takeover's host moves settled before this admission.
              // The next deploy may retry it at once.
              await markDeploymentCompensationRetryable(
                tx,
                protectedDeployment.id,
                'cutover recovery compensation incomplete',
              );
              recoveryFailedDeploymentId = protectedDeployment.id;
              logger.error('precheck', 'cutover_recovery_compensation_failed', compensationError, {
                deploymentId: protectedDeployment.id,
                ...(originalError !== undefined && {
                  originalError:
                    originalError instanceof Error ? originalError.message : String(originalError),
                }),
              });
              return false;
            }
            await updateDeploymentStatus(tx, protectedDeployment.id, 'failed', reason, {
              force: true,
            });
            return true;
          };
          let replayProtectedDeployment =
            (ownTakeover ? ownTakeover.promote : protectedDeployment.status === 'cutover') &&
            !protectedBuildInactive &&
            !protectedAssetsMissing;
          if (
            replayProtectedDeployment &&
            recoveryMarker.buildId &&
            !(await boundBuildIsActive(recoveryMarker.buildId))
          ) {
            replayProtectedDeployment = false;
          }
          // Hosts move to the release this takeover settles on outside the
          // lock first: commit the fence and a fresh compensation claim, which
          // keeps other deploys out, and come back once they are in place. A
          // takeover that moved them to the cutover it meant to promote and
          // then cannot promote it moves them back to the committed release
          // the same way.
          const switchToCompensation = ownTakeover?.promote && !replayProtectedDeployment;
          if (
            (!ownTakeover || switchToCompensation) &&
            (await getProjectResources(tx, projectId)).some(
              (resource) => resource.type === 'durable-object',
            )
          ) {
            const claim =
              ownTakeover?.claim ??
              (await beginDeploymentCompensation(tx, protectedDeployment.id, [
                'cutover',
                'compensating',
              ]));
            if (claim === null) {
              throw new ConcurrentDeployError(protectedDeployment.id);
            }
            return {
              takeover: {
                deploymentId: protectedDeployment.id,
                claim,
                promote: replayProtectedDeployment,
                target: replayProtectedDeployment ? protectedDeployment : committedActive,
                hostMoves: ownTakeover?.hostMoves ?? hostRestoreBudget(undefined),
                marker: recoveryMarker,
              },
            } as const;
          }
          if (replayProtectedDeployment) {
            let replayError: unknown;
            try {
              await replayDeploymentCutover(
                context.env,
                tx,
                lockedProject,
                protectedDeployment,
                undefined,
                { verifyHosts: true },
              );
              await assertPersistedDeploymentServingAssetsExist(context.env, protectedDeployment);
              await context.env.ROUTING.put(
                cutoverReadyKey(protectedDeployment.id),
                JSON.stringify(recoveryMarker),
              );
            } catch (error) {
              replayError = error;
            }
            if (hostsNotInPlace(replayError)) {
              throw replayError;
            }
            if (replayError === undefined) {
              await promoteProtectedDeployment();
            } else if (ownTakeover) {
              // The hosts are on the cutover: move them back outside the lock.
              logger.warn('precheck', 'cutover_replay_failed', {
                deploymentId: protectedDeployment.id,
                err: replayError instanceof Error ? replayError.message : String(replayError),
              });
              return {
                takeover: { ...ownTakeover, promote: false, target: committedActive },
              } as const;
            } else {
              await compensateRecovery('cutover replay failed and was compensated', replayError);
            }
          } else {
            await compensateRecovery(
              compensated === projectId
                ? 'cutover compensation recovered'
                : 'abandoned cutover recovered',
            );
          }
          reconciledMarkerKeys.push(
            cutoverIntentKey(protectedDeployment.id),
            cutoverReadyKey(protectedDeployment.id),
            cutoverCompensatedKey(protectedDeployment.id),
          );
          activeDeploy = null;
        }
      }
      if (recoveryFailedDeploymentId) {
        return { recoveryFailed: recoveryFailedDeploymentId } as const;
      }
      if (activeDeploy) {
        if (activeDeploy.source === 'rollback-lease') {
          throw new ConcurrentDeployError(activeDeploy.id);
        }
        const activeUpdatedAtMs = databaseTimestampMs(activeDeploy.updated_at);
        if (activeUpdatedAtMs === null) {
          throw new ConcurrentDeployError(activeDeploy.id);
        }
        const ageMs = Date.now() - activeUpdatedAtMs;
        if (ageMs < 10 * 60 * 1000) {
          throw new ConcurrentDeployError(activeDeploy.id);
        }
        const staleNext = activeDeploy.status === 'canceling' ? 'canceled' : 'canceling';
        logger.info('status_transition', 'status_change', {
          deploymentId: activeDeploy.id,
          from: activeDeploy.status,
          to: staleNext,
          reason: 'precheck_reap_timeout',
        });
        await updateDeploymentStatus(tx, activeDeploy.id, staleNext, 'timed out', {
          force: true,
        });
        if (staleNext === 'canceling') {
          return { canceling: activeDeploy.id } as const;
        }
      }
      const currentLiveDeployment =
        recoveredCutover ??
        (committedActiveDeploymentId ? await getDeployment(tx, committedActiveDeploymentId) : null);
      if (inspectedSubdomains) {
        // A cutover that this admission finished is the live deployment now.
        const changed = await projectDomainChangedMessage(
          context.env,
          tx,
          { ...lockedProject, active_deployment_id: currentLiveDeployment?.id ?? null },
          inspectedSubdomains,
        );
        if (changed) {
          return { projectDomainChanged: changed } as const;
        }
      }
      // Store modules must still exist. The collector takes this lock too, and
      // the module index written below protects them once this commits. The
      // lookup reads only the hashes this deploy names, so a store that grows
      // does not hold this transaction open for longer.
      if (workerInput && storeInput) {
        const missing = await missingWorkerModules(
          context.env.STATIC_ASSETS_R2,
          projectId,
          storeObjects,
          'admission',
        );
        if (missing.length > 0) {
          return { missingWorkerModules: missing } as const;
        }
      }
      const deployment = await createDeployment(tx, projectId, null, null, null, {
        cliVersion,
        billingUserId: lockedAccess.owner.id,
        initiatedByUserId: actor.id,
        platformSubdomains: inspectedSubdomains?.onPlatformDomain,
      });
      // Protect the stored segments this deploy reuses before admission. Unlike
      // new uploads, they have no pending expiry. GC takes this same project
      // lock and keeps every segment a nonterminal deployment references.
      const reused = await findAssetLocations(
        tx,
        projectId,
        Object.values(incomingAssetManifest).map((entry) => entry.hash),
      );
      await bindDeploymentSegments(
        tx,
        deployment.id,
        [...reused.values()].flatMap((location) => (location.stored ? [location.segmentId] : [])),
      );
      if (stagedInput) {
        await tx.insert(deploymentOperations).values({
          id: deployment.id,
          project_id: projectId,
          actor_id: actor.id,
          build_id: deployBuild ?? null,
          original_active_id: currentLiveDeployment?.id ?? null,
          cli_version: cliVersion,
          idempotency_key: idempotencyKey,
          input_digest: stagedInput.digest,
          input_prefix: stagedInput.prefix,
          payload: {
            ...stagedInput.input,
            ...(certificateWarning && { certificateWarning }),
            ...((incomingManifest.apps || incomingManifest.callers) && {
              appCallProjects: appCallProjectIds(manifestWithAppCallProjects),
            }),
          },
        });
      }
      if (workerInput && storeInput) {
        await writeWorkerModuleIndex(
          context.env.STATIC_ASSETS_R2,
          projectId,
          deployment.id,
          workerInput.modules.map((module) => module.sha256),
          originalSources?.sha256,
        );
      }
      return {
        deployment,
        currentLiveDeployment,
        project: lockedAccess.project,
        owner: lockedAccess.owner,
        ...(reconciledMarkerKeys.length > 0 && { reconciledMarkerKeys }),
      } as const;
    };
    const admit = () => context.get('db').transaction(admission);
    let attempt = await admit();
    try {
      // A takeover that cannot promote its cutover after its last attempt
      // switches to compensation, which gets attempts of its own.
      while ('takeover' in attempt && attempt.takeover !== undefined) {
        const claimed = attempt.takeover;
        takeover = claimed;
        attempt = await finishAfterHostMoves(
          async () => {
            try {
              await moveDurableObjectHosts(
                context.env,
                context.get('db'),
                projectId,
                claimed.target,
                {
                  budget: claimed.hostMoves,
                  owns: async () => {
                    if (
                      !(await holdsDeploymentCompensation(
                        context.get('db'),
                        claimed.deploymentId,
                        claimed.claim,
                      ))
                    ) {
                      throw new Error('The cutover takeover lost its claim.');
                    }
                  },
                },
              );
            } catch (error) {
              // A move that failed or lost its acknowledgement may still have
              // landed. The admission under the lock reads every host again.
              logger.warn('precheck', 'durable_object_restore_failed', {
                deploymentId: claimed.deploymentId,
                err: error instanceof Error ? error.message : String(error),
              });
            }
          },
          (lastAttempt) => {
            lastHostAttempt = lastAttempt;
            return admit();
          },
          { deploymentId: claimed.deploymentId, budget: claimed.hostMoves },
        );
      }
    } finally {
      // Every host move of the takeover has settled. However the admission
      // ended, a retry may take the deployment over at once rather than once
      // the claim is stale. A finished takeover, or one another request took
      // over, keeps its row.
      if (takeover) {
        const released = takeover;
        await releaseDeploymentCompensation(
          context.get('db'),
          released.deploymentId,
          released.claim,
        ).catch((error: unknown) => {
          logger.warn('precheck', 'cutover_takeover_release_failed', {
            deploymentId: released.deploymentId,
            err: error instanceof Error ? error.message : String(error),
          });
        });
      }
    }
    precheckResult = attempt;
  } catch (err) {
    if (err instanceof ProjectAccessDeniedError) {
      return projectAccessErrorResponse(context, err);
    }
    if (err instanceof ProjectRequiresNormalizationError) {
      return apiError(context, 409, err.code, err.message);
    }
    if (err instanceof UnsettledDatabaseRestoreError) {
      return databaseRestoreUnsettled(context, err.unsettled);
    }
    if (err instanceof ConcurrentDeployError) {
      return apiError(
        context,
        409,
        'deployment_in_progress',
        'A deployment or rollback of this project is in progress. Retry when it completes.',
        { deployment: err.deploymentId },
      );
    }
    if (err instanceof Error && Object.hasOwn(ADMISSION_CONFLICTS, err.message)) {
      const conflict = ADMISSION_CONFLICTS[err.message as keyof typeof ADMISSION_CONFLICTS];
      return apiError(context, 409, conflict.code, conflict.message);
    }
    if (err instanceof Error && err.message === PROJECT_DELETING_ERROR_MESSAGE) {
      return projectDeleting(
        context,
        410,
        'Wait for deletion to finish before creating a replacement.',
      );
    }
    throw err;
  }
  const transactionEndedAt = Date.now();
  if (recoveredDeploymentId) {
    await publishRecentAssetDeployments(
      context.get('db'),
      context.env,
      projectId,
      recoveredDeploymentId,
      replacedDeploymentId,
    );
  }
  // The admission committed: finish a scan of a cutover it promoted to live.
  await finishSecurityScanEnqueue(context.env, context.get('db'), recoveredSecurityScan);
  await recheckPublicRequestBestEffort(context.env, context.get('db'), projectId, 'a deploy');
  // Delete only input this request staged itself. A CLI upload's prefix can
  // belong to the operation a retried request matched; its operation or the
  // stale-input sweep removes it.
  if (stagedInput && !workerInput && !('deployment' in precheckResult)) {
    await paginatedR2Delete(context.env.STATIC_ASSETS_R2, stagedInput.prefix).catch(() => {});
  }
  if ('projectDomainChanged' in precheckResult) {
    return deployRejected(
      context,
      409,
      'project_domain_changed',
      precheckResult.projectDomainChanged,
    );
  }
  if ('conflictingFlagSecret' in precheckResult) {
    return deployRejected(
      context,
      400,
      'reserved_binding_name',
      `Project secrets use binding names: ${precheckResult.conflictingFlagSecret}. Remove or rename these project secrets, then deploy again.`,
    );
  }
  if ('receipt' in precheckResult) {
    return deploymentReceiptResponse(context.get('db'), precheckResult.receipt);
  }
  if ('recoveryFailed' in precheckResult) {
    return apiError(
      context,
      503,
      'deployment_recovery_incomplete',
      'Recovery of an earlier deployment is incomplete. Retry the deploy.',
      { deployment: precheckResult.recoveryFailed },
    );
  }
  if ('missingWorkerModules' in precheckResult) {
    const missing = precheckResult.missingWorkerModules;
    return deployRejected(
      context,
      409,
      'worker_modules_missing',
      `${missing.length === 1 ? '1 Worker module is' : `${missing.length} Worker modules are`} no longer stored. Upload ${missing.length === 1 ? 'it' : 'them'} again.`,
      { missing },
    );
  }
  if ('sandboxSizeLimit' in precheckResult) {
    return deployRejected(
      context,
      400,
      'sandbox_size_limit_exceeded',
      `${precheckResult.sandboxSizeLimit} Set a smaller sandbox.instanceType in void.config.ts.`,
    );
  }
  if ('planLimit' in precheckResult) {
    const { field, requested, maximum } = precheckResult.planLimit;
    return deployRejected(
      context,
      400,
      'plan_limit_exceeded',
      `The requested ${field} of ${requested} exceeds your plan maximum of ${maximum}.`,
    );
  }
  if ('appCallProject' in precheckResult) {
    const { code, message } = precheckResult.appCallProject;
    return deployRejected(context, 409, code, message);
  }
  if ('resourceLimit' in precheckResult) {
    return deployRejected(
      context,
      400,
      'resource_limit_exceeded',
      apiErrorSentence(precheckResult.resourceLimit),
    );
  }
  if ('canceling' in precheckResult) {
    return apiError(
      context,
      409,
      'deployment_canceling',
      'An earlier deployment of this project is being canceled. Retry when the cancellation completes.',
      { deployment: precheckResult.canceling },
    );
  }
  for (const markerKey of precheckResult.reconciledMarkerKeys ?? []) {
    await context.env.ROUTING.delete(markerKey).catch(() => {
      // Once the PostgreSQL recovery transaction is acknowledged, stale
      // marker bytes are harmless and can be removed by a later attempt.
    });
  }
  const preDeployment = precheckResult.deployment;
  const currentLiveDeployment = precheckResult.currentLiveDeployment;
  project = precheckResult.project;
  const originalActiveDeploymentId = currentLiveDeployment?.id ?? null;
  logger.info('admission', 'admitted', {
    execution: execution !== undefined,
    gatesMs: stagingStartedAt - startedAt,
    stagingMs: transactionStartedAt - stagingStartedAt,
    transactionMs: transactionEndedAt - transactionStartedAt,
    afterTransactionMs: Date.now() - transactionEndedAt,
  });

  if (durable) {
    await dispatchDeploymentOperation(context.env, context.get('db'), preDeployment.id).catch(
      (error: unknown) => {
        // The committed outbox will retry a missing/lost Queue acknowledgement.
        logger.warn('queue', 'dispatch_pending', { err: String(error) });
      },
    );
    return deploymentReceiptResponse(context.get('db'), preDeployment.id);
  }
  // The admitted input's original sources, or the request's own when it runs here.
  const keptSources =
    execution?.operation.payload.originalSources ??
    (originalSources && {
      key: workerModuleKey(projectId, originalSources.sha256),
      digest: originalSources.sha256,
      size: originalSources.size,
    });
  return await runDeploymentPipeline({
    context,
    certificateWarning,
    owner: precheckResult.owner,
    preDeployment,
    logger,
    execution,
    cutoverOwnerId,
    projectId,
    actor,
    originalActiveDeploymentId,
    project,
    incomingAssetManifest,
    currentLiveDeployment,
    incomingManifest: manifestWithAppCallProjects,
    hasWorkerFiles,
    source,
    commit,
    cliVersion,
    repositoryUrl,
    commitUrl,
    gitRef,
    deployBuild,
    workerFiles,
    ...(keptSources && {
      originalSources: deploymentInputModule(
        context.env.STATIC_ASSETS_R2,
        { name: 'original-sources.json', type: 'application/json', ...keptSources },
        keptSources.size,
      ),
    }),
    // Without the Queue the deploy runs in this request. Delete the CLI's
    // upload once it reaches a terminal state, as the Queue consumer does.
    releaseWorkerInput: uploadPrefix
      ? () => paginatedR2Delete(context.env.STATIC_ASSETS_R2, uploadPrefix).then(() => {})
      : undefined,
  });
}

import {
  ASSET_SEGMENT_MAX_ASSETS,
  ASSET_SEGMENT_TARGET_BYTES,
  ASSET_SEGMENT_URLS_BATCH_LIMIT,
  DEPLOY_ASSET_LIMIT,
  DEPLOY_UPLOAD_URLS_BATCH_LIMIT,
} from '@void/deploy-core';
import type { DeployAssetSegmentUrlsResponse } from '@void/deploy-core';
import { deadline, mapPool, readText } from '@void/deploy-core/async';
import { sql as drizzleSql } from 'drizzle-orm';
import { Hono } from 'hono';
import type { Context } from 'hono';
import {
  array,
  check,
  getDotPath,
  maxLength,
  minLength,
  minValue,
  number,
  object,
  pipe,
  regex,
  safeInteger,
  safeParse,
  string,
} from 'valibot';
import type { BaseIssue } from 'valibot';
import { apiError } from '../api-error.ts';
import { ensureAssetLocationsBackfilled } from '../asset-segments/lifecycle.ts';
import {
  assetSegmentKey,
  legacyAssetKey,
  planAssetUpload,
  registerPendingSegments,
} from '../asset-segments/store.ts';
import { activeOAuthApproval, OAuthError } from '../auth/oauth.ts';
import { R2_CALLS_AWAITING_HEADERS } from '../concurrency.ts';
import { getProject, getUser, getDeployment, updateDeploymentStatus } from '../db.ts';
import type { Db } from '../db.ts';
import { handleManifestOnlyDeploy, WRONG_PROJECT_CREDENTIAL_MESSAGE } from '../deploy/execute.ts';
import { requireActiveDeployAccess } from '../deploy/recovery.ts';
import {
  CLOUDFLARE_WORKER_SIZE_LIMIT_BYTES,
  HEX_32_REGEX,
  UPLOAD_URL_TTL_SECONDS,
  moduleContentType,
  originalSourcesProblem,
  workerUploadModulesProblem,
} from '../deploy/shared.ts';
import type { UploadUrlsRequestAsset, WorkerUploadModule } from '../deploy/shared.ts';
import {
  appendDeploymentEvent,
  assertDeploymentExecutionAuthority,
  deploymentEventPage,
  deploymentInputModule,
  deploymentInputPrefix,
  getDeploymentOperation,
} from '../deployment-execution.ts';
import type { DeploymentOperation } from '../deployment-execution.ts';
import type { ApiEnv } from '../env.ts';
import type { DeploymentRunBudget } from '../invocation-budget.ts';
import {
  checkCliVersionOrRespond,
  checkPerAssetUploadOrRespond,
} from '../middleware/cli-version.ts';
import { projectAccess } from '../middleware/project-access.ts';
import { createDeployLogger } from '../observability/logger.ts';
import type { DeployLogger } from '../observability/logger.ts';
import { ProjectAccessDeniedError, projectAccessErrorResponse } from '../project-access.ts';
import { ProjectRequiresNormalizationError, requireNormalizedProject } from '../project-state.ts';
import { inspectProjectSubdomains } from '../project-subdomains.ts';
import { presignAssetPut } from '../r2-presign.ts';
import {
  checkStoredWorkerModule,
  isWorkerModuleStoreKey,
  findStoredWorkerModules,
  workerModuleKey,
} from '../worker-modules.ts';
import type { StoredWorkerModule } from '../worker-modules.ts';
import { listR2Objects } from '../worker-upload.ts';
import type { WorkerModule } from '../worker-upload.ts';
import { projectDeleting } from './project-access.ts';

export {
  MAX_REVALIDATE_QUERY_ALLOWLIST_ENTRIES,
  MAX_ROUTING_RULES,
  validateManifestShape,
} from '@void/deploy-core';

const app = new Hono<ApiEnv>();

// Body cap for `POST /:id/deploy/upload-urls` and `/worker-upload-urls`. The
// body is dominated by `assets[]` entries — each entry is ~150 bytes (blake3 +
// md5 + size + contentType) — or `modules[]` entries of similar size (name +
// size + sha256). 5000 entries × ~150 bytes ≈ 750 KB, so 4 MiB carries a
// 4× safety margin. Asset and module BYTES never travel these endpoints —
// they go direct-to-R2 via the presigned PUTs the endpoints issue.
const MAX_UPLOAD_URLS_BODY_BYTES = 4 * 1024 * 1024;

// Bounded concurrency for the presign batch. Presigning is CPU-light;
// 50 in-flight is generous and keeps tail latency bounded without
// fanning out to 5000 simultaneous async tasks.
const PRESIGN_BATCH_CONCURRENCY = 50;

/**
 * How long worker-upload-urls may spend reading store objects it suspects,
 * all of them together. Well inside the 100 seconds Cloudflare waits for a
 * response before it answers 524.
 */
export const STORED_MODULE_CHECK_MS = 30_000;

/**
 * How many suspect store objects one worker-upload-urls request reads. The
 * rest get no URL this time; the next request reads them.
 */
const STORED_MODULE_CHECK_READS = 32;

/**
 * Validate a single `assets[]` entry from `POST /:id/deploy/upload-urls`.
 * Returns an error message on failure, `null` on success. Mirrors the
 * presigner's MD5 validation so a malformed input is rejected at the
 * platform boundary rather than inside `presignAssetPut`.
 */
function validateUploadUrlsAsset(asset: unknown, index: number): string | null {
  if (asset === null || asset === undefined || typeof asset !== 'object' || Array.isArray(asset)) {
    return `assets[${index}] must be an object.`;
  }
  const assetObject = asset as Record<string, unknown>;
  if (typeof assetObject.blake3 !== 'string' || !HEX_32_REGEX.test(assetObject.blake3)) {
    return `assets[${index}].blake3 must be 32 lowercase hex characters.`;
  }
  if (typeof assetObject.md5 !== 'string' || !HEX_32_REGEX.test(assetObject.md5)) {
    return `assets[${index}].md5 must be 32 lowercase hex characters.`;
  }
  if (
    typeof assetObject.size !== 'number' ||
    !Number.isInteger(assetObject.size) ||
    assetObject.size < 0
  ) {
    return `assets[${index}].size must be a non-negative integer.`;
  }
  if (typeof assetObject.contentType !== 'string' || assetObject.contentType.length === 0) {
    return `assets[${index}].contentType must be a non-empty string.`;
  }
  return null;
}

// Sentinel thrown out of the upload-urls FOR-SHARE transaction to signal
// "project flipped to status='deleting' before we acquired the lock".
// Caught at the awaiting site to surface a 410 to the CLI. Mirrors the
// `PROJECT_DELETING_ERROR_MESSAGE` pattern used by `handleManifestOnlyDeploy`.
const UPLOAD_URLS_PROJECT_DELETING = 'upload_urls:project_deleting';

// JSON preserves tuple boundaries and field types, including malformed
// approval metadata that must not match a valid upload through coercion.
function assetApprovalKey(asset: Pick<UploadUrlsRequestAsset, 'blake3' | 'md5' | 'size'>): string {
  return JSON.stringify([asset.blake3, asset.md5, asset.size]);
}

/**
 * Issue presigned R2 PUT URLs for a batch of declared assets.
 *
 * Project access is handled the same way as `/deploy/preflight`: the actor
 * needs deploy capability and the current owner must be active.
 * Each asset's blake3 keys it under `assets/${projectId}/${blake3}`; MD5
 * is signed into the URL's headers so R2 enforces "uploaded bytes' MD5
 * matches declared MD5" at write time. URLs expire in 30 minutes.
 *
 * Returns `{ urls: { [blake3]: { url, headers } } }`. Note: when two
 * assets in the batch share a blake3 (deduplicated content under
 * different paths), the second write to the result map wins — both are
 * pointed at the same key, so this is the intended dedupe behaviour.
 *
 * FOLLOW-UP: For very slow deploys (large bundles + low bandwidth + low
 * upload concurrency), a 30-min TTL can still expire on the tail of the
 * upload pool before that asset's PUT runs. The next iteration of this
 * endpoint should re-presign on `SignatureExpired` 403 from R2 — keyed
 * off a CLI-side retry against `/deploy/upload-urls` for the affected
 * blake3s. Tracking issue: see meta/design-docs/0068 follow-up.
 */
app.post('/:id/deploy/upload-urls', projectAccess('deploy'), async (context) => {
  const request = await beginUploadUrlsRequest(context);
  if (request instanceof Response) {
    return request;
  }
  const { projectId, logger, startedAt, body } = request;
  if (!Array.isArray(body.assets)) {
    return apiError(
      context,
      400,
      'invalid_assets',
      'The request body must include an `assets` array.',
    );
  }
  if (body.assets.length > DEPLOY_UPLOAD_URLS_BATCH_LIMIT) {
    return apiError(
      context,
      400,
      'too_many_assets',
      `assets[] has ${body.assets.length} entries, over the limit of ${DEPLOY_UPLOAD_URLS_BATCH_LIMIT} per request.`,
    );
  }
  for (let i = 0; i < body.assets.length; i++) {
    const err = validateUploadUrlsAsset(body.assets[i], i);
    if (err) {
      return apiError(context, 400, 'invalid_assets', `Invalid asset: ${err}`);
    }
  }
  const assets = body.assets as ReadonlyArray<UploadUrlsRequestAsset>;

  logger.info('upload_urls', 'request', { assetCount: assets.length });

  const urls: Record<string, { url: string; headers: Record<string, string> }> = {};
  const failed = await presignUnderProjectLock(
    context,
    projectId,
    logger,
    { step: 'upload_urls', assetCount: assets.length },
    async (tx, signingKeyCache) => {
      const oauthApproval = context.get('oauthApproval');
      const expiresAt = context.get('deployTokenExpiresAt');
      if (oauthApproval) {
        if (expiresAt === undefined) {
          throw new OAuthError('invalid_token', 'Deployment approval has no token expiry.', 401);
        }
        const { approval } = await activeOAuthApproval(
          tx,
          oauthApproval,
          context.get('companyIdentity'),
          true,
        );
        const { artifact } = approval.data;
        if (!artifact) {
          throw new OAuthError(
            'invalid_token',
            'The approved deployment artifact is unavailable.',
            401,
          );
        }
        const approved = new Set(Object.values(artifact.assetManifest).map(assetApprovalKey));
        if (
          approval.data.projectId !== projectId ||
          assets.some((asset) => !approved.has(assetApprovalKey(asset)))
        ) {
          throw new OAuthError(
            'access_denied',
            'Upload only the assets approved for this publish.',
            403,
          );
        }
      }
      // Each object is a segment holding one asset, so admission finds it and
      // GC collects it if no deployment ever reads it. R2 cannot check BLAKE3,
      // so an approval's objects go under its own prefix, where only its
      // deploy admits them, after reading them.
      await registerPendingSegments(
        tx,
        projectId,
        assets.map((asset) => ({
          key: legacyAssetKey(projectId, asset.blake3, oauthApproval),
          size: asset.size,
          assets: [{ hash: asset.blake3, size: asset.size }],
        })),
      );
      await mapPool(
        assets,
        async (asset) => {
          const result = await presignAssetPut(
            {
              accountId: context.env.CF_ACCOUNT_ID,
              accessKeyId: context.env.R2_ACCESS_KEY_ID,
              secretAccessKey: context.env.R2_SECRET_ACCESS_KEY,
              bucket: context.env.R2_STATIC_ASSETS_BUCKET,
              key: legacyAssetKey(projectId, asset.blake3, oauthApproval),
              md5: asset.md5,
              contentType: asset.contentType,
              ttlSeconds:
                oauthApproval && expiresAt !== undefined
                  ? Math.max(1, Math.min(900, expiresAt - Math.floor(Date.now() / 1000)))
                  : UPLOAD_URL_TTL_SECONDS,
              ...(oauthApproval ? { ifNoneMatch: '*' as const, contentLength: asset.size } : {}),
            },
            signingKeyCache,
          );
          // Last-write-wins on duplicate blake3 — see docstring above. Map
          // assignment is synchronous so concurrent pool tasks do not race
          // beyond a benign last-writer.
          urls[asset.blake3] = result;
        },
        { concurrency: PRESIGN_BATCH_CONCURRENCY },
      );
    },
  );
  if (failed) {
    return failed;
  }

  logger.info('upload_urls', 'response', {
    urlsIssued: Object.keys(urls).length,
    durationMs: Date.now() - startedAt,
  });

  return context.json({ urls });
});

const HEX_64_REGEX = /^[0-9a-f]{64}$/;

/** One entry of an `asset-segment-urls` request: a segment the CLI will PUT, and its assets in order. */
const AssetSegmentUpload = pipe(
  object({
    sha256: pipe(string(), regex(HEX_64_REGEX, 'must be 64 lowercase hex characters')),
    md5: pipe(string(), regex(HEX_32_REGEX, 'must be 32 lowercase hex characters')),
    size: pipe(number(), safeInteger()),
    assets: pipe(
      array(
        object({
          hash: pipe(string(), regex(HEX_32_REGEX, 'must be 32 lowercase hex characters')),
          size: pipe(number(), safeInteger(), minValue(0)),
        }),
      ),
      minLength(1, `must hold 1 to ${ASSET_SEGMENT_MAX_ASSETS} assets`),
      maxLength(ASSET_SEGMENT_MAX_ASSETS, `must hold 1 to ${ASSET_SEGMENT_MAX_ASSETS} assets`),
      check(
        (assets) => new Set(assets.map((asset) => asset.hash)).size === assets.length,
        'must hold each asset once',
      ),
    ),
  }),
  check(
    (segment) => segment.size === segment.assets.reduce((total, asset) => total + asset.size, 0),
    'size must equal the sum of its asset sizes',
  ),
  // One large asset may stand alone; several share the target size.
  check(
    (segment) => segment.assets.length === 1 || segment.size <= ASSET_SEGMENT_TARGET_BYTES,
    `several assets may hold at most ${ASSET_SEGMENT_TARGET_BYTES} bytes`,
  ),
);

const AssetSegmentUrlsRequest = object({
  segments: pipe(
    array(AssetSegmentUpload),
    maxLength(
      ASSET_SEGMENT_URLS_BATCH_LIMIT,
      (issue) =>
        `has ${issue.received} entries, exceeds the ${ASSET_SEGMENT_URLS_BATCH_LIMIT} per-request limit`,
    ),
  ),
});

/** The first problem with a request body, named by its path: `invalid segments.0.md5: …`. */
function requestBodyProblem(issues: ReadonlyArray<BaseIssue<unknown>>): string {
  const [issue] = issues;
  const path = getDotPath(issue);
  return path ? `invalid ${path}: ${issue.message}` : issue.message;
}

/**
 * Issue presigned R2 PUT URLs for asset segments (design doc 0107), for CLIs
 * that see `assetSegments` in discovery. Each segment is recorded as pending
 * with its assets' locations before its URL exists, so admission can find it
 * and GC collects it if no deployment ever reads it. Stored segments get no
 * URL. A key names the segment's bytes and its declared assets
 * (`assetSegmentKey`). PUTs are conditional and carry the segment's MD5,
 * length and SHA-256, which R2 checks the bytes against. A publish
 * approval's segments go under its own prefix (`approvalUploadPrefix`).
 */
app.post('/:id/deploy/asset-segment-urls', projectAccess('deploy'), async (context) => {
  const request = await beginUploadUrlsRequest(context);
  if (request instanceof Response) {
    return request;
  }
  const { projectId, logger, startedAt, body } = request;
  const parsed = safeParse(AssetSegmentUrlsRequest, body, { abortEarly: true });
  if (!parsed.success) {
    return apiError(context, 400, 'invalid_request', requestBodyProblem(parsed.issues));
  }
  const { segments } = parsed.output;
  logger.info('asset_segment_urls', 'request', { segmentCount: segments.length });

  let uploads: DeployAssetSegmentUrlsResponse['uploads'] = [];
  const failed = await presignUnderProjectLock(
    context,
    projectId,
    logger,
    { step: 'asset_segment_urls', segmentCount: segments.length },
    async (tx, signingKeyCache) => {
      const oauthApproval = context.get('oauthApproval');
      const expiresAt = context.get('deployTokenExpiresAt');
      if (oauthApproval) {
        if (expiresAt === undefined) {
          throw new OAuthError('invalid_token', 'Deployment approval has no token expiry.', 401);
        }
        const { approval } = await activeOAuthApproval(
          tx,
          oauthApproval,
          context.get('companyIdentity'),
          true,
        );
        const { artifact } = approval.data;
        if (!artifact) {
          throw new OAuthError(
            'invalid_token',
            'The approved deployment artifact is unavailable.',
            401,
          );
        }
        const approved = new Set(
          Object.values(artifact.assetManifest).map((entry) =>
            JSON.stringify([entry.blake3, entry.size]),
          ),
        );
        const unapproved = segments.some((segment) =>
          segment.assets.some((asset) => !approved.has(JSON.stringify([asset.hash, asset.size]))),
        );
        if (approval.data.projectId !== projectId || unapproved) {
          throw new OAuthError(
            'access_denied',
            'Upload only the assets approved for this publish.',
            403,
          );
        }
      }
      const declared = await Promise.all(
        segments.map(async (segment) => ({
          ...segment,
          key: await assetSegmentKey(projectId, segment, oauthApproval),
        })),
      );
      const stored = await registerPendingSegments(tx, projectId, declared);
      const ttlSeconds =
        oauthApproval && expiresAt !== undefined
          ? Math.max(1, Math.min(900, expiresAt - Math.floor(Date.now() / 1000)))
          : UPLOAD_URL_TTL_SECONDS;
      uploads = await mapPool(
        declared,
        async (segment) => {
          if (stored.has(segment.key)) {
            return null;
          }
          return await presignAssetPut(
            {
              accountId: context.env.CF_ACCOUNT_ID,
              accessKeyId: context.env.R2_ACCESS_KEY_ID,
              secretAccessKey: context.env.R2_SECRET_ACCESS_KEY,
              bucket: context.env.R2_STATIC_ASSETS_BUCKET,
              key: segment.key,
              // R2 refuses a PUT with two checksums, and the SHA-256 also names the key.
              sha256: segment.sha256,
              contentType: 'application/octet-stream',
              ttlSeconds,
              ifNoneMatch: '*',
              contentLength: segment.size,
            },
            signingKeyCache,
          );
        },
        { concurrency: PRESIGN_BATCH_CONCURRENCY },
      );
    },
  );
  if (failed) {
    return failed;
  }
  logger.info('asset_segment_urls', 'response', {
    urlsIssued: uploads.filter((upload) => upload !== null).length,
    durationMs: Date.now() - startedAt,
  });
  return context.json({ uploads } satisfies DeployAssetSegmentUrlsResponse);
});

/**
 * Issue presigned R2 PUT URLs for a deploy's Worker modules.
 *
 * Worker modules, source maps included, can exceed what a deploy request
 * body carries, so the CLI uploads them first and finalizes with
 * `workerInput: { id, modules }`. Module `i` is stored at
 * `deployment-inputs/${projectId}/${id}/${i}` — the durable deployment input
 * prefix family, so operation input cleanup, the stale-input sweep, and
 * project teardown all cover it. Each URL signs Content-Type and
 * Content-Length, so R2 stores exactly the declared size; the SHA-256 is
 * checked when the bytes stream to Cloudflare. URLs expire in 30 minutes.
 *
 * Connected-app credentials cannot reach this route (see `authMiddleware`):
 * they send modules inline, where their approval digest covers them.
 *
 * Returns `{ id, urls: [{ url, headers }] }`, with `urls` in `modules` order.
 *
 * With `store: true` (CLIs that see `workerModuleStore` in discovery), each
 * module also declares its `md5`, and modules go to the project's
 * content-addressed store at `worker-modules/${projectId}/${sha256}` (design
 * doc 0097). Only hashes the store lacks get a URL, once per hash. Each URL
 * signs Content-MD5, Content-Length and `If-None-Match: *`, so a stored module
 * can never be replaced. Returns `{ id, uploads: { [sha256]: { url, headers } } }`.
 */
app.post('/:id/deploy/worker-upload-urls', projectAccess('deploy'), async (context) => {
  const request = await beginUploadUrlsRequest(context);
  if (request instanceof Response) {
    return request;
  }
  const { projectId, logger, startedAt, body } = request;
  const problem = workerUploadModulesProblem(body.modules, 'modules');
  if (problem) {
    return apiError(
      context,
      problem.status,
      problem.error ?? 'invalid_worker_modules',
      problem.error ? problem.message : `Invalid Worker modules: ${problem.message}.`,
    );
  }
  const modules = body.modules as ReadonlyArray<WorkerUploadModule>;
  const id = crypto.randomUUID();
  const prefix = deploymentInputPrefix(projectId, id);
  if (body.store !== undefined) {
    if (body.store !== true) {
      return apiError(context, 400, 'invalid_request', 'Set store to true or leave it out.');
    }
    const problem =
      body.originalSources !== undefined &&
      originalSourcesProblem(body.originalSources, 'originalSources', { md5: true });
    if (problem) {
      return apiError(
        context,
        problem.status,
        'invalid_original_sources',
        `Invalid original sources: ${problem.message}.`,
      );
    }
    const originalSources = body.originalSources as StoreObject | undefined;
    return await storeWorkerUploadUrls(context, request, modules, id, originalSources);
  }

  logger.info('worker_upload_urls', 'request', { moduleCount: modules.length });

  const urls: Array<{ url: string; headers: Record<string, string> }> = [];
  const failed = await presignUnderProjectLock(
    context,
    projectId,
    logger,
    { step: 'worker_upload_urls', moduleCount: modules.length },
    async (_tx, signingKeyCache) => {
      await mapPool(
        [...modules.keys()],
        async (index) => {
          const module = modules[index];
          urls[index] = await presignAssetPut(
            {
              accountId: context.env.CF_ACCOUNT_ID,
              accessKeyId: context.env.R2_ACCESS_KEY_ID,
              secretAccessKey: context.env.R2_SECRET_ACCESS_KEY,
              bucket: context.env.R2_STATIC_ASSETS_BUCKET,
              key: `${prefix}${index}`,
              contentType: moduleContentType(module.name),
              contentLength: module.size,
              ttlSeconds: UPLOAD_URL_TTL_SECONDS,
            },
            signingKeyCache,
          );
        },
        { concurrency: PRESIGN_BATCH_CONCURRENCY },
      );
    },
  );
  if (failed) {
    return failed;
  }

  logger.info('worker_upload_urls', 'response', {
    urlsIssued: urls.length,
    durationMs: Date.now() - startedAt,
  });

  return context.json({ id, urls });
});

type StoreObject = Readonly<{ size: number; sha256: string; md5: string }>;

/**
 * Presign the Worker modules a project's module store lacks, and the build's original sources
 * file, which goes to the same store but is not part of the Worker.
 */
async function storeWorkerUploadUrls(
  context: Context<ApiEnv>,
  request: Readonly<{ projectId: string; logger: DeployLogger; startedAt: number }>,
  modules: ReadonlyArray<WorkerUploadModule>,
  id: string,
  originalSources: StoreObject | undefined,
): Promise<Response> {
  const { projectId, logger, startedAt } = request;
  const byHash = new Map<string, Readonly<{ size: number; md5: string }>>();
  const objects = [...modules.entries()].map(([index, module]) => ({
    at: `modules[${index}]`,
    ...module,
  }));
  if (originalSources) {
    objects.push({ at: 'originalSources', name: '', ...originalSources });
  }
  for (const { at, ...module } of objects) {
    const md5 = (module as { md5?: unknown }).md5;
    if (typeof md5 !== 'string' || !HEX_32_REGEX.test(md5)) {
      return apiError(
        context,
        400,
        'invalid_worker_modules',
        `Invalid Worker modules: ${at}.md5 must be 32 lowercase hex characters.`,
      );
    }
    const seen = byHash.get(module.sha256);
    if (seen && (seen.size !== module.size || seen.md5 !== md5)) {
      return apiError(
        context,
        400,
        'invalid_worker_modules',
        `Invalid Worker modules: ${at} has the sha256 of another module but a different size or md5.`,
      );
    }
    byHash.set(module.sha256, { size: module.size, md5 });
  }
  // Admission checks again under the project lock; this only skips uploads.
  const r2 = context.env.STATIC_ASSETS_R2;
  const stored = await findStoredWorkerModules(r2, projectId, byHash.keys(), 'worker_upload_urls');
  // A missing hash gets a PUT that cannot overwrite. An object whose size or
  // ETag (its MD5) differs is read once, and only wrong bytes get a PUT that
  // replaces that exact object. Nothing is deleted here.
  // A read cut by the deadline, or not started because the deadline passed or
  // the request already read STORED_MODULE_CHECK_READS objects, leaves the
  // object as it is and issues no URL for it: the CLI takes it as stored, so
  // admission (another size) or the run's digest check (the same size)
  // reports it, and the next request reads it again.
  const missing: Array<[string, Readonly<{ size: number; md5: string; replace?: string }>]> = [];
  const suspect: Array<[string, Readonly<{ size: number; md5: string }>, StoredWorkerModule]> = [];
  for (const [sha256, module] of byHash) {
    const object = stored.get(sha256);
    if (!object) {
      missing.push([sha256, module]);
    } else if (object.size !== module.size || object.etag !== module.md5) {
      suspect.push([sha256, module, object]);
    }
  }
  let unchecked = 0;
  let reads = 0;
  if (suspect.length > 0) {
    using checks = deadline(STORED_MODULE_CHECK_MS, {
      reason: () => new DOMException('Store check timed out', 'TimeoutError'),
    });
    await mapPool(
      suspect,
      async ([sha256, module, object], _, failed) => {
        // An object too large for any module needs no read.
        if (
          object.size <= CLOUDFLARE_WORKER_SIZE_LIMIT_BYTES &&
          reads++ >= STORED_MODULE_CHECK_READS
        ) {
          unchecked++;
          return;
        }
        const check = await checkStoredWorkerModule(
          r2,
          sha256,
          object,
          CLOUDFLARE_WORKER_SIZE_LIMIT_BYTES,
          AbortSignal.any([checks, failed]),
        );
        if (check === 'missing') {
          missing.push([sha256, module]);
        } else if (check === 'unknown') {
          unchecked++;
        } else if (check !== 'intact') {
          missing.push([sha256, { ...module, replace: check.replace }]);
        }
      },
      { concurrency: R2_CALLS_AWAITING_HEADERS },
    );
  }

  logger.info('worker_upload_urls', 'request', {
    moduleCount: modules.length,
    store: true,
    missingCount: missing.length,
    ...(unchecked > 0 ? { uncheckedCount: unchecked } : {}),
  });

  const uploads: Record<string, { url: string; headers: Record<string, string> }> = {};
  const failed = await presignUnderProjectLock(
    context,
    projectId,
    logger,
    { step: 'worker_upload_urls', moduleCount: modules.length },
    async (_tx, signingKeyCache) => {
      await mapPool(
        missing,
        async ([sha256, module]) => {
          uploads[sha256] = await presignAssetPut(
            {
              accountId: context.env.CF_ACCOUNT_ID,
              accessKeyId: context.env.R2_ACCESS_KEY_ID,
              secretAccessKey: context.env.R2_SECRET_ACCESS_KEY,
              bucket: context.env.R2_STATIC_ASSETS_BUCKET,
              key: workerModuleKey(projectId, sha256),
              md5: module.md5,
              contentType: 'application/octet-stream',
              contentLength: module.size,
              ...(module.replace === undefined
                ? { ifNoneMatch: '*' }
                : { ifMatch: module.replace }),
              ttlSeconds: UPLOAD_URL_TTL_SECONDS,
            },
            signingKeyCache,
          );
        },
        { concurrency: PRESIGN_BATCH_CONCURRENCY },
      );
    },
  );
  if (failed) {
    return failed;
  }

  logger.info('worker_upload_urls', 'response', {
    urlsIssued: missing.length,
    durationMs: Date.now() - startedAt,
  });

  return context.json({ id, uploads });
}

/**
 * The shared start of the direct-upload URL routes, after `projectAccess('deploy')`:
 * the deleting/version/normalization gates and a size-capped JSON object body.
 * Returns the error response when a gate rejects the request.
 */
async function beginUploadUrlsRequest(context: Context<ApiEnv>): Promise<
  | Response
  | Readonly<{
      projectId: string;
      logger: DeployLogger;
      startedAt: number;
      body: Record<string, unknown>;
    }>
> {
  const { project } = context.get('projectAccess');
  const projectId = project.id;
  // Fast 410 — mirror `handleManifestOnlyDeploy`. The unlocked read here
  // is a TOCTOU best-effort: it short-circuits the common case (project
  // already marked `deleting` before this request arrived). The
  // authoritative status check happens inside the FOR-SHARE transaction
  // below so a teardown that lands AFTER this read but BEFORE we issue
  // presigns is forced to wait until our share lock releases — and any
  // teardown that already committed before we acquired the lock will be
  // observed by the in-tx re-read and surface as a 410.
  if (project.status === 'deleting') {
    return projectDeleting(
      context,
      410,
      'Wait for deletion to finish before creating a replacement.',
    );
  }
  // CLI version gate runs BEFORE body parsing so a stale CLI sending a
  // multipart body gets the friendly 426 upgrade message instead of an
  // opaque "invalid JSON body" 400 from the JSON parse below. Runs AFTER
  // the unlocked 410 fast-path so a stale CLI hitting an already-deleting
  // project still sees the more specific 410 ("upgrading won't bring the
  // project back"). The remaining 426-vs-410 race window — where the
  // status flips to `deleting` between the unlocked check and this gate
  // — is microseconds (no I/O between them) and surfaces as 426 to the
  // CLI; that's a UX wart, not a correctness bug, since the user does
  // need to upgrade anyway.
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

  const startedAt = Date.now();
  const logger = createDeployLogger({
    projectId,
    projectSlug: project.slug,
    userId: context.get('user').id,
    branch: null,
  });

  // Stream the body with a hard size cap before JSON.parse — `context.req.json()`
  // would otherwise buffer arbitrary bytes from a malicious / buggy client
  // before parsing, peaking at body bytes plus a UTF-16 string plus the
  // parsed object. The cap is enforced via TransformStream so we abort the
  // moment the threshold is crossed; native `Response.json()` then handles
  // streaming + parsing efficiently. Mirrors `handleManifestOnlyDeploy`.
  if (!context.req.raw.body) {
    return apiError(context, 400, 'invalid_request', 'Send a JSON request body.');
  }
  let totalBytes = 0;
  let overflowed = false;
  const limited = context.req.raw.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        totalBytes += chunk.byteLength;
        if (totalBytes > MAX_UPLOAD_URLS_BODY_BYTES) {
          overflowed = true;
          controller.error(new Error('body too large'));
          return;
        }
        controller.enqueue(chunk);
      },
    }),
  );
  let parsed: unknown;
  try {
    parsed = await new Response(limited, {
      headers: { 'Content-Type': 'application/json' },
    }).json();
  } catch (err) {
    if (overflowed) {
      return apiError(
        context,
        413,
        'request_body_too_large',
        `The request body is larger than ${MAX_UPLOAD_URLS_BODY_BYTES} bytes.`,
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
    parsed === null ||
    parsed === undefined ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed)
  ) {
    return apiError(context, 400, 'invalid_request', 'The request body must be a JSON object.');
  }
  const body = parsed as Record<string, unknown>;
  return { projectId, logger, startedAt, body };
}

/**
 * Run `presign` under the project's share lock and map the failures both
 * direct-upload URL routes report. Returns an error response, or null once
 * every URL is issued.
 */
async function presignUnderProjectLock(
  context: Context<ApiEnv>,
  projectId: string,
  logger: DeployLogger,
  log: Readonly<{ step: string } & Record<string, unknown>>,
  presign: (tx: Db, signingKeyCache: Map<string, ArrayBuffer>) => Promise<void>,
): Promise<Response | null> {
  const { step, ...logFields } = log;
  try {
    // Serialize against project teardown. `lockAndMarkDeleting` takes
    // FOR UPDATE on the project row in `provisioning/cleanup.ts`; we take
    // FOR SHARE here, which is compatible with concurrent upload-urls /
    // deploy precheck calls (also FOR SHARE / FOR UPDATE on the same row,
    // queueing as Postgres allows) but blocks teardown until this
    // transaction commits. Once the lock is acquired we re-read the
    // project row inside the transaction; if status flipped to `deleting`
    // between the unlocked early-out and the lock acquisition, throw the
    // sentinel to surface a 410 to the CLI.
    //
    // Lock window: presigning is pure HMAC (no R2 / DB / network I/O
    // beyond the initial SELECT FOR SHARE). A 5000-entry batch fans out
    // to 50 concurrent crypto.subtle signs and finishes in ~250 ms, so
    // teardown never waits long for the share lock to release.
    await context.get('db').transaction(async (tx) => {
      await tx.execute(drizzleSql`SELECT id FROM projects WHERE id = ${projectId} FOR SHARE`);
      const lockedProject = await getProject(tx, projectId);
      if (!lockedProject || lockedProject.status === 'deleting') {
        throw new Error(UPLOAD_URLS_PROJECT_DELETING);
      }
      // Derived signing keys are identical within this request. Keep the cache
      // request-local so credentials and derived keys are released with the batch.
      const signingKeyCache = new Map<string, ArrayBuffer>();
      await requireActiveDeployAccess(tx, projectId, context.get('user').id);
      await requireNormalizedProject(tx, lockedProject);
      await presign(tx, signingKeyCache);
    });
  } catch (err) {
    if (err instanceof OAuthError) {
      return apiError(context, err.status, err.code, err.message);
    }
    if (err instanceof ProjectAccessDeniedError) {
      return projectAccessErrorResponse(context, err);
    }
    if (err instanceof ProjectRequiresNormalizationError) {
      return apiError(context, 409, err.code, err.message);
    }
    if (err instanceof Error && err.message === UPLOAD_URLS_PROJECT_DELETING) {
      return projectDeleting(
        context,
        410,
        'Wait for deletion to finish before creating a replacement.',
      );
    }
    logger.error(step, 'presign_error', err, logFields);
    return apiError(
      context,
      500,
      'upload_url_presign_failed',
      `Could not presign upload URLs: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return null;
}

// Deploy to a project
app.post('/:id/deploy', projectAccess('deploy'), handleManifestOnlyDeploy);

const ADMISSION_REJECTED_MESSAGE = 'Admitted deployment is no longer authorized or valid';
const ADMISSION_REASON_MAX_BYTES = 8192;
const ADMISSION_REASON_MAX_CHARS = 4096;

/**
 * Read why the deploy handler refused an admitted input, for example a Zero
 * Trust change that landed while the deploy waited. Its JSON body carries the
 * same `message` (or bare `error`) a direct deploy would show, so the user
 * learns whether a retry fixes it. Only a small JSON body is read.
 */
async function rejectedAdmissionReason(response: Response): Promise<string | null> {
  const type = response.headers.get('content-type') ?? '';
  if (type.split(';')[0].trim().toLowerCase() !== 'application/json') {
    void response.body?.cancel().catch(() => {});
    return null;
  }
  let body: unknown;
  try {
    // A body over the limit is cancelled unread past it.
    body = JSON.parse(await readText(response, { limit: ADMISSION_REASON_MAX_BYTES }));
  } catch {
    return null;
  }
  if (!body || typeof body !== 'object') {
    return null;
  }
  const { message, error } = body as { message?: unknown; error?: unknown };
  for (const candidate of [message, error]) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim().slice(0, ADMISSION_REASON_MAX_CHARS);
    }
  }
  return null;
}

export async function executeQueuedDeployment(
  env: ApiEnv['Bindings'],
  db: Db,
  operation: DeploymentOperation,
  budget: DeploymentRunBudget,
): Promise<void> {
  const ownerId = operation.owner_id;
  if (!ownerId) {
    throw new Error('Queued deployment has no recorded owner.');
  }
  const startedAt = Date.now();
  const actor = await getUser(db, operation.actor_id);
  if (!actor) {
    await updateDeploymentStatus(
      db,
      operation.id,
      'failed',
      'Deployment actor is no longer active',
      { force: true },
    );
    await appendDeploymentEvent(db, operation.id, ownerId, {
      event: 'error',
      message: 'Deployment actor is no longer active',
      step: 'authorization',
    });
    return;
  }
  const initial = await getDeployment(db, operation.id);
  if (initial?.status === 'canceling' || initial?.status === 'canceled') {
    await updateDeploymentStatus(db, operation.id, 'canceled', undefined, { force: true });
    await appendDeploymentEvent(db, operation.id, ownerId, {
      event: 'error',
      message: initial.error_message ?? 'Deployment was canceled',
      step: 'canceled',
    });
    return;
  }
  try {
    await assertDeploymentExecutionAuthority(db, operation);
  } catch {
    await updateDeploymentStatus(
      db,
      operation.id,
      'failed',
      'Deployment actor or credential is no longer active',
      { force: true },
    );
    await appendDeploymentEvent(db, operation.id, ownerId, {
      event: 'error',
      message: 'Deployment actor or credential is no longer active',
      step: 'authorization',
    });
    return;
  }
  // One listing confirms every staged module and its size before execution
  // touches provider state, and supplies sizes for inputs staged before they
  // were recorded. Store modules (design doc 0097) are not listed again:
  // admission confirmed them under the project lock, their recorded sizes
  // come with the input, and the collector keeps every hash an admitted
  // operation references. Store bytes stream from R2 during the Cloudflare
  // upload and are checked against their digests there, so a store object
  // lost out of band fails the deployment before cutover. The exception is a
  // module the upload takes from the live release pack (Durable
  // Objects, design doc 0098): that deploy can go live while its index names
  // a missing store key, and the next CLI deploy uploads the module again.
  const workerFiles: Array<WorkerModule> = [];
  const modules = operation.payload.modules;
  const inputStartedAt = Date.now();
  const listStaged = modules.some((module) => !isWorkerModuleStoreKey(module.key));
  const staged = listStaged
    ? await listR2Objects(env.STATIC_ASSETS_R2, operation.input_prefix)
    : new Map<string, { size: number }>();
  for (const module of modules) {
    const fromStore = isWorkerModuleStoreKey(module.key);
    const size = fromStore ? module.size : staged.get(module.key)?.size;
    if (size === undefined) {
      throw new Error('Durable deployment input is missing');
    }
    if (!fromStore && module.size !== undefined && module.size !== size) {
      throw new Error('Durable deployment input digest mismatch');
    }
    workerFiles.push(deploymentInputModule(env.STATIC_ASSETS_R2, module, size));
  }
  console.info('[deployment-execution] input ready', {
    deploymentId: operation.id,
    authorizeMs: inputStartedAt - startedAt,
    inputMs: Date.now() - inputStartedAt,
    modules: modules.length,
    stagedListed: listStaged,
  });
  const executor = new Hono<ApiEnv>()
    .onError((error) => {
      throw error;
    })
    .use('*', async (context, next) => {
      context.set('db', db);
      context.set('user', actor);
      context.set('deployScope', operation.project_id);
      if (operation.payload.credentialId) {
        context.set('deployCredential', operation.payload.credentialId);
      }
      if (operation.payload.oauthApproval) {
        context.set('oauthApproval', operation.payload.oauthApproval);
      }
      if (operation.build_id) {
        context.set('deployBuild', operation.build_id);
      }
      context.set('deploymentExecution', { operation, workerFiles, budget });
      await next();
    })
    .post('/:id/deploy', projectAccess('deploy'), handleManifestOnlyDeploy);
  const response = await executor.fetch(
    new Request(`https://deployment.invalid/${operation.project_id}/deploy`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(operation.cli_version ? { 'x-void-cli-version': operation.cli_version } : {}),
      },
      body: JSON.stringify(operation.payload.body),
    }),
    env,
  );
  if (response.status !== 204) {
    const reason = (await rejectedAdmissionReason(response)) ?? ADMISSION_REJECTED_MESSAGE;
    // A rejected admitted input never entered the pipeline. No provider write
    // occurred, so its placeholder can be finalized without replaying it.
    await db.transaction(async (tx) => {
      await tx.execute(
        drizzleSql`SELECT id FROM projects WHERE id = ${operation.project_id} FOR UPDATE`,
      );
      const candidate = await getDeployment(tx, operation.id);
      if (!candidate || candidate.manifest !== null || candidate.status !== 'pending') {
        throw new Error('Admitted deployment needs reconciliation');
      }
      await updateDeploymentStatus(tx, operation.id, 'failed', reason, { force: true });
    });
    await appendDeploymentEvent(db, operation.id, ownerId, {
      event: 'error',
      message: reason,
      step: 'authorization',
    });
  }
}

app.get('/:id/deployments/:deploymentId/events', projectAccess('read'), async (context) => {
  const projectId = context.get('projectAccess').project.id;
  if (context.get('deployScope') && context.get('deployScope') !== projectId) {
    return apiError(context, 403, 'forbidden', WRONG_PROJECT_CREDENTIAL_MESSAGE);
  }
  const since = Number(context.req.query('since') ?? 0);
  if (!Number.isSafeInteger(since) || since < 0) {
    return apiError(
      context,
      400,
      'invalid_progress_cursor',
      'The progress cursor must be a non-negative integer.',
    );
  }
  const operation = await getDeploymentOperation(
    context.get('db'),
    context.req.param('deploymentId'),
  );
  if (!operation || operation.project_id !== projectId) {
    return apiError(
      context,
      404,
      'deployment_not_found',
      'This deployment could not be found in this project.',
    );
  }
  return context.json(deploymentEventPage(operation, since));
});

// Asked before the build by a deploy with `routing.subdomains`: the names it would answer, with a
// warning when their certificate couldn't be checked, or why not.
app.get('/:id/deploy/subdomains', projectAccess('deploy'), async (context) => {
  const { project } = context.get('projectAccess');
  if (project.status === 'deleting') {
    return projectDeleting(
      context,
      410,
      'Wait for deletion to finish before creating a replacement.',
    );
  }
  const inspected = await inspectProjectSubdomains(context.env, context.get('db'), project);
  if ('refusal' in inspected) {
    const { status, code, message } = inspected.refusal;
    return apiError(context, status, code, message);
  }
  const { hostname, certificateWarning } = inspected;
  return context.json({ hostname, certificateWarning });
});

// Deploy preflight — returns which assets need uploading based on diff with last deploy
app.post('/:id/deploy/preflight', projectAccess('deploy'), async (context) => {
  const { project } = context.get('projectAccess');
  const projectId = project.id;
  // Mirror /upload-urls and handleManifestOnlyDeploy: short-circuit when
  // the project is being torn down so callers get the more specific 410
  // before any body parsing or version-gate work. A stale CLI on a
  // deleting project should see "project is being deleted", not "upgrade
  // your CLI" — upgrading won't make the project come back.
  if (project.status === 'deleting') {
    return projectDeleting(
      context,
      410,
      'Wait for deletion to finish before creating a replacement.',
    );
  }
  // CLI version gate runs AFTER project authz + status so a stale CLI
  // hitting a missing/foreign/deleting project gets the more specific
  // 404/403/410 first instead of a misleading "upgrade your CLI" 426.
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

  const body = await context.req.json<{
    assetManifest: Record<string, { hash: string; size: number }>;
    hasWorker?: boolean;
    assetSegments?: boolean;
  }>();
  const { assetManifest } = body;
  const total = Object.keys(assetManifest).length;
  const perAssetReject = checkPerAssetUploadOrRespond(context, total, body.assetSegments === true);
  if (perAssetReject) {
    return perAssetReject;
  }
  // Both static and Worker deployments require the platform-owned scoped R2
  // copy. Provider asset deduplication and historical KV placement are not
  // evidence that the current serving store has these bytes.
  const valid =
    total <= DEPLOY_ASSET_LIMIT &&
    Object.values(assetManifest).every(
      (entry) =>
        entry &&
        typeof entry.hash === 'string' &&
        HEX_32_REGEX.test(entry.hash) &&
        Number.isSafeInteger(entry.size) &&
        entry.size >= 0,
    );
  if (!valid) {
    return context.json({ needed: Object.keys(assetManifest), total, skipped: 0 });
  }
  await ensureAssetLocationsBackfilled(context.env, context.get('db'), projectId);
  const needed = await planAssetUpload(
    context.get('db'),
    projectId,
    assetManifest,
    body.assetSegments === true,
    ASSET_SEGMENT_TARGET_BYTES,
  );
  return context.json({ needed, total, skipped: total - needed.length });
});

export default app;

export { databaseTimestampMs, settleDeploymentForSandboxDrain } from '../deploy/recovery.ts';

export { buildSandboxUploadBindings, hostRoomAndLiveClasses } from '../deploy/durable-bindings.ts';

export { clearIsrCache } from '../deploy/cache.ts';

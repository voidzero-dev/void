import { errorMessage } from '@void/deploy-core';
import { readJson, readText, within } from '@void/deploy-core/async';
import {
  anyMiddlewareMatcher,
  isClientManifest,
  OTHER_CACHE_POLICY_HEADERS,
  PUBLIC_FILE_CACHE_CONTROL,
  replaceCachePolicy,
  isStaleBuildReload,
  matchLiteralPattern,
  pagesPayloadFitsBuild,
  PAGES_BUILD_HEADER,
  PAGES_PROTOCOL_VERSION,
  redirectToHttps,
  namedFileUrl,
  sendsNamedFile,
  STORED_PAGE_PATH,
  VoidHeader,
} from '@void/edge';
import type { RewriteResult } from '@void/edge';
import { appCallErrorResponse, isWebSocketUpgrade } from '@void/edge/app-call';
import type { AppCallBindingProps } from '@void/edge/app-call';
import { PlatformHeader } from '@void/edge/platform-headers';
import {
  checkVoidCredential,
  isStrippedAtVoidEdge,
  stripAtVoidEdge,
} from '@void/edge/void-header-strip';
import {
  clientRevalidateResponse,
  isEventStreamResponse,
  jsonCacheResponse,
  pagesJsonFromCachedHtml,
} from '@void/isr/runtime';
import {
  PLATFORM_HEALTH_HOSTNAME_LABEL,
  platformHealthHostname,
  readPlatformApplication,
  resolvePlatformApplicationEnvironment,
} from '@void/platform';
import { platformDisabled } from '@voidcloud/api/platform-gate';
import {
  domainRouteKey,
  previewRouteKey,
  readQueueRoute,
  readRecentAssetDeployments,
  readRoutingEntry,
  recentAssetDeploymentsKey,
} from '@voidcloud/api/routing-records';
import type { RoutingEntry } from '@voidcloud/api/routing-records';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { getPath } from 'hono/utils/url';
import { forwardProjectAccess, projectAccessVerifier } from './access.ts';
import { readAnalyticsSetting } from './analytics-setting.ts';
import { deliverAppCall, issuePersonGrant } from './app-call.ts';
import {
  findListedAsset,
  openDeploymentAssetIndex,
  resolveDeploymentAsset,
  STATIC_ASSET_HEDGE_DELAY_MS,
  StaticAssetReadError,
  staticAssetHedgeDelayMs,
} from './asset-index.ts';
import type {
  DeploymentAsset,
  DeploymentAssetIndex,
  ListedDeploymentAsset,
  ResolvedDeploymentAsset,
} from './asset-index.ts';
import {
  answerWithFile,
  isBuildPath,
  isDeployedFile,
  MissingFileBytes,
  sendRecentFile,
} from './deployed-file.ts';
import type { DeployedFileAnswer, DeployedFileRequest } from './deployed-file.ts';
import type { Env } from './env.ts';
import { createErrorResponse, createMaintenanceResponse } from './error-page.ts';
import { applyDeploymentHeaders, applyHeaderRules, applyPageHeaders } from './headers.ts';
import { extractSubdomainSlug } from './hostname.ts';
import {
  readIsrCache,
  writeIsrCache,
  deleteIsrCache,
  isStale,
  isrCacheResponse,
  isrEdgeCacheKey,
  isrEdgeCacheKeyJson,
  optsOutOfStore,
  pageToStore,
  storedNowResponse,
  hasCurrentPagesJsonCachePolicy,
  hasCurrentSharedCachePolicy,
  hasSharedCacheOptOut,
  isPageRedirect,
  isSharedCacheableResponse,
  usesCspNonce,
  markSharedCachePolicy,
  resolveRevalidateTtl,
  resolvePageTtl,
  isDottedPathIsrEligible,
  shouldBypassIsr,
  isFrameworkDocumentRequest,
  isHtmlResponse,
  extractPageDataFromHtml,
  normalizePageDataForJsonCache,
} from './isr.ts';
import { createLimitResponse } from './limit-response.ts';
import { recordPlatformLog, recordRequest, sendUsageEvent } from './metering.ts';
import type { FailureKind, RequestType } from './metering.ts';
import { classifyPageView } from './page-view.ts';
import type { PageView } from './page-view.ts';
import { applicationEdgeCache, resolveProjectHostname } from './project-hostname.ts';
import { isProjectSuspended } from './project-suspension.ts';
import { classifyDynamicRequestType, hasExtension, isApiPath } from './request-type.ts';
import { applyRoutingRules, mergeQueryIntoLocation } from './routing-rules.ts';
import { getContentType, resolveAssetContentType, safeDecodePathname } from './static.ts';
import type { AssetConfig } from './static.ts';
import { getWorker, isReservedWorkerPath, rebuildRequest } from './user-worker.ts';
import {
  buildVariantOriginalUrl,
  exactQueryAllowlist,
  hasUnlistedQueryParams,
} from './variant-key.ts';
import {
  dispatchDeadline,
  DispatchTimeoutError,
  remainingTimeoutBudget,
  resolveTimeoutMs,
  StaticAssetBudget,
  withDelayedHedge,
} from './with-timeout.ts';

// A failed read relays the batch rather than holding it.
async function pausesQueueRelay(env: Env, projectId: string): Promise<boolean> {
  try {
    return await isProjectSuspended(env, projectId);
  } catch (error) {
    console.error(`[queue-relay] suspension check failed project="${projectId}"; relaying`, error);
    return false;
  }
}

type QueueRelayHeaders = {
  'Content-Type': 'application/json';
  'x-void-internal'?: string;
};

const RECENT_ASSET_LOOKUP_TIMEOUT_MS = 1000;
// The recent-deployments list names at most RECENT_ASSET_DEPLOYMENT_LIMIT IDs.
const RECENT_ASSET_DEPLOYMENTS_READ_LIMIT = 64 * 1024;
// A deployment's .vite/manifest.json. KV's largest value, far above any real
// client manifest.
const BUILD_MANIFEST_READ_LIMIT = 25 * 1024 * 1024;
// The recent-deployments list can name a deployment whose manifest write has
// not reached this location. KV caches a miss like a hit, so these reads use a
// short TTL: the routed deployment's own read of the same key must not inherit
// a day-long miss once routing catches up.
const RECENT_DEPLOYMENT_MANIFEST_CACHE_TTL = 60;
const PLATFORM_QUEUE_RETRY_DELAY_SECONDS = 300;
// Batches of a project whose owner an administrator suspended wait here. Each
// retry uses one of the queue's max_retries (3 unless the app sets maxRetries),
// so a message survives about one hour per retry, and a queue with maxRetries 0
// drops it on the first suspended delivery. Delivery resumes within about an
// hour of a restore.
const SUSPENDED_PROJECT_QUEUE_RETRY_DELAY_SECONDS = 3600;
// A relay the Worker rejects for its token is retried after the queue routing
// entry (read with cacheTtl 60) has had time to catch up with a token rotation,
// so one rotation costs a message about one attempt instead of all of them.
const QUEUE_TOKEN_REJECTED_RETRY_DELAY_SECONDS = 120;
const PLATFORM_STATIC_ASSET_TIMEOUT: FailureKind = 'platform-static-asset-timeout';
const PLATFORM_STATIC_ASSET_ERROR: FailureKind = 'platform-static-asset-error';
const PLATFORM_STATIC_ASSET_MISSING: FailureKind = 'platform-static-asset-missing';

// How long a STALE ISR entry may keep being served without a successful refresh
// before a background revalidation evicts it. Measured from when the entry became
// STALE (`createdAt + ttl`), NOT from creation — so an entry with a long TTL still
// gets the full grace of STALE tolerance and a transient failure right after expiry
// does not evict immediately. Bounds the "serve stale forever" window for a
// permanently-removed page (origin now 404s and falls back to a non-cacheable shell,
// so the entry can neither refresh nor authoritatively opt-out-evict) while staying
// far above any transient deploy-race 404 so normal stale-while-revalidate is intact.
const ISR_STALE_EVICT_GRACE_SECONDS = 86_400; // 24h of STALE tolerance

/**
 * Whether Cloudflare Access may treat this path as part of the `/health`
 * exception on the platform health hostname. Access covers the subpaths of a
 * destination path. It may see the URL as sent or after the zone's URL
 * normalization, and its handling of case and of prefixes such as `/healthz`
 * is undocumented, so this matches the broadest reading of each.
 */
function platformHealthExceptionPath(request: Request, url: URL): boolean {
  const rawPath = request.url
    .replace(/^[a-z][a-z\d+.-]*:\/\/[^/\\?#]*/i, '')
    .replace(/[?#].*$/s, '');
  return [rawPath, url.pathname].some((path) => {
    let decoded = path;
    try {
      decoded = decodeURIComponent(path);
    } catch {
      // Malformed escapes are matched as sent.
    }
    return decoded
      .replaceAll(/[\\/]+/g, '/')
      .toLowerCase()
      .startsWith('/health');
  });
}

// Fast body-less response for an operation bounded by a `dispatchDeadline` that
// stalled past the budget. `X-Void-Timeout` names the stalled operation for
// observability; 503s advertise a short `Retry-After` so clients back off.
function timeoutResponse(status: number, label: string): Response {
  return new Response(null, {
    status,
    headers: {
      'X-Void-Timeout': label,
      ...(status === 503 ? { 'Retry-After': '5' } : {}),
    },
  });
}

function staticAssetFailureResponse(kind: FailureKind): Response {
  if (kind === PLATFORM_STATIC_ASSET_TIMEOUT) {
    return timeoutResponse(503, 'static-asset');
  }
  return new Response(null, {
    status: 503,
    headers: {
      'X-Void-Storage-Error':
        kind === PLATFORM_STATIC_ASSET_MISSING ? 'static-asset-missing' : 'static-asset-read',
      'Retry-After': '5',
    },
  });
}

async function populateJsonEdgeCache(
  cache: Cache,
  cacheKey: Request,
  response: Response,
  ttl: number,
  state: 'HIT' | 'MISS',
): Promise<void> {
  const fromHeader = response.headers.get('x-void-page-data');
  const pageData = fromHeader
    ? normalizePageDataForJsonCache(fromHeader)
    : extractPageDataFromHtml(await response.clone().text());
  if (!pageData) {
    return;
  }
  await cache.put(cacheKey, jsonCacheResponse(pageData, ttl, state, response.headers));
}

/** A page as the edge cache keeps it. */
function sharedPageCopy(page: Response, ttl: number): Response {
  const headers = new Headers(page.headers);
  headers.set('x-isr-cache', 'HIT');
  headers.set('Cache-Control', `public, s-maxage=${ttl}, max-age=0, must-revalidate`);
  markSharedCachePolicy(headers);
  headers.delete('set-cookie');
  headers.delete('x-void-page-data');
  return new Response(page.clone().body, { status: page.status, headers });
}

/**
 * Lets the app's middleware decide about a stored page. The page is the body of a request below
 * `/__void/`, which no visitor can send, and the app answers it as the visitor's own request, with
 * the page in place of rendering one. Null when the app doesn't know the request. `isUsed` is false
 * when middleware answered, or when another page did.
 */
async function handOverStoredPage(
  worker: Fetcher,
  request: Request,
  page: Response,
  signal: AbortSignal,
): Promise<{ answer: Response; isUsed: boolean } | null> {
  const url = new URL(request.url);
  url.pathname = STORED_PAGE_PATH + url.pathname;
  const headers = new Headers(request.headers);
  headers.delete(VoidHeader.PageHeaders.name);
  headers.set(VoidHeader.StoredPage.name, JSON.stringify([...page.headers]));
  const answer = await worker.fetch(
    new Request(url, {
      method: 'POST',
      // A redirect from middleware is for the visitor.
      redirect: 'manual',
      headers,
      body: page.body,
      cf: request.cf,
      signal,
      // @ts-expect-error -- duplex required for streaming bodies in CF Workers
      duplex: 'half',
    }),
  );
  const use = answer.headers.get(VoidHeader.StoredPage.name);
  if (use !== null) {
    return { answer, isUsed: use === 'used' };
  }
  await answer.body?.cancel();
  return null;
}

type SharedIsrEntry = Readonly<{
  projectId: string;
  deploymentId: string;
  host: string;
  pathname: string;
  originalUrl?: string;
  htmlKey: Request;
  jsonKey: Request;
}>;

async function deleteSharedIsrEntry(env: Env, entry: SharedIsrEntry): Promise<void> {
  await Promise.all([
    deleteIsrCache(
      env,
      entry.projectId,
      entry.deploymentId,
      entry.host,
      entry.pathname,
      entry.originalUrl,
    ),
    applicationEdgeCache.delete(entry.htmlKey),
    applicationEdgeCache.delete(entry.jsonKey),
  ]);
}

/** The path a rewrite leads to. A deployment without `filesFirst` was made for the rule's own text. */
const rewrittenPath = (rewrite: RewriteResult, { filesFirst }: RoutingEntry): string =>
  filesFirst ? rewrite.pathname : rewrite.destination;

/** What the app is told about a rewritten request. */
function rewriteHeaders(headers: Headers, rewrite: RewriteResult, originalUrl: string): void {
  headers.set('X-Void-Original-URL', originalUrl);
  headers.delete(VoidHeader.NamedFile.name);
  if (sendsNamedFile(rewrite)) {
    headers.set(VoidHeader.NamedFile.name, '1');
  }
}

/** Whether the app has nothing at a path, so that a fallback rule applies. */
function isUnansweredPath({ headers, status }: Response, routing: RoutingEntry): boolean {
  const mark = headers.get('X-Void-No-Match');
  if (routing.type !== 'void') {
    return status === 404;
  }
  // An app with `filesFirst` marks every such answer, also the shell that it sends as a 200.
  return routing.filesFirst
    ? mark !== null && (status === 404 || headers.get('Cache-Control') === 'no-store')
    : mark === '1' && status === 404;
}

async function applyWorkerFallbackRules(opts: {
  response: Response;
  worker: Pick<Fetcher, 'fetch'>;
  dispatchReq: Request;
  routing: RoutingEntry;
  pathname: string;
  url: URL;
  originalRequestUrl: string;
  originalUrlHeader?: string;
  originalUrlVariant?: string;
  deadline?: Readonly<{ startedAt: number; timeoutMs: number }>;
  /** Answers without the app when the rule leads to a file, with `filesFirst`. */
  sendFile?: (fallback: RewriteResult) => Promise<DeployedFileAnswer>;
}): Promise<{
  response: Response;
  pathname: string;
  originalUrlVariant?: string;
  applied: boolean;
  /** Whether the rule named an HTML file. */
  isNamedFile?: boolean;
  /** The response is this answer, which has its header rules. */
  file?: DeployedFileAnswer;
}> {
  const unchanged = {
    response: opts.response,
    pathname: opts.pathname,
    originalUrlVariant: opts.originalUrlVariant,
    applied: false,
  };
  if (!opts.routing.fallbackRules?.length || !isUnansweredPath(opts.response, opts.routing)) {
    return unchanged;
  }

  const fallback = applyRoutingRules(opts.pathname, opts.routing.fallbackRules, opts.url.hostname);
  if (fallback?.type !== 'rewrite') {
    return unchanged;
  }

  void opts.response.body?.cancel();
  const file = await opts.sendFile?.(fallback);
  if (file?.response) {
    return { ...unchanged, response: file.response, applied: true, file };
  }
  const fallbackHeader = opts.originalUrlHeader ?? opts.originalRequestUrl;
  const originalUrlVariant =
    opts.originalUrlVariant ??
    buildVariantOriginalUrl(opts.originalRequestUrl, opts.pathname, opts.routing.queryAllowlist);
  const fallbackUrl = new URL(opts.url.toString());
  const pathname = rewrittenPath(fallback, opts.routing);
  fallbackUrl.pathname = pathname;
  const fallbackRequest = rebuildRequest(opts.dispatchReq, fallbackUrl.toString(), (headers) =>
    rewriteHeaders(headers, fallback, fallbackHeader),
  );

  return {
    response:
      opts.deadline === undefined
        ? await opts.worker.fetch(fallbackRequest)
        : await within(
            dispatchDeadline(opts.deadline.timeoutMs, 'dispatch', opts.deadline.startedAt),
            (signal) => opts.worker.fetch(fallbackRequest, { signal }),
          ),
    pathname,
    originalUrlVariant,
    applied: true,
    isNamedFile: sendsNamedFile(fallback),
  };
}

function buildFallbackOriginalUrlVariant(
  requestUrl: string,
  pathname: string,
  requestHost: string,
  routing: RoutingEntry,
  originalUrlVariant: string | undefined,
): string | undefined {
  // ISR keys a request by its allowlisted query params. A redirect-rule rewrite
  // already built that variant. Fallback rewrites are discovered after the
  // first worker/static miss, but ISR needs the read key before dispatching: if
  // a fallback rule can handle this pathname, use the same original-URL variant
  // a later fallback dispatch would expose via X-Void-Original-URL so
  // query-allowlisted renders cannot collide with the direct ISR key. A direct
  // request keys on its allowlisted params too, and keeps the bare key when it
  // has none.
  if (originalUrlVariant) {
    return originalUrlVariant;
  }
  const variant = buildVariantOriginalUrl(requestUrl, pathname, routing.queryAllowlist);
  const fallback = routing.fallbackRules?.length
    ? applyRoutingRules(pathname, routing.fallbackRules, requestHost)
    : undefined;
  if (fallback?.type === 'rewrite') {
    return variant;
  }
  return new URL(variant).search ? variant : undefined;
}

function resolveCachedWfpFallbackPathname(
  pathname: string,
  routing: RoutingEntry,
  requestHost: string,
): string | undefined {
  const fallback = applyRoutingRules(pathname, routing.fallbackRules, requestHost);
  return fallback?.type === 'rewrite' ? rewrittenPath(fallback, routing) : undefined;
}

// CF's error text for WC-4511 asset dedupe poisoning. Not guaranteed
// stable — monitor fallback telemetry if CF's worker-runtime changes.
const CF_ASSETS_STUB_MARKER = 'Assets have not yet been deployed to this script';
const CF_ASSETS_STUB_MAX_LENGTH = 200;

function isLikelyCfAssetStub(response: Response): boolean {
  if (response.status !== 200) {
    return false;
  }
  const contentType = response.headers.get('content-type')?.toLowerCase();
  if (!contentType?.startsWith('text/plain')) {
    return false;
  }
  const contentLengthRaw = response.headers.get('content-length');
  if (!contentLengthRaw) {
    return false;
  }
  const contentLength = Number.parseInt(contentLengthRaw, 10);
  return contentLength > 0 && contentLength < CF_ASSETS_STUB_MAX_LENGTH;
}

/**
 * Whether the routed deployment answered a hashed-asset path without the asset:
 * a 404, or the HTML shell that `not_found_handling` serves for an unknown path.
 */
function isHashedAssetMiss(response: Response): boolean {
  if (response.status === 404) {
    return true;
  }
  return response.status === 200 && isHtmlResponse(response);
}

/**
 * Serve a hashed asset the routed deployment does not have from another recent
 * deployment of the same project.
 *
 * A page and its assets can resolve against different deployments: routing
 * records are read from KV with a 60 s cache, so requests see the old or the new
 * record for a while after a cutover, and a page loaded before it keeps
 * requesting the old files. Hashed file names are content-addressed, so a file
 * found in any recent deployment's manifest is the one the page asked for.
 *
 * Best effort: any failure returns null and the caller keeps its own answer.
 */
async function serveRecentDeploymentAsset(
  env: Env,
  routing: RoutingEntry,
  pathname: string,
  dispatchTimeoutMs: number,
): Promise<Response | null> {
  const timeoutMs = Number.isFinite(dispatchTimeoutMs)
    ? Math.min(dispatchTimeoutMs, RECENT_ASSET_LOOKUP_TIMEOUT_MS)
    : dispatchTimeoutMs;
  const routedId = routing.staticDeploymentId ?? routing.assetManifestId;
  const startedAt = Date.now();
  try {
    const raw = await within(
      dispatchDeadline(timeoutMs, 'static-asset', startedAt),
      async (signal) => {
        const list = await env.STATIC_ASSETS_R2.get(recentAssetDeploymentsKey(routing.projectId));
        return list && readText(list.body, { limit: RECENT_ASSET_DEPLOYMENTS_READ_LIMIT, signal });
      },
    );
    const deploymentIds = readRecentAssetDeployments(raw).deployments;
    // Newest first, one at a time: the first other deployment usually has it.
    for (const deploymentId of deploymentIds) {
      if (deploymentId === routedId) {
        continue;
      }
      let listed: ListedDeploymentAsset | null = null;
      let buildAsset: DeploymentAsset | undefined;
      try {
        const assetIndex = await openDeploymentAssetIndex(
          env,
          deploymentId,
          routing.projectId,
          new StaticAssetBudget(remainingTimeoutBudget(startedAt, timeoutMs)),
          RECENT_DEPLOYMENT_MANIFEST_CACHE_TTL,
        );
        if (assetIndex) {
          [listed, buildAsset] = await Promise.all([
            findListedAsset(assetIndex, pathname),
            assetIndex.file('/.vite/manifest.json'),
          ]);
        }
      } catch {
        // A deployment whose index cannot be read is skipped, like one without the file.
      }
      if (!listed || !buildAsset) {
        continue;
      }
      const { path } = listed;
      // The same directory can contain both fingerprinted build outputs and public files.
      const build = await fetchStaticAsset(
        env,
        buildAsset,
        '/.vite/manifest.json',
        routing.projectId,
        deploymentId,
        remainingTimeoutBudget(startedAt, timeoutMs),
      );
      const metadata =
        build &&
        (await within(dispatchDeadline(timeoutMs, 'static-asset', startedAt), (signal) =>
          readJson(build, { limit: BUILD_MANIFEST_READ_LIMIT, signal }, (value) =>
            isClientManifest(value) ? value : null,
          ),
        ).catch(() => null));
      if (
        !metadata ||
        !Object.values(metadata).some((entry) => entry.immutableFiles?.includes(path.slice(1)))
      ) {
        continue;
      }
      const asset = await fetchStaticAsset(
        env,
        listed.asset,
        path,
        routing.projectId,
        deploymentId,
        remainingTimeoutBudget(startedAt, timeoutMs),
      );
      if (asset) {
        console.log(
          JSON.stringify({
            event: 'recent-deployment-asset',
            projectId: routing.projectId,
            routedDeploymentId: routedId,
            deploymentId,
            pathname,
            ts: Date.now(),
          }),
        );
        const response = new Response(asset.body, asset);
        response.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
        return response;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** What describes the body of a missing file's answer. */
const MISSING_FILE_HEADERS = [
  'Accept-Ranges',
  'Content-Digest',
  'Content-Disposition',
  'Content-Encoding',
  'Content-Length',
  'Content-MD5',
  'Content-Range',
  'Content-Type',
  'Digest',
  'ETag',
  'Last-Modified',
  'Repr-Digest',
  'Transfer-Encoding',
];

/**
 * Whether an answer says that nothing has this path, so that no header rule may make it last. Takes
 * the app's own response: a rule isn't its choice.
 */
function isMissingPath(
  { headers, status }: Response,
  isAppFirst: boolean,
  isInBuild: boolean,
): boolean {
  const policy = headers.get('Cache-Control');
  const isMarked = headers.has('X-Void-No-Match') || headers.get('X-Void-Asset-Miss') === '1';
  if (status !== 404) {
    // A Void app sends its shell for a missing path. Another app's answer that was passed on can have
    // the mark too, and keeps the policy it came with.
    return isMarked && policy === 'no-store';
  }
  if (isMarked || policy === 'no-store') {
    return true;
  }
  // A framework, and an app that an older Void built, says nothing. Then it's a missing file of the
  // build, unless the app chose a policy. Cloudflare's own 404 page has the default one.
  return (
    isInBuild &&
    !isAppFirst &&
    (policy === null || policy === PUBLIC_FILE_CACHE_CONTROL) &&
    !OTHER_CACHE_POLICY_HEADERS.some((name) => headers.has(name))
  );
}

/**
 * The app's answer with the header rules of the path that answered, which a fallback rule can have
 * changed. `received` is the answer as the app sent it.
 */
function applyAnswerHeaders(
  answer: Response,
  pathname: string,
  routing: RoutingEntry,
  { received = answer, isAppFirst }: { received?: Response; isAppFirst: boolean },
): Response {
  const ruled = applyDeploymentHeaders(answer, pathname, routing);
  if (!routing.filesFirst || !isMissingPath(received, isAppFirst, isBuildPath(routing, pathname))) {
    return ruled;
  }
  // The next deploy can add it, so no rule may make that last.
  const kept = new Response(ruled.body, ruled);
  replaceCachePolicy(kept.headers, 'no-store');
  return kept;
}

// Serve the requested asset from platform R2/KV using the mirror written
// on deploy. Returns null if the routing entry lacks a manifest, the
// manifest is missing from KV, or the path/hash cannot be resolved. The
// caller turns that confirmed poison-stub fallback miss into an attributed
// platform 503 so no successful cache entry can be written.
async function serveWfpAssetFallback(
  env: Env,
  routing: RoutingEntry,
  pathname: string,
  timeoutMs = 10_000,
  fallbackPathname?: string,
  findRecent?: () => Promise<Response | null>,
): Promise<{ response: Response; pathname: string } | null> {
  if (!routing.assetManifestId) {
    return null;
  }
  const assetIndex = await openDeploymentAssetIndex(
    env,
    routing.assetManifestId,
    routing.projectId,
    new StaticAssetBudget(timeoutMs),
  );
  if (!assetIndex) {
    return null;
  }
  const assetConfig: AssetConfig = routing.assetConfig ?? { not_found_handling: 'none' };
  let resolvedPathname = pathname;
  const answer = await resolveDeploymentAsset(assetIndex, pathname, assetConfig, findRecent);
  if ('recent' in answer) {
    return { response: answer.recent, pathname };
  }
  let { resolved } = answer;
  if ((!resolved || resolved.notFound) && fallbackPathname && fallbackPathname !== pathname) {
    const fallbackResolved = await assetIndex.resolve(fallbackPathname, assetConfig);
    if (fallbackResolved && !fallbackResolved.notFound) {
      resolved = fallbackResolved;
      resolvedPathname = fallbackPathname;
    }
  }
  if (!resolved) {
    return null;
  }
  if (resolved.redirect) {
    return {
      response: new Response(null, {
        status: 308,
        headers: { Location: resolved.redirect },
      }),
      pathname: resolvedPathname,
    };
  }
  const assetResponse = await fetchStaticAsset(
    env,
    resolved.asset,
    resolved.path,
    routing.projectId,
    routing.assetManifestId,
    assetIndex.budget.remaining(),
  );
  if (!assetResponse) {
    return null;
  }
  return {
    response: new Response(assetResponse.body, {
      status: resolved.notFound ? 404 : 200,
      headers: assetResponse.headers,
    }),
    pathname: resolvedPathname,
  };
}

function logWfpAssetFallback(
  routing: RoutingEntry,
  pathname: string,
  userAgent: string | null,
): void {
  console.log(
    JSON.stringify({
      event: 'wfp-asset-fallback',
      projectId: routing.projectId,
      deploymentId: routing.assetManifestId,
      pathname,
      userAgent,
      ts: Date.now(),
    }),
  );
}

async function maybeServeWfpAssetFallback(opts: {
  env: Env;
  routing: RoutingEntry;
  pathname: string;
  response: Response;
  userAgent: string | null;
  timeoutMs?: number;
  deadline?: Readonly<{ startedAt: number; timeoutMs: number }>;
  fallbackPathname?: string;
  /** For a hashed asset, see `resolveDeploymentAsset`. */
  findRecent?: () => Promise<Response | null>;
}): Promise<{
  response: Response;
  failureKind?: FailureKind;
  pathname: string;
  /** Dispatch gave up on the app's answer and wrote this one. */
  timedOut?: true;
}> {
  const startedAt = opts.deadline?.startedAt ?? Date.now();
  const timeoutMs = opts.deadline?.timeoutMs ?? opts.timeoutMs ?? 10_000;
  if (isEventStreamResponse(opts.response)) {
    return { response: opts.response, pathname: opts.pathname };
  }
  if (!isLikelyCfAssetStub(opts.response)) {
    return { response: opts.response, pathname: opts.pathname };
  }
  let stubConfirmed = false;
  let fallback: { response: Response; pathname: string } | null;
  try {
    const body = await within(dispatchDeadline(timeoutMs, 'static-asset', startedAt), (signal) =>
      readText(opts.response.clone(), { limit: CF_ASSETS_STUB_MAX_LENGTH, signal }),
    );
    if (!body.includes(CF_ASSETS_STUB_MARKER)) {
      return { response: opts.response, pathname: opts.pathname };
    }
    stubConfirmed = true;
    fallback = await serveWfpAssetFallback(
      opts.env,
      opts.routing,
      opts.pathname,
      remainingTimeoutBudget(startedAt, timeoutMs),
      opts.fallbackPathname,
      opts.findRecent,
    );
  } catch (error) {
    // Once the CF poison stub is confirmed, never pass its HTTP 200 through:
    // callers may cache successful responses. Surface an attributed platform
    // 503 instead so the failure is retryable without poisoning edge/ISR caches.
    if (error instanceof DispatchTimeoutError) {
      if (!stubConfirmed) {
        return {
          response: timeoutResponse(503, 'dispatch'),
          pathname: opts.pathname,
          timedOut: true,
        };
      }
      return {
        response: staticAssetFailureResponse(PLATFORM_STATIC_ASSET_TIMEOUT),
        failureKind: PLATFORM_STATIC_ASSET_TIMEOUT,
        pathname: opts.pathname,
      };
    }
    if (error instanceof StaticAssetReadError) {
      return {
        response: staticAssetFailureResponse(PLATFORM_STATIC_ASSET_ERROR),
        failureKind: PLATFORM_STATIC_ASSET_ERROR,
        pathname: opts.pathname,
      };
    }
    throw error;
  }
  if (!fallback) {
    console.error(
      JSON.stringify({
        event: 'wfp-asset-fallback-missing',
        projectId: opts.routing.projectId,
        deploymentId: opts.routing.assetManifestId,
        pathname: opts.pathname,
        ts: Date.now(),
      }),
    );
    return {
      response: staticAssetFailureResponse(PLATFORM_STATIC_ASSET_MISSING),
      failureKind: PLATFORM_STATIC_ASSET_MISSING,
      pathname: opts.pathname,
    };
  }
  logWfpAssetFallback(opts.routing, fallback.pathname, opts.userAgent);
  return fallback;
}

/** What the entry point needs to know about an answer; `fetch` below fills it in. */
type DispatchOutcome = {
  /** The hostname is one level below a project's own, whether or not such a project exists. */
  subdomain?: boolean;
  /** The answer came from the app's code or one of its files, not from dispatch. */
  answeredByApp?: boolean;
};

const dispatcher = {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
    privatePreview = false,
    outcome: DispatchOutcome = {},
  ): Promise<Response> {
    env = await resolvePlatformApplicationEnvironment(env);
    const subdomainSlug = projectSubdomainSlug(request, env);
    outcome.subdomain = subdomainSlug !== null;
    // Record 0103: dispatch checks the one credential it reads, then strips every credential and
    // every header a Void hop asserts. Dispatch sets its own after this, so app code only sees the
    // copies dispatch verified and never a secret.
    const installerProbe = checkVoidCredential(
      request.headers,
      PlatformHeader.ProbeAuth,
      env.PLATFORM_HEALTH_PROBE_TOKEN,
    );
    if ([...request.headers.keys()].some((name) => isStrippedAtVoidEdge(name, 'request'))) {
      request = rebuildRequest(request, request.url, (headers) => {
        stripAtVoidEdge(headers, 'request');
      });
    }
    const url = new URL(request.url);
    if (
      !env.PLATFORM_INSTALLATION_ID &&
      url.pathname === '/health' &&
      request.headers.get('X-Health-Check') === 'void-admin'
    ) {
      return Response.json({ ok: true });
    }
    // The installer proves the complete cutover while the public routing gate
    // remains closed. This endpoint exposes no application data and is already
    // reserved for the installer's exact health-check header.
    if (installerProbe && url.pathname === '/health') {
      return Response.json({
        ok: true,
        ...(env.PLATFORM_APPLICATION ? { installationId: env.PLATFORM_INSTALLATION_ID } : {}),
      });
    }
    // Project Zero Trust leaves `/health` on this hostname outside Cloudflare
    // Access for the probe above. Nothing else on that path may reach a
    // project; every other path stays behind Access and is routed normally.
    if (
      url.hostname.startsWith(`${PLATFORM_HEALTH_HOSTNAME_LABEL}.`) &&
      url.hostname === platformHealthHostname(readPlatformApplication(env)) &&
      platformHealthExceptionPath(request, url)
    ) {
      return createErrorResponse(request, 404, 'Not Found', { 'Cache-Control': 'no-store' });
    }
    if (
      env.PLATFORM_TRAFFIC_STATE === 'staging' ||
      env.PLATFORM_TRAFFIC_STATE === 'sandbox-drain' ||
      (await platformDisabled(env))
    ) {
      return createMaintenanceResponse(request);
    }
    const startTime = Date.now();
    // Keep platform storage/background work bounded. Foreground user workers
    // follow the client's lifetime unless the operator configures a deadline:
    // returning early can cancel a mutation after its external side effect.
    const timeoutMs = resolveTimeoutMs(env.DISPATCH_TIMEOUT_MS);
    const workerTimeoutMs = resolveTimeoutMs(env.DISPATCH_TIMEOUT_MS, 0);

    // Block Void-internal routes from external HTTP access, at the edge so we don't rely solely
    // on worker-side token checks.
    if (isReservedWorkerPath(getPath(request))) {
      return createErrorResponse(request, 404, 'Not Found');
    }

    const selected: Awaited<ReturnType<typeof resolveProjectHostname>> = subdomainSlug
      ? { slug: subdomainSlug, workersDev: false }
      : await resolveProjectHostname(url.hostname, env);
    const slug = selected.slug;
    if (selected.workersDev && !selected.projectId) {
      return createErrorResponse(request, 404, 'Not Found');
    }
    const routingKey = slug ?? domainRouteKey(url.hostname);

    let routingRaw = await env.ROUTING.get(
      privatePreview ? previewRouteKey(routingKey) : routingKey,
      {
        cacheTtl: 60,
      },
    );
    let previewRoute = privatePreview;
    if (!routingRaw && !privatePreview && !subdomainSlug && slug?.startsWith('preview-')) {
      routingRaw = await env.ROUTING.get(previewRouteKey(routingKey), { cacheTtl: 60 });
      previewRoute = true;
    }
    if (!routingRaw) {
      return createErrorResponse(request, 404, 'Not Found', {
        'Cache-Control': 'public, max-age=30',
      });
    }

    const routing = readRoutingEntry(routingRaw);
    if (!routing) {
      console.error('Invalid persisted routing entry', { routingKey });
      return createErrorResponse(request, 503, 'Service Unavailable', {
        'Cache-Control': 'no-store',
      });
    }
    if (selected.projectId && selected.projectId !== routing.projectId) {
      return createErrorResponse(request, 404, 'Not Found');
    }
    if (subdomainSlug) {
      if (!routing.subdomains || privatePreview) {
        return createErrorResponse(request, 404, 'Not Found', {
          'Cache-Control': 'public, max-age=30',
        });
      }
      const redirect = redirectToHttps(request);
      if (redirect) {
        return redirect;
      }
    }
    // Keep omission distinct from false so a future platform default can change
    // without overriding an application's explicit opt-out.
    // Only pages link to the build's files, and those already moved to HTTPS.
    const skipsHttps = routing.filesFirst === true && isBuildPath(routing, url.pathname);
    if ((routing.alwaysUseHttps ?? false) && !skipsHttps) {
      const redirect = redirectToHttps(request);
      if (redirect) {
        return redirect;
      }
    }
    if (!privatePreview && (routing.privatePreview || previewRoute)) {
      if (!routing.privatePreview || !env.PREVIEW_API) {
        return createErrorResponse(request, 404, 'Not Found', { 'Cache-Control': 'no-store' });
      }
      const headers = new Headers(request.headers);
      headers.set('X-Void-Preview-URL', request.url);
      headers.delete('Authorization');
      return env.PREVIEW_API.fetch(
        new Request('https://preview.invalid/oauth/preview-serve/' + routing.projectId, {
          method: request.method,
          headers,
          body: request.body,
          redirect: 'manual',
        }),
      );
    }
    if (Boolean(routing.privatePreview) !== privatePreview) {
      return createErrorResponse(request, 404, 'Not Found', { 'Cache-Control': 'no-store' });
    }
    // Anyone can make up a project's subdomains, so they would fill the shared caches, and an app
    // that caches one by mistake would show it to others. Files don't change with the name, but
    // pages render for every request there.
    const usesSharedCache = !subdomainSlug;
    // Only a GET outside a preview and a project's subdomains can be a page view. Start the
    // setting read now so it has usually finished by the time `meter()` runs.
    const analyticsSetting =
      request.method === 'GET' && !previewRoute && !routing.privatePreview && !subdomainSlug
        ? readAnalyticsSetting(env.ROUTING, routing.projectId)
        : undefined;

    // Access normally rejects unauthenticated traffic before dispatch. This
    // independent assertion check makes an accidentally deleted or drifted
    // Access application fail closed instead of publishing the project.
    const accessIdentity = routing.zeroTrust
      ? await projectAccessVerifier.verify(
          url.hostname,
          request.headers.get('Cf-Access-Jwt-Assertion'),
          routing.zeroTrust,
        )
      : null;
    if (routing.zeroTrust && !accessIdentity) {
      return createErrorResponse(request, 403, 'Cloudflare Access authentication required', {
        'Cache-Control': 'no-store',
      });
    }

    const limitResponse = (resource: 'requests' | 'execution') =>
      createLimitResponse(
        request,
        {
          code: 'usage_limit',
          resource,
          reason: resource === 'requests' ? 'monthly_quota' : 'cpu',
          message:
            resource === 'requests'
              ? 'This app has reached its usage allowance. Please contact the app owner or try again later.'
              : 'This request exceeded its execution limit. Please try again.',
        },
        async () => {
          const deploymentId = routing.staticDeploymentId ?? routing.assetManifestId;
          if (!deploymentId) {
            return null;
          }
          const path = resource === 'requests' ? '/usage-limit.html' : '/execution-limit.html';
          const assetIndex = await openDeploymentAssetIndex(
            env,
            deploymentId,
            routing.projectId,
            new StaticAssetBudget(2000),
          );
          const asset = await assetIndex?.file(path);
          return asset
            ? fetchStaticAsset(env, asset, path, routing.projectId, deploymentId, 2000)
            : null;
        },
      );

    if (routing.suspended === 'requests_exceeded') {
      return limitResponse('requests');
    }
    if (routing.suspended) {
      return Response.json(
        { error: 'usage limit exceeded', reason: routing.suspended },
        { status: 429, headers: { 'Cache-Control': 'public, s-maxage=30, max-age=0' } },
      );
    }

    if (accessIdentity) {
      request = rebuildRequest(request, request.url, (headers) => {
        forwardProjectAccess(headers, accessIdentity, routing.projectId);
      });
    }
    let pathname = url.pathname;
    // A page view is counted under the URL the visitor opened, before any
    // rewrite or fallback below changes `pathname` or `url`.
    const viewPathname = url.pathname;
    const viewRequest = request;
    let sharedIsrEntry: SharedIsrEntry | undefined;
    let requestType: RequestType =
      request.headers.get('upgrade')?.toLowerCase() === 'websocket' ? 'websocket' : 'static';

    const meter = (response: Response, failureKind?: FailureKind) => {
      const responseBytes = isEventStreamResponse(response)
        ? 0
        : Number(response.headers.get('content-length') ?? 0);
      const usage = {
        projectId: routing.projectId,
        type: requestType,
        method: request.method,
        status: response.status,
        responseBytes,
        durationMs: Date.now() - startTime,
        slug: slug ?? url.hostname,
        ...(failureKind && { failureKind }),
        userAgent: viewRequest.headers.get('User-Agent'),
        path: viewPathname,
        host: url.hostname,
      };
      // Exactly one row per request: billing sums every row. A page view only
      // adds fields to that row, and any failure here falls back to the plain row.
      let view: PageView | null = null;
      // A project known to have analytics off skips the classify work.
      if (analyticsSetting && analyticsSetting.enabled !== false) {
        try {
          view = classifyPageView(viewRequest, response, viewPathname, routing, {
            previewRoute,
            host: url.hostname,
          });
        } catch (error) {
          console.error('[analytics] page-view classification failed', error);
        }
      }
      if (!view || !analyticsSetting || analyticsSetting.enabled === false) {
        recordRequest(env, usage);
      } else if (analyticsSetting.enabled) {
        recordRequest(env, usage, view);
      } else {
        const pendingView = view;
        // `done` settles within ANALYTICS_SETTING_DEADLINE_MS, so this write
        // happens long before Workers cancels `waitUntil` work.
        ctx.waitUntil(
          analyticsSetting.done.then((enabled) =>
            recordRequest(env, usage, enabled ? pendingView : undefined),
          ),
        );
      }
      if (routing.userId) {
        ctx.waitUntil(
          sendUsageEvent(env, {
            projectId: routing.projectId,
            userId: routing.userId,
            slug: slug ?? url.hostname,
            requests: 1,
            responseBytes,
            ...(response.status >= 500 && { status: response.status }),
            ...(failureKind && { failureKind }),
          }),
        );
      }
      // Cache API and upstream responses have immutable headers. Strip what the runtime asserts
      // to dispatch, such as its no-match signal and the shared cache stamp, only from this
      // writable client response.
      const res = new Response(response.body, response);
      stripAtVoidEdge(res.headers, 'response');
      res.headers.set('X-Hosted-By', 'void.cloud');
      return res;
    };
    const meterStaticAssetFailure = (kind: FailureKind) =>
      meter(staticAssetFailureResponse(kind), kind);
    // Every return of an answer the app's code or files gave. The rest are dispatch's own.
    const meterAppAnswer = (response: Response) => {
      outcome.answeredByApp = true;
      return meter(response);
    };

    // The user's worker blew the dispatch budget. It returned nothing, so it
    // logged nothing, and its own tail event records only `canceled` — which a
    // real client hang-up produces too. Dispatch is the only party that knows
    // it was the one that hung up, so it says so in the project's log stream.
    // Metering is unchanged; this only adds the explanation.
    const meterWorkerTimeout = () => {
      if (routing.workerName) {
        recordPlatformLog(env, {
          workerName: routing.workerName,
          method: request.method,
          url: request.url,
          status: 503,
          timeoutMs: workerTimeoutMs,
        });
      }
      return meter(timeoutResponse(503, 'dispatch'));
    };

    // Routing rules — redirects short-circuit, rewrites modify pathname
    // Two distinct values flow out of a rewrite:
    //   - `originalUrlVariant`: feeds the ISR variant key. Normalized via
    //     `routing.queryAllowlist` so an attacker can't fan out cache slots
    //     by varying `?utm`/`?cb`/etc.
    //   - `originalUrlHeader`: the X-Void-Original-URL surfaced to user
    //     workers for `c.originalUrl()`. Carries the full request URL —
    //     user code expects to see the actual URL the client sent.
    let originalUrlVariant: string | undefined;
    let originalUrlHeader: string | undefined;
    let isNamedFile = false;
    const rewriteTo = (rewrite: RewriteResult): void => {
      // Destination shape (path-absolute, no `//`, no `?`) is enforced by
      // the framework validator and re-checked by the API on manifest ingest
      // (see `packages/api/src/routes/deploy.ts`). Dispatch trusts those two
      // gates and does not re-validate here.
      originalUrlHeader = request.url;
      originalUrlVariant ??= buildVariantOriginalUrl(request.url, pathname, routing.queryAllowlist);
      pathname = rewrittenPath(rewrite, routing);
      url.pathname = pathname;
      isNamedFile = sendsNamedFile(rewrite);
      // The request the worker + ISR should see: the rewritten URL + the original-URL header.
      workerRequest = rebuildRequest(workerRequest, url.toString(), (headers) =>
        rewriteHeaders(headers, rewrite, request.url),
      );
    };
    let workerRequest = request;
    if (routing.redirectRules?.length) {
      const result = applyRoutingRules(pathname, routing.redirectRules, url.hostname);
      if (result?.type === 'redirect') {
        const location = mergeQueryIntoLocation(result.destination, url.search);
        return meter(
          new Response(null, { status: result.status, headers: { Location: location } }),
        );
      }
      if (result?.type === 'rewrite') {
        rewriteTo(result);
      }
    }

    // The app's middleware runs before a stored page, and the app says which headers of an answer are
    // the page's own. An app from before that leaves both to the router.
    const takesStoredPages = routing.pageMiddleware !== undefined;
    if (
      takesStoredPages &&
      request.method === 'GET' &&
      (routing.revalidate || routing.pages?.length) &&
      usesSharedCache &&
      !shouldBypassIsr(request)
    ) {
      workerRequest = rebuildRequest(workerRequest, workerRequest.url, (headers) =>
        headers.set(VoidHeader.PageHeaders.name, '1'),
      );
    }

    // Shared asset caches must not skip middleware on worker-first paths, even
    // when an older deployment or an allowed request already populated them.
    let workerFirst = workerRunsBeforeAssets(routing, pathname);
    // With `filesFirst`, a deployed file answers before the page cache and the app, except where the
    // deploy says that the app sees the request first.
    let appFirst = isWebSocketUpgrade(request) || workerFirst;
    const budget = new StaticAssetBudget(timeoutMs);
    let fileRequest: DeployedFileRequest = {
      env,
      ctx,
      request,
      routing,
      pathname,
      isNamedFile,
      usesSharedCache,
      timeoutMs,
      budget,
      read: (asset, path, deploymentId, budgetMs) =>
        fetchStaticAsset(env, asset, path, routing.projectId, deploymentId, budgetMs),
      readFromAssetLayer: async (path, range) => {
        if (!routing.workerName || workerRunsBeforeAssets(routing, path)) {
          return null;
        }
        return within(dispatchDeadline(budget.remaining(), 'static-asset'), (signal) =>
          getWorker(env, routing).fetch(
            new Request(new URL(path, url), range ? { headers: { Range: range } } : {}),
            { signal },
          ),
        );
      },
    };
    /** A fallback's destination gets what it would get as a request, except for another fallback. */
    const fallbackRequest = (rewrite: RewriteResult): DeployedFileRequest => ({
      ...fileRequest,
      routing: { ...routing, fallbackRules: undefined },
      pathname: rewrite.pathname,
      isNamedFile: sendsNamedFile(rewrite),
    });
    // The app has this deployment's files too, so it answers when they can't be read here.
    const sendFallbackFile = async (rewrite: RewriteResult): Promise<DeployedFileAnswer> =>
      routing.filesFirst && !workerRunsBeforeAssets(routing, rewrite.pathname)
        ? answerWithFile({
            ...fallbackRequest(rewrite),
            budget: new StaticAssetBudget(timeoutMs),
          }).catch(() => ({}))
        : {};
    const meterFileAnswer = (response: Response, { sendsFile }: DeployedFileAnswer): Response =>
      sendsFile ? meterAppAnswer(response) : meter(response);
    // Whether a deployed file is at this path, which metering needs of a path that the app answers.
    let isFile: boolean | undefined;
    if (routing.filesFirst) {
      try {
        if (!appFirst) {
          let answer = await answerWithFile(fileRequest);
          if (answer.fallback) {
            fileRequest = fallbackRequest(answer.fallback);
            rewriteTo(answer.fallback);
            workerFirst = workerRunsBeforeAssets(routing, pathname);
            appFirst = workerFirst;
            answer = workerFirst ? {} : await answerWithFile(fileRequest);
          }
          if (answer.response) {
            return meterFileAnswer(answer.response, answer);
          }
          isFile = answer.isFile;
        } else if (routing.ssr === true && hasExtension(pathname)) {
          isFile = await isDeployedFile(fileRequest).catch(() => undefined);
        }
        if (routing.staticDeploymentId) {
          return meterStaticAssetFailure(PLATFORM_STATIC_ASSET_MISSING);
        }
      } catch (error) {
        if (error instanceof DispatchTimeoutError) {
          return meterStaticAssetFailure(PLATFORM_STATIC_ASSET_TIMEOUT);
        }
        if (error instanceof MissingFileBytes) {
          logStaticAssetMissing(routing, error.path, error.asset);
          return meterStaticAssetFailure(PLATFORM_STATIC_ASSET_MISSING);
        }
        if (error instanceof StaticAssetReadError) {
          return meterStaticAssetFailure(PLATFORM_STATIC_ASSET_ERROR);
        }
        throw error;
      }
    }

    // Everything about files from here on is for a deployment without `filesFirst`.
    const hashedAssetRequest = Boolean(
      !routing.filesFirst &&
      routing.hashedAssetsPrefix &&
      request.method === 'GET' &&
      // An HTML response can be the SPA shell even when the request looks like a hashed document.
      !/\.html?$/i.test(pathname) &&
      pathname.startsWith('/' + routing.hashedAssetsPrefix + '/'),
    );
    // One lookup per request, whichever of the paths below needs it first.
    const hashedPathname = pathname;
    let recentAsset: Promise<Response | null> | undefined;
    const findRecentAsset = () =>
      (recentAsset ??= serveRecentDeploymentAsset(env, routing, hashedPathname, timeoutMs));
    // Edge-cache hashed static assets (immutable, content-addressed URLs)
    if (hashedAssetRequest && !workerFirst) {
      if (usesSharedCache && isSharedStaticCacheRequestEligible(request)) {
        // Cache key tracks the post-rewrite (hash-bearing) URL, not the
        // request URL: hashed entries are stored with a 1-year immutable
        // Cache-Control, so a redirect rule that maps a stable path like
        // /logo to /assets/logo-<hash>.png must not cache content under
        // /logo — a future deploy that points /logo at a different hash
        // would keep serving the stale entry. Strip query: hashed
        // filenames are already content-addressed by their pathname.
        const cacheUrl = new URL(url.toString());
        cacheUrl.search = '';
        // A host can move to another project; immutable entries must not carry over.
        cacheUrl.searchParams.set('_p', routing.projectId);
        const cacheKey = new Request(cacheUrl.toString());

        // Hashed assets are served straight from the immutable edge cache. Apply
        // routing.headerRules on the way OUT — on both cache HIT and MISS — instead
        // of baking them into the cached body. This is what lets a cross-origin
        // isolated app put COOP/COEP/CORP on its hashed worker/wasm assets: browsers
        // fetch those over GET, and without per-serve header application the GET
        // response (unlike a HEAD, which falls through to the worker and is handled
        // by the dispatch path's applyHeaderRules) would ship with no COEP, so a
        // module worker spawned from a require-corp document would be blocked.
        // Applying per-serve rather than at cache-write also means a header-rule
        // change in a later deploy takes effect even when the content hash — and
        // thus the unversioned, immutable cache key — is unchanged.
        //
        // Tenant rules apply ADDITIVELY only. The platform/origin owns how a
        // content-addressed asset is cached, represented, and framed on the wire;
        // tenants may ADD headers (COOP/COEP/CORP, security) but must not rewrite
        // the headers below, so each is restored from the pre-rule response after
        // the rules run. The set is exactly the headers whose forgery would corrupt
        // the asset or break the immutable-cache / usage-metering contract:
        //   cache-control     immutable contract; the cache-HIT check above keys on it
        //   content-type      wrong MIME breaks ES-module / WebAssembly loading
        //   content-encoding  a false `gzip` makes the browser mis-decode the bytes
        //   content-length    meter() bills from it; clients frame the body by it
        //   content-range     } forging range/framing semantics truncates or
        //   accept-ranges     } mis-reads a body the platform did not range-encode
        //   transfer-encoding hop-by-hop framing; must never come from a tenant rule
        // Cosmetic metadata (Vary, ETag, ...) is left overridable — on an immutable
        // URL-keyed asset it is neither a corruption nor a security risk. This
        // mirrors how the static-asset paths force their own Cache-Control after
        // applyHeaderRules via clientRevalidateResponse.
        const MANAGED_ASSET_HEADERS = [
          'cache-control',
          'content-type',
          'content-encoding',
          'content-length',
          'content-range',
          'accept-ranges',
          'transfer-encoding',
        ] as const;
        const finalizeAsset = (assetResponse: Response, failureKind?: FailureKind): Response => {
          const ruled = applyHeaderRules(assetResponse, pathname, routing.headerRules);
          // applyHeaderRules returns the same object when nothing matched — then
          // there is no override to undo and we can skip the header restore.
          if (ruled !== assetResponse) {
            for (const name of MANAGED_ASSET_HEADERS) {
              const managed = assetResponse.headers.get(name);
              if (managed === null) {
                ruled.headers.delete(name);
              } else {
                ruled.headers.set(name, managed);
              }
            }
          }
          return meter(ruled, failureKind);
        };

        const cache = applicationEdgeCache;
        const cached = await cache.match(cacheKey);
        if (
          cached?.headers.get('Cache-Control')?.includes('immutable') &&
          isCurrentStaticCacheResponse(cached) &&
          // Dispatch once cached the not-found HTML shell under asset URLs.
          !isHashedAssetMiss(cached)
        ) {
          if (!routing.staticDeploymentId) {
            const repairResult = await maybeServeWfpAssetFallback({
              env,
              routing,
              pathname,
              response: cached,
              userAgent: request.headers.get('user-agent'),
              timeoutMs,
              findRecent: findRecentAsset,
            });
            if (repairResult.response !== cached) {
              if (
                isStaticCacheResponseEligible(repairResult.response) &&
                // Never cache a miss as the asset: a 200 here can be the HTML shell.
                !isHashedAssetMiss(repairResult.response)
              ) {
                const repaired = new Response(repairResult.response.body, repairResult.response);
                repaired.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
                markSharedCachePolicy(repaired.headers);
                const repairedForCache = repaired.clone();
                ctx.waitUntil(
                  cache.delete(cacheKey).then(() => cache.put(cacheKey, repairedForCache)),
                );
                return finalizeAsset(repaired, repairResult.failureKind);
              }
              ctx.waitUntil(cache.delete(cacheKey));
              return finalizeAsset(repairResult.response, repairResult.failureKind);
            }
          }
          return finalizeAsset(cached);
        }
        if (cached) {
          await cache.delete(cacheKey);
        }
        // Cache miss — fetch from KV/R2 for static deployments, or invoke worker
        if (routing.staticDeploymentId) {
          const staticAssetStartedAt = Date.now();
          let assetIndex: DeploymentAssetIndex | null;
          let listed: ListedDeploymentAsset | null;
          try {
            assetIndex = await openDeploymentAssetIndex(
              env,
              routing.staticDeploymentId,
              routing.projectId,
              new StaticAssetBudget(remainingTimeoutBudget(staticAssetStartedAt, timeoutMs)),
            );
            listed = assetIndex && (await findListedAsset(assetIndex, pathname));
          } catch (err) {
            if (err instanceof DispatchTimeoutError) {
              return meterStaticAssetFailure(PLATFORM_STATIC_ASSET_TIMEOUT);
            }
            if (err instanceof StaticAssetReadError) {
              return meterStaticAssetFailure(PLATFORM_STATIC_ASSET_ERROR);
            }
            throw err;
          }
          if (!assetIndex) {
            return meterStaticAssetFailure(PLATFORM_STATIC_ASSET_MISSING);
          }
          let response: Response;
          if (listed) {
            try {
              const assetResponse = await fetchStaticAsset(
                env,
                listed.asset,
                listed.path,
                routing.projectId,
                routing.staticDeploymentId,
                remainingTimeoutBudget(staticAssetStartedAt, timeoutMs),
              );
              if (!assetResponse) {
                logStaticAssetMissing(routing, listed.path, listed.asset);
                return meterStaticAssetFailure(PLATFORM_STATIC_ASSET_MISSING);
              }
              response = assetResponse;
            } catch (err) {
              // No `resolved.notFound` in scope on this hashed-asset branch — a
              // storage failure is always a real asset read, so fast 503.
              if (err instanceof DispatchTimeoutError) {
                return meterStaticAssetFailure(PLATFORM_STATIC_ASSET_TIMEOUT);
              }
              if (err instanceof StaticAssetReadError) {
                return meterStaticAssetFailure(PLATFORM_STATIC_ASSET_ERROR);
              }
              throw err;
            }
          } else {
            response = (await findRecentAsset()) ?? createErrorResponse(request, 404, 'Not Found');
          }
          if (isStaticCacheResponseEligible(response)) {
            const res = new Response(response.body, response);
            res.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
            markSharedCachePolicy(res.headers);
            ctx.waitUntil(cache.put(cacheKey, res.clone()));
            return finalizeAsset(res);
          }
          return finalizeAsset(response);
        }
        try {
          const worker = getWorker(env, routing);
          const wfpAssetStartedAt = Date.now();
          let response = await within(
            dispatchDeadline(timeoutMs, 'static-asset', wfpAssetStartedAt),
            (signal) => worker.fetch(workerRequest, { signal }),
          );
          // Safety net for CF asset dedupe poisoning (WC-4511). See
          // meta/design-docs/0066. Detection only triggers on the CF
          // stub's fingerprint; all other responses stream through.
          const fallbackResult = await maybeServeWfpAssetFallback({
            env,
            routing,
            pathname,
            response,
            userAgent: request.headers.get('user-agent'),
            deadline: { startedAt: wfpAssetStartedAt, timeoutMs },
            findRecent: findRecentAsset,
          });
          response = fallbackResult.response;
          const failureKind = fallbackResult.failureKind;
          if (!failureKind && isHashedAssetMiss(response)) {
            const recent = await findRecentAsset();
            if (!recent) {
              // Never cache a miss as the asset: a 200 here is the HTML shell.
              return finalizeAsset(response);
            }
            response = recent;
          }
          if (isStaticCacheResponseEligible(response)) {
            const res = new Response(response.body, response);
            res.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
            markSharedCachePolicy(res.headers);
            ctx.waitUntil(cache.put(cacheKey, res.clone()));
            return finalizeAsset(res, failureKind);
          }
          return finalizeAsset(response, failureKind);
        } catch (err) {
          if (err instanceof DispatchTimeoutError) {
            return meterStaticAssetFailure(PLATFORM_STATIC_ASSET_TIMEOUT);
          }
          if (err instanceof Error && err.message.includes('Worker exceeded')) {
            return meter(await limitResponse('execution'));
          }
          throw err;
        }
      }
    }

    // ISR: stale-while-revalidate for configured paths
    // Two-layer cache: Edge (per-colo) → KV → Worker (render)
    // Pages protocol (X-VoidPages) uses a separate JSON edge cache; HTML uses KV+edge.
    // ISR applies to SSR page paths only. An API route or an asset-extension
    // path that happens to match a catch-all page pattern must render live and
    // never enter the ISR cache — mirrors the write-back path check below and
    // how meta-frameworks resolve API routes to non-ISR outputs.
    const isSsrPath =
      routing.ssr === true &&
      (routing.type !== 'framework' || isFrameworkDocumentRequest(request)) &&
      isIsrEligiblePath(pathname, routing.pages, routing.revalidate, routing.pathRevalidate);
    if (isSsrPath && (routing.revalidate || routing.pages?.length)) {
      const isrTtl = resolvePageTtl(
        routing.pages,
        routing.revalidate,
        routing.pathRevalidate,
        pathname,
      );
      // Range requests must render LIVE so the origin produces a correct partial
      // response (`206 Partial Content`) for the requested byte range. They must
      // never read the shared ISR entry (a full body for a partial request) nor
      // write it (a truncated 206 that a later full request would then be served),
      // so bail out of the ISR ladder entirely before any cache read or write.
      if (
        isrTtl > 0 &&
        request.method === 'GET' &&
        !request.headers.has('Range') &&
        // Let the app negotiate older clients instead of serving a rich JSON cache hit.
        (!request.headers.has('X-VoidPages') ||
          request.headers.get('X-VoidPages-Version') === PAGES_PROTOCOL_VERSION) &&
        usesSharedCache &&
        !shouldBypassIsr(request)
      ) {
        const isPagesRequest = request.headers.has('X-VoidPages');
        const isrDeploymentId = routing.version ?? 'legacy';
        const cache = applicationEdgeCache;
        const isrOriginalUrlVariant = buildFallbackOriginalUrlVariant(
          request.url,
          pathname,
          url.hostname,
          routing,
          originalUrlVariant,
        );
        // The key drops these params, but a render may still read them. Never
        // store such a render under the shared key. Match the allowlist on the
        // pre-rewrite path, as the rewrite variant does.
        const unlisted = hasUnlistedQueryParams(
          request.url,
          new URL(request.url).pathname,
          routing.queryAllowlist,
        );
        const cacheKey = isrEdgeCacheKey(request, pathname, isrDeploymentId, isrOriginalUrlVariant);
        const jsonCacheKey = isrEdgeCacheKeyJson(
          request,
          pathname,
          isrDeploymentId,
          isrOriginalUrlVariant,
        );
        const isrEntry = {
          projectId: routing.projectId,
          deploymentId: isrDeploymentId,
          host: url.hostname,
          pathname,
          originalUrl: isrOriginalUrlVariant,
          htmlKey: cacheKey,
          jsonKey: jsonCacheKey,
        };
        sharedIsrEntry = isrEntry;
        // Null when the app doesn't take the copy, as an app from before the cutover doesn't.
        const sendStoredPage = async (
          copy: Response,
          onSent?: (isPage: boolean) => void,
        ): Promise<Response | null> => {
          const stored = clientRevalidateResponse(copy);
          // A page that answers for a path without one has its own header rules, not that path's.
          const fallback = resolveCachedWfpFallbackPathname(pathname, routing, url.hostname);
          const answeredPath =
            fallback !== undefined && copy.headers.get(VoidHeader.PagePath.name) === fallback
              ? fallback
              : pathname;
          try {
            const sent = anyMiddlewareMatcher(routing.pageMiddleware ?? [])(pathname)
              ? await within(dispatchDeadline(workerTimeoutMs, 'dispatch'), (signal) =>
                  handOverStoredPage(getWorker(env, routing), workerRequest, stored, signal),
                )
              : { answer: stored, isUsed: true };
            if (!sent) {
              return null;
            }
            const { answer, isUsed } = sent;
            requestType = 'isr';
            // Middleware can also refuse or redirect after it called `next()`.
            onSent?.(isUsed && (answer.ok || answer.status === 304));
            return meter(applyPageHeaders(answer, answeredPath, routing));
          } catch (error) {
            if (error instanceof DispatchTimeoutError) {
              requestType = 'isr';
              return meterWorkerTimeout();
            }
            throw error;
          }
        };

        // Pages protocol: check JSON edge cache, fall through on miss
        if (isPagesRequest) {
          const jsonCached = await cache.match(jsonCacheKey);
          let jsonEntry =
            jsonCached && hasCurrentPagesJsonCachePolicy(jsonCached) ? jsonCached : null;
          if (!jsonEntry) {
            if (jsonCached) {
              await cache.delete(jsonCacheKey);
            }
            jsonEntry = await pagesJsonFromCachedHtml(cache, cacheKey);
          }
          // A payload rendered by another build carries props this client cannot
          // render. Fall through so the app answers and reloads the tab, and keep
          // the entry: it is still right for clients of its own build.
          if (
            jsonEntry &&
            pagesPayloadFitsBuild(
              jsonEntry.headers.get(PAGES_BUILD_HEADER),
              request.headers.get(PAGES_BUILD_HEADER),
            )
          ) {
            const answer = await sendStoredPage(jsonEntry);
            if (answer) {
              return answer;
            }
          }
          // Miss — fall through to general dispatch (worker returns JSON for X-VoidPages)
        } else {
          // HTML path: Edge → KV → Worker
          const purgePoisonedIsrEntry = async (): Promise<void> => {
            await deleteSharedIsrEntry(env, isrEntry);
          };

          // L1: Edge cache (per-colo)
          const edgeCached = await cache.match(cacheKey);
          if (edgeCached && hasCurrentSharedCachePolicy(edgeCached)) {
            requestType = 'isr';
            const repairResult = await maybeServeWfpAssetFallback({
              env,
              routing,
              pathname,
              response: edgeCached,
              userAgent: request.headers.get('user-agent'),
              timeoutMs,
              fallbackPathname: resolveCachedWfpFallbackPathname(pathname, routing, url.hostname),
            });
            if (repairResult.response !== edgeCached) {
              ctx.waitUntil(purgePoisonedIsrEntry());
              return meter(
                repairResult.response.ok
                  ? clientRevalidateResponse(repairResult.response)
                  : repairResult.response,
                repairResult.failureKind,
              );
            }
            const answer = await sendStoredPage(edgeCached);
            if (answer) {
              return answer;
            }
          }
          if (edgeCached) {
            await cache.delete(cacheKey);
          }

          // L2: KV
          const cached = await readIsrCache(
            env,
            routing.projectId,
            isrDeploymentId,
            url.hostname,
            pathname,
            isrOriginalUrlVariant,
          );
          if (cached) {
            const stale = isStale(cached);
            const cacheResponse = isrCacheResponse(cached, stale);
            const repairResult = await maybeServeWfpAssetFallback({
              env,
              routing,
              pathname,
              response: cacheResponse,
              userAgent: request.headers.get('user-agent'),
              timeoutMs,
              fallbackPathname: resolveCachedWfpFallbackPathname(pathname, routing, url.hostname),
            });
            if (repairResult.response !== cacheResponse) {
              ctx.waitUntil(purgePoisonedIsrEntry());
              requestType = 'isr';
              return meter(
                repairResult.response.ok
                  ? clientRevalidateResponse(repairResult.response)
                  : repairResult.response,
                repairResult.failureKind,
              );
            }
            const kept = stale ? cacheResponse.clone() : undefined;
            const refresh = (staleCacheResponse: Response) => {
              // Refresh from the key's own URL, not the triggering one.
              let revalidateRequest = workerRequest;
              if (unlisted) {
                const keyUrl = new URL(workerRequest.url);
                keyUrl.search = isrOriginalUrlVariant ? new URL(isrOriginalUrlVariant).search : '';
                revalidateRequest = rebuildRequest(workerRequest, keyUrl.toString(), (headers) => {
                  if (originalUrlHeader && isrOriginalUrlVariant) {
                    headers.set('X-Void-Original-URL', isrOriginalUrlVariant);
                  }
                });
              }
              ctx.waitUntil(
                revalidateInBackground(
                  env,
                  routing,
                  revalidateRequest,
                  url.hostname,
                  pathname,
                  isrTtl,
                  cacheKey,
                  jsonCacheKey,
                  cached.createdAt + cached.ttl * 1000,
                  isrOriginalUrlVariant,
                  timeoutMs,
                ).then(async (sharedEntryChanged) => {
                  if (!sharedEntryChanged) {
                    await cache.put(cacheKey, staleCacheResponse);
                  }
                }),
              );
            };
            requestType = 'isr';
            if (!stale) {
              ctx.waitUntil(cache.put(cacheKey, cacheResponse.clone()));
            }
            const answer = await sendStoredPage(cacheResponse, (isPage) => {
              // The refresh sends this visitor's request. If middleware redirected or refused it, the
              // refresh would get the same response, and delete the stored page.
              if (kept && isPage) {
                refresh(kept);
              } else {
                void kept?.body?.cancel();
              }
            });
            if (answer) {
              return answer;
            }
          }

          // Cache miss: render via worker, cache in background
          requestType = 'isr';
          const worker = getWorker(env, routing);
          const isrWorkerStartedAt = Date.now();
          const isrWorkerDeadline =
            env.DISPATCH_TIMEOUT_MS === undefined
              ? undefined
              : { startedAt: isrWorkerStartedAt, timeoutMs: workerTimeoutMs };
          let workerResponse: Response;
          try {
            workerResponse = await within(
              dispatchDeadline(workerTimeoutMs, 'dispatch', isrWorkerStartedAt),
              (signal) => worker.fetch(workerRequest, { signal }),
            );
          } catch (error) {
            if (error instanceof DispatchTimeoutError) {
              return meterWorkerTimeout();
            }
            throw error;
          }
          let isWorkerEventStream = isEventStreamResponse(workerResponse);
          let workerResponseFailureKind: FailureKind | undefined;
          // The pathname the ISR write is effectively for. A fallback rewrite can
          // turn a page 404 into a 200 from `/api/*` — a dynamic body that must
          // never be cached under the original page URL. `fallbackResult` is
          // block-scoped below, so capture its post-fallback pathname AND whether a
          // fallback fired here (the write gate needs both, out of that scope).
          let effectiveMissPathname = pathname;
          let missFallbackApplied = false;
          if (!isWorkerEventStream) {
            const assetFallbackResult = await maybeServeWfpAssetFallback({
              env,
              routing,
              pathname,
              response: workerResponse,
              userAgent: request.headers.get('user-agent'),
              deadline: isrWorkerDeadline,
            });
            workerResponse = assetFallbackResult.response;
            workerResponseFailureKind = assetFallbackResult.failureKind;
            isWorkerEventStream = isEventStreamResponse(workerResponse);
          }
          if (!isWorkerEventStream) {
            let fallbackResult: Awaited<ReturnType<typeof applyWorkerFallbackRules>>;
            try {
              fallbackResult = await applyWorkerFallbackRules({
                response: workerResponse,
                worker,
                dispatchReq: workerRequest,
                routing: fileRequest.routing,
                sendFile: sendFallbackFile,
                pathname,
                url,
                originalRequestUrl: request.url,
                originalUrlHeader,
                originalUrlVariant: isrOriginalUrlVariant,
                deadline: isrWorkerDeadline,
              });
            } catch (error) {
              if (error instanceof DispatchTimeoutError) {
                return meterWorkerTimeout();
              }
              throw error;
            }
            if (fallbackResult.file) {
              return meterFileAnswer(fallbackResult.response, fallbackResult.file);
            }
            if (fallbackResult.applied) {
              missFallbackApplied = true;
              effectiveMissPathname = fallbackResult.pathname;
              workerResponse = fallbackResult.response;
              isWorkerEventStream = isEventStreamResponse(workerResponse);
              if (!isWorkerEventStream) {
                const assetFallbackResult = await maybeServeWfpAssetFallback({
                  env,
                  routing,
                  pathname: fallbackResult.pathname,
                  response: workerResponse,
                  userAgent: request.headers.get('user-agent'),
                  deadline: isrWorkerDeadline,
                });
                workerResponse = assetFallbackResult.response;
                workerResponseFailureKind = assetFallbackResult.failureKind;
                isWorkerEventStream = isEventStreamResponse(workerResponse);
              }
            }
          }
          if (isWorkerEventStream) {
            return meter(workerResponse);
          }
          const ttl = resolveRevalidateTtl(workerResponse, isrTtl);
          const page = unlisted
            ? null
            : pageToStore(workerResponse, {
                app: routing,
                ttl,
                path: effectiveMissPathname,
                fallbackFrom: missFallbackApplied ? pathname : undefined,
              });
          if (page) {
            ctx.waitUntil(
              writeIsrCache(
                env,
                routing.projectId,
                isrDeploymentId,
                url.hostname,
                pathname,
                page,
                ttl,
                isrOriginalUrlVariant,
              ),
            );
            ctx.waitUntil(populateJsonEdgeCache(cache, jsonCacheKey, page, ttl, 'HIT'));
            // Later requests read this copy from the edge, so it is stored as a HIT;
            // only this client response reports the MISS.
            ctx.waitUntil(cache.put(cacheKey, sharedPageCopy(page, ttl)));
            if (page !== workerResponse) {
              void page.body?.cancel();
            }

            return meter(
              applyPageHeaders(
                storedNowResponse(workerResponse, page.headers),
                effectiveMissPathname,
                routing,
              ),
              workerResponseFailureKind,
            );
          }
          if (
            workerResponse.status === 200 &&
            !missFallbackApplied &&
            (ttl === 0 ||
              hasSharedCacheOptOut(workerResponse) ||
              (routing.type === 'framework' && !isHtmlResponse(workerResponse)))
          ) {
            ctx.waitUntil(purgePoisonedIsrEntry());
          }
          return meter(
            routing.filesFirst
              ? applyAnswerHeaders(workerResponse, effectiveMissPathname, routing, {
                  isAppFirst: appFirst,
                })
              : workerResponse,
            workerResponseFailureKind,
          );
        }
      }
    }

    // Edge-cache non-hashed static assets using deploy-versioned cache keys.
    // The same request gate feeds both cache reads and writes. Credentialed,
    // Range, and Pages-protocol requests must reach the worker instead of a
    // shared representation. For SSR deployments, a dotted path is only a
    // candidate when the emitted asset manifest positively identifies it.
    const staticCachePathname = pathname;
    // `false` only when this SSR deploy's asset manifest was read and no asset
    // answers the path. Metering reuses it to label app routes.
    const knownStaticAsset = isStaticCacheRequestEligible(request, staticCachePathname, routing)
      ? await isKnownStaticAssetPath(env, staticCachePathname, routing, timeoutMs)
      : undefined;
    const isStaticCandidate = usesSharedCache && knownStaticAsset === true && !workerFirst;

    let staticCacheKey: Request | undefined;
    if (isStaticCandidate) {
      // Project allowlisted query params into the key so a dynamic extensioned
      // route whose body depends on the query (e.g. an image/badge endpoint that
      // declares `queryAllowlist`) caches per-variant instead of collapsing to the
      // first render. Only EXACT (wildcard-free) allowlist patterns opt in: this
      // static-candidate cache has no per-path variant cap (unlike ISR), so a broad
      // `*` / prefix-wildcard entry here could let a cache-buster query fan out
      // true static assets. `buildVariantOriginalUrl` drops the query entirely when
      // no pattern matches, so a route with no exact match keeps its pathname-only
      // key — unchanged behavior. The allowlist is authored against the user-facing
      // path, so match on the original request pathname (a rewrite above may have
      // reassigned `pathname` to a destination).
      const cacheUrl = new URL(
        buildVariantOriginalUrl(
          request.url,
          new URL(request.url).pathname,
          exactQueryAllowlist(routing.queryAllowlist),
        ),
      );
      cacheUrl.searchParams.set('_v', String(routing.version));
      const candidateCacheKey = new Request(cacheUrl.toString());
      staticCacheKey = candidateCacheKey;
      const staticCache = applicationEdgeCache;
      const cached = await staticCache.match(candidateCacheKey);
      if (cached && isCurrentStaticCacheResponse(cached)) {
        requestType = 'static';
        if (!routing.staticDeploymentId) {
          const repairResult = await maybeServeWfpAssetFallback({
            env,
            routing,
            pathname,
            response: cached,
            userAgent: request.headers.get('user-agent'),
            timeoutMs,
            fallbackPathname: resolveCachedWfpFallbackPathname(pathname, routing, url.hostname),
          });
          if (repairResult.response !== cached) {
            if (isStaticCacheResponseEligible(repairResult.response)) {
              const finalRes = applyHeaderRules(
                repairResult.response,
                repairResult.pathname,
                routing.headerRules,
              );
              const repaired = new Response(finalRes.clone().body, finalRes);
              repaired.headers.set(
                'Cache-Control',
                'public, s-maxage=31536000, max-age=0, must-revalidate',
              );
              markSharedCachePolicy(repaired.headers);
              const repairedForCache = repaired.clone();
              ctx.waitUntil(
                staticCache
                  .delete(candidateCacheKey)
                  .then(() => staticCache.put(candidateCacheKey, repairedForCache)),
              );
              return meter(clientRevalidateResponse(finalRes));
            }
            ctx.waitUntil(staticCache.delete(candidateCacheKey));
            return meter(repairResult.response, repairResult.failureKind);
          }
        }
        return meter(clientRevalidateResponse(cached));
      }
      if (cached) {
        // Entries written by older dispatch versions may contain an unverified
        // dynamic response. Do not serve it, and remove it opportunistically.
        await staticCache.delete(candidateCacheKey);
      }
    }

    // KV/R2-backed static serving — no WfP worker needed
    if (routing.staticDeploymentId) {
      const assetConfig: AssetConfig = routing.assetConfig ?? {};
      // Capture pathname before the fallback rewrite potentially mutates it.
      // The edge cache must be keyed on the path seen here (what the client
      // requested, post any pre-asset rewrites), not the rewrite target —
      // otherwise future requests to this path miss the cache entry.
      const fallbackOriginPathname = pathname;
      let resolved: ResolvedDeploymentAsset | null;
      let routedAssetTimeoutMs: number;
      try {
        const assetIndex = await openDeploymentAssetIndex(
          env,
          routing.staticDeploymentId,
          routing.projectId,
          new StaticAssetBudget(timeoutMs),
        );
        if (!assetIndex) {
          return meterStaticAssetFailure(PLATFORM_STATIC_ASSET_MISSING);
        }
        // Requests the shared cache skips (credentials, Range) reach here.
        const answer = await resolveDeploymentAsset(
          assetIndex,
          pathname,
          assetConfig,
          hashedAssetRequest ? findRecentAsset : undefined,
        );
        if ('recent' in answer) {
          return meterAppAnswer(applyHeaderRules(answer.recent, pathname, routing.headerRules));
        }
        ({ resolved } = answer);
        // Fallback rules run on an asset miss, before serving a custom 404 page.
        // Single-pass: re-resolve with rewritten path, no further fallbacks.
        // `fallbackRules` are status-200-only (enforced at API ingest), so
        // `applyRoutingRules` only ever yields `type: 'rewrite'` here.
        if ((!resolved || resolved.notFound) && routing.fallbackRules?.length) {
          const fallback = applyRoutingRules(pathname, routing.fallbackRules, url.hostname);
          if (fallback?.type === 'rewrite') {
            // Same trust model as the redirectRules rewrite above — framework +
            // API both validate destination shape before the manifest lands here.
            pathname = fallback.destination;
            url.pathname = pathname;
            resolved = await assetIndex.resolve(pathname, assetConfig);
          }
        }
        routedAssetTimeoutMs = assetIndex.budget.remaining();
      } catch (err) {
        if (err instanceof DispatchTimeoutError) {
          return meterStaticAssetFailure(PLATFORM_STATIC_ASSET_TIMEOUT);
        }
        if (err instanceof StaticAssetReadError) {
          return meterStaticAssetFailure(PLATFORM_STATIC_ASSET_ERROR);
        }
        throw err;
      }
      if (!resolved) {
        return meter(createErrorResponse(request, 404, 'Not Found'));
      }

      if (resolved.redirect) {
        return meter(
          new Response(null, {
            status: 308,
            headers: { Location: resolved.redirect },
          }),
        );
      }

      let assetResponse: Response | null;
      try {
        assetResponse = await fetchStaticAsset(
          env,
          resolved.asset,
          resolved.path,
          routing.projectId,
          routing.staticDeploymentId,
          routedAssetTimeoutMs,
        );
      } catch (err) {
        // A stalled read of the not-found asset was always going to 404, so
        // return a fast 404 (must not trip the 5xx alert); a real asset read
        // that stalled → fast 503.
        if (err instanceof DispatchTimeoutError) {
          return meter(
            timeoutResponse(resolved.notFound ? 404 : 503, 'static-asset'),
            resolved.notFound ? undefined : PLATFORM_STATIC_ASSET_TIMEOUT,
          );
        }
        if (err instanceof StaticAssetReadError) {
          return meter(
            resolved.notFound
              ? createErrorResponse(request, 404, 'Not Found')
              : staticAssetFailureResponse(PLATFORM_STATIC_ASSET_ERROR),
            resolved.notFound ? undefined : PLATFORM_STATIC_ASSET_ERROR,
          );
        }
        throw err;
      }
      if (!assetResponse) {
        if (resolved.notFound) {
          return meter(createErrorResponse(request, 404, 'Not Found'));
        }
        logStaticAssetMissing(routing, resolved.path, resolved.asset);
        return meterStaticAssetFailure(PLATFORM_STATIC_ASSET_MISSING);
      }

      const status = resolved.notFound ? 404 : 200;
      const response = new Response(assetResponse.body, {
        status,
        headers: assetResponse.headers,
      });
      const finalRes = applyHeaderRules(response, pathname, routing.headerRules);

      // Populate edge cache (same pattern as existing deploy-versioned static cache).
      // Key on the ORIGINAL pathname the client requested, not the post-fallback
      // rewrite target — otherwise future requests to the original path miss.
      const edgeCacheKey =
        staticCacheKey ??
        (usesSharedCache && isSharedStaticCacheRequestEligible(request)
          ? new Request(`${url.origin}${fallbackOriginPathname}?_v=${routing.staticDeploymentId}`)
          : undefined);
      if (edgeCacheKey && isStaticCacheResponseEligible(finalRes)) {
        const cached = new Response(finalRes.clone().body, finalRes);
        cached.headers.set(
          'Cache-Control',
          'public, s-maxage=31536000, max-age=0, must-revalidate',
        );
        markSharedCachePolicy(cached.headers);
        ctx.waitUntil(applicationEdgeCache.put(edgeCacheKey, cached.clone()));
      }

      return meterAppAnswer(clientRevalidateResponse(finalRes));
    }

    // Dispatch to user worker — CF handles static assets transparently
    const worker = getWorker(env, routing);
    // A project that calls other apps gets a person grant, so its calls during this request carry
    // this person (record 0105). Never on a preview: preview code could otherwise act for whoever
    // opened it at production callees. An asset dispatch serves itself needs none, and ISR never
    // renders a request that carries an identity.
    if (accessIdentity && routing.callsApps && !previewRoute && !privatePreview) {
      const personGrant = await issuePersonGrant(env, routing.projectId, accessIdentity);
      if (personGrant) {
        workerRequest = rebuildRequest(workerRequest, workerRequest.url, (headers) =>
          headers.set(VoidHeader.PersonAuth.name, personGrant),
        );
      }
    }
    try {
      let dispatchReq = workerRequest;
      if (dispatchReq.bodyUsed) {
        dispatchReq = rebuildRequest(dispatchReq, dispatchReq.url, () => {});
      }
      // If a worker-backed fallbackRule could fire on a 404, the inner
      // re-dispatch needs the original body — but `worker.fetch` consumes
      // the body stream and `rebuildRequest` on a `bodyUsed` request drops
      // it (silently). Clone here so the fallback path has a replayable
      // copy. `Request.clone()` tees the stream on CF Workers. Skip the
      // clone when there are no fallback rules or the method has no body
      // (GET/HEAD) — the common case stays free.
      const hasBodyMethod = dispatchReq.method !== 'GET' && dispatchReq.method !== 'HEAD';
      const dispatchReqForFallback =
        hasBodyMethod && routing.fallbackRules?.length ? dispatchReq.clone() : dispatchReq;
      const workerDispatchStartedAt = Date.now();
      const workerDeadline =
        env.DISPATCH_TIMEOUT_MS === undefined
          ? undefined
          : { startedAt: workerDispatchStartedAt, timeoutMs: workerTimeoutMs };
      let response = await within(
        dispatchDeadline(workerTimeoutMs, 'dispatch', workerDispatchStartedAt),
        (signal) => worker.fetch(dispatchReq, { signal }),
      );
      let isEventStream = isEventStreamResponse(response);
      let responseFailureKind: FailureKind | undefined;
      let timedOut: true | undefined;

      // Safety net for CF asset dedupe poisoning (WC-4511). See
      // meta/design-docs/0066. Pre-check gates body read so non-asset
      // responses stream through untouched.
      if (!isEventStream) {
        const assetFallbackResult = await maybeServeWfpAssetFallback({
          env,
          routing,
          pathname,
          response,
          userAgent: request.headers.get('user-agent'),
          deadline: workerDeadline,
          findRecent: hashedAssetRequest && !workerFirst ? findRecentAsset : undefined,
        });
        response = assetFallbackResult.response;
        ({ timedOut } = assetFallbackResult);
        responseFailureKind = assetFallbackResult.failureKind;
        isEventStream = isEventStreamResponse(response);
      }

      // This deployment doesn't have a file of the build. Requests the shared cache skips (credentials,
      // Range) reach here too.
      const isExplicitMiss =
        routing.type === 'void' &&
        response.status === 404 &&
        response.headers.get('X-Void-Asset-Miss') === '1';
      let recent: Response | null = null;
      let recentLookupMs = 0;
      if (routing.filesFirst) {
        // Middleware decides about a path it matches, so there only the app can say that a file is
        // missing. Elsewhere the app is asked when the list of files can't be read.
        const isMiss = appFirst
          ? isExplicitMiss
          : isFile === undefined && isHashedAssetMiss(response);
        if (isMiss && !responseFailureKind && isBuildPath(routing, pathname)) {
          const lookupStartedAt = Date.now();
          recent = await sendRecentFile(fileRequest);
          recentLookupMs = Date.now() - lookupStartedAt;
        }
      } else if (
        hashedAssetRequest &&
        !responseFailureKind &&
        (workerFirst
          ? isExplicitMiss
          : // The stub's repair above may have found the asset already.
            isHashedAssetMiss(response) || response === (await recentAsset))
      ) {
        const asset = await findRecentAsset();
        recent = asset && applyHeaderRules(asset, pathname, routing.headerRules);
      }
      if (recent && !appFirst) {
        return meterAppAnswer(recent);
      }
      if (recent) {
        // Preserve middleware headers, including cookies, but describe the recovered bytes.
        const headers = new Headers(response.headers);
        for (const name of MISSING_FILE_HEADERS) {
          headers.delete(name);
        }
        for (const [name, value] of recent.headers) {
          headers.set(name, value);
        }
        replaceCachePolicy(headers, 'private, no-store');
        return meterAppAnswer(new Response(recent.body, { status: recent.status, headers }));
      }

      // routing.fallbackRules — for static deployments these fire post-asset.
      // The user worker is the equivalent path resolver here, so
      // a 404 is the analogue of a static-asset miss. Single-pass: the
      // rewrite target's response is returned as-is even if it's also 404.
      //
      // `fallbackResult` is block-scoped below, but the ISR write-back gate
      // needs to know whether a fallback fired (the fallback-target positive-ID
      // check). Hoist the flag out here — mirrors the miss-write's
      // `missFallbackApplied`.
      let writebackFallbackApplied = false;
      const askedPathname = pathname;
      const fallbackDeadline = workerDeadline && {
        ...workerDeadline,
        startedAt: workerDeadline.startedAt + recentLookupMs,
      };
      if (!isEventStream) {
        const fallbackResult = await applyWorkerFallbackRules({
          response,
          worker,
          dispatchReq: dispatchReqForFallback,
          routing: fileRequest.routing,
          sendFile: sendFallbackFile,
          pathname,
          url,
          originalRequestUrl: request.url,
          originalUrlHeader,
          originalUrlVariant,
          deadline: fallbackDeadline,
        });
        if (fallbackResult.file) {
          return meterFileAnswer(fallbackResult.response, fallbackResult.file);
        }
        if (fallbackResult.applied) {
          writebackFallbackApplied = true;
          pathname = fallbackResult.pathname;
          isNamedFile = fallbackResult.isNamedFile === true;
          url.pathname = pathname;
          originalUrlVariant = fallbackResult.originalUrlVariant;
          response = fallbackResult.response;
          isEventStream = isEventStreamResponse(response);
          if (!isEventStream) {
            const assetFallbackResult = await maybeServeWfpAssetFallback({
              env,
              routing,
              pathname,
              response,
              userAgent: request.headers.get('user-agent'),
              deadline: fallbackDeadline,
            });
            response = assetFallbackResult.response;
            ({ timedOut } = assetFallbackResult);
            responseFailureKind = assetFallbackResult.failureKind;
            isEventStream = isEventStreamResponse(response);
          }
        }
      }

      if (
        sharedIsrEntry &&
        // The app's answer to a stale Pages client says nothing about cached HTML.
        !isStaleBuildReload(request, response) &&
        response.status === 200 &&
        !writebackFallbackApplied &&
        (resolveRevalidateTtl(
          response,
          resolvePageTtl(
            routing.pages,
            routing.revalidate,
            routing.pathRevalidate,
            sharedIsrEntry.pathname,
          ),
        ) === 0 ||
          hasSharedCacheOptOut(response) ||
          (routing.type === 'framework' && !isHtmlResponse(response)))
      ) {
        ctx.waitUntil(deleteSharedIsrEntry(env, sharedIsrEntry));
      }

      // Cache static asset at edge if eligible. Require a full 200 — `.ok` is
      // 200–299 and would admit a `206 Partial Content` (a Range request to a
      // dotted SSR path skips the ISR ladder and falls through here), poisoning
      // the shared `<path>?_v=` key with a partial body that a later full request
      // could then be served. Mirrors the `status === 200` guard at the ISR sites.
      if (staticCacheKey && !writebackFallbackApplied && isStaticCacheResponseEligible(response)) {
        const res = new Response(response.body, response);
        res.headers.delete('x-void-page-data');
        const finalRes = applyHeaderRules(res, pathname, routing.headerRules);
        const cacheRes = new Response(finalRes.clone().body, finalRes);
        cacheRes.headers.set(
          'Cache-Control',
          'public, s-maxage=31536000, max-age=0, must-revalidate',
        );
        markSharedCachePolicy(cacheRes.headers);
        ctx.waitUntil(applicationEdgeCache.put(staticCacheKey, cacheRes.clone()));
        return meter(clientRevalidateResponse(finalRes), responseFailureKind);
      }

      // Classify for metering. A path with a file extension is the app's only when
      // the worker, not Cloudflare's asset layer, answered it, and either the
      // manifest answer for this exact path says it is not a deployed file or the
      // response is a server error. Platform asset failures carry a failure kind
      // and keep the default.
      const listedAsset =
        pathname === staticCachePathname ? (isFile ?? knownStaticAsset) : undefined;
      const handledByApp =
        !responseFailureKind &&
        ((routing.filesFirst && appFirst) || workerAnsweredPath(routing, listedAsset)) &&
        (listedAsset === false || response.status >= 500);
      const dynamicType = classifyDynamicRequestType(pathname, routing.ssr, handledByApp);
      if (dynamicType) {
        requestType = dynamicType;
      }

      // Write ISR cache on miss — skip pages protocol responses (JSON, not HTML)
      // Guard: only cache GET requests without credentials, and respect worker x-revalidate
      // Range requests are excluded here too: a partial (206) response must never
      // be written into the shared full-response ISR cache. Mirrors the ISR-ladder
      // guard above.
      if (
        (routing.revalidate || routing.pages?.length) &&
        !isEventStream &&
        !request.headers.has('X-VoidPages') &&
        request.method === 'GET' &&
        !request.headers.has('Range') &&
        (routing.type !== 'framework' || isFrameworkDocumentRequest(request)) &&
        usesSharedCache &&
        !shouldBypassIsr(request)
      ) {
        const configTtl = resolvePageTtl(
          routing.pages,
          routing.revalidate,
          routing.pathRevalidate,
          pathname,
        );
        // Config TTL is the gatekeeper — worker x-revalidate can reduce but not enable ISR
        const isrTtl = configTtl > 0 ? resolveRevalidateTtl(response, configTtl) : 0;
        const page =
          routing.ssr && !hasExtension(pathname)
            ? pageToStore(response, {
                app: routing,
                ttl: isrTtl,
                path: pathname,
                fallbackFrom: writebackFallbackApplied ? askedPathname : undefined,
              })
            : null;
        if (page) {
          const isrDeploymentId = routing.version ?? 'legacy';
          ctx.waitUntil(
            writeIsrCache(
              env,
              routing.projectId,
              isrDeploymentId,
              url.hostname,
              pathname,
              page,
              isrTtl,
              originalUrlVariant,
            ),
          );
          const jsonCacheKey = isrEdgeCacheKeyJson(
            request,
            pathname,
            isrDeploymentId,
            originalUrlVariant,
          );
          ctx.waitUntil(
            populateJsonEdgeCache(applicationEdgeCache, jsonCacheKey, page, isrTtl, 'HIT'),
          );
        }
        if (page !== response) {
          void page?.body?.cancel();
        }
      }

      // `meter()` strips `x-void-page-data` with every other asserted response header.
      const answer = applyAnswerHeaders(
        response,
        isNamedFile && routing.filesFirst
          ? namedFileUrl(pathname, routing.assetConfig?.html_handling)
          : pathname,
        routing,
        { isAppFirst: appFirst },
      );
      return responseFailureKind || timedOut
        ? meter(answer, responseFailureKind)
        : meterAppAnswer(answer);
    } catch (err) {
      if (err instanceof DispatchTimeoutError) {
        if (err.label === 'static-asset') {
          return meterStaticAssetFailure(PLATFORM_STATIC_ASSET_TIMEOUT);
        }
        // The dispatched request was still running when the budget ran out. It
        // counts as the app's when the worker, not the asset layer, owns the path.
        const dynamicType = classifyDynamicRequestType(
          pathname,
          routing.ssr,
          (routing.filesFirst && appFirst) ||
            workerAnsweredPath(
              routing,
              pathname === staticCachePathname ? (isFile ?? knownStaticAsset) : undefined,
            ),
        );
        if (dynamicType) {
          requestType = dynamicType;
        }
        return meterWorkerTimeout();
      }
      if (err instanceof StaticAssetReadError) {
        return meterStaticAssetFailure(PLATFORM_STATIC_ASSET_ERROR);
      }
      if (err instanceof Error && err.message.includes('Worker exceeded')) {
        return meter(await limitResponse('execution'));
      }
      throw err;
    }
  },

  async queue(batch: MessageBatch, env: Env): Promise<void> {
    if (
      env.PLATFORM_TRAFFIC_STATE === 'staging' ||
      env.PLATFORM_TRAFFIC_STATE === 'sandbox-drain'
    ) {
      console.warn(
        `[queue-relay] platform traffic is staging; retrying queue="${batch.queue}" in ${PLATFORM_QUEUE_RETRY_DELAY_SECONDS}s`,
      );
      batch.retryAll({ delaySeconds: PLATFORM_QUEUE_RETRY_DELAY_SECONDS });
      return;
    }
    let disabled: boolean;
    try {
      disabled = await platformDisabled(env);
    } catch (error) {
      console.error(
        `[queue-relay] platform traffic gate read failed; retrying queue="${batch.queue}" in ${PLATFORM_QUEUE_RETRY_DELAY_SECONDS}s error=${JSON.stringify(errorMessage(error))}`,
      );
      batch.retryAll({ delaySeconds: PLATFORM_QUEUE_RETRY_DELAY_SECONDS });
      return;
    }
    if (disabled) {
      console.warn(
        `[queue-relay] platform traffic is disabled; retrying queue="${batch.queue}" in ${PLATFORM_QUEUE_RETRY_DELAY_SECONDS}s`,
      );
      batch.retryAll({ delaySeconds: PLATFORM_QUEUE_RETRY_DELAY_SECONDS });
      return;
    }

    // Look up which user worker handles this queue
    const routingRaw = await env.ROUTING.get(`queue:${batch.queue}`, { cacheTtl: 60 });
    const routing = routingRaw ? readQueueRoute(routingRaw) : null;
    if (!routing) {
      console.error(
        `[queue-relay] ${routingRaw ? 'invalid' : 'missing'} routing entry for queue="${batch.queue}"; retrying all messages`,
      );
      batch.retryAll();
      return;
    }
    const { workerName, projectId, queueName, proxyToken } = routing;
    if (projectId && (await pausesQueueRelay(env, projectId))) {
      console.warn(
        `[queue-relay] project suspended; retrying queue="${batch.queue}" in ${SUSPENDED_PROJECT_QUEUE_RETRY_DELAY_SECONDS}s`,
      );
      batch.retryAll({ delaySeconds: SUSPENDED_PROJECT_QUEUE_RETRY_DELAY_SECONDS });
      return;
    }

    const messages = Array.from(batch.messages, (message) => ({
      id: message.id,
      timestamp: message.timestamp.toISOString(),
      body: message.body,
      attempts: message.attempts,
    }));

    // Limits come from the routing entry at relay time, not from the message,
    // so a message queued before a plan change runs under the current plan.
    const worker = getWorker(env, routing);
    try {
      const body = JSON.stringify({ queue: queueName, messages });
      const queueHeaders: QueueRelayHeaders = { 'Content-Type': 'application/json' };
      if (proxyToken) {
        queueHeaders['x-void-internal'] = proxyToken;
      }
      let res = await worker.fetch(
        new Request('https://internal/__void/queue', {
          method: 'POST',
          headers: queueHeaders,
          body,
          // A Worker built before Void answered this ahead of the app can redirect it to a sign-in
          // page. Following that would take the page's 200 for a delivery.
          redirect: 'manual',
        }),
      );
      // Legacy: fall back for workers deployed before the /__void/ migration.
      // TODO: remove once all deployed workers use /__void/* paths.
      if (res.status === 404) {
        res = await worker.fetch(
          new Request('https://internal/__queue', {
            method: 'POST',
            headers: queueHeaders,
            body,
            redirect: 'manual',
          }),
        );
      }

      if (!res.ok) {
        // Preserve observability: dispatch tail ingests this under the
        // __platform-dispatch project key so operators can query who is
        // rejecting relays and why.
        let snippet = '';
        try {
          snippet = (await res.clone().text()).slice(0, 200);
        } catch {
          /* body may be unreadable — status alone is still useful */
        }
        console.error(
          `[queue-relay] relay failed queue="${queueName}" worker="${workerName}" status=${res.status} body=${JSON.stringify(snippet)}`,
        );
        // Never relayed again with another token: an older Worker has already
        // run the app's middleware for this request. A later delivery runs it again, as
        // any queue retry does.
        if (res.status === 401 || res.status === 403) {
          batch.retryAll({ delaySeconds: QUEUE_TOKEN_REJECTED_RETRY_DELAY_SECONDS });
        } else {
          batch.retryAll();
        }
        return;
      }

      let result: {
        ok?: boolean;
        decisions?: Record<string, { action: string; delaySeconds?: number }>;
      };
      try {
        result = await res.json();
      } catch {
        // Non-JSON 2xx = legacy framework, treat as success
        batch.ackAll();
        return;
      }

      if (!result.decisions) {
        // No decisions = legacy protocol, batch fallback
        if (result.ok !== false) {
          batch.ackAll();
        } else {
          batch.retryAll();
        }
        return;
      }

      // Apply per-message decisions
      const messageMap = new Map(batch.messages.map((message) => [message.id, message]));
      for (const [id, decision] of Object.entries(result.decisions)) {
        const cfMessage = messageMap.get(id);
        if (!cfMessage) {
          continue;
        }
        if (decision.action === 'ack') {
          cfMessage.ack();
        } else if (decision.action === 'retry') {
          cfMessage.retry(
            decision.delaySeconds !== null && decision.delaySeconds !== undefined
              ? { delaySeconds: decision.delaySeconds }
              : undefined,
          );
        }
      }

      // Undecided messages: if handler failed, retry all (individual decisions survive per CF)
      if (result.ok === false) {
        batch.retryAll();
      }
      // If ok=true, undecided messages get implicit ack (CF default on successful consumer return)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(
        `[queue-relay] relay threw queue="${queueName}" worker="${workerName}" error=${JSON.stringify(msg)}`,
      );
      batch.retryAll();
    }
  },
} satisfies ExportedHandler<Env>;

/**
 * For dispatch's own answers on a project's subdomains. Such a name can serve pages nobody
 * reviewed. An answer without a policy on the same origin would let one frame it, reach into it and
 * act from there without the policy the app gave the page.
 */
const SUBDOMAIN_ANSWER_POLICY = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

function projectSubdomainSlug(request: Request, env: Env): string | null {
  return extractSubdomainSlug(new URL(request.url).hostname, env.BASE_HOSTNAME);
}

export default {
  ...dispatcher,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const outcome: DispatchOutcome = {};
    let response: Response;
    try {
      response = await dispatcher.fetch(request, env, ctx, false, outcome);
    } catch (error) {
      // Unset when reading the platform's own state failed, before dispatch looked at the name.
      outcome.subdomain ??= projectSubdomainSlug(request, env) !== null;
      if (!outcome.subdomain) {
        throw error;
      }
      // Cloudflare's page for an uncaught error can't carry the policy.
      console.error('[dispatch] request to a project subdomain failed', error);
      outcome.answeredByApp = false;
      response = createErrorResponse(request, 500, 'Internal Server Error', {
        'Cache-Control': 'no-store',
      });
    }
    if (!outcome.subdomain || outcome.answeredByApp) {
      return response;
    }
    const guarded = new Response(response.body, response);
    guarded.headers.append('Content-Security-Policy', SUBDOMAIN_ANSWER_POLICY);
    return guarded;
  },
} satisfies ExportedHandler<Env>;

/**
 * The target of every caller's `__VOID_APP_*` binding (record 0105). Like `PreviewDispatcher`, it
 * is a named entrypoint with no route, so only a binding the API injects can reach it, and the
 * binding's props name the calling project.
 */
export class AppCallDispatcher extends WorkerEntrypoint<Env, AppCallBindingProps> {
  async fetch(request: Request): Promise<Response> {
    try {
      const env = await resolvePlatformApplicationEnvironment(this.env);
      return await deliverAppCall(request, env, this.ctx, this.ctx.props);
    } catch (error) {
      // A failed read of routing or platform state. callApp() reports it as AppCallError.
      console.error('[app-call] dispatch failed', error);
      return appCallErrorResponse('unavailable');
    }
  }
}

/** Only the platform API is bound to this entrypoint; public HTTP uses dispatcher. */
export class PreviewDispatcher extends WorkerEntrypoint<Env> {
  fetch(request: Request): Promise<Response> {
    return dispatcher.fetch(request, this.env, this.ctx, true);
  }
}

function logStaticAssetMissing(
  routing: RoutingEntry,
  pathname: string,
  asset: DeploymentAsset,
): void {
  console.error(
    JSON.stringify({
      event: 'static-asset-missing',
      store: deploymentAssetStore(asset),
      projectId: routing.projectId,
      deploymentId: routing.staticDeploymentId ?? routing.assetManifestId,
      pathname,
      ts: Date.now(),
    }),
  );
}

/** Segmented files and `!`-prefixed legacy hashes are in R2; other legacy hashes in KV. */
function deploymentAssetStore(asset: DeploymentAsset): 'r2' | 'kv' {
  return asset.segment || asset.hash.startsWith('!') ? 'r2' : 'kv';
}

/**
 * Fetch a static asset from an R2 segment (sharded indexes), KV (legacy small
 * files) or R2 (`!`-prefixed modern direct uploads and legacy large files).
 *
 * The complete scoped→legacy sequence gets one delayed hedge and one absolute
 * timeout. Hedging the sequence (rather than each binding result) means a KV
 * `{ value: null }` miss has the same semantics as an R2 `null` miss.
 *
 * Each sequence tries the project-scoped key first
 * (`assets/{projectId}/{hash}`), then the legacy shared key (`assets/{hash}`)
 * for backward compatibility with deployments created before asset key
 * scoping.
 * Returns null if the asset is not found.
 */
async function fetchStaticAsset(
  env: Env,
  asset: DeploymentAsset,
  path: string,
  projectId?: string,
  deploymentId?: string,
  timeoutMs = 10_000,
): Promise<Response | null> {
  const hedgeDelayMs = staticAssetHedgeDelayMs(timeoutMs);
  const startedAt = Date.now();
  let hedged = false;

  try {
    const result = await withDelayedHedge(() => fetchStaticAssetOnce(env, asset, path, projectId), {
      delayMs: hedgeDelayMs,
      timeoutMs,
      label: 'static-asset',
      discard: async (late) => {
        await late.body?.cancel();
      },
      onHedge: () => {
        hedged = true;
        console.warn(
          JSON.stringify({
            event: 'static-asset-read-hedge',
            store: deploymentAssetStore(asset),
            projectId,
            deploymentId,
            pathname: path,
            delayMs: hedgeDelayMs,
            ts: Date.now(),
          }),
        );
      },
    });

    if (hedged) {
      console.warn(
        JSON.stringify({
          event: 'static-asset-read-hedge-result',
          store: deploymentAssetStore(asset),
          projectId,
          deploymentId,
          pathname: path,
          outcome: result === null ? 'miss' : 'hit',
          elapsedMs: Date.now() - startedAt,
          ts: Date.now(),
        }),
      );
    }
    return result;
  } catch (error) {
    console.error(
      JSON.stringify({
        event:
          error instanceof DispatchTimeoutError
            ? 'static-asset-timeout'
            : 'static-asset-read-error',
        store: deploymentAssetStore(asset),
        projectId,
        deploymentId,
        pathname: path,
        hedged,
        elapsedMs: Date.now() - startedAt,
        error:
          error instanceof DispatchTimeoutError
            ? undefined
            : error instanceof Error
              ? error.message
              : String(error),
        ts: Date.now(),
      }),
    );
    if (error instanceof DispatchTimeoutError) {
      throw error;
    }
    throw new StaticAssetReadError(error);
  }
}

async function fetchStaticAssetOnce(
  env: Env,
  asset: DeploymentAsset,
  path: string,
  projectId?: string,
): Promise<Response | null> {
  if (asset.segment) {
    return fetchSegmentAsset(env, asset.hash, asset.segment, path);
  }
  const { hash } = asset;
  const isLarge = hash.startsWith('!');
  const cleanHash = isLarge ? hash.slice(1) : hash;
  const scopedKey = projectId ? `assets/${projectId}/${cleanHash}` : null;
  const legacyKey = `assets/${cleanHash}`;

  if (isLarge) {
    // Try scoped key first, then legacy
    const obj = scopedKey
      ? ((await env.STATIC_ASSETS_R2.get(scopedKey)) ?? (await env.STATIC_ASSETS_R2.get(legacyKey)))
      : await env.STATIC_ASSETS_R2.get(legacyKey);
    if (!obj) {
      return null;
    }
    const contentType = resolveAssetContentType(obj.httpMetadata?.contentType, path);
    const headers: HeadersInit = {
      ETag: obj.httpEtag,
      ...(obj.size ? { 'Content-Length': String(obj.size) } : {}),
    };
    if (contentType) {
      headers['Content-Type'] = contentType;
    }
    return new Response(obj.body, { headers });
  }

  const readKvAsset = async (key: string): Promise<Response | null> => {
    const { value, metadata } = await env.STATIC_ASSETS.getWithMetadata<{ ct: string }>(key, {
      type: 'arrayBuffer',
      cacheTtl: 86_400,
    });
    if (!value) {
      return null;
    }
    const contentType = resolveAssetContentType(metadata?.ct, path);
    const headers: HeadersInit = {
      'Content-Length': String(value.byteLength),
    };
    if (contentType) {
      headers['Content-Type'] = contentType;
    }
    return new Response(value, { headers });
  };

  // Try scoped key first, then legacy
  return (scopedKey ? await readKvAsset(scopedKey) : null) ?? readKvAsset(legacyKey);
}

/**
 * Serve a file of a sharded index with one ranged read of its segment.
 * Segments hold no per-file metadata, so the type comes from the path and the
 * asset hash is the ETag.
 */
async function fetchSegmentAsset(
  env: Env,
  hash: string,
  segment: NonNullable<DeploymentAsset['segment']>,
  path: string,
): Promise<Response | null> {
  const headers = {
    ETag: `"${hash}"`,
    'Content-Length': String(segment.size),
    'Content-Type': getContentType(path),
  };
  // An empty file has no bytes to read, and R2 rejects a zero-length range.
  if (segment.size === 0) {
    return new Response(null, { headers });
  }
  const obj = await env.STATIC_ASSETS_R2.get(segment.key, {
    range: { offset: segment.offset, length: segment.size },
  });
  return obj ? new Response(obj.body, { headers }) : null;
}

/**
 * Revalidate an ISR page in the background.
 * Dispatches to the user worker (always as HTML, no X-VoidPages), writes HTML
 * to KV + HTML edge cache, and populates JSON edge cache from embedded page data.
 * Errors are caught and logged — serve stale, don't retry.
 */
async function revalidateInBackground(
  env: Env,
  routing: RoutingEntry,
  request: Request,
  host: string,
  pathname: string,
  defaultTtl: number,
  cacheKey: Request,
  jsonCacheKey: Request,
  staleSinceMs: number,
  originalUrl?: string | null,
  timeoutMs = 10_000,
): Promise<boolean> {
  try {
    const worker = getWorker(env, routing);
    const revalidationStartedAt = Date.now();
    // Strip Pages protocol headers so the worker always returns HTML.
    // Use rebuildRequest so request.cf (country/colo/botManagement/tlsClientAuth)
    // survives the rebuild — otherwise the background re-render runs with
    // cf === undefined and writes wrong-geo/wrong-bot HTML into the ISR cache.
    const cleanRequest = rebuildRequest(request, request.url, (headers) => {
      headers.delete('X-VoidPages');
      headers.delete('X-VoidPages-Version');
    });
    let response = await within(
      dispatchDeadline(timeoutMs, 'dispatch', revalidationStartedAt),
      (signal) => worker.fetch(cleanRequest, { signal }),
    );
    if (isEventStreamResponse(response)) {
      return false;
    }
    // Capture the ORIGIN page's OWN pre-fallback status. Only a genuine removal
    // signal (404/410 Gone) may later drive grace-eviction; a transient 5xx / 429 /
    // timeout must PRESERVE the stale entry (stale-while-revalidate). Read it here,
    // before `applyWorkerFallbackRules` reassigns `response` to a fallback target.
    const originalStatus = response.status;
    const fallbackResult = await applyWorkerFallbackRules({
      response,
      worker,
      dispatchReq: cleanRequest,
      routing,
      pathname,
      url: new URL(cleanRequest.url),
      originalRequestUrl: request.url,
      originalUrlHeader: request.headers.get('X-Void-Original-URL') ?? undefined,
      originalUrlVariant: originalUrl ?? undefined,
      deadline: { startedAt: revalidationStartedAt, timeoutMs },
    });
    response = fallbackResult.response;
    if (isEventStreamResponse(response)) {
      return false;
    }
    const assetFallbackResult = await maybeServeWfpAssetFallback({
      env,
      routing,
      pathname: fallbackResult.pathname,
      response,
      userAgent: request.headers.get('user-agent'),
      deadline: { startedAt: revalidationStartedAt, timeoutMs },
    });
    response = assetFallbackResult.response;
    if (isEventStreamResponse(response)) {
      return false;
    }
    const ttl = resolveRevalidateTtl(response, defaultTtl);
    const cache = applicationEdgeCache;
    // Evict every shared representation of this entry: KV + HTML edge + JSON edge.
    const evictSharedEntry = async () => {
      await deleteIsrCache(
        env,
        routing.projectId,
        routing.version ?? 'legacy',
        host,
        pathname,
        originalUrl,
      );
      await cache.delete(cacheKey);
      await cache.delete(jsonCacheKey);
    };
    // The pathname this background re-render effectively resolved to. A fallback
    // rewrite (page 404 → 200 from `/api/*`) must not overwrite the page's ISR
    // entry with a dynamic API body — same guard as the miss-write.
    const effectiveBgPathname = fallbackResult.applied ? fallbackResult.pathname : pathname;
    const page = pageToStore(response, {
      app: routing,
      ttl,
      path: effectiveBgPathname,
      fallbackFrom: fallbackResult.applied ? pathname : undefined,
    });
    if (page) {
      await writeIsrCache(
        env,
        routing.projectId,
        routing.version ?? 'legacy',
        host,
        pathname,
        page,
        ttl,
        originalUrl,
      );
      await cache.put(cacheKey, sharedPageCopy(page, ttl));
      await populateJsonEdgeCache(cache, jsonCacheKey, page, ttl, 'HIT');
      return true;
    } else if (
      !isApiPath(effectiveBgPathname) &&
      !fallbackResult.applied &&
      (isPageRedirect(response) ||
        (response.status === 200 &&
          (ttl === 0 ||
            optsOutOfStore(response) ||
            // The page now sends a CSP nonce, so it renders live from here on.
            usesCspNonce(response.headers) ||
            (routing.type === 'framework' && !isHtmlResponse(response)))))
    ) {
      // Evict the stale shared entry ONLY on an AUTHORITATIVE opt-out render of the
      // ORIGIN page itself: a successful render (200, NOT an `/api/*` fallback, and
      // NOT ANY applied fallback) that has withdrawn its public representation —
      // a permanent `x-revalidate: 0` opt-out, a `Cache-Control` opt-out
      // (private/no-store/no-cache) OR a redirect. A FALLBACK firing means the ORIGIN page 404'd
      // (often transiently — deploy race); the fallback TARGET's cache intent must
      // NOT delete the origin page's last-known-good entry, so `!fallbackResult.applied`
      // gates eviction to an authoritative render of the origin page. A transient
      // non-200 (even one carrying `x-revalidate: 0`) likewise must NOT evict — keep
      // serving the last known-good entry (stale-while-revalidate resilience). The
      // write gate already refuses to cache non-authoritative content, so eviction
      // must mirror it. Removes KV + HTML + JSON edge.
      try {
        await evictSharedEntry();
      } catch (error) {
        console.error('ISR privacy eviction failed:', error);
      }
      return true;
    } else if (
      (originalStatus === 404 || originalStatus === 410) &&
      Date.now() - staleSinceMs > ISR_STALE_EVICT_GRACE_SECONDS * 1000
    ) {
      // Convergence — ONLY on positive removal evidence: the ORIGIN page's OWN
      // pre-fallback render returned 404 or 410 (gone). Such a re-render could neither
      // refresh this entry nor trigger the authoritative opt-out eviction above (a
      // permanent origin 404 that falls back to a non-declared shell — the write gate
      // refuses to cache it). It has now been STALE (since `createdAt + ttl`) beyond the bounded
      // grace — far past any transient deploy-race 404 — so the page is permanently
      // removed: evict it rather than serve its last cached body forever. A 5xx / 429 /
      // timeout / any other status is a DEGRADED DEPENDENCY, not a removal — it MUST
      // keep serving stale (stale-while-revalidate is exactly what protects that
      // request), so it never reaches this branch. Measuring from stale-onset (not
      // creation) means a long-TTL entry still gets the full grace and a transient
      // failure right after expiry keeps serving stale within the grace.
      try {
        await evictSharedEntry();
      } catch (error) {
        console.error('ISR stale-entry eviction failed:', error);
      }
      return true;
    }
    return false;
  } catch (err) {
    console.error('ISR revalidation failed:', err);
    return false;
  }
}

// ISR eligibility for a REQUEST's own pathname: SSR page paths only — never an
// `/api` route. A dotted path is ISR-eligible only when it matches a declared
// page route that is NOT a broad catch-all — a literal (`/feed.xml`) or a
// single-segment param (`/blog/:slug`, so `/blog/release.v2` gets ISR). A broad
// catch-all (`/:path{.+}`, `*`) that merely happens to match a static asset like
// `/robots.txt` does NOT make it page-ISR content. This is the read-gate
// predicate; it deliberately does NOT gate the fallback WRITE sites, which key
// off the fallback TARGET (see `pageToStore`).
function isIsrEligiblePath(
  pathname: string,
  pages: ReadonlyArray<{ pattern: string; revalidate?: number }> | undefined,
  revalidate: number | Record<string, number> | undefined,
  pathRevalidate: Record<string, number> | undefined,
): boolean {
  if (isApiPath(pathname)) {
    return false;
  }
  if (!hasExtension(pathname)) {
    return true;
  }
  return isDottedPathIsrEligible(pages, revalidate, pathRevalidate, pathname);
}

/** Match Cloudflare's glob-only rules, with asset exclusions taking precedence. */
function workerRunsBeforeAssets(routing: RoutingEntry, pathname: string): boolean {
  if (routing.staticDeploymentId) {
    return false;
  }
  const rules = routing.assetConfig?.run_worker_first;
  if (typeof rules === 'boolean') {
    return rules;
  }
  let workerFirst = false;
  for (const rule of rules ?? []) {
    const excluded = rule.startsWith('!');
    if (matchLiteralPattern(excluded ? rule.slice(1) : rule, pathname)) {
      if (excluded) {
        return false;
      }
      workerFirst = true;
    }
  }
  return workerFirst;
}

/**
 * Every static cache shares one representation across callers, so credentials,
 * EventSource semantics, partial requests, and Pages-protocol requests bypass it.
 */
function isSharedStaticCacheRequestEligible(request: Request): boolean {
  return Boolean(
    request.method === 'GET' &&
    !request.headers.has('Range') &&
    !request.headers.has('X-VoidPages') &&
    !shouldBypassIsr(request),
  );
}

/** Shared request-side eligibility for the deploy-versioned static cache. */
function isStaticCacheRequestEligible(
  request: Request,
  pathname: string,
  routing: RoutingEntry,
): boolean {
  return Boolean(
    isSharedStaticCacheRequestEligible(request) &&
    !routing.filesFirst &&
    routing.version &&
    !isApiPath(pathname) &&
    (hasExtension(pathname) || !routing.ssr),
  );
}

/**
 * Whether `pathname` may use the deploy-versioned static cache.
 *
 * - `true`: a static deploy, a non-SSR deploy, or a path the SSR deploy's asset
 *   manifest lists.
 * - `false`: the SSR deploy's asset manifest was read, does not list the path,
 *   and lists no HTML file Cloudflare's `html_handling` would answer it from.
 * - `undefined`: there is no manifest to consult, it could not be read, or
 *   `html_handling` would answer the path from a listed HTML file.
 *
 * Only `true` makes a request a static-cache candidate.
 */
async function isKnownStaticAssetPath(
  env: Env,
  pathname: string,
  routing: RoutingEntry,
  timeoutMs: number,
): Promise<boolean | undefined> {
  if (routing.staticDeploymentId) {
    return true;
  }
  if (!routing.ssr) {
    return true;
  }
  if (!routing.assetManifestId) {
    return undefined;
  }
  try {
    const assetIndex = await openDeploymentAssetIndex(
      env,
      routing.assetManifestId,
      routing.projectId,
      new StaticAssetBudget(Math.min(timeoutMs, STATIC_ASSET_HEDGE_DELAY_MS)),
    );
    if (!assetIndex) {
      return undefined;
    }
    if (await findListedAsset(assetIndex, pathname)) {
      return true;
    }
    // Not a listed file, but Cloudflare's asset layer may still serve or
    // redirect it from an HTML file, so it is not known to be the worker's.
    const htmlHandling = routing.assetConfig?.html_handling ?? 'auto-trailing-slash';
    const decoded = safeDecodePathname(pathname);
    if (
      htmlHandling !== 'none' &&
      ((await hasHtmlHandlingSource(assetIndex, pathname)) ||
        (decoded !== pathname && (await hasHtmlHandlingSource(assetIndex, decoded))))
    ) {
      return undefined;
    }
    return false;
  } catch {
    // Asset identity is an optimization gate. If the manifest is unavailable,
    // dispatch the request live instead of guessing from the URL or response.
    return undefined;
  }
}

/**
 * Whether the manifest lists an HTML file that Cloudflare's `html_handling`
 * serves or redirects to for `pathname`: `/x` from `/x.html` or
 * `/x/index.html`, `/x.html` from `/x/index.html`, and `/x/index.html` from
 * `/x.html`. Every mode except `none` reads these same files.
 */
async function hasHtmlHandlingSource(
  assetIndex: DeploymentAssetIndex,
  pathname: string,
): Promise<boolean> {
  const sources = [`${pathname}.html`, `${pathname}/index.html`];
  if (pathname.endsWith('.html')) {
    const base = pathname.slice(0, -'.html'.length);
    sources.push(`${base}/index.html`);
    if (base.endsWith('/index')) {
      sources.push(`${base.slice(0, -'/index'.length)}.html`);
    }
  }
  const found = await Promise.all(sources.map((source) => assetIndex.file(source)));
  return found.some((asset) => asset !== undefined);
}

/**
 * Whether the user worker, not Cloudflare's asset layer, answers `pathname`.
 * `listed` is the asset manifest's answer for the path (see
 * `isKnownStaticAssetPath`).
 *
 * A worker deploy published since asset manifests were introduced has no
 * manifest only when it uploaded no files, so the worker answers everything.
 * So does a deploy whose `run_worker_first` covers every path. Older live
 * deploys may still have an asset layer without a manifest, so callers use a
 * `true` here for a successful response only when the manifest also marks the
 * path unlisted. Otherwise the asset layer serves listed files itself, and an
 * unlisted path reaches the worker only with `not_found_handling: 'none'`
 * (Cloudflare's default); the SPA shell and the 404 page come from the asset
 * layer. When `listed` is `undefined` (no readable manifest, or an HTML file the
 * asset layer answers the path from), the path is not known to be the worker's.
 */
function workerAnsweredPath(routing: RoutingEntry, listed: boolean | undefined): boolean {
  if (!routing.assetManifestId) {
    return true;
  }
  const runWorkerFirst = routing.assetConfig?.run_worker_first;
  if (
    runWorkerFirst === true ||
    (Array.isArray(runWorkerFirst) && runWorkerFirst.includes('/**'))
  ) {
    return true;
  }
  return listed === false && (routing.assetConfig?.not_found_handling ?? 'none') === 'none';
}

/** Apply the same origin/cached response policy to static reads and writes. */
function isStaticCacheResponseEligible(response: Response): boolean {
  return isSharedCacheableResponse(response) && !isEventStreamResponse(response);
}

/** Only entries written under the current shared-cache policy are safe to serve. */
function isCurrentStaticCacheResponse(response: Response): boolean {
  return hasCurrentSharedCachePolicy(response) && isStaticCacheResponseEligible(response);
}

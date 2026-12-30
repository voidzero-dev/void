import {
  isStaleBuildReload,
  VoidHeader,
  matchSegmentPattern,
  pagesPayloadFitsBuild,
  PAGES_BUILD_HEADER,
  PAGES_PROTOCOL_VERSION,
} from '@void/edge';
import {
  buildVariantOriginalUrl,
  CLIENT_REVALIDATE_CACHE_CONTROL,
  decodeIsrCacheEntry,
  extractPageDataFromHtml,
  hasCurrentPagesJsonCachePolicy,
  hasCurrentSharedCachePolicy,
  hasSharedCacheOptOut,
  hasUnlistedQueryParams,
  isFrameworkDocumentRequest,
  isPageRedirect,
  isSharedCacheableResponse,
  isrCacheResponse,
  isStale,
  normalizePageDataForJsonCache,
  packIsrValue,
  markPagesJsonCachePolicy,
  markSharedCachePolicy,
  resolvePageTtl,
  resolveRevalidateTtl,
  SHARED_CACHE_POLICY_VERSION,
  SHARED_CACHE_POLICY_HEADER,
  serializeHeaders,
  shouldBypassIsr,
  storedNowResponse,
  usesCspNonce,
} from './core.ts';
import type { IsrCacheEntry, IsrCacheMetadata, QueryAllowlist, StoredPageStep } from './core.ts';
import { isrCacheKey, isrCachePrefix, isrCacheVariantPrefix, isrEdgeCacheUrl } from './index.ts';

export {
  extractPageDataFromHtml,
  hasCurrentPagesJsonCachePolicy,
  hasCurrentSharedCachePolicy,
  hasSharedCacheOptOut,
  isSharedCacheableResponse,
  isrCacheResponse,
  isStale,
  normalizePageDataForJsonCache,
  packIsrValue,
  markPagesJsonCachePolicy,
  markSharedCachePolicy,
  resolvePathTtl,
  resolveRevalidateTtl,
  serializeHeaders,
  shouldBypassIsr,
  SHARED_CACHE_POLICY_HEADER,
  SHARED_CACHE_POLICY_VERSION,
  unpackIsrValue,
  usesCspNonce,
  type IsrCacheEntry,
  type IsrCacheMetadata,
} from './core.ts';
export { matchSegmentPattern as matchLiteralPattern };
export { canonicalIsrPathname, denormalizeIsrPath, normalizeIsrPath } from './index.ts';

/**
 * Single-tenant ISR cache for a direct Cloudflare Worker (Void apps and
 * framework deploy wrappers). Every `ISR_CACHE` (KV) and `caches.default`
 * operation fails open: read errors render live, write errors are ignored.
 * KV helpers read the deployment id from `env.__VOID_ISR_DEPLOYMENT_ID`;
 * edge-cache keys use the `deploymentId` option. Both hold the same value.
 */

/** What ISR uses of a KV namespace. Cloudflare's own type would tie callers to one copy of it. */
export interface IsrKvStore {
  getWithMetadata<Metadata>(
    key: string,
    type: 'arrayBuffer',
  ): Promise<{ value: ArrayBuffer | null; metadata: Metadata | null }>;
  put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView,
    options?: { metadata?: unknown },
  ): Promise<void>;
  list(options: { prefix: string; limit?: number; cursor?: string }): Promise<{
    keys: Array<{ name: string }>;
    list_complete: boolean;
    cursor?: string | undefined;
  }>;
  delete(key: string): Promise<void>;
}

/** What ISR uses of a Worker's execution context. */
export interface IsrContext {
  waitUntil(promise: Promise<unknown>): void;
}

/** Env fields ISR reads. Both are optional: without them ISR fails open. */
export interface IsrCacheEnv {
  ISR_CACHE?: IsrKvStore | undefined;
  __VOID_ISR_DEPLOYMENT_ID?: string | undefined;
}

/** Renders a live response for a request (worker dispatch + asset serving). */
export type RenderFn = (request: Request) => Promise<Response>;

export type HandleIsrOptions = Readonly<{
  revalidate: number | Record<string, number> | undefined;
  pages?: ReadonlyArray<{ pattern: string; revalidate?: number | undefined }> | undefined;
  pathRevalidate?: Record<string, number> | undefined;
  deploymentId: string;
  queryAllowlist?: QueryAllowlist | undefined;
  page?: StoredPageStep | undefined;
}>;

// Caps rewrite-variant entries per path, so random values of an allowlisted
// query param cannot grow KV without bound. Existing variants still update.
export const MAX_ISR_VARIANTS_PER_PATH = 200;
// Match managed ISR: tolerate removal responses for 24 hours after expiry.
const ISR_STALE_EVICT_GRACE_MS = 86_400_000;

const DIRECT_ISR_PROJECT_ID = '__void_direct__';

/** Prefix for the current direct deployment's host-scoped cache entries. */
export function isrPrefix(deploymentId: string): string {
  return isrCachePrefix(DIRECT_ISR_PROJECT_ID, deploymentId);
}

/**
 * KV key for an ISR-cached page, scoped by deployment (a new deploy starts with
 * a cold cache) and by host (custom domain, workers.dev, apex, and www stay apart).
 */
export function isrKey(
  deploymentId: string,
  host: string,
  pathname: string,
  variantUrl?: string | null,
): string {
  return isrCacheKey(DIRECT_ISR_PROJECT_ID, deploymentId, host, pathname, variantUrl);
}

export function isrVariantPrefix(deploymentId: string, host: string, pathname: string): string {
  return isrCacheVariantPrefix(DIRECT_ISR_PROJECT_ID, deploymentId, host, pathname);
}

/**
 * Host-registry key. Every host that writes cached content registers here, so a
 * purge without a request host (cron or queue `revalidate({ paths })`) can find
 * the hosts to purge.
 */
export function hostRegistryKey(deploymentId: string, host: string): string {
  return `void-isr-hosts/${deploymentId}/${host}`;
}

/**
 * Edge-cache (`caches.default`) key for the HTML variant. The public URL stays
 * clean; this internal key carries the deployment id so a new deploy never
 * reads HTML produced by an older deploy.
 */
export function htmlEdgeKey(
  host: string,
  pathname: string,
  id: string,
  variantUrl?: string | null,
): string {
  return isrEdgeCacheUrl(host, pathname, id, 'html', variantUrl);
}

/**
 * Edge-cache key for the JSON (pages-protocol) variant. Separated from HTML by
 * the `&__void=json` marker.
 */
export function jsonEdgeKey(
  host: string,
  pathname: string,
  id: string,
  variantUrl?: string | null,
): string {
  return isrEdgeCacheUrl(host, pathname, id, 'json', variantUrl);
}

/** Read an ISR entry from KV. Returns null on a miss, a malformed entry, or any KV error. */
export async function readIsrCache(
  env: IsrCacheEnv,
  host: string,
  pathname: string,
  variantUrl?: string | null,
): Promise<IsrCacheEntry | null> {
  const kv = env.ISR_CACHE;
  if (!kv) {
    return null;
  }
  const key = isrKey(env.__VOID_ISR_DEPLOYMENT_ID ?? '', host, pathname, variantUrl);
  let value: ArrayBuffer | null;
  let metadata: IsrCacheMetadata | null;
  try {
    const result = await kv.getWithMetadata<IsrCacheMetadata>(key, 'arrayBuffer');
    value = result.value;
    metadata = result.metadata;
  } catch {
    return null;
  }
  return decodeIsrCacheEntry(value, metadata);
}

/**
 * Write an ISR entry to KV. The response is cloned before any `await`, so the
 * caller can stream the original body to the client. KV errors are ignored.
 */
export async function writeIsrCache(
  env: IsrCacheEnv,
  host: string,
  pathname: string,
  response: Response,
  ttl: number,
  variantUrl?: string | null,
): Promise<void> {
  const kv = env.ISR_CACHE;
  if (!kv) {
    return;
  }
  const responseClone = response.clone();
  const headers = serializeHeaders(responseClone);
  const status = responseClone.status;

  const id = env.__VOID_ISR_DEPLOYMENT_ID ?? '';
  try {
    const key = isrKey(id, host, pathname, variantUrl);
    if (variantUrl && !(await isVariantWriteAllowed(kv, id, host, pathname, key))) {
      await registerIsrHost(kv, id, host);
      return;
    }
    const body = await responseClone.arrayBuffer();
    const packed = packIsrValue(headers, body);
    await kv.put(key, packed, {
      metadata: {
        s: status,
        c: Date.now(),
        t: ttl,
        p: SHARED_CACHE_POLICY_VERSION,
      } satisfies IsrCacheMetadata,
    });
  } catch {
    // Fail open.
  }
  await registerIsrHost(kv, id, host);
}

async function isVariantWriteAllowed(
  kv: IsrKvStore,
  deploymentId: string,
  host: string,
  pathname: string,
  key: string,
): Promise<boolean> {
  const listed = await kv.list({
    prefix: isrVariantPrefix(deploymentId, host, pathname),
    limit: 1000,
  });
  return (
    listed.keys.length < MAX_ISR_VARIANTS_PER_PATH ||
    listed.keys.some((entry) => entry.name === key)
  );
}

/** `${id}/${host}` pairs this isolate has registered: one registry write per pair, not per page. */
const registeredHosts = new Set<string>();

async function registerIsrHost(kv: IsrKvStore, deploymentId: string, host: string): Promise<void> {
  const guardKey = `${deploymentId}/${host}`;
  if (registeredHosts.has(guardKey)) {
    return;
  }
  // Mark before the await so concurrent writes skip the put; clear on failure so
  // a later write retries instead of leaving the host out of `listIsrHosts()`.
  registeredHosts.add(guardKey);
  try {
    await kv.put(hostRegistryKey(deploymentId, host), '');
  } catch {
    registeredHosts.delete(guardKey);
  }
}

/**
 * List every host registered for a deployment. A registry read error returns
 * the hosts collected so far instead of throwing.
 */
export async function listIsrHosts(kv: IsrKvStore, deploymentId: string): Promise<Array<string>> {
  const prefix = `void-isr-hosts/${deploymentId}/`;
  const hosts: Array<string> = [];
  try {
    let cursor: string | undefined;
    do {
      const list = await kv.list(cursor ? { prefix, cursor } : { prefix });
      for (const key of list.keys) {
        hosts.push(key.name.slice(prefix.length));
      }
      cursor = list.list_complete ? undefined : list.cursor;
    } while (cursor);
  } catch {
    // Fail open.
  }
  return hosts;
}

/** Delete an ISR entry from KV (for example after `x-revalidate: 0`). KV errors are ignored. */
export async function deleteIsrCache(
  env: IsrCacheEnv,
  host: string,
  pathname: string,
  variantUrl?: string | null,
): Promise<void> {
  const kv = env.ISR_CACHE;
  if (!kv) {
    return;
  }
  try {
    await kv.delete(isrKey(env.__VOID_ISR_DEPLOYMENT_ID ?? '', host, pathname, variantUrl));
  } catch {
    // Fail open.
  }
}

export function clientRevalidateResponse(response: Response): Response {
  const res = new Response(response.body, response);
  res.headers.set('Cache-Control', CLIENT_REVALIDATE_CACHE_CONTROL);
  res.headers.delete(SHARED_CACHE_POLICY_HEADER);
  return res;
}

function mediaType(response: Response): string | undefined {
  return response.headers.get('content-type')?.toLowerCase().split(';', 1)[0]?.trim();
}

export function isEventStreamResponse(response: Response): boolean {
  return mediaType(response) === 'text/event-stream';
}

function isHtmlResponse(response: Response): boolean {
  return mediaType(response) === 'text/html';
}

/** Whether a fresh render may be written to the shared KV and edge caches. */
function isStorableRender(response: Response, ttl: number, htmlOnly: boolean): boolean {
  return ttl > 0 && isSharedCacheableResponse(response) && (!htmlOnly || isHtmlResponse(response));
}

/** Whether a successful render opts out of sharing, so cached copies must go. */
function isUncacheableRender(response: Response, ttl: number, htmlOnly: boolean): boolean {
  return (
    response.status === 200 &&
    (ttl === 0 || hasSharedCacheOptOut(response) || (htmlOnly && !isHtmlResponse(response)))
  );
}

/** Whether a stored copy is of the page that answers now. */
function isCopyOf(headers: Headers, asked: string, page: StoredPageStep | undefined): boolean {
  return page === undefined || (headers.get(VoidHeader.PagePath.name) ?? asked) === page.path;
}

/** Headers for a shared HTML cache copy, without ISR-managed or private headers. */
function sharedHtmlCacheHeaders(response: Response, ttl: number): Headers {
  const headers = new Headers(response.headers);
  headers.set('x-isr-cache', 'HIT');
  headers.set('Cache-Control', `public, s-maxage=${ttl}, max-age=0, must-revalidate`);
  markSharedCachePolicy(headers);
  headers.delete('set-cookie');
  headers.delete('x-void-page-data');
  return headers;
}

/** A page's data as the edge cache keeps it. */
export function jsonCacheResponse(
  pageData: string,
  ttl: number,
  state: 'HIT' | 'MISS',
  source: Headers,
): Response {
  const build = source.get(PAGES_BUILD_HEADER);
  const response = new Response(pageData, {
    headers: {
      'content-type': 'application/json',
      // Match the live Pages JSON response: the client parses JSON only when
      // `X-VoidPages` is present, and otherwise reloads the whole page.
      'X-VoidPages': 'true',
      'X-VoidPages-Version': PAGES_PROTOCOL_VERSION,
      // Kept with the payload: a hit for a client from another build must not
      // pass off this render's props as its own.
      ...(build ? { [PAGES_BUILD_HEADER]: build } : {}),
      Vary: 'X-VoidPages, X-VoidPages-Version',
      'Cache-Control': `public, s-maxage=${ttl}, max-age=0, must-revalidate`,
      'x-isr-cache': state,
    },
  });
  // What a copy says about its page, for the app that sends it.
  for (const { name } of [VoidHeader.PagePath, VoidHeader.FallbackPath, VoidHeader.PageOverrides]) {
    const value = source.get(name);
    if (value !== null) {
      response.headers.set(name, value);
    }
  }
  markPagesJsonCachePolicy(response.headers);
  return response;
}

/**
 * Fill the JSON edge cache from a response's page data (the `x-void-page-data`
 * header or the `__VOID_PAGE_DATA__` script). Does nothing without page data;
 * cache errors are ignored.
 */
export async function populateJsonEdgeCache(
  cache: Cache | undefined,
  cacheKey: string,
  response: Response,
  ttl: number,
  state: 'HIT' | 'MISS',
): Promise<void> {
  if (!cache) {
    return;
  }
  try {
    const fromHeader = response.headers.get('x-void-page-data');
    const pageData = fromHeader
      ? normalizePageDataForJsonCache(fromHeader)
      : extractPageDataFromHtml(await response.clone().text());
    if (!pageData) {
      return;
    }
    await cache.put(cacheKey, jsonCacheResponse(pageData, ttl, state, response.headers));
  } catch {
    // Fail open.
  }
}

/**
 * Answer a navigation from the page data in the cached HTML when the Pages
 * JSON entry is missing, so navigations stay off the origin while the HTML is
 * a hit. Only HTML that the current policy admits counts, so a page with a CSP
 * nonce never answers. Nothing is stored: a purge that lands while this runs
 * must not be undone. Returns null without such HTML or page data; cache
 * errors are ignored.
 */
export async function pagesJsonFromCachedHtml(
  cache: Cache | undefined,
  htmlKey: RequestInfo,
): Promise<Response | null> {
  try {
    const html = await cache?.match(htmlKey);
    if (!html || !hasCurrentSharedCachePolicy(html)) {
      return null;
    }
    const pageData = extractPageDataFromHtml(await html.text());
    return pageData ? jsonCacheResponse(pageData, 0, 'HIT', html.headers) : null;
  } catch {
    return null;
  }
}

/** `caches.default`, or `undefined` when reading it throws (for example, with no Cache API). */
function edgeCache(): Cache | undefined {
  try {
    return caches.default;
  } catch {
    return undefined;
  }
}

async function safeCachePut(
  cache: Cache | undefined,
  key: string,
  response: Response,
): Promise<void> {
  if (!cache) {
    return;
  }
  try {
    await cache.put(key, response);
  } catch {
    // Fail open.
  }
}

async function safeCacheDelete(cache: Cache | undefined, key: string): Promise<void> {
  if (!cache) {
    return;
  }
  try {
    await cache.delete(key);
  } catch {
    // Fail open.
  }
}

async function deleteSharedIsrVariants(
  env: IsrCacheEnv,
  cache: Cache | undefined,
  host: string,
  pathname: string,
  keys: { htmlKey: string; jsonKey: string },
  variantUrl: string | null,
): Promise<void> {
  await deleteIsrCache(env, host, pathname, variantUrl);
  await safeCacheDelete(cache, keys.htmlKey);
  await safeCacheDelete(cache, keys.jsonKey);
}

/**
 * Copy a request without its Pages protocol headers.
 * @deprecated Unused by ISR. Preserve the original request when rendering so
 * Pages negotiation remains intact. Removed in the next major version.
 */
export function cloneWithoutVoidPages(request: Request): Request {
  const headers = new Headers(request.headers);
  headers.delete('X-VoidPages');
  headers.delete('X-VoidPages-Version');
  // Construct from the Request, not its URL string, so workerd keeps `request.cf`.
  return new Request(request, { headers });
}

/** Writes a page to KV and to both edge variants. Each reads its own copy, taken before any `await`. */
async function storePage(
  env: IsrCacheEnv,
  page: Response,
  ttl: number,
  to: Readonly<{
    cache: Cache | undefined;
    host: string;
    htmlOnly: boolean;
    keys: { htmlKey: string; jsonKey: string };
    pathname: string;
    variantUrl: string | null;
  }>,
): Promise<void> {
  const { cache, host, htmlOnly, keys, pathname, variantUrl } = to;
  await Promise.all([
    writeIsrCache(env, host, pathname, page, ttl, variantUrl),
    ...(htmlOnly ? [] : [populateJsonEdgeCache(cache, keys.jsonKey, page, ttl, 'HIT')]),
    safeCachePut(
      cache,
      keys.htmlKey,
      new Response(page.clone().body, {
        status: page.status,
        headers: sharedHtmlCacheHeaders(page, ttl),
      }),
    ),
  ]);
}

/**
 * Re-render a stale page in the background and refresh KV and the edge cache.
 * Errors are logged and the stale entry keeps serving. An explicit cache
 * opt-out (including `ttl === 0`) deletes the KV entry and both edge variants.
 */
async function revalidateInBackground(
  env: IsrCacheEnv,
  request: Request,
  host: string,
  pathname: string,
  defaultTtl: number,
  keys: { htmlKey: string; jsonKey: string },
  render: RenderFn,
  variantUrl: string | null,
  htmlOnly: boolean,
  staleSinceMs: number,
  refresh: StoredPageStep['refresh'] | undefined,
): Promise<void> {
  try {
    const rendered = refresh ? await refresh(request) : undefined;
    // Without the page itself, middleware answered, and that is what its copy is judged by.
    const response = rendered?.sent ?? (await render(request));
    const page = rendered ? rendered.page : response;
    const ttl = resolveRevalidateTtl(response, defaultTtl);
    const cache = edgeCache();
    if (response.status === 200 && isEventStreamResponse(response)) {
      if (isUncacheableRender(response, ttl, false)) {
        await deleteSharedIsrVariants(env, cache, host, pathname, keys, variantUrl);
      }
      return;
    }
    if (isStorableRender(response, ttl, htmlOnly) && page && isSharedCacheableResponse(page)) {
      await storePage(env, page, ttl, { cache, host, htmlOnly, keys, pathname, variantUrl });
    } else if (
      isUncacheableRender(response, ttl, htmlOnly) ||
      (page !== undefined && isUncacheableRender(page, ttl, htmlOnly)) ||
      isPageRedirect(response) ||
      // The page now sends a nonce, so it renders live. Drop the copy it replaces,
      // which would otherwise keep serving. A cold miss has nothing to drop.
      (response.status === 200 && usesCspNonce(response.headers)) ||
      ((response.status === 404 || response.status === 410) &&
        Date.now() - staleSinceMs > ISR_STALE_EVICT_GRACE_MS)
    ) {
      // Preserve the last good render during transient failures. Confirmed
      // removals converge after the grace measured from expiry, not creation.
      await deleteSharedIsrVariants(env, cache, host, pathname, keys, variantUrl);
    }
  } catch (err) {
    console.error('ISR revalidation failed:', err);
  }
}

/** Cache only framework document HTML; leave client data requests and other response types live. */
export async function handleFrameworkIsr(
  request: Request,
  env: IsrCacheEnv,
  ctx: IsrContext,
  options: HandleIsrOptions,
  render: RenderFn,
): Promise<Response | null> {
  if (!isFrameworkDocumentRequest(request)) {
    return null;
  }
  return handleIsrInternal(request, env, ctx, options, render, true);
}

/**
 * Run the ISR cache ladder for a request. Returns the response to send, or
 * `null` when the caller should render live: the request is not eligible
 * (not GET, `/api`, Range, `shouldBypassIsr`, or no TTL), a cache read failed,
 * or a miss carries query params outside the allowlist.
 *
 * Pages-protocol (`X-VoidPages`) requests read only the JSON edge cache, and a
 * miss renders live without caching; HTML renders fill the JSON variant. HTML
 * requests read the edge cache, then KV. A stale hit is served while it
 * revalidates in the background, and a cacheable miss fills KV and the edge
 * cache in the background.
 */
export async function handleIsr(
  request: Request,
  env: IsrCacheEnv,
  ctx: IsrContext,
  options: HandleIsrOptions,
  render: RenderFn,
): Promise<Response | null> {
  return handleIsrInternal(request, env, ctx, options, render, false);
}

async function handleIsrInternal(
  request: Request,
  env: IsrCacheEnv,
  ctx: IsrContext,
  options: HandleIsrOptions,
  render: RenderFn,
  htmlOnly: boolean,
): Promise<Response | null> {
  const { revalidate, pages, pathRevalidate, deploymentId, queryAllowlist, page } = options;

  if (request.method !== 'GET') {
    return null;
  }
  // A partial 206 must never read or replace the shared full-response entry.
  if (request.headers.has('range')) {
    return null;
  }
  if (shouldBypassIsr(request)) {
    return null;
  }

  const url = new URL(request.url);
  const pathname = url.pathname;
  if (pathname === '/api' || pathname.startsWith('/api/')) {
    return null;
  }
  const isrTtl = resolvePageTtl(pages, revalidate, pathRevalidate, pathname);
  if (isrTtl <= 0) {
    return null;
  }

  // KV helpers and `revalidate()` read the id from env; fill it for callers
  // that pass only the option.
  env.__VOID_ISR_DEPLOYMENT_ID ??= deploymentId;

  const host = url.hostname;
  // A rewritten URL has copies of its own: the page can read the visitor's URL.
  const originalUrl = page?.originalUrl ?? null;
  const visitorUrl = originalUrl?.href ?? request.url;
  const visitorPath = originalUrl?.pathname ?? pathname;
  const normalizedVariantUrl = buildVariantOriginalUrl(visitorUrl, visitorPath, queryAllowlist);
  const variantUrl =
    originalUrl || new URL(normalizedVariantUrl).search ? normalizedVariantUrl : null;
  // The key drops these params, but a render may still read them. Never store
  // such a render under the shared key.
  const unlisted = hasUnlistedQueryParams(visitorUrl, visitorPath, queryAllowlist);
  const cache = edgeCache();
  const htmlKey = htmlEdgeKey(host, pathname, deploymentId, variantUrl);
  const jsonKey = jsonEdgeKey(host, pathname, deploymentId, variantUrl);
  // Whether a page may be stored is up to the response that is sent, after all middleware.
  const whenSent = (
    response: Response,
    act: (sent: Response, copyHeaders: Headers) => Response,
  ): Response => {
    if (!page) {
      return act(response, response.headers);
    }
    page.onSent(act);
    return response;
  };
  const evictUnlessShared = (sent: Response): Response => {
    if (isUncacheableRender(sent, resolveRevalidateTtl(sent, isrTtl), htmlOnly)) {
      ctx.waitUntil(
        deleteSharedIsrVariants(env, cache, host, pathname, { htmlKey, jsonKey }, variantUrl),
      );
    }
    return sent;
  };

  // Pages protocol: JSON edge cache only (cold colo re-renders JSON).
  if (request.headers.has('X-VoidPages')) {
    // The app decides how to serve older clients. A cached rich payload would
    // bypass its reload response; a legacy request must not evict the new cache.
    if (request.headers.get('X-VoidPages-Version') !== PAGES_PROTOCOL_VERSION) {
      return render(request);
    }
    let jsonCached: Response | undefined;
    try {
      jsonCached = await cache?.match(jsonKey);
    } catch {
      return null; // fail open → caller renders live
    }
    let jsonEntry = jsonCached && hasCurrentPagesJsonCachePolicy(jsonCached) ? jsonCached : null;
    if (!jsonEntry) {
      if (jsonCached) {
        await safeCacheDelete(cache, jsonKey);
      }
      jsonEntry = await pagesJsonFromCachedHtml(cache, htmlKey);
    }
    // A cached payload from another build would hand this client page props it
    // has no components for. Let the app answer below, which reloads a stale
    // tab, and keep the entry: it is still right for clients of its own build.
    if (
      jsonEntry &&
      isCopyOf(jsonEntry.headers, pathname, page) &&
      pagesPayloadFitsBuild(
        jsonEntry.headers.get(PAGES_BUILD_HEADER),
        request.headers.get(PAGES_BUILD_HEADER),
      )
    ) {
      return clientRevalidateResponse(jsonEntry);
    }
    const response = await render(request);
    // The app answered a stale client with its reload response. That says nothing
    // about this path's cached HTML, which other tabs can still use.
    if (isStaleBuildReload(request, response)) {
      return response;
    }
    return whenSent(response, evictUnlessShared);
  }

  // HTML path: L1 edge → L2 KV → live render.

  // L1: edge cache (per-colo, sub-ms).
  let edgeCached: Response | undefined;
  try {
    edgeCached = await cache?.match(htmlKey);
  } catch {
    return null; // fail open → caller renders live
  }
  if (edgeCached && hasCurrentSharedCachePolicy(edgeCached)) {
    return isCopyOf(edgeCached.headers, pathname, page)
      ? clientRevalidateResponse(edgeCached)
      : null;
  }
  if (edgeCached) {
    await safeCacheDelete(cache, htmlKey);
  }

  // L2: KV (global, authoritative). `readIsrCache` fails open to null.
  const cached = await readIsrCache(env, host, pathname, variantUrl);
  if (cached) {
    try {
      const stale = isStale(cached);
      const isCopy = isCopyOf(new Headers(cached.headers), pathname, page);
      if (!isCopy && !stale) {
        return null;
      }
      if (stale) {
        const refresh = async () =>
          revalidateInBackground(
            env,
            // Refresh from the key's own URL, not the triggering one.
            unlisted || page
              ? new Request(normalizedVariantUrl, {
                  method: request.method,
                  headers: request.headers,
                  cf: request.cf,
                })
              : request,
            host,
            pathname,
            isrTtl,
            { htmlKey, jsonKey },
            render,
            variantUrl,
            htmlOnly,
            cached.createdAt + cached.ttl * 1000,
            page?.refresh,
          );
        // The refresh sends this visitor's request. If middleware redirected or refused it after
        // `next()`, the refresh would get the same response, and delete the stored page.
        if (page && isCopy) {
          page.onSent((sent) => {
            if (sent.ok || sent.status === 304) {
              ctx.waitUntil(refresh());
            }
            return sent;
          });
        } else {
          ctx.waitUntil(refresh());
        }
      }
      if (!isCopy) {
        return null;
      }
      const cacheResponse = isrCacheResponse(cached, stale);
      // A stale entry is being replaced or evicted by revalidation. Warming it
      // concurrently can race an authoritative private/no-store response and
      // restore stale public HTML after that response deletes the cache.
      if (!stale) {
        ctx.waitUntil(safeCachePut(cache, htmlKey, cacheResponse.clone()));
      }
      return clientRevalidateResponse(cacheResponse);
    } catch {
      return null; // fail open → caller renders live
    }
  }

  // Miss: render live, cache in the background (only when cacheable). A URL
  // with params outside the allowlist renders live without filling the cache.
  if (unlisted) {
    return null;
  }
  const response = await render(request);
  if (isEventStreamResponse(response)) {
    return response;
  }
  if (!isStorableRender(response, resolveRevalidateTtl(response, isrTtl), htmlOnly)) {
    return whenSent(response, evictUnlessShared);
  }
  // Taken before the client reads the body, and before middleware can replace it.
  const { body, status } = response.clone();
  return whenSent(response, (sent, copyHeaders) => {
    const ttl = resolveRevalidateTtl(sent, isrTtl);
    const copy = new Response(body, { status, headers: copyHeaders });
    if (!isStorableRender(sent, ttl, htmlOnly) || !isSharedCacheableResponse(copy)) {
      void copy.body?.cancel();
      return evictUnlessShared(sent);
    }
    ctx.waitUntil(
      storePage(env, copy, ttl, {
        cache,
        host,
        htmlOnly,
        keys: { htmlKey, jsonKey },
        pathname,
        variantUrl,
      }),
    );
    void copy.body?.cancel();
    return storedNowResponse(sent, copyHeaders);
  });
}

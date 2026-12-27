import {
  anyMiddlewareMatcher,
  hasAccessIdentityHeaders,
  matchLiteralPattern,
  matchSegmentPattern,
  VoidHeader,
} from '@void/edge';
import type { MiddlewarePathList } from '@void/edge';

/**
 * Bump when a cached response accepted by an older writer can no longer be
 * proven safe to share. Readers reject entries from earlier policies instead
 * of replaying opaque bodies whose private headers were stripped at write time.
 */
export const SHARED_CACHE_POLICY_VERSION = 5 as const;
export const SHARED_CACHE_POLICY_HEADER = 'x-void-shared-cache-policy';

/** Stamp an internal edge-cache representation with the policy that admitted it. */
export function markSharedCachePolicy(headers: Headers): void {
  headers.set(SHARED_CACHE_POLICY_HEADER, String(SHARED_CACHE_POLICY_VERSION));
}

/**
 * Reject opaque edge entries admitted before the current privacy policy,
 * including pages stored with a CSP nonce before such pages rendered live.
 */
export function hasCurrentSharedCachePolicy(response: Response): boolean {
  return (
    response.headers.get(SHARED_CACHE_POLICY_HEADER) === String(SHARED_CACHE_POLICY_VERSION) &&
    !usesCspNonce(response.headers)
  );
}

// Pages JSON entries carry no CSP header, so a reader can't tell whether the
// page that filled one used a nonce. Bump the revision alone to drop JSON
// entries while HTML entries stay warm. Revision 1: pages with a CSP nonce no
// longer fill them.
const PAGES_JSON_CACHE_REVISION = 1;
const PAGES_JSON_CACHE_POLICY = `${SHARED_CACHE_POLICY_VERSION}.${PAGES_JSON_CACHE_REVISION}`;

/** Stamp a Pages JSON edge entry with the policy that admitted it. */
export function markPagesJsonCachePolicy(headers: Headers): void {
  headers.set(SHARED_CACHE_POLICY_HEADER, PAGES_JSON_CACHE_POLICY);
}

/** Reject Pages JSON edge entries admitted before the current policy. */
export function hasCurrentPagesJsonCachePolicy(response: Response): boolean {
  return response.headers.get(SHARED_CACHE_POLICY_HEADER) === PAGES_JSON_CACHE_POLICY;
}

/**
 * A CSP nonce must be new on every response, so a stored copy would hand every
 * visitor the same one. Such responses render live instead of being shared.
 */
export function usesCspNonce(headers: Headers): boolean {
  return ['content-security-policy', 'content-security-policy-report-only'].some((name) =>
    /(?:^|[\s;,])'nonce-/i.test(headers.get(name) ?? ''),
  );
}

/**
 * KV metadata stored with every ISR cache entry. Writers should annotate it with
 * `satisfies IsrCacheMetadata` so a renamed field fails typecheck.
 */
export type IsrCacheMetadata = Readonly<{
  /** HTTP status code. */
  s: number;
  /** Creation time in milliseconds since the Unix epoch. */
  c: number;
  /** Freshness lifetime in seconds. */
  t: number;
  /** Shared-response privacy policy version. */
  p: typeof SHARED_CACHE_POLICY_VERSION;
}>;

export type IsrCacheEntry = Readonly<{
  body: ReadableStream;
  status: number;
  headers: Record<string, string>;
  createdAt: number;
  ttl: number;
}>;

/**
 * For an app that asks for the stored page only once its middleware let the request through. The
 * page is stored as it left its handler, so nothing that middleware added for one visitor is in it.
 * Whether it may be stored depends on the answer that was sent: middleware can say that it's private.
 */
export type StoredPageStep = Readonly<{
  /** The path of the page that answers. Middleware can have rewritten the request to it. */
  path: string;
  /** The visitor's URL, when a routing rule rewrote it. */
  originalUrl: URL | null;
  /** The answer that was sent, or null when there was none. */
  sent: Promise<Response | null>;
  /** Renders the page again through the whole app. */
  refresh: (request: Request) => Promise<{ page: Response | undefined; sent: Response }>;
}>;

const PAGE_DATA_SCRIPT_RE =
  /<script\b[^>]*\bid=(["'])__VOID_PAGE_DATA__\1[^>]*>([\s\S]*?)<\/script>/i;
const SKIP_HEADERS = new Set(['cache-control', 'x-isr-cache', 'x-void-page-data', 'set-cookie']);

/** Map of literal path pattern to the query names retained in an ISR cache variant. */
export type QueryAllowlist = Record<string, ReadonlyArray<string>>;

/**
 * Normalize a request URL for cache-key use by retaining only query parameters
 * explicitly allowlisted for its user-facing pathname.
 */
export function buildVariantOriginalUrl(
  requestUrl: string,
  pathname: string,
  queryAllowlist: QueryAllowlist | undefined,
): string {
  const url = new URL(requestUrl);
  if (!url.search) {
    return url.toString();
  }
  const allowed = resolveQueryAllowlist(queryAllowlist, pathname);
  if (allowed.size === 0) {
    url.search = '';
    return url.toString();
  }
  const keys = [...new Set(url.searchParams.keys())].filter((key) => allowed.has(key)).sort();
  const filtered = new URLSearchParams();
  for (const key of keys) {
    for (const value of url.searchParams.getAll(key)) {
      filtered.append(key, value);
    }
  }
  const filteredString = filtered.toString();
  url.search = filteredString ? `?${filteredString}` : '';
  return url.toString();
}

/**
 * True when the request carries a query parameter that the cache key leaves
 * out. A render made from such a URL may depend on that parameter, so it must
 * not be stored under the shared key.
 */
export function hasUnlistedQueryParams(
  requestUrl: string,
  pathname: string,
  allowlist: QueryAllowlist | undefined,
): boolean {
  const url = new URL(requestUrl);
  if (!url.search) {
    return false;
  }
  const allowed = resolveQueryAllowlist(allowlist, pathname);
  for (const key of url.searchParams.keys()) {
    if (!allowed.has(key)) {
      return true;
    }
  }
  return false;
}

/** Keep only exact allowlist patterns for uncapped static-cache consumers. */
export function exactQueryAllowlist(
  allowlist: QueryAllowlist | undefined,
): QueryAllowlist | undefined {
  if (!allowlist) {
    return undefined;
  }
  const exact = Object.fromEntries(
    Object.entries(allowlist).filter(([pattern]) => !pattern.includes('*')),
  );
  return Object.keys(exact).length > 0 ? exact : undefined;
}

function resolveQueryAllowlist(
  allowlist: QueryAllowlist | undefined,
  pathname: string,
): Set<string> {
  if (!allowlist) {
    return new Set();
  }
  for (const [pattern, params] of Object.entries(allowlist)) {
    if (matchLiteralPattern(pattern, pathname)) {
      return new Set(params);
    }
  }
  return new Set();
}

/** Pack response headers and body into the canonical ISR binary value. */
export function packIsrValue(headers: Record<string, string>, body: ArrayBuffer): ArrayBuffer {
  const headerJson = new TextEncoder().encode(JSON.stringify(headers));
  const buffer = new ArrayBuffer(4 + headerJson.byteLength + body.byteLength);
  const view = new DataView(buffer);
  view.setUint32(0, headerJson.byteLength, true);
  new Uint8Array(buffer, 4, headerJson.byteLength).set(headerJson);
  new Uint8Array(buffer, 4 + headerJson.byteLength).set(new Uint8Array(body));
  return buffer;
}

/** Unpack a canonical ISR binary value, returning null for malformed bytes. */
export function unpackIsrValue(
  buffer: ArrayBuffer,
): { headers: Record<string, string>; body: ArrayBuffer } | null {
  if (buffer.byteLength < 4) {
    return null;
  }
  const view = new DataView(buffer);
  const headerLength = view.getUint32(0, true);
  if (buffer.byteLength < 4 + headerLength) {
    return null;
  }
  try {
    const headerBytes = new Uint8Array(buffer, 4, headerLength);
    const parsed = JSON.parse(new TextDecoder().decode(headerBytes)) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(parsed)) {
      if (typeof value !== 'string') {
        return null;
      }
      headers[name] = value;
    }
    return { headers, body: buffer.slice(4 + headerLength) };
  } catch {
    return null;
  }
}

/** Decode and validate a KV value plus metadata into a safe cache entry. */
export function decodeIsrCacheEntry(
  value: ArrayBuffer | null,
  metadata: IsrCacheMetadata | null,
): IsrCacheEntry | null {
  if (!value || !metadata) {
    return null;
  }
  const unpacked = unpackIsrValue(value);
  if (!unpacked) {
    return null;
  }
  if (!Number.isInteger(metadata.s) || metadata.s < 200 || metadata.s > 599) {
    return null;
  }
  if (
    !Number.isFinite(metadata.c) ||
    metadata.c <= 0 ||
    !Number.isFinite(metadata.t) ||
    metadata.t <= 0 ||
    metadata.p !== SHARED_CACHE_POLICY_VERSION
  ) {
    return null;
  }
  try {
    if (usesCspNonce(new Headers(unpacked.headers))) {
      return null;
    }
  } catch {
    return null;
  }
  return {
    body: new ReadableStream({
      start(controller): void {
        controller.enqueue(new Uint8Array(unpacked.body));
        controller.close();
      },
    }),
    status: metadata.s,
    headers: unpacked.headers,
    createdAt: metadata.c,
    ttl: metadata.t,
  };
}

/** Check whether an ISR cache entry has passed its freshness lifetime. */
export function isStale(entry: IsrCacheEntry, now: number = Date.now()): boolean {
  return now - entry.createdAt > entry.ttl * 1000;
}

/** Build an edge-cacheable response from a validated ISR cache entry. */
export function isrCacheResponse(
  entry: IsrCacheEntry,
  stale: boolean,
  now: number = Date.now(),
): Response {
  const headers = new Headers(entry.headers);
  headers.set('x-isr-cache', stale ? 'STALE' : 'HIT');
  if (stale) {
    headers.set(
      'Cache-Control',
      `public, s-maxage=${Math.min(10, entry.ttl)}, max-age=0, must-revalidate`,
    );
  } else {
    const remainingSeconds = Math.max(
      0,
      Math.floor((entry.createdAt + entry.ttl * 1000 - now) / 1000),
    );
    headers.set(
      'Cache-Control',
      `public, s-maxage=${remainingSeconds}, max-age=0, must-revalidate`,
    );
  }
  markSharedCachePolicy(headers);
  return new Response(entry.body, { status: entry.status, headers });
}

/** Resolve an x-revalidate override, falling back for absent or invalid values. */
export function resolveRevalidateTtl(response: Response, defaultTtl: number): number {
  const header = response.headers.get('x-revalidate');
  if (header === null) {
    return defaultTtl;
  }
  const value = Number.parseInt(header, 10);
  return Number.isNaN(value) || value < 0 ? defaultTtl : value;
}

/**
 * Representations a single cached entry per path cannot hold: the entry stores
 * one body, so a request that negotiates one of these reads must render live.
 */
const LIVE_ONLY_MEDIA_TYPES = ['text/event-stream', 'text/markdown'] as const;

function negotiatesLiveOnlyMediaType(request: Request): boolean {
  const accept = request.headers.get('Accept')?.toLowerCase();
  if (!accept) {
    return false;
  }
  return accept
    .split(',')
    .some((part) =>
      LIVE_ONLY_MEDIA_TYPES.some((mediaType) => part.split(';', 1)[0]?.trim() === mediaType),
    );
}

/** Return whether credentials or negotiated media types require an ISR bypass. */
export function shouldBypassIsr(request: Request): boolean {
  return (
    request.headers.has('Cookie') ||
    request.headers.has('Authorization') ||
    // Access in front of a native deploy sends its token; platform dispatch sends the identity.
    request.headers.has('Cf-Access-Jwt-Assertion') ||
    hasAccessIdentityHeaders(request.headers) ||
    negotiatesLiveOnlyMediaType(request)
  );
}

/** Only document navigations may read a framework's shared HTML cache. */
export function isFrameworkDocumentRequest(request: Request): boolean {
  if (request.method !== 'GET' || request.headers.has('X-VoidPages')) {
    return false;
  }
  if (new URL(request.url).pathname.startsWith('/__void/')) {
    return false;
  }
  const acceptsHtml = request.headers
    .get('accept')
    ?.split(',')
    .some((value) => value.trim().toLowerCase().split(';', 1)[0] === 'text/html');
  if (!acceptsHtml) {
    return false;
  }
  const mode = request.headers.get('sec-fetch-mode')?.toLowerCase();
  if (mode && mode !== 'navigate') {
    return false;
  }
  const destination = request.headers.get('sec-fetch-dest')?.toLowerCase();
  if (destination && destination !== 'document') {
    return false;
  }
  if (request.headers.has('rsc') || request.headers.has('x-nextjs-data')) {
    return false;
  }
  return true;
}

/** Return whether a response explicitly forbids storage in a shared cache. */
export function hasSharedCacheOptOut(response: Response): boolean {
  // Only the Pages protocol has a separate cache representation. Every other
  // header-dependent response must render live, including Vary: *. A Pages
  // answer varies on Purpose when its loader tells prefetches from navigations;
  // Pages answers are never stored, so that keeps the page's cached HTML.
  const pagesAnswer = response.headers.get('X-VoidPages') === 'true';
  if (
    response.headers
      .get('Vary')
      ?.split(',')
      .some((name) => {
        const header = name.trim().toLowerCase();
        return (
          header !== '' &&
          header !== 'x-voidpages' &&
          header !== 'x-voidpages-version' &&
          !(pagesAnswer && header === 'purpose')
        );
      })
  ) {
    return true;
  }
  if (response.headers.has('Set-Cookie')) {
    return true;
  }
  const cacheControl = response.headers.get('Cache-Control');
  if (!cacheControl) {
    return false;
  }
  return cacheControl.split(',').some((part) => {
    const directive = part.split('=', 1)[0]?.trim().toLowerCase();
    return directive === 'private' || directive === 'no-store' || directive === 'no-cache';
  });
}

/** Headers that the app or a platform's router sent as a list, in a header of its own. */
export function readHeaderList(value: string): Headers {
  const headers = new Headers();
  const list: unknown = JSON.parse(value);
  for (const pair of Array.isArray(list) ? list : []) {
    if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string') {
      headers.append(pair[0], pair[1]);
    }
  }
  return headers;
}

/**
 * An `/api` route. Its answer is for one caller, so it must never enter the shared page cache:
 * directly, or through a fallback rule that turns a page's 404 into a 200 from `/api/*`.
 */
export function isApiPath(pathname: string): boolean {
  return pathname === '/api' || pathname.startsWith('/api/');
}

export function isHtmlResponse(response: Response): boolean {
  return (
    response.headers.get('content-type')?.toLowerCase().split(';', 1)[0]?.trim() === 'text/html'
  );
}

/**
 * Effective ISR TTL for a `pages` entry that ALREADY matched `pathname`,
 * decoding the 3-STATE table the framework's `collectPages` emits:
 *   - a baked number is authoritative — `> 0` = ISR on, `0` = an EXPLICIT
 *     opt-out (a per-page `export const revalidate = 0`, or a global-0 config);
 *   - an ABSENT `revalidate` is INHERIT-eligible — resolve the RAW per-path
 *     `pathRevalidate` OBJECT config against the ACTUAL path, so a per-path `0`
 *     opt-out (or a wildcard / exact rule) that a dynamic page pattern straddles
 *     is honored at the edge (build-time baking cannot — hence the split).
 * Keep in sync with `collectPages` (`packages/void/src/isr-config.ts`) and the api
 * prewarm mirror (`packages/api/src/routes/deploy.ts`).
 */
export function matchedPageTtl(
  page: { pattern: string; revalidate?: number },
  pathRevalidate: Record<string, number> | undefined,
  pathname: string,
): number {
  if (page.revalidate === undefined) {
    return resolvePathTtl(pathRevalidate, pathname);
  }
  return page.revalidate > 0 ? page.revalidate : 0;
}

/**
 * A pattern is LITERAL when it has no param (`:name` or `[name]`), regex (`{...}`), or
 * wildcard (`*`) marker — so `matchSegmentPattern` matches ONLY the exact path,
 * never an arbitrary one. Used by `matchesLiteralPage` (applied to the whole
 * pattern).
 */
function isLiteralPattern(pattern: string): boolean {
  return !/[:{*[]/.test(pattern);
}

/**
 * True iff `target` EXACTLY matches a declared LITERAL ISR page (positive TTL).
 * A literal page pattern matches exactly one path, so a match POSITIVELY
 * identifies the fallback target as that specific author-declared ISR page.
 * A catch-all (`/:path{.+}`) or param page (`/:slug`) is NOT literal and never
 * vouches — it matches arbitrary paths, so it cannot certify an arbitrary
 * fallback target as public page content.
 */
export function matchesLiteralPage(
  pages: ReadonlyArray<{ pattern: string; revalidate?: number }> | undefined,
  target: string,
  pathRevalidate: Record<string, number> | undefined,
): boolean {
  if (!pages) {
    return false;
  }
  for (const page of pages) {
    if (matchSegmentPattern(page.pattern, target)) {
      // First matching route WINS — mirror resolvePageTtl / the framework's
      // matchRoute order (0077's invariant: never re-order, never skip a matching
      // route). Authorize shared-caching of a fallback render only when that WINNING
      // route is an exact literal page with a positive effective TTL; a catch-all/param
      // winner means the framework renders this path dynamically, so it must NOT be
      // cached. `matchedPageTtl` resolves an inherit-eligible literal page against the
      // per-path config (a literal page maps to exactly one path — no straddle).
      return isLiteralPattern(page.pattern) && matchedPageTtl(page, pathRevalidate, target) > 0;
    }
  }
  return false;
}

/**
 * What a platform may store of an app's answer, or null. The router asks this for a page that it
 * hasn't stored and for one that it refreshes, and the API for one that a deploy renders.
 *
 * A stored page is the page as it left its handler, without the headers that middleware added for one
 * visitor. The app says which are its own, and that there is no page when middleware replaced it. An
 * app without `pageMiddleware` never says, and its whole answer is stored.
 */
export function pageToStore(
  answer: Response,
  options: {
    app: Readonly<{
      type?: string | undefined;
      pages?: ReadonlyArray<{ pattern: string; revalidate?: number }> | undefined;
      pathRevalidate?: Record<string, number> | undefined;
      pageMiddleware?: ReadonlyArray<MiddlewarePathList> | undefined;
    }>;
    ttl: number;
    /** Where the answer came from. */
    path: string;
    /** The visitor's path, when a fallback rule led from it to `path`. */
    fallbackFrom?: string | undefined;
  },
): Response | null {
  const { app, fallbackFrom, path, ttl } = options;
  const isHtml = isHtmlResponse(answer);
  if (
    ttl <= 0 ||
    isApiPath(path) ||
    (app.type === 'framework' && !isHtml) ||
    !isSharedCacheableResponse(answer)
  ) {
    return null;
  }
  if (fallbackFrom !== undefined) {
    // It is stored under the visitor's path. That must not make a personal answer public, so a rule
    // has to lead to a page that the app declares. Middleware for either path decides on each visit,
    // and a copy under one path can't reach both.
    const covers = anyMiddlewareMatcher(app.pageMiddleware ?? []);
    if (
      !isHtml ||
      !matchesLiteralPage(app.pages, path, app.pathRevalidate) ||
      covers(fallbackFrom) ||
      covers(path)
    ) {
      return null;
    }
  }
  if (!app.pageMiddleware) {
    return answer;
  }
  const own = answer.headers.get(VoidHeader.PageHeaders.name);
  const page = { status: answer.status, headers: readHeaderList(own ?? '[]') };
  return own !== null && isSharedCacheableResponse(new Response(null, page))
    ? new Response(answer.clone().body, page)
    : null;
}

/** Return whether a complete render may be persisted in the shared ISR cache. */
export function isSharedCacheableResponse(response: Response): boolean {
  return (
    response.status === 200 && !hasSharedCacheOptOut(response) && !usesCspNonce(response.headers)
  );
}

/**
 * Return whether a page now redirects. A redirect is never stored, so nothing replaces the page's
 * stored copy: a refresh that gets one must delete the copy, or it would be served stale for good.
 */
export function isPageRedirect(response: Response): boolean {
  return [301, 302, 303, 307, 308].includes(response.status);
}

/** Resolve the first matching path TTL using Void route-pattern semantics. */
export function resolvePathTtl(
  revalidate: number | Record<string, number> | undefined,
  pathname: string,
): number {
  if (revalidate === null || revalidate === undefined) {
    return 0;
  }
  if (typeof revalidate === 'number') {
    return revalidate;
  }
  for (const [pattern, ttl] of Object.entries(revalidate)) {
    if (matchSegmentPattern(pattern, pathname)) {
      return ttl;
    }
  }
  return 0;
}

/** One ordered page-route entry in the shared ISR TTL policy. */
export type IsrPageTtl = Readonly<{ pattern: string; revalidate?: number | undefined }>;

/**
 * Resolve ISR TTL from the framework's ordered page table.
 *
 * The first matching page is authoritative. A baked positive TTL enables ISR,
 * a baked `0` opts out, and an absent TTL inherits from the raw per-path config.
 * Only requests that match no page fall back to the flattened revalidate config.
 */
export function resolvePageTtl(
  pages: ReadonlyArray<IsrPageTtl> | undefined,
  revalidate: number | Record<string, number> | undefined,
  pathRevalidate: Record<string, number> | undefined,
  pathname: string,
): number {
  if (pages) {
    for (const page of pages) {
      if (!matchSegmentPattern(page.pattern, pathname)) {
        continue;
      }
      return page.revalidate === undefined
        ? resolvePathTtl(pathRevalidate, pathname)
        : page.revalidate > 0
          ? page.revalidate
          : 0;
    }
  }
  return resolvePathTtl(revalidate, pathname);
}

interface SerializedHeaders {
  [name: string]: string;
}

/** Extract response headers while removing ISR-managed and private headers. */
export function serializeHeaders(response: Response): SerializedHeaders {
  const result: SerializedHeaders = {};
  response.headers.forEach((value, key) => {
    if (!SKIP_HEADERS.has(key.toLowerCase())) {
      result[key] = value;
    }
  });
  return result;
}

/** Validate page data before storing it as the JSON ISR variant. */
export function normalizePageDataForJsonCache(raw: string): string | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    // A page whose loader asked how it was requested embeds props for the
    // document only, which must not answer a client navigation.
    if (
      parsed === null ||
      (typeof parsed === 'object' &&
        (('deferred' in parsed && parsed.deferred !== undefined) ||
          ('deferredKeys' in parsed && parsed.deferredKeys !== undefined) ||
          ('documentProps' in parsed && parsed.documentProps === true)))
    ) {
      return null;
    }
    return raw;
  } catch {
    return null;
  }
}

/** Extract validated Void Pages data embedded in an HTML response. */
export function extractPageDataFromHtml(html: string): string | null {
  const match = html.match(PAGE_DATA_SCRIPT_RE);
  return match ? normalizePageDataForJsonCache(match[2]) : null;
}

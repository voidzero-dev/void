/** Which answers of an app a platform stores as pages. Dispatch and the API's prewarm share it. */
import { anyMiddlewareMatcher, matchSegmentPattern, VoidHeader } from '@void/edge';
import type { MiddlewarePathList } from '@void/edge';
import {
  hasSharedCacheOptOut,
  isSharedCacheableResponse,
  readHeaderList,
  resolvePathTtl,
} from '@void/isr/core';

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
  page: { pattern: string; revalidate?: number | undefined },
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
  pages: ReadonlyArray<{ pattern: string; revalidate?: number | undefined }> | undefined,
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
      pages?: ReadonlyArray<{ pattern: string; revalidate?: number | undefined }> | undefined;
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
  if (!app.pageMiddleware && fallbackFrom === undefined) {
    return answer;
  }
  const headers = app.pageMiddleware ? storedPageHeaders(answer) : new Headers(answer.headers);
  if (fallbackFrom !== undefined) {
    headers?.set(VoidHeader.FallbackPath.name, path);
  }
  const page = { status: answer.status, headers };
  return headers && isSharedCacheableResponse(new Response(null, page))
    ? new Response(answer.clone().body, page)
    : null;
}

/** The headers that the app gives the copy of its page. */
function storedPageHeaders(answer: Response): Headers | undefined {
  const list = answer.headers.get(VoidHeader.PageHeaders.name);
  return list === null ? undefined : readHeaderList(list);
}

/** Whether a page may no longer be shared, by its answer or by the headers for its copy. */
export function optsOutOfStore(answer: Response): boolean {
  const headers = storedPageHeaders(answer);
  return (
    hasSharedCacheOptOut(answer) ||
    (headers !== undefined && hasSharedCacheOptOut(new Response(null, { headers })))
  );
}

/** Current Pages wire version; a missing header identifies legacy clients. */
export const PAGES_PROTOCOL_VERSION = '2';

/**
 * The build a request or response belongs to. Unlike the protocol version it
 * changes with every deploy, so a tab that outlives a deployment can tell that
 * the chunks it still holds are gone.
 */
export const PAGES_BUILD_HEADER = 'X-VoidPages-Build';

/**
 * Set on a page response whose loader asked how it was requested, with
 * `c.isClientNavigation()` or `c.isPrefetch()`. The page data its HTML embeds was
 * loaded for a document, so it must not stand in for a client navigation's payload.
 */
export const PAGE_REQUEST_KIND_HEADER = 'X-Void-Request-Kind';

/** Whether a page response depends on how it was requested; see {@link PAGE_REQUEST_KIND_HEADER}. */
export function dependsOnRequestKind(headers: Headers): boolean {
  return headers.has(PAGE_REQUEST_KIND_HEADER);
}

export const PAGE_ACTION_RESULT_HEADER = 'X-VoidPages-Action-Result';
export const PAGE_ACTION_RESULT_TYPE = 'application/vnd.void.action-result+json';
export const PAGE_ACTION_VALIDATION_HEADER = 'X-VoidPages-Action-Validation';

export function isPageActionResult(headers: Headers): boolean {
  const type = headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase();
  return type === PAGE_ACTION_RESULT_TYPE;
}

export function hasProtectedPageActionContentType(response: Response): boolean {
  const { headers, status } = response;
  return (
    isPageActionResult(headers) ||
    (status === 422 &&
      headers.get(PAGE_ACTION_VALIDATION_HEADER) === 'true' &&
      headers.get('Content-Type') === 'application/json')
  );
}

/** Result-only action replies, including field errors, must stay uncached after header rules. */
export function protectPageActionResultCache(headers: Headers, original: Headers = headers): void {
  if (
    !original.has(PAGE_ACTION_RESULT_HEADER) &&
    original.get(PAGE_ACTION_VALIDATION_HEADER) !== 'true' &&
    !isPageActionResult(original)
  ) {
    return;
  }
  headers.set('Cache-Control', 'no-store');
  headers.delete('CDN-Cache-Control');
  headers.delete('Cloudflare-CDN-Cache-Control');
  headers.delete('Surrogate-Control');
}

/**
 * Whether a build id seen on the wire belongs to another deployment. A peer
 * that sends no id (an older Void, or a parse of a partial response) is not
 * evidence of a new build, so it never counts as a mismatch.
 */
export function isStaleBuild(buildId: string, seen: string | null | undefined): boolean {
  return buildId !== '' && typeof seen === 'string' && seen !== buildId;
}

/** Request and response headers that carry a build, empty when none is known. */
export function buildHeaders(buildId: string): Record<string, string> {
  return buildId === '' ? {} : { [PAGES_BUILD_HEADER]: buildId };
}

/**
 * Whether a cached Pages payload may answer a request. A client that names no
 * build cannot tell builds apart, so it keeps the cached payload. A client that
 * names one accepts only a payload from that same build, and an entry without an
 * id predates ids, so it is not trusted either.
 */
export function pagesPayloadFitsBuild(
  cachedBuild: string | null,
  requestBuild: string | null,
): boolean {
  return requestBuild === null || cachedBuild === requestBuild;
}

/**
 * Whether `response` is the app's reload answer to a Pages client from another
 * build: an empty plain-text answer without page data, naming a build other than
 * the one the client sent. A rendered page, such as an island route's HTML, is
 * not one even when it names another build. The reload answer says nothing about
 * cached copies of the page, which other tabs still use.
 */
export function isStaleBuildReload(request: Request, response: Response): boolean {
  const sent = request.headers.get(PAGES_BUILD_HEADER);
  const answered = response.headers.get(PAGES_BUILD_HEADER);
  const type = (response.headers.get('Content-Type') ?? '').split(';', 1)[0]?.trim();
  return (
    request.headers.has('X-VoidPages') &&
    !response.headers.has('X-VoidPages') &&
    type === 'text/plain' &&
    sent !== null &&
    answered !== null &&
    sent !== answered
  );
}

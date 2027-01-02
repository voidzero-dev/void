import { VoidHeader } from './void-headers.ts';

/** Current Pages wire version; a missing header identifies legacy clients. */
export const PAGES_PROTOCOL_VERSION = '2';

/**
 * The build a request or response belongs to. Unlike the protocol version it
 * changes with every deploy, so a tab that outlives a deployment can tell that
 * the chunks it still holds are gone.
 */
export const PAGES_BUILD_HEADER: typeof VoidHeader.PagesBuild.name = VoidHeader.PagesBuild.name;

/**
 * The `<meta name>` that carries the build of a server-rendered or prerendered
 * page. The Pages client reads its own build from the document it started on, so
 * the id never sits in a JavaScript chunk, where it would rename the chunk, and
 * every chunk importing it, on each deploy.
 */
export const PAGES_BUILD_META = 'void-pages-build';

export const PAGE_ACTION_RESULT_HEADER: typeof VoidHeader.PagesActionResult.name =
  VoidHeader.PagesActionResult.name;
export const PAGE_ACTION_RESULT_TYPE = 'application/vnd.void.action-result+json';
export const PAGE_ACTION_VALIDATION_HEADER: typeof VoidHeader.PagesActionValidation.name =
  VoidHeader.PagesActionValidation.name;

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

/** Headers besides `Cache-Control` that say how long to keep an answer. Some caches read one first. */
export const OTHER_CACHE_POLICY_HEADERS: ReadonlyArray<string> = [
  'CDN-Cache-Control',
  'Cloudflare-CDN-Cache-Control',
  'Surrogate-Control',
  'Expires',
];

/** Makes `policy` the only one that says how long an answer is kept. */
export function replaceCachePolicy(headers: Headers, policy: string): void {
  headers.set('Cache-Control', policy);
  for (const name of OTHER_CACHE_POLICY_HEADERS) {
    headers.delete(name);
  }
}

const CACHE_POLICY_HEADERS: ReadonlySet<string> = new Set(
  ['Cache-Control', ...OTHER_CACHE_POLICY_HEADERS].map((name) => name.toLowerCase()),
);

/** How far a policy limits who may keep an answer: `no-store` nobody, `private` only the visitor. */
function cacheLimit(policy: string | null): number {
  const directives = policy?.toLowerCase().split(/\s*,\s*/) ?? [];
  return directives.includes('no-store') ? 2 : directives.includes('private') ? 1 : 0;
}

/**
 * Whether a header rule may set this header on an answer. The code that sent `no-store` or `private`
 * knows who the answer is for and a rule doesn't, so a rule can only make that stricter.
 */
export const allowsHeaderRule = (answer: Headers, name: string, value: string): boolean =>
  !CACHE_POLICY_HEADERS.has(name.toLowerCase()) ||
  cacheLimit(value) >= cacheLimit(answer.get('Cache-Control'));

/** Result-only action replies, including field errors, must stay uncached after header rules. */
export function protectPageActionResultCache(headers: Headers, original: Headers = headers): void {
  if (
    !original.has(PAGE_ACTION_RESULT_HEADER) &&
    original.get(PAGE_ACTION_VALIDATION_HEADER) !== 'true' &&
    !isPageActionResult(original)
  ) {
    return;
  }
  replaceCachePolicy(headers, 'no-store');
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

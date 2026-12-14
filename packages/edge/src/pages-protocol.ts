/** Current Pages wire version; a missing header identifies legacy clients. */
export const PAGES_PROTOCOL_VERSION = '2';

/** Marks a Pages client's request for page data, and the page-data answer. */
export const PAGES_HEADER = 'X-Void-Pages';

/** The Pages wire version (`PAGES_PROTOCOL_VERSION`) a client speaks. */
export const PAGES_VERSION_HEADER = 'X-Void-Pages-Version';

/**
 * The build a request or response belongs to. Unlike the protocol version it
 * changes with every deploy, so a tab that outlives a deployment can tell that
 * the chunks it still holds are gone.
 */
export const PAGES_BUILD_HEADER = 'X-Void-Pages-Build';

/** The Pages headers that platform code reads, under one generation's names. */
export type PagesHeaderNames = {
  readonly pages: string;
  readonly version: string;
  readonly build: string;
  readonly redirect: string;
};

export const PAGES_HEADER_NAMES: PagesHeaderNames = {
  pages: PAGES_HEADER,
  version: PAGES_VERSION_HEADER,
  build: PAGES_BUILD_HEADER,
  redirect: 'X-Void-Pages-Redirect',
};

/**
 * The names the Pages headers had before they joined the `x-void-*` family.
 * A tab opened before a deploy that crossed the rename still sends and reads
 * them, and platform dispatch also serves apps built with those releases.
 */
export const LEGACY_PAGES_HEADER_NAMES: PagesHeaderNames = {
  pages: 'X-VoidPages',
  version: 'X-VoidPages-Version',
  build: 'X-VoidPages-Build',
  redirect: 'X-VoidPages-Redirect',
};

/**
 * The names a Pages request was sent with, or `null` for a request that isn't
 * one. Its answer uses the same names.
 */
export function pagesHeaderNames(headers: Headers): PagesHeaderNames | null {
  if (headers.has(PAGES_HEADER)) {
    return PAGES_HEADER_NAMES;
  }
  return headers.has(LEGACY_PAGES_HEADER_NAMES.pages) ? LEGACY_PAGES_HEADER_NAMES : null;
}

/** Whether a header name, such as one listed in `Vary`, belongs to either generation. */
export function isPagesHeaderName(name: string, ...suffixes: Array<string>): boolean {
  const lower = name.trim().toLowerCase();
  return suffixes.some(
    (suffix) => lower === `x-void-pages${suffix}` || lower === `x-voidpages${suffix}`,
  );
}

/**
 * Copies `source` with every Pages header, and every Pages name that `Vary`
 * lists, under `names`' generation. Other headers, each Set-Cookie included,
 * are kept as they are.
 */
export function withPagesHeaderNames(source: Headers, names: PagesHeaderNames): Headers {
  const to = names.pages.toLowerCase();
  const from = to === 'x-void-pages' ? 'x-voidpages' : 'x-void-pages';
  const renamed = (name: string): string => {
    const lower = name.trim().toLowerCase();
    return lower.startsWith(from) ? to + lower.slice(from.length) : name;
  };
  const headers = new Headers(source);
  for (const name of [...source.keys()]) {
    if (renamed(name) !== name) {
      headers.delete(name);
      headers.set(renamed(name), source.get(name) ?? '');
    }
  }
  const vary = source.get('Vary');
  if (vary) {
    headers.set(
      'Vary',
      vary
        .split(',')
        .map((token) => renamed(token.trim()))
        .join(', '),
    );
  }
  return headers;
}

export const PAGE_ACTION_RESULT_HEADER = 'X-Void-Pages-Action-Result';
export const PAGE_ACTION_RESULT_TYPE = 'application/vnd.void.action-result+json';
export const PAGE_ACTION_VALIDATION_HEADER = 'X-Void-Pages-Action-Validation';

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
  const names = pagesHeaderNames(request.headers);
  if (!names) {
    return false;
  }
  const sent = request.headers.get(names.build);
  const answered = response.headers.get(names.build);
  const type = (response.headers.get('Content-Type') ?? '').split(';', 1)[0]?.trim();
  return (
    !response.headers.has(names.pages) &&
    type === 'text/plain' &&
    sent !== null &&
    answered !== null &&
    sent !== answered
  );
}

import { LEGACY_PAGES_HEADER_NAMES, PAGES_HEADER_NAMES, pagesHeaderNames } from '@void/edge';
import { parseUserAgent } from '@void/edge/visit-analytics';
import type { VisitDevice } from '@void/edge/visit-analytics';
import type { RoutingEntry } from '@voidcloud/api/routing-records';

export type PageViewKind = 'document' | 'nav';

/** The page-view fields of one `void_requests` row (blobs 7-15). */
export interface PageView {
  kind: PageViewKind;
  /** Path the visitor asked for, before any rewrite. No query string. */
  path: string;
  /** Request host, lowercase and without a port. */
  host: string;
  /** External referrer host without `www.`; `''` when direct or same host. */
  referrerHost: string;
  country: string;
  device: VisitDevice;
  browser: string;
  botLabel: string;
  botGroup: string;
}

const STATIC_PAGE_DATA_PREFIX = '/_void/pages';
const STATIC_PAGE_DATA_SUFFIX = '.json';
const REFERRER_PROTOCOLS = new Set(['http:', 'https:', 'android-app:']);

export function isHtmlResponse(response: Response): boolean {
  return (
    response.headers.get('content-type')?.toLowerCase().split(';', 1)[0]?.trim() === 'text/html'
  );
}

function headerIs(request: Request, name: string, value: string): boolean {
  return request.headers.get(name)?.trim().toLowerCase() === value;
}

/** Browser and proxy markers for a speculative fetch the visitor may never see. */
function isPrefetch(request: Request): boolean {
  return (
    headerIs(request, 'Purpose', 'prefetch') ||
    (request.headers.get('Sec-Purpose')?.trim().toLowerCase().startsWith('prefetch') ?? false) ||
    headerIs(request, 'X-Moz', 'prefetch') ||
    headerIs(request, 'X-Purpose', 'preview')
  );
}

/**
 * Void Pages client navigations ask for redirects as a 200 that carries this
 * header and a `Location`; the client then fetches the target, which is the
 * view. A browser load of the same URL gets a real 30x, which is not counted.
 */
/** Set by the Pages client on a page-data fetch that follows an HTML answer. */
// Apps built before the Pages headers joined the `x-void-*` family, and tabs
// opened before an app crossed the rename, use the old names.
const PAGE_DATA_FOLLOWUP_HEADERS = ['X-Void-Pages-Followup', 'X-VoidPages-Followup'];

function isCountedStatus(status: number): boolean {
  return status === 304 || (status >= 200 && status < 300 && status !== 204 && status !== 206);
}

/**
 * Page path for a static page-data file, or `null` when `pathname` is not one.
 * Reverses the SDK's file naming: `/index.json` is `/`, `/a/index.json` is
 * `/a/` and `/a.json` is `/a`.
 */
export function staticPageDataPath(pathname: string): string | null {
  if (
    !pathname.startsWith(STATIC_PAGE_DATA_PREFIX + '/') ||
    !pathname.endsWith(STATIC_PAGE_DATA_SUFFIX) ||
    pathname.length <= STATIC_PAGE_DATA_PREFIX.length + 1 + STATIC_PAGE_DATA_SUFFIX.length
  ) {
    return null;
  }
  const path = pathname.slice(
    STATIC_PAGE_DATA_PREFIX.length,
    pathname.length - STATIC_PAGE_DATA_SUFFIX.length,
  );
  if (path === '/index') {
    return '/';
  }
  return path.endsWith('/index') ? path.slice(0, -'index'.length) : path;
}

function withoutWww(host: string): string {
  return host.startsWith('www.') ? host.slice('www.'.length) : host;
}

/** External referrer host, `www.` removed; `''` for none, same host or another scheme. */
export function referrerHost(referrer: string | null, host: string): string {
  if (!referrer) {
    return '';
  }
  let parsed: URL;
  try {
    parsed = new URL(referrer);
  } catch {
    return '';
  }
  if (!REFERRER_PROTOCOLS.has(parsed.protocol)) {
    return '';
  }
  const referrerHostname = withoutWww(parsed.hostname.toLowerCase());
  if (referrerHostname === '' || referrerHostname === withoutWww(host)) {
    return '';
  }
  return referrerHostname;
}

function isDocumentRequest(request: Request, response: Response): boolean {
  const dest = request.headers.get('Sec-Fetch-Dest');
  const mode = request.headers.get('Sec-Fetch-Mode');
  if ((dest !== null && dest !== 'document') || (mode !== null && mode !== 'navigate')) {
    return false;
  }
  if (isHtmlResponse(response)) {
    return true;
  }
  // A 304 usually carries no Content-Type; trust what the browser asked for.
  return (
    response.status === 304 &&
    (request.headers.get('Accept')?.toLowerCase().includes('text/html') ?? false)
  );
}

/**
 * Decide whether one request is a page view, and collect its fields.
 *
 * `request` and `pathname` are the visitor's request before any dispatch
 * rewrite, so a rewritten or SPA-fallback page is counted under the URL the
 * visitor opened. `null` means "not a view": the usage row is written without
 * page-view fields.
 */
export function classifyPageView(
  request: Request,
  response: Response,
  pathname: string,
  routing: Pick<RoutingEntry, 'type' | 'privatePreview'>,
  opts: { previewRoute: boolean; host: string },
): PageView | null {
  if (request.method !== 'GET') {
    return null;
  }
  if (routing.privatePreview || opts.previewRoute) {
    return null;
  }
  if (isPrefetch(request)) {
    return null;
  }
  const pages = pagesHeaderNames(request.headers);
  if (
    !isCountedStatus(response.status) ||
    response.headers.has(PAGES_HEADER_NAMES.redirect) ||
    response.headers.has(LEGACY_PAGES_HEADER_NAMES.redirect)
  ) {
    return null;
  }

  let kind: PageViewKind;
  let path = pathname;
  // Static page data comes from `output: "static"` apps, which deploy as
  // `static` when nothing needs a Worker, or inside a `void` app.
  const pagesApp = routing.type === 'void' || routing.type === 'static';
  const pageDataPath = pagesApp ? staticPageDataPath(pathname) : null;
  if (pageDataPath !== null) {
    // A page-data file fetched after an HTML answer belongs to a navigation
    // that was already counted on that answer. An HTML answer to the file
    // itself (an SPA or catch-all fallback for a missing file) is not page
    // data: the client rejects it and requests the page, which is the view.
    if (
      PAGE_DATA_FOLLOWUP_HEADERS.some((name) => headerIs(request, name, 'true')) ||
      isHtmlResponse(response)
    ) {
      return null;
    }
    kind = 'nav';
    path = pageDataPath;
  } else if (
    pagesApp &&
    pages &&
    headerIs(request, pages.pages, 'true') &&
    (response.headers.has(pages.pages) || isHtmlResponse(response))
  ) {
    // The client uses either answer: page data (marked `X-Void-Pages`), or a
    // static page whose HTML carries the page data. The stale-build reload
    // answer is neither; the full page load after it is the counted view.
    kind = 'nav';
  } else if (!pages && isDocumentRequest(request, response)) {
    kind = 'document';
  } else {
    return null;
  }

  const ua = parseUserAgent(
    request.headers.get('User-Agent'),
    request.headers.get('Sec-CH-UA-Mobile'),
    request.headers.get('Sec-CH-UA'),
  );
  if (ua.group === 'monitor') {
    return null;
  }

  const country = request.cf?.country;
  return {
    kind,
    path,
    host: opts.host,
    referrerHost: referrerHost(request.headers.get('Referer'), opts.host),
    country: typeof country === 'string' ? country : '',
    device: ua.device,
    browser: ua.browser,
    botLabel: ua.botLabel,
    botGroup: ua.group,
  };
}

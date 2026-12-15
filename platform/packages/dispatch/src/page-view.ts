import { parseUserAgent } from '@void/edge/visit-analytics';
import type { ParsedUserAgent, VisitDevice } from '@void/edge/visit-analytics';
import type { RoutingEntry } from '@voidcloud/api/routing-records';

type PageViewKind = 'document' | 'nav';

/** The page-view fields of one `void_requests` row (blobs 7-10 and double9). */
export interface PageView {
  kind: PageViewKind;
  /** Path the visitor asked for, before any rewrite. No query string. */
  path: string;
  /** Request host, lowercase and without a port. */
  host: string;
  /** External referrer host without `www.`; `''` when direct or same host. */
  referrerHost: string;
  /**
   * The view starts a visit: its `Referer` is missing or names another host.
   * The routing entry carries no list of the project's hosts, so a move
   * between two of them also starts a visit.
   */
  visit: boolean;
}

/** The labels on every `void_requests` row (blobs 11-15). */
export interface RequestLabels {
  country: string;
  device: VisitDevice;
  browser: string;
  botLabel: string;
  botGroup: string;
}

/** Parse the visitor's user agent once per request. */
export function parseRequestUserAgent(request: Request): ParsedUserAgent {
  return parseUserAgent(
    request.headers.get('User-Agent'),
    request.headers.get('Sec-CH-UA-Mobile'),
    request.headers.get('Sec-CH-UA'),
  );
}

export function requestLabels(request: Request, ua: ParsedUserAgent): RequestLabels {
  const country = request.cf?.country;
  return {
    country: typeof country === 'string' ? country : '',
    device: ua.device,
    browser: ua.browser,
    botLabel: ua.botLabel,
    botGroup: ua.group,
  };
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
const PAGE_DATA_FOLLOWUP_HEADER = 'X-VoidPages-Followup';
const PAGES_REDIRECT_HEADER = 'X-VoidPages-Redirect';

/** The statuses a page view can have: 2xx except 204 and 206, and 304. People areas use it too. */
export function isCountedStatus(status: number): boolean {
  return status === 304 || (status >= 200 && status < 300 && status !== 204 && status !== 206);
}

/** A Void Pages client navigation answered with page data instead of HTML. */
export function isPageDataAnswer(request: Request, response: Response): boolean {
  return headerIs(request, 'X-VoidPages', 'true') && response.headers.has('X-VoidPages');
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

/** True when `referrer` is an http(s) URL on `host`, `www.` ignored. */
function isSameHostReferrer(referrer: string | null, host: string): boolean {
  try {
    // A missing Referer throws here too.
    const parsed = new URL(referrer ?? '');
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      withoutWww(parsed.hostname.toLowerCase()) === withoutWww(host)
    );
  } catch {
    return false;
  }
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
  opts: { previewRoute: boolean; host: string; ua: ParsedUserAgent },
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
  if (!isCountedStatus(response.status) || response.headers.has(PAGES_REDIRECT_HEADER)) {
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
    if (headerIs(request, PAGE_DATA_FOLLOWUP_HEADER, 'true') || isHtmlResponse(response)) {
      return null;
    }
    kind = 'nav';
    path = pageDataPath;
  } else if (
    pagesApp &&
    headerIs(request, 'X-VoidPages', 'true') &&
    (response.headers.has('X-VoidPages') || isHtmlResponse(response))
  ) {
    // The client uses either answer: page data (marked `X-VoidPages`), or a
    // static page whose HTML carries the page data. The stale-build reload
    // answer is neither; the full page load after it is the counted view.
    kind = 'nav';
  } else if (!request.headers.has('X-VoidPages') && isDocumentRequest(request, response)) {
    kind = 'document';
  } else {
    return null;
  }

  if (opts.ua.group === 'monitor') {
    return null;
  }

  const referrer = request.headers.get('Referer');
  return {
    kind,
    path,
    host: opts.host,
    referrerHost: referrerHost(referrer, opts.host),
    visit: !isSameHostReferrer(referrer, opts.host),
  };
}

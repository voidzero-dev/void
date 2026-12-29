import type { VoidRouter } from './client.ts';

export function pageRequestUrl(url: string): string {
  return url.startsWith('//') ? window.location.origin + url : url;
}

/** An internal path beginning with two slashes still belongs to the rendered page's origin. */
export function resolveRenderedPageUrl(path: string, base: string | URL): URL {
  return new URL(path.startsWith('//') ? '/.' + path : path, base);
}

export function isSameOrigin(url: URL, origin: string): boolean {
  // Custom schemes have an opaque URL.origin, even for different hosts.
  if (url.protocol === 'capacitor:') {
    const current = new URL(origin);
    return current.protocol === 'capacitor:' && url.host !== '' && url.host === current.host;
  }
  return url.origin === origin;
}

/** Query values as a URL carries them, repeated keys as arrays. */
export type QueryValues = Record<string, string | Array<string>>;

/**
 * A query string's values by key, repeated keys as arrays. Keys are collected in
 * a Map, so `?toString=x` cannot read Object.prototype.
 */
function groupQueryValues(params: URLSearchParams): QueryValues {
  const values = new Map<string, string | Array<string>>();
  for (const [key, value] of params) {
    const existing = values.get(key);
    if (existing === undefined) {
      values.set(key, value);
    } else if (Array.isArray(existing)) {
      existing.push(value);
    } else {
      values.set(key, [existing, value]);
    }
  }
  return Object.fromEntries(values);
}

/** Query data associated with a page's public URL. */
export function pageUrlQuery(url: string): QueryValues {
  const search = url.split('#', 1)[0];
  const index = search.indexOf('?');
  const query = index === -1 ? {} : groupQueryValues(new URLSearchParams(search.slice(index)));
  // Page data cannot serialize this key. It remains available in the URL.
  delete query['__proto__'];
  return query;
}

function isHexDigit(char: string | undefined): boolean {
  return (
    char !== undefined &&
    ((char >= '0' && char <= '9') || (char >= 'a' && char <= 'f') || (char >= 'A' && char <= 'F'))
  );
}

function tryDecodeURI(text: string): string {
  try {
    return decodeURI(text);
  } catch {
    return text;
  }
}

/**
 * The path a page is matched on, decoded the way the server (Hono's getPath)
 * decodes it: `/caf%C3%A9` becomes `/café`, while `%25`, reserved escapes such
 * as `%2F` and malformed escapes stay encoded.
 */
export function decodePagePath(path: string): string {
  if (!path.includes('%')) {
    return path;
  }
  const escaped = path.split('%25').join('%2525');
  try {
    return decodeURI(escaped);
  } catch {
    // Decode each run of escapes on its own, keeping the runs that fail.
  }
  let decoded = '';
  let index = 0;
  while (index < escaped.length) {
    let end = index;
    while (escaped[end] === '%' && isHexDigit(escaped[end + 1]) && isHexDigit(escaped[end + 2])) {
      end += 3;
    }
    if (end === index) {
      decoded += escaped[index++];
    } else {
      decoded += tryDecodeURI(escaped.slice(index, end));
      index = end;
    }
  }
  return decoded;
}

/** Every Link reads the router's current href, which changes only on navigation. */
export function createHrefCache(): (href: string, base: string) => string {
  let lastHref: string | undefined;
  let lastBase: string | undefined;
  let lastResolved = '';
  return (href, base) => {
    if (href !== lastHref || base !== lastBase) {
      lastResolved = resolveRenderedPageUrl(href, base).href;
      lastHref = href;
      lastBase = base;
    }
    return lastResolved;
  };
}

export function currentRouterHref(router: VoidRouter): string {
  return router._currentHref ? router._currentHref() : router.url.href;
}

const currentUrls = new WeakMap<VoidRouter, URL>();

/** Shared between Links, so adapters must not modify it. */
export function currentRouterUrl(router: VoidRouter): URL {
  if (!router._currentHref) {
    return router.url;
  }
  const href = router._currentHref();
  let url = currentUrls.get(router);
  if (url?.href !== href) {
    url = new URL(href);
    currentUrls.set(router, url);
  }
  return url;
}

/** Page data holds a decoded path. Compare it with browser URLs in their encoded form. */
function encodedPageUrl(url: string): string {
  const parsed = resolveRenderedPageUrl(url, 'http://localhost');
  return parsed.pathname + parsed.search;
}

/** Static hosts serve one page at `/a`, `/a/`, `/a.html` and `/a/index.html`. */
function staticPagePath(pathname: string): string {
  let path = pathname;
  if (path.endsWith('/index.html')) {
    path = path.slice(0, -'index.html'.length);
  } else if (path.endsWith('.html')) {
    path = path.slice(0, -'.html'.length);
  }
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
}

function splitQuery(url: string): [path: string, query: string] {
  const queryStart = url.indexOf('?');
  return queryStart === -1 ? [url, ''] : [url.slice(0, queryStart), url.slice(queryStart)];
}

/**
 * Static page data serves every query of a path, so its url has no query. Returns the query of
 * `fetchUrl` when the page data is such data for its path, or null.
 */
function staticVisitQuery(pageUrl: string, fetchUrl: string): string | null {
  if (!pageUrl || pageUrl.includes('?')) {
    return null;
  }
  const [fetchPath, query] = splitQuery(fetchUrl);
  return staticPagePath(fetchPath) === staticPagePath(pageUrl) ? query : null;
}

/** Where a visit lands after redirects: its path and query, and its hash. */
export type VisitDestination = { readonly fetchUrl: string; readonly hash: string };

/**
 * The URL a page renders at before its visit commits: its page data URL, with the visitor's
 * query when static page data left it out, and the visit's hash.
 */
export function pageRouteUrl(pageDataUrl: string, { fetchUrl, hash }: VisitDestination): string {
  if (!pageDataUrl) {
    return fetchUrl + hash;
  }
  const pageUrl = encodedPageUrl(pageDataUrl);
  return pageUrl + (staticVisitQuery(pageUrl, fetchUrl) ?? '') + hash;
}

/**
 * The URL a page renders at once its visit has written `browserUrl` (path, query and hash).
 * Static hosts may spell the page's path with `.html` or a trailing slash; the page keeps its
 * own spelling, with the browser's query and hash.
 */
export function committedRouteUrl(pageDataUrl: string, browserUrl: string): string {
  if (!pageDataUrl) {
    return browserUrl;
  }
  const hashStart = browserUrl.indexOf('#');
  const [browserPath, query] = splitQuery(
    hashStart === -1 ? browserUrl : browserUrl.slice(0, hashStart),
  );
  const [pagePath] = splitQuery(encodedPageUrl(pageDataUrl));
  if (staticPagePath(browserPath) !== staticPagePath(pagePath)) {
    return browserUrl;
  }
  return pagePath + query + (hashStart === -1 ? '' : browserUrl.slice(hashStart));
}

/**
 * The URL prerendered HTML was rendered at, when its page data lacks the visitor's query, or
 * null. Hydration renders with this URL, so the markup matches, and then moves to the browser's.
 */
export function prerenderedRouteUrl(pageDataUrl: string, browserUrl: string): string | null {
  if (!pageDataUrl) {
    return null;
  }
  const hashStart = browserUrl.indexOf('#');
  const pageUrl = encodedPageUrl(pageDataUrl);
  const query = staticVisitQuery(
    pageUrl,
    hashStart === -1 ? browserUrl : browserUrl.slice(0, hashStart),
  );
  return query ? pageUrl + (hashStart === -1 ? '' : browserUrl.slice(hashStart)) : null;
}

import type { VoidRouter } from './client.ts';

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

/** Resolves an href once for each href and base, so a router can share it between Links. */
export function createHrefCache(): (href: string, base: string) => string {
  let lastHref: string | undefined;
  let lastBase: string | undefined;
  let lastResolved = '';
  return (href, base) => {
    if (href !== lastHref || base !== lastBase) {
      lastResolved = new URL(href, base).href;
      lastHref = href;
      lastBase = base;
    }
    return lastResolved;
  };
}

/** The router's current href, without copying its URL when the router caches it. */
export function currentRouterHref(router: VoidRouter): string {
  return router._currentHref ? router._currentHref() : router.url.href;
}

const currentUrls = new WeakMap<VoidRouter, URL>();

/**
 * The router's current URL, parsed once for each href and shared between Links.
 * Only adapters receive it, and they must not modify it.
 */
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

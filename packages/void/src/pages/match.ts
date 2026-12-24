import type { PageParams, PagePath } from 'void/routes';
import { parseRouteSegment } from '../shared/route-segment.ts';
import { resolveRoutingRules } from './routing-rules.ts';
import type { ClientRoutingRule } from './routing-rules.ts';
import { decodePagePath, isSameOrigin } from './url.ts';

/**
 * What the generated manifest's `__voidMatchRoute` returns for a decoded pathname:
 * the page id, its public pattern (`/people/[username]`), and one capture per
 * parameter segment in pattern order, still percent-encoded.
 */
type RouteMatch = Readonly<{
  id: string;
  pattern: string;
  captures: ReadonlyArray<string | undefined>;
}>;

/** The generated manifest's matcher. Takes a pathname decoded by `decodePagePath`. */
export type RouteMatcher = (path: string) => RouteMatch | null;

/**
 * A page `matchPage()` resolved: its route pattern after rewrites, like
 * `/people/[username]`, and the decoded params from the URL. Generated route
 * types narrow `params` by `pattern`.
 */
export type PageMatch = [PublicPagePath] extends [never]
  ? { pattern: string; params: Record<string, string> }
  : { [P in PublicPagePath]: { pattern: P; params: PageParams<P> } }[PublicPagePath];

/**
 * Page patterns in the bracket syntax a match returns. Generated route types also
 * list deprecated `:name` and `*` spellings of each pattern, which never match.
 */
type PublicPagePath = Exclude<
  PagePath,
  `${string}/:${string}` | `${string}/*` | `${string}/*/${string}`
>;

export type MatchPageOptions = {
  /**
   * Origins that serve this app, such as `['https://example.com']`. An absolute
   * URL on one of them matches like a path. Other absolute URLs return null,
   * except the current page's origin in the browser.
   */
  origins?: ReadonlyArray<string> | undefined;
};

type PageMatcherRegistration = {
  match: RouteMatcher;
  rules: ReadonlyArray<ClientRoutingRule>;
};

// Shared through globalThis, so a second copy of this module, such as one
// pre-bundled by the dev optimizer, reads the matcher the app registered.
const REGISTRATION = Symbol.for('void.pages.matcher');

type RegistrationHolder = { [REGISTRATION]?: PageMatcherRegistration };

/**
 * @internal Called by the generated pages client entry and renderer with the
 * manifest's matcher and the `routing` rules the router applies before it.
 */
export function registerPageMatcher(
  match: RouteMatcher,
  rules: ReadonlyArray<ClientRoutingRule>,
): void {
  (globalThis as RegistrationHolder)[REGISTRATION] = { match, rules };
}

/**
 * Decodes a param the way Hono decodes a loader's params: the whole value when it
 * can, otherwise each run of escapes on its own, keeping the runs that fail.
 */
function decodeParam(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text.replaceAll(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run;
      }
    });
  }
}

/** Whether two paths differ only in escapes: `/@alice` is `/%40alice`, `/a/b` is not `/a%2Fb`. */
export function isSamePagePath(first: string, second: string): boolean {
  const segments = first.split('/');
  const others = second.split('/');
  return (
    segments.length === others.length &&
    segments.every((segment, index) => decodeParam(segment) === decodeParam(others[index]))
  );
}

const paramNamesByPattern = new Map<string, ReadonlyArray<string | undefined>>();

/** One entry per capture group of the pattern's RegExp; unnamed `[...]` is undefined. */
function paramNames(pattern: string): ReadonlyArray<string | undefined> {
  let names = paramNamesByPattern.get(pattern);
  if (!names) {
    const found: Array<string | undefined> = [];
    for (const segment of pattern.split('/')) {
      const parsed = parseRouteSegment(segment);
      if (parsed.kind !== 'static') {
        found.push(parsed.name);
      }
    }
    names = found;
    paramNamesByPattern.set(pattern, names);
  }
  return names;
}

/**
 * The pattern and decoded params of a manifest match. Params are decoded the way
 * the server decodes them for a loader: `%2F` in a segment becomes `/`.
 */
function toPageMatch(match: RouteMatch): PageMatch {
  const params: Record<string, string> = {};
  const names = paramNames(match.pattern);
  for (let index = 0; index < names.length; index++) {
    const name = names[index];
    const value = match.captures[index];
    if (name !== undefined && value !== undefined) {
      params[name] = value.includes('%') ? decodeParam(value) : value;
    }
  }
  return { pattern: match.pattern, params } as PageMatch;
}

/**
 * The page `routing` rules and the page matcher pick for a URL, or null for a
 * redirect or a path no page serves.
 */
function matchPageUrl(
  url: URL,
  match: RouteMatcher,
  rules: ReadonlyArray<ClientRoutingRule>,
): RouteMatch | null {
  const pathname = resolveRoutingRules(url, rules);
  return pathname === null ? null : match(decodePagePath(pathname));
}

const SERVER_BASE = 'http://localhost/';

/**
 * Whether an href is a path that can't name a host. Protocol-relative and
 * backslash spellings such as `//host/x` or `\\host\x` take their host from the
 * href, so they resolve to a different host for each base. The bases differ in
 * scheme too, since a same-scheme href such as `http:/x` is relative to its base.
 */
function isPathOnly(href: string | URL): boolean {
  return ['http://a.invalid/', 'https://b.invalid/'].every((base) => {
    try {
      return new URL(href, base).host === new URL(base).host;
    } catch {
      return false;
    }
  });
}

function currentLocation(): URL | null {
  const href = (globalThis as { location?: { href?: unknown } }).location?.href;
  return typeof href === 'string' ? new URL(href) : null;
}

function isAppOrigin(url: URL, base: URL): boolean {
  if (base.origin === 'null') {
    return base.protocol === 'capacitor:' && isSameOrigin(url, base.href);
  }
  return isSameOrigin(url, base.origin);
}

function isListedOrigin(url: URL, origin: string): boolean {
  try {
    return isAppOrigin(url, new URL(origin));
  } catch {
    return false;
  }
}

/**
 * The page an href would render, with the same rules the router uses: static
 * `routing` rewrites first, then page routes in precedence order. Returns null
 * for redirects, paths no page serves (such as API routes), and absolute URLs on
 * other origins.
 *
 * Accepts an absolute URL, a path with a query and hash, or a bare pathname.
 * Middleware rewrites and fallbacks depend on the request, so they don't apply.
 */
export function matchPage(href: string | URL, options?: MatchPageOptions): PageMatch | null {
  const registration = (globalThis as RegistrationHolder)[REGISTRATION];
  const location = currentLocation();
  if (!registration) {
    throw new Error(
      location
        ? "matchPage() needs the Pages client router, which isn't loaded here. Island pages and apps without pages/ don't load it, and it registers after modules evaluate. Call it on the server or during render."
        : 'matchPage() needs Pages Routing. Call it while the app runs, not while its modules load.',
    );
  }
  let url: URL;
  try {
    // The server has no current page, so a path resolves against a placeholder origin.
    url = new URL(href, location ?? SERVER_BASE);
  } catch {
    return null;
  }
  // In the browser, the current origin is the app's. The server doesn't know its
  // own origin, so only a path or a listed origin matches there.
  const ownOrigin = location ? isAppOrigin(url, location) : isPathOnly(href);
  const listedOrigin = (options?.origins ?? []).some((origin) => isListedOrigin(url, origin));
  if (!ownOrigin && !listedOrigin) {
    return null;
  }
  const match = matchPageUrl(url, registration.match, registration.rules);
  return match && toPageMatch(match);
}

/**
 * The page the router matched for one of its URLs: the `matchPage()` result
 * plus the page's id, its file path under `pages/` without the extension.
 */
export type RouterPage = PageMatch & { id: string };

/**
 * The page the router matches for `url`, or null before registration. Pass the
 * app origin for pending visits, which can point outside the app.
 */
export function matchRouterPage(url: URL, origin?: string): RouterPage | null {
  if (origin !== undefined && !isSameOrigin(url, origin)) {
    return null;
  }
  const registration = (globalThis as RegistrationHolder)[REGISTRATION];
  const match = registration && matchPageUrl(url, registration.match, registration.rules);
  return match ? { ...toPageMatch(match), id: match.id } : null;
}

/**
 * A `matchRouterPage` that returns the same object while the host and pathname
 * stay the same, so a framework sees an unchanged page as unchanged.
 */
export function createRouterPageReader(): (url: URL) => RouterPage | null {
  let key: string | undefined;
  let page: RouterPage | null = null;
  return (url) => {
    const next = url.host + url.pathname;
    if (next !== key) {
      key = next;
      page = matchRouterPage(url);
    }
    return page;
  };
}

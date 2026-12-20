import type {
  EncodedRoutePathMap,
  PageQueryInput,
  PageQueryMap,
  RewriteSourceUrlMap,
  RoutePathMap,
  RouteTypesConfig,
} from 'void/routes';
import { parseRouteSegment } from '../../shared/route-segment.ts';

/**
 * Encode one path segment of a route param. `encodeURIComponent` keeps dots, and
 * URL parsing resolves `.`/`..` (even as `%2e`), so such a segment would move the
 * request to another path instead of reaching this route.
 */
function encodeSegment(name: string, segment: string, prefix = '', suffix = ''): string {
  const encoded = prefix + encodeURIComponent(segment) + suffix;
  if (encoded === '.' || encoded === '..') {
    throw new TypeError(
      `Route param "${name}" cannot be "${segment}"; it would change the request path.`,
    );
  }
  return encoded;
}

/** Expand route param segments without changing query strings or fragments. */
export function interpolateRouteParams(
  path: string,
  params?: Record<string, string>,
  requireParams = false,
): string {
  if (!params && !requireParams) {
    return path;
  }
  const suffixIndex = path.search(/[?#]/);
  const pathname = suffixIndex === -1 ? path : path.slice(0, suffixIndex);
  const suffix = suffixIndex === -1 ? '' : path.slice(suffixIndex);
  const segments = pathname.split('/');
  const leadingIndex = segments[0] === '' ? 1 : 0;
  let leadingName: string | undefined;
  const replaced: Array<string> = [];
  for (const [index, segment] of segments.entries()) {
    const parsed = parseRouteSegment(segment);
    // `:name{regex}` constraints are not route params here.
    if (parsed.kind === 'static' || (parsed.kind === 'param' && segment.includes('{'))) {
      replaced.push(segment);
      continue;
    }
    const anonymous = parsed.name === undefined;
    const name = parsed.name ?? '*';
    if (!params || !Object.hasOwn(params, name)) {
      if (requireParams) {
        throw new TypeError(`Missing route param "${name}".`);
      }
      replaced.push(segment);
      continue;
    }
    if (index === leadingIndex) {
      leadingName = name;
    }
    const value = params[name];
    // An empty anonymous catch-all before a trailing slash leaves only that slash.
    if (anonymous && value === '' && index === segments.length - 2 && segments.at(-1) === '') {
      continue;
    }
    if (requireParams && !anonymous && value === '') {
      throw new TypeError(`Route param "${name}" must not be empty.`);
    }
    replaced.push(
      parsed.kind === 'rest'
        ? value
            .split('/')
            .map((part) => encodeSegment(name, part))
            .join('/')
        : parsed.kind === 'mixed'
          ? encodeSegment(name, value, parsed.prefix, parsed.suffix)
          : encodeSegment(name, value),
    );
  }
  const result = replaced.join('/');
  // A path that starts with `//` is read as another host by fetch() and URL parsing.
  if (result.startsWith('//') && !pathname.startsWith('//')) {
    throw new TypeError(
      `Route param "${leadingName ?? ''}" would make the request path start with "//", which changes the request host.`,
    );
  }
  return result + suffix;
}

/** Known page, HTTP and WebSocket route patterns. */
export type RoutePath = keyof RoutePathMap & string;

// Dynamic segments in either public or legacy patterns match any text,
// so `/users/[id]` accepts `/users/${string}` and `/~[username]` accepts `/~${string}`.
// Template literal types cannot exclude empty or `/`-leading text without per-character unions.
type RouteUrlSegment<S extends string> = S extends `:${string}` | '*'
  ? string
  : S extends `${infer Prefix}[${string}]${infer Suffix}`
    ? `${Prefix}${string}${Suffix}`
    : S;
// Root params and catch-alls would accept every absolute path. Keep those
// patterns available to routeUrl(), but require explicit construction for them.
type CheckedRoutePath<P extends string> = P extends `/${infer Segment}/${infer Rest}`
  ? Rest extends ''
    ? string extends RouteUrlSegment<Segment>
      ? never
      : P
    : P
  : P extends `/${infer Segment}`
    ? string extends RouteUrlSegment<Segment>
      ? never
      : P
    : P;
type RouteSegmentsUrl<P extends string> = P extends `${infer Segment}/${infer Rest}`
  ? `${RouteUrlSegment<Segment>}/${RouteSegmentsUrl<Rest>}`
  : RouteUrlSegment<P>;
// A trailing `/*` also matches the bare prefix, as in Hono: `/docs/*` matches `/docs`.
type RoutePatternUrl<P extends string> = P extends `${infer Prefix}/${'*' | '[...]'}/`
  ? `${RouteSegmentsUrl<Prefix>}/` | `${RouteSegmentsUrl<Prefix>}/${string}/`
  : P extends `${infer Prefix}/${'*' | '[...]'}`
    ? (Prefix extends '' ? '/' : RouteSegmentsUrl<Prefix>) | `${RouteSegmentsUrl<Prefix>}/${string}`
    : RouteSegmentsUrl<P>;
// Fixed segments are also accepted percent-encoded, as `routeUrl()` returns them.
type EncodedRoutePath = EncodedRoutePathMap[keyof EncodedRoutePathMap] & string;
type RoutePathUrl = RoutePatternUrl<CheckedRoutePath<RoutePath | EncodedRoutePath>>;
// Use a structural marker so package and generated declarations agree when a
// helper-built URL crosses into a navigation, form, or stream client.
type BuiltRouteUrl = string & { readonly __voidRouteUrl: true };
// Suffix a shared base so a helper-built URL keeps the same query and hash forms
// as a route path, including when it is typed as `RouteUrl`.
// URLs `routing.rewrites` sources serve. They are URLs, not routes, so routeUrl() doesn't take them.
type RewriteSourceUrl = RewriteSourceUrlMap[keyof RewriteSourceUrlMap] & string;
type RouteUrlBase = BuiltRouteUrl | RoutePathUrl | RewriteSourceUrl;

/** Whether `routing.typedRoutes` is on in the generated route types. */
export type TypedRoutes = RouteTypesConfig extends { typedRoutes: true } ? true : false;

/** The URL of one of the app's routes. A plain string unless `routing.typedRoutes` is on. */
export type RouteUrl = TypedRoutes extends true
  ? RouteUrlBase | `${RouteUrlBase}${'?' | '#'}${string}`
  : string;

/** Anything a link can point to: a route URL, a same-page query or hash, or an external URL. */
export type Href = TypedRoutes extends true
  ? RouteUrl | `${'?' | '#'}${string}` | `${'http://' | 'https://' | 'mailto:' | 'tel:'}${string}`
  : string;

/**
 * A URL an HTTP request can target: one of the app's routes or an absolute
 * `http://`/`https://` URL. A plain string unless `routing.typedRoutes` is on.
 */
// Not re-exported from `void/routes`: apps cast runtime strings with `as RouteUrl`.
export type RequestUrl = TypedRoutes extends true
  ? RouteUrl | `${'http://' | 'https://'}${string}`
  : string;

export type RouteQueryValue = string | number | boolean | null | undefined;
export type RouteQuery = Record<string, RouteQueryValue | ReadonlyArray<RouteQueryValue>>;

/**
 * The page's own query, read from the schema its server file exports. A page
 * without one keeps accepting any `RouteQuery`.
 */
type RouteQueryOptionsForPath<P> = P extends keyof PageQueryMap
  ? Record<never, never> extends PageQueryMap[P]['input']
    ? { query?: PageQueryMap[P]['input'] | undefined }
    : { query: PageQueryMap[P]['input'] }
  : { query?: RouteQuery | undefined };

// Compare each query branch with its required shape and keys. Assignability
// alone can overlook optional fields and infer index signatures.
type QueryShape<Q> = Q extends object ? [Q, Required<Q>, keyof Q] : Q;
type QueryContract<Options> = Options extends { query?: infer Q }
  ? [Options, QueryShape<Q>]
  : never;
type DifferentQueryPaths<P, Contracts> = P extends RoutePath
  ? [Contracts] extends [QueryContract<RouteQueryOptionsForPath<P>>]
    ? never
    : P
  : never;
type RouteQueryOptions<P, Options = RouteQueryOptionsForPath<P>> = [
  DifferentQueryPaths<P, QueryContract<Options>>,
] extends [never]
  ? Options
  : [Extract<Options, { query: unknown }>] extends [never]
    ? { query?: undefined }
    : { query: never };

type RequiredQueryKeys<T> = {
  [K in keyof T]-?: Record<never, never> extends Pick<T, K> ? never : K;
}[keyof T];
// Keep required keys as never so a variable or spread cannot supply them as defaults.
type OptionalQueryKeys<T> = Exclude<keyof T, RequiredQueryKeys<T>>;
type QueryDefaultsOf<T> = [OptionalQueryKeys<T>] extends [never]
  ? undefined
  : { [K in keyof T]?: Record<never, never> extends Pick<T, K> ? T[K] : never };

export type RouteOptions<P extends RoutePath> = {
  hash?: string | undefined;
  query?: RouteQueryOptionsForPath<P>['query'] | undefined;
  /** Keys the schema lets you omit, whose value equals the given default and stays out of the URL. */
  queryDefaults?: QueryDefaultsOf<PageQueryInput<P>> | undefined;
} & RouteQueryOptions<P> &
  ([RoutePathMap[P]] extends [never]
    ? { params?: undefined }
    : { params: { [K in RoutePathMap[P] & string]: string | number } });

/**
 * The options `routeUrl()` requires for `P`. Required as soon as a route param
 * or the page's query schema has a required key.
 */
export type RouteUrlArgs<P extends RoutePath> =
  Record<never, never> extends RouteOptions<P>
    ? [options?: RouteOptions<P>]
    : [options: RouteOptions<P>];

export type RouteDestination<P extends RoutePath = RoutePath> = P extends RoutePath
  ? { pathname: P } & RouteOptions<P>
  : never;

export type RouteUrlInput = Href | URL | RouteDestination;

type UrlOptions = {
  params?: Record<string, string | number>;
  query?: RouteQuery;
  queryDefaults?: RouteQuery;
  hash?: string;
};

/** Build a relative URL from a known route pattern. */
export function routeUrl<P extends RoutePath>(path: P, ...args: RouteUrlArgs<P>): RouteUrl;
export function routeUrl(path: string, options?: UrlOptions): RouteUrl {
  return buildRouteUrl(path, options);
}

/** @internal Convert navigation inputs to URL strings without requiring an origin. */
export function toUrlString(value: RouteUrlInput): string;
// With an empty route map, RouteDestination is never. Keep the implementation's
// object input available for serialization while callers use the typed signature above.
export function toUrlString(value: string | URL | ({ pathname: string } & UrlOptions)): string {
  if (typeof value === 'string') {
    return value;
  }
  if ('href' in value && typeof value.href === 'string') {
    return value.href;
  }
  return buildRouteUrl(value.pathname, value);
}

function serializedQueryValues(value: RouteQueryValue | ReadonlyArray<RouteQueryValue>) {
  const values = Array.isArray(value) ? value : [value];
  const serialized: Array<string> = [];
  for (const item of values) {
    if (item !== null && item !== undefined) {
      serialized.push(String(item));
    }
  }
  return serialized;
}

function matchesQueryDefault(
  value: RouteQueryValue | ReadonlyArray<RouteQueryValue>,
  defaultValue: RouteQueryValue | ReadonlyArray<RouteQueryValue>,
): boolean {
  const values = serializedQueryValues(value);
  const defaults = serializedQueryValues(defaultValue);
  return (
    values.length === defaults.length && values.every((item, index) => item === defaults[index])
  );
}

function buildRouteUrl(path: string, options?: UrlOptions): BuiltRouteUrl {
  const params = Object.fromEntries(
    Object.entries(options?.params ?? {}).map(([name, value]) => {
      if (typeof value !== 'string' && typeof value !== 'number') {
        throw new TypeError(`Route param "${name}" must be a string or number.`);
      }
      return [name, String(value)];
    }),
  );
  // The base is a fixed literal, so this cannot throw. Only its pathname and
  // query are read back below.
  // pi-lens-ignore: unchecked-throwing-call
  const url = new URL('https://void.invalid');
  url.pathname = interpolateRouteParams(path, params, true);

  const query = options?.query as unknown;
  if (typeof query === 'function') {
    throw new TypeError(
      'Query updater functions are only supported by router.visit() destinations.',
    );
  }
  for (const [key, value] of Object.entries((query ?? {}) as RouteQuery)) {
    if (
      options?.queryDefaults &&
      Object.hasOwn(options.queryDefaults, key) &&
      matchesQueryDefault(value, options.queryDefaults[key])
    ) {
      continue;
    }
    for (const item of serializedQueryValues(value)) {
      url.searchParams.append(key, item);
    }
  }
  if (options?.hash) {
    url.hash = options.hash;
  }
  return (url.pathname + url.search + url.hash) as BuiltRouteUrl;
}

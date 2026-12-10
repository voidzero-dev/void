import type {
  EncodedRoutePathMap,
  PageQueryMap,
  RoutePathMap,
  RouteTypesConfig,
} from 'void/routes';
import type { UrlErrorToken } from './url-diagnostics.ts';

/**
 * Encode one path segment of a route param. `encodeURIComponent` keeps dots, and
 * URL parsing resolves `.`/`..` (even as `%2e`), so such a segment would move the
 * request to another path instead of reaching this route.
 */
function encodeSegment(name: string, segment: string): string {
  if (segment === '.' || segment === '..') {
    throw new TypeError(
      `Route param "${name}" cannot be "${segment}"; it would change the request path.`,
    );
  }
  return encodeURIComponent(segment);
}

/** Expand complete route tokens without changing query strings or fragments. */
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
  let leadingName: string | undefined;
  const replaced = pathname.replaceAll(
    /(^|\/)(?::([^/{}]+)(\{\.\+\})?|\[(\.\.\.)?([^/[\]]*)\]|\*)(?=\/|$)/g,
    (
      token: string,
      prefix: string,
      name: string | undefined,
      catchAll: string | undefined,
      bracketCatchAll: string | undefined,
      bracketName: string | undefined,
      offset: number,
    ) => {
      name ??= bracketName || undefined;
      const anonymous = name === undefined;
      name ??= '*';
      if (!params || !Object.hasOwn(params, name)) {
        if (requireParams) {
          throw new TypeError(`Missing route param "${name}".`);
        }
        return token;
      }
      if (offset === 0) {
        leadingName = name;
      }
      const value = params[name];
      if (anonymous && value === '' && pathname.slice(offset + token.length) === '/') {
        return '';
      }
      if (requireParams && !anonymous && value === '') {
        throw new TypeError(`Route param "${name}" must not be empty.`);
      }
      return (
        prefix +
        (catchAll || bracketCatchAll || anonymous
          ? value
              .split('/')
              .map((segment) => encodeSegment(name, segment))
              .join('/')
          : encodeSegment(name, value))
      );
    },
  );
  // A path that starts with `//` is read as another host by fetch() and URL parsing.
  if (replaced.startsWith('//') && !pathname.startsWith('//')) {
    throw new TypeError(
      `Route param "${leadingName ?? ''}" would make the request path start with "//", which changes the request host.`,
    );
  }
  return replaced + suffix;
}

/** Known page, HTTP and WebSocket route patterns. */
export type RoutePath = keyof RoutePathMap & string;

// The helpers below are exported because generated route declarations re-export them:
// earlier generated files declared them, so apps can import them from `void/routes`.

// Dynamic segments in either public or legacy patterns match any text,
// so `/users/[id]` accepts `/users/${string}`. Template
// literal types cannot exclude empty or `/`-leading text without per-character unions.
export type RouteUrlSegment<S extends string> = S extends `:${string}` | `[${string}]` | '*'
  ? string
  : S;
// Root params and catch-alls would accept every absolute path. Keep those
// patterns available to routeUrl(), but require explicit construction for them.
export type CheckedRoutePath<P extends string> = P extends `/${infer Segment}/${infer Rest}`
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
export type RouteSegmentsUrl<P extends string> = P extends `${infer Segment}/${infer Rest}`
  ? `${RouteUrlSegment<Segment>}/${RouteSegmentsUrl<Rest>}`
  : RouteUrlSegment<P>;
// A trailing `/*` also matches the bare prefix, as in Hono: `/docs/*` matches `/docs`.
export type RoutePatternUrl<P extends string> = P extends `${infer Prefix}/${'*' | '[...]'}/`
  ? `${RouteSegmentsUrl<Prefix>}/` | `${RouteSegmentsUrl<Prefix>}/${string}/`
  : P extends `${infer Prefix}/${'*' | '[...]'}`
    ? (Prefix extends '' ? '/' : RouteSegmentsUrl<Prefix>) | `${RouteSegmentsUrl<Prefix>}/${string}`
    : RouteSegmentsUrl<P>;
// Fixed segments are also accepted percent-encoded, as `routeUrl()` returns them.
export type EncodedRoutePath = EncodedRoutePathMap[keyof EncodedRoutePathMap] & string;
export type RoutePathUrl = RoutePatternUrl<CheckedRoutePath<RoutePath | EncodedRoutePath>>;
// Use a structural marker so package and generated declarations agree when a
// helper-built URL crosses into a navigation, form, or stream client.
export type BuiltRouteUrl = string & { readonly __voidRouteUrl: true };
// Suffix a shared base so a helper-built URL keeps the same query and hash forms
// as a route path, including when it is typed as `RouteUrl`.
type RouteUrlBase = BuiltRouteUrl | RoutePathUrl;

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
    ? { query?: PageQueryMap[P]['input'] }
    : { query: PageQueryMap[P]['input'] }
  : { query?: RouteQuery };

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
    ? { query?: never }
    : { query: never };

export type RouteOptions<P extends RoutePath> = {
  hash?: string;
  query?: RouteQueryOptionsForPath<P>['query'];
} & RouteQueryOptions<P> &
  ([RoutePathMap[P]] extends [never]
    ? { params?: never }
    : { params: { [K in RoutePathMap[P] & string]: string | number } });

/**
 * The options `routeUrl()` requires for `P`. Required as soon as a route param
 * or the page's query schema has a required key.
 */
export type RouteUrlArgs<P extends RoutePath> =
  Record<never, never> extends RouteOptions<P>
    ? [options?: RouteOptions<P>]
    : [options: RouteOptions<P>];

type RequiredPageQueryPath = {
  [P in keyof PageQueryMap]: Record<never, never> extends PageQueryMap[P]['input'] ? never : P;
}[keyof PageQueryMap];

export type RouteDestination<P extends RoutePath = RoutePath> = P extends RoutePath
  ? { pathname: P } & RouteOptions<P>
  : never;

export type RouteUrlInput = Href | URL | RouteDestination;

type UrlOptions = {
  params?: Record<string, string | number>;
  query?: RouteQuery;
  hash?: string;
};

// An unknown pattern has no matching params or required query, so TypeScript can
// report the path error even if options are absent. If no route requires options,
// keep P alone so an unchecked path doesn't affect the optional options tuple.
// A broad candidate must also keep P so it cannot widen the checked pattern. Candidate
// holds only the string literals in the path, so narrow P by it only when one of them
// is unknown: a path such as `P | '/about'` has other members that P must keep.
type MatchingRoute<P extends RoutePath, Candidate extends string> = [
  RoutePathMap[RoutePath] | RequiredPageQueryPath,
] extends [never]
  ? P
  : [Candidate] extends [RoutePath]
    ? P
    : string extends Candidate
      ? P
      : P & Candidate;

// Function helpers can widen Candidate to string when they infer the signature.
// The marker must not be a subtype of the path: method signatures and code without
// strictFunctionTypes compare parameters bivariantly and would accept the route.
// A string-literal message also keeps the quoted path in the error: TypeScript prints
// the argument as `string` when the parameter type has no literal or template members.
// Distributing over Candidate lets an implementation of `typeof routeUrl` accept the path
// as `RoutePath`: TypeScript checks it with Candidate widened to string, which yields P.
// That result must not be never, or TypeScript would not use it.
type UnknownRoute<P extends RoutePath, Candidate extends string> = Candidate extends RoutePath
  ? never
  : string extends Candidate
    ? NoInfer<P>
    : `Unknown route: ${Exclude<NoInfer<Candidate>, RoutePath>}. Pass a registered route pattern as the first argument.` &
        UrlErrorToken;

// Keep P out of a top-level union so TypeScript infers it from the whole argument. A
// generic path such as `P & RoutePath` would otherwise be inferred from its first member
// alone. The inner check always holds; its false branch only gives Candidate an inference
// site. That site is a template literal, so only string literals infer a candidate. Other
// paths, such as `P & RoutePath` in a generic helper, infer never and resolve to P like a
// plain parameter. Left deferred, the check would compare every route in that union with
// every other one, which exceeds TypeScript's complexity limit in apps with ~1,400 routes.
// The unreachable branch is also a route so that every branch is assignable to P.
type RouteArgument<P extends RoutePath, Candidate extends string> = [Candidate] extends [never]
  ? P
  : string extends Candidate
    ? P
    : [Candidate] extends [unknown]
      ? MatchingRoute<P, Candidate> | UnknownRoute<P, Candidate>
      : `${Candidate}` & NoInfer<P>;

// A single signature with a positional path preserves inference in wrappers and currying helpers.
// Candidate is bounded by plain string: with `RoutePath | (string & {})`, the constraint of
// `P & Candidate` is a cross product of the route union that overflows past ~316 routes.
/**
 * Build a relative URL from a registered route pattern.
 * Supply path parameter values in `params` and required page query values in `query`.
 * @param path The route pattern, such as `/users/[id]`.
 */
export function routeUrl<P extends RoutePath, Candidate extends string = P>(
  path: RouteArgument<P, Candidate>,
  ...options: [
    | RoutePathMap[NoInfer<MatchingRoute<P, Candidate>>]
    | (RequiredPageQueryPath & NoInfer<MatchingRoute<P, Candidate>>),
  ] extends [never]
    ? [options?: RouteOptions<MatchingRoute<P, Candidate>>]
    : [options: RouteOptions<MatchingRoute<P, Candidate>>]
): RouteUrl;
export function routeUrl(path: string, ...args: [options?: unknown]): RouteUrl {
  return buildRouteUrl(path, args[0] as UrlOptions | undefined);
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

  for (const [key, value] of Object.entries(options?.query ?? {})) {
    const values = Array.isArray(value) ? value : [value];
    for (const item of values) {
      if (item !== null && item !== undefined) {
        url.searchParams.append(key, String(item));
      }
    }
  }
  if (options?.hash) {
    url.hash = options.hash;
  }
  return (url.pathname + url.search + url.hash) as BuiltRouteUrl;
}

import type {
  EncodedRoutePathMap,
  PageQueryMap,
  RoutePathMap,
  RouteTypesConfig,
} from 'void/routes';
import type { DiagnosticKeyName, InvalidValueKeys, UrlTypeError } from './url-diagnostics.ts';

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

// Dynamic segments in either public or legacy patterns match any text,
// so `/users/[id]` accepts `/users/${string}`. Template
// literal types cannot exclude empty or `/`-leading text without per-character unions.
type RouteUrlSegment<S extends string> = S extends `:${string}` | `[${string}]` | '*' ? string : S;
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

export type RouteDestination<P extends RoutePath = RoutePath> = P extends RoutePath
  ? { pathname: P } & RouteOptions<P>
  : never;

export type RouteUrlInput = Href | URL | RouteDestination;

type UrlOptions = {
  params?: Record<string, string | number>;
  query?: RouteQuery;
  hash?: string;
};

// Diagnostics describe invalid calls; the valid-call overload below remains
// independent so generic helpers and structural objects retain their contract.
type MissingRouteParam<P extends RoutePath, K extends string> = P extends RoutePath
  ? K extends RoutePathMap[P]
    ? `Missing param ${K} for route ${P}. Pass it in { params: { ... } }.`
    : never
  : never;
// An index signature permits a key without guaranteeing that it is present.
type RequiredParamKeys<Params> = keyof {
  [K in keyof Params as string extends K ? never : {} extends Pick<Params, K> ? never : K]: unknown;
};
type MissingRouteParamKeys<P extends RoutePath, Params> = Exclude<
  RoutePathMap[P] & string,
  RequiredParamKeys<Params>
>;
type InvalidRouteParamKeys<P extends RoutePath, Params> = {
  [K in RoutePathMap[P] & string]: K extends keyof Params
    ? [Params[K]] extends [string | number]
      ? never
      : K
    : K;
}[RoutePathMap[P] & string];
type RequiredRouteParamError<P extends RoutePath, Params> = [
  MissingRouteParamKeys<P, Params>,
] extends [never]
  ? [InvalidRouteParamKeys<P, Params>] extends [never]
    ? never
    : `Param ${InvalidRouteParamKeys<P, Params>} for route ${P} must be a string or number.`
  : MissingRouteParam<P, MissingRouteParamKeys<P, Params>>;
type RouteUrlParamError<P extends RoutePath, O> = [RoutePathMap[P]] extends [never]
  ? 'params' extends keyof O
    ? [O['params']] extends [undefined]
      ? never
      : `Route ${P} has no path params. Remove params.`
    : never
  : O extends { params: infer Params }
    ? Params extends object
      ? string extends keyof Params
        ? RequiredRouteParamError<P, Params>
        : [Exclude<keyof Params, RoutePathMap[P]>] extends [never]
          ? RequiredRouteParamError<P, Params>
          : `Unknown param ${DiagnosticKeyName<Exclude<keyof Params, RoutePathMap[P]>>} for route ${P}. Use the parameter names in the route pattern.`
      : `Params for route ${P} must be an object with the route's parameter names.`
    : MissingRouteParam<P, RoutePathMap[P] & string>;
type RouteUrlQueryError<P extends RoutePath, Query> = [Query] extends [RouteQuery | undefined]
  ? never
  : [
        InvalidValueKeys<
          Exclude<Query, undefined>,
          RouteQueryValue | ReadonlyArray<RouteQueryValue>
        >,
      ] extends [never]
    ? `Query for route ${P} must be an object with supported query values.`
    : `Invalid query param ${DiagnosticKeyName<InvalidValueKeys<Exclude<Query, undefined>, RouteQueryValue | ReadonlyArray<RouteQueryValue>>>} for route ${P}. Use a string, number, boolean, null, undefined, or an array of these.`;
type RouteUrlOptionsError<P extends string, O> = [P] extends [RoutePath]
  ? O extends undefined
    ? MissingRouteParam<P, RoutePathMap[P] & string>
    : O extends object
      ? | RouteUrlParamError<P, O>
        | ('query' extends keyof O ? RouteUrlQueryError<P, O['query']> : never)
        | ('hash' extends keyof O
            ? [O['hash']] extends [string | undefined]
              ? never
              : `Hash for route ${P} must be a string.`
            : never)
        | `Unknown routeUrl option: ${DiagnosticKeyName<Exclude<keyof O, 'params' | 'query' | 'hash'>>}. Use params, query, or hash.`
      : `Options for route ${P} must be an object with params, query, or hash.`
  : never;
type RouteUrlCallError<P extends string, O> = [P] extends [RoutePath]
  ? [RouteUrlOptionsError<P, O>] extends [never]
    ? `Invalid options for route ${P}. Pass an object with params, query, or hash.`
    : RouteUrlOptionsError<P, O>
  : string extends P
    ? 'Pass a route pattern literal to routeUrl(); string is too broad.'
    : `Unknown route: ${P}. Pass a registered route pattern as the first argument.`;
type UnknownRouteUrlOptions<O> = {
  [
    K in Exclude<keyof O, 'params' | 'query' | 'hash'>
  ]: UrlTypeError<`Unknown routeUrl option: ${DiagnosticKeyName<K>}. Use params, query, or hash.`>;
};
// Keep the diagnostic branch uninhabitable, even for boxed strings or index signatures.
declare const invalid: unique symbol;
/** Build a relative URL from a known route pattern. */
export function routeUrl<P extends RoutePath>(path: P, ...args: RouteUrlArgs<NoInfer<P>>): RouteUrl;
// Function helpers instantiate O as unknown and retain the native checked signature.
// Calls infer S and O independently, so diagnostics point at the incorrect argument.
// Requiring two type arguments keeps <P> and Parameters<typeof routeUrl<P>> native.
export function routeUrl<P extends RoutePath, S extends RoutePath | (string & {}), O = never>(
  path: unknown extends O
    ? S & P
    : [O] extends [never]
      ? {
          readonly 'This route may require params. Pass its options as the second argument.': never;
          readonly [invalid]: never;
        } & UrlTypeError<RouteUrlCallError<S, undefined>>
      : S &
          ([S] extends [RoutePath]
            ? unknown
            : UrlTypeError<RouteUrlCallError<NoInfer<S>, undefined>>),
  ...args: unknown extends O
    ? RouteUrlArgs<NoInfer<P>>
    : [O] extends [never]
      ? [options?: never]
      : [
          options: [O] extends [object]
            ? ([Exclude<keyof O, 'params' | 'query' | 'hash'>] extends [never]
                ? RouteUrlCallError<NoInfer<S>, NoInfer<O>>
                : UnknownRouteUrlOptions<O>) &
                O & { readonly [invalid]: never }
            : UrlTypeError<RouteUrlCallError<NoInfer<S>, NoInfer<O>>>,
        ]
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

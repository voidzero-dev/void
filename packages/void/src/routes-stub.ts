export { routeUrl } from './runtime/routing/route-url.ts';
export type {
  Href,
  RouteDestination,
  RouteOptions,
  RoutePath,
  RouteQuery,
  RouteQueryValue,
  RouteUrl,
  RouteUrlArgs,
  RouteUrlInput,
} from './runtime/routing/route-url.ts';

/** Known URL patterns and their parameter names, augmented by .void/routes.d.ts. */
export interface RoutePathMap {}

/** Params for a route pattern, such as `{ slug: string }` for `/og/[slug]`. */
export type RouteParams<P extends keyof RoutePathMap & string> = P extends keyof RoutePathMap
  ? { [K in Exclude<RoutePathMap[P], '*'> & string]: string }
  : never;

/** Page URL patterns and their parameter names, augmented by .void/routes.d.ts. */
export interface PagePathMap {}

/** Union of the app's page URL patterns, such as `/users/[id]`. */
export type PagePath = keyof PagePathMap & string;

/**
 * Params a page receives: `{ id: string }` for `/users/[id]`. An unnamed `[...]`
 * catch-all has no param. A union of patterns gives a union of params.
 */
export type PageParams<P extends PagePath> = P extends PagePath
  ? { [K in Exclude<PagePathMap[P], '*'> & string]: string }
  : never;

/**
 * Query schema per page, augmented by .void/routes.d.ts when the page loader
 * calls `defineHandler.withValidator({ query })`.
 *
 * `input` is what a link to the page may pass, `output` is what the page reads
 * after validation, so defaults and coercions differ between the two.
 */
export interface PageQueryMap {}

/** Query values a link or navigation to `P` accepts. Untyped pages take `RouteQuery`. */
export type PageQueryInput<P> = P extends keyof PageQueryMap
  ? PageQueryMap[P]['input']
  : import('./runtime/routing/route-url.ts').RouteQuery;

/**
 * Query values the page at `P` reads. The loader's schema has already run, so
 * defaults are applied and coercions are done. Pages without a query schema
 * expose the request's raw query string values.
 */
export type PageQuery<P> = P extends keyof PageQueryMap
  ? [PageQueryMap[P]['output']] extends [never]
    ? Record<string, string | Array<string>>
    : PageQueryMap[P]['output']
  : Record<string, string | Array<string>>;

/**
 * The `context` a page's client `prefetch` receives: the default export of the module
 * named by the adapter plugin's `prefetch.context` option. Augment it to type that value.
 */
export interface PagePrefetchContext {}

/** What a page's client `prefetch` export receives. */
export type PagePrefetchArgs<Params = Record<string, string>> = {
  /** The destination page's params, from the same route match the loader prefetch uses. */
  params: Params;
  /** The destination URL's raw query values. Repeated keys become arrays. */
  query: Record<string, string | Array<string>>;
  /** The destination URL, before `routing.rewrites` apply. */
  url: URL;
  /** Aborts when the prefetch is discarded. Shared with the visit that consumes it. */
  signal: AbortSignal;
  context: PagePrefetchContext;
};

/**
 * A page's client `prefetch` export. Pass the page's pattern to type its params, such
 * as `PagePrefetch<'/users/[id]'>`. A rejected promise is ignored.
 */
export type PagePrefetch<P extends PagePath | void = void> = (
  args: PagePrefetchArgs<[P] extends [PagePath] ? PageParams<P> : Record<string, string>>,
  // oxlint-disable-next-line quality/no-unknown-returns -- Void only waits for the promise; a data client's request may resolve to anything.
) => void | Promise<unknown>;

/** What a page's `clientProps` export receives. */
export type PageClientPropsArgs<Params = Record<string, string>> = {
  /** The destination page's params, from the client route match after `routing.rewrites`. */
  params: Params;
  /** The destination URL's raw query values. Repeated keys become arrays. */
  query: Record<string, string | Array<string>>;
  /** The destination URL, before `routing.rewrites` apply. */
  url: URL;
};

/** Each page pattern's loader props, augmented by .void/routes.d.ts. */
export interface PagePropsMap {}

/**
 * A loader prop as `clientProps` returns it. A deferred prop must be a promise of its
 * value, such as `Promise.resolve(cached)`, whether the loader types it as a promise
 * (`void`, `@void/react`) or as the `Deferred` state of `@void/vue`, `@void/svelte`
 * and `@void/solid`, which carries a type-only `~deferred` brand. Each member of a
 * union maps on its own, so other members, `null` and `undefined` keep their type, as do
 * `any` and index signatures, whose keys include the brand's.
 */
export type PageClientProp<T> = 0 extends 1 & T
  ? T
  : T extends unknown
    ? '~deferred' extends keyof T
      ? string extends keyof T
        ? T
        : PromiseLike<T extends { readonly '~deferred'?: readonly [infer V] } ? V : never>
      : T extends PromiseLike<infer V>
        ? PromiseLike<V>
        : T
    : never;

/**
 * Loader props as `clientProps` returns them. A page without a loader takes no props.
 */
export type PageClientPropsResult<Props> = { [K in keyof Props]: PageClientProp<Props[K]> };

/**
 * A page's `clientProps` export: the props a client navigation renders the page with,
 * without running its loader. Pass the page's pattern to type the params and require
 * the loader's props, such as `PageClientProps<'/users/[id]'>`. Return `undefined` to
 * run the loader for this navigation.
 */
export type PageClientProps<P extends PagePath | void = void> = (
  args: PageClientPropsArgs<[P] extends [PagePath] ? PageParams<P> : Record<string, string>>,
) =>
  | ([P] extends [keyof PagePropsMap]
      ? PageClientPropsResult<PagePropsMap[P & keyof PagePropsMap]>
      : Record<string, unknown>)
  | undefined;

/** Percent-encoded spellings of patterns with encoded fixed segments, augmented by .void/routes.d.ts. */
export interface EncodedRoutePathMap {}

/** URLs each `routing.rewrites` source matches, augmented by .void/routes.d.ts. */
export interface RewriteSourceUrlMap {}

/** Route type options, augmented by .void/routes.d.ts when `routing.typedRoutes` is on. */
export interface RouteTypesConfig {}

/** Stub interface augmented by the generated .void/routes.d.ts */
export interface RouteMap {}

/** Stub interface augmented by the generated .void/routes.d.ts */
export interface WebSocketRouteMap {}

/** Union of known route patterns (keys of the generated RouteMap). */
export type RouteName = keyof RouteMap;

/**
 * Destination type for rewrites / fallbacks / c.rewrite().
 *
 * The `string & {}` branch keeps IDE autocomplete of known routes while
 * still accepting arbitrary strings (needed for dynamic paths like
 * `/users/${id}`). When no routes are generated yet, `RouteName` is
 * `never` and this degenerates to `string & {}`, which is assignable
 * from any string.
 */
export type RewriteDestination = RouteName | (string & {});

/** Stub interface for page action types — augmented by generated routes.d.ts */
export interface PageActionMap {}

/** Parse "/path?action&key=value" into base path and action name. */
export type ParseActionUrl<U extends string> = U extends `${infer Base}?${infer Action}`
  ? { base: Base; action: Action extends `${infer Name}&${string}` ? Name : Action }
  : { base: U; action: never };

/** Resolve body type for a useForm URL (single action or named action) */
// A .dev + .prod page pair is a union of two page shapes. A type parameter
// makes these read each shape on its own. A shape with named actions has no
// bare-URL body, so it must not add the untyped fallback to the other's.
type PageActionBody<P> = [Extract<P, { body: unknown }>] extends [never]
  ? Record<string, unknown>
  : Extract<P, { body: unknown }>['body'];

type PageNamedActionBody<P, K> = P extends { actions: infer A }
  ? K extends keyof A
    ? A[K] extends { body: infer B }
      ? B
      : Record<string, unknown>
    : never
  : never;

export type ResolveActionBody<U extends string> =
  ParseActionUrl<U>['base'] extends keyof PageActionMap
    ? ParseActionUrl<U>['action'] extends never
      ? PageActionBody<PageActionMap[ParseActionUrl<U>['base']]>
      : PageNamedActionBody<PageActionMap[ParseActionUrl<U>['base']], ParseActionUrl<U>['action']>
    : Record<string, unknown>;

type PageActionValue<A> = A extends { result: infer R } ? R : undefined;

// Single actions ignore the selector. Named actions use "default" when it is absent.
type PageActionValueFor<P, K> = P extends { body: unknown }
  ? PageActionValue<P>
  : P extends { actions: infer A }
    ? PageActionValue<A[Extract<[K] extends [''] ? 'default' : K, keyof A>]>
    : never;

export type ResolveActionResult<U extends string> = U extends unknown
  ? ParseActionUrl<U>['base'] extends keyof PageActionMap
    ? PageActionValueFor<PageActionMap[ParseActionUrl<U>['base']], ParseActionUrl<U>['action']>
    : undefined
  : never;

export type ResolveActionParams<U extends string> =
  ParseActionUrl<U>['base'] extends keyof PageActionMap
    ? PageActionMap[ParseActionUrl<U>['base']] extends { params: infer P }
      ? P
      : never
    : never;

export type HasActionParams<U extends string> = [ResolveActionParams<U>] extends [never]
  ? false
  : ResolveActionParams<U> extends Record<string, string>
    ? true
    : false;

type ActionFormBaseOptions = {
  resetOnSuccess?: boolean;
  throwOnError?: boolean;
};

/** Form options type (requires params for dynamic routes) */
export type ActionFormOptions<U extends string> = ActionFormBaseOptions &
  (HasActionParams<U> extends true ? { params: ResolveActionParams<U> } : { params?: never });

type PageActionUrl<K extends string, P> = P extends { body: unknown }
  ? K
  : P extends { actions: infer A }
    ? `${K}?${keyof A & string}${'' | `&${string}`}`
    : never;

/** Valid useForm URLs — single-action pages + "page?name" combos + default actions */
export type ActionUrl = {
  [K in keyof PageActionMap]: PageActionUrl<K & string, PageActionMap[K]>;
}[keyof PageActionMap];

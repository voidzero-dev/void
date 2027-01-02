import type {
  Context,
  ContextVariableMap,
  Env,
  ErrorHandler,
  HonoRequest,
  Input,
  MiddlewareHandler,
  Next,
  TypedResponse,
} from 'hono';
import type { BlankInput } from 'hono/types';
import type { RedirectStatusCode } from 'hono/utils/http-status';
import type { RewriteDestination, RouteDestination, RouteUrl, RouteUrlInput } from 'void/routes';
import type { HeadConfig } from '../../pages/head.ts';
import { base64ToBytes } from '../../shared/base64.ts';
import type { AuthSession, AuthUser } from '../auth/index.ts';
import type { CspConfig } from '../csp/policy.ts';
import type { CloudBindings } from '../env/bindings.ts';
import { isVoidInternalPath } from '../routing/internal-path.ts';
import type { TypedRoutes } from '../routing/route-url.ts';
import {
  executeDefinedHandler,
  getHandlerComposition,
  setHandlerComposition,
} from './composition.ts';
import type { HandlerLeaf } from './composition.ts';
import { convertReturnValue } from './response.ts';
import { runValidation } from './validator.ts';
import type { ValidatorSlots, HandlerInput } from './validator.ts';

/**
 * Thrown when `c.rewrite()` is called with a destination whose final path
 * segment ends in a known static-asset extension (e.g. `/hero.png`,
 * `/app.css`). Runtime rewrites only reach routes and SSR entries inside
 * the worker — static asset handlers run in front of the worker, so a
 * `c.rewrite()` into an asset path re-enters the Hono router, matches
 * nothing, and returns a 404. Fail at the call site so users reach for
 * static `routing.rewrites` instead of debugging a mystery 404.
 */
export class VoidAssetRewriteError extends Error {
  override name = 'VoidAssetRewriteError';
  constructor(destination: string) {
    super(
      `c.rewrite() cannot re-dispatch to a static asset path (${JSON.stringify(destination)}). Runtime rewrites only reach routes and SSR entries inside the worker — static asset handlers run in front of the worker. To rewrite into an asset, use a static \`routing.rewrites\` rule in void.config.ts or a \`200!\` entry in _redirects. See https://void.cloud/guide/edge/rewrites#runtime-rewrites-cannot-reach-static-assets`,
    );
  }
}

// `routing.rewrites` and `routing.fallbacks` keep RewriteDestination, whose
// destinations may contain placeholders or static files.
type RewritePath = TypedRoutes extends true ? RouteUrl : RewriteDestination;

/** Hono `Variables` for Void workers, including auth values populated by Better Auth middleware. */
export interface CloudContextVariables {
  user: AuthUser | null;
  session: AuthSession | null;
  headDefaults?: HeadConfig;
  /**
   * This request's Content Security Policy when `csp` is set in `void.config.ts`: the
   * config with the baseline filled in. Set another policy, or `false` for none.
   */
  csp?: CspConfig | false;
  [key: string]: unknown;
}

export type { CloudBindings } from '../env/bindings.ts';

// Include the variables apps add to Hono's `ContextVariableMap`, such as
// `secureHeadersNonce` from `hono/secure-headers`. Hono's `Context<any>` has
// them, and TypeScript tries overloads with the subtype relation first, which
// requires optional properties. Without them, a validator from `validator()`
// would not be a subtype of a CloudContext middleware, and `defineHandler()`
// would skip the overload that keeps a `withValidator` leaf's types.
// A variable declared in both keeps its `CloudContextVariables` type: an
// intersection would narrow an app's `string | null` to Hono's `string`.
export type CloudEnv = Env & {
  Bindings: CloudBindings;
  Variables: CloudContextVariables & Omit<ContextVariableMap, DeclaredVariableKeys>;
};
// The keys of `CloudContextVariables` without its index signature, which
// would otherwise omit every key.
type DeclaredVariableKeys = keyof {
  [
    K in keyof CloudContextVariables as string extends K ? never : number extends K ? never : K
  ]: unknown;
};

declare module 'hono' {
  interface Context {
    /**
     * Rewrite the request to a different internal path without changing the browser URL.
     *
     * Must be called inside a `defineMiddleware` handler and the result must be returned:
     *
     * ```ts
     * export default defineMiddleware(async (c, next) => {
     *   if (!hasLocalePrefix(c.req.path)) {
     *     // With `routing.typedRoutes`, add `as RouteUrl` to a path built at runtime.
     *     return c.rewrite(`/en${c.req.path}`);
     *   }
     *   return next();
     * });
     * ```
     *
     * The request is re-dispatched through the Hono router with the new pathname.
     * The re-dispatched request is tracked internally so that static routing rules
     * do not re-evaluate on it. Your middleware is responsible for its own loop
     * prevention (e.g., checking if the path already has a prefix).
     *
     * Accepts a typed `{ pathname, params, query, hash }` destination or a string.
     * String destinations retain route autocomplete and support dynamic paths
     * (e.g. `` `/users/${id}` ``). With `routing.typedRoutes`, a string must be a
     * `RouteUrl`: cast a path built at runtime with `as RouteUrl`.
     */
    rewrite: (path: RewritePath | RouteDestination) => Promise<Response>;

    /**
     * Returns the URL the client actually requested — the pre-rewrite URL as
     * a `URL` object — or `null` when the current request was not rewritten.
     *
     * Set on every Void-managed request, whether the rewrite came from a
     * static rule (`routing.rewrites`, `routing.fallbacks`, `_redirects`
     * `200`/`200!`) or `c.rewrite()` in middleware. Useful for canonical
     * link generation and locale negotiation that must reference the URL
     * the user actually requested.
     */
    originalUrl: () => URL | null;

    /**
     * Returns `true` when the current request was re-dispatched by a rewrite,
     * `false` otherwise. Equivalent to `c.originalUrl() !== null`.
     *
     * Use this to skip side-effectful work that would otherwise double-fire
     * on the second pass of middleware (request logging, rate-limit
     * increments, auth audit trails). Static rewrites (edge dispatch,
     * `routing.rewrites`, `routing.fallbacks`, `_redirects` `200`/`200!`)
     * and `c.rewrite()` in middleware both set the flag.
     */
    isRewritten: () => boolean;

    /**
     * Returns `true` when Void answers this request with a page: a page's loader
     * or action, or the not-found page for a URL that matches no route.
     *
     * Decided from the route that matches the URL, before middleware runs, so
     * global middleware can load data that only pages use. Returns `false` for a
     * server route and for apps without Void Pages.
     */
    isPageRequest: () => boolean;

    /**
     * Returns `true` when the Pages client requested this page for a client-side
     * navigation or a prefetch, and `false` for a full page load.
     *
     * A prefetch counts as a client navigation: its result is what the
     * navigation that follows renders. Answers wherever `c.isPageRequest()` is
     * `true`, including global middleware, and returns `false` elsewhere. Asking
     * while a full page load renders keeps that page's data out of client
     * navigations.
     */
    isClientNavigation: () => boolean;

    /**
     * Returns `true` when the Pages client requested this page to prefetch it,
     * such as on hover.
     *
     * Calling it makes the response vary between prefetches and navigations, so
     * the navigation that follows a prefetch requests the page again. Answers
     * wherever `c.isPageRequest()` is `true`, including global middleware, and
     * returns `false` elsewhere.
     */
    isPrefetch: () => boolean;
  }
}

// Hono 5 adds `errorHandler` to `Context`: a function that takes the context. With
// `Context<CloudEnv>` as its parameter, a validator from `validator()` is not a subtype of a
// CloudContext middleware, and `defineHandler()` skips the overload that keeps a
// `withValidator` leaf's types (see `CloudEnv`). Its parameters are `any` here. Hono 4's
// `Context` has no such member, and an interface cannot declare one for Hono 5 only, so the
// type that CloudContext extends adds it.
type ContextErrorHandler = 'errorHandler' extends keyof Context
  ? // oxlint-disable-next-line typescript/no-explicit-any -- Accepts every Hono context.
    { readonly errorHandler: ((error: any, c: any) => ReturnType<ErrorHandler>) | undefined }
  : unknown;
// oxlint-disable-next-line typescript/no-explicit-any -- The path type of `Context<CloudEnv>`.
type HonoContext<I extends Input> = Context<CloudEnv, any, I> & ContextErrorHandler;

/**
 * Hono {@link Context} pre-typed with {@link CloudEnv}.
 *
 * This is the type of the `c` parameter in route handlers and middleware
 * created with {@link defineHandler} and {@link defineMiddleware}.
 * `redirect` accepts a {@link RouteUrlInput}.
 *
 * `I` is Hono's input type, as in `Context<E, P, I>`. After a validator
 * middleware such as `validator()` from `hono/validator`, the handler's `c`
 * is a `CloudContext<{ out: { json: ... } }>`, which types `c.req.valid()`.
 */
// `c` must still be assignable to Hono's `Context`, as in `getCookie(c)` and
// `etag()`. An interface with its own members is compared member by member,
// and two of them are not assignable on their own:
// - `redirect`: a narrower `location` rejects some of the strings Hono's
//   accepts.
// - `set`: TypeScript compares `Set<CloudEnv>` by its type argument.
// Each member begins with a signature that Hono's `Context` accepts. `this:
// never` makes that signature uncallable, so `c.redirect()` and `c.set()`
// resolve to the typed signature, and its error is the one reported. A
// module augmentation cannot narrow `redirect`: it would keep Hono's
// `(location: string | URL)` signature callable.
// Keep method variance on both overloads so an unchecked Hono context is
// assignable back to CloudContext, including in raw Hono middleware.
export interface CloudContext<I extends Input = BlankInput> extends HonoContext<I> {
  redirect<T extends RedirectStatusCode = 302>(
    this: never,
    location: string | URL,
    status?: T,
  ): Response & TypedResponse<undefined, T, 'redirect'>;
  redirect<T extends RedirectStatusCode = 302>(
    location: RouteUrlInput,
    status?: T,
  ): Response & TypedResponse<undefined, T, 'redirect'>;
  set: {
    set(this: never, key: PropertyKey, value: unknown): void;
  }['set'] &
    Context<CloudEnv>['set'];
}

type HandlerFn = (c: CloudContext) => unknown | Promise<unknown>;
// `R` is the loader's data, so `defineHandler<Props>(async (c) => ...)` works.
// `C` is the handler's context after middleware.
type LoaderFn<R, C = CloudContext> = (c: C) => R | Response | Promise<R | Response>;
// For loaders that LoaderFn cannot infer, such as `cond ? loadA() : loadB()`.
type LoaderOutput<F extends (c: never) => unknown> = Exclude<Awaited<ReturnType<F>>, Response>;
// A validator may return a `TypedResponse`, as from `c.text()`.
type MiddlewareFn = (c: CloudContext, next: Next) => Promise<Response | TypedResponse | void>;
// What validators store for `c.req.valid()`, by target, such as
// `{ json: { name: string } }`: the `out` of Hono's input type.
type HonoValidated = NonNullable<Input['out']>;
// What a middleware validates, read from the `c.req` of its context. A
// conditional middleware is a union and gives one result per branch. A context
// without an input type, or with `any`, validates nothing.
type MiddlewareValidated<M> = M extends (c: infer C, next: Next) => unknown
  ? // oxlint-disable-next-line typescript/no-explicit-any -- Any route path.
    C extends { req: HonoRequest<any, infer V extends HonoValidated> }
    ? 0 extends 1 & V
      ? HonoValidated
      : V
    : HonoValidated
  : HonoValidated;
type ValidatedTargets<V> = V extends unknown ? keyof V : never;
type WrappedMiddleware<V extends HonoValidated> = [ValidatedTargets<V>] extends [never]
  ? MiddlewareHandler<CloudEnv>
  : MiddlewareHandler<CloudEnv, string, { out: V }>;
// Hono replaces the value stored for a target each time a validator writes it.
// Distribute over a conditional middleware so a branch can leave earlier data in place.
type ApplyValidated<Previous, Latest> = Latest extends unknown
  ? Omit<Previous, keyof Latest> & Latest
  : never;
// Only targets present in every branch are available to the handler.
type HandlerContext<
  Middleware extends ReadonlyArray<unknown>,
  V = HonoValidated,
> = Middleware extends readonly [infer M, ...infer Rest]
  ? HandlerContext<Rest, ApplyValidated<V, MiddlewareValidated<M>>>
  : [keyof V] extends [never]
    ? CloudContext
    : CloudContext<{ out: { [K in keyof V & string]: V[K] } }>;
type BasicAuthOptionValue = string | (() => string);

export interface BasicAuthOptions {
  username: BasicAuthOptionValue;
  password: BasicAuthOptionValue;
  /** Browser prompt realm. Defaults to "Restricted". */
  realm?: BasicAuthOptionValue | undefined;
  /** Response body for failed authentication. Defaults to "Authentication required". */
  message?: BasicAuthOptionValue | undefined;
}

/** Pre-rendered asset tags injected by the SSR build. */
export type RenderAssetTags = {
  /** CSS stylesheet links for `<head>`. */
  css: string;
  /** JS modulepreload links for `<head>` (only when page needs JS). */
  preloads: string;
  /** Script tags for `</body>` (only when page needs JS). */
  body: string;
};
type RenderFn = (c: CloudContext, assetTags: RenderAssetTags) => Response | Promise<Response>;
type ScheduledFn = (
  controller: ScheduledController,
  env: CloudEnv['Bindings'],
  ctx: ExecutionContext,
) => unknown | Promise<unknown>;

export type QueueRetryOptions = { delaySeconds?: number | undefined };

/** A single message in a queue batch. */
export type QueueMessage<T = unknown> = {
  readonly id: string;
  readonly timestamp: Date;
  readonly body: T;
  readonly attempts: number;
  ack(): void;
  retry(options?: QueueRetryOptions): void;
};

/** A batch of queue messages delivered to a consumer handler. */
export type QueueBatch<T = unknown> = {
  readonly queue: string;
  readonly messages: Array<QueueMessage<T>>;
  ackAll(): void;
  retryAll(options?: QueueRetryOptions): void;
};

type QueueFn<T = unknown> = (
  batch: QueueBatch<T>,
  env: CloudEnv['Bindings'],
) => void | Promise<void>;

/**
 * A typed queue handler with a phantom type carrier for the payload type.
 * `__payload` exists at the type level only —
 * TypeScript's `typeof import(...)` reads it for codegen.
 */
export type TypedQueueHandler<T = unknown> = {
  (batch: QueueBatch<T>, env: CloudEnv['Bindings']): void | Promise<void>;
  readonly __payload: T;
};

type NoValidators = Pick<ValidatorSlots, never>;

/**
 * A typed handler with phantom type carriers for validators and return type.
 * `__validators` and `__output` exist at the type level only —
 * TypeScript's `typeof import(...)` reads them for codegen.
 */
export type TypedHandler<V extends ValidatorSlots = NoValidators, R = unknown> = {
  (c: CloudContext): Promise<Response> | Response | unknown | Promise<unknown>;
  readonly __validators: V;
  readonly __output: R;
};

/**
 * Define a route handler, optionally composed with per-route middleware.
 *
 * Single argument: identity wrapper.
 * Multiple arguments: middleware chain + final handler, composed at runtime.
 */
export function defineHandler<R>(
  handler: LoaderFn<R>,
): TypedHandler<NoValidators, Exclude<Awaited<R>, Response>>;
// Middleware keeps a typed leaf's validators and output (e.g. withValidator).
// Keep this overload before the ones below, which would take the leaf for a
// loader and lose its output type.
export function defineHandler<V extends ValidatorSlots, R>(
  ...args: [MiddlewareFn, ...Array<MiddlewareFn>, TypedHandler<V, R>]
): TypedHandler<V, R>;
// The middleware type parameters come after `R` and have defaults, so
// `defineHandler<Props>(middleware, handler)` names only the loader data. Each
// middleware is inferred as a whole, so a conditional one keeps its branches.
// A middleware parameter is `M | MiddlewareFn` and not `M`: a type parameter
// alone gives a middleware factory called in place, such as `createMiddleware()`
// or a rate limiter with a key function, no expected type, so its callbacks
// would lose CloudEnv.
export function defineHandler<R, M1 extends MiddlewareFn = MiddlewareFn>(
  firstMiddleware: M1 | MiddlewareFn,
  handler: LoaderFn<R, HandlerContext<[M1]>>,
): TypedHandler<NoValidators, Exclude<Awaited<R>, Response>>;
export function defineHandler<
  F extends (c: HandlerContext<[M1]>) => unknown,
  M1 extends MiddlewareFn = MiddlewareFn,
>(firstMiddleware: M1 | MiddlewareFn, handler: F): TypedHandler<NoValidators, LoaderOutput<F>>;
export function defineHandler<
  R,
  M1 extends MiddlewareFn = MiddlewareFn,
  M2 extends MiddlewareFn = MiddlewareFn,
>(
  firstMiddleware: M1 | MiddlewareFn,
  secondMiddleware: M2 | MiddlewareFn,
  handler: LoaderFn<R, HandlerContext<[M1, M2]>>,
): TypedHandler<NoValidators, Exclude<Awaited<R>, Response>>;
export function defineHandler<
  F extends (c: HandlerContext<[M1, M2]>) => unknown,
  M1 extends MiddlewareFn = MiddlewareFn,
  M2 extends MiddlewareFn = MiddlewareFn,
>(
  firstMiddleware: M1 | MiddlewareFn,
  secondMiddleware: M2 | MiddlewareFn,
  handler: F,
): TypedHandler<NoValidators, LoaderOutput<F>>;
export function defineHandler<
  R,
  M1 extends MiddlewareFn = MiddlewareFn,
  M2 extends MiddlewareFn = MiddlewareFn,
  M3 extends MiddlewareFn = MiddlewareFn,
>(
  firstMiddleware: M1 | MiddlewareFn,
  secondMiddleware: M2 | MiddlewareFn,
  thirdMiddleware: M3 | MiddlewareFn,
  handler: LoaderFn<R, HandlerContext<[M1, M2, M3]>>,
): TypedHandler<NoValidators, Exclude<Awaited<R>, Response>>;
export function defineHandler<
  F extends (c: HandlerContext<[M1, M2, M3]>) => unknown,
  M1 extends MiddlewareFn = MiddlewareFn,
  M2 extends MiddlewareFn = MiddlewareFn,
  M3 extends MiddlewareFn = MiddlewareFn,
>(
  firstMiddleware: M1 | MiddlewareFn,
  secondMiddleware: M2 | MiddlewareFn,
  thirdMiddleware: M3 | MiddlewareFn,
  handler: F,
): TypedHandler<NoValidators, LoaderOutput<F>>;
export function defineHandler<
  R,
  M1 extends MiddlewareFn = MiddlewareFn,
  M2 extends MiddlewareFn = MiddlewareFn,
  M3 extends MiddlewareFn = MiddlewareFn,
  M4 extends MiddlewareFn = MiddlewareFn,
>(
  firstMiddleware: M1 | MiddlewareFn,
  secondMiddleware: M2 | MiddlewareFn,
  thirdMiddleware: M3 | MiddlewareFn,
  fourthMiddleware: M4 | MiddlewareFn,
  handler: LoaderFn<R, HandlerContext<[M1, M2, M3, M4]>>,
): TypedHandler<NoValidators, Exclude<Awaited<R>, Response>>;
export function defineHandler<
  F extends (c: HandlerContext<[M1, M2, M3, M4]>) => unknown,
  M1 extends MiddlewareFn = MiddlewareFn,
  M2 extends MiddlewareFn = MiddlewareFn,
  M3 extends MiddlewareFn = MiddlewareFn,
  M4 extends MiddlewareFn = MiddlewareFn,
>(
  firstMiddleware: M1 | MiddlewareFn,
  secondMiddleware: M2 | MiddlewareFn,
  thirdMiddleware: M3 | MiddlewareFn,
  fourthMiddleware: M4 | MiddlewareFn,
  handler: F,
): TypedHandler<NoValidators, LoaderOutput<F>>;
export function defineHandler<
  R,
  M1 extends MiddlewareFn = MiddlewareFn,
  M2 extends MiddlewareFn = MiddlewareFn,
  M3 extends MiddlewareFn = MiddlewareFn,
  M4 extends MiddlewareFn = MiddlewareFn,
  M5 extends MiddlewareFn = MiddlewareFn,
>(
  firstMiddleware: M1 | MiddlewareFn,
  secondMiddleware: M2 | MiddlewareFn,
  thirdMiddleware: M3 | MiddlewareFn,
  fourthMiddleware: M4 | MiddlewareFn,
  fifthMiddleware: M5 | MiddlewareFn,
  handler: LoaderFn<R, HandlerContext<[M1, M2, M3, M4, M5]>>,
): TypedHandler<NoValidators, Exclude<Awaited<R>, Response>>;
export function defineHandler<
  F extends (c: HandlerContext<[M1, M2, M3, M4, M5]>) => unknown,
  M1 extends MiddlewareFn = MiddlewareFn,
  M2 extends MiddlewareFn = MiddlewareFn,
  M3 extends MiddlewareFn = MiddlewareFn,
  M4 extends MiddlewareFn = MiddlewareFn,
  M5 extends MiddlewareFn = MiddlewareFn,
>(
  firstMiddleware: M1 | MiddlewareFn,
  secondMiddleware: M2 | MiddlewareFn,
  thirdMiddleware: M3 | MiddlewareFn,
  fourthMiddleware: M4 | MiddlewareFn,
  fifthMiddleware: M5 | MiddlewareFn,
  handler: F,
): TypedHandler<NoValidators, LoaderOutput<F>>;
export function defineHandler(...args: Array<MiddlewareFn | HandlerFn>): TypedHandler {
  if (args.length === 1) {
    return args[0] as TypedHandler;
  }
  const middlewares = args.slice(0, -1) as Array<MiddlewareFn>;
  const handler = args.at(-1) as HandlerFn;
  // Pages read the recorded composition to render inside the same chain.
  const composed = async (c: CloudContext): Promise<Response> =>
    executeDefinedHandler(c, getHandlerComposition(composed), middlewares, handler, async () =>
      convertReturnValue(await handler(c)),
    );
  return setHandlerComposition(composed, middlewares, handler) as TypedHandler;
}

/** Publish a composed page action's return value to action() without reloading page data. */
export function definePageAction<V extends ValidatorSlots, R>(
  handler: TypedHandler<V, R>,
  _options: { reload: false },
): TypedHandler<V, R> & { readonly __pageActionResult: true } {
  const wrapped = Object.assign((c: CloudContext) => handler(c), {
    __pageActionResult: true as const,
  });
  if (getHandlerComposition(handler)) {
    setHandlerComposition(wrapped, [], handler);
  }
  return wrapped as TypedHandler<V, R> & { readonly __pageActionResult: true };
}

/**
 * Create a handler with input validation using Standard Schema validators.
 *
 * ```ts
 * export const POST = defineHandler.withValidator({
 *   body: mySchema,
 * })((c, { body }) => {
 *   return { received: body };
 * });
 * ```
 */
export namespace defineHandler {
  export function withValidator<V extends ValidatorSlots>(
    validators: V,
  ): <R>(
    handler: (c: CloudContext, input: HandlerInput<V>) => R,
  ) => TypedHandler<V, Exclude<Awaited<R>, Response>> {
    return <R>(
      handler: (c: CloudContext, input: HandlerInput<V>) => R,
    ): TypedHandler<V, Exclude<Awaited<R>, Response>> => {
      const leaf: HandlerLeaf = async (c, validation) => {
        const result = await runValidation(validators, c, validation?.queryUrl);
        if (!result.ok) {
          return result.response;
        }
        if (validators.query && validation?.onQuery) {
          validation.onQuery(validators.query, (result.input as { query?: unknown }).query);
        }
        return handler(c, result.input);
      };
      return setHandlerComposition(
        async (c: CloudContext) => convertReturnValue(await leaf(c)),
        [],
        leaf,
        { withValidation: true },
      ) as TypedHandler<V, Exclude<Awaited<R>, Response>>;
    };
  }
}

/**
 * Identity function that provides type inference for middleware.
 * At runtime it simply returns the function passed to it.
 */
// A Hono validator keeps what it validates, so defineHandler() still types
// `c.req.valid()` after it. Other middleware are typed as
// `MiddlewareHandler<CloudEnv>`. The return type names `M` only inside
// MiddlewareValidated, so the type a call is expected to have, as in
// `app.use(defineMiddleware(...))`, does not infer `M`: inline middleware would
// get Hono's context instead of CloudContext. The parameter is
// `M | MiddlewareFn` for the same reason as in defineHandler().
export function defineMiddleware<M extends MiddlewareFn>(
  handler: M | MiddlewareFn,
): WrappedMiddleware<MiddlewareValidated<M>>;
export function defineMiddleware(handler: MiddlewareFn): MiddlewareFn {
  return handler;
}

const basicAuthEncoder = new TextEncoder();
const basicAuthDecoder = new TextDecoder('utf-8', { fatal: true });

function parseBasicAuthHeader(authorization: string | null) {
  if (!authorization?.toLowerCase().startsWith('basic ')) {
    return null;
  }

  try {
    const encoded = authorization.slice(6).trim();
    const bytes = base64ToBytes(encoded);
    const decoded = basicAuthDecoder.decode(bytes);
    const separator = decoded.indexOf(':');
    if (separator === -1) {
      return null;
    }

    return {
      username: decoded.slice(0, separator),
      password: decoded.slice(separator + 1),
    };
  } catch {
    return null;
  }
}

function timingSafeStringEqual(actual: string, expected: string) {
  const actualBytes = basicAuthEncoder.encode(actual);
  const expectedBytes = basicAuthEncoder.encode(expected);
  let difference = actualBytes.length ^ expectedBytes.length;

  for (let i = 0; i < expectedBytes.length; i++) {
    difference |= (actualBytes[i] ?? 0) ^ expectedBytes[i];
  }

  return difference === 0;
}

function basicAuthChallenge(realm: string, message: string) {
  const escapedRealm = realm.replaceAll(/["\\]/g, String.raw`\$&`);

  return new Response(message, {
    status: 401,
    headers: {
      'Cache-Control': 'no-store',
      'WWW-Authenticate': `Basic realm="${escapedRealm}", charset="UTF-8"`,
    },
  });
}

function resolveBasicAuthOption(
  name: keyof BasicAuthOptions,
  value: BasicAuthOptionValue | undefined,
  fallback: string,
): string {
  const resolved: unknown = typeof value === 'function' ? value() : value;
  // An unset env var reads as undefined and means "not set", like an omitted option.
  if (resolved === undefined) {
    return fallback;
  }
  // Anything else, such as an async callback's Promise, would be compared by its
  // string form and let matching credentials like "[object Promise]" through.
  if (typeof resolved !== 'string') {
    const isPromise = resolved instanceof Promise;
    if (isPromise) {
      // Report the configuration error below even if the callback rejects later.
      void resolved.catch(() => {});
    }
    throw new Error(
      `basicAuth: the \`${name}\` option must be a string or a function that returns a string synchronously, but it resolved to ${isPromise ? 'a Promise' : typeof resolved}. Async callbacks are not supported: read the secret before calling basicAuth(), or return it from a sync function.`,
    );
  }
  return resolved;
}

/**
 * Create Basic authentication middleware for temporary site gates and
 * pre-launch protection.
 *
 * Void internal endpoints under `/__void` are always excluded so deploy-time
 * migrations, prerendering, cron/queue dispatch, and remote binding helpers
 * continue to reach Void's own internal-token checks.
 */
export function basicAuth(options: BasicAuthOptions): MiddlewareHandler<CloudEnv> {
  return defineMiddleware(async (c, next) => {
    if (isVoidInternalPath(c.req.path)) {
      await next();
      return;
    }

    const username = resolveBasicAuthOption('username', options.username, '');
    const password = resolveBasicAuthOption('password', options.password, '');
    // An unset secret must not turn into a gate that accepts an empty password.
    if (!password) {
      throw new Error(
        'basicAuth: the password resolved to an empty value. Set the credential before serving requests.',
      );
    }
    const credentials = parseBasicAuthHeader(c.req.raw.headers.get('Authorization'));
    const usernameMatches = credentials && timingSafeStringEqual(credentials.username, username);
    const passwordMatches = credentials && timingSafeStringEqual(credentials.password, password);

    if (!usernameMatches || !passwordMatches) {
      const realm = resolveBasicAuthOption('realm', options.realm, 'Restricted');
      const message = resolveBasicAuthOption('message', options.message, 'Authentication required');
      return basicAuthChallenge(realm, message);
    }

    await next();
  });
}

/**
 * Identity function that provides type inference for scheduled jobs.
 * At runtime it simply returns the function passed to it.
 */
export function defineScheduled(handler: ScheduledFn): ScheduledFn {
  return handler;
}

/**
 * Identity function that provides type inference for SSR render entry.
 * The second argument includes asset tags for client scripts/styles.
 */
export function defineRender(handler: RenderFn): RenderFn {
  return handler;
}

/**
 * Identity function that provides type inference for page `head()` exports.
 * At runtime it simply returns the function passed to it.
 */
export function defineHead<P = Record<string, unknown>>(
  handler: (c: CloudContext, props: P) => HeadConfig | undefined,
): (c: CloudContext, props: P) => HeadConfig | undefined {
  return handler;
}

/**
 * Identity function that provides type inference for queue consumers.
 * At runtime it simply returns the function passed to it.
 */
export function defineQueue<T = unknown>(handler: QueueFn<T>): TypedQueueHandler<T> {
  return handler as TypedQueueHandler<T>;
}

export { getAccessIdentity } from '../auth/dispatch-access.ts';
export type { AccessIdentity } from '../auth/dispatch-access.ts';
export { getCaller } from '../app-call/caller.ts';
export type { AppCaller } from '../app-call/caller.ts';
export type { AllowApps, CallerName } from '../../app-names.ts';
export type { ValidatorSlots, HandlerInput } from './validator.ts';
export { ValidationError } from '../../pages/validation-error.ts';
export { defer } from '../../pages/defer.ts';
export { waitUntil } from '../request-local.ts';
export type { Deferred, InferProps } from '../../pages/defer.ts';
export { matchPage } from '../../pages/match.ts';
export { requestLocal } from '../request-local.ts';
export type { RequestLocal } from '../request-local.ts';
export type { MatchPageOptions, PageMatch } from '../../pages/match.ts';

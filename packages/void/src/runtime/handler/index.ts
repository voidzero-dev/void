import type {
  Context,
  Env,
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
import type { CloudBindings } from '../env/bindings.ts';
import { isVoidInternalPath } from '../routing/internal-path.ts';
import type { TypedRoutes } from '../routing/route-url.ts';
import { executeComposedHandler, setHandlerComposition } from './composition.ts';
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
  [key: string]: unknown;
}

export type { CloudBindings } from '../env/bindings.ts';

export type CloudEnv = Env & {
  Bindings: CloudBindings;
  Variables: CloudContextVariables;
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
  }
}

// Exists only in types. See CloudContext.
declare const validatedInput: unique symbol;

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
 * A middleware after the validator reads the same data when its `c` has that
 * type.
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
// TypeScript relates the `c.req` of two contexts when either validated input
// is assignable to the other, so a context without a validated target would
// pass for one that has it. `[validatedInput]` compares the validated input
// one way. It is optional, so a Hono `Context` is still assignable. As a mapped
// type, it makes TypeScript compare two CloudContexts with different `I`
// member by member, so only `out` counts: an input with `in` as well, as Hono
// writes it, still matches.
// oxlint-disable-next-line typescript/no-explicit-any -- The path type of `Context<CloudEnv>`.
export interface CloudContext<I extends Input = BlankInput> extends Context<CloudEnv, any, I> {
  readonly [validatedInput]?: { [K in keyof I['out']]: I['out'][K] };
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
type LoaderFn<R, C = CloudContext> = (c: C) => R | Response | Promise<R | Response>;
type LoaderHandler<R> = TypedHandler<NoValidators, Exclude<Awaited<R>, Response>>;
// Middleware that defineHandler() runs before the handler. Its context is the
// plain CloudContext, which keeps `c.redirect()` typed in inline middleware and
// accepts every Hono validator. A validator may return a `TypedResponse`, as
// from `c.text()`.
// As a method, it has its `c` compared in both directions. A middleware typed
// with `CloudContext<{ out: ... }>`, to read what a validator before it
// stored, is accepted: as a function type, the one-way check of CloudContext
// would reject it.
type RouteMiddleware = {
  bivariant(c: CloudContext, next: Next): Promise<Response | TypedResponse | void>;
}['bivariant'];
// What validators add for `c.req.valid()`, by target, such as
// `{ json: { name: string } }`: the `out` of Hono's input type.
type HonoValidated = NonNullable<Input['out']>;
// What a middleware validates, read from the `c.req` of its context: `c.req`
// is the only member of Hono's `Context` that uses the input type. A
// conditional middleware is a union and gives one result per branch. A context
// without an input type, or with `any`, validates nothing.
// A middleware typed with CloudContext only reads validated data. Counting what
// it reads as validated would replace the validator's data with the fields the
// middleware names, and would let a handler read a target that no validator
// checked.
type MiddlewareValidated<M> = M extends (c: infer C, next: Next) => unknown
  ? typeof validatedInput extends keyof C
    ? HonoValidated
    : // oxlint-disable-next-line typescript/no-explicit-any -- Any route path.
      C extends { req: HonoRequest<any, infer V extends HonoValidated> }
      ? 0 extends 1 & V
        ? HonoValidated
        : V
      : HonoValidated
  : HonoValidated;
// Hono keeps one result per target, so a later validator replaces what an
// earlier one stored for the same target.
type Overwrite<A, B> = A extends unknown
  ? B extends unknown
    ? { [K in keyof A | keyof B]: K extends keyof B ? B[K] : K extends keyof A ? A[K] : never }
    : never
  : never;
type ChainValidated<
  Middleware extends ReadonlyArray<unknown>,
  V = HonoValidated,
> = Middleware extends readonly [infer M, ...infer Rest]
  ? ChainValidated<Rest, Overwrite<V, MiddlewareValidated<M>>>
  : V;
// The handler's context after middleware.
type HandlerContext<Middleware extends ReadonlyArray<unknown>> = ValidatedContext<
  ChainValidated<Middleware>
>;
// `keyof` of a union keeps the targets that every branch validates, each with
// the data of all branches. Without a target, it is the plain CloudContext.
type ValidatedContext<V> = [keyof V] extends [never]
  ? CloudContext
  : CloudContext<{ out: { [K in keyof V & string]: V extends unknown ? V[K] : never } }>;
// `true` for each branch that validates a target, so a conditional validator
// counts as one.
type ValidatesTarget<V> = V extends unknown ? ([keyof V] extends [never] ? false : true) : never;
type BasicAuthOptionValue = string | (() => string);

export interface BasicAuthOptions {
  username: BasicAuthOptionValue;
  password: BasicAuthOptionValue;
  /** Browser prompt realm. Defaults to "Restricted". */
  realm?: BasicAuthOptionValue;
  /** Response body for failed authentication. Defaults to "Authentication required". */
  message?: BasicAuthOptionValue;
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

export type QueueRetryOptions = { delaySeconds?: number };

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
export function defineHandler<R>(handler: LoaderFn<R>): LoaderHandler<R>;
// This overload matches no call, because no handler is `undefined`. It is here
// for a middleware factory called in place, such as `createMiddleware()` or a
// rate limiter with a key function. The overloads below infer each middleware
// as a type parameter, which gives the factory no expected type, so its
// callbacks would lose CloudEnv. Here TypeScript resolves the factory call
// against RouteMiddleware first, and reuses the result in the later overloads.
// Keep this overload before the generic ones: after one of them has deferred a
// factory call, TypeScript defers it here as well.
// The last element is not `never`: `never` fits every constraint, so a wrapper
// around the handler, such as `<T extends Handler>(handler: T) => T`, would
// infer it for `T` from the type it is expected to return.
export function defineHandler(...args: [...Array<RouteMiddleware>, undefined]): never;
// Middleware keeps a typed leaf's validators and output (e.g. withValidator).
// Keep this overload before the ones below, which would take the leaf for a
// loader and lose its output type.
export function defineHandler<V extends ValidatorSlots, R>(
  ...args: [RouteMiddleware, ...Array<RouteMiddleware>, TypedHandler<V, R>]
): TypedHandler<V, R>;
// The middleware type parameters come after `R` and have defaults, so
// `defineHandler<Props>(middleware, handler)` names only the loader data. Each
// middleware is inferred as a whole, so a conditional one keeps its branches.
// The `F` overloads take loaders that LoaderFn cannot infer, such as
// `cond ? loadA() : loadB()`.
export function defineHandler<R, M1 extends RouteMiddleware = RouteMiddleware>(
  firstMiddleware: M1,
  handler: LoaderFn<R, HandlerContext<[M1]>>,
): LoaderHandler<R>;
export function defineHandler<
  F extends (c: HandlerContext<[M1]>) => unknown,
  M1 extends RouteMiddleware = RouteMiddleware,
>(firstMiddleware: M1, handler: F): LoaderHandler<ReturnType<F>>;
export function defineHandler<
  R,
  M1 extends RouteMiddleware = RouteMiddleware,
  M2 extends RouteMiddleware = RouteMiddleware,
>(
  firstMiddleware: M1,
  secondMiddleware: M2,
  handler: LoaderFn<R, HandlerContext<[M1, M2]>>,
): LoaderHandler<R>;
export function defineHandler<
  F extends (c: HandlerContext<[M1, M2]>) => unknown,
  M1 extends RouteMiddleware = RouteMiddleware,
  M2 extends RouteMiddleware = RouteMiddleware,
>(firstMiddleware: M1, secondMiddleware: M2, handler: F): LoaderHandler<ReturnType<F>>;
export function defineHandler<
  R,
  M1 extends RouteMiddleware = RouteMiddleware,
  M2 extends RouteMiddleware = RouteMiddleware,
  M3 extends RouteMiddleware = RouteMiddleware,
>(
  firstMiddleware: M1,
  secondMiddleware: M2,
  thirdMiddleware: M3,
  handler: LoaderFn<R, HandlerContext<[M1, M2, M3]>>,
): LoaderHandler<R>;
export function defineHandler<
  F extends (c: HandlerContext<[M1, M2, M3]>) => unknown,
  M1 extends RouteMiddleware = RouteMiddleware,
  M2 extends RouteMiddleware = RouteMiddleware,
  M3 extends RouteMiddleware = RouteMiddleware,
>(
  firstMiddleware: M1,
  secondMiddleware: M2,
  thirdMiddleware: M3,
  handler: F,
): LoaderHandler<ReturnType<F>>;
export function defineHandler<
  R,
  M1 extends RouteMiddleware = RouteMiddleware,
  M2 extends RouteMiddleware = RouteMiddleware,
  M3 extends RouteMiddleware = RouteMiddleware,
  M4 extends RouteMiddleware = RouteMiddleware,
>(
  firstMiddleware: M1,
  secondMiddleware: M2,
  thirdMiddleware: M3,
  fourthMiddleware: M4,
  handler: LoaderFn<R, HandlerContext<[M1, M2, M3, M4]>>,
): LoaderHandler<R>;
export function defineHandler<
  F extends (c: HandlerContext<[M1, M2, M3, M4]>) => unknown,
  M1 extends RouteMiddleware = RouteMiddleware,
  M2 extends RouteMiddleware = RouteMiddleware,
  M3 extends RouteMiddleware = RouteMiddleware,
  M4 extends RouteMiddleware = RouteMiddleware,
>(
  firstMiddleware: M1,
  secondMiddleware: M2,
  thirdMiddleware: M3,
  fourthMiddleware: M4,
  handler: F,
): LoaderHandler<ReturnType<F>>;
export function defineHandler<
  R,
  M1 extends RouteMiddleware = RouteMiddleware,
  M2 extends RouteMiddleware = RouteMiddleware,
  M3 extends RouteMiddleware = RouteMiddleware,
  M4 extends RouteMiddleware = RouteMiddleware,
  M5 extends RouteMiddleware = RouteMiddleware,
>(
  firstMiddleware: M1,
  secondMiddleware: M2,
  thirdMiddleware: M3,
  fourthMiddleware: M4,
  fifthMiddleware: M5,
  handler: LoaderFn<R, HandlerContext<[M1, M2, M3, M4, M5]>>,
): LoaderHandler<R>;
export function defineHandler<
  F extends (c: HandlerContext<[M1, M2, M3, M4, M5]>) => unknown,
  M1 extends RouteMiddleware = RouteMiddleware,
  M2 extends RouteMiddleware = RouteMiddleware,
  M3 extends RouteMiddleware = RouteMiddleware,
  M4 extends RouteMiddleware = RouteMiddleware,
  M5 extends RouteMiddleware = RouteMiddleware,
>(
  firstMiddleware: M1,
  secondMiddleware: M2,
  thirdMiddleware: M3,
  fourthMiddleware: M4,
  fifthMiddleware: M5,
  handler: F,
): LoaderHandler<ReturnType<F>>;
export function defineHandler(
  ...args: Array<RouteMiddleware | HandlerFn | undefined>
): TypedHandler {
  if (args.length === 1) {
    return args[0] as TypedHandler;
  }
  const middlewares = args.slice(0, -1) as Array<RouteMiddleware>;
  const handler = args.at(-1) as HandlerFn;
  // Pages read the recorded composition to render inside the same chain.
  const composed = setHandlerComposition(
    async (c: CloudContext) =>
      executeComposedHandler(c, middlewares, async () => convertReturnValue(await handler(c))),
    middlewares,
    handler,
  );
  return composed as TypedHandler;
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

// What a middleware factory called in place is expected to return, as in
// `defineMiddleware(rateLimiter({ keyGenerator: (c) => ... }))`. No middleware
// returns a promise with `unmatchable`, so the overload that takes this type
// matches no middleware.
// The mark is on the returned promise and not on the function. A wrapper such
// as `<T extends Middleware>(middleware: T) => T` infers `T` from the type it
// is expected to return, and TypeScript compares an inline middleware with that
// `T` before it types the parameters: only a plain function type passes.
type ExpectedMiddleware = (
  c: CloudContext,
  next: Next,
) => ReturnType<RouteMiddleware> & { readonly unmatchable: never };

/**
 * Identity function that provides type inference for middleware.
 * At runtime it simply returns the function passed to it.
 */
// As in defineHandler(), TypeScript resolves a factory call against this
// overload first and reuses the result in the next one. The type parameter of
// that overload gives the factory no expected type, so its callbacks would lose
// CloudEnv. An argument that does match, such as one of type `any`, gets the
// type that other middleware get.
export function defineMiddleware(handler: ExpectedMiddleware): MiddlewareHandler<CloudEnv>;
// A Hono validator keeps what it validates, so defineHandler() still reads it,
// including what it replaces for a target an earlier validator checked. Other
// middleware are typed as `MiddlewareHandler<CloudEnv>`. The return type names
// `M` only inside MiddlewareValidated, so the type a call is expected to have,
// as in `app.use(defineMiddleware(...))`, does not infer `M`: inline
// middleware would get Hono's context instead of CloudContext.
export function defineMiddleware<M extends RouteMiddleware>(
  handler: M,
): true extends ValidatesTarget<MiddlewareValidated<M>>
  ? MiddlewareHandler<CloudEnv, string, { out: MiddlewareValidated<M> }>
  : MiddlewareHandler<CloudEnv>;
export function defineMiddleware(handler: RouteMiddleware): RouteMiddleware {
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

function resolveBasicAuthOption(value: BasicAuthOptionValue | undefined, fallback: string): string {
  if (value === undefined) {
    return fallback;
  }
  return typeof value === 'function' ? value() : value;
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

    const username = resolveBasicAuthOption(options.username, '');
    const password = resolveBasicAuthOption(options.password, '');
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
      const realm = resolveBasicAuthOption(options.realm, 'Restricted');
      const message = resolveBasicAuthOption(options.message, 'Authentication required');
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

export type { ValidatorSlots, HandlerInput } from './validator.ts';
export { ValidationError } from '../../pages/validation-error.ts';
export { defer } from '../../pages/defer.ts';
export type { Deferred, InferProps } from '../../pages/defer.ts';

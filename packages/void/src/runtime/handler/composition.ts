import type { StandardSchemaV1 } from '../../standard-schema.ts';
import { answerFromPageStore, asksPageStore } from '../routing/page-store.ts';
// Internal: not part of the package exports. `defineHandler(middleware..., leaf)`
// records its middleware and leaf here so page loaders and actions can build the
// page response inside the middleware chain, as route handlers do.
import type { CloudContext } from './index.ts';

type Middleware = (c: CloudContext, next: () => Promise<void>) => unknown;
export type LoaderValidationOptions = {
  queryUrl?: string;
  onQuery?: (schema: StandardSchemaV1, value: unknown) => void;
};
export type HandlerLeaf = (c: CloudContext, validation?: LoaderValidationOptions) => unknown;

export type HandlerComposition = {
  middlewares: Array<Middleware>;
  leaf: HandlerLeaf;
  /** The parts before flattening, and the handler they belong to, which a Proxy around it is not. */
  own: { handler: object; middlewares: Array<Middleware>; leaf: HandlerLeaf };
};

const compositionKey = '__voidHandlerComposition';
const ranMiddlewareKey = '__voidRanHandlerMiddleware';
const routedCompositionKey = '__voidRoutedComposition';

/** True once `defineHandler(middleware, handler)` middleware ran for this request. */
export function ranHandlerMiddleware(c: CloudContext): boolean {
  return c.get(ranMiddlewareKey as never) === true;
}

export function getHandlerComposition(handler: unknown): HandlerComposition | undefined {
  return (handler as { [compositionKey]?: HandlerComposition } | undefined)?.[compositionKey];
}

/** Record the composition; a nested composed leaf is flattened into one chain. */
export function setHandlerComposition<T extends object>(
  handler: T,
  middlewares: Array<Middleware>,
  leaf: HandlerLeaf,
  options?: { withValidation: true },
): T {
  const nested = getHandlerComposition(leaf);
  const own = { handler, middlewares, leaf };
  const composition = nested
    ? { middlewares: [...middlewares, ...nested.middlewares], leaf: nested.leaf, own }
    : { middlewares, leaf: options?.withValidation ? leaf : (c: CloudContext) => leaf(c), own };
  Object.defineProperty(handler, compositionKey, { value: composition });
  return handler;
}

/**
 * Run middleware on the current context around `endpoint`, the way Hono's
 * compose does: a Response returned by a middleware replaces `c.res`, the
 * endpoint's Response becomes `c.res`, and middleware can edit `c.res` after
 * `next()`. Returns the final `c.res`.
 */
export async function executeComposedHandler(
  c: CloudContext,
  middlewares: Array<Middleware>,
  endpoint: () => Promise<Response>,
): Promise<Response> {
  if (middlewares.length > 0) {
    c.set(ranMiddlewareKey as never, true as never);
  }
  let index = 0;
  const dispatch = async (): Promise<void> => {
    if (index < middlewares.length) {
      const response = await middlewares[index++](c, dispatch);
      if (response instanceof Response) {
        c.res = response;
      }
    } else {
      c.res = await endpoint();
    }
  };
  await dispatch();
  return c.res;
}

/**
 * `executeComposedHandler()` for the page or route that answers the request, whose last step can send a
 * stored copy instead.
 */
export function executeStorableHandler(
  c: CloudContext,
  middlewares: Array<Middleware>,
  endpoint: () => Promise<Response>,
): Promise<Response> {
  return executeComposedHandler(c, middlewares, () => answerFromPageStore(c, endpoint));
}

/**
 * Runs a page's or route's handler, with a stored copy of the page in place of its last step.
 * `defineHandler()` puts that step after the middleware it was given. Any other handler has none that
 * could run before a stored copy.
 */
export function runStorableHandler(
  c: CloudContext,
  handler: unknown,
  run: () => Promise<Response>,
): Promise<Response> {
  if (!asksPageStore(c)) {
    // Middleware that doesn't await `next()` answers only if nothing here waits longer.
    return run();
  }
  const composition = getHandlerComposition(handler);
  if (!composition?.middlewares.length) {
    return answerFromPageStore(c, run);
  }
  c.set(routedCompositionKey as never, composition as never);
  return run();
}

/**
 * Runs what `defineHandler(middleware..., handler)` returned. Only the handler of the route that answers
 * can send a stored copy: middleware can call others, and theirs is another response.
 */
export function executeDefinedHandler(
  c: CloudContext,
  composition: HandlerComposition | undefined,
  middlewares: Array<Middleware>,
  handler: unknown,
  endpoint: () => Promise<Response>,
): Promise<Response> {
  const isRouted = c.get(routedCompositionKey as never) === composition;
  const nested = getHandlerComposition(handler);
  if (isRouted && nested?.middlewares.length) {
    // Its middleware runs before a stored copy too.
    c.set(routedCompositionKey as never, nested as never);
    return executeComposedHandler(c, middlewares, endpoint);
  }
  return isRouted
    ? executeStorableHandler(c, middlewares, endpoint)
    : executeComposedHandler(c, middlewares, endpoint);
}

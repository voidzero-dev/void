import type { Context } from 'hono';
import { convertedResponses } from './converted-responses.ts';
import { convertReturnValue } from './response.ts';

type PageHandlerKind = 'loader' | 'action';

/**
 * The status `c` gave a converted response, by its body, which a header edit's copy keeps.
 * shortcut: `c.res.clone()` swaps the body, so a later copy isn't recognized; track copies if needed.
 */
const contextStatuses = new WeakMap<ReadableStream, number>();

const runningPageHandlers = new WeakMap<Context, PageHandlerKind>();

export interface ContextResponseInit {
  status: number;
  headers: Headers;
}

/**
 * The status and headers set on `c` with `c.status()` and `c.header()`.
 *
 * Hono's lazy `c.res` getter ignores the status from `c.status()`, and reading `c.res`
 * creates Hono's response, whose headers then override the ones a handler returns.
 * `c.newResponse(null)` reads both without creating it.
 * https://github.com/honojs/hono/blob/v4.13.17/src/context.ts#L403-L407
 * https://github.com/honojs/hono/blob/v4.13.17/src/context.ts#L652-L659
 */
export function contextResponseInit(c: Context): ContextResponseInit {
  const response = c.newResponse(null);
  return { status: response.status, headers: new Headers(response.headers) };
}

/** Runs a page's loader or action with its middleware, for `convertsPageProps()`. */
export async function withPageHandlerKind<T>(
  c: Context,
  kind: PageHandlerKind,
  run: () => Promise<T>,
): Promise<T> {
  const outer = runningPageHandlers.get(c);
  runningPageHandlers.set(c, kind);
  try {
    return await run();
  } finally {
    if (outer) {
      runningPageHandlers.set(c, outer);
    } else {
      runningPageHandlers.delete(c);
    }
  }
}

/**
 * On a page request, a converted value may become the page's props, also when app middleware
 * stores it for the loader. The page response takes its status from `c`. With that status on
 * the props too, a middleware header edit, which copies the response, makes them look like an
 * error response. Only an action's result is a response of its own.
 */
function convertsPageProps(c: Context): boolean {
  const kind = runningPageHandlers.get(c);
  return kind ? kind === 'loader' : c.isPageRequest?.() === true;
}

/** True when the response's status came from `c`, not from a response a handler built. */
export function hasContextStatus(response: Response): boolean {
  return response.body !== null && contextStatuses.get(response.body) === response.status;
}

/**
 * convertReturnValue() for a value a handler returned: the status and headers set on `c`
 * apply, as they do to `c.json()`, except for page props. null/undefined stay 204.
 */
export function convertHandlerResult(c: Context, value: unknown): Response {
  if (value instanceof Response || convertsPageProps(c)) {
    return convertReturnValue(value);
  }
  let response: Response;
  if (value === null || value === undefined) {
    // An explicit 204, because the status on `c` may be one Response rejects, such as 103.
    response = c.newResponse(null, 204);
    // Hono carries over the type of an earlier `c.res`, which describes a body this one lacks.
    response.headers.delete('Content-Type');
  } else {
    const converted = convertReturnValue(value);
    const { status, headers } = contextResponseInit(c);
    converted.headers.forEach((headerValue, name) => headers.set(name, headerValue));
    response = new Response(converted.body, { status, headers });
    if (response.body) {
      contextStatuses.set(response.body, status);
    }
  }
  convertedResponses.add(response);
  return response;
}

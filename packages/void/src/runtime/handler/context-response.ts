import type { Context } from 'hono';
import { convertedResponses } from './converted-responses.ts';
import { convertReturnValue } from './response.ts';

/** The values converted on a page request, by the body of their response, which a copy keeps. */
const pageValues = new WeakMap<ReadableStream, unknown>();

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

/**
 * convertReturnValue() for a value a handler returned: the status and headers set on `c`
 * apply, as they do to `c.json()`. null/undefined stay 204.
 *
 * Not on a page request, where the value may become the page's props, also when middleware
 * stores it for the loader. The page response takes its status from `c`. With that status on
 * the props too, a middleware header edit, which copies the response, makes them look like an
 * error response. A page action's own result gets them in applyContextToActionResult().
 */
export function convertHandlerResult(c: Context, value: unknown): Response {
  if (value instanceof Response) {
    return value;
  }
  if (c.isPageRequest?.()) {
    const response = convertReturnValue(value);
    if (response.body) {
      pageValues.set(response.body, value);
    }
    return response;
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
  }
  convertedResponses.add(response);
  return response;
}

/** The value a response was converted from on a page request, unless a copy lost its body. */
export function convertedPageValue(response: Response): unknown {
  return response.body ? pageValues.get(response.body) : undefined;
}

/**
 * A page action's converted result with the status and headers on `c`. A copy that isn't
 * recognized, such as one made after `clone()`, stays without them, as before they applied.
 */
export function applyContextToActionResult(c: Context, result: Response): Response {
  const body = result.body;
  if (!body || !pageValues.has(body) || result.bodyUsed || body.locked) {
    return result;
  }
  const init = contextResponseInit(c);
  const headers = new Headers(result.headers);
  let changed = init.status !== result.status;
  init.headers.forEach((value, name) => {
    if (!result.headers.has(name)) {
      headers.append(name, value);
      changed = true;
    }
  });
  if (!changed) {
    return result;
  }
  const response = new Response(body, { status: init.status, headers });
  // Once finalized, Hono sends `c.res` and ignores what a handler without middleware returns.
  if (c.finalized && c.res.body === body) {
    c.res = response;
    return c.res;
  }
  return response;
}

import type { Context } from 'hono';
import { convertedResponses } from './converted-responses.ts';
import { convertReturnValue, isConvertedResponse } from './response.ts';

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
  }
  convertedResponses.add(response);
  return response;
}

/**
 * A page action's converted result with the status and headers on `c`. Only the Response
 * that the conversion made: a copy, which Hono makes for `c.header()` and an action can
 * make with `new Response(result.body, init)`, stays as it is, as before they applied.
 * So does the result when the status on `c` can't carry its body.
 */
export function applyContextToActionResult(c: Context, result: Response): Response {
  const body = result.body;
  if (!body || !isConvertedResponse(result) || result.bodyUsed || body.locked) {
    return result;
  }
  let response: Response;
  try {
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
    response = new Response(body, { status: init.status, headers });
  } catch {
    // The status on `c` is one Response rejects for a body, such as 204 or 103.
    return result;
  }
  // Once finalized, Hono sends `c.res` and ignores what a handler without middleware returns.
  if (c.finalized && c.res === result) {
    c.res = response;
    return c.res;
  }
  return response;
}

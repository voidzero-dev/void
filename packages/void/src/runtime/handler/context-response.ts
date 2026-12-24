import type { Context } from 'hono';
import { convertedResponses } from './converted-responses.ts';
import { convertReturnValue } from './response.ts';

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
 */
export function convertHandlerResult(c: Context, value: unknown): Response {
  if (value instanceof Response) {
    return value;
  }
  let response: Response;
  if (value === null || value === undefined) {
    // An explicit 204, because the status on `c` may be one Response rejects, such as 103.
    response = c.newResponse(null, 204);
  } else {
    const converted = convertReturnValue(value);
    const { status, headers } = contextResponseInit(c);
    converted.headers.forEach((headerValue, name) => headers.set(name, headerValue));
    response = new Response(converted.body, { status, headers });
  }
  convertedResponses.add(response);
  return response;
}

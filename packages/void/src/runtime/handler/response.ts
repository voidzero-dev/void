import type { Context } from 'hono';
import { contextResponseInit } from './context-response.ts';

/**
 * Tracks responses created by convertReturnValue (as opposed to responses
 * explicitly constructed by user code). Used by handlePageGet to decide
 * whether a Response should be passed through or unwrapped as page props.
 */
const convertedResponses = new WeakSet<Response>();

/** Returns true if the value is a Response that was created by convertReturnValue. */
export function isConvertedResponse(value: unknown): boolean {
  return value instanceof Response && convertedResponses.has(value);
}

/**
 * Convert a handler's return value to a Web Response.
 *
 * - Response → passthrough
 * - null/undefined → 204 No Content
 * - string → text/html
 * - object/array → JSON
 *
 * With `c`, a status and headers set with `c.status()` and `c.header()` apply, as they
 * do to `c.json()`. null/undefined stay 204.
 */
export function convertReturnValue(value: unknown, c?: Context): Response {
  if (value instanceof Response) {
    return value;
  }

  let response: Response;
  if (value === null || value === undefined) {
    response = new Response(null, { status: 204 });
  } else if (typeof value === 'string') {
    response = new Response(value, {
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  } else {
    // object, array, number, boolean → JSON
    response = Response.json(value);
  }
  if (c) {
    const { status, headers } = contextResponseInit(c);
    response.headers.forEach((headerValue, name) => headers.set(name, headerValue));
    response = new Response(response.body, {
      status: response.status === 204 ? 204 : status,
      headers,
    });
  }
  convertedResponses.add(response);
  return response;
}

import type { Context } from 'hono';
import { watchResponse } from '../../pages/context-method.ts';

/** Whether the context still has the body of a file or page, and not a response that replaced it. */
export type FollowedBody = { isSent: boolean };

const compressedBodies = new WeakMap<ReadableStream, ReadableStream>();

/** Hono's `compress()` pipes a body through a `CompressionStream`, which keeps what it says. */
function followCompression(body: ReadableStream): void {
  // oxlint-disable-next-line typescript/unbound-method -- Call the original with its receiver.
  const { pipeThrough } = body;
  Object.defineProperty(body, 'pipeThrough', {
    configurable: true,
    writable: true,
    value(this: ReadableStream, ...args: Parameters<ReadableStream['pipeThrough']>) {
      const piped = pipeThrough.apply(this, args);
      if (args[0] instanceof CompressionStream) {
        compressedBodies.set(piped, body);
      }
      return piped;
    },
  });
}

const hasSameBody = (one: Response, other: Response): boolean =>
  one === other ||
  one.body === other.body ||
  (one.body !== null && compressedBodies.get(one.body) === other.body);

/**
 * Follows a response's body through the context. Only something that assigns `c.res` can replace it. A
 * header that is set later makes Hono build another response around the same bytes, and reading a
 * `clone()` gives the response another stream, so comparing either at the end would miss the body. A
 * 304 in its place says that the browser already has it.
 */
export function followBody(c: Context, response: Response): FollowedBody {
  const body: FollowedBody = { isSent: false };
  if (response.body) {
    followCompression(response.body);
  }
  watchResponse(c, (assigned, before) => {
    body.isSent =
      assigned !== undefined &&
      (hasSameBody(assigned, response) ||
        (body.isSent &&
          (assigned.status === 304 || (before !== undefined && hasSameBody(assigned, before)))));
  });
  return body;
}

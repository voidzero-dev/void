import type { Context } from 'hono';
import { watchResponse } from '../../pages/context-method.ts';

/** Whether the context still has the body of a file or page, and not a response that replaced it. */
export type FollowedBody = { isSent: boolean };

const compressedBodies = new WeakMap<ReadableStream, ReadableStream>();

/** Whether a body is a followed one that went through a `CompressionStream`. */
export const isCompressedBody = (body: ReadableStream): boolean => compressedBodies.has(body);

/**
 * Calls `act` with the stream that a body is piped into, as Hono's `compress()` does. Not for a body
 * that the app sealed or froze, which takes no hook.
 */
export function onPipeThrough(
  body: ReadableStream,
  act: (piped: ReadableStream, through: unknown) => void,
): void {
  if (!Object.isExtensible(body)) {
    return;
  }
  // oxlint-disable-next-line typescript/unbound-method -- Call the original with its receiver.
  const { pipeThrough } = body;
  Object.defineProperty(body, 'pipeThrough', {
    configurable: true,
    writable: true,
    value(this: ReadableStream, ...args: Parameters<ReadableStream['pipeThrough']>) {
      const piped = pipeThrough.apply(this, args);
      act(piped, args[0]);
      return piped;
    },
  });
}

/** Without a body, as for HEAD, nothing shows that two responses are of the same page. */
const hasSameBody = (one: Response, other: Response): boolean =>
  one === other ||
  (one.body !== null && (one.body === other.body || compressedBodies.get(one.body) === other.body));

/**
 * Follows a response's body through the context. Only something that assigns `c.res` can replace it. A
 * header that is set later makes Hono build another response around the same bytes, and reading a
 * `clone()` gives the response another stream, so comparing either at the end would miss the body. A
 * 304 in its place says that the browser already has it.
 */
export function followBody(c: Context, response: Response): FollowedBody {
  const body: FollowedBody = { isSent: false };
  const { body: original } = response;
  if (original) {
    onPipeThrough(original, (piped, through) => {
      // This one keeps what the body says.
      if (through instanceof CompressionStream) {
        compressedBodies.set(piped, original);
      }
    });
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

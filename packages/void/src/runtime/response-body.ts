import { AsyncLocalStorage } from 'node:async_hooks';
import { onWorkerd } from './request-local.ts';

/**
 * A body's length in bytes, if workerd knows it. workerd sends it as `Content-Length`, and has it
 * only as an undocumented property, made for `console.log()`. The documented ways don't work:
 * `Response.json()` sets no `Content-Length` header to read, and reading ahead to see whether the
 * body ends holds the headers back until a stream's first part is ready.
 */
function knownLength(body: ReadableStream<unknown>): unknown {
  const key = Object.getOwnPropertySymbols(ReadableStream.prototype).find(
    ({ description }) => description === 'length',
  );
  return key && Object.getOwnPropertyDescriptor(ReadableStream.prototype, key)?.get?.call(body);
}

/**
 * Reads `body` in parts. workerd's default is 4 KB, so there a byte stream gets a larger buffer to fill.
 * Elsewhere that read never ends if the source closes the stream without answering it.
 */
function readParts(body: ReadableStream<unknown>) {
  if (onWorkerd()) {
    try {
      const reader = body.getReader({ mode: 'byob' });
      return {
        read: () => reader.read(new Uint8Array(64 * 1024)),
        cancel: (reason: unknown) => reader.cancel(reason),
      };
    } catch {
      // Not a byte stream.
    }
  }
  const reader = body.getReader();
  return { read: () => reader.read(), cancel: (reason: unknown) => reader.cancel(reason) };
}

/**
 * `response` with its body read inside the current request, whoever reads it. A stream's `pull()` or
 * an async generator runs in the request of its reader, and would find another user there, or none.
 * `onEnd` runs once the body was read or cancelled or has failed, or now if there's none to wait for.
 *
 * A partial compressed file is the exception. It still runs in the request of its reader, because
 * workerd would try to decompress an incomplete stream on read.
 */
export function readBodyInRequest(response: Response, onEnd?: () => void): Response {
  const { body } = response;
  if (!body || response.webSocket) {
    onEnd?.();
    return response;
  }
  const encoding = response.headers.get('content-encoding');
  if (
    encoding &&
    encoding.toLowerCase() !== 'identity' &&
    (response.status === 206 || response.headers.has('content-range'))
  ) {
    onEnd?.();
    return response;
  }
  // A stream can have an expected length and still run user code in pull().
  const length = knownLength(body);
  // Not a pipe through a `TransformStream`. When the reader leaves, that calls the source's
  // `cancel()` outside the request, and an async generator's `finally` doesn't run.
  const inRequest = AsyncLocalStorage.snapshot();
  const parts = readParts(body);
  const kept = new ReadableStream(
    {
      ...(typeof length === 'bigint' || typeof length === 'number'
        ? { expectedLength: Number(length) }
        : {}),
      pull: (controller) =>
        inRequest(async () => {
          let part;
          try {
            part = await parts.read();
          } catch (error) {
            onEnd?.();
            throw error;
          }
          if (part.done) {
            controller.close();
            onEnd?.();
          } else {
            controller.enqueue(part.value);
          }
        }),
      cancel: (reason) => inRequest(() => parts.cancel(reason).finally(onEnd)),
    },
    { highWaterMark: 0 },
  );
  return new Response(kept, response);
}

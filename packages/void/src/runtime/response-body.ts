import { AsyncLocalStorage } from 'node:async_hooks';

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

/** Reads `body` in larger parts than workerd's default of 4 KB, if it's a byte stream. */
function readParts(body: ReadableStream<unknown>) {
  try {
    const reader = body.getReader({ mode: 'byob' });
    return {
      read: () => reader.read(new Uint8Array(64 * 1024)),
      cancel: (reason: unknown) => reader.cancel(reason),
    };
  } catch {
    const reader = body.getReader();
    return { read: () => reader.read(), cancel: (reason: unknown) => reader.cancel(reason) };
  }
}

/**
 * `response` with its body read inside the current request, whoever reads it. A stream's `pull()` or
 * an async generator runs in the request of its reader, and would find another user there, or none.
 *
 * Leaves partial compressed files untouched, because workerd would try to decompress an incomplete
 * stream on read.
 */
export function readBodyInRequest(response: Response): Response {
  const { body } = response;
  if (!body || response.webSocket) {
    return response;
  }
  const encoding = response.headers.get('content-encoding');
  if (
    encoding &&
    encoding.toLowerCase() !== 'identity' &&
    (response.status === 206 || response.headers.has('content-range'))
  ) {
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
          const { done, value } = await parts.read();
          if (done) {
            controller.close();
          } else {
            controller.enqueue(value);
          }
        }),
      cancel: (reason) => inRequest(() => parts.cancel(reason)),
    },
    { highWaterMark: 0 },
  );
  return new Response(kept, response);
}

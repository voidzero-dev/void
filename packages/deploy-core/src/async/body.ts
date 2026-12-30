import { within } from './deadline.ts';
import type { DeadlineLimit } from './deadline.ts';

/** A body read past its limit. `status` is the HTTP status to answer with. */
export class BodyTooLarge extends Error {
  readonly status = 413;
  constructor(readonly limit: number) {
    super(`The body is larger than ${limit} bytes.`);
    this.name = 'BodyTooLarge';
  }
}

/** A stream, or a Request or Response whose declared length is checked before reading. */
export type BodySource =
  | ReadableStream<Uint8Array>
  | Pick<Request | Response, 'body' | 'headers'>
  | null
  | undefined;

/** How much of a body {@link readBytes} reads, and for how long. */
export type BodyReadLimits = (
  | {
      /** Most bytes to read. One more rejects with {@link BodyTooLarge}. */
      limit: number;
      size?: undefined;
    }
  | {
      /**
       * The body's length when it is known up front, such as an R2 object's
       * `size`. The bytes go straight into one buffer of that length instead of
       * being collected and copied, so a read holds the body once. One more
       * byte rejects with {@link BodyTooLarge}; a body that ends short returns
       * the bytes it had.
       */
      size: number;
      limit?: undefined;
    }
) & {
  /** Stops the read: the stream is cancelled and the read rejects with its reason. */
  signal?: AbortSignal | undefined;
  /** How long to wait for each chunk. A stream that sends nothing for that long is cancelled. */
  idle?: DeadlineLimit | undefined;
};

function streamOf(source: BodySource): ReadableStream<Uint8Array> | null | undefined {
  return source instanceof ReadableStream ? source : source?.body;
}

/**
 * Hands each chunk of `stream` to `take` until the stream ends or `take`
 * returns false. Stopping, abort and errors all cancel the stream, so the
 * connection is released; in workerd a pending read does not stop for a
 * signal given elsewhere.
 */
async function drain(
  stream: ReadableStream<Uint8Array>,
  { signal, idle }: Pick<BodyReadLimits, 'signal' | 'idle'>,
  take: (chunk: Uint8Array) => boolean,
): Promise<void> {
  const reader = stream.getReader();
  const cancel = () => {
    void reader.cancel(signal?.reason).catch(() => {});
  };
  if (signal?.aborted) {
    cancel();
  } else {
    signal?.addEventListener('abort', cancel, { once: true });
  }
  try {
    for (;;) {
      const { done, value } = await (idle ? within(idle, () => reader.read()) : reader.read());
      signal?.throwIfAborted();
      if (done) {
        return;
      }
      if (!take(value)) {
        void reader.cancel().catch(() => {});
        return;
      }
    }
  } catch (error) {
    void reader.cancel(error).catch(() => {});
    // workerd rejects the pending read with a copy of the reason, not the reason itself.
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

/**
 * Reads a body to its end, up to `limit` (or exactly `size`) bytes. A Request
 * or Response that declares a longer `content-length` is rejected without
 * reading. Overflow, abort and errors all cancel the stream, so the connection
 * is released. A missing body reads as empty.
 */
export async function readBytes(source: BodySource, limits: BodyReadLimits): Promise<Uint8Array> {
  const { signal } = limits;
  const limit = limits.size === undefined ? limits.limit : limits.size;
  const stream = streamOf(source);
  if (!stream) {
    signal?.throwIfAborted();
    return new Uint8Array(0);
  }
  if (source && !(source instanceof ReadableStream)) {
    const declared = Number(source.headers.get('content-length') ?? Number.NaN);
    if (declared > limit) {
      void stream.cancel().catch(() => {});
      throw new BodyTooLarge(limit);
    }
  }
  if (limits.size !== undefined) {
    const bytes = new Uint8Array(limits.size);
    let offset = 0;
    await drain(stream, limits, (chunk) => {
      if (offset + chunk.byteLength > bytes.byteLength) {
        throw new BodyTooLarge(bytes.byteLength);
      }
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
      return true;
    });
    return offset === bytes.byteLength ? bytes : bytes.subarray(0, offset);
  }
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  await drain(stream, limits, (chunk) => {
    size += chunk.byteLength;
    if (size > limit) {
      throw new BodyTooLarge(limit);
    }
    chunks.push(chunk);
    return true;
  });
  if (chunks.length === 1) {
    return chunks[0];
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** {@link readBytes}, decoded as UTF-8. Invalid bytes become U+FFFD unless `fatal`. */
export async function readText(
  source: BodySource,
  limits: BodyReadLimits & { fatal?: boolean | undefined },
): Promise<string> {
  const bytes = await readBytes(source, limits);
  return new TextDecoder('utf-8', { fatal: limits.fatal ?? false }).decode(bytes);
}

/**
 * Up to the first `limit` bytes of a body, decoded as UTF-8, for a diagnostic
 * such as an error page. Once `limit` bytes arrive the rest is cancelled
 * unread, so a long body or one that stalls after the limit still yields its
 * start. Never rejects: a read that fails or that `signal` stops returns what
 * arrived before it. A declared `content-length` is not checked.
 */
export async function readTextPrefix(
  source: BodySource,
  limits: { limit: number; signal?: AbortSignal | undefined },
): Promise<string> {
  const { limit, signal } = limits;
  const stream = streamOf(source);
  const bytes = new Uint8Array(limit);
  let size = 0;
  if (stream) {
    try {
      await drain(stream, { signal }, (chunk) => {
        const taken = chunk.subarray(0, limit - size);
        bytes.set(taken, size);
        size += taken.byteLength;
        return size < limit;
      });
    } catch {
      // The diagnostic keeps what arrived before the failure or abort.
    }
  }
  return new TextDecoder().decode(bytes.subarray(0, size));
}

/**
 * {@link readText}, parsed as JSON and handed to `parse`, which checks the
 * shape and returns the domain value or throws.
 */
export async function readJson<T>(
  source: BodySource,
  limits: BodyReadLimits,
  parse: (value: unknown) => T,
): Promise<T> {
  return parse(JSON.parse(await readText(source, limits)));
}

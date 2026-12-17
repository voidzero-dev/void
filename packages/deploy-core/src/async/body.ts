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
export type BodyReadLimits = {
  /** Most bytes to read. One more rejects with {@link BodyTooLarge}. */
  limit: number;
  /** Stops the read: the stream is cancelled and the read rejects with its reason. */
  signal?: AbortSignal | undefined;
};

/**
 * Reads a body to its end, up to `limit` bytes. A Request or Response that
 * declares a longer `content-length` is rejected without reading. Overflow,
 * abort and errors all cancel the stream, so the connection is released; in
 * workerd a pending read does not stop for a signal given elsewhere. A missing
 * body reads as empty.
 */
export async function readBytes(source: BodySource, limits: BodyReadLimits): Promise<Uint8Array> {
  const { limit, signal } = limits;
  const stream = source instanceof ReadableStream ? source : source?.body;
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
  const reader = stream.getReader();
  const cancel = () => {
    void reader.cancel(signal?.reason).catch(() => {});
  };
  if (signal?.aborted) {
    cancel();
  } else {
    signal?.addEventListener('abort', cancel, { once: true });
  }
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) {
        break;
      }
      size += value.byteLength;
      if (size > limit) {
        throw new BodyTooLarge(limit);
      }
      chunks.push(value);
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

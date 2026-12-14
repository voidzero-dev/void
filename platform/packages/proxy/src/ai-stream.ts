// While the guard checks one delivery, collect the next burst. A waiting
// consumer gets the first available bytes immediately, even on a sparse SSE
// stream. Never wait for a block to fill or reuse the previous authorization.
export function aiDeliveryStream(source: ReadableStream<unknown>) {
  const reader = source.getReader();
  const pending: Array<Uint8Array> = [];
  let bytes = 0;
  let waiting = false;
  let reading = false;
  let cancelled = false;

  function flush(controller: ReadableStreamDefaultController<Uint8Array>) {
    if (pending.length === 1) {
      const [only] = pending;
      pending.length = 0;
      bytes = 0;
      controller.enqueue(only);
      return;
    }
    const batch = new Uint8Array(bytes);
    let offset = 0;
    for (const part of pending) {
      batch.set(part, offset);
      offset += part.byteLength;
    }
    pending.length = 0;
    bytes = 0;
    controller.enqueue(batch);
  }

  async function collect(controller: ReadableStreamDefaultController<Uint8Array>) {
    reading = true;
    try {
      // Bound both payload and fragment overhead. Stop reading until the next
      // pull once we have a batch, even if the client is stalled.
      while (bytes < 1024 * 1024 && pending.length < 256) {
        const { done, value } = await reader.read();
        if (cancelled) {
          return;
        }
        if (done) {
          if (pending.length) {
            flush(controller);
          }
          controller.close();
          return;
        }
        if (!(value instanceof Uint8Array)) {
          throw new TypeError('Expected AI response bytes');
        }
        if (waiting) {
          waiting = false;
          controller.enqueue(value);
        } else {
          pending.push(value);
          bytes += value.byteLength;
        }
      }
    } catch (error) {
      if (!cancelled) {
        controller.error(error);
        void reader.cancel(error).catch(() => {});
      }
    } finally {
      reading = false;
    }
  }

  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (pending.length) {
          flush(controller);
        } else {
          waiting = true;
        }
        if (!reading) {
          void collect(controller);
        }
      },
      cancel(reason) {
        cancelled = true;
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

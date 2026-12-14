const maxBatchBytes = 1024 * 1024;
const maxFragments = 256;

// While the guard checks one delivery, collect the next burst. Only pull()
// delivers bytes, so each batch goes through its own authorization check.
export function aiDeliveryStream(source: ReadableStream<unknown>) {
  const reader = source.getReader();
  const pending: Array<Uint8Array> = [];
  let bytes = 0;
  let inFlight: Promise<void> | undefined;
  let end: 'closed' | 'cancelled' | { error: unknown } | undefined;

  async function readOne() {
    try {
      const { done, value } = await reader.read();
      if (end === 'cancelled') {
        return;
      }
      if (done) {
        end = 'closed';
      } else if (value instanceof Uint8Array) {
        pending.push(value);
        bytes += value.byteLength;
      } else {
        throw new TypeError('Expected AI response bytes');
      }
    } catch (error) {
      end = { error };
      void reader.cancel(error).catch(() => {});
    }
  }

  async function collect() {
    while (!end && bytes < maxBatchBytes && pending.length < maxFragments) {
      inFlight = readOne();
      await inFlight;
    }
    inFlight = undefined;
  }

  function takeBatch() {
    // Only the last read can cross the threshold. Leave it for the next
    // delivery rather than copying it into an oversized allocation.
    const count = bytes > maxBatchBytes && pending.length > 1 ? pending.length - 1 : pending.length;
    if (count === 1) {
      const [only] = pending;
      pending.shift();
      bytes -= only.byteLength;
      return only;
    }
    const remaining = pending[count]?.byteLength ?? 0;
    const batch = new Uint8Array(bytes - remaining);
    let offset = 0;
    for (const part of pending.splice(0, count)) {
      batch.set(part, offset);
      offset += part.byteLength;
    }
    bytes = remaining;
    return batch;
  }

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        // Wait for at most one fragment, never for the batch to fill.
        if (!pending.length && !end) {
          await (inFlight ?? readOne());
        }
        // Both EOF and errors follow all previously read bytes.
        if (pending.length) {
          controller.enqueue(takeBatch());
          if (!inFlight) {
            void collect();
          }
        } else if (end === 'closed') {
          controller.close();
        } else if (end && end !== 'cancelled') {
          controller.error(end.error);
        }
      },
      cancel(reason) {
        end = 'cancelled';
        pending.length = 0;
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

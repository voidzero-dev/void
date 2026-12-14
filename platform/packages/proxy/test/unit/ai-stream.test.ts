import { describe, expect, it, vi } from 'vite-plus/test';
import { aiDeliveryStream } from '../../src/ai-stream.ts';
import { guardHumanStream } from '../../src/human-stream.ts';

describe('AI proxy delivery', () => {
  it('delivers sparse events without waiting for another event or EOF', async () => {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    const reader = aiDeliveryStream(readable).getReader();
    for (const byte of [1, 2, 3]) {
      const read = reader.read();
      await writer.write(Uint8Array.of(byte));
      expect((await read).value).toEqual(Uint8Array.of(byte));
    }
    await writer.close();
    expect((await reader.read()).done).toBe(true);
  });

  it('checks a buffered burst again and discards it on revocation', async () => {
    const cancel = vi.fn();
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(1));
        controller.enqueue(Uint8Array.of(2));
        controller.enqueue(Uint8Array.of(3));
      },
      cancel,
    });
    const validate = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const reader = guardHumanStream(aiDeliveryStream(source), validate).getReader();
    expect((await reader.read()).value).toEqual(Uint8Array.of(1));
    await expect(reader.read()).rejects.toThrow('revoked');
    expect(validate).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('bounds read-ahead while stalled, resumes in order and forwards cancellation', async () => {
    const cancel = vi.fn();
    let pulls = 0;
    const source = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          controller.enqueue(new Uint8Array(512 * 1024).fill(++pulls));
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    const reader = aiDeliveryStream(source).getReader();
    expect((await reader.read()).value?.[0]).toBe(1);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(pulls).toBe(3);
    const next = (await reader.read()).value;
    expect(next?.[0]).toBe(2);
    expect(next?.[512 * 1024]).toBe(3);
    await reader.cancel('disconnect');
    expect(cancel).toHaveBeenCalledWith('disconnect');
  });

  it.each([800, 2048])(
    'keeps a %i KiB fragment separate when merging it would exceed 1 MiB',
    async (size) => {
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      const writer = writable.getWriter();
      const reader = aiDeliveryStream(readable).getReader();
      const first = reader.read();
      await writer.write(Uint8Array.of(1));
      await first;

      // The guard is busy with the first delivery while these fragments arrive.
      const large = new Uint8Array(size * 1024).fill(4);
      await writer.write(new Uint8Array(400 * 1024).fill(2));
      await writer.write(new Uint8Array(400 * 1024).fill(3));
      await writer.write(large);
      await writer.close();

      const batch = (await reader.read()).value;
      expect(batch?.byteLength).toBe(800 * 1024);
      expect(batch?.[0]).toBe(2);
      expect(batch?.[400 * 1024]).toBe(3);
      expect((await reader.read()).value).toBe(large);
      expect((await reader.read()).done).toBe(true);
    },
  );

  it('authorizes buffered SSE bytes before surfacing a reset during the first check', async () => {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    const encoder = new TextEncoder();
    const reset = new Error('upstream reset');
    const validate = vi
      .fn(async () => true)
      .mockImplementationOnce(async () => {
        await writer.write(encoder.encode('lo"}\n\n'));
        await writer.write(encoder.encode('data: {"response":"world"}\n\n'));
        await writer.abort(reset);
        return true;
      });
    const reader = guardHumanStream(aiDeliveryStream(readable), validate).getReader();
    const decoder = new TextDecoder();
    const reading = reader.read();
    await writer.write(encoder.encode('data: {"response":"hel'));
    const first = decoder.decode((await reading).value);
    const rest = decoder.decode((await reader.read()).value);
    expect(first + rest).toBe('data: {"response":"hello"}\n\ndata: {"response":"world"}\n\n');
    expect(validate).toHaveBeenCalledTimes(2);
    await expect(reader.read()).rejects.toBe(reset);
  });

  it('propagates an upstream failure during read-ahead', async () => {
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('inference failed'));
      },
    });
    await expect(aiDeliveryStream(source).getReader().read()).rejects.toThrow('inference failed');
  });
});

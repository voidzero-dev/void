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

  it('propagates an upstream failure during read-ahead', async () => {
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('inference failed'));
      },
    });
    await expect(aiDeliveryStream(source).getReader().read()).rejects.toThrow('inference failed');
  });
});

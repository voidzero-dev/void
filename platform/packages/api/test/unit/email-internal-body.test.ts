import { describe, expect, it, onTestFinished, vi } from 'vite-plus/test';
import { EmailInternalBodyError, readBoundedInternalJson } from '../../src/email/internal-body.ts';

function post(body: BodyInit, headers: Record<string, string> = {}): Request {
  return new Request('https://api/internal/email/resolve-ingress', {
    method: 'POST',
    headers,
    body,
    duplex: 'half',
  } as RequestInit);
}

async function failure(request: Request): Promise<{ status: number; message: string }> {
  const error = await readBoundedInternalJson(request, 16).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(error).toBeInstanceOf(EmailInternalBodyError);
  const { status, message } = error as EmailInternalBodyError;
  return { status, message };
}

describe('readBoundedInternalJson', () => {
  it('reads a JSON object within the limit', async () => {
    await expect(readBoundedInternalJson(post('{"a":1}'), 16)).resolves.toEqual({ a: 1 });
  });

  it('refuses a body past the limit, declared or streamed', async () => {
    expect(await failure(post('{}', { 'content-length': '17' }))).toEqual({
      status: 413,
      message: 'The request body is too large.',
    });
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(10).fill(0x20));
      },
      cancel,
    });
    expect(await failure(post(stream))).toEqual({
      status: 413,
      message: 'The request body is too large.',
    });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('refuses invalid UTF-8, non-objects and a missing body', async () => {
    expect(await failure(post(new Uint8Array([0xff])))).toEqual({
      status: 400,
      message: 'The request body is not a JSON object.',
    });
    expect(await failure(post('[1]'))).toEqual({
      status: 400,
      message: 'The request body is not a JSON object.',
    });
    const empty = new Request('https://api/internal/email/resolve-ingress', { method: 'POST' });
    expect(await failure(empty)).toEqual({
      status: 400,
      message: 'The request body is not a JSON object.',
    });
  });

  it('times out a stalled body and cancels it without awaiting cancellation', async () => {
    vi.useFakeTimers();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), ms);
      return controller.signal;
    });
    onTestFinished(() => {
      timeout.mockRestore();
      vi.useRealTimers();
    });
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const stream = new ReadableStream<Uint8Array>({ cancel });
    const outcome = failure(post(stream));
    await vi.advanceTimersByTimeAsync(5000);
    expect(await outcome).toEqual({ status: 408, message: 'The request body timed out.' });
    expect(cancel).toHaveBeenCalledOnce();
  });
});

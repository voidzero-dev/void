import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vite-plus/test';
import { connectEventStream } from '../../src/runtime/sse/client.ts';
import {
  eventStream,
  formatSse,
  formatSseText,
  getLastEventId,
  SseStreamClosedError,
} from '../../src/runtime/sse/index.ts';
import type { SseStream } from '../../src/runtime/sse/index.ts';
import { MockEventSource } from '../helpers/mock-event-source.ts';

const decoder = new TextDecoder();
const originalEventSource = (globalThis as { EventSource?: unknown }).EventSource;

async function readResponseText(response: Response): Promise<string> {
  return await response.text();
}

describe('formatSse', () => {
  it('serializes id, event, retry, object data, and string data', () => {
    expect(
      formatSse({
        id: 'evt_1',
        event: 'post.update',
        retry: 1000,
        data: { id: '123', likes: 10 },
      }),
    ).toBe('id: evt_1\nevent: post.update\nretry: 1000\ndata: {"id":"123","likes":10}\n\n');

    expect(formatSse({ data: 'hello' })).toBe('data: hello\n\n');
  });

  it('splits multi-line data into multiple data fields', () => {
    expect(formatSse({ event: 'log', data: 'one\ntwo\r\nthree' })).toBe(
      'event: log\ndata: one\ndata: two\ndata: three\n\n',
    );
  });

  it('rejects invalid control fields, retry values, binary data, and circular objects', () => {
    expect(() => formatSse({ event: 'ok\ndata: injected' })).toThrow('event must not contain');
    expect(() => formatSse({ retry: 1.5 })).toThrow('retry must be a non-negative integer');
    expect(() => formatSse({ data: new Uint8Array([1]) })).toThrow('binary data is not supported');
    expect(() => formatSse({ data: new Blob(['hello']) })).toThrow('binary data is not supported');
    expect(() => formatSse({ data: new File(['hello'], 'hello.txt') })).toThrow(
      'binary data is not supported',
    );

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => formatSse({ data: circular })).toThrow('data must be JSON-serializable');
  });
});

describe('formatSseText', () => {
  it('formats already-serialized string data without JSON serialization', () => {
    expect(
      formatSseText({
        id: 'evt_1',
        event: 'post.update',
        data: '{"id":"123","likes":10}',
      }),
    ).toBe('id: evt_1\nevent: post.update\ndata: {"id":"123","likes":10}\n\n');
  });

  it('leaves out data set to undefined and keeps an empty string as a data line', () => {
    expect(formatSseText({ event: 'update', data: undefined })).toBe('event: update\n\n');
    expect(formatSseText({ event: 'update', data: '' })).toBe('event: update\ndata: \n\n');
  });

  it('uses the same control-field validation as formatSse', () => {
    expect(() => formatSseText({ id: 'bad\nid', data: 'hello' })).toThrow('id must not contain');
  });

  it('writes the same getter-backed control values it validates', () => {
    const getId = vi.fn<() => string | undefined>().mockReturnValueOnce('evt_1');
    const getEvent = vi.fn<() => string | undefined>().mockReturnValueOnce('update');
    const getRetry = vi.fn<() => number | undefined>().mockReturnValueOnce(0);

    expect(
      formatSseText({
        get id() {
          return getId();
        },
        get event() {
          return getEvent();
        },
        get retry() {
          return getRetry();
        },
      }),
    ).toBe('id: evt_1\nevent: update\nretry: 0\n\n');
  });
});

describe('eventStream', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('aborts pending writes without waiting for the client to read', async () => {
    const controller = new AbortController();
    let stream!: SseStream;
    let pending!: Promise<void>;
    const response = eventStream(
      (value) => {
        stream = value;
        pending = value.send({ data: 'unread' });
        return pending;
      },
      { signal: controller.signal, keepAlive: false },
    );
    await Promise.resolve();
    const rejected = expect(pending).rejects.toBeInstanceOf(SseStreamClosedError);
    controller.abort(new Error('cancelled'));
    await rejected;
    await stream.closed;
    expect(stream.signal.aborted).toBe(true);
    await expect(response.text()).rejects.toThrow('cancelled');
  });

  it('finishes a send that nobody reads once the stream closes, so start can clean up', async () => {
    let stream!: SseStream;
    const cleanedUp = vi.fn<() => void>();
    const response = eventStream(
      async (value) => {
        stream = value;
        try {
          await value.send({ data: 'unread' });
          await value.closed;
        } finally {
          cleanedUp();
        }
      },
      { keepAlive: false },
    );
    await Promise.resolve();
    void stream.close();
    await vi.waitFor(() => expect(cleanedUp).toHaveBeenCalledOnce());
    // The reader still gets it.
    expect(await readResponseText(response)).toBe('data: unread\n\n');
  });

  it('rejects a send that waits when the signal aborts, though the runtime never settles its write', async () => {
    // As in workerd, for a Durable Object whose caller left before its response was ready.
    const never = () => new Promise<void>(() => {});
    vi.stubGlobal(
      'TransformStream',
      class {
        readable = new ReadableStream();
        writable = {
          getWriter: () => ({ closed: never(), write: never, close: never, abort: never }),
        };
      },
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const controller = new AbortController();
    const ended = new Promise((_, reject) => {
      eventStream((stream) => stream.send({ data: 'unread' }).catch(reject), {
        keepAlive: false,
        signal: controller.signal,
      });
    });
    await Promise.resolve();
    controller.abort();
    await expect(ended).rejects.toBeInstanceOf(SseStreamClosedError);
  });

  it('finishes the sends an app awaits after closing, all of them delivered', async () => {
    const saved = vi.fn<() => void>();
    const response = eventStream(
      async (stream) => {
        const sends = [1, 2, 3].map((data) => stream.send({ data }));
        await stream.close();
        await Promise.all(sends);
        saved();
      },
      { keepAlive: false },
    );
    expect(await readResponseText(response)).toBe('data: 1\n\ndata: 2\n\ndata: 3\n\n');
    await vi.waitFor(() => expect(saved).toHaveBeenCalledOnce());
  });

  it('rejects the sends that wait when the reader cancels', async () => {
    let sends!: Array<Promise<void>>;
    const response = eventStream(
      async (stream) => {
        sends = [1, 2].map((data) => stream.send({ data }));
        await stream.closed;
      },
      { keepAlive: false },
    );
    await Promise.resolve();
    const settled = Promise.allSettled(sends);
    await response.body!.cancel();
    expect((await settled).map((result) => result.status)).toEqual(['rejected', 'rejected']);
  });

  it('finishes the send that was read just before an abort, and rejects the one after it', async () => {
    const controller = new AbortController();
    let sends!: Array<Promise<void>>;
    const response = eventStream(
      async (stream) => {
        sends = [1, 2].map((data) => stream.send({ data }));
        await stream.closed;
      },
      { signal: controller.signal, keepAlive: false },
    );
    const { value } = await response.body!.getReader().read();
    controller.abort();
    expect(decoder.decode(value)).toBe('data: 1\n\n');
    const results = await Promise.allSettled(sends);
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected']);
  });

  it.each(['stream.close()', 'start returning'])(
    'rejects the sends the reader threw away just before %s',
    async (ending) => {
      let stream!: SseStream;
      let sends!: Array<Promise<void>>;
      let finish!: () => void;
      const response = eventStream(
        async (value) => {
          stream = value;
          sends = [1, 2].map((data) => value.send({ data }));
          await new Promise<void>((resolve) => {
            finish = resolve;
          });
        },
        { keepAlive: false },
      );
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
      const settled = Promise.allSettled(sends);
      void response.body!.cancel();
      if (ending === 'stream.close()') {
        void stream.close();
      }
      finish();
      expect((await settled).map((result) => result.status)).toEqual(['rejected', 'rejected']);
    },
  );

  it('logs an app error thrown after the close, without cutting off the reader', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    const failure = new Error('import failed');
    const closeThenThrow = (error: (stream: SseStream) => unknown) =>
      eventStream(
        async (stream) => {
          void stream.send({ data: 'sent' });
          void stream.close();
          await stream.closed;
          throw error(stream);
        },
        { keepAlive: false },
      );
    // Work the app stopped with `stream.signal`, and a late send, are no errors of its own.
    const quiet = [
      closeThenThrow((stream) => stream.signal.reason),
      // workerd's `fetch` and Node's `timers/promises` reject with an error of their own.
      closeThenThrow(() => new DOMException('The operation was aborted', 'AbortError')),
      closeThenThrow(() => new SseStreamClosedError()),
    ];
    const failed = closeThenThrow(() => failure);
    for (const response of [...quiet, failed]) {
      expect(await readResponseText(response)).toBe('data: sent\n\n');
    }
    expect(logged.mock.calls).toEqual([[expect.any(String), failure]]);
  });

  it('adds no listener for each send that waits', async () => {
    // Node checks every listener a signal has on each add, so one per send blocked the server.
    const added = vi.spyOn(EventTarget.prototype, 'addEventListener');
    onTestFinished(() => added.mockRestore());
    const response = eventStream(
      (stream) => {
        for (let index = 0; index < 30_000; index++) {
          void stream.send({ data: index });
        }
      },
      { keepAlive: false },
    );
    const text = await readResponseText(response);
    expect(text.endsWith('data: 29999\n\n')).toBe(true);
    expect(added.mock.calls.length).toBeLessThan(10);
  });

  it('sends an event without a data line for data set to undefined', async () => {
    expect(formatSse({ event: 'update', data: undefined })).toBe('event: update\n\n');
    const response = eventStream((stream) => stream.send({ event: 'update', data: undefined }), {
      keepAlive: false,
    });
    expect(await readResponseText(response)).toBe('event: update\n\n');
  });

  it('returns SSE headers and closes finite streams when start returns', async () => {
    const response = eventStream(
      async (stream) => {
        await stream.comment('connected');
        await stream.send({ event: 'ready', data: { ok: true } });
      },
      { keepAlive: false },
    );

    expect(response.headers.get('Content-Type')).toBe('text/event-stream; charset=utf-8');
    expect(response.headers.get('Cache-Control')).toBe('no-cache, no-transform');
    expect(response.headers.get('X-Accel-Buffering')).toBe('no');
    expect(await readResponseText(response)).toBe(
      ': connected\n\nevent: ready\ndata: {"ok":true}\n\n',
    );
  });

  it('emits keepalives by default and disables them with keepAlive false', async () => {
    vi.useFakeTimers();

    const response = eventStream((stream) => stream.closed, {
      keepAlive: { intervalMs: 10, comment: 'ping' },
    });
    const reader = response.body!.getReader();

    await vi.advanceTimersByTimeAsync(10);
    const chunk = await reader.read();
    expect(decoder.decode(chunk.value)).toBe(': ping\n\n');
    await reader.cancel();

    const disabled = eventStream(
      async (stream) => {
        await stream.send({ data: 'done' });
      },
      { keepAlive: false },
    );
    expect(await readResponseText(disabled)).toBe('data: done\n\n');
  });

  it('resolves closed on cancellation and rejects writes after close', async () => {
    let captured: SseStream | undefined;
    const response = eventStream((stream) => {
      captured = stream;
      return stream.closed;
    });
    await Promise.resolve();

    const reader = response.body!.getReader();
    await reader.cancel();
    await expect(captured!.closed).resolves.toBeUndefined();
    await expect(captured!.send({ data: 'late' })).rejects.toBeInstanceOf(SseStreamClosedError);
  });

  it('does not swallow send validation errors', async () => {
    let sendError: unknown;
    await readResponseText(
      eventStream(
        async (stream) => {
          try {
            await stream.send({ id: 'bad\nid', data: 'nope' });
          } catch (error) {
            sendError = error;
          }
        },
        { keepAlive: false },
      ),
    );

    expect(sendError).toBeInstanceOf(Error);
    expect((sendError as Error).message).toContain('id must not contain');
  });
});

describe('getLastEventId', () => {
  it('reads the Last-Event-ID header', () => {
    expect(
      getLastEventId(
        new Request('https://void.test/events', { headers: { 'Last-Event-ID': '42' } }),
      ),
    ).toBe('42');
  });
});

describe('connectEventStream', () => {
  beforeEach(() => {
    MockEventSource.instances = [];
    vi.stubGlobal('EventSource', MockEventSource);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    (globalThis as { EventSource?: unknown }).EventSource = originalEventSource;
  });

  it('parses JSON events and unregisters listeners', () => {
    const stream = connectEventStream<{ ready: { ok: boolean } }>('/events', {
      withCredentials: true,
    });
    const source = MockEventSource.instances[0];
    const handler = vi.fn();
    const off = stream.on('ready', handler);

    expect(source.url).toBe('/events');
    expect(source.options?.withCredentials).toBe(true);

    source.emit('ready', '{"ok":true}', 'evt_1');
    expect(handler).toHaveBeenCalledWith({
      data: { ok: true },
      event: 'ready',
      id: 'evt_1',
      raw: { data: '{"ok":true}', lastEventId: 'evt_1' },
    });

    off();
    source.emit('ready', '{"ok":false}', 'evt_2');
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('supports text parsing, error listeners, and close', () => {
    const stream = connectEventStream('/events', { parse: 'text' });
    const source = MockEventSource.instances[0];
    const messageHandler = vi.fn();
    const errorHandler = vi.fn();

    stream.on('log', messageHandler);
    const offError = stream.onError(errorHandler);
    source.emit('log', 'hello');
    source.emit('error', { type: 'error' } as Event);
    offError();
    source.emit('error', { type: 'error' } as Event);
    stream.close();

    expect(messageHandler.mock.calls[0]?.[0].data).toBe('hello');
    expect(errorHandler).toHaveBeenCalledTimes(1);
    expect(source.closed).toBe(true);
  });
});

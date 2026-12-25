import { within } from '@void/deploy-core/async';

export type SseMessage = {
  data?: unknown;
  event?: string | undefined;
  id?: string | undefined;
  retry?: number | undefined;
};

export type SseTextMessage = Omit<SseMessage, 'data'> & {
  data?: string | undefined;
};

export type SseStream = {
  readonly signal: AbortSignal;
  readonly closed: Promise<void>;
  send(message: SseMessage): Promise<void>;
  comment(text?: string): Promise<void>;
  close(): Promise<void>;
};

export type SseKeepAliveOptions =
  | boolean
  | {
      intervalMs?: number | undefined;
      comment?: string | undefined;
    };

export type EventStreamOptions = {
  headers?: HeadersInit | undefined;
  keepAlive?: SseKeepAliveOptions | undefined;
  signal?: AbortSignal | undefined;
};

type NormalizedKeepAlive = {
  intervalMs: number;
  comment: string;
};

const DEFAULT_KEEP_ALIVE_INTERVAL_MS = 15_000;
const DEFAULT_KEEP_ALIVE_COMMENT = 'keep-alive';

export class SseStreamClosedError extends Error {
  constructor(message = 'sse: stream is closed.') {
    super(message);
    this.name = 'SseStreamClosedError';
  }
}

export function formatSse(message: SseMessage): string {
  const textMessage: SseTextMessage = {
    event: message.event,
    id: message.id,
    retry: message.retry,
  };
  // `undefined` is the same as leaving `data` out, as in `formatSseText`.
  if (message.data !== undefined) {
    textMessage.data = serializeData(message.data);
  }
  return formatSseText(textMessage);
}

export function formatSseText(message: SseTextMessage): string {
  const lines: Array<string> = [];

  const id = message.id;
  if (id !== null && id !== undefined) {
    assertControlField('id', id);
    lines.push(`id: ${id}`);
  }

  const event = message.event;
  if (event !== null && event !== undefined) {
    assertControlField('event', event);
    lines.push(`event: ${event}`);
  }

  const retry = message.retry;
  if (retry !== null && retry !== undefined) {
    assertRetry(retry);
    lines.push(`retry: ${retry}`);
  }

  // `undefined` is the same as leaving `data` out. An empty string is still a data line.
  if (message.data !== undefined) {
    if (typeof message.data !== 'string') {
      throw new Error('sse: data must be a string.');
    }
    for (const line of splitLines(message.data)) {
      lines.push(`data: ${line}`);
    }
  }

  return `${lines.join('\n')}\n\n`;
}

export function getLastEventId(request: Request): string | null {
  return request.headers.get('Last-Event-ID');
}

export function eventStream(
  start: (stream: SseStream) => void | Promise<void>,
  options: EventStreamOptions = {},
): Response {
  const encoder = new TextEncoder();
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const signalController = new AbortController();
  const headers = buildSseHeaders(options.headers);
  const keepAlive = normalizeKeepAlive(options.keepAlive);
  let keepAliveTimer: ReturnType<typeof setInterval> | undefined;
  let closedOnce = false;
  let closeResolve: () => void;
  const closed = new Promise<void>((resolve) => {
    closeResolve = resolve;
  });

  const markClosed = (): void => {
    if (closedOnce) {
      return;
    }
    closedOnce = true;
    options.signal?.removeEventListener('abort', abort);
    if (!signalController.signal.aborted) {
      signalController.abort();
    }
    if (keepAliveTimer !== null && keepAliveTimer !== undefined) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = undefined;
    }
    closeResolve();
  };

  async function close(): Promise<void> {
    if (closedOnce) {
      return;
    }
    markClosed();
    await writer.close().catch(() => {});
  }

  async function fail(error: unknown): Promise<void> {
    // A stream that already closed may still have a reader catching up on what was sent.
    if (closedOnce) {
      return;
    }
    markClosed();
    await writer.abort(error).catch(() => {});
  }

  function abort(): void {
    void fail(options.signal?.reason ?? new SseStreamClosedError());
  }

  async function writeUntilClosed(text: string): Promise<void> {
    if (closedOnce) {
      throw new SseStreamClosedError();
    }
    try {
      // The runtime neither reads nor cancels a stream whose caller left before the response was
      // ready, so the write itself would wait for ever.
      await within(signalController.signal, () => writer.write(encoder.encode(text)));
    } catch {
      await close();
      throw new SseStreamClosedError();
    }
  }

  function write(text: string): Promise<void> {
    const written = writeUntilClosed(text);
    // A send nobody awaits may still be waiting for the reader when `start` returns.
    written.catch(() => {});
    return written;
  }

  const stream: SseStream = {
    signal: signalController.signal,
    closed,
    send(message) {
      return write(formatSse(message));
    },
    comment(text = '') {
      return write(formatComment(text));
    },
    close,
  };

  writer.closed.catch(() => {
    void close();
  });

  if (keepAlive) {
    keepAliveTimer = setInterval(() => {
      void stream.comment(keepAlive.comment).catch(() => close());
    }, keepAlive.intervalMs);
  }

  if (options.signal?.aborted) {
    abort();
  } else {
    options.signal?.addEventListener('abort', abort, { once: true });
  }

  queueMicrotask(() => {
    void (async () => {
      try {
        await start(stream);
        await close();
      } catch (error) {
        await fail(error);
      }
    })();
  });

  return new Response(readable, { headers });
}

function buildSseHeaders(headers: HeadersInit | undefined): Headers {
  const result = new Headers(headers);
  if (!result.has('Content-Type')) {
    result.set('Content-Type', 'text/event-stream; charset=utf-8');
  }
  if (!result.has('Cache-Control')) {
    result.set('Cache-Control', 'no-cache, no-transform');
  }
  if (!result.has('X-Accel-Buffering')) {
    result.set('X-Accel-Buffering', 'no');
  }
  return result;
}

function normalizeKeepAlive(
  keepAlive: SseKeepAliveOptions | undefined,
): NormalizedKeepAlive | null {
  if (keepAlive === false) {
    return null;
  }
  if (keepAlive === true || keepAlive === null || keepAlive === undefined) {
    return {
      intervalMs: DEFAULT_KEEP_ALIVE_INTERVAL_MS,
      comment: DEFAULT_KEEP_ALIVE_COMMENT,
    };
  }
  const intervalMs = keepAlive.intervalMs ?? DEFAULT_KEEP_ALIVE_INTERVAL_MS;
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new Error('sse: keepAlive.intervalMs must be a positive finite number.');
  }
  return {
    intervalMs,
    comment: keepAlive.comment ?? DEFAULT_KEEP_ALIVE_COMMENT,
  };
}

function formatComment(text: string): string {
  if (typeof text !== 'string') {
    throw new Error('sse: comment text must be a string.');
  }
  return `${splitLines(text)
    .map((line) => `: ${line}`)
    .join('\n')}\n\n`;
}

function assertControlField(name: 'event' | 'id', value: string): void {
  if (typeof value !== 'string') {
    throw new Error(`sse: ${name} must be a string.`);
  }
  if (hasControlFieldSeparator(value)) {
    throw new Error(`sse: ${name} must not contain CR, LF, or NUL characters.`);
  }
}

function hasControlFieldSeparator(value: string): boolean {
  return value.includes('\r') || value.includes('\n') || value.includes('\u0000');
}

function assertRetry(value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error('sse: retry must be a non-negative integer.');
  }
}

function isBinaryData(data: unknown): boolean {
  return (
    data instanceof ArrayBuffer ||
    ArrayBuffer.isView(data) ||
    (typeof Blob !== 'undefined' && data instanceof Blob)
  );
}

function serializeData(data: unknown): string {
  if (typeof data === 'string') {
    return data;
  }
  if (data === null) {
    return 'null';
  }
  if (typeof data === 'function' || typeof data === 'symbol') {
    return throwDataSerializationError(data);
  }
  if (isBinaryData(data)) {
    throw new Error('sse: binary data is not supported.');
  }
  try {
    const serialized = JSON.stringify(data);
    if (typeof serialized !== 'string') {
      return throwDataSerializationError(data);
    }
    return serialized;
  } catch (error) {
    throw new Error(
      `sse: data must be JSON-serializable. ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

function throwDataSerializationError(data: unknown): never {
  throw new Error(`sse: unsupported data value ${String(data)}.`);
}

function splitLines(value: string): Array<string> {
  return value.split(/\r\n|\r|\n/);
}

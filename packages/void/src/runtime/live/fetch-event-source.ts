import type { EventSourceConstructor, EventSourceLike } from './client-connection.ts';

/** Opens the stream at `url`. The response's body is read as Server-Sent Events. */
export type OpenEventStream = (url: string, init: RequestInit) => Promise<Response>;

/**
 * An `EventSource` over `open`, for runtimes without one, such as a Durable Object relaying
 * another app's stream through `callApp()`. Like the browser's, it dispatches `open`, each named
 * event with its `data`, and `error` when the stream fails or ends. It never reconnects itself:
 * the live client reopens it with its own backoff.
 */
export function fetchEventSource(open: OpenEventStream): EventSourceConstructor {
  return class FetchEventSource implements EventSourceLike {
    private readonly listeners = new Map<string, Set<(event: Event) => void>>();
    private readonly controller = new AbortController();

    constructor(url: string) {
      void this.read(url);
    }

    addEventListener(type: string, listener: (event: Event) => void): void {
      let listeners = this.listeners.get(type);
      if (!listeners) {
        listeners = new Set();
        this.listeners.set(type, listeners);
      }
      listeners.add(listener);
    }

    close(): void {
      this.controller.abort();
    }

    private async read(url: string): Promise<void> {
      const { signal } = this.controller;
      try {
        const response = await open(url, {
          headers: { accept: 'text/event-stream' },
          signal,
        });
        if (!response.ok || !response.body) {
          await response.body?.cancel();
          throw new Error(`live: the stream answered ${response.status}.`);
        }
        this.dispatch('open');
        for await (const message of readServerSentEvents(
          response.body as ReadableStream<Uint8Array>,
          signal,
        )) {
          this.dispatch(message.event, message.data);
        }
        throw new Error('live: the stream ended.');
      } catch (error) {
        if (!signal.aborted) {
          this.dispatch('error', undefined, error);
        }
      }
    }

    private dispatch(type: string, data?: string, error?: unknown): void {
      if (this.controller.signal.aborted) {
        return;
      }
      const event = Object.assign(new Event(type), { data, error });
      for (const listener of this.listeners.get(type) ?? []) {
        listener(event);
      }
    }
  };
}

/** The events in a `text/event-stream` body. Comments, `id` and `retry` fields are skipped. */
async function* readServerSentEvents(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<{ event: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener('abort', cancel, { once: true });
  let buffer = '';
  let event = '';
  let data: Array<string> = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        return;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (line === '') {
          if (data.length > 0) {
            yield { event: event || 'message', data: data.join('\n') };
          }
          event = '';
          data = [];
          continue;
        }
        const colon = line.indexOf(':');
        const field = colon === -1 ? line : line.slice(0, colon);
        const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'event') {
          event = value;
        } else if (field === 'data') {
          data.push(value);
        }
      }
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
}

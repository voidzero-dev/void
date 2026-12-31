/**
 * `testLiveApp()`: a stand-in for another app's `void/live` stream (record 0105), for the apps a
 * test calls. It speaks the stream's protocol, so the live client and the relay can subscribe to
 * it as to the real app, and its `publish()` reaches them.
 */
import type {
  LiveClientEvent,
  LiveControlOperationResult,
  LiveControlRequest,
  LiveControlResponse,
  LivePublishOptions,
  LiveReadyEvent,
} from '../runtime/live/index.ts';
import { missedEvents } from '../runtime/live/server-missed.ts';
import { formatSse } from '../runtime/sse/index.ts';

/** A stand-in app whose stream accepts every subscription. Pass it in `apps`. */
export type TestLiveApp = {
  (request: Request): Promise<Response>;
  /**
   * Sends `data` to every subscription to `topic`, as the other app's `live.publish()` would, and
   * returns how many subscriptions it reached.
   */
  publish(topic: string, data: unknown, options?: LivePublishOptions): number;
};

type OpenStream = {
  generation: number;
  subscriptions: Map<string, string>;
  write(event: string, data: unknown): void;
  close(): void;
};

const encoder = new TextEncoder();

/**
 * A stand-in for another app's `void/live` stream, at any path: `GET` opens a stream and `POST`
 * changes its subscriptions, as `live.connect(c)` and `live.control(c)` do. It accepts every
 * topic; test the other app's `onSubscribe` in that app's own tests.
 *
 * ```ts
 * const dashboard = testLiveApp();
 * const env = await createTestEnv({ apps: { dashboard } });
 * dashboard.publish('presence', { online: 3 });
 * ```
 */
export function testLiveApp(): TestLiveApp {
  const streams = new Map<string, OpenStream>();
  const generations = new Map<string, number>();
  const cursors = new Map<string, number>();
  const publishedAt = new Map<string, number>();
  const startedAt = Date.now();
  const epoch = crypto.randomUUID().slice(0, 8);
  const cursorOf = (topic: string) => `${epoch}:${cursors.get(topic) ?? 0}`;

  function connect(request: Request, connectionId: string): Response {
    streams.get(connectionId)?.close();
    const generation = (generations.get(connectionId) ?? 0) + 1;
    generations.set(connectionId, generation);
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let open = true;
    const stream: OpenStream = {
      generation,
      subscriptions: new Map(),
      write(event, data) {
        if (open) {
          controller.enqueue(encoder.encode(formatSse({ event, data })));
        }
      },
      close() {
        if (streams.get(connectionId) === stream) {
          streams.delete(connectionId);
        }
        if (open) {
          open = false;
          controller.close();
        }
      },
    };
    const body = new ReadableStream<Uint8Array>({
      start(start) {
        controller = start;
      },
      cancel() {
        open = false;
        stream.close();
      },
    });
    streams.set(connectionId, stream);
    request.signal.addEventListener('abort', () => stream.close(), { once: true });
    stream.write('ready', {
      maxOperationsPerControlRequest: 100,
      generation,
    } satisfies LiveReadyEvent);
    return new Response(body, {
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
    });
  }

  async function control(request: Request): Promise<Response> {
    const body = await request.json<LiveControlRequest>();
    const stream = streams.get(body.connectionId);
    if (!stream) {
      return refuse('CONNECTION_NOT_FOUND', 'live: connection is not open.', 404);
    }
    if (body.generation !== undefined && body.generation !== stream.generation) {
      return refuse(
        'CONNECTION_CLOSED',
        'live: the stream this request was sent for has closed.',
        409,
      );
    }
    const results = body.operations.map((operation): LiveControlOperationResult => {
      if (operation.kind === 'unsubscribe') {
        stream.subscriptions.delete(operation.id);
        return { ok: true, kind: 'unsubscribe', id: operation.id };
      }
      stream.subscriptions.set(operation.id, operation.topic);
      const cursor = cursorOf(operation.topic);
      const missed = missedEvents(operation, {
        cursor,
        startedAt,
        publishedAt: publishedAt.get(operation.topic) ?? -Infinity,
      });
      return {
        ok: true,
        kind: 'subscribe',
        id: operation.id,
        topic: operation.topic,
        cursor,
        ...(missed !== undefined && { missed }),
      };
    });
    return Response.json({
      accepted: true,
      connectionId: body.connectionId,
      results,
    } satisfies LiveControlResponse);
  }

  const app = async (request: Request): Promise<Response> => {
    if (request.method === 'GET') {
      const connectionId = new URL(request.url).searchParams.get('connectionId');
      return connectionId
        ? connect(request, connectionId)
        : refuse('BAD_REQUEST', 'live: invalid connectionId.', 400);
    }
    if (request.method === 'POST') {
      return control(request);
    }
    return new Response('Method Not Allowed', { status: 405 });
  };

  return Object.assign(app, {
    publish(topic: string, data: unknown, options: LivePublishOptions = {}): number {
      cursors.set(topic, (cursors.get(topic) ?? 0) + 1);
      publishedAt.set(topic, Date.now());
      const cursor = cursorOf(topic);
      let reached = 0;
      for (const stream of streams.values()) {
        for (const [subscriptionId, subscribed] of stream.subscriptions) {
          if (subscribed === topic) {
            stream.write('message', {
              subscriptionId,
              topic,
              ...(options.type !== undefined && { type: options.type }),
              ...(options.eventId !== undefined && { eventId: options.eventId }),
              cursor,
              data,
            } satisfies LiveClientEvent);
            reached++;
          }
        }
      }
      return reached;
    },
  });
}

function refuse(
  code: Extract<LiveControlResponse, { accepted: false }>['error']['code'],
  message: string,
  status: number,
): Response {
  return Response.json(
    { accepted: false, error: { code, message } } satisfies LiveControlResponse,
    { status },
  );
}

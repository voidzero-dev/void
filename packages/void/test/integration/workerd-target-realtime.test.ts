/**
 * WebSocket routes and live event streams of a `target: "workerd"` build. Each keeps a connection
 * open, and each runs in a Durable Object. The Worker entry of an app with server env values
 * exports the classes of both through `loadServerEnvFirst`, and the added `env.ts` makes this
 * build one of those.
 *
 * The same checks run against `workerd serve` and against `vp preview`, which passes a WebSocket
 * and a stream on to the workerd that it starts. `workerd-target-preview.test.ts` checks how the
 * preview does that.
 *
 * No other test runs the two on standalone workerd. After a workerd update, this file shows
 * whether they still work there.
 */
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground, StartedServer } from '../../../../test/integration-helpers.ts';
import {
  build,
  connectWebSocket,
  eventually,
  json,
  received,
  startWorkerd,
  write,
} from '../helpers/workerd-server.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');

/** The server env value, which `workerd serve` and the preview get under different names. */
const GREETING = 'hello from the environment';

const FILES: Record<string, string> = {
  'env.ts': `import { defineEnv, string } from 'void/env';

export default defineEnv({ GREETING: string() });
`,
  'routes/ws/room/[name].ws.ts': `import { literal, object, string, variant } from 'valibot';
import { env } from 'void/env';
import { defineRoom } from 'void/ws';

type State = { name?: string } | undefined;

export default defineRoom({
  messages: {
    client: variant('type', [
      object({ type: literal('name'), name: string() }),
      object({ type: literal('say'), text: string() }),
    ]),
    server: variant('type', [
      object({ type: literal('hello'), room: string(), greeting: string(), binding: string() }),
      object({ type: literal('said'), text: string(), by: string() }),
      object({ type: literal('announced'), text: string() }),
      object({ type: literal('left'), by: string() }),
    ]),
  },
  async onConnect(ctx) {
    await ctx.connection.send({
      type: 'hello',
      room: ctx.params.name,
      greeting: env.GREETING,
      binding: typeof (ctx.env as Record<string, unknown>).GREETING,
    });
  },
  async onMessage(ctx, event) {
    if (event.type === 'name') {
      ctx.connection.setState({ name: event.name });
      return;
    }
    const by = (ctx.connection.state as State)?.name ?? 'anonymous';
    await ctx.room.broadcast({ type: 'said', text: event.text, by });
  },
  async onClose(ctx) {
    const by = (ctx.connection.state as State)?.name ?? 'anonymous';
    await ctx.room.broadcast({ type: 'left', by });
  },
  onRequest(ctx) {
    return Response.json({ room: ctx.params.name });
  },
  actions: {
    async announce(ctx, text: string) {
      await ctx.room.broadcast({ type: 'announced', text });
      return { connections: Array.from(ctx.room.getConnections()).length };
    },
  },
});
`,
  'routes/api/announce/[name].ts': `import { defineHandler } from 'void';
import { getRoom } from 'void/ws/server';

export const POST = defineHandler(async (c) => {
  const room = getRoom('/ws/room/[name]', { params: { name: c.req.param('name') } });
  return room.actions.announce(c.req.query('text') ?? '');
});
`,
  'src/live.ts': `import { defineLiveStream } from 'void/live';

export const live = defineLiveStream({ id: 'app', allowAnonymousControl: true });
`,
  'routes/api/live.ts': `import { defineHandler } from 'void';
import { live } from '../../src/live.ts';

export const GET = defineHandler((c) => live.connect(c));
export const POST = defineHandler((c) => live.control(c));
`,
  'routes/api/live/publish.ts': `import { defineHandler } from 'void';
import { env } from 'void/env';
import { live } from '../../../src/live.ts';

export const POST = defineHandler(async (c) => {
  const { topic } = await c.req.json<{ topic: string }>();
  await live.publish(topic, { greeting: env.GREETING }, { type: 'updated', eventId: topic });
  return { published: topic };
});
`,
};

/** A client of a live event stream, with the text that the stream has sent so far. */
type Stream = { text: () => string; close: () => void };

async function openStream(base: string, connectionId: string): Promise<Stream> {
  const controller = new AbortController();
  const response = await fetch(`${base}/api/live?connectionId=${connectionId}`, {
    headers: { accept: 'text/event-stream' },
    signal: controller.signal,
  });
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  let text = '';
  void (async () => {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    try {
      for (let read = await reader.read(); !read.done; read = await reader.read()) {
        text += decoder.decode(read.value, { stream: true });
      }
    } catch {
      // The test closed the stream.
    }
  })();
  return { text: () => text, close: () => controller.abort() };
}

/** The events that a stream has sent so far, without its comments and its `ready` event. */
function events(stream: Stream): Array<unknown> {
  const prefix = 'event: message\ndata: ';
  // The text after the last blank line is an event that has not arrived in full.
  const frames = stream.text().split('\n\n').slice(0, -1);
  return frames.flatMap((frame) =>
    frame.startsWith(prefix) ? [JSON.parse(frame.slice(prefix.length)) as unknown] : [],
  );
}

describe('target workerd with WebSocket routes and live event streams', () => {
  let playground: IsolatedPlayground;

  beforeAll(async () => {
    playground = await createIsolatedPlayground(ROOT, 'playground/workerd-app');
    await Promise.all(
      Object.entries(FILES).map(([path, content]) => write(playground.root, path, content)),
    );
    const built = await build(playground.root);
    expect(built.status, built.output).toBe(0);
  });

  afterAll(async () => {
    await playground?.cleanup();
  });

  const servers: Array<[string, () => Promise<StartedServer>]> = [
    [
      'vp preview',
      () =>
        startServer(
          (port) => spawnFixtureServer(playground.root, 'preview', port, { GREETING }),
          30_000,
        ),
    ],
  ];
  // Windows has no SIGTERM, which is how workerd is asked to stop.
  if (process.platform !== 'win32') {
    servers.unshift([
      'workerd serve',
      () => startWorkerd(playground.root, { env: { WORKERD_SECRET_GREETING: GREETING } }),
    ]);
  }

  // One after the other: both keep the data of the app in `.void/workerd/.wrangler/`.
  describe.each(servers)('served by %s', (_title, start) => {
    let server: StartedServer;

    beforeAll(async () => {
      server = await start();
    });

    afterAll(async () => {
      if (server) {
        await killChild(server.child);
      }
    });

    it('connects the clients of a WebSocket route: its hooks, connection state, a room action and a server value', async () => {
      const url = `ws://127.0.0.1:${server.port}/ws/room/alpha`;
      const ada = await connectWebSocket(url);
      const bob = await connectWebSocket(url);
      try {
        // `onConnect`, with the server value from `void/env` and from the env of the hook.
        const hello = { type: 'hello', room: 'alpha', greeting: GREETING, binding: 'string' };
        expect(await received(ada, 1)).toEqual([hello]);
        expect(await received(bob, 1)).toEqual([hello]);

        // `onMessage`: the state of a connection, and a broadcast to the room.
        ada.socket.send(JSON.stringify({ type: 'name', name: 'Ada' }));
        ada.socket.send(JSON.stringify({ type: 'say', text: 'hi' }));
        const said = { type: 'said', text: 'hi', by: 'Ada' };
        expect(await received(ada, 2)).toEqual([hello, said]);
        expect(await received(bob, 2)).toEqual([hello, said]);

        // An action of the room, called from an API route through `getRoom()`.
        const announced = await fetch(`${server.base}/api/announce/alpha?text=soon`, {
          method: 'POST',
        });
        expect(await announced.json()).toEqual({ connections: 2 });
        expect((await received(bob, 3)).at(-1)).toEqual({ type: 'announced', text: 'soon' });

        // Another room gets none of this.
        const other = await connectWebSocket(`ws://127.0.0.1:${server.port}/ws/room/beta`);
        expect(await received(other, 1)).toEqual([{ ...hello, room: 'beta' }]);
        other.socket.close();

        // `onClose`, with the state of the connection that closed.
        ada.socket.close();
        expect((await received(bob, 4)).at(-1)).toEqual({ type: 'left', by: 'Ada' });
      } finally {
        ada.socket.close();
        bob.socket.close();
      }

      // `onRequest`: a request to the route that asks for no WebSocket.
      const plain = await fetch(`${server.base}/ws/room/alpha`);
      expect(plain.status).toBe(200);
      expect(await plain.json()).toEqual({ room: 'alpha' });
    });

    it('delivers an event of a live stream to the subscribers of its topic', async () => {
      const subscribed = crypto.randomUUID();
      const elsewhere = crypto.randomUUID();
      const streams = {
        news: await openStream(server.base, subscribed),
        other: await openStream(server.base, elsewhere),
      };
      try {
        for (const [connectionId, topic] of [
          [subscribed, 'news'],
          [elsewhere, 'other'],
        ]) {
          const control = await fetch(`${server.base}/api/live`, {
            method: 'POST',
            ...json({ connectionId, operations: [{ kind: 'subscribe', id: 'one', topic }] }),
          });
          expect(await control.json()).toMatchObject({
            accepted: true,
            results: [{ ok: true, kind: 'subscribe', id: 'one', topic }],
          });
        }

        const published = await fetch(`${server.base}/api/live/publish`, {
          method: 'POST',
          ...json({ topic: 'news' }),
        });
        expect(await published.json()).toEqual({ published: 'news' });

        const sent = await eventually(
          async () => events(streams.news),
          (list) => list.length > 0,
          5000,
        );
        expect(sent).toEqual([
          {
            subscriptionId: 'one',
            topic: 'news',
            type: 'updated',
            eventId: 'news',
            // The place in the topic from which a client resumes. Each run has another one.
            cursor: expect.any(String),
            data: { greeting: GREETING },
          },
        ]);
        // The stream of the other topic is open, and has no event.
        expect(streams.other.text()).toMatch(/^: connected\n\nevent: ready\n/);
        expect(events(streams.other)).toEqual([]);
      } finally {
        streams.news.close();
        streams.other.close();
        // The Worker learns that a client left when it next writes to its stream, which is a
        // comment every 15 seconds. Until then workerd has an open request, and waits for it
        // when it is asked to stop. An event for each topic is such a write.
        for (const topic of ['news', 'other']) {
          await fetch(`${server.base}/api/live/publish`, { method: 'POST', ...json({ topic }) });
        }
      }
    });
  });
});

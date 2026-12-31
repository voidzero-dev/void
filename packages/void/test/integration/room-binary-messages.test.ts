import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { spawnSync } from 'cross-spawn';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vite-plus/test';
import type { WebSocketRouteMap } from 'void/routes';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import { connect } from '../../src/runtime/ws/index.ts';
import type { VoidSocket, VoidSocketCloseEvent } from '../../src/runtime/ws/index.ts';

declare module 'void/routes' {
  interface WebSocketRouteMap {
    '/bytes/[room]': {
      params: { room: string };
      client: Uint8Array | { type: 'echo'; bytes: Array<number> };
      server: Uint8Array | { type: 'received'; bytes: Array<number> };
    };
    '/text-only/[room]': {
      params: { room: string };
      client: { type: 'ping' };
      server: { type: 'pong' };
    };
  }
}

const repository = join(import.meta.dirname, '../../../..');

const SCHEMA = `const schema = (accept) => ({
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: (value) => (accept(value) ? { value } : { issues: [{ message: 'rejected' }] }),
  },
});
const isObject = (value) => typeof value === 'object' && value !== null && !(value instanceof Uint8Array);
`;

// Bytes go to every other connection, and the sender hears back what the room received. A JSON
// message asks the room to send bytes back.
const BYTES_ROOM = `import { defineRoom } from 'void/ws';
${SCHEMA}
const message = schema((value) => value instanceof Uint8Array || isObject(value));
export default defineRoom({
  messages: { client: message, server: message },
  async onMessage(ctx, event) {
    if (event instanceof Uint8Array) {
      await ctx.room.broadcast(event, [ctx.connection.id]);
      await ctx.connection.send({ type: 'received', bytes: [...event] });
    } else {
      await ctx.connection.send(new Uint8Array(event.bytes));
    }
  },
});
`;

const TEXT_ONLY_ROOM = `import { defineRoom } from 'void/ws';
${SCHEMA}
const message = schema(isObject);
export default defineRoom({
  messages: { client: message, server: message },
  async onMessage(ctx) {
    await ctx.connection.send({ type: 'pong' });
  },
});
`;

describe.each(['dev', 'preview'] as const)('binary room messages in %s', (mode) => {
  let base = '';
  const cleanups: Array<() => unknown> = [];

  beforeAll(async () => {
    const fixture = await createIsolatedPlayground(repository, 'playground/ssr');
    cleanups.push(fixture.cleanup);
    const write = async (path: string, source: string) => {
      const file = join(fixture.root, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, source);
    };
    await write('routes/bytes/[room].ws.ts', BYTES_ROOM);
    await write('routes/text-only/[room].ws.ts', TEXT_ONLY_ROOM);
    if (mode === 'preview') {
      const build = spawnSync('vp', ['run', 'build'], {
        cwd: fixture.root,
        encoding: 'utf8',
        env: { ...process.env, VOID_INSPECTOR_PORT: 'false' },
      });
      expect(build.status, build.stderr || build.stdout).toBe(0);
    }
    const server = await startServer(
      (port) => spawnFixtureServer(fixture.root, mode, port),
      30_000,
    );
    cleanups.push(() => killChild(server.child));
    base = server.base;
  }, 180_000);

  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) {
      await cleanup();
    }
  });

  let rooms = 0;
  const options = (room: string) => ({ baseURL: base, params: { room }, reconnect: false });
  const openBytes = (room: string) => track(connect('/bytes/[room]', options(room)));
  const openTextOnly = (room: string) => track(connect('/text-only/[room]', options(room)));

  /** Waits for `socket` to open, and collects every message and close it hears. */
  async function track<P extends keyof WebSocketRouteMap & string>(socket: VoidSocket<P>) {
    onTestFinished(() => socket.close());
    const messages: Array<unknown> = [];
    socket.on('message', (message) => messages.push(message));
    const closes: Array<VoidSocketCloseEvent> = [];
    socket.on('close', (event) => closes.push(event));
    await vi.waitFor(() => expect(socket.status.state).toBe('open'), { timeout: 10_000 });
    return { socket, messages, closes };
  }

  it('delivers bytes to the room and back as bytes', async () => {
    const { socket, messages } = await openBytes(`${mode}-${++rooms}`);

    socket.send(new Uint8Array([0, 1, 254, 255]));
    socket.send({ type: 'echo', bytes: [9, 0, 200] });

    // Before, the room decoded bytes as UTF-8 JSON, and the client sent a Uint8Array as a JSON object.
    await vi.waitFor(() => expect(messages).toHaveLength(2), { timeout: 10_000 });
    expect(messages).toEqual([
      { type: 'received', bytes: [0, 1, 254, 255] },
      new Uint8Array([9, 0, 200]),
    ]);
  });

  it('broadcasts bytes to every connection except the excluded one', async () => {
    const room = `${mode}-${++rooms}`;
    const sender = await openBytes(room);
    const first = await openBytes(room);
    const second = await openBytes(room);

    sender.socket.send(new Uint8Array([7, 7, 7]));

    await vi.waitFor(() => expect(second.messages).toHaveLength(1), { timeout: 10_000 });
    await vi.waitFor(() => expect(sender.messages).toHaveLength(1), { timeout: 10_000 });
    expect(first.messages).toEqual([new Uint8Array([7, 7, 7])]);
    expect(second.messages).toEqual([new Uint8Array([7, 7, 7])]);
    expect(sender.messages).toEqual([{ type: 'received', bytes: [7, 7, 7] }]);
  });

  it('keeps text and binary messages in order on one connection', async () => {
    const { socket, messages } = await openBytes(`${mode}-${++rooms}`);

    socket.send({ type: 'echo', bytes: [1] });
    socket.send(new Uint8Array([2]));
    socket.send({ type: 'echo', bytes: [3] });
    socket.send(new Uint8Array([4]));

    await vi.waitFor(() => expect(messages).toHaveLength(4), { timeout: 10_000 });
    expect(messages).toEqual([
      new Uint8Array([1]),
      { type: 'received', bytes: [2] },
      new Uint8Array([3]),
      { type: 'received', bytes: [4] },
    ]);
  });

  it('closes a binary message with 1007 when the client schema does not accept bytes', async () => {
    const { socket, messages, closes } = await openTextOnly(`${mode}-${++rooms}`);

    // JSON text in a binary frame was decoded as a message before; now it is bytes.
    // @ts-expect-error The route's client schema has no Uint8Array.
    socket.send(new TextEncoder().encode('{"type":"ping"}'));

    await vi.waitFor(() => expect(closes).toHaveLength(1), { timeout: 10_000 });
    expect(closes[0]).toMatchObject({ code: 1007, reason: 'Invalid message' });
    expect(messages).toEqual([]);
  });
});

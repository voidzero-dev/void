import { expect, it, vi } from 'vite-plus/test';
import { defineRoom, defineWebSocket } from '../../src/runtime/ws/index.ts';
import type { WebSocketBaseContext } from '../../src/runtime/ws/index.ts';
import {
  createWebSocketDurableObject,
  createTombstoneDurableObject,
} from '../../src/runtime/ws/server.ts';
import type { StandardSchemaV1 } from '../../src/standard-schema.ts';
import { fakeWebSocketState } from '../helpers/websocket-state.ts';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

const schema: StandardSchemaV1 = {
  '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) },
};
const route = { pattern: '/chat', params: [], className: 'ChatWs', bindingName: 'CHAT_WS' };
const state = fakeWebSocketState();

function socket(readyState = 2) {
  const close = vi.fn();
  const webSocket = {
    readyState,
    close,
    deserializeAttachment: () => ({
      id: 'connection',
      roomId: 'room',
      params: { room: 'room' },
      user: null,
    }),
  } as unknown as WebSocket;
  return { webSocket, close };
}

function define(
  kind: 'room' | 'socket',
  definition: {
    messages: { client: StandardSchemaV1; server: StandardSchemaV1 };
    onClose: (
      context: WebSocketBaseContext,
      details?: { code: number; reason: string; wasClean: boolean },
    ) => void;
  },
) {
  return kind === 'room' ? defineRoom(definition) : defineWebSocket(definition);
}

it.each(['room', 'socket'] as const)(
  'completes the close handshake before invoking %s hooks',
  async (kind) => {
    const { webSocket, close } = socket();
    const onClose = vi.fn(
      (_context: unknown, details?: { code: number; reason: string; wasClean: boolean }) => {
        expect(close).toHaveBeenCalledWith(1000, 'done');
        expect(details).toEqual({ code: 1000, reason: 'done', wasClean: true });
      },
    );
    const DurableObject = createWebSocketDurableObject(
      define(kind, { messages: { client: schema, server: schema }, onClose }),
      route,
    );
    await new DurableObject(state, {}).webSocketClose(webSocket, 1000, 'done', true);
    expect(onClose).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  },
);

it('completes the handshake even when the user close hook rejects', async () => {
  const { webSocket, close } = socket();
  const error = new Error('close hook failed');
  const DurableObject = createWebSocketDurableObject(
    defineWebSocket({
      messages: { client: schema, server: schema },
      onClose: () => {
        throw error;
      },
    }),
    route,
  );
  await expect(
    new DurableObject(state, {}).webSocketClose(webSocket, 1000, 'done', true),
  ).rejects.toBe(error);
  expect(close).toHaveBeenCalledWith(1000, 'done');
});

it.each([1004, 1005, 1006, 1015])(
  'does not send reserved close code %i back to the peer',
  async (code) => {
    const { webSocket, close } = socket();
    const onClose = vi.fn();
    const DurableObject = createWebSocketDurableObject(
      defineWebSocket({
        messages: { client: schema, server: schema },
        onClose,
      }),
      route,
    );
    await new DurableObject(state, {}).webSocketClose(webSocket, code, '', false);
    expect(close).toHaveBeenCalledWith();
    expect(onClose).toHaveBeenCalledWith(expect.anything(), { code, reason: '', wasClean: false });
  },
);

it('does not close an already closed socket again and still invokes its hook', async () => {
  const { webSocket, close } = socket(3);
  const onClose = vi.fn();
  const DurableObject = createWebSocketDurableObject(
    defineWebSocket({
      messages: { client: schema, server: schema },
      onClose,
    }),
    route,
  );
  await new DurableObject(state, {}).webSocketClose(webSocket, 1006, '', false);
  expect(close).not.toHaveBeenCalled();
  expect(onClose).toHaveBeenCalledOnce();
});

it('also completes close handshakes for removed WebSocket routes', async () => {
  const { webSocket, close } = socket();
  const DurableObject = createTombstoneDurableObject('RemovedWs');
  await new DurableObject(state, {}).webSocketClose(webSocket, 1000, 'done', true);
  expect(close).toHaveBeenCalledWith(1000, 'done');
});

// workerd keeps a closing socket in getWebSockets(), and send() throws on it: readyState 3 for
// the socket in onClose, 2 for one the room closed itself.
it.each([3, 2])(
  'broadcasts from onClose to every other socket while a socket in readyState %i is still listed',
  async (readyState) => {
    const closing = roomSocket('closing', readyState);
    closing.send.mockImplementation(() => {
      throw new TypeError("Can't call WebSocket send() after close().");
    });
    const open = roomSocket('open', 1);
    const DurableObject = createWebSocketDurableObject(
      defineRoom({
        messages: { client: schema, server: schema },
        async onClose(ctx) {
          await ctx.room.broadcast({ type: 'left' });
        },
      }),
      route,
    );
    const roomState = fakeWebSocketState({
      getWebSockets: (tag) => (tag === undefined ? [closing.webSocket, open.webSocket] : []),
    });

    await new DurableObject(roomState, {}).webSocketClose(closing.webSocket, 1000, 'bye', true);

    expect(open.send.mock.calls).toEqual([['{"type":"left"}']]);
  },
);

// In dev, a client's close can be handled before the messages it sent ahead of it (readyState 2).
// workerd does the same when a connection breaks (3).
it.each([
  [2, undefined],
  [3, undefined],
  [2, { 'front-door': 'front-door' }],
  [3, { 'front-door': 'front-door' }],
])(
  'delivers the last messages of a client that left, in readyState %i with allowApps %o',
  async (readyState, apps) => {
    const onMessage = vi.fn();
    const DurableObject = createWebSocketDurableObject(
      defineRoom({ messages: { client: schema, server: schema }, onMessage }),
      { ...route, apps },
    );
    const roomState = fakeWebSocketState({
      storage: {
        setAlarm: async () => {},
        deleteAlarm: async () => {},
        deleteAll: async () => {},
        transaction: async () => {},
      } as unknown as DurableObjectStorage,
    });
    const room = new DurableObject(roomState, {});

    await room.webSocketMessage(roomSocket('left', readyState).webSocket, '"last"');

    expect(onMessage).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'last');
  },
);

function roomSocket(id: string, readyState: number) {
  const send = vi.fn<(message: string) => void>();
  const webSocket = {
    readyState,
    send,
    close: vi.fn(),
    deserializeAttachment: () => ({ id, roomId: 'room', params: {}, user: null }),
  } as unknown as WebSocket;
  return { webSocket, send };
}

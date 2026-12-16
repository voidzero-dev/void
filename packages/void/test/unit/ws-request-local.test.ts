import { expect, it, vi } from 'vite-plus/test';
import { getUser } from '../../src/runtime/auth/index.ts';
import type { AuthUser } from '../../src/runtime/auth/index.ts';
import { requestLocal } from '../../src/runtime/request-local.ts';
import { defineRoom } from '../../src/runtime/ws/index.ts';
import { createWebSocketDurableObject } from '../../src/runtime/ws/server.ts';
import type { StandardSchemaV1 } from '../../src/standard-schema.ts';
import { fakeWebSocketState } from '../helpers/websocket-state.ts';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

const schema: StandardSchemaV1 = {
  '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) },
};
const route = { pattern: '/chat', params: [], className: 'ChatWs', bindingName: 'CHAT_WS' };

it("runs each WebSocket message as its own request, signed in as the connection's user", async () => {
  const state = fakeWebSocketState();
  const user = { id: 'u1', name: 'Ada' } as AuthUser;
  const webSocket = {
    readyState: 1,
    close: vi.fn(),
    deserializeAttachment: () => ({ id: 'c1', roomId: 'room', params: {}, user }),
  } as unknown as WebSocket;

  const received = requestLocal<Array<string>>(() => []);
  const events: Array<string> = [];
  const DurableObject = createWebSocketDurableObject(
    defineRoom({
      messages: { client: schema, server: schema },
      async onMessage(_context, message) {
        received.get().push(String(message));
        await Promise.resolve();
        events.push(`${received.get().join(',')} as ${getUser()?.name}`);
      },
    }),
    route,
  );
  const room = new DurableObject(state, {});

  await room.webSocketMessage(webSocket, '"one"');
  await room.webSocketMessage(webSocket, '"two"');

  // Separate requests: the second message starts from a fresh local.
  expect(events).toEqual(['one as Ada', 'two as Ada']);
});

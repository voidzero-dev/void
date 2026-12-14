import { expect, it, vi } from 'vite-plus/test';
import { getUser } from '../../src/runtime/auth/index.ts';
import type { AuthUser } from '../../src/runtime/auth/index.ts';
import { afterResponse, requestLocal } from '../../src/runtime/request-local.ts';
import { defineRoom } from '../../src/runtime/ws/index.ts';
import { createWebSocketDurableObject } from '../../src/runtime/ws/server.ts';
import type { StandardSchemaV1 } from '../../src/standard-schema.ts';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

const schema: StandardSchemaV1 = {
  '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) },
};
const route = { pattern: '/chat', params: [], className: 'ChatWs', bindingName: 'CHAT_WS' };

it('runs each WebSocket message as its own request with afterResponse', async () => {
  const pending: Array<Promise<unknown>> = [];
  const state = {
    storage: {},
    getWebSockets: () => [],
    waitUntil: (promise: Promise<unknown>) => pending.push(promise),
  } as unknown as DurableObjectState;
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
        afterResponse(() => {
          events.push(`after ${received.get().join(',')} as ${getUser()?.name}`);
        });
        await Promise.resolve();
        events.push(`handled ${String(message)}`);
      },
    }),
    route,
  );
  const room = new DurableObject(state, {});

  await room.webSocketMessage(webSocket, '"one"');
  await Promise.all(pending);
  await room.webSocketMessage(webSocket, '"two"');
  await Promise.all(pending);

  expect(pending).toHaveLength(2);
  expect(events).toEqual(['handled one', 'after one as Ada', 'handled two', 'after two as Ada']);
});

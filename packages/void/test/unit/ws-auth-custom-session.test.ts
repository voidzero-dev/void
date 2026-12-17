import { memoryAdapter } from 'better-auth/adapters/memory';
import { customSession } from 'better-auth/plugins';
import { Hono } from 'hono';
import { expect, it, vi } from 'vite-plus/test';
import { createVoidAuthRuntime } from '../../src/runtime/auth/better-auth-shared.ts';
import type { VoidAuthRuntimeOptions } from '../../src/runtime/auth/better-auth-shared.ts';
import { getSession } from '../../src/runtime/auth/index.ts';
import { defineRoom } from '../../src/runtime/ws/index.ts';
import { createWebSocketDurableObject } from '../../src/runtime/ws/server.ts';
import type { StandardSchemaV1 } from '../../src/standard-schema.ts';
import { fakeWebSocketState } from '../helpers/websocket-state.ts';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    env: unknown;
    constructor(_state: unknown, env: unknown) {
      this.env = env;
    }
  },
}));

const env = { BETTER_AUTH_SECRET: 'local-test-secret-with-at-least-32-characters' };
const origin = 'https://app.test';
const schema: StandardSchemaV1 = {
  '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) },
};
const route = { pattern: '/chat', params: [], className: 'ChatWs', bindingName: 'CHAT_WS' };
const state = fakeWebSocketState();

it('passes a customSession with its own state field to the room', async () => {
  vi.stubGlobal(
    'WebSocketPair',
    class {
      0 = {};
      1 = {};
    },
  );
  const database = memoryAdapter({ user: [], session: [], account: [], verification: [] });
  const runtime = createVoidAuthRuntime('sqlite', async () => {});
  const options: VoidAuthRuntimeOptions = {
    dialect: 'sqlite',
    providers: null,
    userConfig: {
      plugins: [customSession(async ({ user, session }) => ({ user, session, state: 'active' }))],
    },
  };
  const app = new Hono();
  app.on(['GET', 'POST'], '/api/auth/*', (c) =>
    runtime.handleVoidAuthRequest(c, options, database),
  );
  const signUp = await app.request(
    `${origin}/api/auth/sign-up/email`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ name: 'Ada', email: 'ada@example.test', password: 'battery-staple' }),
    },
    env,
  );
  expect(signUp.status).toBe(200);
  const cookie = signUp.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');

  const DurableObject = createWebSocketDurableObject(
    defineRoom({
      messages: { client: schema, server: schema },
      onRequest: () => {
        const session = getSession() as { session: { id: string }; state?: string } | null;
        return Response.json({ id: session?.session.id ?? null, state: session?.state ?? null });
      },
    }),
    route,
    options,
    (request, requestEnv, authRuntime) =>
      runtime.resolveVoidAuthState(request, requestEnv, authRuntime, database),
  );
  const response = await new DurableObject(state, env).fetch(
    new Request(`${origin}/chat`, { headers: { cookie } }),
  );

  expect(await response.json()).toEqual({ id: expect.any(String), state: 'active' });
  vi.unstubAllGlobals();
});

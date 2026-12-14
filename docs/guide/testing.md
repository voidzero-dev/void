---
description: 'Run tests with Vitest and Vite+, use local D1, KV and R2 bindings, and test email with the built-in harnesses.'
outline: deep
---

# Testing

Void apps use [Vitest](https://vitest.dev/). With Vite+, run your tests with:

```sh
vp test
```

Import `it`, `expect`, and other test APIs from `vite-plus/test`. If you chose Vite instead of Vite+, install `vitest` as a dev dependency and use `vitest` for both the imports and command.

Vitest uses your `vite.config.ts`. Imports such as `void/*` and `@schema` work without extra test configuration.

Put tests in `tests/` or beside the code they test in `src/`. Keep them out of [convention directories](../reference/structure.md) such as `routes/` and `pages/`, where Void would treat them as app routes.

## Bindings {#bindings}

Tests run in Node.js without starting a Worker or applying local migrations. To run code that uses `void/db`, `void/kv` or `void/storage` against real local resources, create a test env with `createTestEnv()` from `void/testing`.

For example, this function adds a user:

```ts
// src/users.ts
import { users } from '@schema';
import { db } from 'void/db';

export async function addUser(name: string, email: string) {
  await db.insert(users).values({ name, email });
  return db.select().from(users);
}
```

Call it inside `t.run()`:

```ts
// src/users.test.ts
import { afterAll, beforeAll, beforeEach, expect, it } from 'vite-plus/test';
import { createTestEnv, type TestEnv } from 'void/testing';
import { addUser } from './users';

let t: TestEnv;
beforeAll(async () => {
  t = await createTestEnv();
});
beforeEach(() => t.reset());
afterAll(() => t.dispose());

it('adds a user', async () => {
  const rows = await t.run(() => addUser('Ada', 'ada@example.com'));
  expect(rows).toHaveLength(1);
});
```

`createTestEnv()` provides the app’s D1, KV and R2 bindings under their configured names, including bindings declared in Wrangler config. It applies `db/migrations/*.sql` and creates Better Auth tables when auth is enabled. Each test file gets its own in-memory resources.

Call `t.reset()` between tests to clear KV and R2 and restore D1 to its state just after migrations, including seed rows and AUTOINCREMENT counters. The bindings in `t.env` keep their identity. Await pending writes and multipart uploads before resetting so they finish in the test that started them.

Wrap calls to `void/db`, `void/kv` and `void/storage` in `t.run()`. Each call gets its own request context, including support for `setSession()` and `getBookmark()`. To prepare a fixture directly, use the underlying binding in `t.env`, such as `t.env.DB`.

Pass `user` to make `getUser()` return a signed-in user for one call, or `session` for `getSession()`. This doesn't run Better Auth.

```ts
import { getUser } from 'void/auth';

const ada = {
  id: 'u1',
  name: 'Ada',
  email: 'ada@example.com',
  emailVerified: true,
  image: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

it('reads the signed-in user', async () => {
  expect(await t.run(() => getUser()?.id, { user: ada })).toBe('u1');
});
```

To add other env values, or to replace a binding with your own fake, pass `vars`:

```ts
const t = await createTestEnv({ vars: { STRIPE_KEY: 'sk_test_123' } });
```

The test env provides D1 for SQLite apps. PostgreSQL and MySQL apps pass their own `DATABASE_URL` in `vars`.

### Mock a module {#mock-a-module}

For a unit test that needs no local resources, mock the module with [`vi.mock()`](https://vitest.dev/api/vi#vi-mock).

For example, this function counts visits in KV:

```ts
// src/visits.ts
import { kv } from 'void/kv';

export async function countVisit(): Promise<number> {
  const visits = ((await kv.get<number>('visits')) ?? 0) + 1;
  await kv.put('visits', visits);
  return visits;
}
```

Replace KV with an in-memory map in the test:

```ts
// src/visits.test.ts
import { expect, it, vi } from 'vite-plus/test';
import { countVisit } from './visits';

vi.mock('void/kv', () => {
  const values = new Map<string, unknown>();
  return {
    kv: {
      get: async (key: string) => values.get(key) ?? null,
      put: async (key: string, value: unknown) => {
        values.set(key, value);
      },
    },
  };
});

it('counts visits', async () => {
  await countVisit();
  expect(await countVisit()).toBe(2);
});
```

### Request state {#request-state}

Each `t.run()` is one request, so [request locals](./request-state.md) start fresh in every call. `t.run()` resolves once your function and its `afterResponse()` callbacks finish, so you can assert what a callback did. It rejects with the first callback error.

```ts
import { expect, it, vi } from 'vite-plus/test';
// src/held-publishes.test.ts
import { createTestEnv } from 'void/testing';
import { publishAfterWrites } from './held-publishes';
import { live } from './live';

it('publishes after the response', async () => {
  const t = await createTestEnv();
  const publish = vi.spyOn(live, 'publish').mockResolvedValue(undefined);
  await t.run(() => publishAfterWrites('post:12', { title: 'Hi' }));
  expect(publish).toHaveBeenCalledWith('post:12', { title: 'Hi' });
  await t.dispose();
});
```

## Rooms {#rooms}

To test a chat broadcast, connect two users to the same room, send a message from one and inspect what the other received. Pass `rooms: true` to `createTestEnv()` to run the room in a local Worker with the test database.

For example, with the chat room from the [WebSockets guide](./websockets.md#defineroom) and the `ada` user from above:

```ts
// tests/chat.test.ts
import { afterAll, beforeAll, beforeEach, expect, it } from 'vite-plus/test';
import { createTestEnv, type TestEnv } from 'void/testing';

let t: TestEnv;
beforeAll(async () => {
  t = await createTestEnv({ rooms: true });
});
beforeEach(() => t.reset());
afterAll(() => t.dispose());

it('relays a chat message to everyone in the room', async () => {
  const room = t.room('/chat/[room]', { params: { room: 'lobby' } });
  const sender = await room.connect({ user: ada });
  const listener = await room.connect({ user: { ...ada, id: 'u2' } });
  await sender.send({ type: 'chat.message', text: 'hi' });

  expect(listener.received).toContainEqual(
    expect.objectContaining({ type: 'chat.message', text: 'hi', userId: 'u1' }),
  );
});

it('turns away signed-out users', async () => {
  const socket = await t.room('/chat/[room]', { params: { room: 'lobby' } }).connect();
  expect(socket.response?.status).toBe(401);
});
```

- Address a room by its route pattern and `params`, as with [`getRoom()`](./websockets.md#server-side-actions). The same params reach the same room.
- `connect()` runs `onBeforeConnect` and `onConnect`. `user` and `session` set what `getUser()` and `getSession()` return in the room; in an app without auth, `connect()` rejects them. `response` is set when `onBeforeConnect` turns the connection away. When a hook throws, `connect()` rejects with its error.
- `send()` resolves once the room has handled the event and its replies have arrived. It rejects when `onMessage` throws.
- `received` lists the events the room sent to the connection, including broadcasts. `closed` holds the code and reason once either side closes the connection.
- `close()` closes from the client side and waits for `onClose`.
- `room.actions` calls the room's actions the way `getRoom()` does: without a signed-in user, with arguments and results copied.
- `t.reset()` empties every room's storage and closes open connections with code `1012`, without running `onClose`.

The room runs in a separate Worker. Use `received`, `response` and `closed` to observe it from the test. For assertions that need `vi.mock()`, spies, fake timers, debugger access or test-process coverage, test the imported module on its own.

Rooms can read D1, KV, R2 and `env.ts` values. Supply required values without defaults through `vars`, using strings, numbers or booleans. Other bindings, including queues, are unavailable. The build uses the Vite config’s `resolve` and `define` settings. Rooms that need a Vite plugin to compile require a different test setup. Set the user in `connect()` because middleware does not run.

Test files reuse the room build until a room, an imported file, an env file or the Vite config changes. If you edit `tsconfig.json` or add a file matched by `import.meta.glob()`, delete `node_modules/.cache/void/testing` to rebuild.

## Email {#email}

`void/email/testing` captures sent and received email in tests. See [Testing](./email/sending.md#testing) in Sending Email and [Testing inbound handlers](./email/receiving.md#testing-inbound-handlers) in Receiving Email.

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

`createTestEnv()` creates the D1, KV and R2 bindings that your app uses under your configured binding names, plus any that a Wrangler config declares. It applies `db/migrations/*.sql` to D1 and, when auth is enabled, creates the Better Auth tables as `vp dev` does. Bindings live in memory, so each test file starts empty. `t.reset()` empties them in place: it deletes every row, keeps the migrated schema, and sets AUTOINCREMENT IDs back to where your migrations left them. If a test changed the schema, or your migrations add triggers, the reset rebuilds the database from your migrations. The binding objects in `t.env` stay the same. Await any binding work a test starts, such as a multipart upload, before the reset: work still running can write to a binding after it was emptied.

Each `t.run()` call runs like one request. Inside it, `void/db`, `void/kv` and `void/storage` reach the test bindings, and `setSession()` and `getBookmark()` work. Use `t.env` to reach the bindings directly, for example `t.env.DB` to prepare rows.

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

## Rooms {#rooms}

`t.room()` connects to a room from `routes/` the way a browser would. Pass `rooms: true` to `createTestEnv()`: it builds the app's rooms and runs them as they run in `vp dev`, sharing the env's database. The build is cached in `node_modules/.cache/void`, so only the first test file after you change a room, a file it imports, an env file or your Vite config waits for it. Adding a file that an `import.meta.glob()` pattern matches or editing `tsconfig.json` doesn't rebuild it; delete `node_modules/.cache/void` after those changes.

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

Room code runs in the Workers runtime, not in the test's process. `vi.mock()`, spies and fake timers don't reach it, and the debugger and coverage don't see it. To mock a module that a room imports, test the module on its own.

Rooms see your `env.ts` values, your D1, KV and R2 bindings, and `vars` that are strings, numbers or booleans. Pass the values a room reads in `vars`; reading an `env.ts` value with no default and no var throws. Other bindings, such as queues, aren't available to them. The build uses the `resolve` and `define` settings from your Vite config but not its plugins, so a room that depends on a Vite plugin to compile won't build. Middleware doesn't run, so the test sets the user.

## Email {#email}

`void/email/testing` captures sent and received email in tests. See [Testing](./email/sending.md#testing) in Sending Email and [Testing inbound handlers](./email/receiving.md#testing-inbound-handlers) in Receiving Email.

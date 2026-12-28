---
description: 'Test a built Worker over HTTP, run functions against local D1, KV and R2, and test rooms and email with Vitest.'
outline: deep
---

# Testing

Void apps use [Vitest](https://vitest.dev/) through Vite+. Run your tests with:

```sh
vp test
```

Import `it`, `expect`, and other test APIs from `vite-plus/test`. If you added Void to an existing project that uses plain Vite, install `vitest` as a dev dependency and use `vitest` for both the imports and command.

Vitest uses your `vite.config.ts`. Imports such as `void/*` and `@schema` work without extra test configuration.

Put tests in `tests/` or beside the code they test in `src/`. Keep them out of [convention directories](../reference/structure.md) such as `routes/` and `pages/`, where Void would treat them as app routes.

Use [`createTestEnv()`](#bindings) to call functions in Node.js with local bindings or a test user. Use [`createTestApp()`](#built-app) to send HTTP requests through the built Worker's middleware, routes, pages and assets.

## Test a built app {#built-app}

Build the app before running the tests. `createTestApp()` serves the default Worker from `.cloudflare/output/` in a local Workers runtime. Run the build again after changing the app, even in watch mode.

```sh
vp build
vp test run
```

This works with Void Pages (React, Vue, Svelte and Solid), TanStack Start, React Router and vinext. You can test [prerendered Pages](./ssg.md) with `output: 'static'` alongside dynamic routes. Static sites without a Worker, Node.js, Bun and Deno targets, SvelteKit, Nuxt, Analog and Astro are unsupported.

For example, in an app with email and password sign-up enabled, protect a profile route with [`requireAuth()`](./auth.md).

```ts
// routes/api/profile.ts
import { defineHandler } from 'void';
import { requireAuth } from 'void/auth';

export const GET = defineHandler((c) => ({ email: requireAuth(c).email }));
```

Check that the route rejects a signed-out visitor. Then sign up through Better Auth and send the session cookie with the next request.

```ts
// tests/profile.test.ts
import { afterAll, beforeAll, beforeEach, expect, it } from 'vite-plus/test';
import { createTestApp, type TestApp } from 'void/testing';

let app: TestApp;
beforeAll(async () => {
  app = await createTestApp();
});
beforeEach(() => app.reset());
afterAll(() => app.dispose());

it('requires a session', async () => {
  expect((await app.fetch('/api/profile')).status).toBe(401);
});

it('returns the signed-in email', async () => {
  const signUp = await app.fetch('/api/auth/sign-up/email', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: app.url.origin },
    body: JSON.stringify({
      name: 'Ada',
      email: 'ada@example.com',
      password: 'correct horse battery',
    }),
  });
  expect(signUp.status, JSON.stringify(app.logs)).toBe(200);
  const cookie = signUp.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const profile = await app.fetch('/api/profile', { headers: { cookie } });
  expect(await profile.json()).toEqual({ email: 'ada@example.com' });
});
```

If a request returns `500`, check `app.logs` for runtime messages and uncaught errors. Each entry has a `level` and a `message`.

### Test data and configuration

- `createTestApp()` uses the current directory. Pass `root` to select another project. In a D1 app, it applies your migrations and creates the Better Auth tables when auth is enabled. Void supplies a test-only `BETTER_AUTH_SECRET` unless you pass one.
- Your auth config reads the same vars as the Worker, so the Better Auth tables include any fields it adds. If a var changes those tables, give it the same value in the environment of `vp build`. The build fixes the columns Better Auth uses, so a mismatch makes auth requests fail, such as sign-up with `422`.
- Pass required values with `createTestApp({ vars: { API_KEY: 'test', LIMIT: 3, ENABLED: true } })`. Strings, finite numbers and booleans can override vars and secrets. Resource bindings such as D1 and KV cannot be replaced. The Worker reads no values from `.env`, `.dev.vars` or the shell, so secrets you don't pass stay unset.
- For PostgreSQL or MySQL, pass a test database URL in `vars.DATABASE_URL`. Void doesn't migrate or reset that database, so create its tables, including the Better Auth tables, before the tests run. Void omits Hyperdrive bindings without a local connection string. If you configured one, unset `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING>` in the shell before testing. Void stops startup or reset if that variable would override the configured connection.
- Use a local queue producer such as `app.env.QUEUE_INBOX` for `queues/inbox.ts`. As in preview, Void skips names reserved by your env schema.
- Use `app.env` to seed or inspect bindings and `app.url` to connect a browser or WebSocket client. Read both inside the test. After use, `app.reset()` starts a fresh Worker, replaces the bindings, reapplies migrations and clears the logs. The URL can change. The first reset does nothing if you haven't used `fetch`, `env` or `url`.
- Only the app's default Worker runs. Calls to other Workers through service bindings fail, including auxiliary Workers. Sandboxes aren't available, so `getSandbox()` fails with a missing binding error.
- Bindings run locally where possible. An [AI Search](./ai-search.md#development) namespace uses a local keyword index. Calls to remote-only bindings such as Workers AI fail with a stub error. The Worker runs outside Node.js, so `vi.mock()` cannot replace its imports. To intercept the Worker's outbound HTTP requests, mock `globalThis.fetch` in Node.js with `vi.spyOn(globalThis, 'fetch')` or MSW.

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

`createTestEnv()` provides the app’s D1, KV and R2 bindings under their configured names, including bindings declared in Wrangler config. It applies `db/migrations/*.sql` and creates Better Auth tables when auth is enabled. Each test file gets its own in-memory resources. As in `vp dev`, [`email.from`](../reference/config.md#email) is the default sender for `sendEmail()`.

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

To add other env values, pass `vars`:

```ts
const t = await createTestEnv({ vars: { STRIPE_KEY: 'sk_test_123' } });
```

The test env provides D1 for SQLite apps. PostgreSQL and MySQL apps pass their own `DATABASE_URL` in `vars`.

To avoid starting local D1, KV or R2, [replace the binding with a fake](#replace-a-binding).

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

### Replace a binding with a fake {#replace-a-binding}

Pass a fake under the binding's name in `vars`. `void/db`, `void/kv`, `void/storage` and `t.env` then use the fake in `t.run()`. Use `vars` to test your code with Void's own `db`, `kv` or `storage`, and `vi.mock()` to replace the whole module.

For example, this test runs `addUser()` from [Bindings](#bindings) with a fake D1 database:

```ts
// src/users-fake.test.ts
import { expect, it } from 'vite-plus/test';
import { createTestEnv } from 'void/testing';
import { addUser } from './users';

it('returns the users', async () => {
  const result = {
    run: async () => ({ success: true, results: [], meta: {} }),
    // Each row lists its values in the order of the table's columns.
    raw: async () => [[1, 'Ada', 'ada@example.com']],
  };
  const session = { prepare: () => ({ bind: () => result }) };
  const DB = { withSession: () => session };
  await using t = await createTestEnv({ vars: { DB } });

  const rows = await t.run(() => addUser('Ada', 'ada@example.com'));
  expect(rows[0].name).toBe('Ada');
});
```

An insert, update or delete calls `run()`, or `raw()` with `.returning()`. A `select()` calls `raw()`, and `db.all()` calls `all()`.

A fake KV namespace needs the methods that your code calls:

```ts
// src/visits-fake.test.ts
import { expect, it } from 'vite-plus/test';
import { createTestEnv } from 'void/testing';
import { countVisit } from './visits';

it('counts visits', async () => {
  const values = new Map<string, string>();
  const KV = {
    get: async (key: string) => values.get(key) ?? null,
    put: async (key: string, value: string) => {
      values.set(key, value);
    },
  };
  await using t = await createTestEnv({ vars: { KV } });

  await t.run(() => countVisit());
  expect(values.get('visits')).toBe('1');
});
```

`createTestEnv()` starts Miniflare, the local Workers runtime, for the D1, KV and R2 bindings that you don't replace. If your app also has a database, this KV test still starts Miniflare and migrates the database. Pass a fake for every D1, KV and R2 binding to run without Miniflare.

Void doesn't run migrations or create Better Auth tables for a fake database. `t.reset()` doesn't clear fakes. Keep the real binding to test SQL, migrations or constraints.

[Rooms](#rooms) always use the local bindings. A fake only reaches `t.run()` and `t.env`, and `rooms: true` always starts Miniflare.

### Request state {#request-state}

Each `t.run()` is one request, so [request locals](./request-state.md) start fresh in every call. With the [request cache](./request-state.md#a-request-cache) from the guide:

```ts
// src/request-cache.test.ts
import { expect, it, vi } from 'vite-plus/test';
import { createTestEnv } from 'void/testing';
import { cached } from './request-cache';

it('loads a key once per request', async () => {
  const t = await createTestEnv();
  const load = vi.fn(async () => ({ name: 'Ada' }));
  await t.run(async () => {
    await cached('author:ada', load);
    await cached('author:ada', load);
  });
  await t.run(() => cached('author:ada', load));
  expect(load).toHaveBeenCalledTimes(2);
  await t.dispose();
});
```

### Background work {#background-work}

`t.run()` resolves once your function and the work it passed to [`waitUntil()`](./server-routing.md#background-work) finish, so you can assert what that work did. It rejects with the first failure.

Work that a room or Durable Object starts in the test's local Worker goes to that object's own `waitUntil`, so `t.run()` doesn't wait for it.

```ts
// src/posts.test.ts
import { expect, it } from 'vite-plus/test';
import { createTestEnv } from 'void/testing';
import { listAudits } from './audit';
import { updatePost } from './posts';

it('records an audit event for each update', async () => {
  const t = await createTestEnv();
  await t.run(() => updatePost('12', 'Hello'));
  expect(await t.run(() => listAudits())).toEqual([{ event: 'post.updated', id: '12' }]);
  await t.dispose();
});
```

## Calls between apps {#app-calls}

For an app that [calls another app](./calling-another-app.md) or is called by one:

- `createTestApp().fetch(path, { caller: { app, person } })` sends a call from another app through the built Worker, which checks `callers` and `allowApps`.
- `t.room(path).connect({ caller: { app } })` connects to a room that [other apps open](./calling-another-app.md#websockets).
- `createTestEnv({ apps: { inbox: (request) => Response.json(...) } })` stands in for the apps `callApp()` reaches. As with a real app, a call that times out or is aborted fails even when the stand-in never answers.
- `run(fn, { caller })` runs `fn` as a call from another app, for code that reads `getCaller()` or `getAccessIdentity()`.
- `testLiveApp()` stands in for another app's `void/live` stream in `apps`, and its `publish(topic, data)` reaches every subscription to that topic.

See [Testing](./calling-another-app.md#testing) in that guide for examples.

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
- `received` lists the events the room sent to the connection, including broadcasts. [Binary messages](./websockets.md#binary-messages) arrive as a `Uint8Array`, and `send()` takes one. `closed` holds the code and reason once either side closes the connection.
- `close()` closes from the client side and waits for `onClose`.
- `room.actions` calls the room's actions the way `getRoom()` does: without a signed-in user, with arguments and results copied.
- `t.reset()` empties every room's storage and closes open connections with code `1012`, without running `onClose`.

The room runs in a separate Worker. Use `received`, `response` and `closed` to observe it from the test. For assertions that need `vi.mock()`, spies, fake timers, debugger access or test-process coverage, test the imported module on its own.

Rooms can read D1, KV, R2 and `env.ts` values. Supply required values without defaults through `vars`, using strings, numbers or booleans. Other bindings, including queues, are unavailable. The build uses the Vite config’s `resolve` and `define` settings. Rooms that need a Vite plugin to compile require a different test setup. Set the user in `connect()` because middleware does not run.

Test files reuse the room build until a room, an imported file, an env file or the Vite config changes. If you edit `tsconfig.json` or add a file matched by `import.meta.glob()`, delete `node_modules/.cache/void/testing` to rebuild.

## Email {#email}

`void/email/testing` captures sent and received email in tests. See [Testing](./email/sending.md#testing) in Sending Email and [Testing inbound handlers](./email/receiving.md#testing-inbound-handlers) in Receiving Email.

## Several apps in a workspace {#workspace}

One Vitest run can test every app in a workspace. Set [`root`](../reference/api/plugin.md#root) in each app's Vite config, because Vitest loads these configs from the workspace's folder:

```ts
// apps/storefront/vite.config.ts
import { voidReact } from '@void/react/plugin';
import { defineConfig } from 'vite-plus';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [voidPlugin({ root: import.meta.dirname }), voidReact()],
});
```

List the apps in the workspace's own Vite config:

```ts
// vite.config.ts
import { defineConfig } from 'vite-plus';

export default defineConfig({
  test: { projects: ['apps/*'] },
});
```

Run `vp test` in the workspace's folder. Each app's tests use its own `void.config.ts`, `@schema` and generated files. Without `root`, Void looks for them in the workspace's folder and creates `.void/` there.

If you extend an app's Vite config in `projects` instead of listing its folder, set `root` there as well:

```ts
projects: [{ extends: './apps/storefront/vite.config.ts', root: './apps/storefront' }],
```

The tests also run in the workspace's folder, so pass the app's folder to `createTestEnv()` and `createTestApp()`:

```ts
// apps/storefront/src/users.test.ts
import { join } from 'node:path';
import { createTestEnv } from 'void/testing';

const t = await createTestEnv({ root: join(import.meta.dirname, '..') });
```

### Share environment variables between apps {#shared-env}

Call [`defineEnv()`](./env-vars.md) in the `env.ts` of each app. To declare the same variables in several apps, share only the fields:

```ts
// shared/env-fields.ts
import { url } from 'void/env';

export const sharedFields = { API_URL: url() };
```

```ts
// apps/storefront/env.ts
import { defineEnv, string } from 'void/env';
import { sharedFields } from '../../shared/env-fields.ts';

export default defineEnv({ ...sharedFields, STORE_NAME: string() });
```

Install `void` in the workspace's folder too, so that the shared file can import it.

If two apps import a file that calls `defineEnv()` itself, the test run stops with an error. Node runs that file only once, so Void can't tell which app its schema belongs to.

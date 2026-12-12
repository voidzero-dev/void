---
title: Test harness for Void apps
status: proposed
created: 2026-12-12
---

# Test harness for Void apps

The [testing guide](../../../docs/guide/testing.md) tells apps to `vi.mock()` every binding.
That is enough for a KV counter. It doesn't work for code that relies on real SQL, on applied
migrations, or on Void's request scope. Apps that want real bindings have found their own
way: Bastion builds a Miniflare D1 in Vitest, applies `db/migrations/*.sql`, and calls
handlers inside `withRuntimeEnv({ DB }, fn)` from `void/_env`. That is a private export, and
Bastion's setup is the only way to run `void/db` code the way rooms and resolvers run it.
Bastion asked for a supported `void/test`.

This note proposes a small Node-side harness built on Miniflare. It also proposes a
regression test for `void/db` inside a room that Void should add whether or not the harness
ships.

## What apps need

- **D1 with migrations applied.** Use the app's own `db/migrations/*.sql` in the order
  `void db migrate` applies them, and resolve the schema-aware `void/db` the way the app
  does.
- **R2 and KV.** Use real local implementations, so tests cover `put` options, listing and
  metadata.
- **Void's runtime scope.** `void/db`, `void/kv` and `void/storage` resolve bindings through
  `envContext`. `void/db` also caches its client and D1 session per request with
  `getRuntimeRequestResource`. Outside the scope, `setSession()` and `getBookmark()` throw,
  and each `db` access opens an uncached session on the primary. A test has to enter the
  same scope that a route, room or queue handler enters.
- **Rooms.** Call room actions and hooks (`onConnect`, `onMessage`) with their context, and
  see what they broadcast or send.
- **Auth stubs.** `getUser()` and `getSession()` read `authContext`. A test needs to set a
  user without running Better Auth.

## What exists

- [`withRuntimeEnv`](../../../packages/void/src/runtime/env/runtime.ts) enters both scopes:
  `envContext` and a fresh request-resource map. Every Void entry point uses it, including
  each Durable Object callback in [`ws/server.ts`](../../../packages/void/src/runtime/ws/server.ts).
  It is exported as `void/_env`. The underscore marks it as unsupported: generated code and
  the virtual `void/db` import it as `#self/_env`.
- `void/email/testing` already sets the pattern for a test-only subpath. It ships
  `createEmailTestHarness` and `createInboundTestHarness` and is documented in the email
  guides.
- `miniflare` is already a runtime dependency of `void`. Version 5 replaced the v4 options
  shape: Void's own tests wrap every config in `convertV4MiniflareOptions`. An app that
  copies Bastion's setup also inherits that churn.
- Void's tests never use `@cloudflare/vitest-pool-workers`. Unit tests such as
  `db-session.test.ts` and `auth-d1-database.test.ts` get bindings from Node-side Miniflare
  (`getD1Database`) and call `withRuntimeEnv` directly. Integration tests such as
  `websocket-room-actions.test.ts` and `db-session.test.ts` build a generated Worker with
  Vite and run it in Miniflare with `dispatchFetch`.
- Under Vitest, `voidPlugin()` runs without the Cloudflare Vite plugin (#762). `void/db`,
  `@schema` and other virtual modules still resolve, but no Worker or local D1 is started.
- Nothing in Void runs `void/db` inside a room handler. `websocket-room-actions.test.ts`
  covers actions and Durable Object storage only.

A probe confirmed the core assumption. With Miniflare 5.20261207.1 in Node 24, the
Node-side `getD1Database()` proxy works with `void/db` (including the `withSession` call)
and with `void/storage` under `withRuntimeEnv`. A cold start for D1, R2 and KV took about
570 ms.

## Options

### A. Recommend `@cloudflare/vitest-pool-workers` with a Void preset

The upstream pool runs tests inside workerd. It provides per-test isolated storage,
`applyD1Migrations`, `SELF.fetch` and `runInDurableObject`. Long term it gives the best
fidelity, and an upstream API should be preferred over a wrapper. It can't be the
supported path today:

- The latest version, 0.23.0 (2026-10-07), requires `vitest ^4.1`. Vite+ ships Vitest 5.1.2,
  so `vp test` can't load it.
- It pins `wrangler` 4.124.0 and `miniflare` 5.20260815.0-alpha. An app would get a second
  workerd beside the one that Void pins.
- It reads a Wrangler config. Void apps don't author one: Void generates it at build time.
  A preset would have to emit that config and keep it in sync with `voidPlugin()`. The last
  attempt to run the Cloudflare Vite plugin under Vitest failed at startup (#762).
- Inside workerd, `void/db` would find `DB` through `cloudflare:workers`. Request scope and
  `authContext` would still be missing, so apps would still need a Void helper to enter
  them.

### B. A small `void/testing` built on Node-side Miniflare (recommended)

Void owns the Miniflare setup, migration order, binding names and scopes, so it can keep
them in step with the runtime. Tests run in Node with the app's `vite.config.ts`, the
setup the testing guide already documents. The catch: the code under test runs in Node
rather than workerd, and room storage is simulated (see below).

The core primitive takes any env, so the helper also works inside the pool once that
supports Vitest 5. Option B doesn't rule out option A later.

## Proposed API

Name it `void/testing`, after `void/email/testing`. It is a Node-only subpath. The
`package.json` export has `types` and `import` and no `workerd`, `worker` or `browser`
condition, so a Worker build that imports it fails loudly.

```ts
export type TestEnvOptions = {
  /** Project root. Defaults to the Vitest root. */
  root?: string;
  /** Apply db/migrations/*.sql to D1. Defaults to true when the directory exists. */
  migrations?: boolean;
  /** Extra plain values or bindings to merge into the env. */
  vars?: Record<string, unknown>;
};

export type TestRunOptions = {
  /** Visible to getUser() and getSession() inside the callback. */
  user?: AuthUser | null;
  session?: AuthState | null;
};

export type TestEnv = {
  /** DB, KV and STORAGE under the app's configured binding names, plus vars. */
  readonly env: Record<string, unknown>;
  /** Run fn in one Void request scope, as a route or room callback would. */
  run<T>(fn: () => T | Promise<T>, options?: TestRunOptions): Promise<T>;
  /** Drive a room definition with in-memory storage. */
  room<R extends AnyRoomDefinition>(
    definition: R,
    options?: { params?: Record<string, string> },
  ): TestRoom<R>;
  dispose(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
};

export function createTestEnv(options?: TestEnvOptions): Promise<TestEnv>;

/** Enter Void's runtime and auth scopes with an env you built yourself. */
export function runWithEnv<T>(
  env: object,
  fn: () => T | Promise<T>,
  options?: TestRunOptions,
): Promise<T>;
```

`TestRoom` includes:

- `actions`, typed like `getRoom().actions`, which reuses the `RoomHandle` mapping.
- `connect({ user, request })`, which runs `onBeforeConnect` and `onConnect` and returns a
  connection.
- `connection.send(event)`, which validates the event against `messages.client` and runs
  `onMessage`.
- `connection.received`, which lists the events that `send` and `broadcast` delivered.
- `connection.close()`, which runs `onClose`.
- `storage`, with in-memory get, put, delete and list.

Every callback runs inside `run()`.

### Example

```ts
import { messages } from '@schema';
// tests/chat.test.ts
import { afterAll, beforeAll, expect, it } from 'vite-plus/test';
import { db, eq } from 'void/db';
import { createTestEnv, type TestEnv } from 'void/testing';
import chat from '../routes/chat/[room].ws';

const ada = {
  id: 'u1',
  name: 'Ada',
  email: 'ada@example.com',
  emailVerified: true,
  image: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

let t: TestEnv;
beforeAll(async () => {
  t = await createTestEnv();
});
afterAll(() => t.dispose());

it('saves and relays a chat message', async () => {
  const room = t.room(chat, { params: { room: 'lobby' } });
  const socket = await room.connect({ user: ada });
  await socket.send({ type: 'chat.message', text: 'hi' });

  expect(socket.received).toContainEqual(
    expect.objectContaining({ type: 'chat.message', text: 'hi', userId: 'u1' }),
  );
  const rows = await t.run(() => db.select().from(messages).where(eq(messages.room, 'lobby')));
  expect(rows).toHaveLength(1);
});
```

The example uses the guide's `defineRoom` chat route and assumes a `messages` table with a
`room` column. `createTestEnv` exists only after this proposal ships. The rest of the
example uses current public types.

### Behavior

- **Bindings.** One in-memory Miniflare instance per `createTestEnv()`. It provides D1, KV
  and R2 under the names from `inference.bindings` (default `DB`, `KV`, `STORAGE`), built
  with `convertV4MiniflareOptions`. Nothing is persisted, so separate test files never share
  data.
- **Migrations.** Use `collectMigrations()` and the same filter (`seed.sql` excluded) as
  `void db migrate`, applied in order. Auth tables aren't created up front: Void's auth
  runtime already creates them on first use.
- **Scope.** `run()` calls `withRuntimeEnv` with a fresh request scope, then
  `authContext.run`. Two `run()` calls never share a D1 session or cached client. This
  matches two separate requests.
- **Rooms.** Refactor `createHookContext` and `createRoomController` in `ws/server.ts` to
  take a small socket and state interface. The Durable Object and the harness then build
  identical contexts and validate the same way. Storage is an in-memory `Map` behind the
  key-value subset of `DurableObjectStorage`. SQL storage, alarms and hibernation are out
  of scope. Test those through the built Worker.
- **Not covered.** Middleware, route handlers over HTTP, real Better Auth sessions and
  `getRoom()` across Durable Objects. These need the built Worker. A later
  `createTestApp()` could build it once per file and expose `fetch`, the way Void's
  integration tests do. That is a separate decision.

## Size

- `src/runtime/testing/index.ts`, with `createTestEnv`, `runWithEnv` and migrations: about
  180 lines.
- The room driver and the shared-context refactor in `ws/server.ts`: about 200 new lines
  and 60 changed.
- A `package.json` export, plus `vp pack` dependency checks. `miniflare` stays external.
- Tests:
  - Unit tests for migrations, KV and R2, auth, and scope isolation between `run()` calls.
  - A parity test that runs the same room through the driver and the generated Worker.
  - A [packed-consumer](../../../TESTING.md#prepublish-test) test, because the subpath and
    module identity are new.
  - About 400 lines in total.

Ship it as two PRs: bindings with `run()` first, then rooms.

## Docs and skills

- `docs/guide/testing.md`: lead the Bindings section with `createTestEnv`, and keep
  `vi.mock()` for pure unit tests. Add a Rooms section.
- `docs/reference/api.md`: add a `void/testing` row and signatures in the relevant API page.
- `docs/guide/websockets.md` and `docs/guide/database.md`: add short "Testing" links to the
  guide.
- `packages/void/skills/void/SKILL.md`: add one line that points to `guide/testing.md`, so
  agents stop reaching for `void/_env`.

## Regression test: `void/db` inside a room

Add this whether or not the harness ships. Extend `websocket-room-actions.test.ts` with a
D1 binding, and build a room in which:

- `onMessage` inserts a row through `void/db`;
- an action reads it back through `void/db` and calls `setSession('first-primary')` and
  `getBookmark()`. Both throw outside Void's request scope, so this proves each
  Durable Object callback enters it.

Then call the action through `getRoom()` from a route. Run the test for both the package's
`void/db` and the virtual module that `drizzlePlugin` generates, as
`db-session.test.ts` does. Assert:

- the row is visible;
- the bookmark is a string;
- two messages delivered concurrently to the same room don't share a D1 session.

## Open questions

1. The name: `void/testing`, which matches `void/email/testing`, or `void/test`, which
   Bastion asked for.
2. Binding discovery: always provide `DB`, `KV` and `STORAGE`, or only bindings that
   resource inference finds in the app. The second is more accurate but makes test setup
   depend on a scan.
3. Isolation: one env per file, as proposed, or a `reset()` that recreates D1 between
   tests.
4. Seeds: whether `createTestEnv({ seed: true })` should run the app's seed script.
5. `void/_env`: keep it as an internal export, but say in the API reference that apps
   should use `void/testing`.

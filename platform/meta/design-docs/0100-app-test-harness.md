---
title: Test harness for Void apps
status: accepted
created: 2026-12-12
---

# Test harness for Void apps

The [testing guide](../../../docs/guide/testing.md) tells apps to `vi.mock()` every binding.
That is enough for a KV counter. It doesn't work for code that relies on real SQL, on applied
migrations, or on Void's request scope. Apps that want real bindings have found their own
way: Test App B builds a Miniflare D1 in Vitest, applies `db/migrations/*.sql`, and calls
handlers inside `withRuntimeEnv({ DB }, fn)` from `void/_env`. That is a private export, and
Test App B's setup is the only way to run `void/db` code the way rooms and resolvers run it.
Test App B asked for a supported `void/test`.

Void now ships `void/testing`, a small Node-side harness built on Miniflare, and a
regression test for `void/db` inside a room.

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
  copies Test App B's setup also inherits that churn.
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
rather than workerd. Rooms are the exception: they run as Durable Objects in the same
Miniflare (see below).

The core primitive takes any env, so the helper also works inside the pool once that
supports Vitest 5. Option B doesn't rule out option A later.

## Decisions

- The subpath is `void/testing`, after `void/email/testing`.
- `createTestEnv()` creates only the bindings that Void detects in the app, using the
  analysis that `vp dev` uses.
- Each test file gets one env. `reset()` empties it between tests.
- No seed script in v1.
- `void/_env` stays internal. Docs and the shipped skill point apps to `void/testing`.
- It ships in two PRs: bindings with `run()` first, then `room()`.
- Miniflare is the default way to test locally. `room()` runs the app's rooms as real
  Durable Objects rather than an in-memory imitation, so workerd decides socket state,
  attachment limits and storage. An earlier draft of the second PR copied those rules into
  an in-memory driver; each rule it missed was a bug tests could not catch.
- Void will support more platforms, so the public types name no Miniflare type or option.
  Another platform could implement `createTestEnv`, `run` and `room`. There is no provider
  abstraction yet.

## API

`void/testing` is a Node-only subpath. Its `package.json` export has only `types` and
`import`.

```ts
export type TestEnvOptions = {
  /** Project root. Defaults to process.cwd(). */
  root?: string;
  /** Plain values or bindings to add. They replace detected bindings of the same name. */
  vars?: Record<string, unknown>;
};

export type TestRunOptions = {
  /** The user that getUser() returns. Defaults to the session's user. */
  user?: AuthUser | null;
  /** The state that getSession() returns. */
  session?: AuthState | null;
};

export type TestEnv = {
  readonly env: Record<string, unknown>;
  run<T>(fn: () => T | Promise<T>, options?: TestRunOptions): Promise<T>;
  reset(): Promise<void>;
  dispose(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
};

export function createTestEnv(options?: TestEnvOptions): Promise<TestEnv>;
```

The second PR adds `createTestEnv({ rooms: true })` and `room(path, { params })`. Through it
a test can:

- call actions, typed like `getRoom().actions`;
- `connect({ user, session })` to run `onBeforeConnect` and `onConnect`;
- `send(event)` and wait until `onMessage` has finished and its replies have arrived;
- read `received` for what `send` and `broadcast` delivered, and `closed` for either
  side's close;
- `close()` and wait for `onClose`.

The [testing guide](../../../docs/guide/testing.md) shows usage.

### Behavior

- **Bindings.** `analyzeApplicationSync()` decides which of D1, KV and R2 the app needs.
  D1 is needed when the app uses a database, auth or checked-in migrations. Names come
  from `inference.bindings`, and default to `DB`, `KV` and `STORAGE`. Like `vp dev`, it
  also creates D1, KV and R2 bindings declared in a Wrangler config or in `worker`. One
  in-memory Miniflare instance provides them. An app that uses none of them starts no
  Miniflare.
- **Migrations.** `collectMigrations()` gives the same files as `void db migrate`, without
  `seed.sql`. They run through the D1 migration handler's unversioned path, which records
  `_void_migrations` the way a deployed Worker does. When auth is enabled, the Better Auth
  tables follow from the same schema as `vp dev` (`resolveLocalVoidAuthMigration()`). Only
  Void's own D1 binding gets migrations.
- **Scope.** `run()` enters a new request scope with its env, then `authContext.run`. Two
  `run()` calls never share a D1 session or a cached client, just as two requests don't.
  That holds for a nested `run()`, even on another env: `withRuntimeEnv` would reuse the
  outer request's scope, so `run()` uses `withRuntimeRequest`, which always starts one.
- **Reset.** `reset()` empties the bindings in place and deletes every KV key and R2
  object. A captured binding keeps working. Restarting workerd took about 430 ms.
  - Void's D1 keeps its migrated schema. After migrating, the env records `sqlite_master`
    and `sqlite_sequence`. A reset deletes the rows of every app and auth table in one
    batch with foreign keys deferred, and restores `sqlite_sequence`, so AUTOINCREMENT IDs
    continue as after a fresh migrate. It keeps Void's migration tables and `d1_migrations`
    by name, and tables with the `sqlite_` and `_cf_` prefixes, which SQLite and D1
    reserve. An app table such as `_void_events` is emptied.
  - A reset rebuilds instead (drop everything, migrate again) when the schema differs from
    the recorded one, when migrations inserted rows, when the schema has triggers, whose
    `DELETE` side effects can write rows, or when the database has virtual tables, whose
    data lives in shadow tables a `DELETE` doesn't keep consistent.
  - Other D1 bindings have no migrations and are dropped.
  - A reset expects no binding work in flight. A multipart R2 upload started before it can
    still complete after it and bring the object back. The R2 binding can't list open
    uploads, so invalidating them would mean wrapping the bucket. The guide tells tests to
    await uploads before resetting instead.
- **PostgreSQL and MySQL.** These apps get no D1. They pass `DATABASE_URL` in `vars`.
- **Rooms.** With `rooms: true`, the env builds the app's WebSocket routes into a Worker
  and runs it in the same Miniflare as D1, KV and R2, so room callbacks and `run()`
  share one database.
  - The build uses Vite with the app's `resolve` and `define` settings and Void's server
    plugins (the virtual `void/db`, `void/kv` and `void/storage`). Other plugins,
    including framework plugins, are left out: rooms are server modules, and a framework
    plugin would set up a client build. A room that needs a user plugin to compile won't
    build.
  - The build is cached in `node_modules/.cache/void/testing`. The key covers the generated
    entry, Void's version, the lockfile, the plugin options, the env values Vite's `loadEnv()`
    returns in test mode, the `NODE_ENV` Vite builds with, and the resolved Vite
    settings (`mode`, `resolve`, `define`, `envDir`, `envPrefix`). Keying on the loaded values
    rather than the env files covers prefixed shell variables and `${VAR}` references that
    expand from the shell. The config loads on every lookup, so a `define` that reads
    `process.env` counts. Each key keeps a manifest of the files the build read: the Vite config
    and its imports, every module in the output, `?raw` and `?url` imports included, and the
    nearest `package.json` of each app file, whose `imports` and `exports` decide what it
    resolves to. App files count by content, installed packages by size and mtime. A build
    writes to a temporary directory and renames it into place, so parallel test files never see
    half a build. Older builds are pruned after a minute. On the kitchen-sink playground under
    heavy load, a cache hit took 22–170 ms, most of it loading the config, and the first env
    with rooms in a fresh process took 0.9–1.9 s against 3.7–5.3 s with a cold build.
  - The manifest can't see a new file that an `import.meta.glob()` pattern would match, or a
    `tsconfig.json` change. The guide says to delete the cache after those.
  - Lazy start was considered and left out. `env` holds binding objects that Miniflare
    returns asynchronously, so a lazy env would need async access.
  - The generated entry imports the app's `env.ts` and prepares the env before connects and
    actions with `_prepareEnv`, as a framework Worker does, so defaults and conversions
    apply. Unlike the app Worker's boot validation, a value the test left out fails only the
    read of that key, so a test needn't supply every production secret. Rooms get D1, KV,
    R2 and plain `vars`; other bindings, such as queues, aren't created.
  - The generated Worker exports each room class wrapped in a test-only subclass. With
    auth, its `resolveAuthState` reads the user and session the test passes, in place of
    Better Auth; without auth, rooms get no auth runtime, as in production, and
    `connect()` rejects a user. The subclass removes the harness's `x-void-test-*`
    headers before the room sees the request. Actions go through `getRoom()` from the
    Worker's default entrypoint, called over RPC from Node.
  - `room()` takes the route pattern, as `getRoom()` does, and throws for a pattern with no
    room. The test's copy of a room definition is not the one running in workerd, so it
    can't identify the room. When a hook throws during `connect()`, the Worker returns the
    error in a test-only header and `connect()` rejects with it, so a crash isn't mistaken
    for `onBeforeConnect` turning the connection away.
  - Node groups connections by the binding and instance key the Worker resolves, so two
    paths that a route's `key` sends to one instance settle together.
  - The subclass counts the messages and closes each test connection caused. The message
    count is kept on the socket's attachment as well, which survives hibernation. After
    `send()`, `close()`, `connect()` and actions, Node polls the room until those
    callbacks finish, then waits for a marker message on each open socket, so every
    earlier message has arrived. Node polls because workerd holds back WebSocket events
    while a call to the object is running. Close codes come from the room, since
    Miniflare's Node socket can be slow to report a close.
  - `reset()` wipes storage and alarms and closes the sockets of every instance the Worker
    created, including ones only another room reached, without running `onClose`.
  - Room code runs in workerd, so `vi.mock()`, spies, fake timers, the debugger and
    coverage don't reach it. Only string, number and boolean `vars` reach it.
- **Later.** A `runWithEnv(env, fn)` export could put the same scope around bindings from
  `@cloudflare/vitest-pool-workers`, once that supports Vitest 5.

## Built Worker tests (2026-12-14)

`createTestApp()` covers middleware, HTTP routes, pages, assets and real Better Auth
sessions. Tests run in Node and send requests through `@cloudflare/test-server` to
workerd. Keeping this separate from `createTestEnv()` lets function tests keep their
Node request scope, fast resets and module mocks. A built Worker sees Node fetch mocks
only for outbound HTTP requests.

- Build once before running the suite so every file can use the same artifact. Use the
  default Worker from Cloudflare Build Output. Void Pages, TanStack Start, React Router
  and vinext produce it. Pages can prerender into the Worker's assets. Reject static
  sites without a Worker, SvelteKit, Nuxt, Analog, Astro and Node.js, Bun and Deno targets.
- Copy the root config and default Worker to a temporary project. Build Output rejects
  symlinks. The copy keeps deploy artifacts unchanged, isolates the server from the
  project's env files and lets tests add framework queue producers. Storage starts
  empty, so local D1 IDs don't matter. Reserve server env keys as preview does. Apply explicit `vars` before
  dropping unset secrets so resource names stay protected. Supply a fixed test secret
  for Better Auth when omitted.
- Remove Hyperdrive bindings without a local connection string so a provisioned Worker
  can start without credentials. Miniflare reads shell overrides even for configured
  connections. Check for these before startup and reset without modifying the shell.
- The server can open a Cloudflare proxy at startup and on reset. Disable remote access
  on bindings with local implementations and replace remote-only bindings with a Worker
  that throws when called. Check the binding list against the pinned test server when
  updating it.
- Apply Void migrations to the app's D1 and resolve the Better Auth schema once per test
  app. The auth config gets the Worker's vars, with explicit `vars` replacing declared
  ones, so the tables include the fields the Worker adds. A deploy instead applies the
  schema that the build resolved from its shell, so the two agree when the build sees
  the same values. Reset recreates storage, refreshes the URL and bindings and applies
  migrations again. Skip the restart until a test uses `fetch`, `url` or `env`. Reading
  `logs` alone leaves a fresh app untouched. Disposal and failed startup both close the
  server and remove its temporary project.
- Keep the public types independent of the server. Leave auxiliary Workers, custom remote
  fakes, scheduled events, workflow introspection and direct Durable Object storage access
  outside this API. Use `void/email/testing` for inbound email.

## Tests

- `test/unit/testing-env.test.ts` covers:
  - migrations, D1, KV and R2 through `void/db`, `void/kv` and `void/storage`;
  - scope isolation between `run()` calls;
  - the user and session stubs;
  - binding detection and configured names;
  - `vars`, `reset()`, migration failures and `dispose()`;
  - a reset restarting AUTOINCREMENT IDs, keeping foreign keys and the migration records,
    emptying auth tables, and rebuilding a schema a test changed.
- `test/integration/testing-rooms.test.ts` builds a fixture app's room from the built
  package and covers connect, broadcast, `void/db` shared with `run()`, actions without the
  caller's user, closes from either side running `onClose`, rejected connections, hook
  errors, one instance per id and `reset()`. It also checks that a cached build is reused
  and that editing the room or a file it imports builds again.
- `test/integration/testing-app.test.ts` exercises the built Worker, local storage and
  reset, real sessions, outbound HTTP mocks, remote stubs, errors and cleanup.
- `test/integration/vitest-app.test.ts` builds and typechecks a Pages test and runs `vp test` in a copy of a playground app
  against the built package. That covers the export, the schema-aware `void/db` and
  `reset()`. Another case drives the websockets playground's chat room.
- `test/integration/websocket-room-db.test.ts` is the regression test for `void/db` inside a
  room. Through the generated Worker, `onMessage` writes and a `getRoom()` action reads,
  each with `setSession()` and `getBookmark()`. It runs with both the package's `void/db`
  and the one `drizzlePlugin` generates. Two concurrent messages each start without a D1
  session. Without `withRuntimeEnv` around the Durable Object's message callback, it
  fails.

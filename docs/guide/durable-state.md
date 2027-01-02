---
description: 'Share typed state across requests with a Durable Object, such as a cart, room, or rate limiter.'
outline: deep
---

# Durable State

Use a Durable Object when requests need to share state under one name, such as a shopping cart, room, or rate limiter. Void gives you typed methods and stores the object's state between calls.

Create a module in `durable-objects/` with `defineDurableState()`. Void provides a SQLite-backed Cloudflare Durable Object for it. This feature supports native Void apps on Void platforms and direct Cloudflare deployments.

Commit `void.lock.json` when Void adds a resource. Keep its deployed migration entries in their original order.

## Define state and methods

```ts
// durable-objects/counter.ts
import { defineDurableState } from 'void/durable';

export const Counter = defineDurableState({
  initialState: { count: 0 },
  methods: {
    increment(context, amount: number) {
      context.state.count += amount;
      return context.state.count;
    },
    read(context) {
      return context.state.count;
    },
  },
});

export default Counter;
```

Default-export the object returned by `defineDurableState()`.

## Call it from a route

Import your definition and call `get()` with a name to select an object. Method arguments and return values are typed:

```ts
// routes/api/counter.ts
import { defineHandler } from 'void';
import { Counter } from '../../durable-objects/counter';

export const POST = defineHandler(async () => {
  const counter = Counter.get('global');
  const count = await counter.increment(1);
  return { count };
});
```

The same name always resolves to the same Durable Object. Use `getById(id)` when you already have a `DurableObjectId`. For advanced cases, both helpers also accept an explicit `DurableObjectNamespace` as their first argument.

## Execution and persistence

Void loads state before the first operation and runs RPC methods one at a time. After a method, `fetch`, or `alarm` handler succeeds, it saves the updated state.

If the handler or save fails, Void restores `context.state` to its previous value. Direct writes to `context.storage` aren't included in that rollback.

Each method receives:

- `context.state`, which can be mutated or replaced
- `context.env`, the Durable Object environment
- `context.id` and `context.storage`
- `context.setAlarm()` and `context.deleteAlarm()`

Methods named `fetch`, `alarm`, or `constructor` are reserved. Define `fetch` and `alarm` as top-level hooks instead:

```ts
export const Room = defineDurableState({
  initialState: { wakeups: 0 },
  methods: {},
  fetch(context) {
    return Response.json(context.state);
  },
  async alarm(context) {
    context.state.wakeups += 1;
    await context.setAlarm(Date.now() + 60_000);
  },
});

export default Room;
```

### Query PostgreSQL or MySQL in a storage transaction {#query-in-a-storage-transaction}

This method sells one of 100 tickets. It counts the sale in the object's storage and inserts a row in PostgreSQL. If the insert fails, `context.storage.transaction()` rolls back the count:

```ts
// durable-objects/tickets.ts
import { orders } from '@schema';
import { db } from 'void/db';
import { defineDurableState } from 'void/durable';

export const Tickets = defineDurableState({
  initialState: {},
  methods: {
    async order(context, customerId: string) {
      await context.storage.transaction(async (txn) => {
        const sold = (await txn.get<number>('sold')) ?? 0;
        if (sold === 100) {
          throw new Error('Sold out');
        }
        await txn.put('sold', sold + 1);
        await db.insert(orders).values({ customerId });
      });
    },
  },
});

export default Tickets;
```

Queries in a call use one connection. A query inside `storage.transaction()` uses a separate connection, which closes when the callback returns or throws. This also applies to `ctx.storage` in [rooms](./websockets.md#room-storage).

While the callback runs, Cloudflare doesn't deliver data on connections opened before it. With PostgreSQL and MySQL, the callback hangs if it awaits:

- A query on a `createDb()` client that ran a query before the callback. Create the client inside the callback. Its connection stays open after the callback and closes when it has been idle for 10 seconds on PostgreSQL or 60 seconds on MySQL.
- A query on the `tx` of a `db.transaction()` that started before the callback. Start the database transaction inside the callback.
- A query that started before the callback. Await it before the callback.

After 30 seconds, Cloudflare resets the object and the call fails with this error, although your code doesn't call `blockConcurrencyWhile()`:

```txt
A call to blockConcurrencyWhile() in a Durable Object waited for too long. The call was canceled and the Durable Object was reset.
```

A callback that takes longer than 30 seconds for another reason fails with the same error.

If the callback throws after `db.insert()` succeeded, the storage writes are rolled back and the row is not. Do the insert last.

## State migrations

Version the persisted value when its shape changes. Versions start at `1`, must be contiguous, and run in order before an operation handles the migrated state.

```ts
export const Counter = defineDurableState({
  initialState: { count: 0, label: 'Counter' },
  version: 2,
  migrations: [
    {
      version: 1,
      migrate(old) {
        return { count: (old as { count: number }).count, label: 'Counter' };
      },
    },
    {
      version: 2,
      migrate(old) {
        return { ...(old as { count: number; label: string }), label: 'Total' };
      },
    },
  ],
  methods: {
    read(context) {
      return context.state;
    },
  },
});

export default Counter;
```

State migrations update the values stored in each object. Adding, renaming, or removing a Durable Object class requires a separate Cloudflare migration.

## Deploy a class migration

When you deploy directly to Cloudflare, Void records generated class migrations in `void.lock.json`. Keep deployed migrations in their original order. Deleting a class permanently deletes its stored data.

If Void asks for an atomic deployment on an existing Worker, review the pending migration. The new version will receive traffic before Void checks readiness, and you cannot roll back across the migration.

Leave `cloudflare.durable_objects.code_update_strategy` in your config. If you set it, Void warns you and uses [Cloudflare's default](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/) for the atomic deployment. Active objects can keep running the previous code for up to five minutes.

Run the migration with a one-time atomic deploy.

```sh
void deploy --platform cloudflare --atomic
```

Omit `--atomic` on your next staged deploy. Void applies your configured strategy again.

## Deploy updates to active objects

For staged deployments directly to Cloudflare, you can give active objects time to finish work before they switch to the new code. For example, a room hosting a call can keep running for up to an hour.

```ts
// void.config.ts
import { defineConfig } from 'void/config';

export default defineConfig({
  cloudflare: {
    durable_objects: {
      bindings: [],
      code_update_strategy: { mode: 'deferred', max_delay: 3600 },
    },
  },
});
```

Keep any existing bindings in the array. Void adds inferred bindings. The strategy applies to all Durable Objects in the Worker when the deployment switches traffic. Use `mode: 'immediate'` to reset active objects right away. Omit the strategy to keep Cloudflare's default.

Cloudflare accepts the strategy on a separate deployment request. When Void publishes a version in the upload request, including [atomic deployments](#deploy-a-class-migration) and some first deployments, it skips the setting and warns you. Void platforms do not support this setting.

## Rename a file while keeping its state

Before renaming a deployed definition, run:

```sh
void info
```

For `durable-objects/counter.ts`, Void prints:

```text
To preserve this resource when moving its code, add this to 'defineDurableState':
  name: "counter",
```

Add that property to the existing definition:

```ts
export const Counter = defineDurableState({
  name: 'counter',
  initialState: { count: 0 },
  methods: {
    read(context) {
      return context.state.count;
    },
  },
});

export default Counter;
```

Rename the file within `durable-objects/`, update its imports, and deploy. Keep `name: 'counter'` and the names passed to `Counter.get()` unchanged to preserve the stored state.

`name` is optional. Use a static string, either inline or in a local `const`, containing words that start with a letter, such as `'shopping-cart'`. Names must produce distinct Worker classes and bindings. Changing an existing resource's `name` selects a different resource.

If you already moved the file, `void info` also shows resources recorded in `void.lock.json` without a matching definition. Identify the original resource and use its suggested name. If no name can be suggested, restore the original file from source history and run `void info` before moving it again. Keep the existing lock and migration history.

## Deployment support

Typed state works in local development, on Void platforms, and in direct Cloudflare deploys of native Void apps. Use `void deploy` for a Void platform or `void deploy --platform cloudflare` for your own Cloudflare account.

On a Void platform, each class keeps its storage across deployments and rollbacks. A rollback restores the class code and keeps the current stored data. Removing a definition makes the class inactive; adding it again with the same resource name restores access to its data. The data stays until you [delete the class](#delete-a-class-you-no-longer-use) or the project.

A project supports up to 32 Durable Object classes. Each [WebSocket route](./websockets.md) counts as one, and so does [`void/live`](./live.md). Removed classes count until you [delete them](#delete-a-class-you-no-longer-use). Keep resource names and instance names stable to preserve data. Upgrade an older Void installation before deploying an app that uses custom Durable Objects.

Custom Durable Object modules are not supported in meta-frameworks or on Node.js, Bun, and Deno.

This is separate from [typed WebSocket routes](./websockets.md), which also run in SQLite-backed Durable Objects and [keep their storage](./websockets.md#room-storage) across deploys.

### Delete a class you no longer use

Say you removed `durable-objects/cart.ts` and deployed. On a Void platform, find what it left behind:

```sh
void project durable-objects list
```

```text
  class                  from               status   last deployed   rollback targets
● CounterDurableObject   durable-objects/   in use   2 hours ago
○ CartDurableObject      durable-objects/   unused   3 days ago      1 deployment

  shop uses 2 of 32 classes. Unused classes keep their data until you delete them.
```

Delete the unused class and everything it stored:

```sh
void project durable-objects delete CartDurableObject
```

::: warning This can't be undone
You also lose rollback to every older deployment that uses the class, because each one needs that storage to run. The prompt lists them before you confirm.
:::

Only the project owner and project administrators can delete a class, and only once the live deployment no longer uses it. If you add the class back later, it starts empty.

If you've used all 32 and want to replace a class the live app still uses, deploy without it first. Then delete it and deploy the new one. [Command reference](../reference/cli/project.md#void-project-durable-objects)

## Native Durable Object classes

Use `defineDurableObject` to keep a native Cloudflare class, including classes extending Cloudflare Agents. Void discovers its binding and exports the class without replacing its constructor, lifecycle, or RPC methods. Like Durable State, this supports Void platforms and direct Cloudflare deployments.

```ts
// durable-objects/workspace.ts
import { DurableObject } from 'cloudflare:workers';
import { defineDurableObject } from 'void/durable';

class WorkspaceObject extends DurableObject {
  async fetch() {
    return new Response('Workspace');
  }
}

export const Workspace = defineDurableObject({
  name: 'workspace',
  class: WorkspaceObject,
});
export default Workspace;
```

Call `Workspace.get('project-id')` from a server handler to obtain its typed stub. Keep the resource name and instance name stable across deployments to retain storage.

---
description: 'Keep a value for one request with requestLocal.'
outline: deep
---

# Request State

Some values belong to one request, such as a cache of the reads it made. `requestLocal()` from `void` keeps one per request, in every route, middleware, page loader and background handler.

Read request locals in server code (routes, middleware, loaders, actions); pass what a component needs through loader props.

## A request cache {#a-request-cache}

Middleware, a page loader and an API helper can all ask for the same author in one request. Keep the reads in a request local, and KV is read once per request:

```ts
// src/request-cache.ts
import { requestLocal } from 'void';

const entries = requestLocal(() => new Map<string, Promise<unknown>>());

/** Loads `key` once per request; later calls share the promise. */
export function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
  const map = entries.get();
  const hit = map.get(key) as Promise<T> | undefined;
  if (hit) return hit;
  const pending = load();
  map.set(key, pending);
  return pending;
}
```

```ts
// routes/api/authors/[username].ts
import { defineHandler } from 'void';
import { kv } from 'void/kv';
import { cached } from '../../../src/request-cache';

type Author = { username: string; name: string };

export const GET = defineHandler(async (c) => {
  const username = c.req.param('username');
  if (!username) return c.notFound();
  const author = await cached(`author:${username}`, () => kv.get<Author>(`author:${username}`));
  return author ? c.json(author) : c.notFound();
});
```

Declare a request local once, at module scope. `init` runs on the first `.get()` in each request, and its return type is the local's type. `.set(value)` replaces the value for the rest of the request. The handle is the key, so another module can't read or overwrite your value unless you export the handle.

## What counts as a request {#what-counts-as-a-request}

One request is one invocation of your Worker:

| Entry point                                    | Scope                                                      |
| ---------------------------------------------- | ---------------------------------------------------------- |
| HTTP: middleware, route handlers, page loaders | One per incoming request. Rewrites and fallbacks share it. |
| `defer()` streaming                            | Its page request, while chunks stream.                     |
| [WebSocket rooms](./websockets.md)             | The upgrade, and each message and close, on their own.     |
| [Cron jobs](./jobs.md)                         | One per run.                                               |
| [Queue consumers](./queues.md)                 | One per batch.                                             |
| [Inbound email](./email/receiving.md)          | One per message.                                           |
| [`testEnv.run()`](./testing.md#request-state)  | One per `run()`.                                           |

## Outside a request {#outside-a-request}

`.get()` and `.set()` throw when no request is running, such as at module top level, in `void.config.ts` or in a build script:

```txt
Error: requestLocal.get() ran outside a request. Requests begin when Void receives an HTTP request, cron run, queue batch, email, WebSocket message or Durable Object call. In tests, call it inside testEnv.run().
```

An error at the line that's wrong is easier to fix than a value that's quietly missing. `getUser()` and `getSession()` from `void/auth` still return `null` outside a request.

## Known limits {#known-limits}

- A package that loads twice, once bundled and once external, creates two handles, like any module-level value. Each copy then has its own value.

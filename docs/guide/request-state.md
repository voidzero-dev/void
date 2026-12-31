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

## Your own AsyncLocalStorage {#async-local-storage}

A library may keep its value in its own `AsyncLocalStorage`, such as an i18n library's current locale. Set it in middleware by running `next()` inside `run()`:

```ts
// src/locale.ts
import { AsyncLocalStorage } from 'node:async_hooks';

export const locale = new AsyncLocalStorage<string>();
```

```ts
// middleware/01.locale.ts
import { defineMiddleware } from 'void';
import { locale } from '../src/locale';

export default defineMiddleware((c, next) => {
  const lang = c.req.header('accept-language')?.startsWith('fr') ? 'fr' : 'en';
  return locale.run(lang, () => next());
});
```

The value holds for the rest of the request, including work that finishes after the first HTML is sent. Route handlers, page loaders and `defer()` resolvers can read it, and so can components while the page renders on the server, including Suspense boundaries that React streams after the shell:

```ts
// pages/index.server.ts
import { defineHandler, defer } from 'void';
import { locale } from '../src/locale';

export const loader = defineHandler(() => ({
  greeting: locale.getStore() === 'fr' ? 'Bonjour' : 'Hello',
  today: defer(async () =>
    new Intl.DateTimeFormat(locale.getStore(), { dateStyle: 'long' }).format(new Date()),
  ),
}));
```

Overlapping requests each see their own value. Request locals read during the render work the same way. Components also render in the browser, which has no request store, so pass what they show through loader props.

A [`fetch()` to your own app](./typed-fetch.md#isomorphic-fetch-during-ssr) sees the value of the code that calls it, also while its answer streams.

For state your own code keeps, prefer `requestLocal()`. It also covers cron runs, queue batches, email and WebSocket messages, and it throws outside a request instead of returning `undefined`.

## What counts as a request {#what-counts-as-a-request}

One request is one invocation of your Worker:

| Entry point                                                                     | Scope                                                      |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| HTTP: middleware, route handlers, page loaders                                  | One per incoming request. Rewrites and fallbacks share it. |
| [`fetch()` calls to your own app](./typed-fetch.md#isomorphic-fetch-during-ssr) | One per call, on its own.                                  |
| Page rendering and `defer()` streaming                                          | Its page request, while chunks stream.                     |
| [WebSocket rooms](./websockets.md)                                              | The upgrade, and each message and close, on their own.     |
| [Durable State](./durable-state.md)                                             | One per method call, `fetch` and alarm.                    |
| [Workflows](./workflows.md)                                                     | The run, and each attempt of a step, on their own.         |
| [Cron jobs](./jobs.md)                                                          | One per run.                                               |
| [Queue consumers](./queues.md)                                                  | One per batch.                                             |
| [Inbound email](./email/receiving.md)                                           | One per message.                                           |
| [`testEnv.run()`](./testing.md#request-state)                                   | One per `run()`.                                           |
| [`beginRequest()`](../reference/api/handlers.md#beginrequest-fn)                | One per call, where Void started none.                     |

## Outside a request {#outside-a-request}

`.get()` and `.set()` throw when no request is running, such as at the top of a file, in `void.config.ts` or in a build script:

```txt
Error: requestLocal.get() ran outside a request. Call it inside a handler, not at the top of a file. Void begins one for an HTTP request, cron run, queue batch, email, WebSocket route event, Durable State call or workflow step, but not for a native Durable Object class. Begin one there with beginRequest() from void. In tests, call it inside testEnv.run().
```

The top of a file runs once and its values stay for every later request, so it has no request. That includes routes, pages, layouts, jobs and queue consumers, which load when a request first needs them. Move the call into the handler:

```ts
// routes/theme.ts
import { defineHandler, requestLocal } from 'void';

const theme = requestLocal(() => 'light');
// theme.get() throws here.

export const GET = defineHandler(() => ({ theme: theme.get() }));
```

A file that you load yourself with `import()` in a handler can run in that handler's request the first time. Don't read request state at the top of such a file.

A [native Durable Object class](./durable-state.md#native-requests) runs outside a request too. Pass its work to `beginRequest()` from `void`.

A timer belongs to the request that created it. One that you create in a route keeps that route's request locals and signed-in user, also when it calls `beginRequest()`. On Cloudflare, a listener on a WebSocket runs outside a request, also when a route added it. A listener on your own `EventTarget` or `AbortController` runs in the request that dispatches the event, which can be another user's.

An error at the line that's wrong is easier to fix than a value that's quietly missing. `getUser()` and `getSession()` from `void/auth` still return `null` outside a request.

## Known limits {#known-limits}

- Frameworks other than React Router load their route files themselves. The top of such a file can still run in the request that first needs it, so don't read request state there.
- A React Router app with its own `cloudflare.main` still loads every route file in the first visitor's request. Don't read request state at the top of its files either.
- A package that loads twice, once bundled and once external, creates two handles, like any module-level value. Each copy then has its own value.

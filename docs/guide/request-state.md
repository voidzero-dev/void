---
description: 'Keep a value for one request with requestLocal.'
outline: deep
---

# Request State

Some values belong to one request: a cache of the reads it made, a CSP nonce. `requestLocal()` from `void` keeps one per request, in every route, middleware, page loader and background handler.

## A request cache {#a-request-cache}

A page loader, a layout and an API helper can all ask for the same author in one request. Keep the reads in a request local, and KV is read once per request:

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
import { authors } from '../../../src/authors';
import { cached } from '../../../src/request-cache';

export const GET = defineHandler(async (c) => {
  const username = c.req.param('username');
  if (!username) return c.notFound();
  const author = await cached(`author:${username}`, () => authors.get(username));
  return author ? c.json(author) : c.notFound();
});
```

Declare a request local once, at module scope. `init` runs on the first `.get()` in each request, and its return type is the local's type. `.set(value)` replaces the value for the rest of the request. The handle is the key, so another module can't read or overwrite your value unless you export the handle.

## A CSP nonce {#a-csp-nonce}

A nonce must be the same everywhere it's used in one request: the header, the scripts Void renders, and your own components. A request local with a lazy `init` gives you one value per request, whoever reads it first:

```ts
// src/csp.ts
import { requestLocal } from 'void';

export const cspNonce = requestLocal(() =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16)))),
);
```

```ts
// middleware/01.csp.ts
import { defineMiddleware } from 'void';
import { cspNonce } from '../src/csp';

export default defineMiddleware(async (c, next) => {
  const nonce = cspNonce.get();
  // Void's renderers read this key.
  c.set('secureHeadersNonce', nonce);
  c.header('Content-Security-Policy', `script-src 'self' 'nonce-${nonce}'`);
  await next();
});
```

```tsx
// src/components/analytics-tag.tsx
import { cspNonce } from '../csp';

export function AnalyticsTag() {
  return <script nonce={cspNonce.get()} src="/a.js" async />;
}
```

The component needs no Hono context. It reads the same nonce in a [rewritten](./edge/rewrites.md) route and in a `defer()` chunk streamed after the response starts. See [Content Security Policy](./pages-routing/head.md#content-security-policy) for the policy itself.

## What counts as a request {#what-counts-as-a-request}

One request is one invocation of your Worker or one of its Durable Objects:

| Entry point                                                         | Scope                                                      |
| ------------------------------------------------------------------- | ---------------------------------------------------------- |
| HTTP: middleware, handlers, page loaders, actions, render           | One per incoming request. Rewrites and fallbacks share it. |
| `defer()` streaming                                                 | Its page request, while chunks stream.                     |
| [WebSocket rooms](./websockets.md)                                  | The upgrade, and each message and close, on their own.     |
| [Cron jobs](./jobs.md)                                              | One per run.                                               |
| [Queue consumers](./queues.md)                                      | One per batch.                                             |
| [Inbound email](./email/receiving.md)                               | One per message.                                           |
| [Durable state](./durable-state.md) and [workflows](./workflows.md) | One per call; one per workflow invocation.                 |
| Prerendering at build                                               | Each prerendered page.                                     |
| [`testEnv.run()`](./testing.md#request-state)                       | One per `run()`.                                           |

Framework apps such as Astro, SvelteKit, Nuxt, React Router, TanStack Start and vinext get one request per incoming request, cron run and queue batch too. Their `void/db` reads D1 from the primary, since Void carries no [D1 bookmark](./database/d1.md#read-replication) for them.

## Outside a request {#outside-a-request}

`.get()` and `.set()` throw when no request is running, such as at module top level, in `void.config.ts` or in a build script:

```txt
Error: requestLocal.get() ran outside a request. Requests begin when Void receives an HTTP request, cron run, queue batch, email, WebSocket message or Durable Object call. In tests, call it inside testEnv.run().
```

An error at the line that's wrong is easier to fix than a value that's quietly missing. `getUser()` and `getSession()` from `void/auth` still return `null` outside a request.

## Known limits {#known-limits}

- A package that loads twice, once bundled and once external, creates two handles, like any module-level value. Each copy then has its own value.

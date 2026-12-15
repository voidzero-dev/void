---
description: 'Keep a value for one request with requestLocal, and run work after the response is sent with afterResponse.'
outline: deep
---

# Request State

Some values belong to one request: a cache of the reads it made, the events it will publish, a CSP nonce. Some work should wait until the response is sent, such as publishing those events or writing analytics. `requestLocal()` and `afterResponse()` from `void` cover both, in every route, middleware, page loader and background handler.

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

## Work after the response {#work-after-the-response}

Live subscribers refetch when an event arrives, so an event sent before the write lands shows them stale data. Hold publishes for the request, and send them once the response is done, when every write the handler awaited has finished:

```ts
// src/held-publishes.ts
import { afterResponse, requestLocal } from 'void';
import { live } from './live';

type HeldPublish = Parameters<typeof live.publish>;

const held = requestLocal<Array<HeldPublish> | null>(() => null);

export function publishAfterWrites(...publish: HeldPublish): void {
  let queue = held.get();
  if (!queue) {
    queue = [];
    held.set(queue);
    afterResponse(async () => {
      for (const args of held.get() ?? []) await live.publish(...args);
    });
  }
  queue.push(publish);
}
```

```ts
// routes/api/posts/[id].ts
import { defineHandler } from 'void';
import { publishAfterWrites } from '../../../src/held-publishes';
import { savePost } from '../../../src/posts';

export const PUT = defineHandler(async (c) => {
  const id = c.req.param('id') ?? '';
  const { title } = await c.req.json<{ title: string }>();
  publishAfterWrites(`post:${id}`, { title }, { type: 'updated' });
  await savePost(id, title); // the event goes out after this
  return c.json({ ok: true });
});
```

The first hold registers the callback, so a request that publishes nothing does no extra work. The callback runs on every outcome, so if a later write throws, the held events still go out for the writes that did finish. To publish all or nothing, call `publishAfterWrites` after the last write.

`afterResponse(callback)` runs `callback`:

- **After the response.** After the last byte of the body is sent, including [`defer()`](./pages-routing/loaders.md) chunks, when the client disconnects, or when the handler throws. A response that needs no callback is sent untouched.
- **In the same request.** Request locals, `getUser()` and bindings read the same as they did in the handler.
- **In order, side by side.** Callbacks start in the order you registered them and run concurrently, so a slow one doesn't hold up the others. A callback can register another.
- **Isolated.** A callback that throws is logged with its request line, such as `[void] afterResponse callback failed after PUT /api/posts/12:`, and the others still run. The response has already gone out.

Void adds no time limit of its own. On Cloudflare, callbacks run inside the request's `waitUntil`, which Workers stops 30 seconds after the response ends or the client leaves, and their CPU time counts toward the request's limit. On a Void platform, the plan's CPU limit covers them. `vp dev` runs callbacks the same way and warns when one is still running at 30 seconds. On the Node, Bun and Deno targets, callbacks run in the server process after the response closes, with no cutoff; work still running when the process exits is lost.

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

| Entry point                                                         | Scope                                                      | `afterResponse` runs                                |
| ------------------------------------------------------------------- | ---------------------------------------------------------- | --------------------------------------------------- |
| HTTP: middleware, handlers, page loaders, actions, render           | One per incoming request. Rewrites and fallbacks share it. | After the last body byte, a disconnect or an error. |
| `defer()` streaming                                                 | Its page request, while chunks stream.                     | After the last deferred chunk.                      |
| [Live streams](./live.md)                                           | `live.publish()` belongs to the request that calls it.     | After that request's response.                      |
| [WebSocket rooms](./websockets.md)                                  | The upgrade, and each message and close, on their own.     | After that message's handler settles.               |
| [Cron jobs](./jobs.md)                                              | One per run.                                               | After the handler settles.                          |
| [Queue consumers](./queues.md)                                      | One per batch.                                             | After the batch handler settles.                    |
| [Inbound email](./email/receiving.md)                               | One per message.                                           | After the handler settles.                          |
| [Durable state](./durable-state.md) and [workflows](./workflows.md) | One per call; one per workflow invocation.                 | After the call or invocation settles.               |
| Prerendering at build                                               | Each prerendered page.                                     | Before the build moves on.                          |
| [`testEnv.run()`](./testing.md#request-state)                       | One per `run()`.                                           | Before `run()` resolves.                            |

Framework apps such as Astro, SvelteKit, Nuxt, React Router, TanStack Start and vinext get one request per incoming request, cron run and queue batch too. Their `void/db` reads D1 from the primary, since Void carries no [D1 bookmark](./database/d1.md#read-replication) for them.

## Outside a request {#outside-a-request}

`.get()`, `.set()` and `afterResponse()` throw when no request is running, such as at module top level, in `void.config.ts` or in a build script:

```txt
Error: requestLocal.get() ran outside a request. Requests begin when Void receives an HTTP request, cron run, queue batch, email, WebSocket message or Durable Object call. In tests, call it inside testEnv.run().
```

An error at the line that's wrong is easier to fix than a value that's quietly missing. `getUser()` and `getSession()` from `void/auth` still return `null` outside a request.

## Known limits {#known-limits}

- A live stream route's own callbacks wait for the stream to close. Register them in the request that publishes instead.
- A package that loads twice, once bundled and once external, creates two handles, like any module-level value. Each copy then has its own value.
- Miniflare doesn't stop callbacks at 30 seconds, which is why `vp dev` warns instead. Framework dev servers, such as Astro's or SvelteKit's, don't warn.
- Void watches the body only when a callback is waiting as the handler returns. A callback registered later from inside the body's own stream, such as in Hono's `stream()` or `streamSSE()`, starts while the stream is still sending. Register one before returning, or stream with [`defer()`](./pages-routing/loaders.md), whose chunks Void waits for.
- To know when the last byte is sent, Void streams the body of a response with callbacks waiting. A numeric `Content-Length` on a body without a `Content-Encoding` is kept. Any other body goes out chunked, even if Workers would have sent its length. That includes a proxied `fetch()` response that arrived compressed, and a body you compressed yourself with `encodeBody: 'manual'`.
- While callbacks are waiting, a `Content-Length` that doesn't match the bytes the body sends gets the client an empty reply.

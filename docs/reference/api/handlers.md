---
description: 'Define HTTP handlers, middleware, validation, scheduled jobs, queues, and rendering.'
outline: deep
---

# Handlers and Middleware {#handlers}

Imported from `"void"` or `"void/handler"`.

## `defineHandler(handler)` {#definehandler-handler}

Wraps a route handler function. The handler receives a [`CloudContext`](./types.md#cloudcontext) and can return a plain value (auto-converted to a Response) or use the Hono `c.json()` / `c.text()` APIs directly.

```ts
import { defineHandler } from 'void';

export const GET = defineHandler((c) => {
  return { message: 'hello' };
});
```

**Signature:**

```ts
function defineHandler<R>(handler: (c: CloudContext) => R): TypedHandler<{}, R>;
```

## `defineHandler(middleware..., handler)` {#definehandler-middleware-handler}

Composes up to 5 per-route middleware with a final handler. Middleware runs in order before the handler.

```ts
export const GET = defineHandler(authMiddleware, rateLimiter, (c) => {
  return { ok: true };
});
```

## `defineHandler.withValidator(validators)` {#definehandler-withvalidator-validators}

Creates a handler with input validation using any [Standard Schema](https://github.com/standard-schema/standard-schema) compatible library (zod, valibot, arktype, etc.). Returns a curried function that accepts the handler.

Validated input is passed as the second argument to the handler.

```ts
import * as v from 'valibot';
import { defineHandler } from 'void';

export const POST = defineHandler.withValidator({
  body: v.object({
    name: v.pipe(v.string(), v.minLength(1)),
    email: v.pipe(v.string(), v.email()),
  }),
})((c, { body }) => {
  return { received: body.name };
});
```

**Signature:**

```ts
function withValidator<V extends ValidatorSlots>(
  validators: V,
): <R>(handler: (c: CloudContext, input: HandlerInput<V>) => R) => TypedHandler<V, R>;
```

**Type: `ValidatorSlots`**

```ts
interface ValidatorSlots {
  body?: StandardSchemaV1;
  query?: StandardSchemaV1;
  params?: StandardSchemaV1;
}
```

**Type: `HandlerInput<V>`**

The inferred output types of each validator slot. For a `ValidatorSlots` with `body` and `query`, the input object has `{ body: ..., query: ... }` with types inferred from the schema output.

## `definePageAction(handler, options)` {#definepageaction-handler-options}

Pass `{ reload: false }` when the caller needs a result and the page's existing data is still current. For example, a client can ask for the server's time while keeping the page open.

```ts
import { defineHandler, definePageAction } from 'void';

export const actions = {
  serverTime: definePageAction(
    defineHandler(() => new Date()),
    { reload: false },
  ),
};
```

On success, `action()` returns the date in `reply.result` and skips the page loader. For a complete server and client example, see [Returning a result without refreshing](../../guide/pages-routing/actions-and-forms.md#returning-a-result-without-refreshing).

## `defineMiddleware(handler)` {#definemiddleware-handler}

Type-safe wrapper for Hono middleware.

```ts
import { defineMiddleware } from 'void';

export default defineMiddleware(async (c, next) => {
  console.log(`${c.req.method} ${c.req.path}`);
  await next();
});
```

**Signature:**

```ts
function defineMiddleware(handler: MiddlewareHandler<CloudEnv>): MiddlewareHandler<CloudEnv>;
```

## `basicAuth(options)` {#basicauth-options}

Built-in Basic authentication middleware for temporary site gates and pre-launch protection. Use it from `middleware/` with credentials from `void/env` to protect the whole app, or pass it to `defineHandler()` for a single route.

Void’s reserved `/__void` endpoints use their own authentication and are excluded from Basic auth.

When credentials come from `void/env`, read them inside synchronous functions so Void can bind the environment before each request. Return a string. Void treats `undefined` as an unset option. Any other non-string value, including a Promise, causes a server error.

An empty or missing `username` allows password-only access. An empty or missing `password` causes a server error.

For app-specific bypasses such as health checks or public webhooks, compose that logic in your own middleware before calling `basicAuth()`.

```ts
// env.ts
import { defineEnv, string } from 'void/env';

export default defineEnv({
  BASIC_AUTH_USERNAME: string(),
  BASIC_AUTH_PASSWORD: string(),
});
```

```ts
// middleware/01.basic-auth.ts
import { basicAuth } from 'void';
import { env } from 'void/env';

export default basicAuth({
  username: () => env.BASIC_AUTH_USERNAME,
  password: () => env.BASIC_AUTH_PASSWORD,
  realm: 'Preview',
});
```

**Signature:**

```ts
function basicAuth(options: {
  username: string | (() => string);
  password: string | (() => string);
  realm?: string | (() => string);
  message?: string | (() => string);
}): MiddlewareHandler<CloudEnv>;
```

## `defineScheduled(handler)` {#definescheduled-handler}

Wraps a Cloudflare [Scheduled handler](https://developers.cloudflare.com/workers/runtime-apis/handlers/scheduled/) with type inference.

```ts
import { defineScheduled } from 'void';

export default defineScheduled(async (controller, env, ctx) => {
  const { results } = await env.DB.prepare('SELECT * FROM stale').all();
  // ...
});
```

**Signature:**

```ts
function defineScheduled(
  handler: (
    controller: ScheduledController,
    env: CloudEnv['Bindings'],
    ctx: ExecutionContext,
  ) => unknown | Promise<unknown>,
): ScheduledFn;
```

## `defineQueue<T>(handler)` {#definequeue-t-handler}

Wraps a [queue](../../guide/queues.md) consumer handler with typed message bodies. The generic `<T>` defines the message body type, which flows through to the typed `queues` proxy for `send()` calls.

```ts
import { defineQueue } from 'void';

export default defineQueue<{ to: string; subject: string }>(async (batch, env) => {
  for (const msg of batch.messages) {
    console.log(`Send to ${msg.body.to}: ${msg.body.subject}`);
  }
});
```

**Signature:**

```ts
function defineQueue<T>(
  handler: (batch: QueueBatch<T>, env: CloudEnv['Bindings']) => void | Promise<void>,
): TypedQueueHandler<T>;
```

## `defineRender(handler)` {#definerender-handler}

Wraps an SSR render entry. The second argument provides pre-built `<head>` and `<body>` asset tags for injecting client scripts and styles.

```ts
import { defineRender } from "void";
import { renderToString } from "react-dom/server";

export default defineRender((c, assetTags) => {
  const html = renderToString(<App />);
  return c.html(`<!DOCTYPE html>
    <html><head>${assetTags.css}${assetTags.preloads}</head>
    <body><div id="root">${html}</div>${assetTags.body}</body></html>`);
});
```

**Signature:**

```ts
function defineRender(
  handler: (c: CloudContext, assetTags: RenderAssetTags) => Response | Promise<Response>,
): RenderFn;
```

**Type: `RenderAssetTags`**

```ts
interface RenderAssetTags {
  css: string; // Stylesheet links for <head>
  preloads: string; // Modulepreload and dev client tags for <head>
  body: string; // Script tags for before </body>
}
```

## `defineHead<P>(handler)` {#definehead-p-handler}

Use `defineHead<Props>()` in a page’s `.server.ts` file when its title or metadata comes from the loader. The callback receives the request’s [`CloudContext`](./types.md#cloudcontext) and the loader props, and returns a [`HeadConfig`](./types.md#headconfig). Here the browser tab uses the title of the post being read.

```ts
import { defineHandler, defineHead } from 'void';
import type { InferProps } from 'void';
import type { PageParams } from 'void/routes';

export type Props = InferProps<typeof loader>;

export const loader = defineHandler(async (c) => {
  const { slug } = c.req.param() as PageParams<'/posts/[slug]'>;
  const post = await getPost(slug);
  return { post };
});

export const head = defineHead<Props>((c, props) => {
  return {
    title: props.post.title,
    meta: [
      { name: 'description', content: props.post.excerpt },
      { property: 'og:title', content: props.post.title },
    ],
  };
});
```

**Signature:**

```ts
function defineHead<P = Record<string, unknown>>(
  handler: (c: CloudContext, props: P) => HeadConfig | undefined,
): (c: CloudContext, props: P) => HeadConfig | undefined;
```

## `requestLocal<T>(init)` {#requestlocal-t-init}

Creates a value that lives for one request. Declare it once at module scope. `init` runs on the first `.get()` in each request. Both methods throw outside a request. See [Request State](../../guide/request-state.md).

```ts
import { defineHandler, requestLocal } from 'void';

const reads = requestLocal(() => ({ count: 0 }));

export const GET = defineHandler((c) => {
  reads.get().count++;
  return c.json(reads.get());
});
```

**Signature:**

```ts
function requestLocal<T>(init: () => T): RequestLocal<T>;
```

## `RequestLocal<T>` {#requestlocal-t}

```ts
interface RequestLocal<T> {
  /** This request's value. Runs `init` on the first read. Throws outside a request. */
  get(): T;
  /** Replaces this request's value. Throws outside a request. */
  set(value: T): void;
}
```

## `beginRequest(fn)` {#beginrequest-fn}

Runs `fn` in a [request](../../guide/request-state.md) and returns what it returns. If that is a database query, `beginRequest()` runs it in the request and returns a promise of its result. Use it where Void starts no request, such as in a native Durable Object class, so that `requestLocal()` works. See [Background work and request state](../../guide/durable-state.md#native-requests).

| Where you call it                                                                                                   | What it does                 |
| ------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| In a request that Void started, such as a route, page, middleware, cron job, queue consumer or Durable State method | Runs `fn` in that request.   |
| Outside a request, such as in a `defineDurableObject()` class                                                       | Starts a new, empty request. |
| Inside a request that another `beginRequest()` started                                                              | Starts a new, empty request. |

In an empty request, `getUser()` returns `null` and `requestLocal()` values start with their `init`.

In a request that Void started, nothing changes for `fn`. `beginRequest()` doesn't sign the user out: `getUser()` returns the same user, and [`callApp()`](../../guide/calling-another-app.md) calls for that user.

A package you install can bundle its own copy of Void and call `beginRequest()` from it. With void 1.22 or older in your app, it throws before it runs `fn`:

```txt
Error: beginRequest() needs Void's server runtime, which isn't loaded here. A Worker with its own entry needs the nodejs_als or nodejs_compat flag. In tests, call it inside testEnv.run(). If a dependency calls it, the app may need a newer version of void.
```

With void 1.17 to 1.22, it still works inside a request that Void started, such as a route. Update `void` in your app to use it anywhere else. The `void/db` of an older version keeps one PostgreSQL or MySQL connection for the whole request, and a query on it inside `ctx.blockConcurrencyWhile()` would wait until that call ends.

A timer that you create in a route keeps that route's request, with its signed-in user, also when it calls `beginRequest()`.

A WebSocket listener doesn't, on Cloudflare. It runs outside a request, also when a route added it, so `beginRequest()` starts an empty one there, without a user. On other targets, such as Node.js, it can still run in the route's request.

A listener on your own `EventTarget` or `AbortController` runs in the request that dispatches the event. That can be another user's request, and then `getUser()` returns that other user. If a listener needs the user of the route that added it, read the user in the route and pass it on.

```ts
import { beginRequest } from 'void';
import { sendReminders } from '../src/reminders';

export async function onTimer() {
  await beginRequest(() => sendReminders());
}
```

**Signature:**

```ts
function beginRequest<T>(
  fn: () => T,
): T extends { then: (...args: never) => unknown } ? Promise<Awaited<T>> : T;
```

## `waitUntil(promise)` {#waituntil-promise}

Keeps the current invocation alive until `promise` settles, without delaying the response. Works in any code that runs during a request, including cron jobs, queue consumers and WebSocket hooks. On Cloudflare it also works outside one, such as in a native Durable Object class; on other targets it throws there. A rejection is logged, not thrown. See [Background work](../../guide/server-routing.md#background-work).

If it throws, a database query that you passed to it hasn't run, so you can catch the error and await the query instead.

If a package you install brings its own copy of Void and your app uses void 1.22 or older, import the package at the top of your Worker. When it loads during a request instead, its first `waitUntil()` outside a request that Void started throws.

```ts
import { defineHandler, waitUntil } from 'void';

export const POST = defineHandler(async (c) => {
  const event = await c.req.json<{ name: string }>();
  waitUntil(fetch('https://analytics.example.com/events', { method: 'POST', body: event.name }));
  return c.body(null, 204);
});
```

**Signature:**

```ts
function waitUntil(promise: Promise<unknown>): void;
```

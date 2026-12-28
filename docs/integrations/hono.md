---
description: 'Void route handlers run on Hono. Add hono to your app when your code imports from it directly.'
outline: deep
---

# Hono

Void handlers run on [Hono](https://hono.dev). Add `hono` to your app’s dependencies to import its middleware and helpers.

```bash
npm install hono
```

Void already exports [HTML templates](../reference/api/html.md) from `void/html` and [JSX for route handlers](../guide/server-routing.md#jsx-handlers) from `void/jsx`. You only need to install Hono for direct `hono/*` imports. Void works with [Hono 4 and Hono 5](#hono-4-and-hono-5).

## Built-in Middleware

Suppose a dashboard at `https://example.com` loads products from your API. Apply Hono's CORS middleware to those requests.

```ts
// middleware/01.cors.ts
import { cors } from 'hono/cors';
import { defineMiddleware } from 'void';

const apiCors = cors({ origin: 'https://example.com' });

export default defineMiddleware((c, next) =>
  c.req.path.startsWith('/api/') ? apiCors(c, next) : next(),
);
```

The dashboard can now read responses under `/api/`. Other pages keep their existing caching behavior. With a specific origin, `cors()` adds `Vary: Origin`, and Void skips [shared revalidation](../guide/edge/revalidation.md) for those responses.

Your middleware handles preflight requests in dev and preview as well as in production. If you enable Vite’s [`server.cors`](https://vite.dev/config/server-options#server-cors), Vite answers preflights first. Preview uses that setting unless you override [`preview.cors`](https://vite.dev/config/preview-options#preview-cors).

If every visitor sees the same product list, you can cache just that route for an hour.

```ts
// routes/api/products.ts (per-route cache)
import { cache } from 'hono/cache';
import { defineHandler } from 'void';
import { listProducts } from '../../lib/products';

export const GET = defineHandler(
  cache({ cacheName: 'products', cacheControl: 'max-age=3600' }),
  async () => ({ products: await listProducts() }),
);
```

::: warning
`cache()` stores one response per URL and returns it to every visitor. It skips requests with an `Authorization` header, but not cookies. Use it only on routes whose response is the same for everyone, never on a route that reads the signed-in user. To cache pages, use [revalidation](../guide/edge/revalidation.md), which skips requests that carry a cookie.
:::

```ts
// routes/api/webhooks/deploy.ts (per-route usage)
import { bearerAuth } from 'hono/bearer-auth';
import { timingSafeEqual } from 'hono/utils/buffer';
import { defineHandler } from 'void';
import { env } from 'void/env';

export const POST = defineHandler(
  bearerAuth({ verifyToken: (token) => timingSafeEqual(token, env.DEPLOY_HOOK_TOKEN) }),
  () => ({ received: true }),
);
```

Declare `DEPLOY_HOOK_TOKEN` in [`env.ts`](../guide/env-vars.md) and set it with `void secret put`. Services that sign their webhook requests instead, such as Stripe, need a signature check on the raw body from `c.req.text()`.

Cloudflare compresses responses for clients that accept compression, so `compress()` from `hono/compress` has no effect when your app runs on Cloudflare. With the `node`, `bun` or `deno` [`target`](../reference/config.md#target), it compresses responses as in any Hono app. On Node.js and Bun, client assets that the build already compressed are sent from those [copies](../reference/config.md#precompress) instead.

## Response Helpers

Hono's context helpers are available on `c` in every handler:

```ts
// routes/api/download.ts
import { stream } from 'hono/streaming';
import { defineHandler } from 'void';

export const GET = defineHandler((c) => {
  return stream(c, async (stream) => {
    await stream.write('chunk 1');
    await stream.write('chunk 2');
  });
});
```

```ts
// routes/api/data.ts
import { defineHandler } from 'void';

export const GET = defineHandler((c) => {
  c.header('X-Custom', 'value');
  c.status(201);
  return c.json({ created: true });
});
```

## Third-party Middleware

To block known AI crawlers, install `@hono/ua-blocker` in your app and add it to global middleware.

```ts
// middleware/01.block-ai-bots.ts
import { uaBlocker } from '@hono/ua-blocker';
import { aiBots } from '@hono/ua-blocker/ai-bots';
import { defineMiddleware } from 'void';

export default defineMiddleware(uaBlocker({ blocklist: aiBots }));
```

Workers do not allow timers, random values, or I/O at the top level of a file. A package that uses them when you create its middleware, such as `hono-rate-limiter` with its default store, works in dev but fails in preview and production. To rate-limit requests, use a [rate limiter](../guide/rate-limiting.md), or keep an exact count in [Durable State](../guide/durable-state.md).

## Validate a query

Say your search route requires a single `q` parameter. Pass Hono's validator to `defineHandler`, then read the checked value with `c.req.valid('query')`.

```ts
// routes/api/search.ts
import { validator } from 'hono/validator';
import { defineHandler } from 'void';

export const GET = defineHandler(
  validator('query', (query, c) => {
    if (typeof query.q !== 'string' || !query.q.trim()) return c.text('Enter a search term', 400);
    return { term: query.q.trim() };
  }),
  (c) => ({ term: c.req.valid('query').term }),
);
```

`/api/search?q=coffee` returns `{ "term": "coffee" }`. Without `q`, the validator returns `400` before the handler runs. The same type inference works with `zValidator()` from `@hono/zod-validator`. If two validators handle `query`, the handler sees the last one's result. To check request bodies in the [typed fetch client](../guide/typed-fetch.md) as well, use [`defineHandler.withValidator()`](../guide/server-routing.md#validation).

## Utilities

Hono's standalone helpers work anywhere:

```ts
import { HTTPException } from 'hono/http-exception';

throw new HTTPException(404, { message: 'User not found' });
```

For more built-in middleware and helpers, see the [Hono documentation](https://hono.dev/docs#middleware-helpers).

### Redirects

Return `c.redirect()` from a handler to send the visitor to another URL. If a helper needs to stop the handler, throw an `HTTPException` with the redirect response in `res`:

```ts
// lib/require-page-user.ts
import { HTTPException } from 'hono/http-exception';
import type { CloudContext } from 'void';
import { getUser } from 'void/auth';

export function requirePageUser(c: CloudContext) {
  const user = getUser();
  if (!user) {
    throw new HTTPException(302, { res: c.redirect('/login') });
  }
  return user;
}
```

This works in loaders, actions, and middleware, including client-side page navigation. For a redirect after a mutation, use `new HTTPException(303, { res: c.redirect('/login', 303) })` so the next request is a GET.

For a sign-in check like this one, [`requireAuth(c, { throwRedirect: '/login' })`](../reference/api/auth.md#requireauth-c) provides the same guard and selects the redirect status for you.

## Hono 4 and Hono 5

Void works with Hono 4, from 4.13.26, and with Hono 5, from 5.0.3. Void uses the copy of Hono your app installs, so the `c` in a Void handler is the context that `hono/*` helpers expect.

If TypeScript rejects a call such as `getCookie(c)` with an error that names both `CloudContext` and `Context`, your app has two copies of Hono. On Cloudflare, a helper such as `routePath(c)` also throws at run time. List the copies:

```bash
npm ls hono
```

Install a Hono release from the ranges above so that one copy remains. pnpm and Yarn report a release outside those ranges as an unmet peer dependency of `void`.

A second copy stays in two cases:

- npm and Bun install Void once for a workspace, and that copy uses one Hono. Keep the workspace's Void apps on the same Hono major. pnpm and Yarn give each app's Void that app's Hono.
- Bun keeps Void on Hono 5 after `bun add hono@4` in an app that had no `hono` dependency. Delete `bun.lock` and `node_modules`, then run `bun install`.

### Move an app to Hono 5

Update Void before installing Hono 5. Older releases of Void depend on Hono 4 and would install a second copy.

Your Pages adapter and `void` must have the same version. Update them together to avoid npm's `ERESOLVE` error. If you use `@void/md`, add `@void/md@latest` to the same command.

::: code-group

```bash [React]
npm install void@latest @void/react@latest
```

```bash [Vue]
npm install void@latest @void/vue@latest
```

```bash [Svelte]
npm install void@latest @void/svelte@latest
```

```bash [Solid]
npm install void@latest @void/solid@latest
```

```bash [Without Pages]
npm install void@latest
```

:::

Then install Hono 5.

```bash
npm install hono@5
```

Hono's [migration guide](https://github.com/honojs/hono/blob/main/docs/MIGRATION.md) lists what changed. In a Void app, check these first:

- `c.req.json()` returns `unknown`. Pass the type, as in `c.req.json<{ name: string }>()`, or validate the body with [`defineHandler.withValidator()`](../guide/server-routing.md#validation).
- In [global middleware](../guide/server-routing.md#global-middleware), `c.req.param()` no longer returns the route's params after `await next()`. Read them in the handler or in [directory middleware](../guide/server-routing.md#directory-middleware).
- Signed cookies that your app set under Hono 4 fail verification. `getSignedCookie()` returns `false` for one until your app sets it again.

Hono 5 has a `defineHandler()` of its own in `hono/handler`. Keep importing `defineHandler` and `defineMiddleware` from `void`: the [typed fetch client](../guide/typed-fetch.md) and page props take their types from Void's.

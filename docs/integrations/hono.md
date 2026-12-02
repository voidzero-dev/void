---
description: 'Void route handlers run on Hono. Add hono to your app when your code imports from it directly.'
outline: deep
---

# Hono

Void handlers run on [Hono](https://hono.dev). Add `hono` to your app’s dependencies to import its middleware and helpers.

```bash
npm install hono
```

For [HTML templates](../reference/api/html.md), use `import { html } from 'void/html'`. This does not require installing Hono separately.

For [JSX route handlers](../guide/server-routing.md#jsx-handlers), use `void/jsx` as your JSX import source.

## Built-in Middleware

Use Hono's built-in middleware in your global middleware files or per-route:

```ts
// middleware/01.cors.ts
import { cors } from 'hono/cors';
import { defineMiddleware } from 'void';

export default defineMiddleware(cors({ origin: 'https://example.com' }));
```

In `vp dev` and `vp preview`, this middleware answers CORS requests, preflights included, as it does in your deployed app. If you turn on Vite's own CORS handling with [`server.cors`](https://vite.dev/config/server-options#server-cors) in `vite.config.ts`, Vite answers preflight requests before your middleware runs. `vp preview` uses [`preview.cors`](https://vite.dev/config/preview-options#preview-cors) when you set it, and `server.cors` otherwise.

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
// routes/api/webhooks/stripe.ts (per-route usage)
import { bearerAuth } from 'hono/bearer-auth';
import { defineHandler } from 'void';

export const POST = defineHandler(bearerAuth({ token: 'webhook-secret' }), async (c) => {
  const body = await c.req.json();
  return { received: true };
});
```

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

Any `hono/*` or `@hono/*` package works. Install the package in your app, then use it directly:

```ts
// middleware/01.rate-limit.ts
import { rateLimiter } from 'hono-rate-limiter';
import { defineMiddleware } from 'void';

export default defineMiddleware(rateLimiter({ windowMs: 60_000, limit: 100 }));
```

## Utilities

Hono's standalone helpers work anywhere:

```ts
import { HTTPException } from 'hono/http-exception';

throw new HTTPException(404, { message: 'User not found' });
```

For the full list of built-in middleware, see the [Hono documentation](https://hono.dev/docs/middleware/builtin).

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

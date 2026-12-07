---
description: 'Add an endpoint by creating a file in routes/ and exporting a handler for each HTTP method.'
outline: deep
---

# Server Routing

Create a file in `routes/` to add an endpoint, and export a handler for each HTTP method you want to support. Void uses [Hono](https://hono.dev) for routing and middleware.

## Route Files

Create route handlers in `routes/` using `.ts`, `.tsx`, `.js`, `.jsx`, `.mts`, or `.mjs`. Each file maps to a URL path based on its location in the filesystem:

<RoutesFileTree />

Dynamic segments use brackets: `[id]` becomes a route parameter and `[...slug]` becomes a catch-all. Prefix files or directories with `_` or `.` to exclude them from routing; `.well-known` remains available for standard discovery endpoints. Directories wrapped in parentheses like `(admin)` are route groups. They help organize files without changing the URL.

### Overlapping routes

When routes overlap, the most specific one handles the request. From left to right, static segments take priority over parameters. Catch-all routes run last:

```
routes/
  users/[id].ts        →  handles /users/about (users beats [lang])
  [lang]/about.ts      →  handles /fr/about (about beats [slug])
  [lang]/[slug].ts     →  handles /fr/contact
  [...path].ts         →  handles URLs no other route matches
```

Use one route for each pattern. `[id].ts` and `[slug].ts` match the same URLs; renaming a parameter doesn't change priority.

### Environment-only routes

Add a `.dev` or `.prod` suffix before the extension to include a route in only one environment:

```
routes/
  api/health.ts        →  always
  api/debug.dev.ts     →  development only
  api/metrics.prod.ts  →  production only
  preview.dev.tsx      →  development only, with JSX
  report.prod.jsx      →  production only, with JSX
```

`.dev` routes run only in development; `.prod` routes run in builds, deployments, and production previews. A resource imported only in `.dev` route files is not provisioned for production. Imports in directory middleware and other helper files count for both environments.

Suffixes apply in `routes/` and [`pages/`](./pages-routing/overview.md#environment-only-pages), not in `middleware/`, `crons/`, or `queues/`. `void prepare` generates types for both environments.

Each file exports named HTTP method constants to handle specific methods:

```ts
// routes/api/hello.ts  →  GET /api/hello
import { defineHandler } from 'void';

export const GET = defineHandler((c) => {
  return { message: 'Hello!', timestamp: Date.now() };
});
```

A file can export multiple methods:

```ts
// routes/api/users/index.ts  →  GET + POST /api/users
import { users } from '@schema';
import { defineHandler } from 'void';
import { db } from 'void/db';

export const GET = defineHandler(async () => {
  return await db.select().from(users);
});

export const POST = defineHandler(async (c) => {
  const body = await c.req.json();
  await db.insert(users).values({ name: body.name });
  return { created: true };
});
```

`GET` handlers also answer `HEAD` requests automatically.

See [Database](./database.md) for queries with D1, PostgreSQL, or MySQL.

### JSX handlers

Use `.tsx` or `.jsx` when a server handler contains JSX. Route files use your app's JSX settings. In React or Solid, render JSX to HTML with the framework's server renderer. For example, in React:

```tsx
// routes/hello.tsx → GET /hello
import { renderToStaticMarkup } from 'react-dom/server';
import { defineHandler } from 'void';

export const GET = defineHandler((c) => c.html(renderToStaticMarkup(<h1>Hello!</h1>)));
```

To use [Hono JSX](https://hono.dev/docs/guides/jsx) in one route, add `/** @jsxImportSource void/jsx */` at the top of the file. Your app's JSX settings still apply to other files.

To use Hono JSX project-wide in an app that doesn't use another JSX runtime, configure `vite.config.ts`:

```ts
// vite.config.ts
import { defineConfig } from 'vite-plus';
import { voidPlugin } from 'void';

export default defineConfig({
  oxc: { jsx: { runtime: 'automatic', importSource: 'void/jsx' } },
  plugins: [voidPlugin()],
});
```

For TypeScript, set `"jsx": "react-jsx"` and `"jsxImportSource": "void/jsx"` in `compilerOptions`. No separate Hono dependency is needed. `c.html()` takes Hono JSX directly:

```tsx
// routes/hello.tsx → GET /hello
import { defineHandler } from 'void';

export const GET = defineHandler((c) => c.html(<h1>Hello!</h1>));
```

## `defineHandler`

The handler receives a Hono `Context` with typed Cloudflare bindings on `c.env` (see [Cloudflare](../integrations/cloudflare.md)). You can use the full Hono API (`c.json()`, `c.text()`, `c.header()`, etc.).

Return values are automatically converted:

- **object/array/number/boolean** → JSON response
- **`string`** → `text/html; charset=utf-8`
- **`null`/`undefined`** → `204 No Content`
- **`Response`** → returned as-is

## Validation

`defineHandler.withValidator()` adds input validation for `body`, `query`, and `params`. The recommended approach is to derive validators from your [Drizzle schema](./database.md#schema-derived-validators), which keeps validation in sync with the database.

```ts
// routes/api/users/index.ts
import { users, insertUserSchema } from '@schema';
import { defineHandler } from 'void';
import { db } from 'void/db';

export const POST = defineHandler.withValidator({
  body: insertUserSchema,
})(async (c, { body }) => {
  const [created] = await db.insert(users).values(body).returning();
  return created;
});
```

See [Database: Schema-Derived Validators](./database.md#schema-derived-validators) for how to set up `createInsertSchema` with column refinements.

### Manual validators

For endpoints that don't map to a database table, you can write validators by hand using any [Standard Schema](https://standardschema.dev/)-compatible library (Valibot, Zod, ArkType, etc.):

```ts
import * as v from 'valibot';
import { defineHandler } from 'void';

export const POST = defineHandler.withValidator({
  body: v.object({
    query: v.pipe(v.string(), v.minLength(1)),
    limit: v.optional(v.pipe(v.number(), v.maxValue(100)), 10),
  }),
})(async (c, { body }) => {
  // body is typed as { query: string; limit: number }
  return search(body.query, body.limit);
});
```

### Validation errors

When validation fails, a `400` response is returned with structured error details:

```json
{
  "error": "Validation failed",
  "issues": [
    {
      "slot": "body",
      "issues": [{ "message": "Invalid email", "path": "email" }]
    }
  ]
}
```

Install your chosen validator library; no separate Standard Schema dependency is needed.

Validator schemas also power the [typed fetch client](./typed-fetch.md), so `body`, `query`, and `params` types are enforced at the call site.

## Middleware

Void uses Hono middleware. `defineMiddleware()` adds types to the usual `(c, next)` function, and `defineHandler()` also accepts Hono middleware directly.

```ts
import { defineMiddleware } from 'void';

export const addServerTiming = defineMiddleware(async (c, next) => {
  const start = performance.now();
  await next();
  c.header('Server-Timing', `app;dur=${Math.round(performance.now() - start)}`);
});
```

Any `hono/*` built-in middleware, response helpers, or third-party Hono ecosystem packages can be used in Void apps. If you want to import from `hono/*` in your app, make sure to install `hono` in your app first:

```bash
npm install hono
```

```ts
import { cors } from 'hono/cors';

const allowDashboard = cors({ origin: 'https://app.example.com' });
```

You can apply middleware globally, to a route directory, or to a single handler.

### Global middleware

Global middleware runs on every request. Place files in `middleware/` and use numeric prefixes for ordering:

- `middleware/01.logger.ts`
- `middleware/02.auth.ts`

```ts
import { defineMiddleware } from 'void';

export default defineMiddleware(async (c, next) => {
  console.log(c.req.method, c.req.path);
  await next();
});
```

Use `basicAuth()` for a temporary site gate. Void's reserved `/__void` endpoints remain accessible for deployment and development tooling. Read credentials through callbacks:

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

Set `BASIC_AUTH_USERNAME` and `BASIC_AUTH_PASSWORD` as local environment variables for development and production secrets before deploy.

For app-specific bypasses such as health checks or public webhooks, compose that logic in your own middleware before calling `basicAuth()`.

Use `c.set()` to share data with downstream handlers. Augment `CloudContextVariables` for typed access with `c.get()`. See [Context variables](./type-safety.md#context-variables).

### Protecting a Pages section

Put a section guard in `middleware/`. For an admin section, check `c.req.path === '/admin' || c.req.path.startsWith('/admin/')` before allowing the request to proceed. The check must match the route that ultimately serves the request, because configured rewrites run before application middleware. Return 401 when sign-in is required and 403 when a signed-in user lacks permission. The same guard covers document requests, navigation data and action submissions.

You can also share a guard across each affected page's [loader](./pages-routing/loaders.md) and [actions](./pages-routing/actions-and-forms.md), including default and named actions. Prefer this approach for sections that use rewrites. Void warns during development and build if you put a `_middleware` file with a `.ts`, `.tsx`, `.js`, `.jsx`, `.mts`, or `.mjs` extension under `pages/`. The file does not protect any pages.

Keep private content out of public assets and [prerendered output](./edge/prerendering.md). Disable [shared ISR](./edge/revalidation.md) for protected URLs and any rewrite sources that serve them.

### Directory middleware

Put a guard next to the route files it protects. This example requires sign-in for the files under `routes/admin/`. Check the user's admin permission before calling `next()` if the section requires it.

```ts
// routes/admin/_middleware.ts
import { defineMiddleware } from 'void';
import { getUser } from 'void/auth';

export default defineMiddleware(async (c, next) => {
  if (!getUser()) return c.text('Unauthorized', 401);
  await next();
});
```

Use one `_middleware` file per directory with an active route below it. It takes the same extensions as route files: `.ts`, `.tsx`, `.js`, `.jsx`, `.mts`, or `.mjs`. Default-export a callable middleware. Return a response, set `c.res`, or await `next()` once. Rename an existing helper with one of these filenames if you want to keep importing it yourself.

After global middleware, Void runs the guards from `routes/` down to the directory containing the selected file. Guards see that file's route params and can edit the response after `await next()`, in reverse order. For example, `routes/admin.ts` and `routes/admin/index.ts` can answer different methods at `/admin`. Only the second uses `routes/admin/_middleware.ts`.

HEAD selects GET and omits the body. OPTIONS uses an explicit OPTIONS or all-method handler when it matches. An unmatched request has no directory chain. An HTTP rewrite dispatches the destination, which can run globals and common ancestors again. Return a 404 directly to keep its body, or return `c.notFound()` to render a not-found response.

On Cloudflare, guards also run before a WebSocket upgrade or an ordinary request handled by the WebSocket file. When a rewrite reaches that file, its guard runs on the destination. Use direct upgrade URLs in development, where an allowed rewritten upgrade can return 500. Durable Object hooks and direct `getRoom()` calls do not go through route middleware.

The guard runs when Void dispatches the route, including after a host server strips a mount prefix. Vite CORS can answer a preflight first. Node production and preview send GET and HEAD under `/assets/*` directly to the asset handler. Provider-served files and reserved endpoints also use their own serving paths. Removing the last global middleware can allow Cloudflare to serve disjoint fingerprinted assets without invoking the Worker.

Keep private content out of public files and [prerendered output](./edge/prerendering.md). Set `routing.isr: false` or use an effective ISR TTL of zero for protected URLs and any rewrite sources that serve them. [ISR](./edge/revalidation.md) also applies to eligible HTTP routes and can answer before middleware runs.

### Per-route middleware

Pass middleware to `defineHandler` before the final route handler:

```ts
defineHandler(middleware1, middleware2, handler);
```

Middleware runs in order. Each can short-circuit (return a response without calling `next()`) or post-process (modify the response after `await next()`). Both `defineMiddleware`-wrapped functions and raw Hono `MiddlewareHandler` functions are accepted.

```ts
// routes/api/stats.ts
import { cors } from 'hono/cors';
import { defineHandler } from 'void';

export const GET = defineHandler(cors({ origin: 'https://app.example.com' }), (c) => ({
  stats: '...',
}));
```

Up to 5 middleware can be passed before the handler, with full type inference for each position.

See the [Hono integration guide](../integrations/hono.md) for more examples.

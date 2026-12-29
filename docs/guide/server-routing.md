---
description: 'Add an endpoint by creating a file in routes/ and exporting a handler for each HTTP method.'
outline: deep
---

# Server Routing

Create a file in `routes/` to add an endpoint, and export a handler for each HTTP method you want to support. Void uses [Hono](https://hono.dev) for routing and middleware.

To serve JSON at `/api/hello`, create `routes/api/hello.ts` and export `GET`:

```ts
// routes/api/hello.ts  →  GET /api/hello
import { defineHandler } from 'void';

export const GET = defineHandler((c) => {
  return { message: 'Hello!', timestamp: Date.now() };
});
```

To read and create users at the same URL, export both `GET` and `POST` from the route:

```ts
// routes/api/users/index.ts  →  GET + POST /api/users
import { users } from '@schema';
import { defineHandler } from 'void';
import { db } from 'void/db';

export const GET = defineHandler(async () => {
  return await db.select().from(users);
});

export const POST = defineHandler(async (c) => {
  const body = await c.req.json<{ name: string }>();
  await db.insert(users).values({ name: body.name });
  return { created: true };
});
```

`GET` handlers also answer `HEAD` requests automatically.

See [Database](./database.md) for queries with D1, PostgreSQL, or MySQL.

## Route Files

Create route handlers in `routes/` using `.ts`, `.tsx`, `.js`, `.jsx`, `.mts`, or `.mjs`. Each file maps to a URL path based on its location in the filesystem:

<RoutesFileTree />

Dynamic segments use brackets: `[id]` becomes a route parameter and `[...slug]` becomes a catch-all. A parameter can also have [fixed text around it](#text-around-a-parameter), as in `~[username]`. Prefix files or directories with `_` or `.` to exclude them from routing; `.well-known` remains available for standard discovery endpoints. Directories wrapped in parentheses like `(admin)` are route groups. They help organize files without changing the URL.

### Text around a parameter

A segment can combine fixed text with one parameter. `~[username].ts` handles `/~ada` with `username` set to `"ada"`, and `posts/[id].json.ts` handles `/posts/42.json` with `id` set to `"42"`:

```ts
// routes/posts/[id].json.ts
import { defineHandler } from 'void/handler';

export const GET = defineHandler((c) => ({ id: c.req.param('id') }));
```

The parameter matches one or more characters other than `/`, so `/~` doesn't match `~[username]`. A segment can hold only one parameter, and a catch-all such as `[...slug]` must be the whole segment. WebSocket routes support whole-segment parameters only.

### Overlapping routes

When routes overlap, the most specific one handles the request. From left to right, static segments take priority over segments with text around a parameter, and those take priority over plain parameters. Catch-all routes run last:

```
routes/
  users/[id].ts        →  handles /users/about (users beats [lang])
  [lang]/about.ts      →  handles /fr/about (about beats [slug])
  [lang]/[slug].ts     →  handles /fr/contact
  ~me.ts               →  handles /~me (~me beats ~[username])
  ~[username].ts       →  handles /~ada (~[username] beats [id])
  [id].ts              →  handles /ada
  [...path].ts         →  handles URLs no other route matches
```

Of two segments with text around a parameter, the one with more fixed text wins: `[id].tar.gz` handles `/backup.tar.gz` ahead of `[id].gz`.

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

A status, header or cookie that you set on `c` applies to the converted response, except `Content-Type`, which follows the value. Return a `Response` to change it. To answer with `201 Created`:

```ts
// routes/api/users/index.ts
import { users } from '@schema';
import { defineHandler } from 'void';
import { db } from 'void/db';

export const POST = defineHandler(async (c) => {
  const { name } = await c.req.json<{ name: string }>();
  await db.insert(users).values({ name });
  c.status(201);
  return { created: true };
});
```

`null` and `undefined` always answer `204`. Any other value after `c.status(204)`, `205` or `304` answers `500`, because those statuses can't have a body.

For an error, return `c.json()` with its status:

```ts
if (!name) {
  return c.json({ error: 'Name is required' }, 400);
}
```

The [typed client](./typed-fetch.md#error-handling) throws a `FetchError` for a `4xx` or `5xx` status, also when you set it with `c.status()`. A `3xx` status doesn't throw: a browser follows its `Location`, and a call on the server returns the value. The response type of a call includes the values a handler returns, but not a `Response`. With `c.json()` for errors, the type is only what a successful call returns, here `{ created: boolean }`.

A handler with middleware or validators returns a `Response` when another handler calls it, so the caller's `c.status()` doesn't apply to that result. Move the shared code to a plain function and call that from both handlers.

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

To make a value available for the rest of the request, use a [request local](./request-state.md) or run `next()` inside your own [`AsyncLocalStorage`](./request-state.md#async-local-storage).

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

Global middleware applies to every path by default. Place files in `middleware/` and use numeric prefixes for ordering:

- `middleware/01.logger.ts`
- `middleware/02.auth.ts`

```ts
import { defineMiddleware } from 'void';

export default defineMiddleware(async (c, next) => {
  console.log(c.req.method, c.req.path);
  await next();
});
```

To limit a file to some paths, export `paths`. Put `!` before a path to leave it out:

```ts
// middleware/01.logging.ts
export const paths = ['/**', '!/assets/**'];
```

Without `paths`, middleware runs for every request, including each script, style and image, and starts your app each time. `/assets/` is the folder for the files that the build makes, unless you set Vite's `assetsDir`. `void deploy` tells you when middleware covers those files or [cached pages](./edge/revalidation.md#middleware-and-cached-pages), and which line skips the files.

- Leave out the build's whole folder. With only a part of it, such as `!/assets/open/**`, middleware doesn't run for the files there, but every script in `/assets/` still starts your app.
- An entry is an exact path or a folder ending in `/**`, with or without `!`. The order doesn't matter, and `!` always wins within a file. Other middleware files aren't affected.
- For `public/about.html`, `/about` is the path of the file. `/about/` and `/about.html` are other paths, and they redirect to `/about`. So with `['/**', '!/about']`, middleware still runs for the redirects.
- Leaving out a folder makes it public if this file is your sign-in check. That's fine for scripts of a public page, but it also covers anything you put in `public/assets/`.
- A URL that could be read in more than one way, such as one with a doubled or an encoded slash, still runs the middleware.

Cron jobs, queue batches and Void's other `/__void` endpoints don't go through global middleware or your routes, so a sign-in redirect or a catch-all route can't answer them. To log or time a job, [do it in the handler](./jobs.md#logging-and-timing).

In development on `localhost`, Vite serves its own files and your source modules, such as `/src/main.tsx`, without running middleware. On a [subdomain](./edge/subdomains.md#in-development), middleware runs for them too. Source modules are `.ts`, `.tsx`, `.jsx`, `.vue` and `.svelte` files in a folder of your project. Every other request runs middleware, including those for pages, API routes, public files, and `.js`, `.css`, `.json` and `.mts` files.

The `paths` of a middleware file can change which of these files run it:

- With `['/**', '!/assets/**']`, it skips the files that a page loads from your source folders, such as `/pages/login.css`. A build puts those files in `/assets`. It still runs for a file whose URL a redirect or rewrite matches.
- With a path of its own, such as `/src/admin/**`, it runs for the source modules there. `/**` alone doesn't do that.

If your own server runs Vite in [middleware mode](https://vite.dev/guide/ssr#setting-up-the-dev-server), `paths` don't change this on Cloudflare. Source modules never run middleware there, and a route can't answer a URL that ends like one, such as `/files/main.ts`. A sign-in check also runs for the login page's images and its `.css`, `.json` and `.mts` files.

If a page with many modules loads slowly in development, a route may be sending every module through your middleware. That happens when a route, page, fallback, redirect, rewrite or header rule matches the URL of a source module:

| Route                                   | Source modules that run your middleware                    |
| --------------------------------------- | ---------------------------------------------------------- |
| `/:team/:project`                       | The ones directly in a top folder, such as `/src/main.tsx` |
| `/src/:file`                            | The ones directly in `/src`                                |
| `/:slug`, `/~:name`, `/:user/followers` | None. They can't match a source module                     |
| `/t/:team/:project`                     | None, unless your source is in a folder `/t`               |

To speed the page up, start the route with fixed text, as `/t/:team/:project` does. A fallback for `/*` matches every module.

A route and a file in your project can have the same path, such as `routes/docs/[...path].ts` and `docs/guide.md`. In development, they share the URL like this:

| Request                                                | Answer    |
| ------------------------------------------------------ | --------- |
| An `import`, a `<script type="module">` or a worker    | The file  |
| `fetch()`, an image, a stylesheet or any other request | The route |

A page such as `pages/[...slug].tsx` only answers when the browser opens a page. Images, styles, scripts and `fetch()` get the file. If you open the app from another computer on plain HTTP, the browser doesn't say what it loads. Then the route also answers an `import`, except for `.ts`, `.tsx`, `.jsx`, `.vue` and `.svelte` files. With a route for every path, such as `routes/[...path].ts`, a page that imports a `.css` or `.json` file doesn't load there. Use HTTPS to open the app from another computer, or give the route a path that starts with fixed text.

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

Suppose the pages under `/account` require sign-in. Put the check in global middleware so it also runs when a visitor follows a link or submits a page action.

```ts
// middleware/02.account.ts
import { defineMiddleware } from 'void';
import { requireAuth } from 'void/auth';
import type { MiddlewarePaths } from 'void/routes';

export const paths = ['/account/**'] satisfies MiddlewarePaths;

export default defineMiddleware(async (c, next) => {
  requireAuth(c);
  await next();
});
```

`/account/**` covers `/account` and everything below it. On direct Cloudflare deployments, files outside these paths don't start the Worker when every global middleware file exports `paths`.

A signed-out visitor gets a `401`. If a page also requires a particular permission, check it before continuing and return `403` when a signed-in user lacks it.

Configured rewrites run before application middleware. If several URLs lead to a protected page, check access in its [loader](./pages-routing/loaders.md) and every [action](./pages-routing/actions-and-forms.md), including named actions. A `_middleware` file under `pages/` never protects a page. Void warns about it during development and build.

Keep private content out of public assets and [prerendered output](./edge/prerendering.md). Middleware also runs before a [cached page](./edge/revalidation.md#middleware-and-cached-pages), but every visitor it lets through gets the same copy. Set the page's `revalidate` to `0` if its content depends on who asks.

### Directory middleware

For HTTP routes, you can put the same sign-in check beside the handlers. If your account endpoints live under `routes/api/account/`, add one file there.

```ts
// routes/api/account/_middleware.ts
import { defineMiddleware } from 'void';
import { requireAuth } from 'void/auth';

export default defineMiddleware(async (c, next) => {
  requireAuth(c);
  await next();
});
```

Both `routes/api/account/index.ts` and `routes/api/account/settings.ts` now require sign-in. A sibling file such as `routes/api/account.ts` sits outside that directory, even if it serves another method at the same URL.

Global middleware runs first. Void then starts at `routes/` and calls each directory's middleware on the way to the selected file. Each middleware can read the route params. Code after `await next()` runs on the way back out, starting with the innermost directory. Return a response or set `c.res` to stop early.

Use one `_middleware` file per directory that contains routes. Void recognizes the same extensions as route files (`.ts`, `.tsx`, `.js`, `.jsx`, `.mts`, `.mjs`). Rename any ordinary helper that already uses that filename.

The selected handler determines which middleware runs. A `HEAD` request uses the `GET` handler. An `OPTIONS` request needs a matching `OPTIONS` or all-method handler. An unmatched path skips directory middleware. A rewrite runs the destination's middleware and can visit a shared ancestor twice. To send your own 404 body, return that response directly. Use `c.notFound()` for the app's not-found response.

On Cloudflare, guards also run before a WebSocket upgrade or an ordinary request handled by the WebSocket file. When a rewrite reaches that file, its guard runs on the destination. Use direct upgrade URLs in development, where an allowed rewritten upgrade can return 500. Durable Object hooks and direct `getRoom()` calls do not go through route middleware.

Directory middleware runs when Void handles a route, including when a host strips a mount prefix first. Requests answered earlier skip it. For example, Vite can answer a CORS preflight. [Files answer before routes](./edge/static-assets.md#who-answers-a-url), but when a route in the directory matches a file's URL, the directory's middleware runs first. Reserved endpoints also have their own handlers.

Keep private content out of public files and [prerendered output](./edge/prerendering.md). Directory middleware also runs before a [cached response](./edge/revalidation.md#middleware-and-cached-pages) of a route, but every visitor it lets through gets the same copy. If the response depends on who asks, set the header `x-revalidate: 0` on it.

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

## Background work {#background-work}

To do work the response shouldn't wait for, such as recording an audit event, start it and pass the promise to `waitUntil()` from `void`. The response goes out at once, and the invocation stays alive until the promise settles:

```ts
// routes/api/posts/[id].ts
import { defineHandler, waitUntil } from 'void';
import { recordAudit } from '../../../src/audit';
import { savePost } from '../../../src/posts';

export const PUT = defineHandler(async (c) => {
  const id = c.req.param('id') ?? '';
  const { title } = await c.req.json<{ title: string }>();
  await savePost(id, title);
  waitUntil(recordAudit('post.updated', { id }));
  return c.json({ ok: true });
});
```

`waitUntil()` works in any code that runs during a request: a helper, a page loader, a cron job, a queue consumer, a WebSocket hook or a Durable Object method. It throws outside a request.

- **The work starts when you create the promise.** It runs alongside the response body, not after it. To start something only once a write has finished, await the write first, as above.
- **A failure is logged** as `[void] waitUntil() work failed:` and never reaches the response.
- **Limits.** On Cloudflare, every entry point hands the promise to the invocation's own `waitUntil`: the request's or job's `ctx` in Void apps and framework apps, and the Durable Object's state in rooms, durable state and workflows. Workers stops that work 30 seconds after the response ends or the client leaves. On the Node, Bun and Deno targets, the work runs in the server process, and work still running when the process exits is lost.
- **Prerendering.** When Void prerenders its own pages, work from `getPrerenderPaths()` and from each page finishes before the build moves on. Work started while the body streams, and work in a framework's prerendered pages (Astro, SvelteKit), isn't waited for.
- **Tests.** [`testEnv.run()`](./testing.md#background-work) waits for the work.
- **Nuxt, Nitro and SvelteKit.** In server routes, import it from `void/handler`.

On Cloudflare, `c.executionCtx.waitUntil()` and `waitUntil` from `cloudflare:workers` keep working. Use the one from `void` in code that also runs on a Node target or under `testEnv.run()`.

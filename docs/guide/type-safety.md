---
description: 'Carry types from your database schema through route handlers and page loaders to the UI.'
outline: deep
---

# Type Safety

Void infers types from your database schema, route handlers, and page loaders. When you change a field, TypeScript shows which queries, requests, and components need to change.

## The Type Pipeline

<img src="./type-pipeline.svg" alt="Type pipeline: Drizzle schema flows to DB types, branching into route handlers (typed fetch), page loaders (component props), and page actions (useForm / action())" style="max-width: 720px; width: 100%;" />

Your [Drizzle schema](./database.md#schema-definition) types your queries. Handler return types and validators type requests made with [typed fetch](./typed-fetch).

## Database → Handler → Client

Select the fields your handler returns:

```ts
// routes/api/users.ts
export const GET = defineHandler(async (c) => {
  return db.select({ name: users.name, email: users.email }).from(users);
  //     ↑ return type inferred from schema columns
});

export const POST = defineHandler.withValidator({
  body: insertUserSchema, // ← derived from Drizzle schema
})(async (c, { body }) => {
  return db.insert(users).values(body).returning();
});
```

```ts
// Client: types inferred from handlers above
const users = await fetch('/api/users');
//    ↑ { name: string; email: string }[]

await fetch('/api/users', {
  method: 'POST',
  body: { name: 'Alice', email: 'alice@example.com' }, // ← typed from validator
});
```

For endpoints that don't map to a table, use any [Standard Schema](./server-routing.md#manual-validators) library.

## Loader → Page Props

In [pages mode](./pages-routing/overview), a loader's return type flows into the page component via `InferProps`:

```ts
// pages/users/index.server.ts
export type Props = InferProps<typeof loader>;

export const loader = defineHandler(async (c) => {
  return { users: await db.select().from(users) };
});
```

::: code-group

```tsx [React]
// pages/users/index.tsx
import type { Props } from './index.server';

export default function UsersPage({ users }: Props) {
  // users: { id: number; name: string; ... }[]
}
```

```vue [Vue]
<!-- pages/users/index.vue -->
<script setup lang="ts">
import type { Props } from './index.server';

const { users } = defineProps<Props>(); // users: { id: number; name: string; ... }[]
</script>
```

```svelte [Svelte]
<!-- pages/users/index.svelte -->
<script lang="ts">
  import type { Props } from './index.server';

  let { users }: Props = $props(); // users: { id: number; name: string; ... }[]
</script>
```

```tsx [Solid]
// pages/users/index.tsx
import type { Props } from './index.server';

export default function UsersPage(props: Props) {
  // props.users: { id: number; name: string; ... }[]
}
```

:::

## Action → useForm

When a page action uses `withValidator()`, the body schema flows through to `useForm`. That gives you typed `data`, typed `errors` keys, and URL autocomplete:

```ts
// pages/users/create.server.ts
export const action = defineHandler.withValidator({
  body: insertUserSchema,
})(async (c, { body }) => {
  await db.insert(users).values(body);
});
```

```ts
const form = useForm('/users/create', { name: '', email: '' });
//                    ^ autocompletes     ^ must match body schema

form.errors.email; // ✓ string | undefined
form.errors.foo; // ✗ TypeScript error
```

[Named actions](./pages-routing/actions-and-forms#named-actions) work the same way. The `?actionName` suffix selects the right types for that action:

```ts
const updateForm = useForm('/users/[id]?update', { name: '' }, { params: { id } });
const deleteForm = useForm('/users/[id]?delete', { id: '' }, { params: { id } });
```

The `action()` helper gets the same type checking. See [Actions & Forms](./pages-routing/actions-and-forms) for the full API.

## Typed URLs and Navigation

To link to a user's profile, pass its route pattern and ID to `routeUrl()`:

```ts
import { routeUrl } from 'void/routes';

const url = routeUrl('/users/[id]', {
  params: { id: 42 },
  query: { tab: 'activity' },
  hash: 'details',
});
// /users/42?tab=activity#details
```

TypeScript checks the route, required parameter names, and the destination page's query schema. Patterns follow your filenames: `pages/users/[id].tsx`, `.vue`, or `.svelte` uses `/users/[id]`.

Parameters accept strings or numbers and are URL-encoded for you. Query values can be strings, numbers, booleans, or arrays. Arrays become repeated keys; `null` and `undefined` values are omitted.

The same bracket patterns work with typed `fetch()`, WebSocket `connect()`, page actions, and `useParams()`.

Pass the returned string to `Link`, a plain `<a>`, or `c.redirect()`. For programmatic navigation and `c.rewrite()`, you can pass a destination object directly:

```ts
import type { RouteDestination } from 'void/routes';

const profile = {
  pathname: '/users/[id]',
  params: { id: 42 },
  query: { tab: 'activity' },
  hash: 'details',
} satisfies RouteDestination;
```

Destination objects check and encode parameters just like `routeUrl()`. See [Pages Routing](./pages-routing/overview.md#typed-navigation) for client navigation and [Rewrites](../reference/api/rewrites.md#c-rewrite-destination) for server navigation.

For a catch-all page such as `pages/files/[...path].tsx`, `.vue`, or `.svelte`, use `/files/[...path]` and pass the full path as one value:

```ts
routeUrl('/files/[...path]', { params: { path: 'docs/get started' } });
// /files/docs/get%20started
```

For an unnamed catch-all (`[...]`), pass its value under the `'*'` key:

```ts
routeUrl('/files/[...]', { params: { '*': 'docs/get started' } });
// /files/docs/get%20started
```

### Page params

Pass the current page's pattern to `useParams()` to get typed parameters:

::: code-group

```tsx [React]
import { useParams } from '@void/react';

const { id } = useParams<'/users/[id]'>(); // id: string
useParams<'/users/[id]'>().idd; // Type error: no such param
useParams<'/userz/[id]'>(); // Type error: no page matches
```

```vue [Vue]
<script setup lang="ts">
import { useParams } from '@void/vue';

const params = useParams<'/users/[id]'>();
params.id; // string
params.idd; // Type error: no such param
useParams<'/userz/[id]'>(); // Type error: no page matches
</script>
```

```svelte [Svelte]
<script lang="ts">
  import { useParams } from '@void/svelte';

  const params = useParams<'/users/[id]'>();
  params.id; // string
  params.idd; // Type error: no such param
  useParams<'/userz/[id]'>(); // Type error: no page matches
</script>
```

```tsx [Solid]
import { useParams } from '@void/solid';

const params = useParams<'/users/[id]'>();
params.id; // string
params.idd; // Type error: no such param
useParams<'/userz/[id]'>(); // Type error: no page matches
```

:::

Use a page pattern, rather than an HTTP or WebSocket route. Named catch-alls such as `/files/[...path]` return `{ path: string }`; unnamed catch-alls have no named params.

The type argument doesn't change which page is read. Without it, `useParams()` returns `Record<string, string>`.

On the server, `c.req.param('slug')` accepts any name. Read the params object through `PageParams` so a missing or misspelled name is a type error:

```ts
import type { PageParams } from 'void/routes';

const { slug } = c.req.param() as PageParams<'/posts/[slug]'>;
```

### Page query

Suppose a payments page can show paid or pending invoices. Export its `query` schema to type links to the page, and pass the schema to the loader to validate incoming requests:

```ts
// pages/admin/payments.server.ts
import { defineHandler } from 'void';
import { z } from 'zod';
import { listPayments } from '../../lib/payments';

export const query = z.object({
  status: z.enum(['paid', 'pending']),
  page: z.coerce.number().default(1),
});

export const exposeQuery = true;

export const loader = defineHandler.withValidator({ query })(async (c, { query }) => {
  return { payments: await listPayments(query) };
});
```

Links to `/admin/payments` now require a `status`. TypeScript checks the query in `routeUrl()`, `router.visit()`, and `c.redirect()`, including misspelled keys in inline objects:

```ts
import { routeUrl } from 'void/routes';

routeUrl('/admin/payments', { query: { status: 'paid' } });
routeUrl('/admin/payments', { query: { statsu: 'paid' } }); // Type error: no such key
routeUrl('/admin/payments', { query: { status: 'void' } }); // Type error: not in the schema
routeUrl('/admin/payments'); // Type error: `status` is required
```

If the destination can be one of several routes with different query schemas, narrow the path before passing a query to `routeUrl()`.

A URL such as `?tag=books` gives the validator a string; `?tag=books&tag=music` gives it an array. For filters that allow one or more tags, accept both forms in the schema. An array-only query field requires at least two values in a link.

With `exposeQuery = true`, the page and its layouts can read the validated values with `usePageQuery()`. Pass the page pattern to get its output type. Pass the values to islands as props.

```ts
import { usePageQuery, useRouter } from '@void/react'; // @void/vue, @void/svelte, @void/solid

const router = useRouter();
const query = usePageQuery<'/admin/payments'>();
// { status: 'paid' | 'pending'; page: number }

function showPending() {
  return router.visit({
    pathname: '/admin/payments',
    query: (previous) => ({ ...previous, status: 'pending', page: 1 }),
  });
}
```

`previous` is the page's current query with the type `usePageQuery()` returns. The updater can only target the page on screen, and its result is checked against the schema input. When a schema parses its input into different output values, `previous` holds the output and the updater returns input values.

Use `queryDefaults` to leave keys equal to a default out of the URL:

```ts
import { routeUrl } from 'void/routes';

routeUrl('/admin/payments', {
  query: { status: 'paid', page: 1 },
  queryDefaults: { page: 1 },
});
// /admin/payments?status=paid
```

Pass the defaults explicitly. Void does not run the query schema in the browser. Only keys the schema lets you omit can have a default. Defaults compare with the strings written to the URL, so `queryDefaults: { page: '2' }` also matches `page: 2`, and array values match in order. `routeUrl()` takes a query object, not a function, and `Link` takes the built URL as `href`. Use `router.visit()` for a functional update.

For `?status=paid`, `query.page` is the number `1` from the schema. Without `exposeQuery`, or if the schema doesn't return a plain object, the page sees the raw URL values instead.

A page that exports [`clientProps`](./pages-routing/loaders.md#client-props) can skip its loader on client navigations. Its query type also includes raw URL values. For example, `query.page` is `undefined` when the URL omits it and the loader doesn't run.

On a prerendered page, `usePageQuery()` reflects the build: an empty query or the exposed schema defaults. Read `useRouter().query` if you need the visitor’s current URL.

Pages without a query schema accept any `RouteQuery`. HTTP handlers don't participate in page query typing. For `.dev` and `.prod` page variants, `void prepare` checks links against both schemas; a dev server or production build checks its own variant.

### Prerender paths

Annotate `getPrerenderPaths()` with `PageParams` to check that every path includes the page's required parameters:

```ts
// pages/blog/[slug].server.ts
import type { PageParams } from 'void/routes';

export async function getPrerenderPaths(): Promise<PageParams<'/blog/[slug]'>[]> {
  return [{ slug: 'hello-world' }];
}
```

Void doesn't infer this return type from the filename; include the annotation to catch missing or misspelled keys. Custom SSR returns full paths instead, typed as `Promise<string[]>`. See [Edge Prerendering](./edge/prerendering.md#dynamic-pages-with-params) and [Static Site Generation](./ssg.md#per-page-overrides).

For `routing.prerender`, use `satisfies RouteUrl[]` to check paths when [`routing.typedRoutes`](../reference/config.md#routing-typedroutes) is enabled:

```ts
// void.config.ts
import { defineConfig } from 'void/config';
import type { RouteUrl } from 'void/routes';

export default defineConfig({
  routing: { prerender: ['/', '/blog/hello-world'] satisfies RouteUrl[] },
});
```

### Checked URL strings

Enable [`routing.typedRoutes`](../reference/config.md#routing-typedroutes) to catch misspelled URLs in links, router calls, redirects, rewrites, cache revalidation, island forms, and stream clients. Apps created with `void init` already have it enabled. For an existing app:

```ts
// void.config.ts
import { defineConfig } from 'void/config';

export default defineConfig({
  routing: { typedRoutes: true },
});
```

A string must then match one of your routes, optionally followed by a query string or hash:

::: code-group

```tsx [React]
import { Link } from '@void/react';
import { routeUrl } from 'void/routes';

<Link href="/about">About</Link>
<Link href={`/users/${user.id}?tab=activity`}>Profile</Link>
<Link href={routeUrl('/users/[id]', { params: { id } })}>Profile</Link>
<Link href="/abuot">About</Link> // Type error: no route matches
```

```vue [Vue]
<script setup lang="ts">
import { Link } from '@void/vue';
import { routeUrl } from 'void/routes';
</script>

<template>
  <Link href="/about">About</Link>
  <Link :href="`/users/${user.id}?tab=activity`">Profile</Link>
  <Link :href="routeUrl('/users/[id]', { params: { id } })">Profile</Link>
  <!-- Type error: no route matches -->
  <Link href="/abuot">About</Link>
</template>
```

```svelte [Svelte]
<script lang="ts">
  import { Link } from '@void/svelte';
  import { routeUrl } from 'void/routes';
</script>

<Link href="/about">About</Link>
<Link href={`/users/${user.id}?tab=activity`}>Profile</Link>
<Link href={routeUrl('/users/[id]', { params: { id } })}>Profile</Link>
<!-- Type error: no route matches -->
<Link href="/abuot">About</Link>
```

```tsx [Solid]
import { Link } from '@void/solid';
import { routeUrl } from 'void/routes';

<Link href="/about">About</Link>
<Link href={`/users/${user.id}?tab=activity`}>Profile</Link>
<Link href={routeUrl('/users/[id]', { params: { id } })}>Profile</Link>
<Link href="/abuot">About</Link> // Type error: no route matches
```

:::

A link can include a query or fragment, even when you build its path with `routeUrl()`. For example, you can build a typed link to the activity tab on a user’s profile.

```ts
import { routeUrl, type RouteUrl } from 'void/routes';

const userId = 42;
const activityUrl: RouteUrl = `${routeUrl('/users/[id]', { params: { id: userId } })}?tab=activity`;
```

Use an absolute path within the app, such as `/settings`. On the current page, `?page=2` and `#comments` also work. For a static path like `/café menu`, you can use the text itself or its uppercase percent encoding (`/caf%C3%A9%20menu`). External links accept `http://`, `https://`, `mailto:`, and `tel:`.

With `routing.typedRoutes`, URLs handled only by root dynamic routes (`/[slug]`, `/[...slug]`, or `/[...]`) require `routeUrl()`, for example `routeUrl('/[...slug]', { params: { slug: 'dashboard' } })`. Other declared routes still accept checked URL strings. For a custom 404 page, use [`_not-found`](./pages-routing/errors.md#missing-pages).

URLs that a [`routing.rewrites`](./edge/rewrites.md) source matches also count, so a `/~:username` rewrite makes `/~ada` a valid link. `routeUrl()` still takes only route patterns. A source that matches every path, such as `/:slug` or `/*`, doesn't make every URL valid, and fallbacks and redirects add no URLs.

String checks use TypeScript patterns, which don't validate individual dynamic segments. For example, `/users/[id]` also accepts `/users/` and `/users/42/edit`. Prefer `routeUrl()` to encode parameters, and validate untrusted URLs at runtime.

The [SSE](./sse.md#client) and [live stream](./live.md#subscribe-from-the-browser) clients accept route URLs and external `http://` or `https://` URLs. Same-page links, `mailto:`, `tel:`, and `ws://` aren't stream destinations.

`c.redirect()` accepts the same strings as links, plus a `URL` or destination object. For a URL from a provider SDK, your CMS, or `public/`, use `as Href` to skip the type check:

```ts
import { routeUrl, type Href } from 'void/routes';

declare const id: string;
declare const dynamic: string;

c.redirect('/about');
c.redirect(routeUrl('/users/[id]', { params: { id } }));
c.redirect({ pathname: '/users/[id]', params: { id } });
c.redirect('https://example.com/login');
c.redirect(new URL('https://example.com/login'));
c.redirect(dynamic as Href);
```

Cast only URLs you trust. Validate request values such as `?redirectTo=` before redirecting; see [`c.redirect()`](../reference/api/rewrites.md#c-rewrite-destination) for an example.

`void/routes` exports two types for these strings:

- `RouteUrl`: the URL of one of your routes. `routeUrl()` returns it, and `c.rewrite()`, `useIslandForm()`, and `revalidate({ paths })` accept it. Annotate a `routing.prerender` list with it.
- `Href`: anything a link or `c.redirect()` can point to: a `RouteUrl`, a same-page query or hash, or an external URL.

Use these types for URLs you check at runtime:

::: code-group

```tsx [React]
import { Link } from '@void/react';
import type { Href, RouteUrl } from 'void/routes';

<Link href={post.path as RouteUrl}>{post.title}</Link>
<Link href={user.website as Href}>Website</Link>
```

```vue [Vue]
<script setup lang="ts">
import { Link } from '@void/vue';
import type { Href, RouteUrl } from 'void/routes';

const postHref = post.path as RouteUrl;
const website = user.website as Href;
</script>

<template>
  <Link :href="postHref">{{ post.title }}</Link>
  <Link :href="website">Website</Link>
</template>
```

```svelte [Svelte]
<script lang="ts">
  import { Link } from '@void/svelte';
  import type { Href, RouteUrl } from 'void/routes';

  const postHref = post.path as RouteUrl;
  const website = user.website as Href;
</script>

<Link href={postHref}>{post.title}</Link>
<Link href={website}>Website</Link>
```

```tsx [Solid]
import { Link } from '@void/solid';
import type { Href, RouteUrl } from 'void/routes';

<Link href={post.path as RouteUrl}>{post.title}</Link>
<Link href={user.website as Href}>Website</Link>
```

:::

The dev server keeps route types up to date. For CI and standalone typechecking, follow [Setup](#setup). See the [API reference](../reference/api/types.md#void-routes) for the URL helper and route types.

## What Gets Checked

| Layer               | What's type-checked                                                                                                                                                                                                   |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Database            | Table columns, value types, insert/update shapes from Drizzle schema                                                                                                                                                  |
| Handlers            | `c.env` bindings, validator input, return type                                                                                                                                                                        |
| Fetch client        | Route paths, HTTP methods, `body`/`query`/`params`, response type                                                                                                                                                     |
| Navigation          | Route patterns and required parameter names and values in `routeUrl()` and destination objects                                                                                                                        |
| Links               | With `routing.typedRoutes`, URL strings in `Link`, router methods, `c.rewrite()`, `useIslandForm()`, and SSE and live stream clients                                                                                  |
| `c.redirect`        | With `routing.typedRoutes`, route URLs, same-page queries and hashes, destination objects, `URL` values, and `http://`, `https://`, `mailto:`, and `tel:` literals. A string TypeScript cannot check needs `as Href`. |
| `useParams`         | Page patterns and the names of the params they return                                                                                                                                                                 |
| `c.req.param`       | Page param names, when the result is annotated with `PageParams`                                                                                                                                                      |
| `getPrerenderPaths` | Page param names, when the return type is annotated with `PageParams`                                                                                                                                                 |
| `revalidate`        | With `routing.typedRoutes`, URL strings in `paths`                                                                                                                                                                    |
| `routing.prerender` | Paths, when the array is annotated with `satisfies RouteUrl[]`                                                                                                                                                        |
| `useForm`           | Action URLs, `data` fields, `errors` keys, `reset()` args (including `{ initial: true }`), `params`, `resetOnSuccess`                                                                                                 |
| `action()`          | Action URLs, `data` payload, `params`                                                                                                                                                                                 |

## Serialization

The [typed fetch client](./typed-fetch.md) infers types after JSON conversion. A `Date` on the server becomes a string in the client, including inside an array or tuple.

| Source type or value                                | Client type or behavior                                                  |
| --------------------------------------------------- | ------------------------------------------------------------------------ |
| `string`, `number`, `boolean`, `null`               | unchanged                                                                |
| `Date`                                              | `string`                                                                 |
| Arrays and tuples                                   | elements converted; tuple positions and `readonly` preserved in the type |
| `undefined`, functions, or symbols in an array      | `null`                                                                   |
| `undefined`, functions, or symbols as object values | property omitted                                                         |
| Symbol-keyed object properties                      | omitted                                                                  |
| `Response`                                          | excluded from the inferred JSON type; passed through at runtime          |
| `bigint`                                            | unsupported by JSON                                                      |

Object properties whose values may be omitted become optional in the client type. For example, a handler returning `{ label: string | undefined }` produces `{ label?: string }`.

[Page loaders](./pages-routing/loaders.md#defining-a-loader) preserve richer values, including `Date`, `Map`, `Set`, and `bigint`. Return props directly from a loader to keep those types in your page component.

## Context Variables

Middleware and handlers share typed data through Hono's context variables. Augment `CloudContextVariables` to define your own:

```ts
// middleware/01.auth.ts
declare module 'void' {
  interface CloudContextVariables {
    requestId: string;
  }
}

export default defineMiddleware(async (c, next) => {
  c.set('requestId', crypto.randomUUID());
  await next();
});
```

Now `c.get("requestId")` returns `string` everywhere, with no assertion needed. Multiple augmentations across files are [merged together](https://www.typescriptlang.org/docs/handbook/declaration-merging.html).

Variables that Hono middleware add to Hono's `ContextVariableMap` are typed too. For example, with [`secureHeaders`](https://hono.dev/docs/middleware/builtin/secure-headers) from `hono/secure-headers`, `c.get("secureHeadersNonce")` returns `string | undefined`.

## Custom Binding Types

Declare a binding in `void.config.ts` to give `c.env` its type. For example, add a [rate limiter](./rate-limiting.md). A Void platform [supports some bindings](../reference/cloudflare-platform-support.md), and your own Cloudflare account supports all of them:

```ts
// void.config.ts
import { defineConfig } from 'void/config';

export default defineConfig({
  cloudflare: {
    ratelimits: [
      { name: 'MY_RATE_LIMITER', namespace_id: '1001', simple: { limit: 10, period: 60 } },
    ],
  },
});
```

Run `void prepare`, or start the dev server, to use the binding without a type assertion:

```ts
import { defineHandler } from 'void';

export const GET = defineHandler(async (c) => {
  const { success } = await c.env.MY_RATE_LIMITER.limit({ key: 'example' });
  return { success };
});
```

Service bindings use `Fetcher`, Durable Objects use `DurableObjectNamespace`, and other bindings use their standard Cloudflare types. For RPC methods or other specialized types, augment `CloudBindings` in a file included by your tsconfig:

```ts
import type {} from 'void';
import type { Fetcher } from 'void/cloudflare';

declare module 'void' {
  interface CloudBindings {
    AUTH: Fetcher & { check(): Promise<boolean> };
  }
}
```

Augmentation can refine a generated binding or add one you provide separately. Values declared in `env.ts` keep their schema types. These types apply to Void's `c.env`; for `cloudflare:workers`, use your framework's binding types.

## Cloudflare Types

Import Cloudflare's types from `void/cloudflare`:

```ts
// src/settings.ts
import type { KVNamespace } from 'void/cloudflare';

export async function readTheme(settings: KVNamespace) {
  return (await settings.get('theme')) ?? 'light';
}
```

You can pass a binding to this function: `readTheme(c.env.KV)`. The module only contains types, so use `import type`.

`Response`, `ReadableStream`, and other classes that browsers also have are the global types of your project. You can therefore pass the `body` of an R2 object to `new Response(object.body)`. `Request` extends the global `Request`, and you can give it the type of `cf`, as in `Request<unknown, Tenant>`.

`D1Database`, `D1PreparedStatement`, `D1Response` and `D1Result` are also global, because the types of `drizzle-orm/d1` use them without an import. The `Cloudflare` namespace is global too, so that you can add to `Cloudflare.Env`.

### Read `cf` from a request {#read-cf-from-a-request}

Void adds Cloudflare's [`cf`](https://developers.cloudflare.com/workers/runtime-apis/request/#incomingrequestcfproperties) to the global `Request` type and to the options of `fetch()`. You don't need an import:

```ts
import { defineHandler } from 'void';

export const GET = defineHandler(async (c) => {
  const weather = await fetch(`https://weather.example.com/${c.req.raw.cf?.country}`, {
    cf: { cacheTtl: 300 },
  });
  return weather.json();
});
```

`cf` can also have the options of a request that your app sends, so the type of `country` here is `unknown`. If you need the type of a field, say that the request is an incoming one:

```ts
import { defineHandler } from 'void';
import type { IncomingRequestCfProperties } from 'void/cloudflare';

export const GET = defineHandler((c) => {
  const cf = c.req.raw.cf as IncomingRequestCfProperties | undefined;
  return { timezone: cf?.timezone };
});
```

### Make all of Cloudflare's types global {#global-cloudflare-types}

`void/cloudflare` only has types. If you create an `HTMLRewriter` or a `WebSocketPair`, or return a `Response` with a `webSocket`, install `@cloudflare/workers-types` and add it to `types`:

```sh
npm install --save-dev @cloudflare/workers-types
```

```json
{
  "compilerOptions": {
    "types": ["void/env", "@cloudflare/workers-types"]
  }
}
```

All of Cloudflare's types are then global in the whole project. The types in `void/cloudflare` become the same global types, so you can pass values between code that imports them and code that doesn't. This also changes the browser's `Element` type, and `element.append(child)` no longer type-checks. Use `element.appendChild(child)` instead.

Also set `"skipLibCheck": true`. Void and the package both declare `D1Database`, and without this setting TypeScript reports the duplicate. The same goes for the output of `wrangler types`.

If other packages of a monorepo use the declaration files of this project, add `@cloudflare/workers-types` to their `types` too.

### Use Void without the `DOM` library {#without-the-dom-library}

Void, Hono, and Zod use the global types `Request`, `Response`, and `URL`. If your `lib` doesn't include them, for example `"lib": ["ES2022"]`, add `DOM`:

```json
{
  "compilerOptions": {
    "lib": ["ES2022", "DOM"]
  }
}
```

Or [add `@cloudflare/workers-types` and turn on `skipLibCheck`](#global-cloudflare-types).

### Upgrade from Void 1.21 {#upgrade-to-imported-cloudflare-types}

Void 1.21 and earlier made all of Cloudflare's types global. After you upgrade:

1. Run `void prepare` in each app of your repository to update the files in `.void/`.
2. Run your type check. For each `Cannot find name` error about a Cloudflare type, such as `KVNamespace` or `WorkflowInstance`, import the type from `void/cloudflare`. To do this for a whole file in VS Code, open **Quick Fix...** on one of the errors and choose **Add all missing imports**. It can take `ExecutionContext` from `hono`, so change that import to `void/cloudflare`.
3. Check your own `.d.ts` files, such as `env.d.ts`. With `skipLibCheck`, TypeScript doesn't report a missing type there and uses `any`. Run `npx tsc --noEmit --skipLibCheck false` once, ignore the errors in `node_modules`, and add the missing imports. If the file has no imports or exports, write `import('void/cloudflare').KVNamespace` instead. An import would make the file a module, and its declarations would no longer be global.
4. If your `lib` doesn't include `DOM`, [add it](#without-the-dom-library).
5. Fix the other type errors:

| Error                                                                                                                                    | Fix                                                                                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `Cannot find name` or `only refers to a type`, for something you create, such as `HTMLRewriter`, `WebSocketPair`, or `FixedLengthStream` | [Add `@cloudflare/workers-types`](#global-cloudflare-types), and remove its import from `void/cloudflare` if there is one |
| `webSocket`, `serializeAttachment`, `accept`, `encodeBody`, or `scheduler.wait` doesn't exist                                            | [Add `@cloudflare/workers-types`](#global-cloudflare-types)                                                               |
| `Cannot find namespace 'Rpc'`, or `Cloudflare` has no exported member                                                                    | Import `Rpc` or `Cloudflare` from `void/cloudflare`                                                                       |
| `Expected 0 type arguments` for `response.json<User>()`                                                                                  | `const user: User = await response.json()`                                                                                |

`response.json()` and `request.json()` now return `any`, as they do in browsers. Before, they returned `unknown`. TypeScript doesn't report this. `c.req.json()` doesn't change.

You can't add members to a type of `void/cloudflare`. Code such as `declare global { interface AiModels { … } }` has no effect, and TypeScript doesn't report it. To keep it working, [add `@cloudflare/workers-types`](#global-cloudflare-types).

If you already use `@cloudflare/workers-types`, its version now decides which types and methods exist. If a Cloudflare type or method is missing, update the package.

Only the types change. The built Worker is the same.

## Setup

Extend the generated tsconfig in your project:

```json
{
  "extends": "./.void/tsconfig.json",
  "compilerOptions": {
    "target": "ES2022",
    "module": "ES2022",
    "moduleResolution": "bundler",
    "strict": true,
    "jsx": "react-jsx",
    "types": ["void/env"]
  },
  "include": ["src", "routes", "middleware", "crons", "queues"]
}
```

If you already have a TypeScript config, run `void init --tsconfig` to add Void types while preserving your settings.

Void's options also work with `"exactOptionalPropertyTypes": true`. An optional option accepts `undefined` and treats it the same as leaving the option out, so you can pass a value that may be missing without spreading it in conditionally:

```ts
import { fetch } from 'void/client';

declare const signal: AbortSignal | undefined;

await fetch('/api/users', { signal });
```

Run `void prepare` in CI or after a fresh clone, or let `vite dev` / `vite build` generate the `.void/` files during normal app workflows.

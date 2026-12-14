---
description: 'Shared types for handler context, routes, URLs, and head metadata.'
outline: deep
---

# Types {#types}

## `CloudContext` {#cloudcontext}

Hono `Context` pre-typed with [`CloudEnv`](#cloudenv). This is the type of the `c` parameter in all route handlers and middleware.

```ts
import type { CloudContext } from 'void';
```

After [validator middleware](../../integrations/hono.md#third-party-middleware), the handler's `c` is a `CloudContext<{ out: { json: ... } }>`. The type argument is Hono's input type, which types `c.req.valid()`.

### `c.isClientNavigation()` / `c.isPrefetch()` {#c-isclientnavigation-c-isprefetch}

Tell how a page was requested. `c.isClientNavigation()` returns `true` for a client-side navigation or a prefetch, and `false` for a full page load. `c.isPrefetch()` returns `true` only for a prefetch. Both answer only in a page's loader and the middleware passed to its `defineHandler()`. Elsewhere, such as in global middleware or a [server route](../../guide/server-routing.md), they return `false`.

Calling `c.isPrefetch()` adds `Vary: Purpose` to client navigation responses, and the navigation that follows a prefetch runs the loader again instead of reusing it. Call either method before the loader returns, not in a deferred prop. See [client navigations and prefetches](../../guide/pages-routing/loaders.md#client-navigations-and-prefetches).

```ts
interface CloudContext {
  isClientNavigation(): boolean;
  isPrefetch(): boolean;
}
```

## `CloudEnv` {#cloudenv}

Hono environment type for Void workers. Extends Hono's `Env` with Cloudflare bindings and context variables.

```ts
interface CloudEnv extends Env {
  Bindings: {
    DB: D1Database;
    KV: KVNamespace;
    STORAGE: R2Bucket;
    AI: Ai;
    SANDBOX: DurableObjectNamespace<import('void/sandbox').VoidPlatformSandbox>;
    ASSETS: { fetch(request: Request): Promise<Response> };
    [key: string]: unknown;
  };
  // Plus the keys of Hono's ContextVariableMap that CloudContextVariables does not declare.
  Variables: CloudContextVariables;
}
```

## `CloudContextVariables` {#cloudcontextvariables}

The context variables type used by `c.set()` / `c.get()`. Augment this interface to add typed variables that flow through all middleware and handlers:

```ts
interface CloudContextVariables {
  user: AuthUser | null;
  session: AuthSession | null;
  [key: string]: unknown;
}
```

**Augmentation example:**

```ts
declare module 'void' {
  interface CloudContextVariables {
    requestId: string;
  }
}

// c.get("requestId") → string
```

Variables declared in Hono's `ContextVariableMap`, such as `secureHeadersNonce` from `hono/secure-headers`, are typed as well. If both declare a key, the `CloudContextVariables` type applies to `c.get()` and `c.set()`.

See [Type Safety](../../guide/type-safety.md#context-variables) for details.

## `TypedHandler<V, R>` {#typedhandler-v-r}

The return type of `defineHandler`, with validator types (`V`) and the handler’s return type (`R`).

```ts
interface TypedHandler<V extends ValidatorSlots = {}, R = unknown> {
  (c: CloudContext): Promise<Response> | Response | unknown;
  readonly __validators: V; // type-level only
  readonly __output: R; // type-level only
}
```

## `HeadDescriptor` {#headdescriptor}

Shape of page head metadata. All fields are optional.

```ts
interface HeadDescriptor {
  title?: string;
  meta?: Array<{ name?: string; property?: string; content?: string; charset?: string }>;
  link?: Array<{ rel: string; href: string; [key: string]: string | undefined }>;
  script?: Array<{ src?: string; innerHTML?: string; [key: string]: string | undefined }>;
  htmlAttrs?: Record<string, string>;
  bodyAttrs?: Record<string, string>;
}
```

## `HeadConfig` {#headconfig}

Use `HeadConfig` for a page’s `defineHead` result, middleware `headDefaults`, or the `head` field in `void.config.ts`. It accepts the fields in [`HeadDescriptor`](#headdescriptor) plus `titleTemplate`.

For example, `titleTemplate: "%s | My Site"` turns `About` into `About | My Site`. A page can supply its own template or set it to `""` to use the title as written. Otherwise Void uses the middleware template, then the one from `void.config.ts`.

```ts
type HeadConfig = HeadDescriptor & {
  titleTemplate?: string;
};
```

## `RouteMap` {#routemap}

Generated route types used by the typed `fetch` client. Contains each route’s methods, inputs, and outputs.

Keys use route patterns such as `/api/users/[id]` and `/docs/[...slug]`.

```ts
import type { RouteMap } from 'void/routes';
```

## `void/routes` {#void-routes}

### `routeUrl(path, options?)` {#routeurl-path-options}

Build a relative URL string from a known page, HTTP, or WebSocket route pattern:

```ts
import { routeUrl } from 'void/routes';

routeUrl('/users/[id]', {
  params: { id: 42 },
  query: { tab: 'activity' },
  hash: 'details',
});
// /users/42?tab=activity#details
```

| Option   | Type                | Description                                                                        |
| -------- | ------------------- | ---------------------------------------------------------------------------------- |
| `params` | Route-specific      | Required for dynamic routes. Each parameter accepts a `string` or `number`.        |
| `query`  | `PageQueryInput<P>` | Query parameters. Arrays become repeated keys; `null` and `undefined` are omitted. |
| `hash`   | `string`            | URL fragment, such as `'details'` or `'#details'`.                                 |

Static routes accept optional `query` and `hash` options. Pass raw parameter values for URL encoding. Catch-all parameters preserve `/` separators between segments. Invalid or missing path parameters throw a `TypeError`.

For a page with a `query` schema, `PageQueryInput<P>` checks its input keys and values. If a key is required, pass `query`. Values other than strings, numbers, and booleans use their string form in the URL. Pages without a schema accept `RouteQuery`. See [Page query](../../guide/type-safety.md#page-query) for an example.

Use the returned [`RouteUrl`](#route-types) with `Link`, `<a>`, and `c.redirect()`. See [Typed URLs and Navigation](../../guide/type-safety.md#typed-urls-and-navigation) for setup and examples.

### Route types {#route-types}

Import these types from `void/routes`:

| Type                  | Description                                                                                       |
| --------------------- | ------------------------------------------------------------------------------------------------- |
| `RoutePathMap`        | Generated map of page, HTTP, and WebSocket route patterns to their parameter names.               |
| `RoutePath`           | Union of the known route patterns in `RoutePathMap`.                                              |
| `RouteParams<P>`      | The named params for route `P`, such as `{ id: string }` for `/users/[id]`.                       |
| `PagePathMap`         | Generated map of page patterns to their parameter names.                                          |
| `PagePath`            | Union of the page patterns in `PagePathMap`; accepted by `useParams()`.                           |
| `PageParams<P>`       | The params page `P` receives, such as `{ id: string }` for `/users/[id]`.                         |
| `PageQueryMap`        | Generated map of page patterns to a loader's query schema input and output types.                 |
| `PageQueryInput<P>`   | Query values a link to page `P` accepts; `RouteQuery` when the page has no query schema.          |
| `PageQuery<P>`        | Query values page `P` reads: validated ones when it sets `exposeQuery`, else the query strings.   |
| `RouteOptions<P>`     | Options for a route pattern `P`, including its required `params`, optional `query`, and `hash`.   |
| `RouteDestination<P>` | `{ pathname: P }` with `RouteOptions<P>`. Defaults to all known routes when `P` is omitted.       |
| `RouteUrl`            | The URL of one of your routes, returned by `routeUrl()`. `string` unless `typedRoutes` is on.     |
| `Href`                | A `RouteUrl`, a same-page query or hash, or an external URL. `string` unless `typedRoutes` is on. |
| `RouteUrlInput`       | `Href`, `URL`, or `RouteDestination`; accepted by router navigation methods and `c.redirect()`.   |
| `RouteQuery`          | Query keys mapped to `RouteQueryValue` or readonly arrays of those values.                        |
| `RouteQueryValue`     | `string`, `number`, `boolean`, `null`, or `undefined`.                                            |

Annotate a dynamic page's `getPrerenderPaths()` as `Promise<PageParams<P>[]>` so TypeScript checks those param names. See [Prerender paths](../../guide/type-safety.md#prerender-paths).

`typedRoutes` is [`routing.typedRoutes`](../config.md#routing-typedroutes). See [Checked URL strings](../../guide/type-safety.md#checked-url-strings).

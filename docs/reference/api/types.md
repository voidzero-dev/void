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

### `c.isPageRequest()` / `c.isClientNavigation()` / `c.isPrefetch()` {#c-ispagerequest}

Tell whether and how a request renders a page. `c.isPageRequest()` returns `true` when Void answers with a page: a page's loader or action, or the [not-found page](../../guide/pages-routing/errors.md#missing-pages). `c.isClientNavigation()` returns `true` for a client-side navigation or a prefetch, and `false` for a full page load. `c.isPrefetch()` returns `true` only for a prefetch.

All three answer in global middleware, in a page's loader and action, and in the middleware passed to its `defineHandler()`. On a request to a [server route](../../guide/server-routing.md) they return `false`. They apply to [Void Pages](../../guide/pages-routing/overview.md): in an app without Pages, such as an SSR app or a framework like Astro or TanStack Start, they always return `false`.

`c.isPageRequest()` decides from the route that matches the URL, before middleware runs. A `c.rewrite()` answers again for its destination. For a URL that matches no route, it returns `true` when the not-found page would answer. For a [file](../../guide/edge/static-assets.md#who-answers-a-url) it returns `false`, also when a page such as `pages/[...slug].tsx` matches the URL.

Calling `c.isPrefetch()` adds `Vary: Purpose` to client navigation responses, and the navigation that follows a prefetch runs the loader again instead of reusing it. Calling either kind method while a full page load renders keeps that page's data out of client navigations. Call them before the loader returns, not in a deferred prop. See [client navigations and prefetches](../../guide/pages-routing/loaders.md#client-navigations-and-prefetches) and [shared data](../../guide/pages-routing/layouts.md#load-shared-data-only-for-pages).

```ts
interface CloudContext {
  isPageRequest(): boolean;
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
  headDefaults?: HeadConfig;
  /** This request's policy when `csp` is set in void.config.ts. Set another, or false for none. */
  csp?: CspConfig | false;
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

`CspConfig` is the type of `csp` in `void.config.ts`: `import type { CspConfig } from 'void/config'`. See [Content Security Policy](../../guide/pages-routing/content-security-policy.md).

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

For example, `titleTemplate: "%s | My Site"` turns `About` into `About | My Site`. A page can supply its own template or set it to `""` to use the title as written. Otherwise Void uses the middleware template, then the one from `void.config.ts`. A default `title` from middleware or `void.config.ts` is used as written when the page has none.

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

| Option          | Type                              | Description                                                                                                           |
| --------------- | --------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `params`        | Route-specific                    | Required for dynamic routes. Each parameter accepts a `string` or `number`.                                           |
| `query`         | `PageQueryInput<P>`               | Query parameters. Arrays become repeated keys; `null` and `undefined` are omitted.                                    |
| `queryDefaults` | Optional `PageQueryInput<P>` keys | Keys the schema lets you omit. A value equal to its given default stays out of the URL. Pass the defaults explicitly. |
| `hash`          | `string`                          | URL fragment, such as `'details'` or `'#details'`.                                                                    |

Static routes accept optional `query` and `hash` options. Pass raw parameter values for URL encoding. Catch-all parameters preserve `/` separators between segments. Invalid or missing path parameters throw a `TypeError`.

For a page with a `query` schema, `PageQueryInput<P>` checks its input keys and values. If a key is required, pass `query`. Values other than strings, numbers, and booleans use their string form in the URL. Pages without a schema accept `RouteQuery`. See [Page query](../../guide/type-safety.md#page-query) for an example.

Use the returned [`RouteUrl`](#route-types) with `Link`, `<a>`, and `c.redirect()`. See [Typed URLs and Navigation](../../guide/type-safety.md#typed-urls-and-navigation) for setup and examples.

### Route types {#route-types}

Import these types from `void/routes`:

| Type                  | Description                                                                                                      |
| --------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `RoutePathMap`        | Generated map of page, HTTP, and WebSocket route patterns to their parameter names.                              |
| `RoutePath`           | Union of the known route patterns in `RoutePathMap`.                                                             |
| `MiddlewarePaths`     | Nonempty array of [path patterns for global middleware](#middlewarepaths).                                       |
| `PagePathMap`         | Generated map of page patterns to their parameter names.                                                         |
| `PagePath`            | Union of the page patterns in `PagePathMap`; accepted by `useParams()`.                                          |
| `PageParams<P>`       | The params page `P` receives, such as `{ id: string }` for `/users/[id]`.                                        |
| `PageQueryMap`        | Generated map of page patterns to a loader's query schema input and output types.                                |
| `PageQueryInput<P>`   | Query values a link to page `P` accepts; `RouteQuery` when the page has no query schema.                         |
| `PageQuery<P>`        | Query values page `P` reads: validated ones when it sets `exposeQuery`, else the query strings.                  |
| `RouteOptions<P>`     | Options for a route pattern `P`, including its required `params`, optional `query`, `queryDefaults`, and `hash`. |
| `RouteDestination<P>` | `{ pathname: P }` with `RouteOptions<P>`. Defaults to all known routes when `P` is omitted.                      |
| `RouteUrl`            | The URL of one of your routes, returned by `routeUrl()`. `string` unless `typedRoutes` is on.                    |
| `Href`                | A `RouteUrl`, a same-page query or hash, or an external URL. `string` unless `typedRoutes` is on.                |
| `RouteUrlInput`       | `Href`, `URL`, or `RouteDestination`; accepted by router navigation methods and `c.redirect()`.                  |
| `RouteQuery`          | Query keys mapped to `RouteQueryValue` or readonly arrays of those values.                                       |
| `RouteQueryValue`     | `string`, `number`, `boolean`, `null`, or `undefined`.                                                           |

Annotate a dynamic page's `getPrerenderPaths()` as `Promise<PageParams<P>[]>` so TypeScript checks those param names. See [Prerender paths](../../guide/type-safety.md#prerender-paths).

`typedRoutes` is [`routing.typedRoutes`](../config.md#routing-typedroutes). See [Checked URL strings](../../guide/type-safety.md#checked-url-strings).

### `MiddlewarePaths` {#middlewarepaths}

In a file under `middleware/`, declare `export const paths` as a nonempty array of literal paths. Use `satisfies MiddlewarePaths` to check exact paths against generated routes and subtree roots against those routes and their parent paths.

- `/account` matches that path exactly.
- `/account/**` matches `/account` and every path below it.
- `/**` matches every path.
- `!` before any of these leaves the path or folder out, as in `['/**', '!/assets/**']`. It wins over the other entries of the same file, whatever their order. A list needs at least one entry without `!`.

Single-segment route parameters such as `[id]` and `~[username]` work in both exact and subtree patterns. Void tests the same decoded path the router uses on each dispatch, including rewrites. Each file runs at most once per dispatch. Files that omit `paths` run on every request through the global middleware chain.

See [Protecting a Pages section](../../guide/server-routing.md#protecting-a-pages-section) for an example.

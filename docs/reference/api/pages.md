---
description: 'Vite plugins and client runtimes for React, Vue, Svelte, and Solid pages.'
outline: deep
---

# Pages Adapters {#framework-adaptors}

Install the adapter for your framework to use [Pages Routing](../../guide/pages-routing/overview).

## Error components

All four adapters export `PageError` and `ErrorPageProps` for [`_not-found` and `_error` components](../../guide/pages-routing/errors):

```ts
// Also exported by @void/react, @void/vue, @void/svelte, and @void/solid.
import type { ErrorPageProps, PageError } from 'void/pages';
```

`ErrorPageProps` contains `{ error: PageError }`:

```ts
type PageError = Readonly<{
  status: number;
  /** Safe to show. Unexpected failures say "Internal Server Error" in production. */
  message: string;
  /** The reference for this failure: the request's `cf-ray` on Cloudflare, or a random id. */
  id: string;
  origin: 'server' | 'browser';
  /** Development only. */
  stack?: string;
}>;
```

Errors that a page's error component catches in the browser are passed to `reportError()` with the same id as `pageErrorId`. See [Error reports](../../guide/pages-routing/errors.md#error-reports).

## Navigation destinations {#navigation-destinations}

Build a URL with [`routeUrl()`](./types.md#routeurl-path-options) and pass it to `Link`'s `href`. All four adapters use the [`Href`](./types.md#route-types) type for links.

The router's `visit(destination, options?)`, `prefetch(destination, options?)`, and `flush(destination, method?)` accept [`RouteUrlInput`](./types.md#route-types): a string, `URL`, or typed destination object.

`visit()` also accepts a query updater for the page on screen. `previous` has the page's `PageQuery<P>` type, and the returned query is checked against the schema input:

```ts
await router.visit({
  pathname: '/orders',
  query: (previous) => ({ ...previous, status: 'open', page: 1 }),
  queryDefaults: { page: 1 },
});
// /orders?status=open
```

A query updater can only target the current page and must return an object. Targeting another page or returning a non-object throws a `TypeError` before navigation starts. `prefetch()` and `flush()` keep accepting query objects. `queryDefaults` works on any query options, including [`routeUrl()`](./types.md#routeurl-path-options).

Pass `{ confirmLeave: false }` to `visit()` or `refresh()` to go without the question [`useConfirmLeave()`](../../guide/pages-routing/actions-and-forms.md#confirm-leave) would ask.

With [`routing.typedRoutes`](../config.md#routing-typedroutes), `href` and router strings must match one of your routes, or be a same-page or external URL. Without it, both accept any string.

See [Typed navigation](../../guide/pages-routing/overview.md#typed-navigation) for framework examples.

## Link status

`useLinkStatus(href, options?)` returns the same `current`, `active`, and `pending` values that `Link` gives its children. To track a particular link, pass its `href`, `method`, `data`, and `activeMatch`.

| Field     | When it is true                                                                                                                                                |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `current` | The link matches the current page under the [active link rules](../../guide/pages-routing/overview.md#active-links). Void sets `aria-current="page"`.          |
| `active`  | The link is current, or matches a parent section with `activeMatch="prefix"`. Void sets `data-void-active`.                                                    |
| `pending` | A visit to this destination is in progress under the [pending link rules](../../guide/pages-routing/overview.md#pending-links). Void sets `data-void-pending`. |

| Adapter | Reading the result                                            | Reactive inputs                           |
| ------- | ------------------------------------------------------------- | ----------------------------------------- |
| React   | `status.active`                                               | Pass the current props on each render.    |
| Vue     | `status.value.active` in script, `status.active` in templates | Pass refs or getters for changing inputs. |
| Svelte  | `status.active` (destructuring reads the values only once)    | Pass getters for changing inputs.         |
| Solid   | `status().active`                                             | Pass accessors for changing inputs.       |

To find which section of a menu is active, use `isLinkActive(router, href, options?)`:

```ts
import { isLinkActive, useRouter } from '@void/react'; // or @void/vue, @void/svelte, @void/solid
import type { Href } from 'void/routes';

const sections: { href: Href; label: string }[] = [
  { href: '/admin/users', label: 'Users' },
  { href: '/admin/billing', label: 'Billing' },
];

// In a component:
const router = useRouter();
const activeLabel = () =>
  sections.find(({ href }) => isLinkActive(router, href, { activeMatch: 'prefix' }))?.label;
```

Read `activeLabel()` during render so the label follows navigation. To match the pending destination instead, call `isLinkPending(router, navigation, href, options?)` with the result of `useNavigation()`.

## Prefetching {#prefetching}

`Link`'s `prefetch` prop takes `true`, `false`, a strategy, or an array of strategies:

```ts
type LinkPrefetchStrategy = 'hover' | 'click' | 'mount' | 'visible';
```

| Value               | Loads the page                                                                                                   |
| ------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `'hover'` or `true` | When the pointer rests on the link for `hoverDelay`, when it's pressed, when it gets keyboard focus, or on touch |
| `'click'`           | When the mouse button or finger goes down, just before the click                                                 |
| `'mount'`           | Queues a prefetch when the link renders                                                                          |
| `'visible'`         | Queues a prefetch after 300 ms in view. Leaving view cancels a queued visibility prefetch.                       |
| `false`             | Never                                                                                                            |

Combine strategies with an array such as `['visible', 'hover']`. Links to the same destination share a queued prefetch.

Pages runs up to two automatic page prefetches at once. Only one at a time can start from `'visible'` or `'mount'`. Prefetches triggered by `'hover'` or `'click'` take priority over queued links. Following a link starts navigation immediately and pauses new automatic prefetches until the destination renders.

After five seconds, Pages stops waiting for an automatic prefetch and can start another. If you call `router.prefetch()` for the same destination, the shared request can continue past that limit.

Only same-origin GET links to a page prefetch, including URLs that [`routing.rewrites`](../../guide/edge/rewrites.md#client-navigation) send to a page. `Link` skips prefetching when Chromium reports data saver or a 2G connection. Calling `router.prefetch()` explicitly still loads the page.

Prefetching loads the page code and runs the loader unless [`clientProps`](#client-props) supplies the props. If the page exports a [client `prefetch`](../../guide/pages-routing/loaders.md#prefetching-client-data), Void calls it using the matched page, params and query. A rewrite to the same destination shares that entry.

| Trigger            | When the client `prefetch` runs                                                                                                                     |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Another prefetch   | After `cacheFor` expires, even if the previous call is pending. A rejected call can retry immediately.                                              |
| Visit              | At the start of the visit unless a recent prefetch covers it. A `Link` uses its own `cacheFor`. With `'0s'`, only the next visit can use the entry. |
| `router.refresh()` | Every refresh, alongside the loader.                                                                                                                |
| Form action        | The action clears prefetched data and client prefetch entries. The next prefetch or visit can start fresh.                                          |

The page `prefetch` uses Void's route match in the browser, before the server runs middleware. If middleware redirects or rewrites the request, the prefetch has already run for the page the browser matched.

For links that `Link` doesn't render, such as anchors in Markdown content, call `router.prefetch(href)` from your own event handlers. The same cache and `cacheFor` apply, and URLs on another origin are ignored:

```ts
import { useRouter } from '@void/react'; // or @void/vue, @void/svelte, @void/solid

const router = useRouter();

// On pointerenter, focusin or pointerdown of a same-origin anchor:
function prefetchAnchor(anchor: HTMLAnchorElement) {
  void router.prefetch(new URL(anchor.href));
}
```

Following a prefetched link reuses its data when ready. If it is still loading, navigation starts a separate request so [deferred props](../../guide/pages-routing/loaders.md#deferred-props) can stream without delaying the page. A loader that calls [`c.isPrefetch()`](./types.md#c-ispagerequest) opts out: its navigation runs the loader again.

Set `cacheFor` in milliseconds or as a duration such as `'5m'`. To show cached data while refreshing it in the background, use a pair such as `['30s', '5m']`: the page stays fresh for 30 seconds and can be reused for up to 5 minutes.

With `cacheFor="0s"`, the next visit consumes the prefetch. If nobody follows the link, Void discards the loader data and client prefetch after the app’s `prefetch.cacheFor` expires. For a pair, Void uses the second duration. If the app also sets `'0s'`, Void uses its built-in 30-second default for unused entries.

Prefetched page data stays in the tab's memory until a reload. `cacheFor` alone decides how long it lasts, whatever `Cache-Control` the response sends, so pages for signed-in users are reused too. Error responses aren't kept. Any non-GET navigation clears the cache, and so does signing in or out with the Void [auth client](../../guide/auth.md#4-sign-out).

Each adapter plugin's `prefetch` option sets app-wide values:

| Option            | Default | Description                                                                                                                                                                                                 |
| ----------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `defaultStrategy` | `false` | The `prefetch` value for every `Link` that doesn't set its own. A `Link`'s own `prefetch` replaces it, and `prefetch={false}` turns it off. Links with a non-GET `method` or `reloadDocument` don't use it. |
| `hoverDelay`      | `75`    | Milliseconds the pointer rests on a link before `'hover'` prefetches.                                                                                                                                       |
| `cacheFor`        | `'30s'` | The `cacheFor` value for every `Link` that doesn't set its own.                                                                                                                                             |
| `context`         | none    | Path of a browser module whose default export returns the `context` of each page's client `prefetch`. See [Prefetch context](#prefetch-context).                                                            |

### Checking a prefetch {#is-prefetched}

`router.isPrefetched(href)` tells you whether the destination’s client `prefetch` has started and its entry is still within `cacheFor`. A pending call counts. A visit or refresh can start the call too. Rejection, expiry, an action, or a visit consuming a `'0s'` entry clears it.

The result is `false` during server rendering, for other origins, and until the browser has loaded the page code and called its `prefetch`. If middleware serves a different page or params on the initial load or a visit, the result stays `false` for that destination until a later visit renders the browser’s match.

A data integration can use it to choose a cache policy. When the page `prefetch` already started the requests, read from the cache. Otherwise, show cached data and refetch it:

```ts
import { useRouter } from '@void/react'; // or @void/vue, @void/svelte, @void/solid

export function usePageCachePolicy() {
  const router = useRouter();
  return router.isPrefetched(router.url.href) ? 'cache-first' : 'stale-while-revalidate';
}
```

### Keeping prefetched data alive

Return the promise from your page's `prefetch` function so Pages can track the work until it finishes or times out. Pass the supplied `signal` to `fetch` if Pages can safely cancel the request.

A page’s `prefetch` receives a `signal`. Use it to release resources held for a future visit. For example, if your cache returns a release function, register it with `signal.addEventListener('abort', release, { once: true })`.

The page can read the same signal from `router.prefetchSignal`, even while the context loads. It’s absent on a full load and when the server renders a different destination. An unused prefetch expires with its freshness window, or with the app’s expiry window for a one-shot prefetch. A visit using either can keep it alive until the page leaves. Flushing, replacing or rejecting the entry also aborts the signal. Avoid passing it to a fetch that another reader still needs.

### Prefetch context {#prefetch-context}

A page's client `prefetch` receives `{ params, query, url, context, signal }`. To pass app-wide values in `context`, such as your data client, set `prefetch.context` to a module path relative to the project root:

```ts
// vite.config.ts
import { voidReact } from '@void/react/plugin'; // or voidVue, voidSvelte, voidSolid from their /plugin entries
import { defineConfig } from 'vite';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [voidPlugin(), voidReact({ prefetch: { context: './src/prefetch-context.ts' } })],
});
```

The module's default export is a function that returns the context. Augment `PagePrefetchContext` to type it:

```ts
// src/prefetch-context.ts
import { queryClient } from './queries';

declare module 'void/routes' {
  interface PagePrefetchContext {
    queryClient: typeof queryClient;
  }
}

export default function prefetchContext() {
  return { queryClient };
}
```

The factory receives `{ prefetchScope }`, a stable identity for the router. Integrations can use it as a WeakMap key to look up a client registered with `router.prefetchScope`. Each browser router has a separate scope.

The browser loads the module and calls the function the first time a page's `prefetch` runs. Every later call receives the same value. The function may be async; Void awaits it once. If loading the module or calling the function fails, that `prefetch` call fails and the next one tries again. Without any context module, `context` is an empty object.

A data integration can provide its client without any configuration in your app. Its Vite plugin sets `api.voidPrefetchContext` to the specifier of a context module in the same form:

```ts
// In the integration's package
import type { Plugin } from 'vite';

export function myDataPlugin(): Plugin {
  return { name: 'my-data', api: { voidPrefetchContext: 'my-data/prefetch-context' } };
}
```

Void merges every context into one object: integrations in the order of your Vite plugins, then your `prefetch.context`, so your values win when a key repeats. Each module is loaded once, even if more than one plugin names it.

## Client props {#client-props}

A page component can export `clientProps` to render client navigations without running its loader. See [Rendering without the loader](../../guide/pages-routing/loaders.md#client-props) for the pattern and what the page must handle.

```ts
import type { PageClientProps } from 'void/routes';

export const clientProps: PageClientProps<'/people/[username]'> = ({ params, query, url }) => ({
  username: params.username,
  tab: typeof query.tab === 'string' ? query.tab : 'posts',
  profile: undefined,
});
```

| Argument | Value                                                                                                                         |
| -------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `params` | The page's params from the browser's route match, after [`routing.rewrites`](../../guide/edge/rewrites.md#client-navigation). |
| `query`  | The URL's raw query values. Repeated keys become arrays.                                                                      |
| `url`    | The destination URL, before rewrites, without its hash.                                                                       |

`PageClientProps<P>` types `params` for the pattern and requires the return value to match the props of the page's loader. A deferred prop must be a promise of its value, such as `Promise.resolve(cached)`. Without a pattern, `params` is `Record<string, string>` and any object is accepted.

Return `undefined` to run the loader for that navigation. `clientProps` must return synchronously. It runs on every prefetch of the page and again on the visit, so don't start requests in it: return a deferred prop's promise from a client cache that the page's [`prefetch`](../../guide/pages-routing/loaders.md#prefetching-client-data) export warms. Void calls `clientProps` after it has called `prefetch`, without waiting for `prefetch` to settle, or for a prefetch context that is still loading. If it throws, the visit fails, or renders the nearest [error component](#error-components) when there is one.

When a page exports `clientProps` and sets `exposeQuery`, its generated `PageQuery` type includes both the loader's validated output and the raw URL query. Navigations that skip the loader receive strings or arrays of strings, and omit the schema's defaults.

The browser's route match is final. A URL that matches the page renders from `clientProps` even if the server would answer it with a server route, a public file or a middleware rewrite, so return `undefined` for URLs the page doesn't serve.

Void reads the export when it scans `pages/`, so declare it in the page file: `export const`, `export function` and `export { clientProps }` work, `export *` doesn't. Island pages and Markdown pages can't use it.

| Navigation                                                                                | With `clientProps`                                                                                                    |
| ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Link, `router.visit()`, Back and Forward to a URL the browser matches                     | Renders from `clientProps`, no request                                                                                |
| `Link` prefetch or `router.prefetch()`                                                    | Loads the code, calls `prefetch` and `clientProps`, and fetches page data only when `clientProps` returns `undefined` |
| `router.refresh()`                                                                        | Runs the loader and calls `prefetch` again                                                                            |
| Full page load, form actions                                                              | Runs the loader                                                                                                       |
| URL that matches no page in the browser, such as one only middleware rewrites to the page | Runs the loader                                                                                                       |

## Current page {#router-page}

`useRouter().page` is the page the router matched for the current URL, after [`routing.rewrites`](../../guide/edge/rewrites.md#client-navigation). While a visit loads, `useNavigation().page` is the destination's page. It is set when the visit starts, before the page's data arrives, for links, `router.visit()`, and Back and Forward.

```ts
import { useNavigation, useRouter } from '@void/react'; // or @void/vue, @void/svelte, @void/solid

// In a component:
const router = useRouter();
const navigation = useNavigation();

// On /~jdoe with a rewrite to /people/:username:
// router.page → { pattern: '/people/[username]', params: { username: 'jdoe' }, id: 'people/[username]' }
const inTools = () => router.page?.id.startsWith('(tools)/') ?? false;
const openingProfile = () => navigation.page?.pattern === '/people/[username]';
```

| Field     | Value                                                                                                |
| --------- | ---------------------------------------------------------------------------------------------------- |
| `pattern` | The route pattern, such as `/people/[username]`. Route groups like `(tools)` aren't part of it.      |
| `params`  | The decoded params from the URL. A catch-all param holds the rest of the path, like `'guide/intro'`. |
| `id`      | The page file under `pages/` without its extension, such as `(tools)/convert/[tool]`.                |

Both follow the URL's route match, not what renders. They're `null` only when no page matches the URL. When a matched page's loader returns a 404 or throws, they keep that page while [`_not-found` or `_error`](../../guide/pages-routing/errors.md) renders, so a layout still knows the section. `navigation.page` is `null` while idle. They're set during the server render too, so the first render matches the browser. They use the same rules as [`matchPage()`](#matchpage). A page reached only through a middleware rewrite or a fallback has `null`, since only the server sees those. With [generated route types](./types.md#route-types), checking `pattern` narrows `params`.

Read them during render so they follow navigation.

## Matching a URL to a page {#matchpage}

`matchPage(href, options?)` returns the page a URL would render, without loading it. It applies [`routing.rewrites`](../../guide/edge/rewrites.md#client-navigation) and matches pages the same way the router does:

```ts
import { matchPage } from '@void/react'; // or @void/vue, @void/svelte, @void/solid. On the server, import it from 'void'.

matchPage('/~jdoe?tab=posts');
// { pattern: '/people/[username]', params: { username: 'jdoe' } }

matchPage('https://example.com/~jdoe', { origins: ['https://example.com'] });
// { pattern: '/people/[username]', params: { username: 'jdoe' } }
```

`href` can be an absolute URL, a path with a query and hash, or a bare pathname. The result has the page's `pattern` and its decoded `params`. A catch-all param such as `[...path]` holds the rest of the path, like `'guide/intro'`. With [generated route types](./types.md#route-types), checking `pattern` narrows `params`.

`matchPage()` returns `null` when no page serves the URL: an API route, a [redirect](../../guide/edge/redirects.md), an unmatched path, or an absolute URL on another origin. A path is resolved against the current page in the browser. List the origins that serve your app in `origins` to match absolute URLs from them, such as production URLs pasted into a preview deployment. The server doesn't know its own origin, so it matches only paths and listed origins there. Host-scoped rewrites apply to an absolute URL's host.

Call it in a component, loader or handler, not while modules load. [Island pages](../../guide/pages-routing/islands.md) don't load the client router, so in an island component `matchPage()` works during the server render but throws once it hydrates. Middleware rewrites and `routing.fallbacks` depend on the request, so `matchPage()` doesn't apply them.

## Shared runtime API

Import these helpers from your framework's adapter (`@void/react`, `@void/vue`, `@void/svelte`, or `@void/solid`).

| Export                             | Usage                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Link`                             | Renders an anchor for GET and a button for mutations. Accepts `href`, `method`, `data`, `prefetch`, `cacheFor`, `preserveScroll`, [`preserveState`](../../guide/pages-routing/overview.md#page-state), `replace`, `reloadDocument`, `viewTransition`, `activeMatch`, and `onNavigate`. Children can read the [link status](#link-status). |
| `useRouter()`                      | Read `url`, `path`, `query`, `params`, and the matched [`page`](#router-page). Navigate with `visit` or `refresh`, and manage [prefetched pages](#prefetching) with `prefetch`, `flush`, `flushAll`, and `isPrefetched`.                                                                                                                  |
| `useParams()`                      | Read the current page's route parameters. Pass its pattern to type them, e.g. `useParams<'/users/[id]'>()`.                                                                                                                                                                                                                               |
| `usePageQuery()`                   | Read the current page's query. Pass its pattern to type the result, e.g. `usePageQuery<'/users'>()`. See [typed page queries](../../guide/type-safety.md#page-query).                                                                                                                                                                     |
| `useLinkStatus(href, options?)`    | Read a destination's [link status](#link-status): `current`, `active`, and `pending`. Takes `method`, `data`, and `activeMatch`.                                                                                                                                                                                                          |
| `isLinkActive`, `isLinkPending`    | Plain functions that match a [list of destinations](#link-status) with the same rules.                                                                                                                                                                                                                                                    |
| `matchPage(href, options?)`        | Find the [page a URL would render](#matchpage), with its pattern and params, without loading it.                                                                                                                                                                                                                                          |
| `useNavigation()`                  | Read `{ state, location, method, page }`. The state is `idle`, `loading`, or `submitting`. The location and [`page`](#router-page) are the pending destination's.                                                                                                                                                                         |
| `useShared()`                      | Read [shared data](../../guide/pages-routing/layouts.md#shared-data) set by middleware, loaders, or actions.                                                                                                                                                                                                                              |
| `useHead(head)`                    | Add a title, meta tags, or links to the page's head in the browser while the component is mounted. See [setting the head from a component](../../guide/pages-routing/head.md#use-head).                                                                                                                                                   |
| `useNonce()`                       | Return the request's CSP nonce, or `undefined` when the page has none, for an inline `<style>` or `<script>` the component renders. See [inline tags in components](../../guide/pages-routing/content-security-policy.md#use-nonce).                                                                                                      |
| `useForm(url, defaults, options?)` | Manage a [form](#form) bound to a page action. Submit with `post`, `put`, `patch`, or `delete`.                                                                                                                                                                                                                                           |
| `useConfirmLeave(hasChanges)`      | Ask before a page with unsaved changes is replaced. Returns `{ asking, leave, stay }`. Pass a value in React, or a function in the other adapters. See [ask before leaving](../../guide/pages-routing/actions-and-forms.md#confirm-leave).                                                                                                |
| `useIslandForm(defaults)`          | Manage a form in an [island](../../guide/pages-routing/islands.md#forms). Pass the action URL to each submit method. With [typed routes](../config.md#routing-typedroutes), the URL must be a [`RouteUrl`](./types.md#route-types).                                                                                                       |
| `action(url, options?)`            | Run a page action and await its [`ActionResult`](../../guide/pages-routing/actions-and-forms.md#action-helper). Accepts `data`, `params`, `preserveScroll`, and `method` (`POST` by default, or `PUT`, `PATCH`, or `DELETE`).                                                                                                             |
| `isVoidActionError(error)`         | Narrows a thrown action error to `VoidActionError`.                                                                                                                                                                                                                                                                                       |
| `isCallSiteActionError(error)`     | Recognizes expected action errors such as `409` or `422`.                                                                                                                                                                                                                                                                                 |
| `getValidationErrors(body)`        | Reads field errors from `error.body`. Returns `null` when there are none.                                                                                                                                                                                                                                                                 |

On GET links, `data` adds query parameters to the rendered `href`. Primitive values become strings and arrays become repeated keys. Void skips `null` and `undefined` and rejects nested objects. Only GET links accept `prefetch` and `reloadDocument`. Style the current link with [`data-void-active`](../../guide/pages-routing/overview.md#active-links) or `aria-current="page"`, and the pending destination with [`data-void-pending`](../../guide/pages-routing/overview.md#pending-links).

`useForm()` exposes `data`, `pending`, `errors`, `error`, `hasChanges`, `wasSuccessful`, `recentlySuccessful`, and `result`. Use `reset`, `setError`, `clearErrors`, and `clearError` to update the form. React and Solid also provide `setData`. Vue and Svelte island forms also provide `submit(url, method)`.

## Shared plugin options

| Option                                                                          | What it controls                                                                                                                                                                                       |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`prefetch`](#prefetching)                                                      | When to load a page before the visitor follows its link.                                                                                                                                               |
| [`viewTransitions`](../../guide/pages-routing/view-transitions.md)              | Animations between pages.                                                                                                                                                                              |
| [`scrollRestoration`](../../guide/pages-routing/overview.md#scroll-restoration) | Restore the saved position on Back, Forward, and reload. Defaults to `true`. Covers the window and elements with [`data-void-scroll`](../../guide/pages-routing/overview.md#scroll-inside-an-element). |
| [`deployRecovery`](../../guide/pages-routing/overview.md#after-a-deploy)        | Reload after a deployment when the old page can no longer load. Defaults to `true`.                                                                                                                    |

## `@void/vue` {#void-vue}

### `voidVue(options?)` {#voidvue-options}

```ts
import { voidVue } from '@void/vue/plugin';
import { defineConfig } from 'vite';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [voidPlugin(), voidVue()],
});
```

`VoidVueOptions` accepts the [shared plugin options](#shared-plugin-options) and `vue` for the included `@vitejs/plugin-vue` plugin. Use `appSetup` to configure the [Vue app](#vue-app-setup).

### Vue app setup {#vue-app-setup}

To use a Pinia store in your Vue pages, install `pinia` in your app. Then set `appSetup` to the path of a setup module, relative to the project root.

```ts
// vite.config.ts
import { voidVue } from '@void/vue/plugin';
import { defineConfig } from 'vite';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [voidPlugin(), voidVue({ appSetup: './src/vue-app.ts' })],
});
```

Create the store inside `setup(app)` so each server request gets its own instance. The optional `dehydrate()` and `hydrate(state)` functions let the browser start with the state the server used to render the page.

```ts
// src/vue-app.ts
import { createPinia } from 'pinia';
import type { App } from 'vue';

export default function setup(app: App) {
  const pinia = createPinia();
  app.use(pinia);

  return {
    dehydrate: () => pinia.state.value,
    hydrate(state: typeof pinia.state.value) {
      pinia.state.value = state;
    },
  };
}
```

Void calls `setup(app)` on the server for each request that renders a Vue app, and in the browser before mounting the page or an island. Keep setup and both state functions synchronous. Guard browser-only APIs with `if (!import.meta.env.SSR)`.

For a hydrated page, `dehydrate()` runs after rendering and before deferred callbacks. Its return value goes into the HTML, then `hydrate(state)` restores it before the page mounts. Each island gets its own store from `setup(app)`. Pass any server values an island needs as props.

### Vue Runtime {#vue-runtime}

Import the [shared runtime API](#shared-runtime-api) from `@void/vue`.

## `@void/react` {#void-react}

### `voidReact(options?)` {#voidreact-options}

```ts
import { voidReact } from '@void/react/plugin';
import { defineConfig } from 'vite';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [voidPlugin(), voidReact()],
});
```

`VoidReactOptions` accepts the [shared plugin options](#shared-plugin-options), `react` for the included `@vitejs/plugin-react` plugin, and `progressiveChunkSize`.

By default, a `<Suspense>` boundary that finished during server rendering is sent in place, so its content appears with the rest of the page. Only boundaries still waiting on data stream in later. Set `progressiveChunkSize` to a number of bytes to use React's progressive streaming instead. Once the page passes that size, React sends each finished boundary over 500 bytes after the rest of the page. It shows them about 300ms after the first paint, together with any others that have arrived. This helps when a large boundary comes before content that matters more, at the cost of showing the boundary later.

```ts
voidReact({ progressiveChunkSize: 50_000 });
```

### React Runtime {#react-runtime}

Import the [shared runtime API](#shared-runtime-api) from `@void/react`. React schedules navigations as transitions.

React `useForm()` accepts `onSuccess?: () => void | Promise<void>` and `onError?: (error: Record<string, string> | VoidActionError) => void | Promise<void>`. `pending` stays true until callbacks finish. See [submission callbacks](../../guide/pages-routing/actions-and-forms.md#react-submission-callbacks).

React Pages requires React 19. Read a deferred prop with `use()` inside `<Suspense>` and handle rejections with an error boundary. Import `Deferred<T>` from your adapter when annotating props. In React it is a `Promise<T>`. Vue, Svelte, and Solid expose `{ loading, value, error }`.

### React navigation completion {#react-navigation-completion}

By default, `await router.visit()` and `await router.refresh()` wait for React to commit the updated page and URL. You can also request this explicitly with `{ resolveOn: 'commit' }`.

When awaiting navigation inside `startTransition`, a `<form action>`, `useActionState`, or an async `useForm()` callback, pass `{ resolveOn: 'data' }`:

```tsx
startTransition(async () => {
  await saveUser();
  await router.refresh({ resolveOn: 'data' });
});

await router.visit('/account', { resolveOn: 'data' });
```

With `'data'`, the promise resolves when page data is ready, so the Action can finish before React commits. The transition can stay pending through Suspense.

The DOM and URL may still show the previous page after `await`. Use an effect or ref callback for work that needs the updated DOM.

## `@void/svelte` {#void-svelte}

### `voidSvelte(options?)` {#voidsvelte-options}

```ts
import { voidSvelte } from '@void/svelte/plugin';
import { defineConfig } from 'vite';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [voidPlugin(), voidSvelte()],
});
```

`VoidSvelteOptions` accepts the [shared plugin options](#shared-plugin-options) and `svelte` for the included `@sveltejs/vite-plugin-svelte` plugin.

### Svelte Runtime {#svelte-runtime}

Import the [shared runtime API](#shared-runtime-api) from `@void/svelte`. The adapter uses Svelte 5 runes.

## `@void/solid` {#void-solid}

### `voidSolid(options?)` {#voidsolid-options}

```ts
import { voidSolid } from '@void/solid/plugin';
import { defineConfig } from 'vite';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [voidPlugin(), voidSolid()],
});
```

`VoidSolidOptions` accepts the [shared plugin options](#shared-plugin-options) and `solid` for the included `vite-plugin-solid` plugin.

### Solid Runtime {#solid-runtime}

Import the [shared runtime API](#shared-runtime-api) from `@void/solid`.

A page that stays mounted across navigations updates its props in place, as do resolved deferred props, so read props inside JSX or memos instead of copying them in the component body.

## Markdown Package {#markdown-package}

Install `@void/md` alongside your Pages adapter and add `voidMarkdown()` to your Vite plugins. See [Markdown Pages](../../guide/pages-routing/markdown.md) for setup.

| Import path                  | Contents                                                                                 |
| ---------------------------- | ---------------------------------------------------------------------------------------- |
| `@void/md/plugin`            | `voidMarkdown(options?)`, `MarkdownOptions`, `MdPage`                                    |
| `@void/md`                   | `useFrontmatter()`, `MdPage`                                                             |
| `@void/md/pages`             | Generated metadata for Markdown pages, used for navigation, sidebars, and search indexes |
| `@void/md/theme.css`         | Full Markdown theme styles                                                               |
| `@void/md/theme-content.css` | Content-only Markdown styles for apps that provide their own shell/layout                |

`FrontmatterContext` and `setFrontmatter()` are deprecated. Use `useFrontmatter()`.

## Form

Each Pages adapter exports `Form`. Pass the object returned by `useForm()` as `form`; `method` defaults to `post`. It renders validation and action errors, preserves controlled input, and respects known quota retry deadlines without submitting automatically. `renderError` customizes action-error presentation; Svelte uses a snippet. See [Actions and Forms](../../guide/pages-routing/actions-and-forms.md).

Pass `{ throwOnError: false }` as the third argument to `useForm()` to show HTTP failures inline. Validation errors populate `form.errors`; other HTTP failures populate `form.error`. React also calls `onError`. Unexpected failures still throw, and cancelled submissions don't set a form error. See [Handling action errors](../../guide/pages-routing/actions-and-forms.md#validation-errors).

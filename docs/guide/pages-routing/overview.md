---
description: 'Turn files in pages/ into routes. A server loader returns data, and the page component receives it as props.'
outline: deep
---

# Pages Routing

Put UI components in `pages/` to make them routes. A page's server loader returns data, and the component receives it as props. This pattern is inspired by [Inertia.js](https://inertiajs.com/) and works with React, Vue, Svelte, and Solid.

Pages mode starts when a `pages/` directory exists. It can live alongside `routes/`: use pages for UI and routes for APIs. Page components normally run on the server for the first render and in the browser for navigation and interaction.

You can also use your own client-side router and call Void's APIs with [typed fetch](../typed-fetch.md). Pages mode is optional.

## Setup

In an empty project, `void init` can set up Pages for you. Choose React, Vue, Svelte, or Solid and a database or static starter. The generated app includes the matching Vite config and page files.

New Vue starters use TypeScript 6 so `defineProps<T>()` can import a props type. If you use TypeScript 7 with Vue 3.5’s default compiler and a page, error component, or child component fails on an imported props type, declare the type in the component or install `typescript@6`. [Vue compiler issue](https://github.com/vuejs/core/pull/15085)

If you're adding Pages mode manually, install a framework adapter alongside `void`:

::: code-group

```sh [React]
npm install @void/react
```

```sh [Vue]
npm install @void/vue
```

```sh [Svelte]
npm install @void/svelte
```

```sh [Solid]
npm install @void/solid
```

:::

Add both plugins to your Vite config:

::: code-group

```ts [React]
// vite.config.ts
import { voidReact } from '@void/react/plugin';
import { defineConfig } from 'vite';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [voidPlugin(), voidReact()],
});
```

```ts [Vue]
// vite.config.ts
import { voidVue } from '@void/vue/plugin';
import { defineConfig } from 'vite';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [voidPlugin(), voidVue()],
});
```

```ts [Svelte]
// vite.config.ts
import { voidSvelte } from '@void/svelte/plugin';
import { defineConfig } from 'vite';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [voidPlugin(), voidSvelte()],
});
```

```ts [Solid]
// vite.config.ts
import { voidSolid } from '@void/solid/plugin';
import { defineConfig } from 'vite';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [voidPlugin(), voidSolid()],
});
```

:::

Each adapter includes its framework's Vite plugin. Pass framework plugin options via `voidReact({ react: { ... } })`, `voidVue({ vue: { ... } })`, `voidSvelte({ svelte: { ... } })`, or `voidSolid({ solid: { ... } })` if needed.

## Directory Structure

Pages can be flat files such as `about.vue` or directory-based routes such as `about/index.vue`. Both map to the same route:

<PagesFileTree />

Use one page file per URL in each environment.

Pair a page with a `.server.ts` file for server code, such as `about.server.ts` for `about.vue`. Companions also support `.js`, `.mts`, `.mjs`, and [JSX](../server-routing.md#jsx-handlers) with `.tsx` or `.jsx`. They can export:

- A [**loader**](./loaders), which runs on `GET` and returns the data that becomes the page component's props
- [**Actions**](./actions-and-forms), which handle mutations from forms and programmatic calls. Export a single `action` or multiple [named actions](./actions-and-forms#named-actions) when a page has several mutations
- `ssr = false` to opt a route out of server-rendered component HTML while keeping server loaders and client-side routing

File-based routing rules are the same as [server routing](../server-routing.md): `[param]` for dynamic segments, `[...param]` for catch-all, `(group)/` for route groups, and a `.dev` or `.prod` suffix for [environment-only pages](#environment-only-pages).

### Text around a parameter

A segment can combine fixed text with one parameter. `pages/~[username].tsx` renders `/~ada` with `username` set to `"ada"`:

```
pages/
  ~me.tsx           →  /~me
  ~[username].tsx   →  /~ada, /~grace
  [slug].tsx        →  /ada, /~
```

A static page such as `~me.tsx` takes priority over `~[username].tsx`, which takes priority over `[slug].tsx`. The parameter needs at least one character, so `/~` falls through to `[slug].tsx`. See [overlapping routes](../server-routing.md#overlapping-routes) for the full rules.

Build links with the same pattern:

```ts
import { routeUrl } from 'void/routes';

routeUrl('/~[username]', { params: { username: 'ada' } }); // '/~ada'
```

### Environment-only pages

Add a `.dev` or `.prod` suffix before the extension to choose when a page is available:

```
pages/
  about.tsx       →  /about, always
  debug.dev.tsx   →  /debug, development only
  stats.prod.tsx  →  /stats, production only
  home.dev.tsx    →  /home in development
  home.prod.tsx   →  /home in production
```

`.dev` pages run only on the dev server; `.prod` pages run in builds, deployments, and production previews.

Keep the suffix in companion filenames (`home.dev.server.ts`) and place it before `.island` for island pages (`chart.dev.island.tsx`). Layouts are shared across environments.

Production deploys exclude resources used only by `.dev` pages and their companions. Run `void prepare` to generate types for both environments.

## How Navigation Works

The first request receives rendered HTML. Later navigations run the loader and update the page without reloading the document. Form submissions run an action, then refresh page props or redirect.

### After a deploy

Say someone opens your blog, leaves the tab open, and follows a link after you deploy. Void loads the destination as a fresh page so the tab gets the new build. The URL keeps its query string and fragment. If the visitor was submitting a form, Void won’t send it twice.

A deploy [can take a few seconds](https://developers.cloudflare.com/workers/versions-and-deployments/version-skew/) to reach all of Cloudflare's network. Until then, the HTML can come from one version and its scripts from the other, and a script can return a 404. Void reloads such a page until its scripts load, up to 11 times in about 95 seconds. It can reload while someone reads it. Between reloads the server-rendered page stays on screen, but it isn't interactive. A [client-only page](#client-only-pages) has no server-rendered content, so it stays blank until its scripts load.

Void doesn't reload:

- A page that has started, even when an image or a [lazy component](#lazy-components) is missing.
- After someone types into a field or sends a form. A reload would delete the text or send the form twice. The page then isn't interactive until they reload it.
- In the 15 seconds after someone follows a link, so the link can finish. A link that takes longer can be canceled by the next reload.
- A page that answers a form, because that could send the form again.
- When a script returns an error other than 404, or an HTML page with status 200, as a server with a fallback page does for a file it doesn't have.
- More than twice in a row when the server has every script. Then something else stops them, such as a content blocker or a Content Security Policy.

On [island pages](./islands.md) this covers the script that starts the islands and what it imports. If the file of an island itself is missing, that island isn't interactive until the visitor reloads the page.

If a deploy lost a file for good, the page reloads for the whole 95 seconds before Void gives up. A client-only page is blank for that time. Your server and analytics count each reload as a page view.

The reloads come from an inline script, which adds about 2 KB to each page. It gets the nonce when your [Content Security Policy](./content-security-policy.md) has one. A policy without a nonce blocks the script, unless `script-src` lists its hash. Chrome's console error names the hash. Without the script, a page that misses a file reloads at most once.

If you cache HTML on a CDN, purge it on deploy so the fresh page can load the new build. If the CDN keeps returning old HTML whose scripts are gone, the page reloads until Void gives up. Prerendered files in an [`output: "static"`](../ssg.md) app reload the same way. To handle recovery yourself on all pages, set `deployRecovery: false` in your adapter options and provide an [error boundary](./errors.md). This also leaves the inline script out. A page whose code fails to load still [loads once as a new document](./errors.md#failed-page-loads) before the error boundary shows.

### Client-only pages

To render a page component in the browser, export `ssr = false` from its companion `.server.ts` file:

```ts
// pages/dashboard.server.ts
import { defineHandler } from 'void';

export const ssr = false;

export const loader = defineHandler(async () => {
  return { title: 'Dashboard' };
});
```

The loader still runs on the first request, and its props are embedded in the HTML shell. The page component mounts in the browser instead of hydrating server-rendered markup.

Render and prerender flags combine like this:

| Page exports                           | Behavior                                                                  |
| -------------------------------------- | ------------------------------------------------------------------------- |
| `ssr` unset or `true`                  | Server-render component HTML on request.                                  |
| `ssr = false`                          | Return a client-mounted shell on request.                                 |
| `ssr = false` + `prerender = true`     | Prerender a client-mounted shell with embedded loader data.               |
| `ssr = false` + `prerender = false`    | Return the client-mounted shell only on request; never prerender it.      |
| Island page + `ssr = false`            | Invalid. Island pages already use the island renderer.                    |
| `output: "static"` + `prerender` unset | Auto-prerender pages that have known paths, including client-only shells. |

Export `ssr` and `prerender` directly from `.server.ts` as `true` or `false`. Computed values and re-exports are ignored with a warning.

### Typed navigation

Use the `Link` component for SPA navigation between pages. Build dynamic URLs with [`routeUrl()`](../type-safety.md#typed-urls-and-navigation) to check the route pattern and its parameters:

::: code-group

```tsx [React]
import { Link } from "@void/react";
import { routeUrl } from 'void/routes';

<Link href="/users">Users</Link>
<Link href={routeUrl('/users/[id]', { params: { id } })}>View</Link>
```

```vue [Vue]
<script setup lang="ts">
import { Link } from '@void/vue';
import { routeUrl } from 'void/routes';
</script>

<template>
  <Link href="/users">Users</Link>
  <Link :href="routeUrl('/users/[id]', { params: { id } })">View</Link>
</template>
```

```svelte [Svelte]
<script>
  import { Link } from '@void/svelte';
  import { routeUrl } from 'void/routes';
</script>

<Link href="/users">Users</Link>
<Link href={routeUrl('/users/[id]', { params: { id } })}>View</Link>
```

```tsx [Solid]
import { Link } from "@void/solid";
import { routeUrl } from 'void/routes';

<Link href="/users">Users</Link>
<Link href={routeUrl('/users/[id]', { params: { id } })}>View</Link>
```

:::

Enable [`routing.typedRoutes`](../type-safety.md#checked-url-strings) to catch misspelled URLs in links and router calls. Apps created with `void init` already have it enabled.

`Link` also supports query data, history replacement, full-page navigation, and cancellation:

::: code-group

```tsx [React]
import { Link } from '@void/react';

<Link href="/users" data={{ page: 2, tag: ['active', 'new'] }}>
  Filtered users
</Link>

<Link href="/users" replace>
  Users
</Link>

<Link href="/logout" reloadDocument>
  Sign out
</Link>

<Link
  href="/settings"
  onNavigate={(event) => {
    if (!navigator.onLine) {
      event.preventDefault();
    }
  }}
>
  Settings
</Link>
```

```vue [Vue]
<script setup lang="ts">
import { Link } from '@void/vue';

function onNavigate(event: { preventDefault(): void }) {
  if (!navigator.onLine) {
    event.preventDefault();
  }
}
</script>

<template>
  <Link href="/users" :data="{ page: 2, tag: ['active', 'new'] }">Filtered users</Link>
  <Link href="/users" replace>Users</Link>
  <Link href="/logout" reload-document>Sign out</Link>
  <Link href="/settings" :on-navigate="onNavigate">Settings</Link>
</template>
```

```svelte [Svelte]
<script lang="ts">
  import { Link } from '@void/svelte';
</script>

<Link href="/users" data={{ page: 2, tag: ['active', 'new'] }}>Filtered users</Link>

<Link href="/users" replace>Users</Link>

<Link href="/logout" reloadDocument>Sign out</Link>

<Link
  href="/settings"
  onNavigate={(event) => {
    if (!navigator.onLine) {
      event.preventDefault();
    }
  }}
>
  Settings
</Link>
```

```tsx [Solid]
import { Link } from '@void/solid';

<Link href="/users" data={{ page: 2, tag: ['active', 'new'] }}>
  Filtered users
</Link>

<Link href="/users" replace>
  Users
</Link>

<Link href="/logout" reloadDocument>
  Sign out
</Link>

<Link
  href="/settings"
  onNavigate={(event) => {
    if (!navigator.onLine) {
      event.preventDefault();
    }
  }}
>
  Settings
</Link>
```

:::

To ask before leaving a page with unsaved changes, use [`useConfirmLeave()`](./actions-and-forms.md#confirm-leave). It covers every link on the page, Back, and Forward.

`prefetch` and `reloadDocument` work only with GET links. GET `data` becomes query parameters; use scalar values or arrays.

For programmatic navigation, use `useRouter()`. Pass a typed destination object to `visit()`, `prefetch()`, or `flush()`:

```ts
import { useRouter } from '@void/vue'; // or "@void/react", "@void/svelte", "@void/solid"
import type { RouteDestination } from 'void/routes';

const router = useRouter();
const profile = {
  pathname: '/users/[id]',
  params: { id: 42 },
  query: { tab: 'activity' },
} satisfies RouteDestination;

await router.prefetch(profile);
await router.visit(profile);
router.flush(profile); // clear its prefetched data
router.refresh(); // re-fetch current page props, keeping the same history entry
router.visit('/logout', { method: 'POST' }); // non-GET navigation
```

You can also pass URL strings or `URL` instances to these router methods. See [Typed URLs and Navigation](../type-safety.md#typed-urls-and-navigation) for query values, fragments, and catch-all routes.

`visit()` can update the current page's query with a function. `previous` is the query `usePageQuery()` returns, and the result is checked against the page's schema input:

```ts
await router.visit({
  pathname: '/orders',
  query: (previous) => ({ ...previous, status: 'open', page: 1 }),
  queryDefaults: { page: 1 },
});
// /orders?status=open
```

A query updater can only target the page on screen. See [Page query](../type-safety.md#page-query) for `queryDefaults` and the schema types.

`router.visit()` updates the page in place for same-origin URLs. `http(s)` URLs on another origin get a full page load, and other schemes such as `javascript:` are rejected.

#### Shallow URL updates

Use `shallow: true` for state that only affects the client, such as which settings panel is open. If a query parameter changes what your loader returns, use a regular visit so the page data matches the URL.

On `/settings?panel=files`, call `showBilling()` to switch to `/settings?panel=billing` without fetching page data. The page keeps its state and deferred props.

```ts
import { useRouter } from '@void/vue'; // or "@void/react", "@void/svelte", "@void/solid"

const router = useRouter();

function showBilling() {
  return router.visit('?panel=billing', { shallow: true, replace: true });
}
```

Read `router.query.get('panel')` when rendering the panel. Components that read `router.query` or `router.url` can re-render when the URL changes. In React, the event handler still sees the values from its render, even after `await router.visit(...)`. `usePageQuery()` keeps the query that produced the current page data.

`replace: true` reuses the current history entry. Omit it to let Back and Forward switch panels without fetching the page again. Scroll stays in place unless you pass `preserveScroll: false`.

Shallow visits only support GET requests that change the current page's query or hash. You can't pass `data`.

For dynamic route params, use `useParams()` from the same adapter package. Pass the page's URL pattern as the type argument to type the result:

::: code-group

```tsx [React]
// pages/posts/[id].tsx
import { useParams } from '@void/react';

export default function PostPage() {
  const { id } = useParams<'/posts/[id]'>(); // { id: string }
  return <h1>Post {id}</h1>;
}
```

```vue [Vue]
<!-- pages/posts/[id].vue -->
<script setup lang="ts">
import { useParams } from '@void/vue';

const params = useParams<'/posts/[id]'>(); // { id: string }
</script>

<template>
  <h1>Post {{ params.id }}</h1>
</template>
```

```svelte [Svelte]
<!-- pages/posts/[id].svelte -->
<script lang="ts">
  import { useParams } from '@void/svelte';

  const params = useParams<'/posts/[id]'>(); // { id: string }
</script>

<h1>Post {params.id}</h1>
```

```tsx [Solid]
// pages/posts/[id].tsx
import { useParams } from '@void/solid';

export default function PostPage() {
  const params = useParams<'/posts/[id]'>(); // { id: string }
  return <h1>Post {params.id}</h1>;
}
```

:::

See [Page params](../type-safety.md#page-params) for how patterns are checked.

### Active links

`Link` marks the link to the current page with `aria-current="page"` and `data-void-active`. Use them to style navigation:

```css
nav a[data-void-active] {
  font-weight: 600;
}
```

A link is active only on its own path by default. Set `activeMatch="prefix"` to keep it active on nested pages:

::: code-group

```tsx [React]
<nav>
  <Link href="/">Home</Link>
  <Link href="/users" activeMatch="prefix">
    Users
  </Link>
</nav>
```

```vue [Vue]
<nav>
  <Link href="/">Home</Link>
  <Link href="/users" active-match="prefix">Users</Link>
</nav>
```

```svelte [Svelte]
<nav>
  <Link href="/">Home</Link>
  <Link href="/users" activeMatch="prefix">Users</Link>
</nav>
```

```tsx [Solid]
<nav>
  <Link href="/">Home</Link>
  <Link href="/users" activeMatch="prefix">
    Users
  </Link>
</nav>
```

:::

| Current URL     | `href="/users"` | `href="/users" activeMatch="prefix"` |
| --------------- | --------------- | ------------------------------------ |
| `/users`        | both attributes | both attributes                      |
| `/users?page=2` | both attributes | both attributes                      |
| `/users/42`     | none            | `data-void-active`                   |
| `/users-admin`  | none            | none                                 |

`aria-current="page"` marks only the exact page, so select `[aria-current="page"]` to style it differently from its section. A link to `/` is active only on the home page.

Query parameters let you distinguish pagination links from filter tabs. A link is active when the current URL contains all of its query parameters with the same values. Extra parameters and their order don't matter, and a GET link's `data` counts as part of its query:

| Current URL                  | Link                           | Active          |
| ---------------------------- | ------------------------------ | --------------- |
| `/posts?page=2`              | `href="/posts?page=1"`         | none            |
| `/posts?page=2`              | `href="/posts?page=2"`         | both attributes |
| `/issues?status=open&page=2` | `href="/issues?status=open"`   | both attributes |
| `/issues?status=open`        | `href="/issues?status=closed"` | none            |

On nested pages, `activeMatch="prefix"` compares only the path, so `href="/reports?range=30d"` has `data-void-active` on `/reports/42`.

Paths are case-sensitive and respect trailing slashes; hashes are ignored. External and non-GET links are never active.

To mark a default filter such as an "All" tab, set `aria-current` or `data-void-active` yourself. Your value overrides the computed one.

### Pending links

While a page loads, `Link` adds `data-void-pending` to every link to it. Use it to show that a click is being handled:

```css
a[data-void-pending] {
  opacity: 0.6;
  /* Skip visits that finish quickly, such as to a prefetched page */
  transition: opacity 0.15s 0.1s;
}
```

A pending link matches the destination's path, query, and hash. A link to `/users?page=2` won't show as pending while page 3 loads. Non-GET links also match the request method. During `router.refresh()`, links to the current page are pending.

A `data-void-pending` you pass to `Link` replaces the computed value. For a loading indicator that covers the whole page, use [`useNavigation()`](../../reference/api/pages.md).

### Reading link status

To highlight a whole sidebar row, read `active` in the parent with `useLinkStatus()`. Give it the same destination and matching options as the link:

::: code-group

```tsx [React]
import { Link, useLinkStatus } from '@void/react';
import type { Href } from 'void/routes';

function SidebarItem({ href, label }: { href: Href; label: string }) {
  const { active } = useLinkStatus(href, { activeMatch: 'prefix' });
  return (
    <li className={active ? 'item item-active' : 'item'}>
      <Link href={href} activeMatch="prefix">
        {label}
      </Link>
    </li>
  );
}
```

```vue [Vue]
<script setup lang="ts">
import { Link, useLinkStatus } from '@void/vue';
import type { Href } from 'void/routes';

const props = defineProps<{ href: Href; label: string }>();
const status = useLinkStatus(() => props.href, { activeMatch: 'prefix' });
</script>

<template>
  <li :class="['item', { 'item-active': status.active }]">
    <Link :href="href" active-match="prefix">{{ label }}</Link>
  </li>
</template>
```

```svelte [Svelte]
<script lang="ts">
  import { Link, useLinkStatus } from '@void/svelte';
  import type { Href } from 'void/routes';

  let { href, label }: { href: Href; label: string } = $props();
  const status = useLinkStatus(() => href, { activeMatch: 'prefix' });
</script>

<li class="item" class:item-active={status.active}>
  <Link {href} activeMatch="prefix">{label}</Link>
</li>
```

```tsx [Solid]
import { Link, useLinkStatus } from '@void/solid';
import type { Href } from 'void/routes';

function SidebarItem(props: { href: Href; label: string }) {
  const status = useLinkStatus(() => props.href, { activeMatch: 'prefix' });
  return (
    <li class="item" classList={{ 'item-active': status().active }}>
      <Link href={props.href} activeMatch="prefix">
        {props.label}
      </Link>
    </li>
  );
}
```

:::

If only the link label changes, read `pending` from the link itself:

::: code-group

```tsx [React]
<Link href="/users">{({ pending }) => (pending ? 'Loading users…' : 'Users')}</Link>
```

```vue [Vue]
<Link href="/users" v-slot="{ pending }">{{ pending ? 'Loading users…' : 'Users' }}</Link>
```

```svelte [Svelte]
<Link href="/users">
  {#snippet children({ pending })}
    {pending ? 'Loading users…' : 'Users'}
  {/snippet}
</Link>
```

```tsx [Solid]
<Link href="/users">{({ pending }) => (pending ? 'Loading users…' : 'Users')}</Link>
```

:::

When a visit to `/users` finishes, the label changes back to “Users”. See [Link status](../../reference/api/pages.md#link-status) to match several destinations.

### Prefetching

Add `prefetch` to a `Link` to load its page before the user clicks. This markup works in all four adapters:

```html
<Link href="/dashboard" prefetch>Dashboard</Link>
```

The page loads on hover, press, keyboard focus, or touch. The next visit can use the cached data. Use `cacheFor` to choose how long to reuse it. If the page keeps its data in a client-side store, export a [client `prefetch`](./loaders.md#prefetching-client-data) to start those requests too.

For an app-wide default, set `prefetch.defaultStrategy` in your adapter plugin. A link's own `prefetch` value overrides it.

On a long list, Pages prefetches links using `'visible'` or `'mount'` one at a time. Combine `'visible'` with `'hover'` to give a link priority when someone hovers over it, focuses it, or presses it. Following a link starts navigation without waiting for other prefetches to finish.

`Link` skips prefetching when the browser reports data saver or a 2G connection. Only Chromium-based browsers report these settings. See [Prefetching](../../reference/api/pages.md#prefetching) for all strategies and cache options.

Prefetching runs the destination's loader, so keep loaders free of side effects such as counting views.

### Reading the current page

`useRouter().page` tells you which page is showing and its params, after `routing.rewrites`. For example, a layout can highlight a section for every page in `pages/(tools)/`, even when a rewrite such as `/t/:tool` serves them:

```ts
import { useRouter } from '@void/react'; // or @void/vue, @void/svelte, @void/solid

// In a component:
const router = useRouter();
const inTools = () => router.page?.id.startsWith('(tools)/') ?? false;
```

While a visit loads, `useNavigation().page` is the destination, before its data arrives. See [Current page](../../reference/api/pages.md#router-page).

### When page state resets {#page-state}

Say `pages/posts/[id]` shows a post with a comment box. A reader types a comment on `/posts/1`, then sorts the comments with a link to `/posts/1?sort=new`. The draft stays. When they follow a link to `/posts/2`, the page starts fresh: an empty comment box, and a `useForm()` bound to post 2.

That's the rule in every adapter. A page's identity is its page component plus its route params. The query string and hash aren't part of it. A navigation to the same identity keeps the page component mounted, whatever started it: a link, a form that redirects back, `router.refresh()`, or back and forward. A navigation to another identity mounts a new instance, so its state, effects and forms start over. Layouts stay mounted either way.

While the page stays mounted, its props, `useParams()`, `usePageQuery()` and `useRouter()` follow the new URL. Read them where they render, rather than copying them into state once.

To decide for one navigation, pass `preserveState` to `Link`, `router.visit()` or `router.refresh()`:

```ts
import { useRouter } from '@void/react'; // or @void/vue, @void/svelte, @void/solid

const router = useRouter();

// Keep the page mounted while the params change, such as stepping through photos.
await router.visit('/photos/8', { preserveState: true });

// Start over on the same page, such as after discarding a draft.
await router.visit('/posts/1', { preserveState: false });
```

`preserveState: true` keeps the page across params; a different page component still mounts fresh. `preserveState: false` mounts a new instance even for the same page and params.

To keep state across posts without either option, put it in a [layout](./layouts.md). A layout above `pages/posts/[id]` keeps a sidebar's search box while the reader moves from post to post.

### Matching a URL to a page

To find out which page a link points to without visiting it, call [`matchPage()`](../../reference/api/pages.md#matchpage). For example, an app that saves bookmarks can describe a pasted URL:

```ts
import { matchPage } from '@void/react'; // or @void/vue, @void/svelte, @void/solid

function describeBookmark(url: string): string {
  const page = matchPage(url, { origins: ['https://example.com'] });
  if (page?.pattern === '/people/[username]') {
    return `Profile of ${page.params.username}`;
  }
  return url;
}
```

It applies `routing.rewrites`, so `/~jdoe` matches `pages/people/[username]` when a rewrite sends it there. It doesn't run the page's loader.

## Scroll Restoration

Void manages scroll position for Pages automatically:

- **Back/forward navigation and reloads** restore the saved scroll position.
- **New navigation** scrolls to the top of the page.
- **Actions and forms** keep scroll when updating the current page. Redirects follow normal navigation behavior.
- **Hash links** (`/docs#api`) scroll to the target element. Same-page hash links (`#section`) skip the server fetch unless you request a fresh page with `preserveState: false`. If the target renders later, such as inside Suspense or after client-side data loads, Void scrolls to it when it appears, unless the visitor turns the mouse wheel, clicks, taps, or presses a key first. It waits up to 10 seconds. The same applies when a visitor opens a URL with a hash directly, as long as the page hasn't scrolled by then.

### Scroll inside an element

When your layout scrolls an element instead of the window, name the element with `data-void-scroll`:

```tsx [pages/layout.tsx]
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <div className="app">
      <nav>…</nav>
      <main data-void-scroll="main">{children}</main>
    </div>
  );
}
```

The element needs a limited height and `overflow: auto`, or the window scrolls instead. Here, `.app` is as tall as the browser window and `<main>` fills it:

```css
body {
  margin: 0;
}

.app {
  display: flex;
  height: 100dvh;
}

main {
  flex: 1;
  overflow: auto;
}
```

Void then treats `<main>` like the window. Scroll down a list in it, open an item and press Back, and you're at the same place in the list. A new page starts at the top, a reload keeps your place, and `preserveScroll` and `scrollRestoration: false` apply to it too. The attribute works the same in Vue, Svelte, and Solid.

Void restores the position when the page renders. An element that renders later starts at the top. If the items of a list load later, such as with `defer()` or a request from the browser, Void can only scroll as far as the content that is already there. To restore the position in a list, return its items from the loader without `defer()`.

Give each element on a page a different value. Void uses the value to find the element, so a page can render a new element and still get its position back. Don't leave the value out: in JSX, `data-void-scroll` without a value is the same as `data-void-scroll="true"`, so all such elements have the same name. Leave the attribute off an element that should stay where it is on every page, such as a sidebar in the layout.

A hash link on the same page scrolls only the elements that contain its target. If the page has no target named `top`, a link to `#top` scrolls the window and every named element to the top. In Firefox, clicking the same plain `<a href="#top">` again scrolls only the window.

[Island pages](./islands.md) load a new document on every navigation, so the browser restores the window there and Void doesn't restore named elements.

### Turn off restoration

To scroll to the top (or to the URL’s hash) on Back, Forward, and reload, pass `scrollRestoration: false` to the adapter you already use in your Vite `plugins` list:

::: code-group

```diff [React]
- plugins: [voidPlugin(), voidReact()],
+ plugins: [voidPlugin(), voidReact({ scrollRestoration: false })],
```

```diff [Vue]
- plugins: [voidPlugin(), voidVue()],
+ plugins: [voidPlugin(), voidVue({ scrollRestoration: false })],
```

```diff [Svelte]
- plugins: [voidPlugin(), voidSvelte()],
+ plugins: [voidPlugin(), voidSvelte({ scrollRestoration: false })],
```

```diff [Solid]
- plugins: [voidPlugin(), voidSolid()],
+ plugins: [voidPlugin(), voidSolid({ scrollRestoration: false })],
```

:::

### Keep the position when opening a page

To keep the current scroll position, pass `preserveScroll: true`:

```ts
router.visit('/users', { preserveScroll: true });
```

`Link` also accepts `preserveScroll`:

::: code-group

```tsx [React]
<Link href="/users" preserveScroll>
  Users
</Link>
```

```vue [Vue]
<Link href="/users" preserve-scroll>Users</Link>
```

```svelte [Svelte]
<Link href="/users" preserveScroll>Users</Link>
```

```tsx [Solid]
<Link href="/users" preserveScroll>
  Users
</Link>
```

:::

## What the first page loads

A production build puts what the first page needs in a few files, so the page can hydrate sooner. Everything the client entry and the root layout import when the page starts goes into a few groups:

- **`styles`**: the stylesheets your app and its packages import on first load.
- **`vendor`**: packages from `node_modules`. The file keeps its name until your dependencies change, so returning visitors keep it cached across deploys.
- **`shell`**: your own modules that the entry and the root layout import.
- **`common`**: modules the [islands](./islands.md) runtime loads too. Island pages load this file and never the shell.
- **`shared-lazy`**: modules the shell uses right away and an island loads when it hydrates. An island set to hydrate on visibility can wait until it scrolls into view.

Each page, and anything the shell loads with `import()`, keeps its own chunks and loads when needed. The client entry and the root layout stay small files of their own. The entry waits for the first page, and that page imports the shell, so an entry inside the shell would never finish loading. The client loads the layout with `import()`, like a page.

A module in a group runs when the module that imports it runs, not as soon as the group file loads. So a throw from a module that only the layout imports still happens inside the layout's `import()`, and the page shows your [error page](./errors.md).

Void keeps stylesheets that load together in import order. For example, a component library can override a reset you import before it, and your own stylesheet can override the library. When your app also has island pages, Void separates the styles both entries use from those only one entry needs. This keeps the root layout’s styles off an island page that sets `layout = false` when no other island uses that layout.

A page's own stylesheets load after the shared ones it imports, so a page can override a component's styles:

```ts
import { Card } from '../src/card'; // imports card.css, and another page uses it too
import './pricing.css'; // overrides card.css
```

Import a page's own stylesheets last. In a build, they load after shared stylesheets even if you import them first, while the dev server follows your import order.

The groups reach the root layout's imports because the build adds the layout as an entry. See [How the root layout loads](./layouts.md#how-the-root-layout-loads).

A change to a shell module changes the whole shell file. If you deploy shell changes many times a day, you may prefer Rolldown's default splitting. Set `codeSplitting: true` to turn off Void's groups for that output.

```ts
// vite.config.ts
import { voidReact } from '@void/react/plugin'; // or @void/vue/plugin, @void/svelte/plugin, @void/solid/plugin
import { defineConfig } from 'vite';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [voidPlugin(), voidReact()],
  build: {
    rolldownOptions: {
      // Rolldown's default splitting
      output: { codeSplitting: true },
    },
  },
});
```

An empty `codeSplitting: {}` keeps Void's groups. So does setting only `codeSplitting.inlineChunks` or its deprecated alias `experimentalInlineCommonChunks`. This option copies small shared chunks into the files that import them and leaves the group files alone. See Rolldown's [inline chunks](https://rolldown.rs/in-depth/inline-chunks) guide.

Void leaves the output's splitting and stylesheet order to you when you set any other `codeSplitting` option, `advancedChunks`, or `manualChunks`.

To choose your own groups instead, list them. Void adds none of its own, and doesn't turn on `strictExecutionOrder` either. Set it yourself if your groups take what the root layout imports, so a throw there still shows your error page. Set it too if pages share a stylesheet they import directly, such as `import '../src/theme.css'`. Without it, that stylesheet loads after the page's own.

Group stylesheets that load together to preserve their import order. A group's stylesheets load before those of the files that import it. If you put a component library in a group of its own, a reset you import before the library then overrides it. If your app has multiple entries, keep their separate styles in separate groups.

```ts
// vite.config.ts
export default defineConfig({
  plugins: [voidPlugin(), voidReact()],
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'styles', tags: ['$initial'], test: /\.css$/, entriesAware: true, priority: 2 },
            { name: 'charts', test: /node_modules[\\/]echarts/, priority: 1 },
          ],
        },
        strictExecutionOrder: true,
      },
    },
  },
});
```

The dev server serves modules one at a time, as before. See Rolldown's [manual code splitting](https://rolldown.rs/in-depth/manual-code-splitting) guide for the group options.

### Pages outside the root layout

A page with `layout = false` or a `!name` layout doesn't load the root layout. When your app has one, Void splits each group by who loads it, so that page skips what only the layout needs:

| Files                                            | What they hold                                              | Loaded by                           |
| ------------------------------------------------ | ----------------------------------------------------------- | ----------------------------------- |
| `vendor`, `shell`                                | What the client entry imports, such as your framework       | Every page                          |
| `styles-layout`, `vendor-layout`, `shell-layout` | What the root layout imports and no page outside it does    | Pages inside the root layout        |
| `styles-shared`, `vendor-shared`, `shell-shared` | What both the root layout and a page outside it import      | Pages inside, and pages that use it |
| `styles-pages`                                   | Stylesheets pages share that the root layout doesn't import | Pages that use it                   |

Every page applies the stylesheets it shares in the order it imports them, and so does an island page. A stylesheet that only one page imports loads after the shared ones, even if you import it first. To keep that order, a file only holds stylesheets that follow one another wherever they load, so Void starts a new one wherever that changes. If you add the first page outside the layout to an existing app, check pages where two stylesheets set the same property: their order can change to match your imports. Pages inside load a few more files in most apps, and many more when most of your components have their own styles and several pages leave the layout out.

A page outside shares one file of scripts with the others outside. Stylesheets, and the scripts that import them, get a numbered file for each set of pages that loads them, so a page outside doesn't pick up a stylesheet from another one. A stylesheet that a page only loads later, with `import()`, stays out of its first load, and so do the scripts that import one. Another shared script can still download early, when a different page outside the layout needs it right away, but it doesn't run until something imports it.

Void follows imports to decide what a page shares with the layout, before unused exports are dropped. If a page outside imports one component from a package's index, such as `import { Button } from 'ui-kit'`, it also gets the other `ui-kit` components your root layout uses, with their styles. To avoid that, import the component from its own path when the package has one, such as `ui-kit/button`.

### Lazy components

A lazy component's chunk loads only when something renders it: React's `lazy()`, Vue's `defineAsyncComponent()`, Solid's `lazy()` or a Svelte `{#await import()}` block. When the server renders one, the page's HTML links its stylesheets, in dev and in a build, so it shows styled before the browser loads its chunk. A lazy component the page keeps but doesn't render adds nothing.

React sends the page once the lazy components in its shell have loaded, along with any lazy components they render, so their markup and stylesheets arrive together. A lazy component that starts loading later, inside a Suspense boundary that waits for data, gets its stylesheets when the browser loads its chunk. Svelte renders an `{#await}` block's pending branch on the server, and the component renders in the browser, already styled. [Island pages](./islands.md) don't link a lazy component's stylesheets yet.

Frameworks keep a lazy component once it loads, so later requests don't import it again. With React and Solid, call `import()` inside the function you pass to `lazy()`, and every later page links the stylesheets of the modules it loaded. An `import.meta.glob()` loader, a computed path and your own retry helper all work:

```tsx [pages/dashboard.tsx]
import { lazy } from 'react'; // or 'solid-js'

type Chart = typeof import('../src/charts/Revenue.tsx');
const charts = import.meta.glob<Chart>('../src/charts/*.tsx');
const Revenue = lazy(charts['../src/charts/Revenue.tsx']);
```

If the function contains anything other than one `import()`, React can send the first page before it knows all the stylesheets, for example when the function waits for something else first. A page that Void [prerenders](../edge/prerendering.md) or [caches](../edge/revalidation.md) keeps that HTML. If it needs the styles, import them from the page.

Some components get their stylesheets on the first request at most, and later pages arrive unstyled until the browser loads the chunk:

- **React and Solid:** the function returns a promise that something else started, such as `const chart = import('./Chart.tsx')` at the top of a module. Or the file doesn't call `lazy` directly from `react` or `solid-js`: your own module re-exports it, you assign it to another variable, the file declares another variable or prop named `lazy`, or an npm package calls it.
- **Vue:** Void learns which components rendered from `@vitejs/plugin-vue`, which lists `.vue` files only. An async component that imports something else misses out, such as a barrel `charts/index.ts` that re-exports `LineChart.vue`, or a render-function component in a `.tsx` file.
- **Svelte:** an `{#await}` block that reuses a promise created once, in `<script module>` or a caching helper, imports the component only once. Call `import()` in the block instead.

For those components, import the stylesheet from the page or layout that renders them, such as `import '../src/chart.css'`. It then ships with the page's own CSS on every request.

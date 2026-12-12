---
description: "Load a page's data in a companion .server.ts file. The component receives that data as typed props."
outline: deep
---

# Loaders & Props

A loader fetches the data a page needs. Define it in a companion `.server.ts` file using the same `defineHandler` API as [server routes](../server-routing.md).

## Defining a Loader

`loader` runs on GET requests and returns an object that becomes the page's props:

```ts
// pages/users/index.server.ts
import { users } from '@schema';
import { defineHandler } from 'void';
import type { InferProps } from 'void';
import { db } from 'void/db';

export type Props = InferProps<typeof loader>; // [!code highlight]

export const loader = defineHandler(async (c) => {
  return { users: await db.select().from(users) };
});
```

`InferProps` infers the loader’s return type, so page props stay in sync with the data it returns.

Return data directly to preserve values such as `Date`, `Map`, `Set`, `bigint`, `RegExp`, `URL`, and `undefined`. Page props and shared data keep these types across rendering, hydration, navigation, and deferred loading, including repeated or cyclic references.

Returning `Response.json()` uses JSON conversion instead. Functions and custom class instances can't be sent as page data.

## Response Status

Use `c.status()` to render the current page with an HTTP error status, such as `403` or `503`. Return the page's props as usual:

```ts
// pages/maintenance.server.ts
import { defineHandler } from 'void/handler';

export const loader = defineHandler((c) => {
  c.status(503);
  c.header('Retry-After', '120');
  return { message: 'Down for maintenance' };
});
```

The browser receives HTTP `503` and a `Retry-After` header, while the page renders with `{ message: 'Down for maintenance' }`. Client-side navigation uses the same status, props, and layouts.

You can also set the status in middleware before `await next()`. Set it before deferred streaming starts. To show an error component instead of the requested page, [throw an `HTTPException`](./errors.md#http-exceptions).

## Client Navigations and Prefetches

A loader runs for a full page load, for a client-side navigation, and when a [`Link` prefetches](../../reference/api/pages.md#prefetching) the page. `c.isClientNavigation()` returns `true` for a navigation or a prefetch, and `false` for a full page load.

An app that keeps its data in a client-side cache can skip the query on client navigations. The page opens at once and reads its cache:

```ts
// pages/projects/index.server.ts
import { projects } from '@schema';
import { defineHandler } from 'void';
import type { InferProps } from 'void';
import { db } from 'void/db';

export type Props = InferProps<typeof loader>;

export const loader = defineHandler(async (c) => {
  if (c.isClientNavigation()) {
    // The page reads its client cache, and fetches if the cache is empty.
    return { projects: undefined };
  }
  // A full page load renders the data, and the page seeds its cache with it.
  return { projects: await db.select().from(projects) };
});
```

A prefetch counts as a client navigation. The navigation that follows reuses the prefetched result, so this loader stays cheap on hover too.

### Rendering Without the Loader {#client-props}

The loader above still costs a round trip on every client navigation, even though it returns almost nothing. A press without a hover, a tap, the keyboard, `router.visit()` and Back all wait for it. To skip it, export `clientProps` from the page component instead of branching in the loader:

```ts
// pages/projects/index.server.ts
import { projects } from '@schema';
import { defineHandler } from 'void';
import { db } from 'void/db';

export type Project = typeof projects.$inferSelect;
// Undefined when the page reads its client cache instead.
export type Props = { projects: Array<Project> | undefined };

export const loader = defineHandler<Props>(async () => {
  // A full page load renders the data, and the page seeds its cache with it.
  return { projects: await db.select().from(projects) };
});
```

::: code-group

```tsx [React]
// pages/projects/index.tsx
import type { PageClientProps } from 'void/routes';
import type { Props } from './index.server';

// Client navigations render at once and read the client cache.
export const clientProps: PageClientProps<'/projects'> = () => ({ projects: undefined });

export default function ProjectsPage(props: Props) {
  // Seeds the cache with props.projects when present, and reads or fetches it otherwise.
}
```

```vue [Vue]
<!-- pages/projects/index.vue -->
<script lang="ts">
import type { PageClientProps } from 'void/routes';

// Client navigations render at once and read the client cache.
export const clientProps: PageClientProps<'/projects'> = () => ({ projects: undefined });
</script>

<script setup lang="ts">
import type { Props } from './index.server';

const props = defineProps<Props>();
// Seeds the cache with props.projects when present, and reads or fetches it otherwise.
</script>
```

```svelte [Svelte]
<!-- pages/projects/index.svelte -->
<script module lang="ts">
  import type { PageClientProps } from 'void/routes';

  // Client navigations render at once and read the client cache.
  export const clientProps: PageClientProps<'/projects'> = () => ({ projects: undefined });
</script>

<script lang="ts">
  import type { Props } from './index.server';

  let { projects }: Props = $props();
  // Seeds the cache with projects when present, and reads or fetches it otherwise.
</script>
```

```tsx [Solid]
// pages/projects/index.tsx
import type { PageClientProps } from 'void/routes';
import type { Props } from './index.server';

// Client navigations render at once and read the client cache.
export const clientProps: PageClientProps<'/projects'> = () => ({ projects: undefined });

export default function ProjectsPage(props: Props) {
  // Seeds the cache with props.projects when present, and reads or fetches it otherwise.
}
```

:::

When a link, `router.visit()`, or Back and Forward lead to the page, Void renders it with the props `clientProps` returns as soon as the page's code loads. It sends no request to the server. A full page load, `router.refresh()` and form actions still run the loader. Prefetching the page loads its code and calls its [client `prefetch`](#prefetching-client-data). It also calls `clientProps`, and fetches page data only when it returns `undefined`. The navigation calls `clientProps` again, so keep it cheap and free of side effects.

`clientProps` receives the page's `params`, the URL's raw `query` and the `url`, like a client `prefetch`. `PageClientProps<'/projects'>` requires it to return the loader's `Props`, so the page component doesn't change. Return `undefined` to run the loader for that navigation, for example when your cache can't answer. Return a promise for each [deferred prop](#deferred-props), even one you already have the value for, such as `Promise.resolve(cached)`. The page renders at once and receives the value when the promise settles. Take those promises from a client cache that the page's [`prefetch`](#prefetching-client-data) export warms, rather than starting requests in `clientProps`. Void calls `prefetch` first, on prefetches and on visits, so the cache already holds its pending requests. While the prefetch context is still loading for the first time, `clientProps` doesn't wait for it.

`clientProps` ships with the page component, so the server bundle loads its imports too. Keep browser-only code inside the function.

Nothing on the server runs for these navigations, so the page takes over what the server would do:

- **Sign-in and redirects.** Middleware and the loader don't run, so an expired session or a redirect shows up only when the page's own data requests reach the server. When your data client gets a `401`, call `router.refresh()`: it runs middleware and the loader again, so their redirect to sign in applies.
- **Shared data.** Layouts keep the [shared data](./layouts.md#shared-data) of the last page the server rendered. After the Void [auth client](../auth.md#4-sign-out) signs in or out, the next navigation asks the server for the new session's.
- **Head.** `head()` doesn't run. The previous page's head is replaced by your site and middleware defaults, so set the page's title with [`useHead`](./head.md#use-head).
- **Query.** On a page with [`exposeQuery`](../type-safety.md#page-query), `usePageQuery()` can return the loader's validated values or the raw URL values from a client navigation. A raw value is a string, or an array of strings for a repeated key. Narrow the value before using a schema-specific type such as a number.
- **Status.** A client navigation has no HTTP status. Render the page's own not-found or error state from what your data client returns.
- **URLs the server answers differently.** The browser's route match decides: every URL that matches the page, including through [`routing.rewrites`](../edge/rewrites.md#client-navigation), renders from `clientProps`, even if the server would answer it with a [server route](../server-routing.md), a file in `public/`, or a middleware rewrite to another page. Return `undefined` for URLs the page doesn't serve, especially from a catch-all page such as `[...slug]`. A URL that matches no page in the browser requests page data as usual, so a middleware rewrite from such a URL to the page still works.
- **Deployments.** If a new deployment removed the page's code, the navigation asks the server instead and the tab reloads once, as for any other page. Otherwise the tab keeps its build until its next request for page data.

Scroll restoration, `useNavigation()`, view transitions and `useRouter().page` behave as for any navigation that finishes at once.

### Prefetches

`c.isPrefetch()` returns `true` only when the page is prefetched. Use it to keep prefetches cheap, for example to skip slow work that the navigation does anyway:

```ts
// pages/reports.server.ts
import { defineHandler } from 'void';

type Usage = { requests: number };

export const loader = defineHandler(async (c) => {
  if (c.isPrefetch()) {
    return { usage: null };
  }
  const response = await fetch('https://metrics.example.com/usage');
  return { usage: (await response.json()) as Usage };
});
```

Calling `c.isPrefetch()` gives prefetches and navigations different results, so a prefetch is no longer reused: when the visitor follows the link, the navigation runs the loader again. Prefetching still loads the page's code, and repeated prefetches of the URL reuse the first one for [`cacheFor`](../../reference/api/pages.md#prefetching). To keep prefetched data for the navigation, use `c.isClientNavigation()` instead.

### Caching

Call these methods in a page's loader, or in middleware passed to its `defineHandler()`, before the loader returns, not in a deferred prop. In global middleware or a server route they return `false`. Void keeps the results apart in its caches:

- With [ISR](../edge/revalidation.md), full page loads are still served from the cache. Client navigations to a page whose loader called either method run the loader each time.
- A [prerendered](../ssg.md) page's HTML gets the full page load result. Its page data file gets the client navigation result and serves prefetches too, so `c.isPrefetch()` returns `false` while prerendering.
- `c.isPrefetch()` adds `Vary: Purpose` to client navigation responses, so HTTP caches keep prefetches and navigations apart.

## Using the Data in Page Components

The page component receives the loader's result as props. Export the inferred type from the server file so the component stays in sync:

::: code-group

```tsx [React]
// pages/users/index.tsx
import type { Props } from './index.server';

export default function UsersPage({ users }: Props) {
  return (
    <ul>
      {users.map((u) => (
        <li key={u.id}>{u.name}</li>
      ))}
    </ul>
  );
}
```

```vue [Vue]
<!-- pages/users/index.vue -->
<script setup lang="ts">
import type { Props } from './index.server';
const { users } = defineProps<Props>();
</script>

<template>
  <h1>Users</h1>
  <ul>
    <li v-for="u in users" :key="u.id">{{ u.name }}</li>
  </ul>
</template>
```

```svelte [Svelte]
<!-- pages/users/index.svelte -->
<script lang="ts">
  import type { Props } from "./index.server";

  let { users }: Props = $props();
</script>

<h1>Users</h1>
<ul>
  {#each users as u (u.id)}
    <li>{u.name}</li>
  {/each}
</ul>
```

```tsx [Solid]
// pages/users/index.tsx
import { For } from 'solid-js';
import type { Props } from './index.server';

export default function UsersPage(props: Props) {
  return (
    <>
      <h1>Users</h1>
      <ul>
        <For each={props.users}>{(u) => <li>{u.name}</li>}</For>
      </ul>
    </>
  );
}
```

:::

## Deferred Props

Use `defer()` for slow data. The page renders immediately and receives the result when it is ready:

```ts
// pages/dashboard.server.ts
import { projects } from '@schema';
import { defineHandler, defer } from 'void';
import type { InferProps } from 'void';
import { db } from 'void/db';

export type Props = InferProps<typeof loader>;

export const loader = defineHandler(async (c) => {
  const allProjects = await db.select().from(projects); // fast, returns immediately
  return {
    projects: allProjects,
    usage: defer(async () => {
      return await fetchUsageMetrics(); // slow, streams when ready
    }),
  };
});
```

The page can render `projects` while `usage` is still loading. In React, read `usage` with `use()` inside Suspense. Other adapters expose it as `{ loading, value, error }`.

### Handling Deferred State

In React, `Deferred<T>` is consumed as a promise. Put the deferred read under a `<Suspense>` boundary and call `use()` where the value is needed:

::: code-group

```tsx [React]
import { Suspense, use } from 'react';
import type { Props } from './dashboard.server';

function Usage({ usage }: Pick<Props, 'usage'>) {
  const resolved = use(usage);
  return <p>{resolved.requests} requests</p>;
}

export default function Dashboard({ projects, usage }: Props) {
  return (
    <div>
      <h1>Projects ({projects.length})</h1>
      <Suspense fallback={<p>Loading usage...</p>}>
        <Usage usage={usage} />
      </Suspense>
    </div>
  );
}
```

:::

Rejected deferred props throw from `use()`. Put a normal React error boundary
around the Suspense boundary when the page should render a custom failure state.
For explicit React prop annotations, import `Deferred` from `@void/react`; the
adapter export is typed as `Promise<T>`.

In production, an unexpected error in a deferred prop reaches the page as
`Internal Server Error`; throw an
[`HTTPException`](../../integrations/hono.md#utilities) to show your own message.

In Vue, Svelte, and Solid, `Deferred<T>` behaves as a [discriminated union](https://www.typescriptlang.org/docs/handbook/2/narrowing.html#discriminated-unions) with three states:

```ts
type Deferred<T> =
  | { loading: true; value: null; error: null } // pending
  | { loading: false; value: T; error: null } // resolved
  | { loading: false; value: null; error: Error }; // rejected
```

Check `loading` first, then `error`. TypeScript narrows `value` to `T` in the resolved branch:

::: code-group

```vue [Vue]
<script setup lang="ts">
import type { Props } from './dashboard.server';
const { projects, usage } = defineProps<Props>();
</script>

<template>
  <div>
    <h1>Projects ({{ projects.length }})</h1>
    <p v-if="usage.loading">Loading usage...</p>
    <p v-else-if="usage.error">Failed: {{ usage.error.message }}</p>
    <p v-else>{{ usage.value.requests }} requests</p>
  </div>
</template>
```

```svelte [Svelte]
<script lang="ts">
  import type { Props } from "./dashboard.server";
  let { projects, usage }: Props = $props();
</script>

<div>
  <h1>Projects ({projects.length})</h1>
  {#if usage.loading}
    <p>Loading usage...</p>
  {:else if usage.error}
    <p>Failed: {usage.error.message}</p>
  {:else}
    <p>{usage.value.requests} requests</p>
  {/if}
</div>
```

```tsx [Solid]
import type { Props } from './dashboard.server';

export default function Dashboard(props: Props) {
  return (
    <div>
      <h1>Projects ({props.projects.length})</h1>
      {props.usage.loading ? (
        <p>Loading usage...</p>
      ) : props.usage.error ? (
        <p>Failed: {props.usage.error.message}</p>
      ) : (
        <p>{props.usage.value.requests} requests</p>
      )}
    </div>
  );
}
```

:::

### Deferred Props After Mutations

::: info
After an action, deferred props keep their last resolved values until the next page load or client-side navigation. Other loader props refresh immediately.
:::

### Grouped Deferred Props

When multiple props depend on the same slow operation, use a named group to resolve them together with a single function call:

```ts
export const loader = defineHandler<Props>(async (c) => {
  const analyticsResolver = async () => {
    const data = await fetchAnalytics(); // one slow call
    return { metrics: data.metrics, chart: data.chart };
  };

  return {
    projects: await db.select().from(projects),
    metrics: defer('analytics', analyticsResolver),
    chart: defer('analytics', analyticsResolver),
  };
});
```

Both `metrics` and `chart` resolve from a single invocation of the analytics resolver. The component receives them as separate `Deferred<T>` props.

## Prefetching Client Data

Some apps keep page data in a client-side store, such as a query cache. Their loaders often return only what the URL says, and the page fetches the rest after it renders. To start those requests sooner, export a `prefetch` function from the page component:

::: code-group

```tsx [React]
// pages/people/[username].tsx
import type { PagePrefetch } from 'void/routes';
import { queryClient, profileQuery } from '../../src/queries';

export const prefetch: PagePrefetch<'/people/[username]'> = ({ params }) =>
  queryClient.prefetchQuery(profileQuery(params.username));

export default function ProfilePage() {
  // Reads the profile from the query cache.
}
```

```vue [Vue]
<!-- pages/people/[username].vue -->
<script lang="ts">
import type { PagePrefetch } from 'void/routes';
import { queryClient, profileQuery } from '../../src/queries';

export const prefetch: PagePrefetch<'/people/[username]'> = ({ params }) =>
  queryClient.prefetchQuery(profileQuery(params.username));
</script>

<script setup lang="ts">
// Reads the profile from the query cache.
</script>
```

```svelte [Svelte]
<!-- pages/people/[username].svelte -->
<script module lang="ts">
  import type { PagePrefetch } from 'void/routes';
  import { queryClient, profileQuery } from '../../src/queries';

  export const prefetch: PagePrefetch<'/people/[username]'> = ({ params }) =>
    queryClient.prefetchQuery(profileQuery(params.username));
</script>

<script lang="ts">
  // Reads the profile from the query cache.
</script>
```

```tsx [Solid]
// pages/people/[username].tsx
import type { PagePrefetch } from 'void/routes';
import { queryClient, profileQuery } from '../../src/queries';

export const prefetch: PagePrefetch<'/people/[username]'> = ({ params }) =>
  queryClient.prefetchQuery(profileQuery(params.username));

export default function ProfilePage() {
  // Reads the profile from the query cache.
}
```

:::

Void calls `prefetch` in the browser whenever it [prefetches the page](../../reference/api/pages.md#prefetching), alongside its loader. It also calls it when a visit to the page starts, unless the URL was prefetched within `cacheFor`, so the requests run while the page data loads. `router.refresh()` calls it again every time, since it reloads the page data. `params` comes from Void's route match in the browser, including [`routing.rewrites`](../edge/rewrites.md#client-navigation): a link to `/~ada` that rewrites to `/people/[username]` passes `{ username: 'ada' }`.

That match happens before the request reaches the server, so middleware hasn't run yet. If middleware redirects or rewrites the request to another page, `prefetch` has already run for the page the browser matched, and the page that renders fetches for itself.

`prefetch` is part of the page's code, so it runs once that code has downloaded. Void starts the download at the same time as the loader request. A hover usually gives it time to arrive before the click; a press or a visit without an earlier hover waits for it.

`prefetch` also receives the URL's `query`, the `url` itself, and a `context` value you set once for the app. See [Prefetch context](../../reference/api/pages.md#prefetch-context).

Void ignores a rejected promise, and the next hover or press tries again. The page still needs to fetch and show its own errors. To find out whether a destination's `prefetch` already started its requests, call [`router.isPrefetched(href)`](../../reference/api/pages.md#is-prefetched).

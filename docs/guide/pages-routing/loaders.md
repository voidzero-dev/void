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
  import type { Props } from './index.server';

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

Forms on the page still work. A submission fails only when its [action](./actions-and-forms.md) fails, not because the page answers `503`.

You can also set the status in middleware before `await next()`. Set it before deferred streaming starts. To show an error component instead of the requested page, [throw an `HTTPException`](./errors.md#http-exceptions).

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
If the page throws that error, [`_error`](./errors.md#http-exceptions) shows its
status and message.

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
  import type { Props } from './dashboard.server';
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

Suppose you already have the project list in the browser. The loader above skips the database query, but the browser still requests page data on a visit without a reusable prefetch. Export `clientProps` from the page component to render from the cache as soon as its code loads.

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

Links, `router.visit()`, and Back and Forward can all render the props returned by `clientProps` without requesting page data. A full page load, `router.refresh()`, or a form action still runs the loader.

`clientProps` receives the matched `params`, raw `query`, and `url`. Return the loader’s `Props`, or return `undefined` when the cache can’t answer and Void should run the loader. Void can call `clientProps` during both prefetch and navigation. Keep it cheap and free of side effects.

For a [deferred prop](#deferred-props), return a promise even for a cached value, such as `Promise.resolve(cached)`. Start requests in the page’s [client `prefetch`](#prefetching-client-data) and read the pending promises from the cache. Void starts `prefetch` first when its context is ready. On the first visit, `clientProps` can run while that context is still loading.

`clientProps` ships with the page component, so the server bundle loads its imports too. Keep browser-only code inside the function.

When `clientProps` supplies the page data, account for these differences:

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

Call these methods in global middleware, in a page's loader or action, or in middleware passed to its `defineHandler()`, before the loader returns, not in a deferred prop. In a server route, or on any other request that doesn't render a page, they return `false`. Void keeps the results apart in its caches:

- With [ISR](../edge/revalidation.md), full page loads are still served from the cache. Client navigations to a page that called either method while rendering, including from global middleware, run the loader each time.
- A [prerendered](../ssg.md) page's HTML gets the full page load result. Its page data file gets the client navigation result and serves prefetches too, so `c.isPrefetch()` returns `false` while prerendering.
- `c.isPrefetch()` adds `Vary: Purpose` to client navigation responses, so HTTP caches keep prefetches and navigations apart.

`c.isPageRequest()` gives full page loads and client navigations the same answer, so calling it doesn't change how a page is cached.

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

Hover over a link to `/people/ada` and Void can start fetching Ada’s profile alongside the loader. Follow the link within `cacheFor` and the visit reuses that work. A visit without a recent prefetch starts the request as the visit begins. `router.refresh()` runs `prefetch` again with the loader.

The browser matches `params` before the request reaches middleware. A [configured rewrite](../edge/rewrites.md#client-navigation) from `/~ada` to `/people/[username]` passes `{ username: 'ada' }`. If middleware redirects or rewrites to a different page, the page that renders fetches its own data.

Void downloads the page code alongside the loader request and runs `prefetch` once the code arrives. Hovering gives the download a head start over a tap or keyboard visit.

`prefetch` also receives the URL's `query`, the `url` itself, and a [context](../../reference/api/pages.md#prefetch-context) you set once for the app. If your cache needs to hold the result until the visit, use the [prefetch signal](../../reference/api/pages.md#keeping-prefetched-data-alive) to release it.

Void ignores a rejected promise, and the next hover or press tries again. The page still needs to fetch and show its own errors. To find out whether a destination's `prefetch` already started its requests, call [`router.isPrefetched(href)`](../../reference/api/pages.md#is-prefetched).

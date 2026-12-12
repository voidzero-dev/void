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

---
description: 'Share navigation and other UI across pages. Layouts nest with your directories and keep their state during navigation.'
outline: deep
---

<script setup>
function layoutBasicItems(ext) {
  return [
    {
      name: "pages/",
      children: [
        { name: `layout${ext}`, description: "Root layout (nav, footer)" },
        { name: `index${ext}` },
        {
          name: "users/",
          children: [
            { name: `layout${ext}`, description: "Nested layout for /users/*" },
            { name: `index${ext}` },
            { name: `[id]${ext}` },
          ],
        },
      ],
    },
  ]
}

function namedLayoutItems(ext) {
  return [
    {
      name: "pages/",
      children: [
        {
          name: "_layouts/",
          children: [
            { name: `landing${ext}`, description: 'named "landing"' },
            { name: `post${ext}`, description: 'named "post"' },
          ],
        },
        { name: `layout${ext}`, description: "default root layout" },
        { name: `index${ext}` },
        {
          name: "blog/",
          children: [
            { name: "hello.md", description: "layout: post" },
            { name: "archive.md", description: "layout: landing" },
          ],
        },
        { name: `pricing${ext}`, description: "layout: !landing (exclusive)" },
      ],
    },
  ]
}

</script>

# Layouts & Shared Data

Use layouts for navigation, headers, and other UI shared by several pages. Layouts nest with your directories and keep their component state as you navigate.

## Layouts

Place a layout file in a `pages/` directory to wrap its pages:

<FileTree :items="layoutBasicItems" adapter-tabs default-expanded />

::: code-group

```tsx [React]
// pages/layout.tsx
import { useShared, Link } from '@void/react';

export default function Layout({ children }: { children: React.ReactNode }) {
  const { auth } = useShared();
  return (
    <>
      <nav>
        <Link href="/">Home</Link>
        <Link href="/users">Users</Link>
        {auth?.user && <span>{auth.user.name}</span>}
      </nav>
      <main>{children}</main>
    </>
  );
}
```

```vue [Vue]
<!-- pages/layout.vue -->
<script setup lang="ts">
import { useShared, Link } from '@void/vue';
const { auth } = useShared();
</script>

<template>
  <nav>
    <Link href="/">Home</Link>
    <Link href="/users">Users</Link>
    <span v-if="auth?.user">{{ auth.user.name }}</span>
  </nav>
  <main>
    <slot />
  </main>
</template>
```

```svelte [Svelte]
<!-- pages/layout.svelte -->
<script>
  import { useShared, Link } from '@void/svelte';
  let { children } = $props();
  const { auth } = useShared();
</script>

<nav>
  <Link href="/">Home</Link>
  <Link href="/users">Users</Link>
  {#if auth?.user}<span>{auth.user.name}</span>{/if}
</nav>
<main>
  {@render children()}
</main>
```

```tsx [Solid]
// pages/layout.tsx
import { useShared, Link } from '@void/solid';
import type { JSX } from 'solid-js';

export default function Layout(props: { children: JSX.Element }) {
  const shared = useShared();
  return (
    <>
      <nav>
        <Link href="/">Home</Link>
        <Link href="/users">Users</Link>
        {shared.auth?.user && <span>{shared.auth.user.name}</span>}
      </nav>
      <main>{props.children}</main>
    </>
  );
}
```

:::

When a page renders, the layout wraps it. The page component is injected as the layout's children in React, Solid, and Svelte, or as a slot in Vue:

<img src="./layout-nesting.svg" alt="Layout nesting diagram: pages/layout wraps pages/users/layout wraps pages/users/[id] page component" style="max-width: 520px; width: 100%;" />

Stylesheets load in the same order, from the outermost layout to the page. When a layout and its page set the same property with equal specificity, the page's rule wins, both on a full page load and after client navigation. Client navigation keeps stylesheets that are already loaded, so one that an earlier page also imports stays ahead of a layout that loads later.

## Named Layouts

Named layouts let individual pages opt into a different layout without changing the URL structure. Define them in `_layouts/` directories within `pages/`:

<FileTree :items="namedLayoutItems" adapter-tabs default-expanded />

### Selecting a named layout

Export a `layout` constant from any page:

::: code-group

```tsx [React]
export const layout = 'landing';

export default function Page() {
  return <div>This page uses the landing layout</div>;
}
```

```vue [Vue]
<script lang="ts">
export const layout = 'landing';
</script>

<template>
  <div>This page uses the landing layout</div>
</template>
```

```svelte [Svelte]
<script context="module">
  export const layout = 'landing';
</script>

<div>This page uses the landing layout</div>
```

```tsx [Solid]
export const layout = 'landing';

export default function Page() {
  return <div>This page uses the landing layout</div>;
}
```

:::

For markdown pages, use frontmatter:

```md
---
layout: post
---

# My Blog Post
```

### Layout modes

| Value        | Behavior                                                                       |
| ------------ | ------------------------------------------------------------------------------ |
| `"landing"`  | Replace the innermost layout in the chain. Outer ancestor layouts still apply. |
| `"!landing"` | Replace the **entire** chain. Only the named layout wraps the page.            |
| `false`      | No layout wrapping at all. Page renders standalone.                            |

A named layout replaces the deepest default layout: in `[root, docs/layout]`, it replaces `docs/layout`; in `[root]`, it replaces the root.

Void uses the closest matching `_layouts/` file in the page's directory or an ancestor. A missing named layout fails the build.

Export `layout` directly from the page as a string literal or `false`. Computed values and re-exports are ignored with a warning.

### How the root layout loads

The client build adds the root `pages/layout` as an entry of its own. Rolldown then counts what the layout imports as loaded up front rather than splitting it by page, and each page inside the layout preloads the layout's code and styles with its own.

The client still loads the layout like a page, so if the layout or something it imports throws as it loads in the browser, the page shows your [error page](./errors.md) and its recovery links.

A page can leave the root layout out with `layout = false`, a `!name` layout, or a named layout that replaces the root. It doesn't load the layout, and the other pages still get the layout in a few files. When such a page imports a module or stylesheet that the root layout imports too, the build puts what they share in files of its own. See [Pages outside the root layout](./overview.md#pages-outside-the-root-layout).

The build leaves the layout an ordinary lazy import when no page the client router renders uses it, when the client output is one bundle (`codeSplitting: false`), which takes a single entry, or when your config already has a client input named `pages-root-layout`. The error page works the same either way.

## Shared Data

Middleware can inject data available on every page via `c.set("shared", {...})`. Augment `CloudContextVariables` to type the shared data, and `useShared()` will infer the type automatically:

```ts
// middleware/01.auth.ts
import { defineMiddleware } from 'void';
import { getUser, type AuthUser } from 'void/auth';

declare module 'void' {
  interface CloudContextVariables {
    shared: { auth: { user: AuthUser | null } };
  }
}

export default defineMiddleware(async (c, next) => {
  const user = getUser();
  c.set('shared', { auth: { user } });
  await next();
});
```

Call `useShared()` from your framework adapter, as in the layout examples above. Its return type is inferred from `CloudContextVariables`. See [Context variables](../type-safety.md#context-variables).

Middleware sets the starting value. A loader or action can update it before the page is sent:

```ts
// pages/profile.server.ts
import { defineHandler } from 'void';

export const action = defineHandler(async (c) => {
  const user = await updateProfile(c);
  c.set('shared', { ...c.get('shared'), auth: { user } });
});
```

If an action changes the user's profile, update shared data there too, as above. Middleware won't run again until the next page request. You can also redirect with `c.redirect()` to load the page and shared data again.

### Load shared data only for pages

Global middleware applies to every path by default, including server routes and requests for images, files, and API data. To spend a lookup only where a page shows it, check [`c.isPageRequest()`](../../reference/api/types.md#c-ispagerequest) first. It returns `true` when Void answers with a page: a full page load, a client navigation, a prefetch, a page action, or the not-found page.

A layout can read some data once when it mounts, such as a sidebar. Client navigations keep the layout they have, so they can skip it. `c.isClientNavigation()` also works in global middleware. This version of the middleware above adds `banner` and `sidebar` to the shared data and its type:

```ts
// middleware/01.auth.ts
import { defineMiddleware } from 'void';
import { getUser, type AuthUser } from 'void/auth';
import { getBanner, getSidebar, type Banner, type Sidebar } from '../src/server/shell';

declare module 'void' {
  interface CloudContextVariables {
    shared: { auth: { user: AuthUser | null }; banner: Banner | null; sidebar: Sidebar | null };
  }
}

export default defineMiddleware(async (c, next) => {
  const user = getUser();
  const page = c.isPageRequest(); // a page's loader or action, or the not-found page
  const [banner, sidebar] = await Promise.all([
    page ? getBanner() : null,
    // Client navigations keep the layout they have, so they skip it.
    page && user && !c.isClientNavigation() ? getSidebar(user.id) : null,
  ]);
  c.set('shared', { auth: { user }, banner, sidebar });
  await next();
});
```

A client navigation replaces the shared data, so `sidebar` is `null` after one. Read it when the layout mounts and keep it in the layout's state. Asking how a full page load was requested makes its data apply to that page load only. See [Caching](./loaders.md#caching).

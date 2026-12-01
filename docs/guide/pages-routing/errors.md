---
description: 'Show not-found and error states inside your layouts with _not-found and _error components.'
outline: deep
---

# Not Found & Errors

Keep your app's navigation and layout visible when a page is missing or fails. Add `_not-found` and `_error` components to `pages/`; both receive an `error` prop with `status` and `message`:

::: code-group

```tsx [React]
// pages/_error.tsx (or pages/_not-found.tsx)
import type { ErrorPageProps } from '@void/react';

export default function ErrorPage({ error }: ErrorPageProps) {
  return (
    <main>
      <h1>{error.status}</h1>
      <p>{error.message}</p>
      <a href="/">Go home</a>
    </main>
  );
}
```

```vue [Vue]
<!-- pages/_error.vue (or pages/_not-found.vue) -->
<script setup lang="ts">
import type { ErrorPageProps } from '@void/vue';

defineProps<ErrorPageProps>();
</script>

<template>
  <main>
    <h1>{{ error.status }}</h1>
    <p>{{ error.message }}</p>
    <a href="/">Go home</a>
  </main>
</template>
```

```svelte [Svelte]
<!-- pages/_error.svelte (or pages/_not-found.svelte) -->
<script lang="ts">
  import type { ErrorPageProps } from '@void/svelte';

  let { error }: ErrorPageProps = $props();
</script>

<main><h1>{error.status}</h1><p>{error.message}</p><a href="/">Go home</a></main>
```

```tsx [Solid]
// pages/_error.tsx (or pages/_not-found.tsx)
import type { ErrorPageProps } from '@void/solid';

export default function ErrorPage(props: ErrorPageProps) {
  return (
    <main>
      <h1>{props.error.status}</h1>
      <p>{props.error.message}</p>
      <a href="/">Go home</a>
    </main>
  );
}
```

:::

## Missing pages

To show `_not-found` when a product doesn't exist, return a 404 from its loader. This works the same way in all four adapters:

```ts
// pages/products/[id].server.ts
import { defineHandler } from 'void/handler';

export const loader = defineHandler((c) => c.notFound());
```

Throwing `HTTPException(404)` also shows `_not-found`. A root `pages/_not-found` handles URLs that don't match any page or API route.

In middleware, `c.notFound()` shows the root `_not-found` without running a page loader. To send a custom response instead, return `c.text('Not Found', 404)`.

## Failed pages

`_error` handles unexpected loader and rendering failures. In production, visitors see a generic message and error details stay in your server logs. Development shows the error message.

Action errors that reach a client boundary keep their HTTP status and public message. See [Actions & Forms](./actions-and-forms.md) for handling failures inline.

## HTTP exceptions

If a suspended user visits the account page, you can explain why they can’t open it. Throw an `HTTPException` from the loader with the status and message you want them to see.

```ts
// pages/account.server.ts
import { HTTPException } from 'hono/http-exception';
import { defineHandler } from 'void/handler';

export const loader = defineHandler(() => {
  throw new HTTPException(403, { message: 'Your account is suspended' });
});
```

The nearest `_error` receives `{ status: 403, message: 'Your account is suspended' }`, and the response uses HTTP `403`. This works for both document requests and client-side page navigation. Use only messages that are safe to show to visitors.

Use a 4xx or 5xx status; `404` shows `_not-found`. If middleware throws before the loader runs, Void shows the root error component and skips the loader. Without a matching error component, Void returns the exception's response.

Error components handle these exceptions on page GET and HEAD requests. API routes and actions keep their own error handling. Return `c.text()` or `c.json()` to send a custom response, or [throw a redirect](../../integrations/hono.md#redirects) to send the visitor elsewhere. Checks that determine the response status must finish before deferred streaming starts.

Use [`c.status()`](./loaders.md#response-status) instead when you want an error status while rendering the requested page with its normal props.

Void renders the error inside the layouts at or above the `_error` file, including named layouts. With `layout = false`, the error renders on its own. To keep a section’s navigation visible, put an `_error` in that section.

## Nested errors

Put an error component in a subdirectory to customize that section. Void uses the closest one and keeps its surrounding layouts. If a layout fails, an error component outside that layout handles it. If an error component fails, Void tries an outer one, then its built-in error page.

Boundary components don't have loaders, actions, or their own `layout` export. A `.server` companion is allowed only for [`head()`](#page-titles). They aren't routes: `/error` and `/not-found` remain available for ordinary pages. `.dev` and `.prod` variants work like other Pages components.

## Page titles

Error pages use the default titles `Not Found` and `Internal Server Error`, with your [`titleTemplate`](./head.md#page-title-templates) applied. To set your own, add an optional `.server.ts` file next to `_not-found` or `_error` and export a [`head()`](./head.md) from it. It receives the Hono context and the same `error` the component renders:

```ts
// pages/_error.server.ts (or pages/_not-found.server.ts)
import { defineHead } from 'void/handler';
import type { ErrorPageProps } from 'void/pages';

export const head = defineHead<ErrorPageProps>((c, { error }) => ({
  title: error.status === 404 ? 'Page not found' : 'Something went wrong',
}));
```

`head()` can return anything a page's head can, and it merges with your config and middleware the same way, so `titleTemplate` still applies. A boundary whose `head()` sets no `title` keeps the default one. The file can only export `head()`; a loader or action is an error. If `head()` throws, Void logs the error and renders the page with the default title.

## Recovery

Call `useRouter().refresh()` from an interactive error component to retry the page's loader. It fetches fresh data without repeating a form submission. A regular link or document reload also works. Error responses aren't cached by the client router.

Client rendering errors use your framework's error boundaries. Event handlers, detached async tasks, and independent islands keep the framework's usual error handling. For deferred data, React can throw rejected promises during rendering; Vue, Svelte, and Solid expose an error state your component can display.

## Rendering modes

With `ssr = false`, the error component renders in the browser. Island pages render errors on the server without a client router. Error components receive the shared context of the page they replace.

With `output: 'static'`, a root `_not-found` produces `404.html` unless you provide one. It renders at build time with empty shared data and parameters, without request middleware or hydration. Keep it and its layouts usable without a signed-in user. Your static host sets the response status for unknown URLs.

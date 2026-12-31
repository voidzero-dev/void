---
description: 'Show not-found and error states inside your layouts with _not-found and _error components.'
outline: deep
---

# Not Found & Errors

Keep your app's navigation and layout visible when a page is missing or fails. Add `_not-found` and `_error` components to `pages/`; both receive an `error` prop with its `status`, `message` and a reference `id` your visitors can send you:

::: code-group

```tsx [React]
// pages/_error.tsx (or pages/_not-found.tsx)
import type { ErrorPageProps } from '@void/react';

export default function ErrorPage({ error }: ErrorPageProps) {
  return (
    <main>
      <h1>{error.status}</h1>
      <p>{error.message}</p>
      <p>Reference: {error.id}</p>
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
    <p>Reference: {{ error.id }}</p>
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

<main>
  <h1>{error.status}</h1>
  <p>{error.message}</p>
  <p>Reference: {error.id}</p>
  <a href="/">Go home</a>
</main>
```

```tsx [Solid]
// pages/_error.tsx (or pages/_not-found.tsx)
import type { ErrorPageProps } from '@void/solid';

export default function ErrorPage(props: ErrorPageProps) {
  return (
    <main>
      <h1>{props.error.status}</h1>
      <p>{props.error.message}</p>
      <p>Reference: {props.error.id}</p>
      <a href="/">Go home</a>
    </main>
  );
}
```

:::

| Field     | What it holds                                                                                                                                                  |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`  | The HTTP status, such as `404` or `500`.                                                                                                                       |
| `message` | A message that is safe to show. In production, unexpected failures say `Internal Server Error`.                                                                |
| `id`      | The reference for this failure. On Cloudflare a server error uses the request's `cf-ray`; elsewhere, and for browser failures, it is a random 16-digit hex id. |
| `origin`  | `'server'` when the server failed, `'browser'` when rendering or loading code in the browser failed.                                                           |
| `stack`   | The stack trace, in development only.                                                                                                                          |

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

`_error` handles unexpected failures in middleware, loaders and rendering. In production, visitors see `Internal Server Error` and the details stay in your server logs. Development shows the error message and stack.

If middleware throws on a page request, Void renders the root `_error` without running the page's loader, for document loads and client-side navigation alike.

Action errors that reach a client boundary keep their HTTP status and public message, with `origin: 'server'`. See [Actions & Forms](./actions-and-forms.md) for handling failures inline.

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

A page can also throw an `HTTPException` while it renders, for example to name the service that is down. `_error` shows the same status and message whether the page renders on the server or in the browser. In the browser the response has already been sent, so the exception doesn't change the HTTP status, and `origin` is `'browser'`.

A [deferred prop](./loaders.md#deferred-props) that rejects with an `HTTPException` works the same way when the page throws its error. In React, `use()` throws it for you. In Vue, Svelte and Solid, call a function from your markup that throws the prop's `error`; the props are still loading when the component's setup code runs.

Use a 4xx or 5xx status; `404` shows `_not-found`. A `404` that a page throws while rendering in the browser shows the closest `_error` instead, with status `404` and your message, so check for missing data in the loader. If middleware throws before the loader runs, Void shows the root error component and skips the loader. Without a root error component, Void returns the exception's response.

Error components handle these exceptions on page GET and HEAD requests. API routes and actions keep their own error handling. Return `c.text()` or `c.json()` to send a custom response, or [throw a redirect](../../integrations/hono.md#redirects) to send the visitor elsewhere. Checks that determine the response status must finish before deferred streaming starts.

Use [`c.status()`](./loaders.md#response-status) instead when you want an error status while rendering the requested page with its normal props.

Void renders the error inside the layouts at or above the `_error` file, including named layouts. With `layout = false`, the error renders on its own. To keep a section’s navigation visible, put an `_error` in that section.

## Nested errors

Put an error component in a subdirectory to customize that section. Void uses the closest one and keeps its surrounding layouts. If a layout fails, an error component outside that layout handles it. If an error component fails, Void tries an outer one, then its fallback screen.

## Fallback screen

When no error component can render, such as when the root layout or the root `_error` fails, or the app has no `_error`, Void shows its fallback screen. It looks the same whether the server or the browser failed: the status, whether the failure came from the server or the browser, links to try again or go home, and the reference `id` with a button to copy it. In development it also shows where it failed, the message and the stack, and saving a fix reloads the page.

In the browser, a page that fails before it renders shows `_error`, or the fallback screen. An error in an event handler leaves the page in place with your framework's usual handling, so what the user typed isn't lost. With React, Svelte and Solid, other errors, such as in an effect or a component that renders later, still go to the closest `_error`. With Vue, an error after the page mounts leaves the page in place too, such as one in a hook, a directive or a component that appears later. A template that fails to render still shows `_error`, even after the page mounts, since Vue leaves nothing of it on screen. An `app.config.errorHandler` from your Vue [app setup](../../reference/api/pages.md#vue-app-setup) still runs for every error, and a page that fails to render still shows the fallback screen.

To replace the screen on the server with your own page, add `public/500.html`. Void serves it with status `500` for failed page requests. The browser keeps Void's screen, since a static page can't show the reference.

## Failed page loads

A page's code can fail to load on the first page load or during client-side navigation. Void handles this the same way in apps without error components:

- **During a deploy**, the server may not have a file the page needs yet, or not anymore. Void loads the page as a new document, and [reloads it until its scripts load](./overview.md#after-a-deploy).
- **When the browser refuses a file the server has**, such as a script that a content blocker stops, Void loads the page as a new document up to three times.
- **For any other reason**, such as a dropped network or a server error, Void loads the page as a new document once.
- **When the browser blocks session storage**, Void can't count its reloads. If the first page load fails, it shows `_error` or the fallback screen right away, so the page can't reload in a loop.

If the page's code still fails after that, Void shows `_error`, or the fallback screen when there is none. This needs the app's entry script, `pages-client-*.js`. When that script itself fails, the server-rendered page stays on screen, but it isn't interactive.

A lazy component, such as one from React's `lazy()`, doesn't reload the page. If its file is missing, Void shows `_error` or the fallback screen right away.

## Error reports

Every error that reaches an error component or the fallback screen carries the `id` it shows, so you can find the matching report.

On the server, Void writes one JSON line per failure to the console with [`void/log`](../../reference/api/resources.md#logging), which [Cloudflare Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) captures:

```json
{
  "msg": "page request failed",
  "id": "8a1b2c3d4e5f6789-SJC",
  "origin": "server",
  "status": 500,
  "path": "/account",
  "error": { "name": "Error", "message": "D1_ERROR: no such table: users", "stack": "..." }
}
```

In the browser, Void passes each failure an error component catches, or that leaves no error component able to render, to [`reportError()`](https://developer.mozilla.org/docs/Web/API/Window/reportError), with the id on the error as `pageErrorId`. A thrown value that can't take the property, such as a string or a frozen error, is passed as the `cause` of an `Error` that carries the id. The browser logs it to the console and dispatches an `error` event, so error monitoring tools that capture uncaught errors receive it too. To send it yourself, listen for that event in your app's browser code:

```ts
window.addEventListener('error', (event) => {
  const id = (event.error as { pageErrorId?: string } | null)?.pageErrorId;
  if (id) {
    void fetch('/api/client-errors', {
      method: 'POST',
      body: JSON.stringify({ id, message: String(event.error) }),
    });
  }
});
```

With Vue, an `app.config.errorHandler` from your [app setup](../../reference/api/pages.md#vue-app-setup) also receives errors that a page's error component caught.

Boundary components don't define routes, so you can still use `/error` and `/not-found` for ordinary pages. They support `.dev` and `.prod` variants but have no loader, actions, or `layout` export.

## Page titles

Export [`head()`](./head.md) from `_error.server.ts` or `_not-found.server.ts` to give the error page its own title. It receives the same `error` as the component:

```ts
// pages/_error.server.ts (or pages/_not-found.server.ts)
import { defineHead } from 'void/handler';
import type { ErrorPageProps } from 'void/pages';

export const head = defineHead<ErrorPageProps>((c, { error }) => ({
  title: error.status === 404 ? 'Page not found' : 'Something went wrong',
}));
```

The companion file can export only `head()`. If it throws or omits `title`, Void uses `Not Found` or `Internal Server Error`. Your [page title template](./head.md#page-title-templates) applies in either case.

## Recovery

Call `useRouter().refresh()` from an interactive error component to retry the page's loader. It fetches fresh data without repeating a form submission. A regular link or document reload also works. Error responses aren't cached by the client router.

Client rendering errors use your framework's error boundaries. Event handlers, detached async tasks, and independent islands keep the framework's usual error handling. For deferred data, React can throw rejected promises during rendering; Vue, Svelte, and Solid expose an error state your component can display.

## Rendering modes

With `ssr = false`, the error component renders in the browser. Island pages render errors on the server without a client router. Error components receive the shared context of the page they replace.

With `output: 'static'`, a root `_not-found` produces `404.html` unless you provide one. It renders at build time with empty shared data and parameters, without request middleware or hydration. Keep it and its layouts usable without a signed-in user. Your static host sets the response status for unknown URLs.

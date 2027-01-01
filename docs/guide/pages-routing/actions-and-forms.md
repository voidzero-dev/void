---
description: 'Change server data from a form or button with a page action. Actions accept POST, PUT, PATCH, and DELETE.'
outline: deep
---

# Actions & Forms

Use an action to change server data from a form or button. Define it in the page's `.server.ts` file with `defineHandler`, just like a [loader](./loaders) or [server route](../server-routing.md). Actions handle `POST`, `PUT`, `PATCH`, and `DELETE` requests.

## Defining an Action

Export `action` from a `.server.ts` file. Use `withValidator()` with a [schema-derived validator](../database.md#schema-derived-validators) to validate the request body:

```ts
// pages/users/index.server.ts
import { users, insertUserSchema } from '@schema';
import { defineHandler } from 'void';
import { db } from 'void/db';

export const action = defineHandler.withValidator({
  body: insertUserSchema,
})(async (c, { body }) => {
  await db.insert(users).values(body);
  // No return → re-runs loader, page re-renders with fresh data
});
```

| Action returns    | Behavior                                                                                                                                                                                              |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Nothing (void)    | Re-runs the loader, page re-renders with fresh props.                                                                                                                                                 |
| `c.redirect(url)` | Navigates to another page. With [`routing.typedRoutes`](../type-safety.md#checked-url-strings), the location is checked the same way as a link. Cast a string TypeScript cannot check with `as Href`. |

Middleware does not run again after the action. To change [shared data](./layouts.md#shared-data), update it in the action or redirect.

## Form

A `Form` submits the values you manage with `useForm`. For example, the form below sends a name and email address to the `/users` action. If the action rejects the email, the user can correct it and submit again without retyping their name.

Import `Form` from your adapter and pass it the `form` object. The default method is `"post"`. Set `method` to `"put"`, `"patch"`, or `"delete"` for other actions.

## `useForm`

`useForm` handles submissions, loading state, and validation errors. URLs, form values, and error fields are typed from your action.

Submit to the `/users` action defined above:

::: code-group

```tsx [React]
// pages/users/index.tsx
import { Form, useForm } from '@void/react';
import { useFormStatus } from 'react-dom';

function SubmitButton() {
  const { pending } = useFormStatus();
  return <button disabled={pending}>Create</button>;
}

export default function CreateUser() {
  const form = useForm('/users', { name: '', email: '' });

  return (
    <Form form={form}>
      <input
        name="name"
        value={form.data.name}
        onChange={(e) => form.setData('name', e.target.value)}
      />

      <input
        name="email"
        value={form.data.email}
        onChange={(e) => form.setData('email', e.target.value)}
      />

      <SubmitButton />
    </Form>
  );
}
```

```vue [Vue]
<!-- pages/users/index.vue -->
<script setup lang="ts">
import { Form, useForm } from '@void/vue';

const form = useForm('/users', { name: '', email: '' });
</script>

<template>
  <Form :form="form">
    <input v-model="form.data.name" />
    <input v-model="form.data.email" />

    <button :disabled="form.pending">Create</button>
  </Form>
</template>
```

```svelte [Svelte]
<!-- pages/users/index.svelte -->
<script>
  import { Form, useForm } from '@void/svelte';

  const form = useForm('/users', { name: '', email: '' });
</script>

<Form {form}>
  <input bind:value={form.data.name} />
  <input bind:value={form.data.email} />

  <button disabled={form.pending}>Create</button>
</Form>
```

```tsx [Solid]
// pages/users/index.tsx
import { Form, useForm } from '@void/solid';

export default function CreateUser() {
  const form = useForm('/users', { name: '', email: '' });

  return (
    <Form form={form}>
      <input value={form.data.name} onInput={(e) => form.setData('name', e.target.value)} />
      <input value={form.data.email} onInput={(e) => form.setData('email', e.target.value)} />

      <button disabled={form.pending}>Create</button>
    </Form>
  );
}
```

:::

The validator in `index.server.ts` supplies the types for `name` and `email`. Without a validator you still get URL completion, and the body type is `Record<string, unknown>`.

`Form` displays `form.error` in an alert above the inputs. If there’s no action error, it joins the field messages from `form.errors` in the same alert. Use `renderError` to customize the action-error text (a snippet in Svelte). Field messages still appear in the alert.

### `useForm` API

`useForm` returns a reactive object with:

| Property / Method                | Purpose                                                                                                                                                                                                  |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `data` / `setData`               | Current form values, typed to match the action's body schema.                                                                                                                                            |
| `errors`                         | Field-level validation errors, keyed by body field and by nested paths such as `profile.name` or `contacts.0.email`. Includes the page's validation errors after a form posted without JavaScript.       |
| `error`                          | Action error, or `null`.                                                                                                                                                                                 |
| `throwOnError` (option)          | Set to `false` to keep authentication and server failures in `form.error` instead of throwing them.                                                                                                      |
| `post`, `put`, `patch`, `delete` | Submit the form with that method. In React these are native form action callbacks.                                                                                                                       |
| `pending`                        | `true` while the submission is in flight.                                                                                                                                                                |
| `hasChanges`                     | `true` if form data differs from the current defaults. After a successful submit, defaults update to the submitted values, so `hasChanges` becomes `false` unless the form was edited during the submit. |
| `wasSuccessful`                  | `true` after a successful submission. Stays `true` until the next submission.                                                                                                                            |
| `recentlySuccessful`             | `true` for 2 seconds after a successful submission, counted from when the page shows the result. Useful for flash messages.                                                                              |
| `result`                         | The return value of a `reload: false` action, or `undefined` when the action answered with a page: a reload, a redirect, or an older server.                                                             |
| `reset(...fields)`               | Reset form data to the current defaults (last submitted values after success), clearing errors on fields it changes. Pass `{ initial: true }` first to reset to the values passed to `useForm`.          |
| `resetOnSuccess` (option)        | When `true`, a successful submit resets defaults to the mount-time values, and form data too unless it was edited during the submit. Useful for create forms that should clear after save.               |
| `setError(field, message)`       | Set a client-side validation error on a field, including a nested path such as `profile.name`.                                                                                                           |
| `clearErrors(...fields)`         | Clear validation errors. Field names autocomplete. Clearing a parent field also clears the errors of its nested fields.                                                                                  |
| `clearError()`                   | Clear `error`.                                                                                                                                                                                           |

For a nested field, call `form.setError('profile.name', 'Please enter a name')`. Editing that name clears its error and keeps errors on other fields. Call `form.clearErrors('profile')` to clear errors on the whole profile.

Resetting a field clears its validation error only if the value changes. For example, if `form.reset('password')` empties the password field, it also clears the “Incorrect password” message. To keep the message, call `form.setError` after the reset.

A submission clears `errors` when it starts. Its validation errors then replace every error, including one set with `setError` while the request was in flight.

Validation errors stay until you edit their field, a newer response with errors replaces them, or you clear them as described above: with a new submission, `clearErrors`, or a `reset` that changes the field. A response without errors leaves them in place, whether it comes from a refresh, a navigation that keeps the page, or another form's successful submit:

```ts
import { useRouter } from '@void/react'; // or "@void/vue", "@void/svelte", "@void/solid"

const router = useRouter();
// After a failed submit, form.errors is { title: 'Title is required' }.
await router.refresh();
// form.errors still holds the title error until the title is edited.
```

For a native React form, use `form.post`, `form.put`, `form.patch`, or `form.delete` as a native form action. For an awaitable mutation, use `action()`. In Vue, Svelte, and Solid, form submissions return `Promise<void>`; catch thrown errors or use your framework's error handling.

For dynamic routes, pass `params` in the options:

```ts
// pages/users/[id].server.ts has an action
const form = useForm('/users/[id]', { name: '' }, { params: { id: '42' } });
<Form form={form} method="put">{/* submits to /users/42 */}</Form>
```

To clear a create form after saving, pass `resetOnSuccess: true` in the third argument. Use `form.reset({ initial: true })` to restore the original values manually.

### React submission callbacks

In React, pass `onSuccess` and `onError` to `useForm()` to respond to a submission:

```tsx
const form = useForm(
  '/users',
  { name: '', email: '' },
  {
    onSuccess: () => setDialogOpen(false),
    onError: (error) => {
      console.error(error);
    },
  },
);
```

`onError` receives a field-error map or a `VoidActionError`. Callbacks can be async; `form.pending` stays true until they finish, and thrown errors reach the nearest React error boundary. Callbacks run before React commits the updated UI, so use an effect or ref callback to focus an element that appears after submission.

When awaiting `router.visit()` or `router.refresh()` inside a callback, pass `{ resolveOn: 'data' }`. The callback can then finish before React commits the navigation. See [React navigation completion](../../reference/api/pages.md#react-navigation-completion).

Vue, Svelte, and Solid submissions return a promise instead; use `await form.post()` to run work after a submission.

### Query parameters after submission

Actions and forms keep the current page's query parameters when submitting to that page. For example, from `/items?page=2&search=foo`:

```ts
import { action } from '@void/react'; // or "@void/vue", "@void/svelte", "@void/solid"

// The action and loader receive page=2 and search=foo.
await action('/items?vote');

// An explicit parameter overrides the current page's value.
await action('/items?vote&page=1');
```

The page URL, scroll position, and history entry stay unchanged.

A redirect from the action does not receive the page's query parameters. To clear them after an action, return `c.redirect('/items')`.

### Scroll after submission

Actions and forms keep the current scroll position when updating the page in place. Redirects and submissions that open another page scroll to the top, or to the destination's hash target.

Pass `preserveScroll: false` to reset scroll after an in-place update, or `true` to keep it even after a redirect:

```ts
await action('/users/[id]?update', {
  params: { id: '42' },
  data: { name: 'Alice' },
  preserveScroll: false,
});
```

In React, set `preserveScroll` in the third argument to `useForm()`. In Vue, Svelte, and Solid, pass it to the submit method, such as `form.post({ preserveScroll: false })`.

## Ask before leaving {#confirm-leave}

Someone writes a long talk proposal, then presses Back before saving. Call `useConfirmLeave()` with `form.hasChanges`, and show your own question while `asking` is true:

::: code-group

```tsx [React]
// pages/proposals/new.tsx
import { Form, useConfirmLeave, useForm } from '@void/react';

export default function NewProposal() {
  const form = useForm('/proposals/new', { title: '' });
  const leaving = useConfirmLeave(form.hasChanges);

  return (
    <>
      <Form form={form}>
        <input value={form.data.title} onChange={(e) => form.setData('title', e.target.value)} />
        <button disabled={form.pending}>Save</button>
      </Form>

      {leaving.asking && (
        <dialog ref={(dialog) => dialog?.showModal()} onClose={leaving.stay}>
          <form method="dialog">
            <p>Leave without saving?</p>
            <button>Keep editing</button>
            <button type="button" onClick={leaving.leave}>
              Leave
            </button>
          </form>
        </dialog>
      )}
    </>
  );
}
```

```vue [Vue]
<!-- pages/proposals/new.vue -->
<script setup lang="ts">
import { Form, useConfirmLeave, useForm } from '@void/vue';

const form = useForm('/proposals/new', { title: '' });
const leaving = useConfirmLeave(() => form.hasChanges);
</script>

<template>
  <Form :form="form">
    <input v-model="form.data.title" />
    <button :disabled="form.pending">Save</button>
  </Form>

  <dialog
    v-if="leaving.asking"
    :ref="(el) => (el as HTMLDialogElement | null)?.showModal()"
    @close="leaving.stay"
  >
    <form method="dialog">
      <p>Leave without saving?</p>
      <button>Keep editing</button>
      <button type="button" @click="leaving.leave">Leave</button>
    </form>
  </dialog>
</template>
```

```svelte [Svelte]
<!-- pages/proposals/new.svelte -->
<script lang="ts">
  import { Form, useConfirmLeave, useForm } from '@void/svelte';

  const form = useForm('/proposals/new', { title: '' });
  const leaving = useConfirmLeave(() => form.hasChanges);
</script>

<Form {form}>
  <input bind:value={form.data.title} />
  <button disabled={form.pending}>Save</button>
</Form>

{#if leaving.asking}
  <dialog {@attach (dialog) => dialog.showModal()} onclose={leaving.stay}>
    <form method="dialog">
      <p>Leave without saving?</p>
      <button>Keep editing</button>
      <button type="button" onclick={leaving.leave}>Leave</button>
    </form>
  </dialog>
{/if}
```

```tsx [Solid]
// pages/proposals/new.tsx
import { Form, useConfirmLeave, useForm } from '@void/solid';
import { Show } from 'solid-js';

export default function NewProposal() {
  const form = useForm('/proposals/new', { title: '' });
  const leaving = useConfirmLeave(() => form.hasChanges);

  return (
    <>
      <Form form={form}>
        <input value={form.data.title} onInput={(e) => form.setData('title', e.target.value)} />
        <button disabled={form.pending}>Save</button>
      </Form>

      <Show when={leaving.asking}>
        <dialog ref={(dialog) => queueMicrotask(() => dialog.showModal())} onClose={leaving.stay}>
          <form method="dialog">
            <p>Leave without saving?</p>
            <button>Keep editing</button>
            <button type="button" onClick={leaving.leave}>
              Leave
            </button>
          </form>
        </dialog>
      </Show>
    </>
  );
}
```

:::

Open the form from a link in your app, type a title, and press Back. The dialog opens over the form. **Keep editing** leaves the text, scroll position, and address as they were. **Leave** goes to the page you asked for, and Forward still works.

You can pass any condition, such as an upload in progress. React takes the value. Vue, Svelte, and Solid take a function, so they can read the latest one.

### When Void asks

Void asks before anything replaces the page: a `Link`, `router.visit()`, Back, Forward, or a `router.refresh()` that redirects to sign-in. It keeps watching until the next page is on screen, so text typed while that page loads or waits in a Suspense counts too. It doesn't ask when:

- **The page stays.** Hash links, query changes, and refreshes keep the text on screen. A visit with `preserveState: false` starts the page over, so it asks.
- **You submit with `useForm` or `action()`.** That includes the redirect after saving. Void can't tell which form a save covers, so saving one form leaves without asking about another. A `Link` or `router.visit()` that sends another method to a different page, such as a sign-out, asks before it sends the request. One sent to the page's own path goes out without a question. If its answer is another page, Void asks before showing it, and staying doesn't undo the request.

If your app saves another way and then navigates, skip the question for that visit. This also covers every form on the page:

```ts
await saveDraft(form.data);
await router.visit('/proposals', { confirmLeave: false });
```

In React, do the same for a visit inside `onSuccess`, which runs before `form.hasChanges` updates.

If someone tries to leave another way while your question is open, it stays open and **Leave** goes to the latest destination. When two components on the page have changes, each asks in turn. To ask once, pass both conditions to one call.

**Leave** covers the changes the visitor was asked about. They can keep typing in that form without another question. If they edit a different form while the next page loads, or save or clear the first one and edit it again, Void asks about the new changes.

Call `useConfirmLeave()` in the page. A layout stays mounted between pages, but it would still ask on each one.

### What Void can't stop

- **Closing or reloading the tab, or following a plain `<a>`:** the browser asks in its own words, and only if the visitor has clicked or typed on the page.
- **Back past the page your app loaded with:** if someone opens the form's URL directly, Back leaves for another document, so the browser asks instead of your app.
- **Safari on a Mac:** a plain `<a>` to another site can leave without asking. Use `Link`, which shows your question.
- **iPhone and iPad:** the browser never asks in these cases. Void also [reloads other tabs](../auth.md) after someone signs in or out, so a draft there is lost. Your question still appears for links, Back, and Forward inside your app.
- **Phones:** swiping the browser away closes the page without asking.
- **[Island pages](./islands.md):** every navigation loads a new document, so only the browser's prompt appears.
- **Text typed after the browser starts loading another document:** a plain `<a>`, a reload, or a link to another site can take a moment to arrive, and the browser asks only at the start.
- **Text typed while a save redirects:** it isn't protected. Disable the fields while `form.pending` is true.

When someone presses Back, the address bar can briefly show the previous page before your question appears. In Safari before 26.2 and Firefox before 147, Void can't stop Back to a history entry your app wrote with its own `history.pushState()` or `replaceState()`, and a longer jump back over such an entry can stop one entry short. The same goes for entries from before the page was reloaded on one of those, or on an entry an older Void release wrote. In these cases the draft stays, but the address bar can show the other page.

If losing the text would hurt, save drafts as people type.

## Named Actions

When a page needs multiple mutations, such as updating and deleting a user on the same page, export `actions` (plural) instead of `action`:

```ts
// pages/users/[id].server.ts
import { users, updateUserSchema } from '@schema';
import { defineHandler } from 'void';
import { db, eq } from 'void/db';
import type { PageParams } from 'void/routes';

export const actions = {
  update: defineHandler.withValidator({
    body: updateUserSchema,
  })(async (c, { body }) => {
    const { id } = c.req.param() as PageParams<'/users/[id]'>;
    await db
      .update(users)
      .set(body)
      .where(eq(users.id, Number(id)));
  }),

  delete: defineHandler(async (c) => {
    const { id } = c.req.param() as PageParams<'/users/[id]'>;
    await db.delete(users).where(eq(users.id, Number(id)));
  }),
};
```

Named actions use a `?actionName` suffix, such as `/users/42?update`. `useForm` and `action()` handle this automatically. After a POST action renders the page or uses a default `c.redirect()`, the page URL keeps the action URL's ordinary query parameters: `/users/42?update&tab=profile` becomes `/users/42?tab=profile`. See [redirect query parameters](../../reference/api/rewrites.md#c-rewrite-destination) for redirects that preserve the request method.

Use `action` or `actions` in a file, not both.

You can also define an `actions.default` key for the action that runs when no name is specified (i.e. a bare POST to the page URL):

```ts
export const actions = {
  default: defineHandler(async (c) => {
    // runs on POST /users/edit (no ?suffix)
  }),
  delete: defineHandler(async (c) => {
    // runs on POST /users/edit?delete
  }),
};
```

### Named Actions with `useForm`

When a page exports named actions, append `?actionName` to the URL:

```ts
const form = useForm('/users/[id]?update', { name: '' }, { params: { id } });
```

Pass `form` to your adapter's `Form` with `method="put"`. With `id` set to `'42'`, it submits to `/users/42?update`. Each named action has its own validator schema, which supplies types for its URL, body, and error keys. [Type Safety](../type-safety#action-%E2%86%92-useform)

## `action()` Helper

Use `action()` for a button or other mutation that does not need form state. By default, it refreshes the page after a successful request:

```ts
import { action } from '@void/react'; // or "@void/vue", "@void/svelte", "@void/solid"

const result = await action('/users/[id]?delete', {
  params: { id: '42' },
  method: 'DELETE',
});
if (!result.ok) {
  showToast(result.error.message);
}
```

`action()` defaults to `POST`. Pass `data`, `params`, and `method` to set the body, route parameters, or HTTP method.

A successful call returns `{ ok: true, pageData }`. Expected errors, such as validation failures or conflicts, return `{ ok: false, error }`.

For `4xx` errors, `error.message` uses the [`HTTPException`](../../integrations/hono.md#utilities) message or the body of a plain-text response. Other response formats use a status summary, such as `Action failed with 404 Not Found`.

### Returning a result without refreshing

Say your import page lets someone paste a list of names. A **Preview** button can show how many names will be imported while keeping the list on screen. Wrap the preview handler with `definePageAction` and set `reload: false`.

```ts
// pages/imports.server.ts
import * as v from 'valibot';
import { defineHandler, definePageAction } from 'void';

export const actions = {
  preview: definePageAction(
    defineHandler.withValidator({ body: v.object({ names: v.string() }) })((_c, { body }) => {
      const names = body.names.split('\n').filter((name) => name.trim() !== '');
      return { count: names.length };
    }),
    { reload: false },
  ),
};
```

```ts
import { action } from '@void/react'; // or "@void/vue", "@void/svelte", "@void/solid"

const reply = await action('/imports?preview', { data: { names: 'Ada\n\nGrace' } });
if (reply.ok) console.log(reply.result?.count); // 2
```

The full Pages router returns the count in `reply.result` and skips the loader. The URL and history entry stay the same, and `pageData` is undefined. The action can return a serializable value such as a `Date`, or simply acknowledge the request by returning nothing. Check permissions in the action or middleware because the loader won't run.

A form submitting to the same action gets the count in `form.result`:

```ts
import { useForm } from '@void/vue'; // or "@void/svelte", "@void/solid"

const form = useForm('/imports?preview', { names: '' });

async function preview() {
  await form.post();
  console.log(form.result?.count); // 2
}
```

In React, submit methods return nothing, so `onSuccess` receives the result and `form.result` holds it after the submission renders. An action without `reload: false` keeps the zero-argument callback, so a helper such as `onSuccess: form.reset` works. An action with a result can still redirect or be answered by an older server, which calls the callback without one, so guard the value.

```tsx
const form = useForm(
  '/imports?preview',
  { names: '' },
  {
    onSuccess: (result) => {
      if (result) toast.success(`${result.count} names ready`);
    },
  },
);
```

A form that submits to an action without `reload: false`, and an older server, still refresh the page. If you navigate away or refresh while waiting, `action()` rejects with an `AbortError`. The server may still finish the work. In React, showing a navigation fallback while waiting can affect focus or scroll position.

A new `action()` call aborts the one still waiting, the way a new navigation does, so only the last of several concurrent calls resolves. For independent calls such as `reload: false` actions, pass `navigate: false`. It sends each call as a plain request, outside the router: calls run side by side, and the URL, history, scroll position and page on screen stay as they are. Validation errors and failed requests come back as `{ ok: false, error }`, as usual.

```ts
const lists = ['Ada', 'Grace', 'Alan'];
const replies = await Promise.all(
  lists.map((names) => action('/imports?preview', { data: { names }, navigate: false })),
);
```

If the action answers with a page or a redirect instead of a result, a `navigate: false` call drops it and returns `{ ok: true, pageData: undefined }`. It never follows the redirect, so a `307` or `308` doesn't send the request again.

To refresh the page after a mutation, await the action before calling `router.refresh()`. A refresh can still serve a cached page from public ISR.

## Validation Errors

`withValidator()` and `ValidationError` populate `form.errors` automatically.

A form posted before the page hydrates, or with JavaScript turned off, gets the page back with its validation errors. `form.errors` includes them once the page loads, so each message appears where your form renders it. Editing a field clears its error, as it does for errors from a submission.

Expected errors such as `400`, `404`, `409`, `422`, and `429` stay with the form or action call. `useForm` stores them in `form.errors` or `form.error`; `action()` returns `{ ok: false, error }`.

By default, authentication errors (`401`, `403`) and server errors (`500`, `502`) are thrown. Handle them with your framework's error boundary or error handling.

To keep the form visible when a request fails, pass `throwOnError: false`:

```ts
import { useForm } from '@void/react'; // or "@void/vue", "@void/svelte", "@void/solid"

const form = useForm('/users', { name: '', email: '' }, { throwOnError: false });
```

Validation errors appear in `form.errors`. Other HTTP failures appear in `form.error`. In React, `onError` also receives the error.

Network errors and other unexpected failures still throw. Cancelled submissions don't set `form.error`.

When the alert shows field errors, rendering `form.errors.<field>` inside `Form` repeats the message. To show each message beside its input, use a plain `<form>` that submits with `form.post`. A plain form can submit during a retry delay unless you block submission yourself.

In React, pass `form.post` as the form's action.

```tsx
import { useForm } from '@void/react';

export default function CreateUser() {
  const form = useForm('/users', { name: '', email: '' });

  return (
    <form action={form.post}>
      <input
        name="name"
        value={form.data.name}
        onChange={(e) => form.setData('name', e.target.value)}
      />
      {form.errors.name && <span>{form.errors.name}</span>}

      <input
        name="email"
        value={form.data.email}
        onChange={(e) => form.setData('email', e.target.value)}
      />
      {form.errors.email && <span>{form.errors.email}</span>}

      <button disabled={form.pending}>Create</button>
    </form>
  );
}
```

Use `isVoidActionError()` to read an action error's `status` and `message`, including thrown errors:

```ts
import { isVoidActionError } from '@void/react'; // or "@void/vue", "@void/svelte", "@void/solid"

function describeError(error: unknown) {
  if (isVoidActionError(error)) {
    if (error.status === 401) return 'Please sign in again.';
    if (error.status === 403) return error.message;
  }
  return 'Something went wrong.';
}
```

Use `isCallSiteActionError()` to recognize only the expected errors returned by `action()`.

Actions can throw `ValidationError` for custom validation logic:

```ts
import { defineHandler, ValidationError } from 'void/handler';

export const action = defineHandler(async (c) => {
  const body = await c.req.json<{ email: string }>();
  if (await emailExists(body.email)) {
    throw new ValidationError({ email: 'Email already taken' });
  }
  // ...
});
```

### Usage limits

For [AI](../ai.md#usage-limits) and [Sandbox](../sandboxes.md#usage-limits) actions, an uncaught `UsageLimit` automatically produces a structured HTTP 429. To customize the message, catch the error with `instanceof UsageLimit` and return `error.response({ message: 'Try again shortly. Your draft is still editable.' })`. `Form` displays the message and waits until a known retry deadline before allowing resubmission. It keeps the fields editable and never retries automatically.

## Authentication and origin checks

Browser submissions must come from the same origin as the page, including its scheme, hostname, and port. Void rejects cross-origin page actions with `403 Forbidden`. Server clients can call actions without browser origin headers; actions still need authentication and authorization for protected data.

## File Uploads

Set a `File`, `Blob`, or `FileList` in form data and submit. `useForm` sends it as `multipart/form-data`:

::: code-group

```tsx [React]
import { Form, useForm } from '@void/react';

export default function Upload() {
  const form = useForm('/photos', { title: '', photo: null as File | null });

  return (
    <Form form={form}>
      <input value={form.data.title} onChange={(e) => form.setData('title', e.target.value)} />
      <input type="file" onChange={(e) => form.setData('photo', e.target.files?.[0] ?? null)} />
      <button disabled={form.pending}>Upload</button>
    </Form>
  );
}
```

```vue [Vue]
<script setup lang="ts">
import { Form, useForm } from '@void/vue';
import { ref } from 'vue';

const form = useForm('/photos', { title: '', photo: null as File | null });
const fileInput = ref<HTMLInputElement>();

function onFileChange() {
  form.data.photo = fileInput.value?.files?.[0] ?? null;
}
</script>

<template>
  <Form :form="form">
    <input v-model="form.data.title" />
    <input type="file" ref="fileInput" @change="onFileChange" />
    <button :disabled="form.pending">Upload</button>
  </Form>
</template>
```

```svelte [Svelte]
<script>
  import { Form, useForm } from '@void/svelte';

  const form = useForm('/photos', { title: '', photo: null });
</script>

<Form {form}>
  <input bind:value={form.data.title} />
  <input
    type="file"
    onchange={(e) => {
      form.data.photo = e.target.files?.[0] ?? null;
    }}
  />
  <button disabled={form.pending}>Upload</button>
</Form>
```

```tsx [Solid]
import { Form, useForm } from '@void/solid';

export default function Upload() {
  const form = useForm('/photos', { title: '', photo: null as File | null });

  return (
    <Form form={form}>
      <input value={form.data.title} onInput={(e) => form.setData('title', e.target.value)} />
      <input type="file" onChange={(e) => form.setData('photo', e.target.files?.[0] ?? null)} />
      <button disabled={form.pending}>Upload</button>
    </Form>
  );
}
```

:::

On the server, use `c.req.parseBody()` to access the uploaded file:

```ts
// pages/photos.server.ts
import { defineHandler, ValidationError } from 'void/handler';
import { storage } from 'void/storage';

// file.name and file.type come from the browser. Don't use them as the key or trust the type.
const imageTypes = new Map([
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
]);

export const action = defineHandler(async (c) => {
  const body = await c.req.parseBody();
  const file = body['photo'];
  if (!(file instanceof File) || file.size === 0) return;
  const ext = imageTypes.get(file.type);
  if (!ext) {
    throw new ValidationError({ photo: 'Upload a JPEG, PNG, or WebP image.' });
  }
  await storage.put(`uploads/${crypto.randomUUID()}.${ext}`, file.stream(), {
    httpMetadata: { contentType: file.type },
  });
});
```

`withValidator({ body })` also accepts uploads. Nested field names such as `profile[name]`, `tags[0]`, and `tags[]` become objects and arrays. Coerce other values in your schema: booleans arrive as `'1'` or `'0'`, numbers and dates as strings, and `null` as `''`.

Pick the storage key on the server and allow only the file types you expect. See [Serving Files](../storage.md#serving-files) to send them back safely.

## Choosing a Primitive

| Primitive        | Page update | Form state                 | Framework-specific |
| ---------------- | ----------- | -------------------------- | ------------------ |
| `useForm`        | Yes         | Yes (errors, dirty, reset) | Yes                |
| `action()`       | By default  | No                         | Yes                |
| Native `fetch()` | No          | No                         | No                 |

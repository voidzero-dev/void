---
description: 'Turn on the oxlint rules that Void ships, and see what each one reports.'
outline: deep
---

# Lint Rules

Void ships rules for [oxlint](https://oxc.rs/docs/guide/usage/linter.html), the linter that `vp lint` runs. New apps use them by default. In an existing app, add them to `vite.config.ts`:

```ts
import { defineConfig } from 'vite-plus';
import { voidPlugin } from 'void';

export default defineConfig({
  lint: {
    jsPlugins: ['void/oxlint-plugin'],
    rules: {
      'void/import-cloudflare-types': 'error',
      'void/no-shared-request-state': 'warn',
      'void/no-server-import-in-page': 'warn',
      'void/no-internals': 'warn',
    },
  },
  plugins: [voidPlugin()],
});
```

Run `vp lint` to see the problems. `vp lint --fix` fixes the ones that `void/import-cloudflare-types` reports. If your app runs `oxlint` directly, add `jsPlugins` and `rules` to `.oxlintrc.json`.

## `void/import-cloudflare-types` {#import-cloudflare-types}

Reports a Cloudflare type that is used without an import. For most of the types that have methods, `vp lint --fix` adds the import.

```ts
// Wrong: Cannot find name 'KVNamespace'.
export function readTheme(settings: KVNamespace) {}
```

```ts
// Right
import type { KVNamespace } from 'void/cloudflare';

export function readTheme(settings: KVNamespace) {}
```

`vp lint --fix` only adds a type that has methods or can be called, and whose name has more than one word. Examples are `KVNamespace`, `R2Bucket`, and `ExecutionContext`.

Apps often have their own types with the other names, such as `Message` or `UserMessage`. The rule reports those too, and you choose. It's the same if a TypeScript file of your app declares its own type with one of the longer names, such as `RateLimit`:

- If you mean your app's type, import it from your own code.
- If you mean Cloudflare's type, run `vp lint --fix-suggestions` to add the import. This accepts the suggestions of all rules, so check the result. If the file needs both kinds of imports, run the command twice. The first run adds only one of them.

The import is also only a suggestion where it could break the file:

- In a Vue or Svelte component with two script blocks.
- In a file with a comment such as `@ts-expect-error` or `@ts-ignore`. The import could fix the error that the comment expects.
- In a `.cts` file. With `"module": "Node16"`, TypeScript doesn't accept the import there without a `resolution-mode` attribute.
- If the last import has other code on the same line.

The rule checks one script block of a component at a time. If the rest of the component also mentions the type, for example in the `generic` attribute, the rule doesn't report it. Your type check still reports a missing import.

A file without imports and exports is a script, and its types are global. An import would make them local, so the rule doesn't fix these files. Write the import inside the type instead:

```ts
interface AppBindings {
  settings: import('void/cloudflare').KVNamespace;
}
```

The rule ignores a type if your app declares it in the same file, or as a global in the same package. The package is the folder with the nearest `package.json`. Globals can come from `declare global` or from a file without imports and exports, such as the output of `wrangler types`. The rule treats every `.ts` file without imports and exports as global, also if your `tsconfig.json` makes it a module. If it can't read a file that mentions the type, it doesn't report the type.

The rule also reports nothing where TypeScript reports nothing: in a file with `@ts-nocheck`, and on a line below `@ts-ignore` or `@ts-expect-error`. It skips types inside a `namespace` or `declare module` block, because these can come from another file.

### Projects that the rule checks {#import-cloudflare-types-projects}

A global type can come from any file or package that your `tsconfig.json` includes. The rule only checks a file if it can read all of them. Otherwise it reports nothing, and your type check still reports a missing import. The rule needs all of these:

- The package has a `tsconfig.json`, for example the one that `void init` creates.
- `extends`, `files`, `include` and `references` only name files inside the package. A shared config from `node_modules` or from the root of a monorepo turns the rule off.
- `compilerOptions.types` is set, and only has names from this list: `void/env`, `node`, `react`, `react-dom`, `vite/client`, `vite-plus/client`, `vite-plus/test/globals` and `vitest/globals`. The rule doesn't know the types of other packages, such as `@cloudflare/workers-types`.
- `compilerOptions.typeRoots` isn't set.
- No file of the package imports a file outside it by a relative path, or names one in a `/// <reference>` comment.

In Nuxt, SvelteKit and Astro apps, the `tsconfig.json` extends a config from the framework, so the rule reports nothing.

A dependency that you import can also declare global types, for example with a reference to `@cloudflare/workers-types`. The rule doesn't see these, and it doesn't read a folder that is a symbolic link. It can then report a type that your type check accepts. If the type is Cloudflare's, the import from `void/cloudflare` works there too.

The rule doesn't report a class that you use as a value, such as `new HTMLRewriter()`. To use it, [make all of Cloudflare's types global](../guide/type-safety.md#global-cloudflare-types).

## `void/no-shared-request-state` {#no-shared-request-state}

Reports a module variable that keeps the signed-in user or session. One Worker instance handles requests from many users, so the next request can read it.

```ts
// Wrong: the next request can read this user.
import { defineHandler } from 'void';
import { getUser, type AuthUser } from 'void/auth';

let user: AuthUser | null;

export const loader = defineHandler(() => {
  user = getUser();
  return { name: user?.name };
});
```

```ts
// Right
import { defineHandler, requestLocal } from 'void';
import { getUser } from 'void/auth';

const user = requestLocal(() => getUser());

export const loader = defineHandler(() => {
  return { name: user.get()?.name };
});
```

The rule reports these, for the user, the session, and a field of them such as `user.id`:

- An assignment to a module variable, such as `user = getUser()`.
- An assignment to a field with a fixed name, such as `state.user = getUser()`.
- A `Map` entry with a fixed key, such as `cache.set('current', getUser())`. It doesn't report `cache.set(user.id, user)`, because each user has their own entry.

It knows the user and session from `getUser()`, `requireAuth()`, and `getSession()` in `void/auth`, and from `c.var` and `c.get()` in a Void handler.

It also reports a user ID that you only keep to compare or count. If you do this on purpose, write `// oxlint-disable-next-line void/no-shared-request-state` above the line.

::: warning
Code that the rule doesn't report can still share a user's data.
:::

The rule doesn't follow other data of the request, such as headers, cookies, the body, or validated input. It can't tell whether that data is for one user or for everyone. For example, an admin can send the text of a banner that all users see.

It also doesn't report data that you load for one user:

```ts
// Also wrong, but not reported.
let orders: Order[];

export const loader = defineHandler(async () => {
  orders = await listOrders(getUser()!.id);
  return { orders };
});
```

Here, the next request can read this user's orders. The rule can't tell this from data that you cache for all users on purpose.

The rule also doesn't report:

- A user inside a new object, array, or string, such as `last = { user }` or `users.push(user)`.
- A value that you first store in a `let` variable, put on `globalThis`, or assign to a variable from another file.
- Vue, Svelte, and Astro components. Each one has its own variables.
- Files that end in `.test.*`, `.spec.*`, or `.stories.*`, and files in folders such as `tests`, `fixtures`, or `mocks`. A test often keeps what a handler received.

See [Request State](../guide/request-state.md).

## `void/no-server-import-in-page` {#no-server-import-in-page}

Reports a page that imports a server-only module. A page also runs in the browser, where Void replaces the module with a placeholder that doesn't work.

```tsx
// Wrong: pages/index.tsx
import { posts } from '@schema';
import { db } from 'void/db';

export default function Page() {
  const rows = db.select().from(posts).all();
}
```

```ts
// Right: pages/index.server.ts
import { posts } from '@schema';
import { defineHandler, type InferProps } from 'void';
import { db } from 'void/db';

export type Props = InferProps<typeof loader>;

export const loader = defineHandler(async () => ({ posts: await db.select().from(posts) }));
```

The rule reports `void/ai`, `void/db`, `void/email`, `void/email/testing`, `void/isr`, `void/kv`, `void/queues`, `void/sandbox`, and `void/storage`. For `void/apps`, `void/durable`, `void/flags`, `void/live`, and `void/workflows`, the build fails, so the rule doesn't report them.

The rule looks for pages in the folder that [`sourceDir`](./config.md#sourcedir) sets. It reads the config file without running it. If `sourceDir` isn't a plain string there, or the config spreads another object, the rule reports nothing.

The rule doesn't report:

- An import that the page only uses as a type, because the build removes it.
- An `import()`, because code usually checks where it runs before it loads a module.
- A page that mentions `import.meta.env.SSR`, `isServer`, `BROWSER`, `window`, `document`, `navigator`, `process`, or `onServerPrefetch`. It can use the import only on the server.
- `SandboxLimitError` and `SandboxUnavailableError` from `void/sandbox`. You can use them in the browser to check an error.
- Layouts and error pages. If all of your pages are [island pages](../guide/pages-routing/islands.md), these run only on the server. If not, they also run in the browser, and need their data from [middleware](../guide/pages-routing/layouts.md#shared-data).
- A component outside `pages/`, or a `_Component` file next to a page. An island page can use them only on the server.
- Files that end in `.test.*`, `.spec.*`, or `.stories.*`.
- Pages of other frameworks, such as Nuxt or Astro.

## `void/no-internals` {#no-internals}

Reports an import that Void exports only for its own packages, such as `void/_db` or `void/pages-client`. A Void upgrade can change it without notice.

```ts
// Wrong
import { db } from 'void/_db';
```

```ts
// Right
import { db } from 'void/db';
```

You can use every [documented import](./api.md#user-facing-imports). The rule doesn't report an import path that your code builds at runtime.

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

Run `vp lint` to see the problems. `vp lint --fix` fixes most of the ones that `void/import-cloudflare-types` reports. If your app runs `oxlint` directly, add `jsPlugins` and `rules` to `.oxlintrc.json`.

## `void/import-cloudflare-types` {#import-cloudflare-types}

Reports a Cloudflare type that is used without an import. `vp lint --fix` adds the import, except in scripts and CommonJS packages.

```ts
// Wrong: Cannot find name 'KVNamespace'.
export function readTheme(settings: KVNamespace) {}
```

```ts
// Right
import type { KVNamespace } from 'void/cloudflare';

export function readTheme(settings: KVNamespace) {}
```

The rule only knows types whose name clearly belongs to Cloudflare:

- Names that start with `AnalyticsEngine`, `D1`, `DurableObject`, `Hyperdrive`, `IncomingRequestCf`, `KVNamespace`, `R2`, `Vectorize` or `WorkerLoader`
- `CfProperties` and `ForwardableEmailMessage`

It doesn't report `D1Database`, `D1PreparedStatement`, `D1Response` and `D1Result`. Void keeps these four types global, so they work without an import.

It also doesn't report other names, such as `ExecutionContext`, `HTMLRewriter` or `Queue`, because your app or a library could have its own type with that name. Your type check reports those if the import is missing.

The types of a file without imports and exports can be global. An import would make them local, so the rule doesn't fix these files. Write the import inside the type instead:

```ts
interface AppBindings {
  settings: import('void/cloudflare').KVNamespace;
}
```

The rule also reports the type without fixing it if the file uses the same name as a value, such as `instanceof R2Bucket`. The import would hide the value.

It doesn't fix CommonJS either: a `.cts` file, or a `.ts` or `.tsx` file if `package.json` doesn't have `"type": "module"`. Add the import yourself. With `"moduleResolution": "Bundler"`, write the same import as above. With `"module": "Node16"`, TypeScript only accepts it there with an attribute:

```ts
import type { KVNamespace } from 'void/cloudflare' with { 'resolution-mode': 'import' };
```

The rule reports nothing in these cases:

- A TypeScript, Vue, Svelte or Astro file of your repository declares a type with that name. The output of `wrangler types` does.
- A `package.json`, `tsconfig.json` or TypeScript file of your repository mentions `@cloudflare/workers-types` or `worker-configuration`, the file that `wrangler types` writes. Cloudflare's types can then be global. In a monorepo, one package that mentions it turns the rule off in all packages.
- The file has a comment such as `@ts-expect-error`, `@ts-ignore` or `@ts-nocheck`. An import could fix the error that the comment expects.
- Another part of a Vue or Svelte component mentions the type. The rule checks one script block at a time.

The rule reads your repository from the highest folder with a `package.json`. Without a Git repository, it starts at the folder of your workspace, which has a `pnpm-workspace.yaml` or a `package.json` with `workspaces`. Without a workspace, it only reads the package of the file. It doesn't look in `node_modules`, Git submodules or JavaScript files. If an installed package makes Cloudflare's types global, the rule reports a type that your type check accepts. The import from `void/cloudflare` gives you the same type. If one of these places declares a different global type with one of the names above, turn the rule off or rename the type. The import would replace it.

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

The rule reports these for the whole user or session, and for the fields `id`, `email`, `name`, and `image`:

- An assignment to a module variable, such as `user = getUser()`.
- An assignment to a field with a fixed name, such as `state.user = getUser()`.
- A `Map` entry with a fixed key, such as `cache.set('current', getUser())`. It doesn't report `cache.set(user.id, user)`, because each user has their own entry.

It knows the user and session from `getUser()`, `requireAuth()`, and `getSession()` in `void/auth`, and from `c.var` and `c.get()` in a Void handler.

It also reports a user that you set and clear without an `await` in between, which no other request can read. If you do this on purpose, write `// oxlint-disable-next-line void/no-shared-request-state` above the line.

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

- A variable that no code reads, or only compares with `===` or `!==`, such as the ID of the last user. A field of an object, such as `last.id`, is still reported.
- A user inside a new object, array, or string, such as `last = { user }` or `users.push(user)`.
- A value that you first store in a `let` variable, put on `globalThis`, or assign to a variable from another file.
- Vue, Svelte, and Astro components. Each one has its own variables.
- Files that end in `.test.*`, `.spec.*`, or `.stories.*`, and files in folders such as `tests`, `e2e`, `testing`, `fixtures`, or `mocks`. A test often keeps what a handler received.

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
- A page that can check where it runs, because it can use the import only on the server. The rule looks for `typeof name === 'undefined'`, for `window`, `document`, `navigator`, `localStorage`, `globalThis`, and `process`, and for any name that contains `server`, `browser`, `client`, or `ssr`. Such a name can also have another meaning, such as `queryClient`, and the rule then misses the page.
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

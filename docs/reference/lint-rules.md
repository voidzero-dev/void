---
description: 'Turn on the oxlint rules that Void ships, and see what each one reports.'
outline: deep
---

# Lint Rules

Void ships rules for [oxlint](https://oxc.rs/docs/guide/usage/linter.html), the linter that `vp lint` runs. New apps use them by default. If your project already asks for another version of Void, `void init` checks the installed version first. If it can't, or the version is too old, it prints what to add. In an existing app, extend `voidLint` in `vite.config.ts`:

```ts
import { defineConfig } from 'vite-plus';
import { voidPlugin } from 'void';
import { voidLint } from 'void/oxlint-plugin';

export default defineConfig({
  lint: { extends: [voidLint] },
  plugins: [voidPlugin()],
});
```

If your config already extends another one, add `voidLint` to the list. `voidLint` turns on the rules of the Void version that your app has installed, so an upgrade can add a rule.

Run `vp lint` to see the problems. `vp lint --fix` fixes most of the ones that `void/import-cloudflare-types` reports.

To give a rule another level, or to turn it off, add it to `rules`:

```ts
export default defineConfig({
  lint: {
    extends: [voidLint],
    rules: { 'void/import-cloudflare-types': 'off' },
  },
});
```

In a monorepo, run `vp lint` in the folder of each app. At the root, it doesn't read the `vite.config.ts` of an app.

If your app runs `oxlint` directly, use the same `extends` in `oxlint.config.ts`. A `.oxlintrc.json` file can't import `voidLint`. If the apps of a monorepo use different copies of Void, run `oxlint` in each app. At the root, it stops with `Plugin name 'void' is already registered`.

## `void/import-cloudflare-types` {#import-cloudflare-types}

Reports a Cloudflare type that is used without an import. `vp lint --fix` adds the import in most files.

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

The rule also reports the type without fixing it if the file uses the same name as a value, such as `instanceof R2Bucket` or `export default R2Bucket`. The import would hide the value.

It doesn't fix CommonJS either: a `.cts` file, or a `.ts` or `.tsx` file if `package.json` doesn't have `"type": "module"`. Add the import yourself. With `"moduleResolution": "Bundler"`, write the same import as above. With `"module": "Node16"`, TypeScript only accepts it there with an attribute:

```ts
import type { KVNamespace } from 'void/cloudflare' with { 'resolution-mode': 'import' };
```

The rule reports nothing in these cases:

- A TypeScript, Vue, Svelte or Astro file of your repository declares a type with that name. The output of `wrangler types` does. If the file has a syntax error, the rule can't read it, and every name in it counts as declared.
- A `package.json`, `tsconfig.json` or TypeScript file of your repository mentions `@cloudflare/workers-types` or `worker-configuration`, the file that `wrangler types` writes. Cloudflare's types can then be global. In a monorepo, one package that mentions it turns the rule off in all packages. The rule doesn't read `.void/`, because Void 1.21 mentions these types there.
- A `tsconfig.json` names a path outside the folder that the rule reads, such as `"include": ["src", "../shared"]`, or a source file imports a file from there. That file could declare the type.
- The type is inside `declare module 'package'`. The package can have its own type with that name.
- The file has a comment such as `@ts-expect-error`, `@ts-ignore` or `@ts-nocheck`. An import could fix the error that the comment expects.
- Another part of a Vue or Svelte component mentions the type. The rule checks one script block at a time.

To find these files, the rule reads your repository from the highest folder with a `package.json` or a `pnpm-workspace.yaml`. Without a Git repository, it reads your workspace, which has a `pnpm-workspace.yaml` or a `package.json` with `workspaces`. Without a workspace, it reads only the package of the file.

The rule doesn't read JavaScript files, `.void/`, `node_modules`, Git submodules and linked folders. A global type from one of these is unknown to the rule:

- If it's Cloudflare's type, the rule reports a type that your type check accepts. The import from `void/cloudflare` gives you the same type.
- If it's a different type with one of the names above, `vp lint --fix` replaces it with Cloudflare's. Turn the rule off, or rename the type.

An open editor notices a new global type after about a second. In a large repository, it can take a minute or longer.

## `void/no-shared-request-state` {#no-shared-request-state}

Reports a module variable that holds the signed-in user or session, if one request can read the user of another from it. One Worker instance handles many requests at the same time. All of them share its module variables, and another request can run during each `await`.

```ts
// Wrong: another request can replace the user during the await.
import { defineHandler } from 'void';
import { getUser, type AuthUser } from 'void/auth';
import { kv } from 'void/kv';

let user: AuthUser | null;

export const loader = defineHandler(async () => {
  user = getUser();
  const theme = await kv.get('theme');
  return { theme, name: user?.name };
});
```

```ts
// Right
import { defineHandler, requestLocal } from 'void';
import { getUser } from 'void/auth';
import { kv } from 'void/kv';

const user = requestLocal(() => getUser());

export const loader = defineHandler(async () => {
  const theme = await kv.get('theme');
  return { theme, name: user.get()?.name };
});
```

The rule looks at functions that set a module-level `let` or `var` to the result of `getUser()`, `requireAuth()`, or `getSession()` from `void/auth`. The result can be the whole user or session, or its `id`, `email`, `name`, or `image`, such as `name = getUser()?.name ?? 'Guest'`. The rule reports the assignment in these cases:

- The function sets the variable with `??=` or `||=`. The first user then stays there for all requests.
- The function reads the variable before it sets it, as in `if (!user) user = getUser()`.
- The function has an `await` after the assignment, and reads the variable after that `await`.

If you use the user of an earlier request on purpose, for example to log it, write `// oxlint-disable-next-line void/no-shared-request-state` above the assignment.

::: warning
The rule misses all other ways to share a user's data, so a clean result doesn't show that your app is safe.
:::

For example, it doesn't report any of these:

- A variable that one function sets and another one reads, such as middleware that sets the user for later handlers.
- A user that you first store in another variable, or read from the handler's context, such as `c.get('user')`.
- A user that you put in an object, an array, or a `Map`, such as `state.user = getUser()`.
- An `await` in a branch, such as `if (isNew) await sendWelcome()`.
- Data that you load for one user, such as `orders = await listOrders(getUser()!.id)`. The rule can't tell this from data that you cache for all users on purpose.

The rule skips code that can be correct:

- A variable that you only test or compare, such as `if (last && last !== getUser()?.id)` or `const first = !seen`. A test counts only if it decides whether the function sets the variable, as in `if (!user) user = getUser()`.
- A variable that the file also sets to another value, such as `user = null` at the end of the handler. This is only safe if no `await` runs in between.
- Files and folders with `test`, `spec`, `mock`, `fixture`, `stories`, or `e2e` as a word in their name, such as `test-utils/` or `createTestApp.ts`. A test often keeps what a handler received.

It also skips Vue, Svelte, and Astro components. Each instance of a component has its own variables. The variables in Vue's plain `<script>` and Svelte's `<script module>` are different: all requests share them, so don't keep a user there.

See [Request State](../guide/request-state.md).

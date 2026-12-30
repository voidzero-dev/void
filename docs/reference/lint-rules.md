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

Run `vp lint` to see the problems, and `vp lint --fix` to fix them.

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

It doesn't fix CommonJS either: a `.cts` file, or a `.ts` or `.tsx` file if `package.json` doesn't have `"type": "module"`. Add the import yourself. With `"moduleResolution": "Bundler"`, write the same import as above. With `"module": "Node16"`, TypeScript only accepts it there with an attribute:

```ts
import type { KVNamespace } from 'void/cloudflare' with { 'resolution-mode': 'import' };
```

The rule only reports a type if it's sure that the name is Cloudflare's. Otherwise, it says nothing, and your type check reports a missing import. In a `.d.ts` file, the type check only does that [without `skipLibCheck`](../guide/type-safety.md#upgrade-to-imported-cloudflare-types).

The rule says nothing in these cases:

- The file is a Vue or Svelte component. Its scripts share their imports, and oxlint only shows one script at a time to a rule.
- A TypeScript, Vue, Svelte or Astro file of your repository seems to declare a type with that name, such as the output of `wrangler types`. The rule searches the text, so `interface R2Bucket` in a comment and `export type { R2Bucket }` count too.
- The file also uses the name as a value, such as `instanceof R2Bucket`.
- The type is inside `declare module 'package'`. The package can have its own type with that name.
- The file has a comment such as `@ts-expect-error`, `@ts-ignore` or `@ts-nocheck`. An import could fix the error that the comment expects.
- Your repository can have global types from somewhere else. One of these is enough to turn the rule off in all packages of a monorepo:
  - A `package.json`, `tsconfig.json` or source file mentions `@cloudflare/workers-types` or `worker-configuration`, the file that `wrangler types` writes.
  - One of these files has a relative path that leaves your repository or goes into `node_modules`, such as `"include": ["src", "../shared"]`. The files that `nuxt prepare` writes have such paths, so the rule is off in Nuxt apps.
  - A source file has a `/// <reference types="package" />` or an import without names, such as `import 'package'`. Stylesheets don't count.
  - A `tsconfig.json` has a package in `types` or `extends`, or extends a file whose name doesn't start with `tsconfig`.
  - A linked file or folder leads out of your repository, or the rule can't read a file.

References to Void, Vite, Node.js, Astro, `@astrojs/cloudflare`, Angular, React Router and SvelteKit's `$app` don't turn the rule off. They have no global type with one of the names above.

To find these files, the rule reads your repository from the highest folder with a `package.json` or a `pnpm-workspace.yaml`. Without a Git repository, it reads your workspace, which has a `pnpm-workspace.yaml` or a `package.json` with `workspaces`. Without a workspace, it reads only the package of the file.

The rule doesn't read `node_modules`, `.void/`, other Git worktrees and JavaScript files. It can't see a global type that comes with a normal import, such as `import { db } from 'package'`:

- If it's Cloudflare's type, the rule reports a type that your type check accepts. The import from `void/cloudflare` gives you the same type.
- If it's a different type with one of the names above, `vp lint --fix` replaces it with Cloudflare's. Turn the rule off, or rename the type.

An open editor notices a new global type about a second after you save it. In a large repository, it can take a minute or longer.

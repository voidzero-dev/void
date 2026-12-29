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

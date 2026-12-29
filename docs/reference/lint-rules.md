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
    },
  },
  plugins: [voidPlugin()],
});
```

Run `vp lint` to see the problems, and `vp lint --fix` to fix them. If your app runs `oxlint` directly, add `jsPlugins` and `rules` to `.oxlintrc.json`.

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

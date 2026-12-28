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

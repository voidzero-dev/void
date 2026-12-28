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

`vp lint --fix` only adds a type that has methods or can be called, and whose name has more than one word. Examples are `KVNamespace`, `R2Bucket`, and `ExecutionContext`. Check the added imports. If your app has its own type with one of these names, such as `RateLimit`, import that one instead.

Apps often have their own types with the other names, such as `Message` or `UserMessage`. The rule reports those too, and you choose:

- If you mean your app's type, import it from your own code.
- If you mean Cloudflare's type, run `vp lint --fix-suggestions` to add the import. This accepts the suggestions of all rules, so check the result. If the file needs both kinds of imports, run the command twice. The first run adds only one of them.

The import is also only a suggestion where it could break the file:

- In a Vue or Svelte component with two script blocks.
- Next to a comment such as `@ts-expect-error`, which has to stay above its line.
- If the last import has other code on the same line.

The two script blocks of a component share their imports. If both mention the type, the rule doesn't report it. Your type check still reports a missing import.

A file without imports and exports is a script, and its types are global. An import would make them local, so the rule doesn't fix these files. Write the import inside the type instead:

```ts
interface AppBindings {
  settings: import('void/cloudflare').KVNamespace;
}
```

The rule ignores a type if your app declares it in the same file, or as a global in the same package. The package is the folder with the nearest `package.json`. Globals can come from `declare global` or from a file without imports and exports, such as the output of `wrangler types`.

The rule doesn't report a class that you use as a value, such as `new HTMLRewriter()`. To use it, [make all of Cloudflare's types global](../guide/type-safety.md#global-cloudflare-types).

Turn the rule off if `types` in your `tsconfig.json` includes `@cloudflare/workers-types`, because its types are global.

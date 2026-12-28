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

Reports a Cloudflare type that is used without an import. `vp lint --fix` adds the import.

```ts
// Wrong: Cannot find name 'KVNamespace'.
export function readTheme(settings: KVNamespace) {}
```

```ts
// Right
import type { KVNamespace } from 'void/cloudflare';

export function readTheme(settings: KVNamespace) {}
```

The rule ignores a type if your app declares it in the same file, or as a global in a `.d.ts` file such as the output of `wrangler types`.

Limitations:

- The rule doesn't see a type that you declare with `declare global` in a `.ts` file, and reports it. Add the name to `globals` in the lint config.
- The rule doesn't report a class that you use as a value, such as `new HTMLRewriter()`. To use it, [make all of Cloudflare's types global](../guide/type-safety.md#global-cloudflare-types).

Turn the rule off if `types` in your `tsconfig.json` includes `@cloudflare/workers-types`, because its types are global.

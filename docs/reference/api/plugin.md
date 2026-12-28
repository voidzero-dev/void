---
description: 'Add Void to Vite. The plugin sets up routing, migrations, and the Cloudflare Workers runtime.'
outline: deep
---

# Plugin and Configuration {#plugin}

## `voidPlugin(options?)` {#voidplugin-options}

Named export from `"void"`. Returns an array of Vite plugins that set up file-based routing, migration support, and the Cloudflare Workers runtime. Application-level configuration is read from [`void.config.ts`](../config.md); the optional `options` object controls Vite/Cloudflare plugin behavior.

```ts
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [voidPlugin()],
});
```

| Option             | Type                      | Description                                                                                                                                                                                                                                 |
| ------------------ | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `root`             | `string`                  | The app's folder, such as `import.meta.dirname`. Defaults to the current folder. Set it to [run Vite from another folder](#root).                                                                                                           |
| `persistTo`        | `string`                  | Directory path for persisting local dev state (D1, KV, R2). Defaults to `.void/` in the project root. Writing to it doesn't reload the page in dev.                                                                                         |
| `auxiliaryWorkers` | `AuxiliaryWorkerConfig[]` | Additional Workers to run alongside your app, such as a separate API Worker and dashboard that share bindings. Each entry accepts `configPath` (JSON, JSONC, or TOML), `config` (settings or a callback), `viteEnvironment`, and `devOnly`. |
| `remoteBindings`   | `boolean`                 | Connect to deployed bindings. Builds and in-process prerender previews default to `false` and use local bindings. A binding's `remote: true` applies to `vp dev` and a standalone `vp preview`.                                             |

If your build script starts a separate `vite preview` process for prerendering, set `remoteBindings: false` in that process to use local data.

Frameworks that run their own Cloudflare adapter configure remote bindings through that adapter.

### Run from another folder {#root}

`voidPlugin()` looks for `void.config.ts`, `routes/`, `pages/` and `.env` in the current folder, and creates `.void/` there. In a workspace with several apps, set `root` to also run an app from the workspace's folder:

```ts
// apps/storefront/vite.config.ts
import { voidReact } from '@void/react/plugin';
import { defineConfig } from 'vite-plus';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [voidPlugin({ root: import.meta.dirname }), voidReact()],
});
```

Then pass the app's folder to Vite:

```sh
vp dev apps/storefront
vp build apps/storefront
```

The React, Vue, Svelte and Solid plugins use the same folder. A relative `root` is resolved from the current folder.

`root` also sets [Vite's `root`](https://vite.dev/config/shared-options#root) if nothing else does. Vite's `root` can be a folder inside the app, such as the `app/` folder of Nuxt. If it is outside the app, Void stops with an error that names both folders.

Vite writes the build below its own `root`. With `root: 'client'` in the Vite config, the output is in `client/dist/` and, for Cloudflare, also in `client/.cloudflare/output/`. `vp preview`, `void deploy` and [`createTestApp()`](../../guide/testing.md#built-app) find it there. Paths in `void.config.ts` stay relative to the app's folder. In a React Router, TanStack Start, Solid Start or vinext app, keep Vite's `root` in the app's folder, because `void deploy` looks for the framework's output there.

`root` works with these frameworks too:

- **React Router, TanStack Start, Solid Start and vinext**
- **Astro:** run `astro dev --root apps/storefront`.
- **Nuxt:** run `nuxt dev apps/storefront`. In `nitro.cloudflare.dev`, set `configPath` to an absolute path, such as `resolve(import.meta.dirname, '.void-wrangler.jsonc')`.

Start SvelteKit and Analog apps in their own folder. Their dev servers don't work from another one, even with `root`.

Commands such as `void deploy` and `void db generate` still use the current folder, so run them in the app's folder.

To run the tests of every app at once, see [Several apps in a workspace](../../guide/testing.md#workspace).

## Project configuration {#project-configuration}

### `defineConfig(config)` {#defineconfig-config}

Import from `void/config` in the root `void.config.ts`. It returns the config with editor completion and TypeScript checking. Void validates the result when loading it, including values computed at runtime.

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  cloudflare: { name: 'my-app' },
  routing: { revalidate: 60 },
});
```

See the [config reference](../config.md) for all fields.

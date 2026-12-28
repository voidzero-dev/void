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
| `persistTo`        | `string`                  | Directory path for persisting local dev state (D1, KV, R2). Defaults to `.void/` in the project root.                                                                                                                                       |
| `auxiliaryWorkers` | `AuxiliaryWorkerConfig[]` | Additional Workers to run alongside your app, such as a separate API Worker and dashboard that share bindings. Each entry accepts `configPath` (JSON, JSONC, or TOML), `config` (settings or a callback), `viteEnvironment`, and `devOnly`. |
| `remoteBindings`   | `boolean`                 | Connect to deployed bindings. Builds and in-process prerender previews default to `false` and use local bindings. A binding's `remote: true` applies to `vp dev` and a standalone `vp preview`.                                             |

If your build script starts a separate `vite preview` process for prerendering, set `remoteBindings: false` in that process to use local data.

Frameworks that run their own Cloudflare adapter configure remote bindings through that adapter.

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

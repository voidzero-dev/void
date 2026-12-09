---
description: 'Void detects the Cloudflare resources your code uses and provisions the matching bindings. Manual configuration is optional.'
outline: deep
---

# Resource Inference

Void configures Cloudflare bindings from the imports and environment bindings your app uses.

## Detected Bindings

| Binding          | Type                       | Detected by import                                                                                                                                                                             | Detected by env access                                                         |
| ---------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `DB`             | `D1Database`               | `import { db } from "void/db"`                                                                                                                                                                 | `env.DB` or `c.env.DB`                                                         |
| `KV`             | `KVNamespace`              | `import { kv } from "void/kv"`                                                                                                                                                                 | `env.KV` or `c.env.KV`                                                         |
| `STORAGE`        | `R2Bucket`                 | `import { storage } from "void/storage"`                                                                                                                                                       | `env.STORAGE` or `c.env.STORAGE`                                               |
| `AI`             | `Ai`                       | `import { ai } from "void/ai"`                                                                                                                                                                 | `env.AI` or `c.env.AI`                                                         |
| `BROWSER`        | `BrowserRun`               | `import { ImageResponse } from "void/image"`                                                                                                                                                   | n/a                                                                            |
| `IMAGES`         | `ImagesBinding`            | `import { Image } from "@void/react"` (also `@void/vue`, `@void/svelte`, `@void/solid`, `@void/react/image`) or `getImageProps` from those or `void/image`, or `getImageUrl` from `void/image` | `env.IMAGES` or `c.env.IMAGES`                                                 |
| `SANDBOX`        | Managed Sandbox capability | `import { getSandbox } from "void/sandbox"`                                                                                                                                                    | `getSandbox()`; native Cloudflare also exposes `env.SANDBOX` / `c.env.SANDBOX` |
| Auth             | none                       | `import { ... } from "void/auth"` or `import { auth } from "void/client"` / `void/client/react` / `void/client/vue` / `void/client/svelte` / `void/client/solid`                               | none                                                                           |
| `QUEUE_*`        | `Queue`                    | `import { queues } from "void/queues"`                                                                                                                                                         | `env.QUEUE_*`                                                                  |
| `VOID_LIVE`      | `DurableObjectNamespace`   | `import { defineLiveStream } from "void/live"`                                                                                                                                                 | n/a                                                                            |
| filename-derived | `DurableObjectNamespace`   | A default-exported `defineDurableState()` module in `durable-objects/`                                                                                                                         | n/a                                                                            |
| `WORKFLOW_*`     | `Workflow`                 | Default-export `defineWorkflow()` or `defineWorkflowEntrypoint()` from a file in `workflows/`                                                                                                  | n/a                                                                            |

`Image`, `getImageProps`, and `getImageUrl` add `IMAGES` in native Void apps only while the default `/_void/image` endpoint serves images. They don't with `image.unoptimized`, a custom or `cloudflare` loader, `output: "static"`, or a non-Cloudflare `target`. Type-only imports never add a binding. `next/image` imports count as `@void/react/image` imports, for apps that [alias `next/image`](../guide/image-optimization.md#migrating-from-next-image). Imports in packages and folders that Void doesn't scan aren't detected; when only such code imports `Image`, set [`inference.bindings.images`](./config.md#inference-bindings) to `true`. A vinext app that configures `imagesOptimizer()` in its Vite config gets the binding that call names. See [Image Optimization](../guide/image-optimization.md#deployment).

Auth detection also triggers when importing the `auth` specifier from `void/client` or a framework-specific client subpath such as `void/client/react` (but not when importing only `fetch`).

Static bracket access such as `c.env['KV']` and destructured properties such as
`const { DB, KV: cache } = c.env` are also detected. For keys chosen at runtime,
use [explicit binding overrides](#explicit-binding-overrides).

Durable state is inferred from files in `durable-objects/`. For example, `durable-objects/shopping-cart.ts` creates the `SHOPPING_CART` binding, exports `ShoppingCartDurableObject`, and records its migration. See [Durable State](../guide/durable-state.md).

For example, `workflows/publish-post.ts` gives you the `WORKFLOW_PUBLISH_POST` binding and exports the `PublishPostWorkflow` class. Void also looks in subdirectories. Use a leading underscore on a file or directory to keep a step helper out of Workflow discovery. See [Workflows](../guide/workflows.md).

## Scanned Directories

### Standard mode

Native Void apps scan these directories by default. With [`sourceDir`](./config.md#sourcedir) configured, Void scans that source tree instead:

| Directory     | Contains                                    |
| ------------- | ------------------------------------------- |
| `routes/`     | API route handlers                          |
| `middleware/` | Hono middleware                             |
| `queues/`     | Queue consumers                             |
| `pages/`      | Page components and `.server.ts` companions |
| `crons/`      | Scheduled job handlers                      |
| `email/`      | Inbound email handlers                      |
| `src/`        | Application source                          |

### Framework mode

For [supported meta frameworks](../integrations/frameworks/overview.md), Void scans these directories:

| Directory | Contains                |
| --------- | ----------------------- |
| `src/`    | Application source      |
| `app/`    | Framework app directory |
| `routes/` | Framework routes        |
| `server/` | Server-side code        |
| `pages/`  | Framework pages         |
| `crons/`  | Scheduled job handlers  |
| `queues/` | Queue consumers         |

Framework detection uses `package.json` dependencies and dev dependencies. Add `voidPlugin()` to your framework's Vite config to enable inference during development. The integration guides show the setup for each framework.

### Always scanned

Regardless of mode, these are always checked:

- **SSR entry** such as `src/main.ssr.ts`, for SSR apps that access bindings during rendering
- **Application source** in `src/` or your configured `sourceDir`, including resource and auth imports
- **`durable-objects/`**, which is scanned for typed Durable Object state modules in native Void apps
- **`workflows/`** for Workflow definitions in a native Void app

## Custom Scan Directories

If your project organizes code in non-standard directories, you can override which directories are scanned:

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  inference: {
    scanDirs: ['src', 'lib', 'workers'],
  },
});
```

Paths are relative to the project root. When `inference.scanDirs` is set, it replaces the default directories entirely. The SSR entry and application source scan still apply.

If you set `scanDirs`, add `"workflows"` so Void can find resource usage inside a Workflow or its step helpers.

## Explicit Binding Overrides

Use [`inference.bindings`](./config.md#inference-bindings) to enable, disable, or rename a binding when inference does not match your setup. It overrides only the bindings you name; the rest are still inferred.

## File Types

Inference scans `.ts`, `.tsx`, `.mts`, `.js`, `.jsx`, `.mjs`, Astro frontmatter, and the `<script>` blocks of Vue and Svelte components. Vue and Svelte components are scanned for image optimization only: `Image`, `getImageProps`, and `getImageUrl` imports and `env.IMAGES` reads. Put other server resource imports in `.ts` or `.js` files or a page's `.server.ts` companion. The leading `<script>` block of a [Markdown page](../guide/pages-routing/markdown.md) is scanned for `Image`, `getImageProps`, and `getImageUrl` imports only.

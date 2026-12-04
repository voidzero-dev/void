---
description: 'Build a Void app for standalone workerd and run it on your own machine, without deploying to Cloudflare.'
outline: deep
---

# workerd

Set `target` to `"workerd"` in `void.config.ts` to build an app that [workerd](https://github.com/cloudflare/workerd) serves on your own machine. workerd is the open source runtime of Cloudflare Workers. Nothing is deployed to Cloudflare, and you need no Cloudflare account.

::: warning Experimental
This target relies on workerd features that workerd itself marks as experimental, and its output can change between Void releases. Use it to try an app on your own machine. It is not intended for production.
:::

## Getting Started

### 1. Configure the target

```ts
// void.config.ts
import { defineConfig } from 'void/config';

export default defineConfig({ target: 'workerd' });
```

### 2. Install workerd

```bash
npm install -D workerd
```

Void already installs a workerd for local development. To avoid a second copy, install the version that `npm ls workerd` prints.

### 3. Build

```bash
npx vite build
```

The build writes `dist/` as for any Void app, and `.void/workerd/` for workerd.

### 4. Run

```bash
npx workerd serve --experimental .void/workerd/
```

workerd listens on `http://localhost:8787`. Pass `--socket-addr http=127.0.0.1:3000` before the directory to listen elsewhere. The `--experimental` flag is required, because workerd marks static assets, KV, and R2 as experimental.

Ctrl-C stops workerd at once. To let it finish open requests first, send it `SIGTERM`.

## Build Output

```
.void/workerd/
  wrangler.json   ← the config workerd reads
  worker/         ← the Worker
  assets/         ← static assets
  .wrangler/      ← your app's data, written by workerd
```

Each build replaces `wrangler.json`, `worker/`, and `assets/`.

## Data

workerd keeps the data of Durable Objects, KV, and R2 in `.void/workerd/.wrangler/`. A build leaves this directory alone, so the data is still there after you rebuild and start workerd again. Delete the directory to start with no data.

Durable Object data belongs to the app's name: the `name` in `package.json`, or `cloudflare.name` in `void.config.ts`. After you change the name, the app starts with empty Durable Objects.

## Development

`vite dev` and `vite preview` work as for the Cloudflare target, and keep their own data.

## What Works

- [API routes](../guide/server-routing.md) (`routes/`)
- [Pages mode](../guide/pages-routing/overview.md) with SSR
- [Static assets](../guide/edge/static-assets.md)
- [Durable State](../guide/durable-state.md) (`void/durable`)
- [Key-value storage](../guide/kv.md) (`void/kv`)
- [Object storage](../guide/storage.md) (`void/storage`)

## What Is Not Supported

The build fails when an app uses one of these. The error names the feature:

| Feature                                                                                             | Why                                                 |
| --------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| A database: `void/db`, a `db/` directory, or PostgreSQL or MySQL                                    | Nothing applies your migrations on workerd          |
| [Auth](../guide/auth.md) (`void/auth`)                                                              | It needs a database                                 |
| A required server value in [`env.ts`](../guide/env-vars.md)                                         | The target has no way to pass the value to your app |
| [Email](../guide/email.md) (`void/email`, `email/`)                                                 | workerd neither sends nor receives email            |
| Cron jobs, queues, Workflows, Workers AI, image generation with Browser Run, and Sandboxes          | The target does not configure them                  |
| [Meta frameworks](./frameworks/overview.md) and [`output: "static"`](../reference/config.md#output) | The target needs the Worker of a Void app           |

A server value in `env.ts` that is optional or has a default does not fail the build.

The build also fails when the Worker config has a setting that the target does not pass to workerd, such as `worker.limits` or a binding declared in [`cloudflare`](../reference/config.md#cloudflare). The error names the field.

Other features, such as [WebSocket routes](../guide/websockets.md), [`void/live`](../guide/live.md), and [revalidation](../guide/edge/revalidation.md), have not been verified on workerd.

### No `void deploy`

`void deploy` stops with an error for this target. Build the app and run `.void/workerd/` with workerd yourself.

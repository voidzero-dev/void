---
description: 'Add Void beside the TanStack Start Vite plugin for databases, storage, and deployment, without a separate Cloudflare adapter.'
outline: deep
---

# TanStack Start

Add `voidPlugin()` alongside the [TanStack Start](https://tanstack.com/start/latest) Vite plugin to use Void's database, storage, and deployment features. Void includes the Cloudflare adapter.

Void supports TanStack Start for React (`@tanstack/react-start`) and for Solid (`@tanstack/solid-start`).

## Setup

### 1. Create a new project

::: code-group

```bash [React]
npx @tanstack/cli@latest create my-app --framework react --build-tool vite
cd my-app
```

```bash [Solid]
npx @tanstack/cli@latest create my-app --framework solid --build-tool vite
cd my-app
```

:::

### 2. Install dependencies

```bash
npm install -D void
```

### 3. Configure `vite.config.ts`

::: code-group

```ts [React]
import { tanstackStart } from '@tanstack/react-start/plugin/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [
    voidPlugin(), // must come before the framework plugin
    tanstackStart(),
    react(),
  ],
});
```

```ts [Solid]
import { tanstackStart } from '@tanstack/solid-start/plugin/vite';
import { defineConfig } from 'vite';
import solid from 'vite-plugin-solid';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [
    voidPlugin(), // must come before the framework plugin
    tanstackStart(),
    solid({ ssr: true }),
  ],
});
```

:::

### 4. Deploy

```bash
void connect --platform cloudflare
void deploy
```

`void connect` signs you in to Cloudflare, asks which account to use, and saves it as the deploy target. To deploy to a Void platform run by your team instead, see [Deployment](../../guide/deployment.md).

## Using Void Features

Use Void resources in server functions. For authentication, use your framework’s Better Auth integration.

### Database

To fetch your users from a TanStack Start component, define a server function that queries the `users` table.

```tsx
import { users } from '@schema';
import { createServerFn } from '@tanstack/react-start'; // or "@tanstack/solid-start"
import { db } from 'void/db';

const getUsers = createServerFn().handler(async () => {
  return db.select().from(users);
});
```

### Other resources

See [supported resources and background jobs](./overview.md#feature-support) for KV, storage, AI, cron jobs, and queues.

To run a queue consumer locally, start the dev server and use the [manual queue trigger](../../guide/queues.md#local-development). Use the dev server’s port and the token in `.void/dev-trigger-token`. Calling `send()` in dev or preview accepts the message without running the consumer. Preview reads `queues/` and `env.ts` from your project, so keep both as they were when you built the app.

### Environment Variables

Declare variables in `env.ts` and read them with `import { env } from "void/env"`. See [Environment Variables](../../guide/env-vars.md) for local values, production secrets, and public `VITE_*` values.

## Custom Worker Entry

Set `cloudflare.main` in `void.config.ts` when your Worker needs its own entry module, for example to export a Durable Object class:

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  cloudflare: { main: './server.ts' },
});
```

The path is relative to your app root. Default-export the TanStack request handler and add your named exports in that module:

```ts
import handler from '@tanstack/react-start/server-entry'; // or "@tanstack/solid-start/server-entry"

export { Counter } from './counter';
export default handler;
```

Void uses TanStack's default server entry unless you set `cloudflare.main`. You can also use a package entry such as `@tanstack/react-start/server-entry`.

Bind an exported Durable Object or Workflow class under `cloudflare` as well, for example in `cloudflare.durable_objects`. These settings apply when you deploy with `void deploy --platform cloudflare`. On a Void platform, use [Durable State](../../guide/durable-state.md) instead.

## Accessing Bindings Directly

You can also access Cloudflare bindings via the `cloudflare:workers` module:

```tsx
import { env } from 'cloudflare:workers';

const { results } = await env.DB.prepare('SELECT * FROM users').all();
```

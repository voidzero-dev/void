---
description: "Run Solid 2's SSR start mode on Cloudflare Workers with Void's databases, storage, and deployment."
outline: deep
---

# Solid Start Mode

Solid 2's start mode (`solid({ start: true, ssr: true })` from `@solidjs/vite-plugin`) renders on the server and runs `"use server"` functions. With Void, both run on Cloudflare Workers in dev, preview, and production, and server functions can use Void's database, storage, and other resources.

## Setup

### 1. Install dependencies

```bash
npm install solid-js @solidjs/web
npm install -D @solidjs/vite-plugin void
```

### 2. Configure `vite.config.ts`

Put `voidPlugin()` before `solid()`:

```ts
import solid from '@solidjs/vite-plugin';
import { defineConfig } from 'vite';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [voidPlugin(), solid({ start: true, ssr: true, serverFunctions: true })],
});
```

### 3. Name the framework in `void.config.ts`

`@solidjs/vite-plugin` also builds SPAs and client-only start mode, so Void can't tell from `package.json` that the app renders on the server. Set [`inference.framework`](../../reference/config.md#inference-framework):

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  inference: { framework: 'solid-start' },
});
```

The Vite plugin and every CLI command, including `void deploy` and `void db`, then treat the app as a framework app. Without the setting, server rendering runs in Node.js during dev and Cloudflare bindings are unavailable.

### 4. Deploy

```bash
void connect --platform cloudflare
void deploy
```

## Using Void Features

Call Void resources from a server function. This one, in `src/smoke.server.ts`, reads the first user from D1 and a value from KV:

```ts
import { db } from 'void/db';
import { kv } from 'void/kv';
import { users } from '../db/schema.ts';

export const getSmokeData = async () => {
  'use server';
  const rows = await db.select().from(users).limit(1);
  return { user: rows[0]?.name, greeting: await kv.get('greeting') };
};
```

Local D1 is migrated when the dev server starts. Before `vite preview`, run `void db migrate`.

### Environment variables

`@solidjs/vite-plugin` reads its own schema from `env.ts`. To use Void's [`env.ts`](../../guide/env-vars.md) and `env` from `void/env` instead, turn Solid's off with `solid({ start: true, ssr: true, env: false })`.

See [supported resources and background jobs](./overview.md#feature-support) for storage, AI, cron jobs, and queues.

## Limitations

- Client-only start mode (`solid({ start: true })` without `ssr`) stays a static app. Leave `inference.framework` unset for it.
- `@void/solid` Pages and islands still use Solid 1. See [#878](https://github.com/voidzero-dev/void/issues/878).

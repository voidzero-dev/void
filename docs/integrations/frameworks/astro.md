---
description: 'Add Void to an Astro app for resource detection, typed database queries, migrations, and deployment.'
outline: deep
---

# Astro

Use Void with [Astro](https://astro.build/) for resource detection, typed database queries, and migrations.

Use [Astro 7 or later](https://astro.build/blog/astro-7/). The setup below uses `@astrojs/cloudflare` 14.

## Setup

In an existing Astro app, [`void init`](../../reference/cli/setup.md#void-init) does steps 2 to 4 for you. It edits an Astro config in the standard form: `export default defineConfig({ ... })` with the helper from `astro/config`, where `adapter` is unset or a `cloudflare()` call and `vite.plugins` is unset or an array.

For any other config, such as one that sets `outDir` or `build` through a variable, and for an app without a config file, init prints the config of step 3 for you to apply. It does the same in these cases:

- The app's root or config is elsewhere, through `root` in the config or `--root` or `--config` in a script.
- The config moves or renames the build output, through an `outDir` other than `dist`, or `server`, `client` or `serverEntry` in `build`.
- A script passes `--outDir` or `--out-dir`, to Astro or to another tool such as `tsc`.
- The Astro or `@astrojs/cloudflare` release that you have installed, or that package.json asks for, is not one that the steps below work with. Init reads a version or a caret range in package.json, and prints the step for another range, a tag such as `latest` or a catalog entry.

Init does not evaluate your Astro config or the modules it imports. It also does not check `vite.environments` or `vite.build`, which can rename, move or leave out files of the Worker. If an integration or another module of yours registers `voidPlugin()` or sets the adapter, check after init that your app gets each one once.

### 1. Create a new project

```bash
npm create astro@latest my-app
cd my-app
```

### 2. Install dependencies

```bash
npm install -D @astrojs/cloudflare@14 void
```

### 3. Configure `astro.config.mjs`

```js
import cloudflare from '@astrojs/cloudflare';
import { defineConfig } from 'astro/config';
import { voidPlugin } from 'void';

export default defineConfig({
  adapter: cloudflare({ configPath: './.void-wrangler.jsonc' }),
  vite: { plugins: [voidPlugin()] },
});
```

Void deploys the Worker in `dist/server/entry.mjs` and the files in `dist/client`. If your config or scripts move or rename them, for example with `outDir` or `build.serverEntry`, remove these options.

The adapter prerenders pages in workerd, where Node.js modules such as `node:fs` are missing. If a page of an existing site needs one while it prerenders, pass `prerenderEnvironment: 'node'` to `cloudflare()`. Pages then cannot import `cloudflare:workers` while they prerender.

### 4. Create `void.config.ts`

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  cloudflare: {
    name: 'my-app',
    compatibility_date: '2026-02-24',
    compatibility_flags: ['nodejs_als'],
  },
});
```

`nodejs_als` is required for `void/*` runtime helpers (for example `void/db`, `void/kv`) in Astro.

### 5. Deploy

```bash
void connect --platform cloudflare
void deploy
```

`void connect` signs you in to Cloudflare, asks which account to use, and saves it as the deploy target. To deploy to a Void platform run by your team instead, see [Deployment](../../guide/deployment.md).

On your own Cloudflare account, Void deploys an Astro app as a Worker, and Astro only builds one when a route sets `export const prerender = false` or `output` is `'server'`. If every page is prerendered, which is Astro's default, build the site and deploy its files instead:

```bash
npm run build
void deploy --dir dist/client
```

## Using Void Features

Use Void resources in server-rendered pages and API routes. For authentication, use your framework’s Better Auth integration.

Pages and API routes that access runtime bindings must opt out of prerendering:

```astro
---
export const prerender = false;
---
```

### Database

For an API route that returns the current list of users, query the `users` table on each request.

```ts
import { users } from '@schema';
import type { APIRoute } from 'astro';
import { db } from 'void/db';

export const prerender = false;

export const GET: APIRoute = async () => {
  const rows = await db.select().from(users);
  return Response.json(rows);
};
```

### Other resources

See [supported resources and background jobs](./overview.md#feature-support) for KV, storage, AI, cron jobs, and queues.

### Environment Variables

Declare variables in `env.ts` and read them with `import { env } from "void/env"`. See [Environment Variables](../../guide/env-vars.md) for local values, production secrets, and public `VITE_*` values.

Use `VITE_*` for public keys in the Void schema. Astro’s `PUBLIC_*` prefix applies to `import.meta.env`.

## Accessing Bindings Directly

Access bindings with `env` from `cloudflare:workers` (works in both dev and production):

```ts
import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';

export const prerender = false;

export const GET: APIRoute = async () => {
  const { results } = await env.DB.prepare('SELECT * FROM users').all();
  return Response.json(results);
};
```

In `.astro` pages (remember to set `prerender = false`):

```astro
---
import { env } from 'cloudflare:workers';

export const prerender = false;

const { results } = await env.DB.prepare('SELECT * FROM users').all();
---
```

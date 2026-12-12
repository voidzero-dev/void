---
description: 'Add Void to an Astro app for resource detection, typed database queries, migrations, and deployment.'
outline: deep
---

# Astro

Use Void with [Astro](https://astro.build/) for resource detection, typed database queries, and migrations.

Use [Astro 7 or later](https://astro.build/blog/astro-7/). The setup below uses `@astrojs/cloudflare` 14.

## Setup

In an existing Astro app, install `void` and run [`void init`](../../reference/cli/setup.md#void-init). It installs `@astrojs/cloudflare`, adds the adapter and `voidPlugin()` to your Astro config, and creates `void.config.ts`. The rest of your config stays as it is.

If you use another adapter or your Astro config calls `voidPlugin()` conditionally or inside an integration hook, init shows how to finish setup by hand. It only checks `astro.config.*` for existing plugins. If you import a plugin list from another file, check that `voidPlugin()` is registered only once.

When adding the Cloudflare adapter, init checks that your Astro version is supported. If you use a prerelease, it prompts you to switch to a supported stable release and run `void init` again. If your app already has `@astrojs/cloudflare` in a version other than 14, init leaves your Astro config as it is and asks you to install `@astrojs/cloudflare@14`.

To set up a project by hand, follow these steps.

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

const { results } = await env.DB.prepare("SELECT * FROM users").all();
---
```

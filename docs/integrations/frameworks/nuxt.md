---
description: 'Add Void to a Nuxt app for resource detection, typed database queries, migrations, and deployment.'
outline: deep
---

# Nuxt

Use Void with [Nuxt](https://nuxt.com/) for resource detection, typed database queries, and migrations.

## Setup

In an existing Nuxt 4 app, [`void init`](../../reference/cli/setup.md#void-init) does steps 2 to 4 for you. Of step 3, it leaves the `@schema` alias and the `externals` entry for Nuxt 4.6.0 to you. It edits a Nuxt config in the standard form: `export default defineNuxtConfig({ ... })` with Nuxt’s own helper, where `nitro` and `vite` are unset or objects, `nitro.preset` is unset or `cloudflare-module`, and `nitro.modules` and `vite.plugins` are unset or arrays.

For any other config, and for an app without a config file, init prints the config for you to apply. It does the same for a config with `rootDir`, with overrides such as `$production`, or with a `compatibilityDate` before `2025-07-15`. It does so too when a script passes Nuxt a directory, `--cwd`, `--preset` or `NITRO_PRESET`, when the app depends on `nitro`, and when the Nuxt release that you have installed, or that package.json asks for, is not Nuxt 4. Init reads a version or a caret range in package.json, and prints the step for another range, a tag such as `latest` or a catalog entry.

Init reads your Nuxt config and no other file. If a layer or a module of yours sets Nitro options or registers `voidPlugin()`, check after init that your app gets each one once.

### 1. Create a new project

```bash
npm create nuxt@latest my-app
cd my-app
```

### 2. Install dependencies

```bash
npm install -D void wrangler
```

Nuxt loads `wrangler` to give `nuxt dev` your Cloudflare bindings.

### 3. Configure `nuxt.config.ts`

```ts
import { resolve } from 'node:path';
import { voidPlugin } from 'void';

export default defineNuxtConfig({
  alias: {
    '@schema': resolve(import.meta.dirname, 'db/schema.ts'),
  },
  nitro: {
    preset: 'cloudflare-module',
    modules: ['void/nitro'],
    cloudflare: { dev: { configPath: './.void-wrangler.jsonc' } },
    // Required for Nuxt 4.6.0 on Windows.
    externals: {
      inline: [/[\\/]node_modules[\\/]nuxt[\\/]dist[\\/]/],
    },
  },
  vite: { plugins: [voidPlugin()] },
});
```

Use `void/nitro` to access `void/db` and `@schema` from server routes. Keep the top-level `@schema` alias for `nuxi typecheck`. Nuxt requires `compatibilityDate` of `2025-07-15` or later for local Cloudflare bindings.

For Nitro 2 or Nitro 3 prereleases, use the Cloudflare development configuration for your Nuxt version.

### 4. Create `void.config.ts`

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  cloudflare: {
    name: 'my-app',
    compatibility_date: '2026-02-24',
    compatibility_flags: ['nodejs_compat', 'nodejs_als'],
  },
});
```

### 5. Deploy

```bash
void connect --platform cloudflare
void deploy
```

`void connect` signs you in to Cloudflare, asks which account to use, and saves it as the deploy target. To deploy to a Void platform run by your team instead, see [Deployment](../../guide/deployment.md).

## Using Void Features

Use Void resources in server routes and middleware. For authentication, use your framework’s Better Auth integration.

### Database

To serve a list of users at `/api/users`, query the `users` table in a Nuxt server route.

```ts
// server/api/users.get.ts
import { users } from '@schema';
import { db } from 'void/db';

export default defineEventHandler(async () => {
  return db.select().from(users);
});
```

### Other resources

See [supported resources and background jobs](./overview.md#feature-support) for KV, storage, AI, cron jobs, and queues.

### Environment Variables

Declare variables in `env.ts` and read them with `import { env } from "void/env"`. See [Environment Variables](../../guide/env-vars.md) for local values, production secrets, and public `VITE_*` values.

Use `useRuntimeConfig()` for other Nuxt runtime settings.

## Accessing Bindings Directly

You can also access raw Cloudflare bindings via Nitro's event context:

```ts
// server/api/users.get.ts
export default defineEventHandler(async (event) => {
  const { DB } = event.context.cloudflare.env;
  const { results } = await DB.prepare('SELECT * FROM users').all();
  return results;
});
```

---
description: 'Add Void to a Nuxt app for resource detection, typed database queries, migrations, and deployment.'
outline: deep
---

# Nuxt

Use Void with [Nuxt](https://nuxt.com/) for resource detection, typed database queries, and migrations.

## Setup

In an existing Nuxt 4 app, [`void init`](../../reference/cli/setup.md#void-init) does steps 2 to 4 for you. Of step 3, it leaves the `@schema` alias and the `externals` entry for Nuxt 4.6.0 to you, and names the alias as a next step when the app has a schema. It edits a Nuxt config in the standard form: `export default defineNuxtConfig({ ... })` with Nuxt’s own helper, where `nitro` and `vite` are unset or objects, `nitro.preset` is unset or `cloudflare-module`, and `nitro.modules` and `vite.plugins` are unset or arrays.

For any other config, such as one that sets `nitro` or its `rollupConfig` through a variable, and for an app without a config file, init prints the config for you to apply. It does the same when it cannot tell that this config alone sets the app up for Cloudflare:

- The config has overrides such as `$production`, layers (`extends`, `theme`, or a folder in `layers/`), another root (`rootDir`, `workspaceDir`), or another bundler or server builder (`builder`, `server`).
- A `compatibilityDate`, for Nuxt or in `nitro`, is before `2025-07-15` or in another form than `YYYY-MM-DD` or `latest`.
- The config makes Nitro build no server or no public files, or build them elsewhere or from another entry: `static`, `noPublicDir`, `rootDir`, `output`, `entry` or `extends` in `nitro`, or `input` or `output` in `nitro.rollupConfig`.
- Nitro has options in a file of its own, `nitro.config.*` or `.nitrorc`.
- A script passes Nuxt a directory, `--cwd`, `--target`, `--preset`, `--extends`, `NITRO_PRESET`, `SERVER_PRESET` or `COMPATIBILITY_DATE`, or the `build` script writes a static site with `nuxt generate` or `--prerender`.
- The app depends on `nitro`, or a folder above it depends on `nitro` and the app does not declare `nitropack` itself. Nuxt then builds with Nitro 3.
- The Nuxt release is not Nuxt 4, or the app’s Wrangler is not Wrangler 4. Init reads a version or a caret range in package.json, and prints the step for another range, a tag such as `latest` or a catalog entry.

Init does not evaluate your Nuxt config or load settings from `.nuxtrc`, the `.config` folder, environment files or Nuxt modules. Check that these do not override the Cloudflare setup, and that your app gets `voidPlugin()` once.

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
    '@schema': resolve(import.meta.dirname, 'db/schema'),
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

Void deploys the server in `.output/server/index.mjs` and the files in `.output/public`. If your app has options that make Nitro build them elsewhere, from another entry or not at all, such as `output`, `entry`, `rollupConfig.input` or `static`, remove these options from this config, `nitro.config.*` and `.nitrorc`.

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

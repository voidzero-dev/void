---
description: 'Add Void to an Analog app for resource detection, typed database queries, migrations, and deployment.'
outline: deep
---

# Analog

Use Void with [Analog](https://analogjs.org/) for resource detection, typed database queries, and migrations.

Use Analog 2.4 or a later 2.x release with Vite 8.4.2 or a later 8.x release. The setup below configures Nitro through `analog()`, which Analog 3 replaces with a plugin of its own. If your app has an older Vite, run `npm install -D vite@8` first.

## Setup

In an existing Analog app, [`void init`](../../reference/cli/setup.md#void-init) does steps 2 to 4 for you. It edits a Vite config in the standard form: `export default defineConfig(...)` with the helper of Vite or Vitest, around the config object or an arrow function that returns it, as in a new Analog app. Its `plugins` is an array with one `analog()` call, where the options and `nitro` are unset or objects, `nitro.preset` is unset or `cloudflare-module`, and `nitro.modules` is unset or an array.

For any other config, such as one that sets `nitro` or its `rollupConfig` through a variable, and for an app without a config file, init prints the config of step 3 for you to apply. It does the same when it cannot tell that this config alone sets the app up for Cloudflare:

- The config has another root (`root`, or `workspaceRoot` in `analog()`), or makes Nitro build no server or no public files, or build them elsewhere or from another entry: `static` in `analog()`, `static`, `noPublicDir`, `rootDir`, `output`, `entry` or `extends` in `nitro`, or `input` or `output` in `nitro.rollupConfig`.
- The config sets `i18n.loader` or `i18n.workers`, and `workers` is not `false`. Analog then keeps the languages of your visitors apart in workers, which it builds for a Node.js server only.
- Nitro has options in a file of its own, `nitro.config.*` or `.nitrorc`.
- A script passes `--config` to Vite, directly or through `vp`, or sets a variable that builds the app for another platform: `BUILD_PRESET`, `NITRO_PRESET`, `SERVER_PRESET`, `VERCEL`, `NETLIFY`, `CF_PAGES` or `NG_BUILD_LOGS_JSON`.
- The Analog release is not 2.4 or a later 2.x, or the app’s Vite is not Vite 8, its Wrangler not Wrangler 4, or its `nitro-cloudflare-dev` not a 0.2.x release. If package.json asks for an exact Vite, it has to be 8.4.2 or later, because npm does not install Void next to an older one. Init reads a version or a caret range in package.json, and prints the step for another range, a tag such as `latest`, a catalog entry or an alias such as the one of Vite+. It also checks the releases that you have installed, so run your install first if you have changed package.json.

Init does not evaluate your Vite config, and does not follow a directory that a script passes to Vite. It also does not read `angular.json` and `project.json`, which can name another config or root, Nitro options in the `.config` folder, or `overrides` and `resolutions`. Check that these do not override the Cloudflare setup, and that your app gets `voidPlugin()` once. If you override one of the packages above, ask for the same release in package.json: npm stops with `EOVERRIDE` if the two differ.

### 1. Create a new project

```bash
npx create-analog@2 my-app
cd my-app
```

### 2. Install dependencies

```bash
npm install -D void wrangler nitro-cloudflare-dev
```

`nitro-cloudflare-dev` loads `wrangler` to give `npm run dev` your Cloudflare bindings.

### 3. Configure `vite.config.ts`

Add `voidPlugin()` to the plugins and the Nitro options to `analog()`, next to the options that your config has:

```ts
import analog from '@analogjs/platform';
import type {} from 'nitro-cloudflare-dev';
import { defineConfig } from 'vite';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [
    voidPlugin(),
    analog({
      nitro: {
        preset: 'cloudflare-module',
        modules: ['nitro-cloudflare-dev', 'void/nitro'],
        cloudflareDev: { configPath: './.void-wrangler.jsonc' },
      },
    }),
  ],
});
```

Void deploys the server in `dist/analog/server/index.mjs` and the files in `dist/analog/public`. If your app has options that make Nitro build them elsewhere, from another entry or not at all, such as `output`, `entry`, `rollupConfig.input` or `static`, remove these options from this config, `nitro.config.*` and `.nitrorc`.

The `void/nitro` module gives Analog API routes and page server loads your app's `void/db` and `@schema`. The type import adds `cloudflareDev` to the Nitro options that TypeScript knows. Leave it out of a JavaScript config.

With this preset, the build has a Worker in place of the Node.js server. The `preview` script of a new Analog app, `node dist/analog/server/index.mjs`, then exits without starting a server. Run the app with `npm run dev`.

If your app loads translations with `i18n.loader`, visitors who open pages in different languages at the same time can get each other’s language. Analog keeps the languages apart only in a build for Node.js. With two or more `locales` and `i18n.workers` unset, a build for Cloudflare prints the warning `Automatic i18n workers disabled`.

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

`nodejs_compat` is required for Nitro's Cloudflare runtime. `nodejs_als` is required for `void/*` runtime helpers (e.g. `void/db`, `void/kv`).

### 5. Deploy

```bash
void connect --platform cloudflare
void deploy
```

`void connect` signs you in to Cloudflare, asks which account to use, and saves it as the deploy target. To deploy to a Void platform run by your team instead, see [Deployment](../../guide/deployment.md).

## Using Void Features

Use Void resources in page server loaders, actions, and API routes. For authentication, use your framework’s Better Auth integration.

### Database

To show the users from your database on an Analog page, query your `users` table in its server loader.

```ts
// src/app/pages/users.server.ts
import type { PageServerLoad } from '@analogjs/router';
import { users } from '@schema';
import { db } from 'void/db';

export const load = async ({ event }: PageServerLoad) => {
  return { users: await db.select().from(users) };
};
```

### Other resources

See [supported resources and background jobs](./overview.md#feature-support) for KV, storage, AI, cron jobs, and queues.

### Environment Variables

Declare variables in `env.ts` and read them with `import { env } from "void/env"`. See [Environment Variables](../../guide/env-vars.md) for local values, production secrets, and public `VITE_*` values.

## Accessing Bindings Directly

You can also access raw Cloudflare bindings via the H3 event context:

```ts
// src/server/routes/api/users.ts
import { eventHandler } from 'h3';

export default eventHandler(async (event) => {
  const { DB } = event.context.cloudflare.env;
  const { results } = await DB.prepare('SELECT * FROM users').all();
  return results;
});
```

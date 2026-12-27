---
description: 'Run code your users or an AI model wrote in a Worker of its own, cut off from the network and your data.'
---

# Dynamic Workers

Run code that arrives while your app is running, such as a formula a user typed or a script a model wrote. This example lets people clean up a spreadsheet with a few lines of JavaScript. Their code runs in its own Worker with no network access, and sees only the rows you give it. It uses Cloudflare's [Dynamic Workers](https://developers.cloudflare.com/dynamic-workers/).

To run Python packages, shell commands or anything that needs files, use a [Sandbox](./sandboxes.md).

## Add a loader {#setup}

Dynamic Workers need the Workers Paid plan.

```ts
// void.config.ts
import { defineConfig } from 'void/config';

export default defineConfig({
  cloudflare: {
    worker_loaders: [{ binding: 'LOADER' }],
  },
});
```

Run `void prepare` or start the dev server to generate the type for `c.env.LOADER`. The dev server, [tests](./testing.md) and [prerendered pages](./edge/prerendering.md) run Dynamic Workers locally.

## Run someone's code {#run}

```ts
// routes/api/transform.ts
import { defineHandler } from 'void';
import { requireAuth } from 'void/auth';

export const POST = defineHandler(async (c) => {
  requireAuth(c);
  const { code, rows } = await c.req.json<{ code: string; rows: Array<unknown> }>();
  const worker = c.env.LOADER.load({
    compatibilityDate: '2026-03-24',
    mainModule: 'main.js',
    modules: {
      'main.js': `import transform from './transform.js';
        export default {
          async fetch(request) {
            const rows = await request.json();
            return Response.json(await Promise.all(rows.map((row) => transform(row))));
          },
        };`,
      'transform.js': code,
    },
    globalOutbound: null,
    limits: { cpuMs: 50 },
  });
  try {
    const response = await worker.getEntrypoint().fetch('https://transform/', {
      method: 'POST',
      body: JSON.stringify(rows),
    });
    return await response.json();
  } catch (error) {
    return c.json({ error: String(error) }, 400);
  }
});
```

Send it a function that changes one row:

```json
{
  "code": "export default (row) => ({ ...row, email: row.email.toLowerCase() })",
  "rows": [{ "email": "ADA@example.com" }]
}
```

It answers `[{"email":"ada@example.com"}]`. If the code throws, takes too long or calls `fetch()`, your route returns the error.

**Always set `globalOutbound: null`** for code you didn't write. Without it, the code can use the internet as your app does. Never pass it your whole `c.env`. It would get your database, your secrets and, on a Void platform, your project's access to the platform. To give it one ability, pass an [RPC method](https://developers.cloudflare.com/dynamic-workers/usage/bindings/) that does only that.

## Run the same code again {#reuse}

`load()` starts a new Worker each time. When many requests run the same code, use `get()` with an ID. Cloudflare can then reuse the Worker, and counts it once a day:

```ts
const worker = c.env.LOADER.get(`transform:${id}:${version}`, async () => ({
  compatibilityDate: '2026-03-24',
  mainModule: 'main.js',
  modules: await loadModules(id, version),
  globalOutbound: null,
}));
```

Change the ID whenever the code changes. Requests with one ID can share a Worker and anything it keeps in memory, so put the user or team in the ID if their data mustn't mix.

## Limits {#limits}

A request can use four Dynamic Workers at once. Workers Paid includes 1,000 a month. After that, each costs [$0.002 a day](https://developers.cloudflare.com/dynamic-workers/pricing/), and every `load()` counts as a new one.

## Void platform {#void-platform}

A Void platform binds the same setting once its administrator [turns Dynamic Workers on](/reference/cli/platform-installation#lifecycle-commands). Deploys to a platform without it fail before building. [`void platform status`](/reference/cli/platform#platform-features) shows whether yours has it.

Your code doesn't change. Other projects never get a Worker you loaded, even if they use the same ID. Plans set no limit on Dynamic Workers.

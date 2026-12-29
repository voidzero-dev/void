---
description: 'Record events such as signups or feature use from your app with Cloudflare Analytics Engine.'
---

# Analytics Engine

Record events from your app without slowing down its requests or adding rows to your database. This example counts exports by format and size with Cloudflare's [Analytics Engine](https://developers.cloudflare.com/analytics/analytics-engine/).

For visits and page views, use [Visit Analytics](./analytics.md). It needs no code.

## Add a dataset {#setup}

A dataset is like a table. Cloudflare creates it when your app first writes to it.

```ts
// void.config.ts
import { defineConfig } from 'void/config';

export default defineConfig({
  cloudflare: {
    analytics_engine_datasets: [{ binding: 'EXPORTS', dataset: 'exports' }],
  },
});
```

Run `void prepare` or start the dev server to generate the type for `c.env.EXPORTS`.

## Record an event {#write}

```ts
// routes/api/export.ts
import { defineHandler } from 'void';
import { requireAuth } from 'void/auth';

export const POST = defineHandler(async (c) => {
  const user = requireAuth(c);
  const { format, rows } = await c.req.json<{ format: string; rows: number }>();
  // …create the export
  c.env.EXPORTS.writeDataPoint({
    blobs: [format],
    doubles: [rows],
    indexes: [user.id],
  });
  return { ok: true };
});
```

`writeDataPoint()` returns at once, so don't await it. Values have no names: keep them in the same order every time, up to 20 `blobs` for text, 20 `doubles` for numbers and one `indexes` value. Cloudflare samples busy indexes, so use the ID you'll group by.

One request can write 250 events. Cloudflare keeps them for three months.

## Read events {#read}

On your own Cloudflare account, query them with the [SQL API](https://developers.cloudflare.com/analytics/analytics-engine/sql-api/) and a token with **Account → Account Analytics → Read**. In dev, in tests and while [prerendering pages](./edge/prerendering.md), writes are accepted and dropped.

## Void platform {#void-platform}

A Void platform binds the same setting once its administrator [turns Analytics Engine on](/reference/cli/platform-installation#lifecycle-commands). Deploys to a platform without it fail before building. [`void platform status`](/reference/cli/platform#platform-features) shows whether yours has it.

**Your app can write events but can't read them.** Cloudflare has no way to read one dataset without access to every dataset in the account. If your app shows its own numbers, keep them in your [database](./database.md). An administrator can query your events with the SQL API. The dataset is named after your project's ID, such as `proj_a1b2c3d4e5f6_exports`.

Other projects can't write to your datasets. Cloudflare can't delete events, so they stay until they're three months old, even if you delete the project.

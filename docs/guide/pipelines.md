---
description: 'Collect events from your app and get them as files in your own storage, with Cloudflare Basin Pipelines.'
---

# Pipelines

Collect a lot of events, such as clicks or orders, and get them back as files. Your app sends each event in one call, and [Cloudflare Basin Pipelines](https://developers.cloudflare.com/basin-pipelines/) writes them to storage in batches. This example records orders, then adds up a day's sales.

Use [Analytics Engine](./analytics-engine.md) for counts and charts. Use a [queue](./queues.md) when each message needs its own work done.

## Bind a pipeline {#setup}

```ts
// void.config.ts
import { defineConfig } from 'void/config';

export default defineConfig({
  cloudflare: {
    pipelines: [{ binding: 'EVENTS', stream: 'YOUR_STREAM_ID' }],
  },
});
```

On a [Void platform](#void-platform), leave out `stream`. On your own Cloudflare account, [create a stream, a sink and a pipeline](https://developers.cloudflare.com/basin-pipelines/getting-started/) first and use the stream's ID.

Without a `stream`, only a Void platform can run the app, so don't deploy its build output with `wrangler deploy` or `cf deploy`. `void deploy --platform cloudflare` stops and says that the stream is missing.

Run `void prepare` or start the dev server to generate the type for `c.env.EVENTS`.

## Send events {#send}

```ts
// routes/api/orders.ts
import { defineHandler } from 'void';

export const POST = defineHandler(async (c) => {
  const order = await c.req.json<{ id: string; total: number }>();
  // …save the order
  await c.env.EVENTS.send([{ type: 'order', id: order.id, total: order.total, at: Date.now() }]);
  return { ok: true };
});
```

`send()` takes an array of JSON records, up to 5 MB in one call. It finishes once Cloudflare has stored them.

## Read the files {#read}

On a Void platform, files appear in your project's [storage](./storage.md) under `pipelines/`, in a folder for each day in UTC. Each line holds one record, inside `value`:

```json
{ "value": { "type": "order", "id": "A-1001", "total": 42, "at": 1797709086520 } }
```

This route adds up one day's orders:

```ts
// routes/api/sales.ts
import { defineHandler } from 'void';
import { storage } from 'void/storage';

export const GET = defineHandler(async (c) => {
  const day = c.req.query('day') ?? '2026/12/19';
  let total = 0;
  let cursor: string | undefined;
  do {
    const page = await storage.list({ prefix: `pipelines/${day}/`, ...(cursor ? { cursor } : {}) });
    for (const { key } of page.objects) {
      const file = await storage.get(key);
      for (const line of (await file?.text())?.trim().split('\n') ?? []) {
        const { value } = JSON.parse(line) as { value: { type: string; total?: number } };
        if (value.type === 'order') {
          total += value.total ?? 0;
        }
      }
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return { day, total };
});
```

A new file is written about every five minutes while events arrive. For a busy app, read the files in a [cron job](./jobs.md) and keep the totals in your database. The files stay until you delete them.

## Development {#development}

The dev server, tests and [prerendered pages](./edge/prerendering.md) accept events and drop them, so no files appear. To try the code that reads them, put a file of your own in local storage.

## Void platform {#void-platform}

A Void platform creates the pipeline for you once its administrator [turns Pipelines on](/reference/cli/platform-installation#lifecycle-commands). Deploys to a platform without it fail before building. [`void platform status`](/reference/cli/platform#platform-features) shows whether yours has it.

Your project gets one pipeline, so declare one binding, and tell events apart with a field such as `type`. The platform ignores `stream`. Your app must use `void/storage`, because the files go to its bucket. Other projects can't send events to your pipeline or read its files.

Once an app with the pipeline has been live, the pipeline stays with its storage. If you then change the name in [`inference.bindings.storage`](../reference/config.md#inference-bindings), your app gets separate, empty storage, so a deploy that also binds the pipeline stops. Change the name back to deploy.

Up to 20 projects on a platform can have one. It stays when you deploy, roll back, or rename or remove the binding. If someone deletes it in the platform's Cloudflare account, your next deploy creates it again. Versions you deployed before then can't send to a new one, so deploy again instead of rolling back to one. Deleting the project deletes the pipeline and [the project's storage](./storage.md#deleting-a-project), including the files the pipeline wrote, so download anything you want to keep first.

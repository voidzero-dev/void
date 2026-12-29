---
description: 'Schedule work in crons/. Each file sets a cron expression and a handler that Void registers on deploy.'
outline: deep
---

# Cron Jobs

Let's record a heartbeat once an hour. Put the job in `crons/` and Void registers its schedule when you deploy.

## Job files

```ts
// crons/hourly-heartbeat.ts
import { defineScheduled } from 'void';
import { kv } from 'void/kv';

export const cron = '0 * * * *';

export default defineScheduled(async (controller) => {
  await kv.put('jobs:last-heartbeat', controller.scheduledTime);
});
```

At the top of each hour, the handler writes the scheduled time to KV. The named `cron` export sets the schedule and the default export does the work. You can also use `.mts`, `.js`, or `.mjs` files, including in subdirectories of `crons/`.

### Multiple schedules

To record a second heartbeat at half past the hour, change just the `cron` export in the same file.

```ts
export const cron = ['0 * * * *', '30 * * * *'];
```

## `defineScheduled`

Wrap a handler with [`defineScheduled()`](../reference/api/handlers.md#definescheduled-handler) to type its scheduled event, environment, and execution context.

Jobs sharing a cron expression each run once per invocation. Void waits for all matching jobs and reports any failures. Files and directories starting with `_` are ignored.

Each run is one [request](./request-state.md#what-counts-as-a-request): request locals start fresh for every run.

## Logging and timing

[Global middleware](./server-routing.md#global-middleware) doesn't run for jobs. Put logging, timing or tracing in the handler:

```ts
// crons/hourly-heartbeat.ts
export default defineScheduled(async (controller) => {
  const start = Date.now();
  await kv.put('jobs:last-heartbeat', controller.scheduledTime);
  console.log(`${controller.cron} took ${Date.now() - start} ms`);
});
```

On a Void platform, an app deployed with an older version of Void runs its middleware before each job until you deploy it again. If that middleware redirects, the job doesn't run and the platform logs the run as failed.

## Local development

To try the heartbeat without waiting for the next hour, start the dev server and copy the `curl` command it prints. It includes your port and trigger token. Local schedules run only when you trigger them, in both native Void apps and supported frameworks.

```bash
curl -X POST http://localhost:5173/__void/scheduled \
  -H "Content-Type: application/json" \
  -H "x-void-dev-trigger: <printed-token>" \
  -d '{"cron":"0 * * * *","scheduledTime":'"$(date +%s000)"'}'
```

The dev server returns `{ "ok": true }` after the job runs. If it returns `404`, check that the expression in the request matches one exported by a job. Pass `scheduledTime` as a Unix timestamp in milliseconds.

## Deployment behavior

To trigger a framework job manually on a direct Cloudflare deployment, set `CRON_SECRET` and send its value in the `x-void-internal` header of a POST to `/__void/scheduled`. Void checks the header and deletes it before your framework sees the request.

On a Void platform, each project can use up to 100 different cron expressions and 1,000 schedules (each expression a job exports counts as one schedule). Jobs that share an expression count once toward the expression limit. Each run is held to the plan's CPU and subrequest limits, like a request. Void doesn't retry a job after dispatch. The same scheduled run can still arrive more than once, so make your handler idempotent. When you deploy to your own Cloudflare account, Cloudflare's [Cron Trigger limits](https://developers.cloudflare.com/workers/platform/limits/) apply instead.

---
description: 'Schedule work in crons/. Each file sets a cron expression and a handler that Void registers on deploy.'
outline: deep
---

# Cron Jobs

Put scheduled jobs in `crons/`. Each file declares a cron expression and a handler, and Void configures the schedule when you deploy.

## Job files

Create files in `crons/**/*.ts` (`.mts`, `.js`, `.mjs` also supported).

Each job file must export:

- a `cron` export with a cron string, an array of expressions, or a structured `schedule()`
- a default handler (recommended: wrapped with `defineScheduled`)

Example:

```ts
// crons/hourly-heartbeat.ts
import { defineScheduled } from 'void';

export const cron = '0 * * * *';

export default defineScheduled(async (controller, env) => {
  await env.KV.put('jobs:last-heartbeat', controller.scheduledTime.toString());
});
```

### Structured schedules (experimental)

Import `schedule` from `void` to write a schedule with named fields. Write the values directly in the `cron` export. Times are in UTC and omitted fields match every value.

```ts
import { schedule } from 'void';

// At 09:30 UTC, Monday through Friday
export const cron = schedule({
  hour: 9,
  minute: 30,
  dayOfWeek: ['mon', 'tue', 'wed', 'thu', 'fri'],
});
```

Use `{ every: n }` for a step within a field. For example, `minute: { every: 15 }` matches minutes 0, 15, 30, and 45. The step must be a positive integer up to 59 for `minute`, 23 for `hour`, 30 for `dayOfMonth`, or 11 for `month`.

### Multiple schedules

A single job file can export an array of cron expressions:

```ts
// crons/cleanup.ts
import { defineScheduled } from 'void';

export const cron = ['0 * * * *', '30 * * * *'];

export default defineScheduled(async (controller, env) => {
  // Runs at :00 and :30 every hour
});
```

## `defineScheduled`

Wrap a handler with [`defineScheduled()`](../reference/api/handlers.md#definescheduled-handler) to type its scheduled event, environment, and execution context.

Jobs sharing a cron expression each run once per invocation. Void waits for all matching jobs and reports any failures. Files and directories starting with `_` are ignored.

## Local development

Schedules don't fire automatically in local development. Test a job by sending a request to Void's development endpoint:

```
POST /__void/scheduled
Content-Type: application/json
{ "cron": "<expression>", "scheduledTime": <unix_ms> }
```

Set `cron` to an expression exported by your job. A successful call returns `{ "ok": true }`. An expression that no job exports returns `404`.

Start the dev server and copy the `curl` command it prints. It includes the port and trigger token. You can run the job from a native Void app or a supported framework this way. The trigger is available only on the dev server.

```bash
curl -X POST http://localhost:5173/__void/scheduled \
  -H "Content-Type: application/json" \
  -H "x-void-dev-trigger: <printed-token>" \
  -d '{"cron":"0 * * * *","scheduledTime":'"$(date +%s000)"'}'
```

## Deployment behavior

To trigger a framework job manually on a direct Cloudflare deployment, set `CRON_SECRET` and send its value in the `x-void-internal` header of a POST to `/__void/scheduled`.

On a Void platform, each project can use up to 100 different cron expressions and 1,000 schedules (each expression a job exports counts as one schedule). Jobs that share an expression count once toward the expression limit. When you deploy to your own Cloudflare account, Cloudflare's [Cron Trigger limits](https://developers.cloudflare.com/workers/platform/limits/) apply instead.

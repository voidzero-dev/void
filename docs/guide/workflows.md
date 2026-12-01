---
description: 'Run durable multi-step jobs with Cloudflare Workflows: retried steps, sleeps, and typed params.'
outline: deep
---

# Workflows

Use a Workflow for work that runs across several steps and must finish even if one fails, such as onboarding emails, imports, or payment follow-ups. Each step's result is saved, failed steps are retried, and a Workflow can sleep for minutes or days between steps.

Create a module in `workflows/` with `defineWorkflow()`. Void creates the Cloudflare Workflow and its binding for you. Workflows run in local development and in direct Cloudflare deployments (`void deploy --platform cloudflare`).

## Define a workflow

```ts
// workflows/onboarding.ts
import { defineWorkflow } from 'void/workflows';
import type { WorkflowEvent } from 'void/workflows';

export const Onboarding = defineWorkflow({
  async run(event: WorkflowEvent<{ userId: string }>, step) {
    await step.do('send welcome email', async () => {
      await sendWelcomeEmail(event.payload.userId);
    });
    await step.sleep('wait a day', '1 day');
    await step.do('send tips', async () => {
      await sendTips(event.payload.userId);
    });
  },
});

export default Onboarding;
```

Default-export the object returned by `defineWorkflow()`. Named-export it too so routes can import it.

Keep `workflows/` at the project root, including when `sourceDir` is set. Write Workflow definitions as TypeScript or JavaScript ES modules with an import from `void/workflows` and a default export. Use `.tsx` or `.jsx` for definitions containing JSX. In CommonJS projects, use `.mjs` or `.mts` for definitions. Subdirectories are supported. Files and directories starting with `_` are excluded from Workflow discovery. If you maintain an explicit `include` list in `tsconfig.json`, add `workflows` so TypeScript checks definitions started outside your app.

Use ES modules for local step helpers too. For example, export a helper from `workflows/_read.mjs` and import it from the Workflow. The development Worker loads these files as ES modules.

`run` receives:

- `event`, with the `payload` passed to `create()`, the `instanceId`, and a `timestamp`
- `step`, Cloudflare's [`WorkflowStep`](https://developers.cloudflare.com/workflows/build/workers-api/#workflowstep) with `step.do()`, `step.sleep()`, `step.sleepUntil()`, and `step.waitForEvent()`
- a context with the Worker `env`

Imports such as `void/env`, `void/db`, and `void/kv` work inside steps. Keep side effects inside `step.do()` so a retry or a resumed instance doesn't repeat them.

Each step attempt has its own D1 session. To start from a bookmark, call `setSession({ bookmark })` inside the step before its first query.

## Start an instance from a route

```ts
// routes/api/signup.ts
import { defineHandler } from 'void';
import { Onboarding } from '../../workflows/onboarding';

export const POST = defineHandler(async () => {
  const instance = await Onboarding.create({ params: { userId: 'user_123' } });
  return { instanceId: instance.id };
});
```

`create()` accepts the same options as Cloudflare's [`Workflow.create()`](https://developers.cloudflare.com/workflows/build/workers-api/#create), such as `id` and `retention`. Use `createBatch()` to start up to 100 instances at once. Both methods require `params` when your definition requires a payload. If you omit optional params, Cloudflare delivers an empty object as `event.payload`. A schema can supply a different default.

Check on an instance with `get()`:

```ts
// routes/api/onboarding/[id].ts
import { defineHandler } from 'void';
import { Onboarding } from '../../../workflows/onboarding';

export const GET = defineHandler(async (c) => {
  const instance = await Onboarding.get(c.req.param('id'));
  return instance.status();
});
```

The returned instance can also `pause()`, `resume()`, `restart()`, `terminate()`, and `sendEvent()`.

## Validate params

Pass a [Standard Schema](https://standardschema.dev) validator, such as Zod, Valibot, or ArkType, as `params`. `create()` and `createBatch()` validate the params before starting an instance, and `run` receives the parsed value:

```ts
import * as v from 'valibot';
// workflows/import.ts
import { defineWorkflow } from 'void/workflows';

export const Import = defineWorkflow({
  params: v.object({ fileKey: v.string(), notify: v.optional(v.boolean(), false) }),
  async run(event, step) {
    const rows = await step.do('parse', () => parseFile(event.payload.fileKey));
    if (event.payload.notify) {
      await step.do('notify', () => notifyOwner(rows.length));
    }
  },
});

export default Import;
```

Invalid params throw a `WorkflowParamsError`. Its `issues` list each message and path.

## Native Workflow classes

Use `defineWorkflowEntrypoint()` to keep a class that extends Cloudflare's `WorkflowEntrypoint`. Void reads the params type from the class’s `run` method:

```ts
// workflows/report.ts
import { WorkflowEntrypoint } from 'cloudflare:workers';
import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';
import { defineWorkflowEntrypoint } from 'void/workflows';

class ReportWorkflow extends WorkflowEntrypoint<unknown, { month: string }> {
  async run(event: WorkflowEvent<{ month: string }>, step: WorkflowStep) {
    return step.do('build report', () => buildReport(event.payload.month));
  }
}

export const Report = defineWorkflowEntrypoint({ class: ReportWorkflow });
export default Report;
```

`Report.create()`, `Report.createBatch()`, and `Report.get()` work as they do for `defineWorkflow()`.

## Names and bindings

Void derives the names from the file's path in `workflows/`, joining directories with `-` as it does for [queues](./queues.md#defining-queues). `workflows/send-welcome.ts` creates:

- the `WORKFLOW_SEND_WELCOME` binding
- the exported `SendWelcomeWorkflow` class
- a Cloudflare Workflow named `<worker-name>_send-welcome`, since Workflow names must be unique within your Cloudflare account

`workflows/order/notifications.ts` creates `WORKFLOW_ORDER_NOTIFICATIONS`, `OrderNotificationsWorkflow`, and `<worker-name>_order-notifications`. A path that starts with a digit, such as `2026-report.ts`, exports the class `Workflow2026Report` and uses the binding `WORKFLOW_2026_REPORT`. Each Workflow must have a unique name.

Instances belong to the Workflow name. Changing the generated Workflow name directs new instances to a different Workflow. To move a file without changing its name, run `void info` first and add the name it suggests:

```ts
export const Onboarding = defineWorkflow({
  name: 'onboarding',
  async run(event, step) {
    // ...
  },
});
```

`name` must be a static string containing at least one ASCII letter or digit. To choose the Cloudflare Workflow name yourself, add an entry for the generated binding and class in `void.config.ts`:

```ts
// void.config.ts
import { defineConfig } from 'void/config';

export default defineConfig({
  cloudflare: {
    workflows: [
      { name: 'onboarding', binding: 'WORKFLOW_ONBOARDING', class_name: 'OnboardingWorkflow' },
    ],
  },
});
```

If the generated Cloudflare Workflow name exceeds 64 characters, use this entry to give it a shorter name.

If you already declare the Workflow in `cloudflare.exports`, use the generated class name as the export key. Void uses that export's Workflow name and settings for the generated binding.

## Deployment support

Workflows are available on the Workers Free plan, within [Cloudflare's Workflows limits](https://developers.cloudflare.com/workflows/reference/limits/). Deploy to your own Cloudflare account with `void deploy --platform cloudflare`.

Scheduled Workflows, more than 1,024 steps, concurrency above 100, and default retention longer than 3 days require [Workers Paid](https://dash.cloudflare.com/?to=/:account/workers/plans). Paid supports up to 25,000 steps per instance and up to 30 days of retention. Set `default_retention.success_retention` or `default_retention.error_retention` to a duration such as `"7 days"` or a whole number of milliseconds. For paid settings, give your deployment API token **Account Settings: Read** to check your account's allocation and **Workers Scripts: Edit** to publish.

If Cloudflare rejects staging because you added, renamed, or removed a Workflow, run `void deploy --platform cloudflare --atomic` for that deployment. The new version receives traffic before Void checks readiness.

To publish the same project's static assets to a connected Void platform, build the app and run `void deploy --platform void --dir dist/client`. You can also set `inference.appType` to `static` or `spa` and run `void deploy --platform void`. If you customize the build output, set `inference.outputDir` to the directory containing your public assets.

Workflows require a native Void app targeting Cloudflare Workers.

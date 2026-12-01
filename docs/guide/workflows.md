---
description: 'Run durable multi-step jobs with Cloudflare Workflows: retried steps, sleeps, and typed params.'
outline: deep
---

# Workflows

A Cloudflare Workflow runs a job in durable steps. Cloudflare saves each step’s result, retries failed steps, and can resume a job after a delay. Use Workflows in native Void apps targeting Cloudflare Workers, both locally and with `void deploy --platform cloudflare`.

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

Default-export the definition from a module under the project-root `workflows/` directory, including when using `sourceDir`. Add a named export if routes need to start instances. Nested directories are supported. A leading underscore on a file or directory excludes it from discovery.

Use ES modules for definitions and local step helpers. Use `.mjs` or `.mts` in CommonJS projects and `.tsx` or `.jsx` for JSX. Add `workflows` to an explicit tsconfig `include` list so TypeScript checks every definition.

Use [WorkflowStep](https://developers.cloudflare.com/workflows/build/workers-api/#workflowstep) for side effects that must survive a retry. Steps can read the Worker environment and use `void/db` and `void/kv`. Each attempt opens its own D1 session. To resume from a bookmark, call `setSession({ bookmark })` inside the step before its first query.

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

Use `Onboarding.get(id)` to retrieve an instance, then call `status()`, `pause()`, `resume()`, `restart()`, `terminate()`, or `sendEvent()`. Use `createBatch()` for up to 100 instances. The [API reference](../reference/api/workflows.md) describes payloads, explicit bindings, and validation errors.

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

For `workflows/send-welcome.ts`, Void generates the binding `WORKFLOW_SEND_WELCOME`, the class `SendWelcomeWorkflow`, and the account-wide name `<worker-name>_send-welcome`. Nested path segments join with a hyphen. A leading digit moves the class prefix to the front, as in `Workflow2026Report`.

Instances belong to the Workflow name. Before moving a deployed file, run `void info` and copy the suggested `name` into its definition. Use a static string containing at least one ASCII letter or digit. To pin the account-wide name, or to shorten one that exceeds Cloudflare’s 64-character limit, configure the generated binding and class:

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

If you already declare the Workflow in `cloudflare.exports`, use the generated class name as the export key. Void uses that export's Workflow name and settings for the generated binding.

## Deployment support

Workflows are available on the Workers Free plan, within [Cloudflare's Workflows limits](https://developers.cloudflare.com/workflows/reference/limits/). Deploy to your own Cloudflare account with `void deploy --platform cloudflare`.

Scheduled Workflows, more than 1,024 steps, concurrency above 100, and default retention longer than 3 days require [Workers Paid](https://dash.cloudflare.com/?to=/:account/workers/plans). Paid supports up to 25,000 steps per instance and up to 30 days of retention. Set `default_retention.success_retention` or `default_retention.error_retention` to a duration such as `"7 days"` or a whole number of milliseconds. For paid settings, give your deployment API token **Account Settings: Read** to check your account's allocation and **Workers Scripts: Edit** to publish.

If Cloudflare rejects staging because you added, renamed, or removed a Workflow, run `void deploy --platform cloudflare --atomic` for that deployment. The new version receives traffic before Void checks readiness.

To publish the same project's static assets to a connected Void platform, build the app and run `void deploy --platform void --dir dist/client`. You can also set `inference.appType` to `static` or `spa` and run `void deploy --platform void`. If you customize the build output, set `inference.outputDir` to the directory containing your public assets.

---
description: 'Durable multi-step Workflows from void/workflows.'
outline: deep
---

# Workflows

Imported from `"void/workflows"`. See [Workflows](../../guide/workflows.md) for the file convention and deployment support.

## `defineWorkflow(definition)` {#defineworkflow-definition}

Defines a Cloudflare Workflow from a run function. The returned object must be the default export of a module under `workflows/`; named-export the same object to start instances elsewhere in the app.

The definition accepts an optional `name`, an optional Standard Schema for `params`, and an async `run(event, step, { env, ctx })` function.

With a schema, `create()` and `createBatch()` accept its input and send its parsed output to Cloudflare. Instances started directly through Cloudflare must supply the payload that `run` expects. Without a schema, the params type comes from the `event` annotation or the type parameter to `defineWorkflow()`.

Pass `params` to `create()` and to every entry in `createBatch()` when the definition requires a payload. Cloudflare delivers an empty object as `event.payload` if params are omitted or the schema returns `undefined`. When your handler accepts optional params, check the fields it needs.

## `defineWorkflowEntrypoint(definition)` {#defineworkflowentrypoint-definition}

Registers a class that extends Cloudflare's `WorkflowEntrypoint`. The params type comes from the class's `run(event)` annotation. You can omit params when the declared payload accepts an empty object.

## `WorkflowApi` {#workflowapi}

| Member                         | Description                                                                                              |
| ------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `class`                        | The Workflow entrypoint class for this definition.                                                       |
| `create(options?)`             | Starts an instance. Options match Cloudflare's `create()`; `params` are typed and validated.             |
| `createBatch(instances)`       | Starts up to 100 instances and returns Cloudflare's `{ created, errors }` result.                        |
| `get(id)`                      | Returns a `WorkflowInstance` for `status()`, `pause()`, `resume()`, `terminate()`, and `sendEvent()`.    |
| `create(binding, options?)`, … | Each method accepts an explicit `Workflow` binding for the handler’s payload type as its first argument. |

`name` optionally fixes the resource identity instead of deriving it from the filename. Run `void info` and pin the displayed name before moving a deployed definition.

Run `void prepare` to type the generated binding on a route's `c.env`. For example, `Onboarding.create(c.env.WORKFLOW_ONBOARDING, { params: { userId } })` checks the params against the definition.

## `WorkflowParamsError` {#workflowparamserror}

Thrown by `create()` and `createBatch()` when params fail the definition's schema. `issues` is an array of `{ message, path? }`.

## Types {#types}

`WorkflowEvent`, `WorkflowStep`, `WorkflowContext`, `WorkflowCreateOptions`, `WorkflowApi`, and `WorkflowRun`.

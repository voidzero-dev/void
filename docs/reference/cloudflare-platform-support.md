---
description: 'Which cloudflare keys in void.config.ts work on a Void platform, and what happens to the rest.'
---

# Cloudflare Keys on a Void Platform

`void deploy --platform cloudflare` passes every [`cloudflare`](./config.md#cloudflare) key in `void.config.ts` to your Worker. A Void platform runs your app as one project among many in its own Cloudflare account, so it honors only the keys below. It skips keys that don't change what your code receives, such as `routes`. When your config sets a key the platform can't honor, `void deploy` stops before building and names the key.

## When a Deploy Stops

Say your config sends analytics events and places the Worker in one region:

```ts
// void.config.ts
import { defineConfig } from 'void/config';

export default defineConfig({
  cloudflare: {
    analytics_engine_datasets: [{ binding: 'EVENTS', dataset: 'my_app_events' }],
    placement: { region: 'aws:us-east-1' },
  },
});
```

`void deploy` to a Void platform stops with:

```txt
Void platforms don't support cloudflare.analytics_engine_datasets, cloudflare.placement.region in void.config.ts. These settings work with `void deploy --platform cloudflare`. Remove them to deploy to a Void platform.
See https://void.cloud/reference/cloudflare-platform-support for each key.
```

Use Smart Placement, `placement: { mode: 'smart' }`, which works on both. `analytics_engine_datasets` works only on direct Cloudflare deploys. Deploy with `--platform cloudflare`, remove it, or [set it only for direct deploys](#deploying-to-both).

The deploy doesn't stop for entries Void wrote for local development that the app no longer uses. These are `DB`, `KV` and `STORAGE` bindings, unless [`inference.bindings`](./config.md#inference-bindings) turns that kind off, Durable Objects added by Void's WebSocket and live migrations, and `__VOID_*` variables. `void deploy` skips them and prints a note naming them.

## Deploying to Both

A key set to `undefined` is skipped, so a config can set a key only for direct deploys. Void doesn't tell `void.config.ts` where it's deploying, so use your own variable:

```ts
// void.config.ts
import { defineConfig } from 'void/config';

const direct = process.env.DEPLOY_TARGET === 'cloudflare';

export default defineConfig({
  cloudflare: {
    analytics_engine_datasets: direct
      ? [{ binding: 'EVENTS', dataset: 'my_app_events' }]
      : undefined,
  },
});
```

```sh
DEPLOY_TARGET=cloudflare void deploy --platform cloudflare
```

On a platform the binding is undefined, so check for `env.EVENTS` before using it.

## Statuses

- **Supported**: the deploy accepts the setting. The notes say when a platform honors only some of its fields or ignores it.
- **Proxied**: the platform binds the name to its own proxy, which meters usage and keeps projects apart.
- **Per project**: the platform provides one resource of this kind for your project, under the name Void infers. Other entries stop the deploy once the app is packaged.
- **Native only**: ignored on platforms. These keys don't change what your code receives, so the app can keep them for `--platform cloudflare`. `void deploy` prints the platform's equivalent, such as `void domain add` for `routes`.
- **Refused**: `void deploy` stops before building. So does a field a supported key doesn't list, such as `placement.region`, or a value it doesn't accept, such as `placement.mode: 'targeted'`. For keys Void's build sets on every target, such as `build`, the error says direct deploys ignore them too.

A key not listed here is refused.

## Keys

<!-- managed-cloudflare-support:start -->

| Key                            | On a Void platform | Notes                                                                                                                                                                                                                             |
| ------------------------------ | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `$schema`                      | Supported          | Editor tooling only.                                                                                                                                                                                                              |
| `access`                       | Refused            |                                                                                                                                                                                                                                   |
| `account_id`                   | Native only        | A Void platform deploys to its own account.                                                                                                                                                                                       |
| `addresses`                    | Refused            |                                                                                                                                                                                                                                   |
| `agent_memory`                 | Refused            |                                                                                                                                                                                                                                   |
| `ai`                           | Proxied            | Bound to the platform’s Workers AI proxy, which shares the [`void/ai`](../guide/ai.md) allowance, when the platform enables AI. `run()`, `models()` and `toMarkdown()` work.                                                      |
| `ai_search`                    | Refused            |                                                                                                                                                                                                                                   |
| `ai_search_namespaces`         | Refused            |                                                                                                                                                                                                                                   |
| `alias`                        | Refused            | Void builds the Worker itself, so this has no effect on any deploy.                                                                                                                                                               |
| `analytics`                    | Refused            |                                                                                                                                                                                                                                   |
| `analytics_engine_datasets`    | Refused            |                                                                                                                                                                                                                                   |
| `artifacts`                    | Refused            |                                                                                                                                                                                                                                   |
| `assets`                       | Supported          | Adds `run_worker_first` rules to the ones Void infers. The platform serves assets itself under the `ASSETS` binding, which Void's runtime reads, and skips other fields. Configure serving with [`routing`](./config.md#routing). |
| `base_dir`                     | Refused            | Void builds the Worker itself, so this has no effect on any deploy.                                                                                                                                                               |
| `browser`                      | Proxied            | Bound to the platform’s Browser Run proxy. See [Image generation](../guide/image-generation.md).                                                                                                                                  |
| `build`                        | Refused            | Void builds the Worker itself, so this has no effect on any deploy.                                                                                                                                                               |
| `cache`                        | Refused            |                                                                                                                                                                                                                                   |
| `cloudchamber`                 | Refused            |                                                                                                                                                                                                                                   |
| `compatibility_date`           | Supported          |                                                                                                                                                                                                                                   |
| `compatibility_flags`          | Supported          |                                                                                                                                                                                                                                   |
| `compliance_region`            | Refused            |                                                                                                                                                                                                                                   |
| `connect`                      | Refused            |                                                                                                                                                                                                                                   |
| `containers`                   | Per project        | Only the [sandbox](../guide/sandboxes.md) container. Other containers are refused.                                                                                                                                                |
| `d1_databases`                 | Per project        | Only the D1 binding Void infers: `DB`, or the name in [`inference.bindings`](./config.md#inference-bindings).                                                                                                                     |
| `data_blobs`                   | Refused            |                                                                                                                                                                                                                                   |
| `define`                       | Refused            | Void builds the Worker itself, so this has no effect on any deploy.                                                                                                                                                               |
| `dependencies_instrumentation` | Refused            |                                                                                                                                                                                                                                   |
| `dev`                          | Supported          | Local development only.                                                                                                                                                                                                           |
| `dispatch_namespaces`          | Refused            |                                                                                                                                                                                                                                   |
| `durable_objects`              | Per project        | Only classes in `durable-objects/`, WebSocket routes, live updates and the sandbox.                                                                                                                                               |
| `env`                          | Refused            |                                                                                                                                                                                                                                   |
| `exports`                      | Supported          |                                                                                                                                                                                                                                   |
| `federated_credentials`        | Refused            |                                                                                                                                                                                                                                   |
| `find_additional_modules`      | Refused            | Void builds the Worker itself, so this has no effect on any deploy.                                                                                                                                                               |
| `first_party_worker`           | Refused            |                                                                                                                                                                                                                                   |
| `flagship`                     | Refused            | Use [`void/flags`](../guide/flags.md).                                                                                                                                                                                            |
| `hyperdrive`                   | Per project        | Only `HYPERDRIVE`, for [PostgreSQL and MySQL apps](../guide/database.md).                                                                                                                                                         |
| `images`                       | Proxied            | Bound to the platform’s Images proxy. See [Images](../guide/images.md#void-platform).                                                                                                                                             |
| `jsx_factory`                  | Refused            | Void builds the Worker itself, so this has no effect on any deploy.                                                                                                                                                               |
| `jsx_fragment`                 | Refused            | Void builds the Worker itself, so this has no effect on any deploy.                                                                                                                                                               |
| `k2`                           | Refused            |                                                                                                                                                                                                                                   |
| `keep_names`                   | Refused            |                                                                                                                                                                                                                                   |
| `keep_vars`                    | Refused            |                                                                                                                                                                                                                                   |
| `kv_namespaces`                | Per project        | Only the KV binding Void infers: `KV`, or the name in [`inference.bindings`](./config.md#inference-bindings).                                                                                                                     |
| `limits`                       | Supported          | `cpu_ms` works like [`worker.limits`](./config.md#worker). The platform’s plan caps both `cpu_ms` and `subrequests`.                                                                                                              |
| `logfwdr`                      | Refused            |                                                                                                                                                                                                                                   |
| `logpush`                      | Refused            |                                                                                                                                                                                                                                   |
| `main`                         | Supported          |                                                                                                                                                                                                                                   |
| `media`                        | Refused            | Not supported on a Void platform yet.                                                                                                                                                                                             |
| `migrations`                   | Per project        | The platform writes migrations for the Durable Objects it provides.                                                                                                                                                               |
| `minify`                       | Refused            | Void builds the Worker itself, so this has no effect on any deploy.                                                                                                                                                               |
| `mtls_certificates`            | Refused            |                                                                                                                                                                                                                                   |
| `name`                         | Supported          |                                                                                                                                                                                                                                   |
| `no_bundle`                    | Refused            | Void builds the Worker itself, so this has no effect on any deploy.                                                                                                                                                               |
| `observability`                | Native only        | The platform keeps every project's logs. Read them with `void project logs`.                                                                                                                                                      |
| `oidc_tokens`                  | Refused            |                                                                                                                                                                                                                                   |
| `otlp`                         | Refused            |                                                                                                                                                                                                                                   |
| `pages_build_output_dir`       | Refused            |                                                                                                                                                                                                                                   |
| `pipelines`                    | Refused            |                                                                                                                                                                                                                                   |
| `placement`                    | Supported          | Smart Placement only: `mode` (`smart` or `off`) and `hint`.                                                                                                                                                                       |
| `preserve_file_names`          | Refused            | Void builds the Worker itself, so this has no effect on any deploy.                                                                                                                                                               |
| `preview_urls`                 | Native only        | The platform gives every project its own URL.                                                                                                                                                                                     |
| `previews`                     | Refused            |                                                                                                                                                                                                                                   |
| `python_modules`               | Refused            | Void builds the Worker itself, so this has no effect on any deploy.                                                                                                                                                               |
| `queues`                       | Refused            | Define consumers in [`queues/`](../guide/queues.md).                                                                                                                                                                              |
| `r2_buckets`                   | Per project        | Only the R2 binding Void infers: `STORAGE`, or the name in [`inference.bindings`](./config.md#inference-bindings).                                                                                                                |
| `ratelimits`                   | Refused            |                                                                                                                                                                                                                                   |
| `realtimekit`                  | Refused            |                                                                                                                                                                                                                                   |
| `route`                        | Native only        | Add domains with `void domain add`.                                                                                                                                                                                               |
| `routes`                       | Native only        | Add domains with `void domain add`.                                                                                                                                                                                               |
| `rules`                        | Refused            | Void builds the Worker itself, so this has no effect on any deploy.                                                                                                                                                               |
| `secrets`                      | Refused            | Use [`void secrets`](./cli/secrets.md).                                                                                                                                                                                           |
| `secrets_store_secrets`        | Refused            |                                                                                                                                                                                                                                   |
| `send_email`                   | Refused            | Not supported on a Void platform yet. Send email with [`void/email`](../guide/email.md).                                                                                                                                          |
| `send_metrics`                 | Refused            |                                                                                                                                                                                                                                   |
| `services`                     | Refused            |                                                                                                                                                                                                                                   |
| `site`                         | Refused            | Void builds the Worker itself, so this has no effect on any deploy.                                                                                                                                                               |
| `stream`                       | Refused            |                                                                                                                                                                                                                                   |
| `streaming_tail_consumers`     | Refused            |                                                                                                                                                                                                                                   |
| `tail_consumers`               | Refused            |                                                                                                                                                                                                                                   |
| `text_blobs`                   | Refused            |                                                                                                                                                                                                                                   |
| `triggers`                     | Refused            | Define schedules in [`crons/`](../guide/jobs.md).                                                                                                                                                                                 |
| `tsconfig`                     | Refused            | Void builds the Worker itself, so this has no effect on any deploy.                                                                                                                                                               |
| `unsafe`                       | Refused            |                                                                                                                                                                                                                                   |
| `unsafe_hello_world`           | Refused            |                                                                                                                                                                                                                                   |
| `upload_source_maps`           | Native only        | Void platforms don't upload source maps.                                                                                                                                                                                          |
| `vars`                         | Supported          | String values, merged with [`worker.vars`](./config.md#worker). Deploys skip the `__VOID_*` variables Void writes for local development.                                                                                          |
| `vectorize`                    | Refused            |                                                                                                                                                                                                                                   |
| `version_metadata`             | Supported          |                                                                                                                                                                                                                                   |
| `vpc_networks`                 | Refused            |                                                                                                                                                                                                                                   |
| `vpc_services`                 | Refused            |                                                                                                                                                                                                                                   |
| `wasm_modules`                 | Refused            |                                                                                                                                                                                                                                   |
| `websearch`                    | Refused            |                                                                                                                                                                                                                                   |
| `worker_loaders`               | Refused            |                                                                                                                                                                                                                                   |
| `workers_dev`                  | Native only        | The platform gives every project its own URL.                                                                                                                                                                                     |
| `workflows`                    | Supported          | Only workflows defined in [`workflows/`](../guide/workflows.md).                                                                                                                                                                  |

<!-- managed-cloudflare-support:end -->

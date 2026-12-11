# `packages/void/test/e2e`

Gated live end-to-end tests. These run real deploys against a Cloudflare account or a Void
platform and skip when their variables are absent. They never delete remote resources.

## `cloudflare-deploy-live.test.ts`

Deploys an isolated copy of `playground/spa` (D1 + KV + cron) through
`void deploy --platform cloudflare`. It checks HTTP responses, D1 and KV reads/writes, the registered
cron, and a second deployment that preserves resource IDs and test data.

The first run creates missing D1 and KV resources. Later runs reuse the same Worker and the actual
IDs of its named test database and namespace. The generated config, lockfile, and build output stay
in the ignored fixture directory printed by the test. The tracked playground is not modified.

### Prerequisites

The suite skips unless both credential variables are set. Credentialed runs also require an explicit,
stable namespace reserved for this suite in the selected test account.

| Environment variable     | Purpose                                                                                         |
| ------------------------ | ----------------------------------------------------------------------------------------------- |
| `VOID_E2E_CF_TOKEN`      | Cloudflare API token with Workers Admin, D1: Edit, and Workers KV Storage: Edit.                |
| `VOID_E2E_CF_ACCOUNT_ID` | Test account ID.                                                                                |
| `VOID_E2E_NAMESPACE`     | Short lowercase account-local namespace, such as a team or operator name. Reuse it across runs. |

These permissions include the reads needed to discover existing resources. Cron triggers
are published with the Worker. This fixture does not require paid-only services.

The account needs an existing workers.dev subdomain with its TLS certificate ready. If Cloudflare
Access blocks the test hostname, configure a public test hostname or an explicit **Bypass + Everyone**
policy for `void-e2e-cf-deploy-<namespace>.<account-subdomain>.workers.dev`. **Allow + Everyone** still
requires authentication. Keep unrelated account policies unchanged.

### Running it

Build the CLI, then supply credentials through the environment:

```sh
vp run build:core

VOID_E2E_CF_TOKEN=... VOID_E2E_CF_ACCOUNT_ID=... VOID_E2E_NAMESPACE=my-team \
  vp test run packages/void/test/e2e
```

Use a short namespace so the Worker and its derived names fit Cloudflare's naming limits. Never
select production resource names. The suite reserves:

- Worker: `void-e2e-cf-deploy-<namespace>`
- D1: `void-e2e-cf-deploy-<namespace>-db`
- KV: `void-e2e-cf-deploy-<namespace>-kv`

Runs with the same account and namespace must be serialized, including across local checkouts.
Different operators should use different stable namespaces. Random values are used only for test
records and KV keys; resources and test data are retained after successful and failed runs.

Any eventual cleanup is a separate, manually reviewed operation against exact resource IDs. Do not
add teardown deletion to this suite. See [the live-testing guidance](../../../../TESTING.md#native-cloudflare-live-e2e-tests).

### In CI

The dedicated `live-e2e` job runs only on direct pushes to `main` in the canonical repository. Its
`cloudflare-e2e` GitHub Environment supplies `VOID_E2E_CF_TOKEN` and `VOID_E2E_CF_ACCOUNT_ID`; a
preflight fails if either credential is empty. The job uses the stable `ci` namespace and a concurrency
group to serialize updates to that account's test resources.

The GitHub Environment must allow deployments from `main` only. This server-side branch policy
keeps its credentials away from pull-request code even if a PR changes the workflow. Other test jobs
receive no Cloudflare credentials and skip the live suite.

## `platform-deploy-live.test.ts`

Deploys isolated copies of two tracked playgrounds to a Void platform through `void deploy`,
without a terminal, as CI runs it:

- `playground/static-pages` deploys once, then again unchanged, which reuses every asset.
- `playground/react-pages` deploys a Worker, assets and migrations.
- A second `react-pages` deploy starts while the first is with the platform. It must stop with
  HTTP 409 and name the running deployment and `void project cancel`.
- A page that imports a missing module must fail the build before any upload, with the build
  output saved.

Each deployed URL must answer with a 200, or with a redirect to Cloudflare Access when the
platform's apps sit behind it. The tests check output and exit codes, not serving behaviour, which
the platform's own tests cover.

### Prerequisites

No CI job sets `VOID_E2E_PLATFORM_URL`, so the suite only runs when an operator asks for it.

| Environment variable    | Purpose                                                                    |
| ----------------------- | -------------------------------------------------------------------------- |
| `VOID_E2E_PLATFORM_URL` | API URL of the platform to deploy to, as `void connect` saved it.          |
| `VOID_E2E_NAMESPACE`    | Short lowercase namespace for this operator's projects. Reuse it each run. |

The CLI authenticates as it does for you: with `VOID_TOKEN` when set, otherwise your saved
`void account login` for that platform. Your account needs permission to create projects.

### Running it

```sh
vp run build:core

VOID_E2E_PLATFORM_URL=https://api.void.example VOID_E2E_NAMESPACE=my-team \
  vp test run packages/void/test/e2e/platform-deploy-live.test.ts
```

The first run creates the projects; later runs deploy to them again. The suite reserves:

- `void-e2e-<namespace>-static`
- `void-e2e-<namespace>-pages`, with the database its migrations create

Runs with the same platform and namespace must be serialized. The projects, their deployments and
their data stay after every run. Delete them with `void project delete` when you no longer need
them; the suite never deletes anything.

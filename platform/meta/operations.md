# Void Cloud Operations

This note describes the maintained Void Cloud deployment. A fork runs its own platform through [Self-host a Void Platform](../../docs/guide/self-hosted-platform.md). Use [Platform Administration](../../docs/guide/platform-administration.md) for access control, users, projects, logs, and health checks.

Void Cloud's existing environments predate the installer. Their resources are managed by the checked-in Wrangler configurations and the workflows below. Do not adopt those resources with `void platform install`; the installer manages resources recorded as belonging to a self-hosted installation.

## Environments

| Environment | API                              | Dashboard                         | App domains          |
| ----------- | -------------------------------- | --------------------------------- | -------------------- |
| Production  | `https://api.void.cloud`         | `https://dash.void.cloud`         | `*.void.app`         |
| Staging     | `https://api.staging.void.cloud` | `https://dash.staging.void.cloud` | `*.staging.void.app` |

Each environment has a separate PostgreSQL database, Hyperdrive configuration, dispatch namespace, KV namespaces, R2 buckets, usage queue, and Analytics Engine datasets. Read the corresponding `env.production` or `env.staging` sections in each package's Wrangler configuration for the current resource bindings. Keep credentials and access assignments in the deployment owner's secret manager and identity provider.

## Deployments

Run the source checks before deployment. From the repository root:

```sh
vp run build
vp run build:platform
vp check packages platform
vp run check:sdk
vp run check:platform
vp test run
```

Before changing Workers or applying migrations, hosted deploys check the API’s `HYPERDRIVE` binding in the selected environment. Grant the deploy token Hyperdrive Read and disable query caching on that configuration. The API deploy sets `PLATFORM_AUTH_DATABASE_UNCACHED=true` only after Cloudflare confirms caching is off. Keep it off so sign-ins and session revocations take effect immediately.

The normal Void Cloud deployment script updates the email gateway and tail Workers in parallel. If either fails, it waits for both to finish and stops before dispatch or migrations. Dispatch depends on tail. After dispatch succeeds, the script applies PostgreSQL migrations and deploys the API, then the proxy, then the dashboard. The proxy needs the API’s `/internal/authorize-proxy` route to check sessions and project credentials.

The email gateway must already be able to relay requests from pages the new API serves, such as the email confirmation form. The first email rollout uses the separate order in [Configure the shared mail zone](#configure-the-shared-mail-zone). The API hosts the build scheduler and build-container Durable Objects.

The `deploy` and `deploy:staging` scripts in `platform/package.json` target these existing hosted environments. Forks should use `void platform upgrade --runtime` as described in [source deployment](development/runtime.md#deploying-source-builds-from-ci).

### GitHub Actions

| Workflow                               | Purpose                                                           |
| -------------------------------------- | ----------------------------------------------------------------- |
| `platform-ci.yml`                      | Source validation and database schema compatibility checks        |
| `platform-deploy.yml`                  | Production deployment from `prod`                                 |
| `platform-deploy-staging.yml`          | Validate `main` and queue a staging rollout                       |
| `platform-rollout-staging.yml`         | Deploy to staging and run the smoke test under one lock           |
| `platform-smoke-test.yml`              | Deploy and exercise a disposable kitchen-sink app in staging      |
| `platform-security-scanner-images.yml` | Publish the Engine A / C security scanner images to ghcr (manual) |

These deployment and smoke-test workflows target Void Cloud, from `prod` for production or `main` for staging, with `VOID_PLATFORM_DEPLOY_ENABLED=true`. They use the `Prod` and `Staging` GitHub environments. Restrict those environments to the same refs and appropriate reviewers, and keep deployment credentials in environment secrets. Forks use their own source-runtime release workflow.

Both deploy workflows serialize deployments without cancelling an active rollout. Advancing `prod` requests a production deployment. A failed or interrupted deployment needs inspection before another rollout, particularly when database migrations already ran.

Staging CI can run while a previous rollout finishes. Once a run acquires the staging lock, it compares its commit to the latest staging run on `main`. Superseded commits skip deployment and smoke testing, so they cannot qualify for release. The lock stays held through the smoke test.

The Staging environment uses two separate Void credentials. The release smoke test uses [a project deploy token for kitchen-sink](../scripts/kitchen-sink-smoke-test.md#hosted-staging) in `VOID_KITCHEN_SINK_TOKEN_STAGING`. Only the scheduled or manually dispatched security audit uses `VOID_TOKEN_STAGING`, which needs administrator access.

#### Prepare a stable release

Use the repository Node version, Vite+ and an authenticated GitHub CLI. Start from a clean, current `main`.

##### Write the upgrade notes

Administrators read these notes on their platform's upgrade page. Save them outside the checkout, for example as `~/notes-1.22.0.json`:

```json
{
  "new": [
    {
      "title": "Sandbox logs in void project logs",
      "description": "Shows what a project's Sandbox controller logs.",
      "when": "sandbox"
    }
  ],
  "fixed": [
    {
      "title": "missing request logs",
      "description": "Some requests were missing from project logs."
    }
  ],
  "afterwards": [
    {
      "title": "Sandboxes log after a later deploy",
      "description": "Deploy each app that uses Sandboxes again.",
      "when": "sandbox"
    }
  ]
}
```

- The page writes "Fixed: " before a title in `fixed`, and "Afterwards: " before a title in `afterwards`. An `afterwards` note is something the administrator does after the upgrade.
- `when` is optional. It names a [capability](../../packages/platform/src/features.ts), and a platform with that capability off leaves the note out.
- The page shows titles and descriptions as plain text. Markdown and HTML have no effect.
- Each release lists only its own changes. A platform that skips releases shows the notes of each one.

Preparation stops without the file, and when a field or a `when` is unknown. It saves the notes in `packages/platform/package.json` as `voidUpgrade`, with the database schema and the versions that can upgrade directly, so npm returns them with the version.

##### Prepare the candidate

The dry run reads the local release history and npm, then prints the planned files without committing or publishing anything.

```sh
node .github/scripts/release.ts prepare 1.22.0 --notes ~/notes-1.22.0.json --dry-run
```

For a local rehearsal, use a clean main checkout and an unused version.

```sh
node .github/scripts/release.ts mock 1.22.0 --notes ~/notes-1.22.0.json
```

The mock reads npm availability and exports the current commit to a temporary directory. It applies the proposed versions there, installs with a frozen lockfile, tests the release scripts and runs the same local checks as preparation. It packs the public packages and verifies their checksums with offline npm dry runs. It keeps the current scanner digests, leaves Git refs untouched and skips deployments and uploads.

To test installation on Linux and macOS, run **Prepublish Test** manually with `suite=full` and `include_macos=true`. It tests the selected revision's versions and rehearses publication offline. Only a main push can qualify for promotion.

With approval to ship the entire release, run the following after checking compatibility, the CLI minimum and the dry run. Substitute the approved version.

```sh
node --use-system-ca .github/scripts/release.ts run X.Y.Z --notes ~/notes-X.Y.Z.json
```

This **pushes to main and prod, tags the release and publishes to npm**. It watches the three main workflows and required GitHub Apps, then runs the full release gate on the exact candidate before promotion. If a check fails, main advances or the wait times out, inspect the printed SHA and use the separate commands below to resume. Registry propagation continues in its own job.

For preparation alone, run `node .github/scripts/release.ts prepare 1.22.0 --notes ~/notes-1.22.0.json` with the intended version. This **pushes a release commit to main**. It deploys staging and the website. Production, the release tag and npm wait for the ship command.

Preparation checks npm availability and migration history. Check [database compatibility](development/schema-ci.md) for every stable version sharing the previous schema. Even with unchanged SQL, post-success rollback requires the exact version and schema digest. Verify those versions before recording their digests. Preparation stops if any are missing. It also updates the website CLI pin to the last stable release and raises the minimum platform version for server changes. Recording rollback compatibility alone keeps the minimum unchanged. Review the planned minimum and any obsolete compatibility fallbacks.

When scanner inputs change, preparation dispatches `platform-security-scanner-images.yml` on the current main commit and copies its two verified image digests into `platform/packages/api/src/security/scanner-images.json`. The image packages must remain publicly readable. A dry run never dispatches the job.

The candidate commit has the subject `Release X.Y.Z.`. Its [release record](../../.github/scripts/release-prepare.ts) includes the source revision, so a replacement candidate at the same version triggers staging again. Keep the full candidate SHA printed by the command.

```sh
node .github/scripts/release.ts ready "$sha"
```

This read-only check requires successful main push runs for SDK CI, live deployment tests, platform CI, staging and its kitchen-sink smoke test, and the full [packed consumer matrix](../../TESTING.md#prepublish-test). It also checks Void Build, Workers Builds and Socket Security. The schema check must have exercised the current production deployment. Release tarballs expire after 14 days. Prepare a fresh candidate if main or production advances or the archives expire.

#### Ship an approved candidate

Only after approval of that exact SHA, run

```sh
node --use-system-ca .github/scripts/release.ts ship "$sha"
```

The command uses the system trust store alongside Node’s bundled certificates for production discovery. It verifies readiness and advances `prod` by fast-forward. The production workflow builds the SDK and container while Cloudflare rebuilds the same commit. It requires that build to pass and checks the candidate again before migrations. Ordinary platform deployments still run the full platform workflow. The ship command waits for the successful production run and verifies both the deployed SHA and the version at [platform discovery](https://api.void.cloud/.well-known/void-platform). Only then does it annotate and push the release tag.

The tag workflow checks production and the tested artifact ID, downloads those archives, verifies their digest and publishes through the Release environment. It checks every npm record before uploading. Up to five uploads run at once. Each package starts when its dependencies have published and a slot is free. `create-void` publishes last. If an upload fails, active uploads finish and the remaining packages wait for a retry. The separate **Verify npm propagation** job checks every npm version and channel. Run `node .github/scripts/release-registry.ts` from the release checkout for a local check.

- If a job fails, inspect the step and retry only failed jobs when appropriate. For a failed production rollout, check migration and Worker state first. Once the rollout succeeds, rerun ship with the same SHA to resume before tagging.
- If the tag exists, inspect the publication run and npm first. Rerun failed jobs for a partial publication. Existing packages must match the tested bytes and channel. A retry tag such as `v1.17.0+retry.1` must identify the same commit. Never move a tag or republish for registry lag.
- Keep GitHub environment restrictions on `main`, `prod` and release tags. Protect the workflows and release scripts. The upstream verification expects the Void Cloud repository and its GitHub Apps.

The security audits smoke does not gate a release. `platform-smoke-test.yml` runs it on staging every day, after the scheduled kitchen-sink smoke. Look into a failed run, but a single `incomplete` scan can come from one unreadable model answer. To check a scanner change sooner, run `gh workflow run platform-smoke-test.yml --ref main -f security_audits=true` after staging deploys it. The job needs an installation admin login token in `VOID_TOKEN_STAGING`. To run locally, see the [security smoke test README](../scripts/security-smoke-test.md).

Consult the workflow files for their current inputs. Store credentials in the
selected GitHub environment and the deployment owner's secret manager. Keep
secret-manager locations, account access assignments and credential-issuance
procedures in that owner's private runbook.

### AI Gateway logging release

The release after 1.8.0 moves project AI logging settings to ROUTING KV; see [design doc 0094](./design-docs/0094-ai-gateway-logging-policy.md). Before its first production deploy, count the saved project settings with a read-only query:

```sql
SELECT count(*) FROM project_ai_logging;
```

Expect 0: the 1.8.0 operator route always returned 503 on hosted. If it is not 0, list the rows with `SELECT project_id, mode FROM project_ai_logging ORDER BY project_id;` and, after the API deploy, run `void platform project ai-logging <project-id> <mode> --yes` for each one so the setting is published. Hosted AI works again as soon as the new proxy is live, because a missing key means `inherit`. Also check the `collect_logs` setting of the hosted `void` gateway in Cloudflare: it decides what `inherit` means on Void Cloud.

The production deploy workflow runs these read-only database queries before rolling out any Workers. Inspect its saved-setting count and any rows when monitoring this release. It also reports the gateway's `collect_logs` value when the deployment token has AI Gateway Read permission; otherwise check that setting in Cloudflare.

Never roll the hosted API back to 1.8.x. Its AI logging route returns 503 without `PLATFORM_AUTH_DATABASE_UNCACHED`, which those hosted versions did not set, so every AI call through a 1.8.x proxy and every `project ai-logging` command would fail. `worker rollback-all` from the first release after 1.8.0 selects a 1.8.x API, so roll back single Workers instead. Rolling only the proxy back to 1.8.0 works against the newer API.

### Selected projects only security mode

Releases before the `selected` security mode cannot read it. Before rolling the hosted API back to such a release, switch the mode to `disabled`, `public` or `all` with `void platform security policy <mode> --yes`. Otherwise the older API reads the policy as Off, and the scan before going public returns 503 until the policy is saved again.

## Hosted Worker Maintenance

Void Cloud operators can inspect the platform's six Workers and their versions:

```sh
void platform worker list
void platform worker show <proxy|email-gateway|tail|api|dashboard|dispatch>
void platform worker rollback <name> <version-id>
void platform worker rollback-all
void platform worker events [batch-id]
```

Each command accepts `--environment production|staging`. By default, it uses the platform's environment; `events <batch-id>` uses the batch's environment. Worker event lists accept `--page` and `--limit` when no batch ID is given. `worker list` always returns the fixed Worker inventory.

Choose a version from `worker show` for a single rollback. `rollback-all` selects the previous version of each Worker, shows those versions in its preview, and rolls them back in dependency order. A failure stops the remaining changes and reports which Workers succeeded, failed, or were skipped. Use `worker events <batch-id>` to inspect the result.

These commands are for Void Cloud's Workers. Self-hosted installations use the [platform lifecycle commands](../../docs/guide/platform/installation/maintenance.md#resume-repair-recover-and-upgrade).

### Proxy token rotation

`void platform system rotate-proxy-tokens` replaces the project tokens tenant Workers use to call the proxy; see the [proxy README](../packages/proxy/README.md#project-tokens) for the token format and accept floor. Release order: the release whose API, proxy, and dispatch Workers accept token generations must be live on production first; then ship the release that adds rotation. After it reaches staging, rotate one canary project with `--project <id> --yes` and check AI, email, queues, crons, remote D1/KV/R2, prerendering, and WebSocket reconnects.

A deploy gives a project still on generation 0 a generation 1 token. Its older Workers keep the legacy token, which stays accepted until the project rotates. From that deploy on, a platform rollback to 0.26.0 or earlier breaks the project; see the rollback notes below.

Only Workers named `user-<slug>`, from before per-deployment Worker names (2026-03-06), can still hold the legacy token in `__AI_TOKEN`, its name before the binding rename. Only AI calls used that binding: ISR revalidation then used `VOID_REVALIDATE_TOKEN`, and email did not exist yet. A project still served by a `user-<slug>` Worker has not been deployed since, so its `projects.active_deployment_id` is null while a `live` deployment exists. A rotation of such a project fails at START (`The active deployment is not recorded.`) and retries every 15 minutes. The issued generation and the floor never rise, so the app, AI included, keeps working, and after about an hour owners and admins see the stuck-rotation warning. A deploy would give the project a per-deployment Worker and let the rotation finish, but deploys are refused for the same reason (409 `project_requires_normalization`), and `void platform project normalize` refuses a route whose `workerName` is `user-<slug>`. Each of these projects needs an operator repair before it can deploy or rotate; until then its job stays failed in `--plan`. This query lists every project whose rotation stops at START this way; `used_ai` marks those with AI in a live deployment:

```sql
SELECT p.id, p.slug, max(d.created_at) AS last_live,
  bool_or(d.manifest::jsonb->'bindings'->>'ai' = 'true') AS used_ai
FROM projects p
JOIN deployments d ON d.project_id = p.id AND d.status = 'live'
WHERE p.active_deployment_id IS NULL
  AND p.status <> 'deleting'
GROUP BY p.id, p.slug
ORDER BY last_live;
```

Each deployment row records the generation its Worker holds (`deployments.proxy_token_gen`). The proxy, the queue relay and the cron consumer send exactly that token, once, and never retry a 401/403 with another token, because the Worker's own middleware has already run. A rotation raises the issued generation, then PATCHes one Worker per step and, only after Cloudflare confirms the PATCH, records the new generation on its row and (for the active Worker) its queue entries and cron scheduler. The remaining gap is the drain right after each PATCH: until the step commits and Cloudflare stops serving the old version, that Worker's proxy calls get 403, cron fires are dropped with `AUTH_DRIFT`, and queue batches are retried after 120 seconds. If a step fails after its PATCH, the gap lasts until the step is retried. REVOKE raises the floor only when every patched row records the new generation.

The API also requests a rotation when a collaborator or admin loses deploy access, and again when a deploy or rollback replaces code from a user who can no longer deploy. A rotation patches the active Worker and every retained Worker except those whose author can no longer deploy (`[proxy-token-rotation] skipped`): they keep the old token, so after a rollback to one, its own calls to the proxy (AI, email, ISR revalidation) fail with 403 until the project is redeployed. Remote D1/KV/R2 keep working, because the proxy sends the token its deployment row records. The rollback itself is not refused. The API cron advances rotations every two minutes. A failed step is retried after 15 minutes and logs `[proxy-token-rotation] FAILED <project> phase=<phase> attempts=<n> worker=<name>: <error>`. A step that failed after its PATCH may have left that Worker ahead of its row, so it is retried on every cron run until it commits; a run tries each job once. Alert on `attempts >= 4` (about one hour of retries, or about 8 minutes after a failed PATCH step); project owners and admins see a CLI warning at the same point. `--plan --project <id>` shows the job's phase and last error. A Cloudflare rate limit is not a failed attempt: the step logs `[proxy-token-rotation] RATE-LIMITED <project> phase=<phase> retryAfter=<n>s` and waits. Alert when that line keeps appearing for one project for more than an hour; the same limit also fails deploys, which use the same `CF_API_TOKEN`.

Accept floors live in the ROUTING namespace. If it is ever recreated, every floor reads as 0 and old tokens work again: run `rotate-proxy-tokens --all --yes`.

Do not roll the platform back to 0.26.0 or earlier, the releases before token generations, once a release with rotation has run. `void platform rollback` allows it, because `drizzle/compatibility.json` lists 0.25.0 and 0.26.0 for schema reasons, but their proxy accepts and sends only the legacy token. Every project deployed since the upgrade (its Worker holds a generation 1 or later token) and every rotated project then loses AI, email, ISR revalidation, remote D1/KV/R2 and prerendering until the platform is upgraded again. Those releases also drop rotations that have not finished, and Workers deployed while they run carry the legacy token, which a rotated project rejects after the upgrade. If such a rollback happened, upgrade again, then run the recovery below.

Before rolling the platform back, let running rotations finish (`--plan` shows nothing pending). After a rollback to the release before rotation, a project in the middle of a rotation gets 403 on remote D1/KV/R2, and so does a project deployed since the upgrade, until it is redeployed or the platform is upgraded again; unfinished rotations resume after the upgrade. A rotated project deployed while the release before rotation runs gets a deployment row with generation 0 for a Worker that holds a newer token, so it gets 403 after the upgrade until it is rotated or redeployed. After upgrading again from any rollback, run `rotate-proxy-tokens --all --yes` and check with `--plan` until nothing is pending or failed, apart from the projects above without an active deployment: every Worker gets a new token and every floor rises again. Keep the API and proxy on the same release: a proxy from before token generations cannot call the metadata routes of an API that has rotation.

### Worker module store

Releases with the content-addressed Worker module store ([design doc 0097](./design-docs/0097-content-addressed-worker-modules.md)) save custom Durable Object releases as version 2 snapshots, whose modules live under `worker-modules/{projectId}/`. Do not roll the platform back to a release without the store once one with it has run. The older release looks for those modules under each deployment's own prefix, so a rollback to, or a cutover onto, a Durable Object release saved since the upgrade fails with "Custom Durable Object release module is missing". Deploys queued with store uploads fail with "Durable deployment input is missing" and must be deployed again. Store objects are not collected until the platform is upgraded again. If such a rollback is unavoidable, first run `void platform system materialize-durable-snapshots --plan`, then `--yes` on the current release, passing `nextCursor` as `--cursor` until `complete`. Each run copies for up to about four minutes and may return the release it stopped in. It copies each stored release's modules back to the layout older releases read. Releases saved after the rollback do not need it.

### Asset segments

Releases that store assets in segments ([design doc 0107](./design-docs/0107-asset-segments.md)) record deployments with a per-deployment asset index instead of `asset_hashes` and a full `manifest:{id}` map. Do not roll the platform back to a release without segments once a deploy has run on one. The older release cannot serve, roll back to or restore a deployment made since the upgrade: dispatch finds no asset map, and its upload reads per-asset objects that segmented uploads never wrote. If such a rollback happened, upgrade again and deploy each affected project again.

### Void header strip

From the release where dispatch strips every asserted `Void-*` header ([design record 0103](./design-docs/0103-void-http-headers.md#rollback-floor)), the API deploys projects with `__VOID_ACCESS_IDENTITY` set to `2`. That value tells the project's runtime that dispatch already deleted forged asserted headers, so the runtime stops deleting them itself. A dispatch from before that release only deletes `Void-Access-*` and `X-Void-Original-URL`, so projects deployed since would trust any other forged asserted header it lets through.

That release is a rollback floor. Its runtime manifest declares `safetyProtocols.headerStrip: 1`. An upgrade that crosses it pauses application traffic and the API until the new dispatch is live, and activation records it in the installation checkpoint. `void platform rollback` and `void platform upgrade --runtime` then refuse a runtime that declares less. Roll forward with `void platform upgrade` instead.

On Void Cloud, deploys tag each dispatch version with its platform release from that release on. `void platform worker rollback dispatch` and `rollback-all` refuse a dispatch version without a release tag, since it may predate the strip. A dispatch version created by a secret change may also lack the tag; choose a tagged version or roll forward.

## Secrets

Use separate credentials for CI deployment and platform runtime access. Runtime permissions cover tenant resource provisioning; the deploy credential also needs the permissions required to upload the configured Workers and build-container images.

Keep these values recoverable through the deployment owner's secret manager:

| Configuration                                                                         | Purpose                                                         |
| ------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `CF_API_TOKEN`, `CF_ACCOUNT_ID`, `CF_ZONE_ID`                                         | Runtime Cloudflare account and application-zone access          |
| `JWT_SECRET`                                                                          | API root key: every platform signing key is derived from it     |
| `PLATFORM_PROXY_KEY`                                                                  | Proxy keys, `ProxyKeyring.serialize(JWT_SECRET)`; see below     |
| `EMAIL_SIGNING_SECRET`                                                                | Email request proofs, receipts, and confirmation tokens         |
| `PROJECT_SECRET_KEYS_JSON`, `PROJECT_SECRET_ACTIVE_KEY_VERSION`                       | Encryption of project secrets                                   |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`                                            | GitHub sign-in OAuth application                                |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`                                            | Google sign-in OAuth client                                     |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`                                            | Signed asset-upload URLs                                        |
| `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`, `GITHUB_APP_SLUG` | GitHub deployment integration                                   |
| `GITHUB_WEBHOOK_INGRESS_SECRET`                                                       | Optional isolated webhook ingress-to-API proof                  |
| `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`                                    | GitHub App user authorization for installation ownership checks |

The project-secret keyring is a JSON object mapping key versions to base64-encoded 32-byte keys. The active version must exist in that object. Preserve older keys while any stored secret still uses them; losing a key makes those secrets unreadable. Database backups alone do not contain the decryption keys.

The proxy never holds `JWT_SECRET`. It holds `PLATFORM_PROXY_KEY`, the proxy keys derived from it, and asks the API to check every bearer. Its Wrangler configuration requires the secret, so a proxy deploy fails if it is not set. A proxy whose key is set but invalid returns HTTP 503. After `vp run build:core`, derive the value from the root with the platform package:

```sh
cd packages/platform
JWT_SECRET=<root> node --input-type=module -e "import { ProxyKeyring } from '@void/platform/platform-key'; console.log(await ProxyKeyring.serialize(process.env.JWT_SECRET))"
```

Keep `JWT_SECRET` on the API. If you rotate the root, update the proxy's key at the same time and coordinate the change with project token rotation. Email uses a separate signing secret shared by the API, proxy, and email gateway. Keep stable, distinct values for production and staging, and rotate each shared credential independently as a coordinated operation. Inspect the Worker bindings and application configuration before rotating either one.

### Move a hosted proxy off the root key

Hosted proxies deployed before proxies required `PLATFORM_PROXY_KEY` derived their keys from a `JWT_SECRET` binding. Move each one once, staging first, then production, in this order:

1. Make sure the live proxy's `/health` reports `"proxyKey":false`. Earlier proxies report `true` whichever binding they use, so they cannot show whether the migration worked; deploy a release with the corrected field first.
2. Where the environment's root key is available, derive its `PLATFORM_PROXY_KEY` with the command above. Staging and production have different roots, so derive each separately. The deploy workflows do not hold the root, so this is a manual step for whoever holds the environment's secrets.
3. Set the secret on the proxy. `wrangler secret put` deploys a new version with the current code, which prefers `PLATFORM_PROXY_KEY` to `JWT_SECRET`, so traffic is not interrupted:

   ```sh
   cd platform/packages/proxy
   vp exec wrangler secret put PLATFORM_PROXY_KEY --env staging
   ```

4. Check the proxy reports its own key:

   ```sh
   curl -s https://proxy.staging.void.cloud/health
   ```

   The response must include `"proxyKey":true`. Then run the [health and smoke tests](#health-and-smoke-tests) for that environment.

5. Deploy the release that removes the fallback. Its proxy deploy fails if step 3 was skipped, instead of deploying a proxy without keys.
6. Delete the proxy's old root binding, which Worker deployments preserve, and confirm `JWT_SECRET` is no longer listed:

   ```sh
   vp exec wrangler secret delete JWT_SECRET --env staging
   vp exec wrangler secret list --env staging
   ```

Repeat with `--env production` and `https://proxy.void.cloud/health`. Self-hosted installations need no manual step: `void platform upgrade` sends the proxy its key and drops `JWT_SECRET` from the new version.

### Feature flags

To let teams roll out features on a platform you deploy from this repository, grant the runtime account token Flagship Read, Write, and Evaluate. Platforms managed with `void platform install` and `void platform upgrade` keep feature flags disabled. [Cloudflare token permissions](https://developers.cloudflare.com/flagship/api-tokens/)

Choose the environment where you want to enable flags, such as staging. In both `platform/packages/api/wrangler.jsonc` and `platform/packages/proxy/wrangler.jsonc`, find that environment’s `vars` object. If it already defines `PLATFORM_CAPABILITIES`, set `flagship` to `true` in the existing JSON string. If the property is absent, add it with the stock capabilities shown below.

```json
{
  "PLATFORM_CAPABILITIES": "{\"ai\":true,\"customDomains\":true,\"email\":true,\"githubActions\":true,\"githubOAuth\":true,\"googleOAuth\":true,\"managedBuilds\":true,\"sandbox\":true,\"securityAudits\":true,\"flagship\":true}"
}
```

Deploy both Workers. Teams can then deploy a project that imports `void/flags` and set its first flag. [Feature flags guide](../../docs/guide/flags.md)

Once a project uses feature flags, keep the API on a version that supports the `flagship` resource type until all such resources and cleanup jobs are gone. Rolling back a Worker or deploying code that no longer uses flags preserves the project's flags and targeting rules. Disabling the capability blocks changes to flags. Deleting the project still cleans up its Flagship app.

## GitHub Deployment Integration

The GitHub App used to build connected repositories is separate from the OAuth application used for platform sign-in. Its repository permissions are Contents read, Metadata read, Pull requests read, and Checks write. With security audits on, the API also publishes a `Void Security Audit` check run (always `neutral`, counts only). Its pull request comment needs Pull requests write; with read only, the API skips the comment and still publishes the check.

Subscribe to `push`, `installation`, `installation_repositories`, `pull_request`, `workflow_run`, `check_run`, and `check_suite`. The last two subscriptions deliver requests from GitHub's rerun buttons; granting Checks write alone does not enable those events. An API hostname protected by Access cannot receive these deliveries. Deploy the optional ingress described in [Platform Development](development/runtime.md#optional-github-webhook-ingress-for-access-protected-apis) and set the App webhook URL to that environment's isolated `/github` endpoint. Keep `/webhooks/github` only for an API origin that is not Access-protected.

GitHub issues a PKCS#1 private key. The API expects PKCS#8:

```sh
openssl pkcs8 -topk8 -nocrypt -in github-app-pkcs1.pem -out github-app-pkcs8.pem
```

Container builds use the configured `BuildManager` or `BuildManagerLarge` class for the project's plan. GitHub Actions builds run in the repository's Actions environment and authenticate through `/auth/github-oidc`. Follow build logs with `void platform build logs <build-id> --follow`.

## Security audits on Void Cloud

Hosted has the `securityAudits` capability on. Scan defaults to Off; an admin sets it on the admin Security page. The first move away from Off runs the probe and creates the scanner (controller Worker, gate, copy namespace, container apps, image copies). This can take a few minutes; the page waits for it.

The runtime `CF_API_TOKEN` needs:

| Permission                                                                | Used for                                                                                |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Account → Containers → Edit, Account → Cloudchamber → Edit                | Container apps, image preparation, registry credentials for the Engine A / C image copy |
| Account → Workers Scripts → Edit                                          | Controller Worker, copy sandbox, dispatch namespace, gate and runtime copy scripts      |
| Account → D1 → Edit, Workers KV Storage → Edit, Workers R2 Storage → Edit | Runtime copy stores, the live D1 schema read, and the hourly copy sweep                 |
| Account → Workers AI → Read                                               | `openai/*` and `anthropic/*` calls through AI Gateway (`/ai/v1`)                        |
| Account → Account Analytics → Read                                        | Gateway cost of ended scans (GraphQL)                                                   |

`@cf/*` models use the API Worker's `AI` binding. Engines A and C (`anthropic/*`, `openai/*`) also need Unified Billing credits on the account or saved BYOK keys. The pull request comment needs the GitHub App permission described in [GitHub Deployment Integration](#github-deployment-integration).

## Email

The dedicated email gateway receives inbound mail and dispatches bounded requests to tenant handlers. The proxy handles outbound sends and receipt verification. The API owns zone connections, exact domain assignments, policy, quota reservations, and durable operation and delivery records in PostgreSQL.

### Configure the shared mail zone

For a managed installation, provide `VOID_EMAIL_SENDER_DOMAIN` and `VOID_EMAIL_SHARED_ZONE_ID` during installation or upgrade. These values are recorded in the installation; routine upgrades preserve them. The installer supplies the platform account and gateway identity separately from the application zone.

For repository deployments, add the equivalent values to the selected `env.production.vars` or `env.staging.vars` blocks in the Workers' Wrangler configuration before enabling email. Do not rely on dashboard-only plain-text variables; the checked-in Wrangler files remain the deployment source of truth.

- API, proxy, and email gateway: the same `EMAIL_SENDER_DOMAIN`.
- API and email gateway: `EMAIL_SHARED_ACCOUNT_ID`, `EMAIL_SHARED_ZONE_ID`, and `EMAIL_SHARED_INGRESS_NAME`, identifying the platform account, mail zone, and dedicated gateway Worker.
- API: `EMAIL_GATEWAY_ORIGIN`, the gateway's HTTPS origin reachable from customer ingress Workers.
- API, proxy, and email gateway: the same installation `EMAIL_SIGNING_SECRET`; the API retains its separate `JWT_SECRET`, scoped runtime token, and project-encryption keys. The proxy holds `PLATFORM_PROXY_KEY`, derived from `JWT_SECRET`, never `JWT_SECRET` itself.

Store one stable, high-entropy `EMAIL_SIGNING_SECRET` in each deployment owner's secret manager and in the corresponding `Prod` or `Staging` GitHub environment. The hosted deployment preflight rejects a missing, short, or whitespace-padded value before database migrations or Worker changes. API, proxy, and gateway deployments upload the selected environment's value as an encrypted Worker secret, including when the gateway is created for the first time. Do not generate a new value for each deployment or put it in Wrangler `vars`.

For the first email rollout, configure and deploy the proxy and email gateway before adding the API's shared-email values. Verify both Workers, then add the API values and deploy the API so scheduled reconciliation cannot direct inbound mail at an unavailable gateway. From the repository root, the production sequence is:

```sh
vp run --filter @voidcloud/platform deploy:proxy
vp run --filter @voidcloud/platform deploy:email-gateway
vp run --filter @voidcloud/platform deploy:api
```

Use the corresponding `deploy:staging:*` commands for staging. After email is enabled and all three Workers exist, the normal platform deployment command can update them.

A dedicated-key cutover has no compatibility bridge to the previous JWT-backed email protocol. Provision the same environment-specific `EMAIL_SIGNING_SECRET` for all three deployments, keep inbound routing disabled, and complete the gateway, proxy, and API rollout before enabling email traffic. Preserve `JWT_SECRET` on the API: sessions and every derived platform key depend on it. The proxy needs only `PLATFORM_PROXY_KEY`. After cutover, remove a previous gateway's `JWT_SECRET` binding because Worker deployments preserve existing secrets. If a rollout stops between Workers, leave routing disabled and resume with the same email signing value.

The API's scheduled reconciliation creates the shared connection and reserved shared-domain route only when the complete identity is configured. Confirm the resulting operation and inbound readiness before directing traffic to the gateway. Provision routing and Sending independently: a provider permission or plan refusal must remain visible in the corresponding readiness state. Sending to arbitrary recipients requires Cloudflare Email Sending onboarding and its supported plan.

Customer connections deploy one ingress Worker in the customer's account and zone. Shared and custom domain assignments can coexist on one zone. Setup proves the deployed ingress secret and the gateway's acceptance before changing the owned catch-all. Inspect foreign rules and preserve them; never repoint a catch-all simply because its Worker name resembles Void's.

### Deployment and recovery

Deploy the outbound proxy, API, and gateway before enabling inbound routing. The gateway must expose the new bounded email protocol, and tenant apps with handlers must be rebuilt and redeployed with its deployment metadata. The proxy no longer accepts inbound `/email/relay` requests or native email events.

Development installations using the previous email implementation need explicit
cleanup before setup: inspect their old relay Workers and credentials, detach
only catch-all rules still targeting those Workers, delete the obsolete Workers,
and revoke unused test grants in Cloudflare. Preserve unrelated rules and MX
records. The new reconciler does not migrate old `email_domains` records.

Inspect all three readiness states and the operation ID with `void email domain status <domain>`. Use `sync` to reconcile recoverable steps and `rotate-secret` for explicit ingress-secret rotation. An uncertain provider write remains blocked until its outcome can be proved; neither a timeout nor a missing cache entry authorizes another write. Never erase the operation to force a retry.

If read-back cannot prove whether a routing, Worker, secret, catch-all, or Sending
mutation applied, confirm that the original execution ended and wait at least 24
hours before using `void platform email operation-resolve`. Its preview identifies
the exact stored mutation. Record `applied` to continue without replaying it, or
`not-applied` to retry only that fenced intent. Keep the same platform version and
preserve staged secret state until the operation completes.

Outbound-only domains (`domain-add --outbound-only`) need a release that knows the `inbound_mode` column. After a platform rollback to an earlier release, do not run `domain-add`, `domain-sync`, or `sync` for them: the older release treats them as normal domains and would enable Email Routing, which replaces the apex MX records and takes over the provider's mail. Sending keeps working without these commands. Upgrade again first.

Project email aliases (`projects.email_alias`, migration 0062) need a release that knows the column. After a rollback to an earlier release, alias addresses stop sending and receiving and the next shared-recipient reconcile removes their routing rules; slug addresses keep working. The column and its values stay, and the first reconcile after upgrading again recreates the alias rules. While the older release runs, creating a project whose slug equals an existing alias (CLI, API, or OAuth deploy) fails with a 500 instead of `slug already taken`, because the 0062 trigger still refuses it; pick another slug or upgrade again.

PostgreSQL is authoritative for consent, policy, suspension, and recipient-attempt quotas. Cache publication retries independently. `void email logs` exposes receipt and action metadata: provider acceptance is not proof of delivery, and an unknown result must not be retried with a new idempotency key. Removing one domain or project must preserve sibling routes and unresolved cleanup records.

Before production enablement, complete the [email acceptance checks](./release-acceptance.md#email-acceptance), including live Cloudflare routing, forwarding/reply, scoped-token, rotation, and failure-recovery checks.

## Staging Access Control

Void Cloud staging protects the API, dashboard, proxy, and app hostnames with Cloudflare Access. Configure user access in the identity provider and use a service-token pair for automation. Access credentials are separate from a Void user or administrator session.

The following callbacks must be reachable through their intended browser or machine flow:

- API `/auth/callback` and `/admin/callback`
- Dashboard `/auth/callback`
- API `/auth/github-oidc`
- Isolated GitHub ingress `/github`

Application code validates OAuth state and GitHub OIDC tokens on the API paths. The isolated ingress and API both validate the GitHub webhook signature, and the service-binding hop has its own short-lived proof. Do not add an Everyone or path-bypass policy to the API hostname.

For interactive staging development, install `cloudflared`. The CLI can open the browser sign-in flow for Void Cloud staging and reuse its cached Access session. To sign in manually:

```sh
cloudflared access login https://api.staging.void.cloud
```

Automation uses `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`. The staging API receives them as `CF_ACCESS_CLIENT_ID_STAGING` and `CF_ACCESS_CLIENT_SECRET_STAGING` so trusted build deployment steps can reach the staging API. Rotate the Access credential, protected-environment secrets, and API Worker secrets together. Update any other automation using the old pair.

These CLI Access helpers recognize Void Cloud staging hosts. They are not a general Access configuration mechanism for a self-hosted platform. The dashboard's source-development helper supports an explicit API origin; see [Platform Development](development/README.md).

## Health and Smoke Tests

Select the environment explicitly and use an administrator session:

```sh
void platform system health --connection https://api.staging.void.cloud
```

`vp run --filter @voidcloud/platform health` runs the same operator health command against the selected connection. It requires a built SDK and `void platform auth login` or `VOID_OPERATOR_TOKEN`. The `health:staging` shortcut explicitly selects Void Cloud staging.

The [kitchen-sink smoke checklist](../scripts/kitchen-sink-smoke-test.md) works with a disposable deployment on any platform. Its automated script requires `SMOKE_URL` and resets that app's data. The hosted smoke-test workflow provides the staging URL explicitly.

## Documentation Site

The documentation site deploys from `main` through the Void GitHub App using the
`container` executor. The root [`void.config.ts`](../../void.config.ts) configures the monorepo
as a static project that builds `docs` and publishes `docs/.vitepress/dist`.
The source checkout routes the build agent's connect and deploy commands through
[`scripts/docs-cli.mjs`](../../scripts/docs-cli.mjs), which runs a published CLI compatible
with production while a candidate awaits approval. The npm package keeps its regular CLI.
There is no documentation deploy workflow or `VOID_TOKEN` repository secret.

Connect the repository once with:

```sh
void github connect void-docs \
  --repo voidzero-dev/void \
  --branch main \
  --executor container
```

Release publishing uses `.github/workflows/publish.yml` in the `Release`
GitHub environment with OIDC (`id-token: write`). Configure an
[npm trusted publisher](https://docs.npmjs.com/trusted-publishers/) for each public
package: organization `voidzero-dev`, repository `void`, workflow `publish.yml`,
and environment `Release`. This workflow does not require an `NPM_TOKEN` secret.

CI (`ci.yml`) runs on PRs to `main` and requires no secrets.

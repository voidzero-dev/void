---
description: 'Build an app, provision its resources, apply migrations, and publish it.'
outline: deep
---

# Deployment {#deploy}

## `void deploy` {#void-deploy}

```
void deploy [--project <name>] [--dir <path>] [--spa] [--skip-build] [--skip-migrations] [--debug]
void deploy [--platform <cloudflare|void>] [--require-email]
void deploy --platform cloudflare --atomic
void deploy --platform cloudflare --provision
void deploy --platform cloudflare --preview <name> [--json]
```

Auto-detects your project type and chooses the right pipeline. See [Supported App Types](../../guide/app-types.md) and [Deployment](../../guide/deployment.md) for details.

Deploying to a Void platform requires an explicit connection with `void connect <url>`.
A saved project URL or `VOID_API_URL` alone does not establish a connection.
In fresh CI environments, run `void connect "$VOID_API_URL" --no-login` first.

Once a Void platform accepts a deploy, it continues if the CLI disconnects. The CLI reconnects to show progress. Ctrl+C stops watching. Run `void project cancel` to request cancellation or `void project status` to see what happened.

The CLI reports stalls and recovery and waits up to 30 minutes after acceptance. If it times out, check `void project status` and let the current attempt finish before starting another deploy.

For an existing Void Worker, `void deploy` can link the Worker and migrate its root Cloudflare config. Keep the first deployment focused on the existing app. See [Deploy an existing Worker](../../integrations/cloudflare.md#deploy-an-existing-worker) for requirements and the ISR cache choice.

For Drizzle projects, deploy performs a read-only schema drift check. If a new migration would be generated, deploy stops and tells you to run `void db generate`, review the migration, commit it yourself, and rerun `void deploy`. [`void db status`](./database.md#void-db-status) runs the same check without deploying.

| Flag                            | Purpose                                                                                                          |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `--platform <cloudflare\|void>` | Override the platform stored in `.void/project.json`                                                             |
| `--project <name>`              | Target a specific Void project by slug; not supported with `--platform cloudflare`                               |
| `--dir <path>`                  | Deploy a pre-built static folder such as `dist` (skips build); not the project root or `.void`                   |
| `--spa`                         | Use SPA mode instead of SSG for static deploys                                                                   |
| `--skip-build`                  | Skip the build step; on Cloudflare this is supported for static/SPA/SSG deploys only                             |
| `--skip-migrations`             | Deploy without applying application or authentication SQL migrations; supported on Cloudflare and Void platforms |
| `--require-email`               | Fail when email cannot be set up instead of deploying without it; requires `--platform cloudflare`               |
| `--provision`                   | Run resource provisioning again even when every resource exists; requires `--platform cloudflare`                |
| `--readiness-attempts <count>`  | Override the [maximum number of readiness checks][readiness-attempts] for one Cloudflare deploy.                 |
| `--atomic`                      | Send traffic before checking readiness on an existing Worker with Durable Objects or Workflows                   |
| `--preview <name>`              | Deploy a static site or SPA to a Cloudflare Preview; production is unchanged ([more](#void-deploy-preview))      |
| `--json`                        | With `--preview`, print one JSON object on stdout; everything else goes to stderr                                |
| `--debug`                       | Show the build's output and mirror the structured deploy log to stderr (both are saved in `~/.void/logs/`)       |

Void stages Cloudflare deployments by default. Use `--atomic` for a single deployment when Cloudflare cannot stage a class change. If this Worker needs an atomic deploy every time, set [`deploy.cloudflare.mode`](../config.md#deploy-cloudflare-mode) to `'atomic'` in `void.config.ts`. Atomic deployments use [Cloudflare's default Durable Object update strategy](../../guide/durable-state.md#deploy-a-class-migration).

Use `--skip-migrations` when you run migrations separately or share a database with a preview. The code must work with the database's current schema. The next deploy without this flag applies pending migrations.

Keep migration files and schema validation in place. This option skips application and authentication SQL; Durable Object class migrations still run when publishing code. If a Void platform doesn't support the flag, upgrade it first.

Every deploy writes a JSONL log to `~/.void/logs/`, with the build's output in a `.build.log` file beside it. Void keeps the logs of the newest 100 deploys. A deploy shows one line for the build; a failed build prints its full output. Failures print the log path and relevant details. Use `--debug` or `VOID_DEPLOY_DEBUG=1` to show the build's output as it runs and mirror the log to stderr.

During a deploy, the CLI shows the current step (such as `3/5`) and elapsed time. The final summary includes a time for each step. On a Void platform, you also see the upload size.

From the second deploy of a project, the CLI estimates the remaining time using its last five successful deploys. It also shows the typical build time. Previews do not contribute to estimates or receive one. To reset the estimates, delete `~/.void/deploy-timings.json`.

Keep credentials out of build commands and register them as CI secrets so your CI provider can mask them in logs.

Platform resolution precedence:

1. `--platform <cloudflare|void>`
2. `platform` in `.void/project.json`
3. Void for projects initialized by an older SDK without a saved platform

Selecting Skip deployment setup stores `"platform": "none"`; a later `void deploy` stops with guidance until a platform override is provided.

For the Void platform, project resolution precedence is:

1. `--project <name>`
2. `VOID_PROJECT`
3. linked project in `.void/project.json`

If no project is linked and no override is provided, CLI prompts to link or create one. In CI (non-TTY), `void deploy` errors out instead — set `VOID_PROJECT` or pass `--project <slug>`.

To deploy to another connected Void platform for one invocation:

```sh
void connect second.example.com
VOID_API_URL=https://second.example.com void deploy --platform void --project my-app
```

`VOID_API_URL` selects the platform and `--project` selects its project. You must
name the project when overriding a different platform's saved link. Existing
project links and deployment preferences remain unchanged, even when the target
project is created. The same applies to `VOID_PROJECT` and to another project on
the current platform. A first deployment still links the project when no destination
is configured. See [Deploy to another Void platform](../../guide/deployment.md#deploy-to-another-void-platform).

### Asset count and CLI version {#asset-count-cli-version}

On a Void platform, a deployment with more than 5,000 static asset files needs void CLI 1.19.0 or later, which uploads files in bundles. An older CLI is refused before any upload with HTTP 426 and this body:

```json
{
  "error": "cli_outdated",
  "reason": "asset_segments_required",
  "message": "This deployment has 20000 assets. Deploying more than 5000 assets needs void CLI 1.19.0 or later, which uploads them in bundles. Upgrade with: npm i -g void@latest",
  "minVersion": "1.19.0",
  "clientVersion": "1.18.0"
}
```

The CLI prints `message` and exits nonzero. Upgrade with `npm i -g void@latest` and deploy again. Up to 5,000 files, older CLIs keep working.

### Security notice

On a platform with [security audits](../../guide/platform/administration/security-audits.md), the output includes the scan state and open urgent findings. Your deployment is already live. The audit notice leaves the exit code unchanged.

A signed-in developer sees titles and files. In CI or with reader access, the notice shows counts and finding IDs. To inspect the findings, run `void project security list --urgent`.

## `void deploy --platform cloudflare` {#void-deploy-platform-cloudflare}

Build and deploy to your Cloudflare account using `void.config.ts`:

```sh
void deploy --platform cloudflare
void deploy --platform cloudflare --require-email   # fail instead of deploying without email
```

Void signs you in through your browser when needed and saves the selected account. In CI, set `CLOUDFLARE_API_TOKEN` and, if the token can access several accounts, `CLOUDFLARE_ACCOUNT_ID`. If the account you want isn't offered, run `void cloudflare login` and sign in as a user who can access it. See [Deploy to your own Cloudflare account](../../integrations/cloudflare.md#deploy-to-your-own-cloudflare-account).

| Option or setting              | Cloudflare behavior                                                                                                     |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `--dir`, `--spa`               | Deploy static output through a small Worker and Workers Assets                                                          |
| `--skip-build`                 | Reuse existing static, SPA, or SSG output; unavailable for Worker apps                                                  |
| `--skip-migrations`            | Skip database migrations; existing PostgreSQL/MySQL Hyperdrive bindings do not require `DATABASE_URL` just to skip SQL  |
| `--project`                    | Unavailable; the Worker and account come from `void.config.ts` and `void.lock.json`                                     |
| Named environments             | Unavailable; use the top-level `cloudflare` config                                                                      |
| `CLOUDFLARE_WORKERS_SUBDOMAIN` | Your workers.dev subdomain, for when Void cannot read it from Cloudflare. It does not apply when `workers_dev` is false |
| `CF_ACCESS_READINESS_ORIGIN`   | Lets Access credentials reach the readiness check on a route or Custom Domain, for example `https://app.example.com`    |
| `--require-email`              | Fail instead of deploying without email when the email step cannot run, as in CI                                        |
| `DATABASE_URL`                 | Required in the deploy environment for PostgreSQL or MySQL provisioning and migrations                                  |

After `--skip-migrations`, direct Cloudflare deployment history shows the applied migration state as unknown. Rolling back code doesn't reverse database changes.

When using an API token, grant **Workers Admin** to create the Worker or **Workers Editor** to update it. See [Cloudflare CI credentials](../../integrations/cloudflare.md#deploying-from-ci) for zone and resource permissions. Commit `void.lock.json` after the first deploy before using other machines or CI. If the deploy creates `void.config.ts`, commit it and any `.gitignore` changes too.

Use `void secret put <NAME>` for production server values. Local `.env` values are never deployed. A redeploy keeps the secrets set on the live Worker and uploads every binding from your Cloudflare config. A redeploy that keeps secrets doesn't support `streaming_tail_consumers` or image URL transformations yet. Run `void db generate` and commit schema changes before deploying.

`observability`, `logpush`, and `tail_consumers` in your Cloudflare config are Worker-wide settings. Void applies them once the new version is live, and a deploy that rolls back restores the values the previous version recorded. Removing one from the config leaves the current value in place; set `tail_consumers: []` to detach tail consumers. Applying these settings needs `void cloudflare login` or a `CLOUDFLARE_API_TOKEN`. A Global API Key (`CLOUDFLARE_API_KEY`) can't apply them, so the deploy stops before uploading.

Sandbox requires [Workers Paid](https://dash.cloudflare.com/?to=/:account/workers/plans), Docker, and Containers access. API tokens need Account / Containers: Edit and Account / Cloudchamber: Edit.

For email, set `email.from` and run `void email setup --platform cloudflare` locally. Commit the lock file and pass `--require-email` in CI. See [Email setup](../../guide/email/domains.md#your-own-cloudflare-account).

For Access credentials, Hyperdrive permissions, readiness, and rollback, see [Cloudflare deployment](../../integrations/cloudflare.md#deploy-to-your-own-cloudflare-account).

[readiness-attempts]: ../config.md#deploy-cloudflare-readinessattempts

## `void deploy --platform cloudflare --preview <name>` {#void-deploy-preview}

Deploy a static site or SPA to a separate URL on its existing Worker. You can share the preview without changing production traffic, routes, or schedules:

```sh
void deploy --platform cloudflare --preview pr-64
```

Use the same `--dir` and `--spa` settings you use for production. To reuse build output, pass `--skip-build` or point `--dir` at the built site.

Before the first preview:

- Deploy the Worker to production once with `void deploy --platform cloudflare`. A preview never creates the Worker.
- Set the Worker name: `cloudflare.name` in `void.config.ts`, or `name` in `wrangler.jsonc`.
- Pin the account with `cloudflare.account_id` (`account_id` in `wrangler.jsonc`) or `CLOUDFLARE_ACCOUNT_ID`.
- Workers that serve only routes or custom domains need `preview_urls: true`.

Static previews have no access to the Worker’s bindings, variables, or secrets.

Use lowercase letters, digits and single hyphens, starting with a letter. `<name>-<worker>` must fit in 63 characters. Name previews after the pull request, such as `pr-64`.

Use `--json` in CI to get the preview URL:

```json
{
  "type": "preview",
  "workerName": "my-app",
  "previewName": "pr-64",
  "previewUrl": "https://pr-64-my-app.my-team.workers.dev",
  "deploymentId": "…",
  "deploymentUrl": "https://…-my-app.my-team.workers.dev"
}
```

Share `previewUrl` with reviewers. It stays the same for a given name and can take a few seconds to serve the latest deploy. Use `deploymentUrl` in the same CI job when available: it points directly to that deployment and can be `null`. On failure the command exits nonzero, writes the error to stderr, and leaves stdout empty.

Preview URLs are public. Protect them with [Cloudflare Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/) when needed. Workers Free allows 100 previews per Worker and Workers Paid 500; beyond that, Cloudflare deletes the one deployed to least recently.

Remove a preview with [`void project preview delete`](./project.md#void-project-preview-delete-name). See [Pull request previews](../../integrations/cloudflare.md#pull-request-previews) for a GitHub Actions workflow.

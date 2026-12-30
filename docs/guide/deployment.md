---
description: 'Deploy with void deploy. It builds your app, provisions resources, applies migrations, and publishes to Cloudflare or a team platform.'
outline: deep
---

# Deployment

`void deploy` builds your app, provisions resources, applies migrations, and deploys it. Compare [Deployment Target Features](../reference/deployment-target-features.md) to choose between your own Cloudflare account and a Void platform run by your team.

Open the URL that `void deploy` prints to try your app in production.

## Deploy to Cloudflare

Choose Cloudflare during `void init`, or connect later:

```sh
void connect --platform cloudflare
void deploy --platform cloudflare
```

Void opens your browser to sign in and asks which account to use. Later deploys use the saved target, so you can run `void deploy`.

Native apps work on Workers Free within its quotas. [Sandboxes](./sandboxes.md#requirements) require Workers Paid and Containers access. See the [Cloudflare guide](../integrations/cloudflare.md) for configuration, token permissions, and features with additional requirements.

If you generate assets for a Worker app, generate them during the Vite build so you can preview the same files you deploy. Direct deploys with the Cloudflare Vite plugin read the built Worker and assets from `.cloudflare/output/v1`. Configure the Worker's bindings in `void.config.ts`.

Static deploys upload files from the site's output directory. For fully static Void Pages apps, that directory is `dist/client`.

If you already have a Worker and a root `wrangler.jsonc` or `wrangler.json`, `void deploy` can link it and preserve its resources. See [Deploy an existing Worker](../integrations/cloudflare.md#deploy-an-existing-worker).

Void waits up to 30 minutes for uploads, migrations and SQL imports, and 10 minutes for other Cloudflare steps. A timeout names the step that was running. Check your network connection and [Cloudflare's status page](https://www.cloudflarestatus.com). Before retrying a write, check whether Cloudflare already applied it.

## Prepare your app

### Migrations

`void deploy` applies pending SQL files from `db/migrations/`. If it stops because your schema changed, generate the missing migration:

```sh
void db generate
```

Review and commit the SQL, then deploy again. To catch this before a deploy, [run `void db status` in CI](./database.md#migrations-in-ci). Rollback does not reverse database migrations. See [Database](./database.md) for the local workflow.

If you run migrations in a separate release step, or a preview shares your database, deploy without applying SQL migrations:

```sh
void deploy --skip-migrations
```

The app must work with the database's current schema. Both deployment destinations support this option, and the next deploy without it applies pending migrations. See [`--skip-migrations`](../reference/cli/deploy.md#void-deploy) for requirements and [`void db migrate`](../reference/cli/database.md#void-db-migrate) to apply migrations separately.

For D1, deploy saves a restore point before applying migrations and prints a [`void db restore`](../reference/cli/database.md#void-db-restore) command. If it can't save one, the deploy stops before it migrates. Use the command to recover from a bad migration, then fix the migration before deploying again. A restore discards writes made after that point; check that your deployed code works with the restored schema. See the command reference for the recovery steps and retention limits.

On a Void platform, migrations run once per deploy without the per-request CPU and subrequest limits: neither the plan's limits nor your `worker.limits.cpu_ms` apply to them. The readiness check and prerendering run under those limits, like requests. If the readiness check goes over one twice, the deploy fails and names the limit and where it was set. A page that goes over one is not prerendered, and the deploy warning gives the reason.

### Environment variables

Declare values in `env.ts` and set production server secrets with `void secret put`. Deploy never uploads your local `.env`. Supply public `VITE_*` values through the build environment. See [Environment Variables](./env-vars.md).

Keep the CLI and framework adapters on matching versions, and commit `void.config.ts` and `void.lock.json` when generated.

### Worker minification

If your app looks up a class by its name, you may need to preserve the exact name in production. Void normally minifies the Worker bundle for a native server app, keeping legal comments and most function and class names. To turn off minification for the Worker, set `minify: false` on its Vite environment.

```ts
import { defineConfig } from 'vite';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [voidPlugin()],
  environments: {
    void_worker: { build: { minify: false } },
  },
});
```

If a Vite plugin overrides minification late, set `build.rolldownOptions.output.minify` for `void_worker` or set `minify` in the plugin's `outputOptions` hook. Use `false` to disable minification or `true` for standard minification.

For React Router, TanStack Start, or vinext, apply the same setting to `ssr` instead of `void_worker`. For vinext App Router, set it on both `ssr` and `rsc`. These builds also preserve most names by default.

If only a server environment selects `minify: 'esbuild'`, Void warns and uses Oxc for that environment. To select Oxc explicitly, set `minify: 'oxc'` there.

### Worker source maps

If your Worker throws, [Workers Logs](https://developers.cloudflare.com/workers/observability/source-maps/) can point you to the original file and line. Void uploads source maps with the Worker and leaves out the source text (`sourcesContent`) by default.

If you send the maps to your own error tracker and want it to show source code, keep the text in the maps:

```ts
import { defineConfig } from 'vite';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [voidPlugin()],
  environments: {
    void_worker: {
      build: { rolldownOptions: { output: { sourcemapExcludeSources: false } } },
    },
  },
});
```

To deploy without source maps, set `build: { sourcemap: false }` there instead. As with minification, use `ssr` for React Router, TanStack Start, or vinext, and both `ssr` and `rsc` for vinext App Router.

A Void platform uses the original files for [security scans](./platform/administration/security-audits.md). The build saves them beside the Worker output, for example in `dist/ssr.original-sources.json`. Direct Cloudflare deploys leave that file out of the upload.

On a Void platform, explicitly setting `sourcemapExcludeSources: false` includes the text in both the map and the separate file. Both copies count toward the scan size limit. Set it to `true` to omit original sources entirely and scan the bundled code.

## Deploy from GitHub {#github}

Generate a workflow for your saved target and package manager:

```sh
void init --github
```

On each push, the pnpm workflow uses the version declared in the checked-out `package.json`. Without a pin, it uses `PNPM_FALLBACK`: the major version that installed the project, or `latest` if it has not been installed yet.

For Cloudflare, add `CLOUDFLARE_API_TOKEN` to your repository secrets. The token needs access to the account and products your app uses. PostgreSQL and MySQL apps also need `DATABASE_URL`.

Follow the [Cloudflare CI setup](../integrations/cloudflare.md#deploying-from-ci) for Worker preview URLs and Cloudflare Access credentials.

### Team platform CI

For a Void Platform, use your own workflow with a [project deploy token](./platform/installation/first-deployment.md#deploy-from-ci). Set `VOID_TOKEN`, `VOID_API_URL`, and the project slug, then connect in each fresh CI environment:

```sh
void connect "$VOID_API_URL" --no-login
void deploy --platform void --project "$VOID_PROJECT"
```

Platforms with the optional GitHub Actions integration use short-lived OIDC credentials. Authorize the repository with `void github connect <project> --repo <owner/repo> --executor github_actions`, set the repository's `VOID_API_URL`, and keep `permissions: id-token: write` in the generated workflow.

If your platform supports managed GitHub builds, the GitHub App can deploy on push without a workflow file. See [GitHub commands](../reference/cli/github.md#github) to install the App and connect your repository.

If CI runs typechecking before deploy, run `void prepare` after installing dependencies to generate the `.void/` types.

## Deploy to a team platform

If you’re setting up a platform, use the [Void browser installer](./self-hosted-platform.md#two-ways-to-install) with Cloudflare Access or [install with the CLI](./platform/installation/cli.md).

If your team already has a platform, use the API URL from your administrator. In a new or unlinked app:

```sh
void connect platform.example.com
void deploy --platform void --project my-app
```

Sign in and confirm project creation when asked. To use an existing project, run `void project link`. Later deploys use the saved destination.

A deployment can include up to 100,000 static asset files, the limit Cloudflare sets per Worker version on Workers for Platforms. Older platforms allow 5,000; [upgrade the platform](../reference/cli/platform-installation.md#lifecycle-commands) to raise it.

Deploy uploads only the files the platform doesn't already have, packed into bundles of up to 8 MiB. A larger file is a bundle of its own. The first deploy after the platform is upgraded to bundles may upload a large project's files once more. If a file in the output changes while the deploy is uploading, the deploy stops. Run `void deploy` again once nothing is writing to the output directory.

A deployment with more than 5,000 static asset files needs void CLI 1.19.0 or later, the first release that uploads bundles. An older CLI uploads one file at a time, which takes too long at that size, so the platform stops the deploy before uploading anything and asks you to upgrade with `npm i -g void@latest`. Older CLIs can still deploy up to 5,000 files.

The platform checks that a new Worker starts before switching traffic when its deployment manifest declares a readiness endpoint. Void records this capability alongside the built Worker, including when Vite manifest generation is disabled. Framework Workers wrapped by the CLI for jobs, queues, or migrations also declare it. Older or custom artifacts can still deploy without this metadata. Pending migrations always require a successful readiness check. If startup fails because a required secret is missing, check `void secret list`, then deploy again.

Project owners can [share access](./project-collaboration.md).

### Deploy to another Void platform

For a single deployment to a different platform, connect and name its project:

```sh
void connect second.example.com
VOID_API_URL=https://second.example.com void deploy --platform void --project my-app
```

This keeps your saved destination. Each platform has its own projects, secrets, and data. See the [CLI reference](../reference/cli/deploy.md) for target selection and other flags.

## Logs and rollback

Inspect your deployment, read runtime logs, or select a previous deployment:

```sh
void project status
void project logs
void project rollback
```

Cloudflare logs use a live tail; team platforms retain log history. Before rolling back, check that the earlier code works with your current database schema. See [Project commands](../reference/cli/project.md).

## Other runtimes

Build a standalone server for [Node.js, Bun, or Deno](../integrations/nodejs-bun-deno.md) using the `target` setting. Deploy `dist/ssr` and `dist/client` together using your own hosting. Cloudflare bindings such as D1, KV, R2, and Workers AI are unavailable on these targets.

To run your Worker without deploying it to Cloudflare, see the experimental [workerd](../integrations/workerd.md) target.

## Usage and execution limit pages

Team platforms return a structured HTTP 429 to API and Pages action requests when an app exceeds its request or CPU allowance. Browser requests get an error page.

To customize it, add `public/usage-limit.html` for request limits or `public/execution-limit.html` for execution limits. Use standalone HTML with inline CSS and data-URL images. Scripts, external assets, and form submissions are disabled. Missing custom pages use the built-in page.

Responses are not cached. A streaming response that has already started cannot be replaced with an error page; handle stream failures in your UI.

---
description: 'Deploy to Cloudflare Workers. Void detects the resources your app uses, creates bindings, and publishes the Worker.'
outline: deep
---

# Cloudflare

Void runs on Cloudflare Workers. It detects the resources your app uses, creates bindings, and deploys to your account.

## Bindings

In Void routes and middleware, use `c.env`:

```ts
// routes/api/users.ts
import { defineHandler } from 'void';

export const GET = defineHandler(async (c) => {
  const { results } = await c.env.DB.prepare('SELECT * FROM users').all();
  return c.json({ users: results });
});
```

TanStack Start and React Router can import bindings from `cloudflare:workers`:

```ts
import { env } from 'cloudflare:workers';

const { results } = await env.DB.prepare('SELECT * FROM users').all();
```

Other frameworks use their own binding access. Follow your [framework's setup guide](./frameworks/overview.md).

### TypeScript setup

Add `void/env` to your TypeScript types:

```json
{
  "compilerOptions": {
    "types": ["void/env"]
  }
}
```

This provides binding and Workers runtime types. For custom bindings in `void.config.ts`, run `void prepare` or start the dev server or build to type them on `c.env`. See [Custom Binding Types](../guide/type-safety.md#custom-binding-types) for RPC methods on service and Durable Object bindings.

### Available bindings

| Binding          | Resource        | Use in your app                   |
| ---------------- | --------------- | --------------------------------- |
| `DB`             | D1              | `c.env.DB` or `void/db`           |
| `KV`             | KV              | `c.env.KV` or `void/kv`           |
| `STORAGE`        | R2              | `c.env.STORAGE` or `void/storage` |
| `AI`             | Workers AI      | `c.env.AI` or `void/ai`           |
| `ASSETS`         | Static assets   | `c.env.ASSETS.fetch(request)`     |
| `QUEUE_*`        | Queues          | `defineQueue()` or `void/queues`  |
| Filename-derived | Durable Objects | A module in `durable-objects/`    |

Use [binding configuration](../reference/resource-inference.md#explicit-binding-overrides) when you need to enable, disable, or rename an inferred binding.

## Cloudflare Configuration

Define Worker settings in `void.config.ts`:

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  worker: {
    compatibility_date: '2026-02-24',
    compatibility_flags: ['nodejs_compat'],
  },
  cloudflare: {
    name: 'my-app',
    services: [{ binding: 'API', service: 'my-api-worker' }],
  },
});
```

Put binding arrays, resource IDs, routes, and service bindings under `cloudflare`. Void preserves your configured bindings and adds missing inferred resources. The `worker` field takes precedence for compatibility settings and variables. See [Configuration](../reference/config.md).

Commit `void.lock.json` when Void records resource IDs or Durable Object migrations. Keep generated Cloudflare config out of Git. Frameworks that require an adapter config path use `.void-wrangler.jsonc`; their setup guides show the required options.

Declare environment variables in `env.ts`, put local values in `.env`, and set production server values with `void secret put`. See [Environment Variables](../guide/env-vars.md).

## Deploy to your own Cloudflare account

Choose Cloudflare during `void init`, then deploy:

```sh
void deploy
```

Void opens your browser to sign in and asks which account to use when you have several. If the browser doesn't open, follow the link and confirm the code printed in the terminal.

To set up deployment later, run `void connect --platform cloudflare`. To select Cloudflare for one deploy, run:

```sh
void deploy --platform cloudflare
```

Use `void cloudflare login`, `status`, and `logout` to manage your session.

### Deploy an existing Worker

For an existing Void app deployed directly to Cloudflare, keep its root `wrangler.jsonc` or `wrangler.json` and run:

```sh
void deploy
```

If no destination is selected, Void offers to link the existing Worker. Accept to sign in and deploy. Void migrates the configuration to `void.config.ts` and `void.lock.json`, preserving bindings, variables, secrets, routes, and schedules. Commit both files.

Keep the first deployment focused on the existing app. Add resources, auth, migrations, or other runtime features after linking. If the Worker has a newer inactive upload, activate or remove it in Cloudflare before retrying.

Readiness checks need either an existing [version metadata binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/version-metadata/) or access to [Version URLs](https://developers.cloudflare.com/workers/versions-and-deployments/version-urls/). Void stops before activation if neither is available.

Prerendered pages can require a new ISR cache. Void asks whether to enable it and saves the choice as `routing.isr`. Choose `false` to render those pages on each request instead. In CI, set that choice before deploying. Existing caches retain their IDs.

If linking reports a missing binding, use the existing Worker's binding name and resource ID in `cloudflare` and `inference.bindings`. Keep `.void/cloudflare-link.json` when retrying.

Before changing dashboard-managed triggers or visibility later, add the current `routes`, `workers_dev`, and `preview_urls` to your config. Convert `wrangler.toml` to JSON/JSONC before linking. Named environments need separate Void project configs.

### What happens during deploy

Void creates missing resources, builds the app, checks secrets and migrations, uploads the Worker, verifies readiness, and updates traffic and triggers. Resource IDs are saved in `void.lock.json`.

A failed build or validation can leave provisioned resources in your account. Run the first deploy from one machine at a time, then commit the lock file before deploying from other machines or CI.

Apps using email need `email.from` in `void.config.ts`. Void reviews the domain's setup before building and asks before changing it. See [Email](../guide/email/domains.md#your-own-cloudflare-account).

### Deploying from CI

Set these CI secrets and variables as needed:

| Name                                             | When needed                                                                                                                                                                                                                           |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CLOUDFLARE_API_TOKEN`                           | Required. Workers Admin for the first deploy, or Workers Editor to deploy to an existing Worker.                                                                                                                                      |
| `CLOUDFLARE_ACCOUNT_ID`                          | When the token can access several accounts.                                                                                                                                                                                           |
| `DATABASE_URL`                                   | PostgreSQL and MySQL provisioning and migrations.                                                                                                                                                                                     |
| `CLOUDFLARE_WORKERS_SUBDOMAIN`                   | When workers.dev is enabled, the version has no preview URL, and Void cannot look up the account subdomain. Use `my-team` or `my-team.workers.dev`. An account subdomain does not create a readiness URL when `workers_dev` is false. |
| `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` | When Cloudflare Access protects the readiness URL.                                                                                                                                                                                    |
| `CF_ACCESS_READINESS_ORIGIN`                     | When Access protects a route or Custom Domain and `workers_dev` is `false`. See [Cloudflare Access](#cloudflare-access).                                                                                                              |

Grant **Workers → Admin** for the account when Void creates the Worker. For subsequent deploys, **Workers → Editor** is enough for the Worker itself. Add **Workers Routes Write** for each zone where the deploy adds, updates, or removes a route or Custom Domain. Grant access to any resources Void reads or provisions, such as D1 or KV. See [Cloudflare Workers roles and permissions](https://developers.cloudflare.com/workers/authorization/workers/).

For email, run `void email setup --platform cloudflare` locally, commit `void.lock.json`, and pass `--require-email` in CI. The token also needs Zone Read and Email Sending Edit. Apps with `email/` handlers also need Zone Settings Edit, Email Routing Rules Edit, and Email Routing Account Rules Read.

To run [`void project analytics`](../guide/analytics.md#direct-cloudflare-deploys) with an API token, the token needs **Zone → Analytics → Read** and **Zone → Zone → Read** for the app's zones.

#### Cloudflare Access

For local deployment to an Access-protected Worker, you can use a short-lived user session:

```sh
export CF_ACCESS_TOKEN="$(cloudflared access token --app=https://<worker>.<account>.workers.dev)"
```

Void uses Access credentials for readiness checks without saving them. If checks are denied, the deployment fails. A first-deploy bootstrap can already be active behind Access when this happens.

By default, Void sends Access credentials only to `workers.dev` URLs. If `workers_dev` is `false`, Void can check readiness through your first route or Custom Domain. To send the credentials there, set `CF_ACCESS_READINESS_ORIGIN` to that hostname's origin:

```sh
export CF_ACCESS_READINESS_ORIGIN="https://app.example.com"
```

Set this variable in the shell or CI environment running `void deploy`. Use an exact HTTPS origin for a hostname you control that serves this Worker; Void sends your Access credentials there.

### Pull request previews

Give each pull request a stable preview URL. Deploy to the same name after each push; delete it when the pull request closes:

```sh
void deploy --platform cloudflare --preview pr-64 --json        # create or update
void project preview delete pr-64 --platform cloudflare         # remove
```

Deploy the app to production once, then configure the [Worker name and account](../reference/cli/deploy.md#void-deploy-preview) in CI. The token needs **Workers Scripts: Edit**, plus access to the D1, Workers KV, and R2 resources a full-stack app uses, and can also deploy production. Only run the preview job for trusted code; the workflow below skips fork and Dependabot pull requests.

For example, this pnpm workflow posts the URL on the pull request:

```yaml
name: Preview
on:
  pull_request:
    types: [opened, synchronize, reopened, closed]
permissions:
  contents: read
  pull-requests: write
concurrency:
  group: ${{ github.workflow }}-pr-${{ github.event.pull_request.number }}
  # A new push cancels an older preview deploy; cleanup waits for it instead.
  cancel-in-progress: ${{ github.event.action != 'closed' }}
jobs:
  deploy:
    # Fork and Dependabot pull requests get no repository secrets.
    if: >-
      github.event.action != 'closed' &&
      github.event.pull_request.head.repo.full_name == github.repository &&
      github.actor != 'dependabot[bot]'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
      - uses: pnpm/action-setup@v6
      - uses: actions/setup-node@v6
        with: { node-version: lts/*, check-latest: true, cache: pnpm }
      - run: pnpm install --frozen-lockfile
      - id: preview
        env:
          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
          PREVIEW: pr-${{ github.event.pull_request.number }}
        run: |
          pnpm exec void deploy --platform cloudflare --preview "$PREVIEW" --json > preview.json
          url=$(jq -er .previewUrl preview.json)
          echo "url=$url" >> "$GITHUB_OUTPUT"
      # The preview URL never changes for a pull request, so comment once.
      - env:
          GH_TOKEN: ${{ github.token }}
          PR: ${{ github.event.pull_request.number }}
          URL: ${{ steps.preview.outputs.url }}
        run: |
          if ! gh pr view "$PR" --json comments --jq '.comments[].body' | grep -qF "$URL"; then
            gh pr comment "$PR" --body "Preview: $URL"
          fi
  cleanup:
    if: >-
      github.event.action == 'closed' &&
      github.event.pull_request.head.repo.full_name == github.repository &&
      github.actor != 'dependabot[bot]'
    runs-on: ubuntu-latest
    steps:
      # Trusted base-branch code; it still exists after the pull request closes.
      - uses: actions/checkout@v6
        with:
          ref: ${{ github.event.pull_request.base.ref }}
      - uses: pnpm/action-setup@v6
      - uses: actions/setup-node@v6
        with: { node-version: lts/*, check-latest: true, cache: pnpm }
      - run: pnpm install --frozen-lockfile
      - env:
          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
          PREVIEW: pr-${{ github.event.pull_request.number }}
        run: pnpm exec void project preview delete "$PREVIEW" --platform cloudflare
```

Add the same `--dir` and `--spa` flags as your production deploy. Using npm, Yarn or Bun? Use the setup steps that `void init --github` writes. If `package.json` sets no pnpm version, copy both pnpm setup steps from the workflow that `void init --github` generates. For a static site or SPA built by an earlier job, download its output and add `--skip-build`. Set the [preview secrets](#preview-resources-and-secrets) a full-stack app needs before its first preview. Preview URLs are public; see [`void deploy --preview`](../reference/cli/deploy.md#void-deploy-preview) for the JSON output, naming rules and limits.

### Preview resources and secrets

Full-stack previews of a Worker share one set of resources, named after the Worker: `<worker>-db-preview`, `<worker>-kv-preview`, `<worker>-isr-cache-preview`, and `<worker>-storage-preview`. Void creates the ones your app uses on the first preview deploy and applies migrations to the preview database. Deleting a preview keeps them.

Previews are served only at their preview URLs, and they run no Cron Triggers, inbound email, or production Tail Workers. Framework apps and apps using Queues, Workflows, Sandbox, PostgreSQL, or MySQL can't deploy previews yet.

Previews send no email unless you add a `send_email` binding under `cloudflare.previews`. They can't share rate limit counters with production: give each rate limit in `cloudflare.previews` its own `namespace_id`.

For other resource bindings, add preview resources under `cloudflare.previews`. Other settings there override production values, and a binding entry replaces the production binding with the same name. Service bindings and Durable Objects of other Workers keep calling production unless you replace them:

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  cloudflare: {
    vectorize: [{ binding: 'SEARCH', index_name: 'docs' }],
    services: [{ binding: 'BILLING', service: 'billing' }],
    previews: {
      vectorize: [{ binding: 'SEARCH', index_name: 'docs-preview' }],
      services: [{ binding: 'BILLING', service: 'billing-staging' }],
      vars: { API_ORIGIN: 'https://staging.example.com' },
    },
  },
});
```

Previews don't receive production secrets. Void generates `BETTER_AUTH_SECRET` for them; set other required secrets with `--preview`. New previews start with these secrets. Existing previews keep theirs until you update them with `--name`:

```sh
void secret put STRIPE_SECRET_KEY --preview                # new previews
void secret put STRIPE_SECRET_KEY --preview --name pr-64   # also the preview pr-64
```

To undo preview migrations, restore the preview database with the bookmark the deploy prints: `void db restore --preview --bookmark=<bookmark>`.

### Deploying with Workers Builds {#workers-builds}

[Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/) runs `void deploy` on every push to your production branch. In the Cloudflare dashboard, go to **Workers & Pages**, then create a Worker from your repository or open an existing Worker and connect it under **Settings** > **Build**. Use these build settings:

| Setting        | Value                                             |
| -------------- | ------------------------------------------------- |
| Build command  | Leave empty. `void deploy` builds the app.        |
| Deploy command | `npx void deploy --platform cloudflare`           |
| Root directory | The app folder, if it is not the repository root. |

The Worker name in Workers Builds must match the name Void deploys: `cloudflare.name` in `void.config.ts` or `void.lock.json`, or your `package.json` name. If `void.config.ts` or `void.lock.json` sets `cloudflare.account_id`, it must be the account that runs the build. Void stops before building when either differs and names the setting to change. For a repository with several Void apps, connect the repository to each app's Worker and set each Worker's root directory to that app's folder.

In Workers Builds, Void deploys without prompts or a browser sign-in. It uses the build's API token and account. After a successful deploy, Workers Builds links the build to the Worker version it deployed, and the version message records the commit and branch.

When you create a Worker from your repository, Cloudflare first deploys a placeholder Worker. The first build with Void replaces it. To connect an existing Worker that Void has not deployed, first add its current `routes`, `workers_dev`, and `preview_urls` to `cloudflare` in `void.config.ts`. Otherwise Void stops before it runs migrations or deploys, so the Worker keeps its routes and visibility.

#### API token permissions

The API token that Workers Builds creates includes the permissions most Void apps need, such as D1, Queues, Hyperdrive, Workers KV Storage, and Workers R2 Storage. For apps that use [email](../guide/email/domains.md#your-own-cloudflare-account), add **Zone Read** and **Email Sending Edit**. Apps with `email/` handlers also need **Zone Settings Edit**, **Email Routing Rules Edit**, and **Email Routing Account Rules Read**.

A token keeps its permissions when Workers Builds changes the permissions of new tokens. If you connected your Worker to Workers Builds earlier, or chose your own token, add the permissions your app needs:

| Your app uses                       | Permission      |
| ----------------------------------- | --------------- |
| `db/` with D1, the default database | D1 Edit         |
| Queues                              | Queues Edit     |
| PostgreSQL or MySQL via Hyperdrive  | Hyperdrive Edit |

Edit the token in **My Profile** > **API Tokens**, or choose a different token in your Worker under **Settings** > **Build** > **API token**. Before building, Void checks that the token can access the D1, Queues, Hyperdrive, Workers KV, and R2 resources the deploy uses, and names any missing permission.

To deploy with another token, add a build secret named `CLOUDFLARE_API_TOKEN` under **Settings** > **Build** > **Build variables and secrets**. It replaces the build's token, and must have access to the account that owns the Worker.

#### Variables and branches

Add `DATABASE_URL` and public `VITE_*` values under **Settings** > **Build** > **Build variables and secrets**. Set server secrets with `void secret put`; they persist across deploys.

Commit `void.lock.json` when it changes locally. Workers Builds does not save files changed during a build, so on later builds Void finds the resources it created by name.

Email setup asks for confirmation, which a build cannot give. For an app that uses [email](../guide/email/domains.md#your-own-cloudflare-account), run `void email setup --platform cloudflare` once in your terminal and commit `void.lock.json`. Otherwise Void deploys without email. To fail the build instead, add `--require-email` to the deploy command.

Use `npx void deploy --platform cloudflare` only as the production deploy command. Without `--preview`, `void deploy` deploys to production, so running it for another branch would replace your production Worker. Void does not support Workers Builds preview builds yet: clear **Enable Preview Builds** under **Settings** > **Build** > **Branch control**.

### Databases and secrets

For PostgreSQL and MySQL, supply `DATABASE_URL` to the deploy process. Void uses it for Hyperdrive and migrations without writing it to config. MySQL schema changes can partially apply before an error; see [failed MySQL migrations](../guide/database/mysql.md#failed-migrations).

Creating Hyperdrive requires an API token with Hyperdrive edit permission. Alternatively, create it in Cloudflare and add its ID to `cloudflare.hyperdrive`; an existing binding works with browser login.

Run `void db generate` and commit migrations before deploying schema changes. This includes Better Auth tables. Custom D1 migration directories, tables, and patterns are supported; deploy stops if the files to apply differ from the validated history.

Set production server values with `void secret put <NAME>`. Void preserves existing remote secrets and creates `BETTER_AUTH_SECRET` when an auth app needs one. Local `.env` values are never deployed.

### Readiness and rollback

Void checks an uploaded version before sending it traffic. If the Worker has no public URL, because workers.dev is off and no route or Custom Domain is configured, Void activates it without a readiness check.

If readiness or trigger updates fail, Void restores the previous deployment. If trigger updates fail and the previous triggers can't be restored, such as after another tool's deployment or from an empty draft, the new version stays live. The error names the version serving traffic.

Finish or cancel gradual rollouts in Cloudflare before deploying through Void.

If you add, rename, or remove a Workflow or Durable Object class, Cloudflare may ask you to deploy the existing Worker atomically. Review the class changes, then run the deploy again with `--atomic`.

```sh
void deploy --platform cloudflare --atomic
```

To use this on every deploy, set `deploy: { cloudflare: { mode: 'atomic' } }`. Atomic deployment sends traffic to the new version before its readiness check. Durable Object class migrations cannot be rolled back across their migration boundary.

A new Worker may need an active first deployment before readiness can be checked. Keep `.void/cloudflare-candidate.json` if a staged upload fails so you can retry from the same checkout.

Inspect or restore versions with:

```sh
void project status
void project rollback [version]
```

Void restores recorded triggers along with the code. Versions without a complete trigger snapshot keep current routes and schedules. Database recovery is separate: use [`void db restore`](../reference/cli/database.md#void-db-restore) to undo D1 migrations.

#### Clear a deployment with a candidate at 0%

If `void deploy` reports two versions, one at 100% and one at 0%, the live version is still serving all traffic. To clear the unused candidate before retrying, check the deployment in Cloudflare.

1. Pause other deploys and let any in progress finish. In the Cloudflare dashboard, select the account and Worker named in the error, then open **Deployments**.
2. Confirm **Active Deployment** still shows the exact versions and percentages Void reported. Continue only if the 0% version is unused, including by version overrides.
3. Select **Rollback** on the live version. [Cloudflare's split deployment rollback guide](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/#rolling-back-from-a-split-deployment)

Retry when **Active Deployment** lists only the live version. If Void still reports the pair, wait and retry.

Cloudflare can reject a rollback after a secret change (error `10220`).

A newer inactive upload can still block a first link or a static deploy that inherits secrets after rollback. If Void reports a version-history or secret inheritance error, inspect the active and latest Worker versions in Cloudflare before retrying.

#### Scope and limitations

Void deploys native apps, static sites, SPAs, supported SSGs, and Cloudflare builds from TanStack Start, React Router, SvelteKit, Nuxt, Analog, and Astro. The vinext adapters are experimental.

- Native apps support Void routing rules. Framework apps on the direct target must configure redirects, rewrites, fallbacks, and headers through their framework or Worker.
- `--skip-build` works for existing static output. Worker apps require a fresh build.
- `--preview` works for native apps, static sites, and SPAs. See [Preview resources and secrets](#preview-resources-and-secrets) for unsupported features.
- Named Cloudflare environments aren't supported. Use a separate Void project config for each target.
- Sandbox requires Workers Paid and Docker. See [Sandbox requirements](../guide/sandboxes.md#deployment) for plan and token permissions.
- Email to arbitrary recipients, and all sending from apps without `email/` handlers, requires Workers Paid. Apps with handlers keep inbound mail and verified recipients on Workers Free. See [Email](../guide/email/domains.md#your-own-cloudflare-account).
- Node.js, Bun, and Deno use their [own deployment path](./nodejs-bun-deno.md).

Commit Durable Object migration history in `void.lock.json`. Do not delete or reorder deployed steps.

### Managing the deployed app

`void secret`, `void domain`, `void project status|list|logs|rollback`, `void project preview delete`, and remote `void db` commands use the selected account and Worker. Logs are a live tail.

Custom domain commands update routes immediately. If a first deployment times out while DNS or TLS is propagating, check the domain in Cloudflare and retry once `/__void/ready` is reachable.

`void project delete` does not remove Cloudflare resources. Review ownership and remove them in Cloudflare.

### Local development

Local D1, KV, and R2 bindings use local data. Your production resource IDs are used during deployment.

Workers AI runs remotely after you connect to Cloudflare, so development calls consume your account's allowance. Remote bindings in development and preview use your `void cloudflare login` session, or `CLOUDFLARE_API_TOKEN` when it is set.

### AI on your Cloudflare account {#ai-self-host}

`ai.run()`, `ai.stream()`, and `ai.image()` use your Workers AI binding. For provider models, configure your AI Gateway and store the provider key as a Worker secret:

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  ai: { gateway: 'my-gateway' },
});
```

```sh
void secret put OPENAI_API_KEY
```

`ai.provider('openai').fetch(...)` then uses that gateway and key. See the [AI guide](../guide/ai.md) for examples. Use [AI Gateway analytics](https://developers.cloudflare.com/ai-gateway/) to inspect account usage.

### ISR on your Cloudflare account {#isr-self-host}

Configure [revalidation](../guide/edge/revalidation.md) globally, per path, or per page. Void provisions the cache automatically.

`revalidate()` clears shared storage and the current data center's edge cache. Other data centers can serve cached responses until their cache lifetime expires. Pages data requests in a data center that hasn't rendered the HTML are generated live.

Each new version of the Worker starts with a fresh cache: every deploy, and every secret change with `void secret put` or `void secret sync`.

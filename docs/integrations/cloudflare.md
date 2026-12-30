---
description: 'Deploy to Cloudflare Workers. Void detects the resources your app uses, creates bindings, and publishes the Worker.'
outline: deep
---

# Cloudflare

Void runs on Cloudflare Workers. It detects the resources your app uses, creates bindings, and deploys to your account.

For a shared deployment environment, use the [Void browser installer](../guide/self-hosted-platform.md#two-ways-to-install) to set up a team platform. Teammates [connect to the platform](../guide/deployment.md#deploy-to-a-team-platform) with their own logins.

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

This adds types for your bindings and for the `cloudflare:workers` module. To name one of Cloudflare's types, such as `D1Database`, [import it from `void/cloudflare`](../guide/type-safety.md#cloudflare-types). For custom bindings in `void.config.ts`, run `void prepare` or start the dev server or build to type them on `c.env`. See [Custom Binding Types](../guide/type-safety.md#custom-binding-types) for RPC methods on service and Durable Object bindings.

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

## Keep your Worker entrypoint

You can deploy an existing module Worker to your own Cloudflare account and keep its router. Set `cloudflare.main` to the file that exports your default handler object with `fetch`. Void keeps the object's other handlers, including `scheduled`, and re-exports named classes for Durable Objects and RPC.

Use this setup when there is no detected framework or Void backend, including Void Auth. Keep redirects, rewrites, headers and HTTPS enforcement in the Worker or its Cloudflare zone. Declare existing queue producers and consumers separately under `cloudflare.queues`. If your app already uses files like `src/env.ts` or `src/routes/` for its own purposes, point `sourceDir` at a separate directory for Void conventions.

```ts
// void.config.ts
import { defineConfig } from 'void/config';

export default defineConfig({
  sourceDir: 'server',
  cloudflare: {
    name: 'my-worker',
    main: 'src/index.ts',
    version_metadata: { binding: 'VERSION' },
    compatibility_date: '2026-02-24',
  },
  inference: { build: 'vp build --config vite.worker.ts' },
});
```

Copy your existing Worker settings into `cloudflare`, including bindings, routes, schedules and the full Durable Object migration history. For an existing Worker, explicitly set `routes`, `workers_dev` and `preview_urls` to their current values so Void can preserve traffic on the first deploy. Use `routes: []` if the Worker has no routes. Keep a single source of configuration.

If you supply a container image, keep the step that supplies its digest before deploying. If your own SQLite Durable Object starts a sandbox with Cloudflare's managed image, omit `images` from its `cloudflare.containers` entry. Set `scheduling_policy: 'durable_object'` and link the container through either `class_name` or the Durable Object's `exports` entry. Void includes the link in the build output without running Docker. Run `cf deploy --prebuilt` after building to provision a new sandbox before uploading individual versions.

```ts
// vite.worker.ts
import { voidPlugin } from 'void';

export default { plugins: [voidPlugin()] };
```

Your Worker can import helpers such as [`beginRequest()`](../reference/api/handlers.md#beginrequest-fn) and [`waitUntil()`](../reference/api/handlers.md#waituntil-promise) from `void`, also in its Durable Object classes. `beginRequest()` needs the `nodejs_als` or `nodejs_compat` compatibility flag. From compatibility date 2026-08-04, `nodejs_compat` is on by default. Workers in [`auxiliaryWorkers`](../reference/api/plugin.md) can use the helpers too, each with its own flags.

Run your existing frontend build first if your Worker imports its output. Void uploads files matched by `Text` and `Data` rules as separate Worker modules. Imports still return strings and ArrayBuffers, even when a `Text` rule matches a JavaScript file. You can still use the `ASSETS` name for your own binding, such as an R2 bucket.

For a separate frontend build, point `cloudflare.assets.directory` at its output and give the static assets a binding such as `UI_ASSETS`. Keep that directory separate from the Worker's build output. Build the frontend before running `void deploy`. With a standalone Worker, Void uses the prebuilt directory as Vite's `publicDir`. If you set `publicDir` or Vite builds a client entry, Vite controls the client build. If the built directory is empty, check your build command and `.assetsignore`.

When preparing a Cloudflare Worker deployment with `cf`, Void shows the uncompressed sizes of Worker JavaScript, other modules and static assets separately. The Worker totals exclude source maps. Measure runtime memory separately.

Your Worker handles every request, including the deployment check. Register `GET /__void/ready` behind your usual access checks. For example, in a Hono app, add this route after your authentication middleware and before any catch-all route.

```ts
app.get('/__void/ready', (c) =>
  c.json({ ready: true, versionId: c.env.VERSION.id }, 200, { 'Cache-Control': 'no-store' }),
);
```

Run `void deploy --platform cloudflare` with the explicit configuration above. The [interactive linking flow](#deploy-an-existing-worker) has separate restrictions for existing resources. If you use [Cloudflare Access](#cloudflare-access), the readiness request needs an identity your Worker accepts. Keep your application smoke tests to verify the routes and bindings your users rely on.

## Named Worker exports

To let another Worker call your app over RPC, export a class from `worker.exports.ts` in your app's source directory (the project root by default).

```ts
// worker.exports.ts
import { WorkerEntrypoint } from 'cloudflare:workers';

export class Greeting extends WorkerEntrypoint {
  hello(name: string) {
    return `Hello, ${name}`;
  }
}
```

In the calling Worker, set the service binding's `entrypoint` to `Greeting`. With a binding named `WELCOME`, calling `await env.WELCOME.hello('Void')` returns `Hello, Void`.

You can also re-export a class by name, for example `export { Greeting } from './greeting'`. List each name explicitly so Void can detect conflicts with generated classes. Void owns the default export and handles requests and scheduled events. The file also accepts `.mts`, `.js` and `.mjs`.

This convention applies to Void's own Cloudflare Worker. Framework adapters use their own entry files. Exporting a class alone creates no binding or migration. For automatic provisioning, use [native Durable Object classes](../guide/durable-state.md#native-durable-object-classes).

## Deploy to your own Cloudflare account

Choose Cloudflare during `void init`, then deploy:

```sh
void deploy
```

Void opens your browser to sign in and asks which account to use when you have several. If the browser doesn't open, follow the link and confirm the code printed in the terminal.

The account list shows only the accounts the signed-in Cloudflare user can access. To use an account that isn't listed, run `void cloudflare login` and sign in as a user who can access it. When `CLOUDFLARE_API_TOKEN` is set, the list is the accounts that token can access instead, so use a token for the account you want. In CI, set `CLOUDFLARE_ACCOUNT_ID` with a `CLOUDFLARE_API_TOKEN` for that account.

Void saves the account you pick and later deploys reuse it, even after you sign in as another user. To switch accounts, set `cloudflare.account_id` in `void.config.ts` (or `account_id` in `wrangler.jsonc`) to the new account's ID, then deploy again. `void cloudflare status` lists the accounts you can access with their IDs.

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

Void checks that every required secret is set, creates missing resources, builds the app, checks migrations and secrets again, applies migrations, uploads the Worker, verifies readiness, and updates traffic and triggers. Resource IDs are saved in `void.lock.json`.

A missing secret stops the deploy before it provisions resources or builds the app. The second check catches a secret deleted during the build, before migrations or the upload. Set it with `void secret put <NAME>` and deploy again. A failed build or later check can leave provisioned resources in your account. Run the first deploy from one machine at a time, then commit the lock file before deploying from other machines or CI.

Apps using email need `email.from` in `void.config.ts`. Void reviews the domain's setup before building and asks before changing it. See [Email](../guide/email/domains.md#your-own-cloudflare-account).

#### Signed in as the wrong Cloudflare user

Before building or creating anything, Void checks that its Cloudflare credentials can read Workers in the deployment account. A user can be a member of an account without Workers access, so seeing the account in `void cloudflare status` isn't enough. If Cloudflare refuses, the deploy stops with an error that names the account and the user Void is signed in as. Run `void cloudflare login` in the project folder and sign in as a user who can access Workers in that account.

Void uses the first of these it finds:

1. `CLOUDFLARE_API_KEY` with `CLOUDFLARE_EMAIL` (a Global API Key).
2. `CLOUDFLARE_API_TOKEN`.
3. The session from `void cloudflare login`.

When one of the variables is set, replace it with credentials for the account, or unset it to use your login. A separate `wrangler login` doesn't change which user Void deploys as.

Void shares its sign-in with the `cf` CLI, so a `cf auth login` session works in Void too. If you use `cf` profiles, Void signs in to and deploys with the profile bound to the project folder, or `CLOUDFLARE_AUTH_PROFILE` when it's set, and the error names that profile. `void cloudflare login` and `logout` act on that profile, not your default one, and `void cloudflare status` shows which profile is in use.

### Deploying from CI

Set these CI secrets and variables as needed:

| Name                                             | When needed                                                                                                                                                              |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `CLOUDFLARE_API_TOKEN`                           | Required. Workers Admin for the first deploy, or Workers Editor to deploy to an existing Worker.                                                                         |
| `CLOUDFLARE_ACCOUNT_ID`                          | When the token can access several accounts.                                                                                                                              |
| `DATABASE_URL`                                   | PostgreSQL and MySQL provisioning and migrations.                                                                                                                        |
| `CLOUDFLARE_WORKERS_SUBDOMAIN`                   | When Void can't read your workers.dev subdomain from Cloudflare. Use `my-team` or `my-team.workers.dev`. It does not create a readiness URL when `workers_dev` is false. |
| `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` | When Cloudflare Access protects the readiness URL.                                                                                                                       |
| `CF_ACCESS_READINESS_ORIGIN`                     | When Access protects a route or Custom Domain and `workers_dev` is `false`. See [Cloudflare Access](#cloudflare-access).                                                 |

Grant **Workers → Admin** for the account when Void creates the Worker. For subsequent deploys, **Workers → Editor** is enough for the Worker itself. Add **Workers Routes Write** for each zone where the deploy adds, updates, or removes a route or Custom Domain. Grant access to any resources Void reads or provisions, such as D1 or KV. See [Cloudflare Workers roles and permissions](https://developers.cloudflare.com/workers/authorization/workers/).

For email, run `void email setup --platform cloudflare` locally, commit `void.lock.json`, and pass `--require-email` in CI. The token also needs Zone Read and Email Sending Edit, plus Email Routing Edit for apps with `email/` handlers.

To run [`void project analytics`](../guide/analytics.md#direct-cloudflare-deploys) with an API token, the token needs **Zone → Analytics → Read** and **Zone → Zone → Read** for the app's zones.

#### Cloudflare Access

For local deployment to an Access-protected Worker, you can use a short-lived user session:

```sh
export CF_ACCESS_TOKEN="$(cloudflared access token --app=https://<worker>.<account>.workers.dev)"
```

Void uses Access credentials for readiness checks without saving them. If checks are denied, the deployment fails. A first-deploy bootstrap can already be active behind Access when this happens.

By default, Void sends Access credentials only to `workers.dev` URLs in your account. Some Workers, such as those with Durable Objects, have no preview URL for each version. Void then confirms your account subdomain with Cloudflare and checks the Worker's own `workers.dev` URL. If Void can't confirm the subdomain, it withholds the credentials and the deploy fails. A first deploy or an `--atomic` deploy is already live when this happens. Set `CLOUDFLARE_WORKERS_SUBDOMAIN` to your account subdomain and retry.

If `workers_dev` is `false`, Void can check readiness through your first route or Custom Domain. To send the credentials there, set `CF_ACCESS_READINESS_ORIGIN` to that hostname's origin:

```sh
export CF_ACCESS_READINESS_ORIGIN="https://app.example.com"
```

Use an exact HTTPS origin for a hostname you control that serves this Worker; Void sends your Access credentials there.

Set `CLOUDFLARE_WORKERS_SUBDOMAIN` and `CF_ACCESS_READINESS_ORIGIN` in the shell or CI environment running `void deploy`. Void ignores values that `void.config.ts` assigns to `process.env`, including through a dotenv import.

### Pull request previews

Give each pull request for your static site or SPA a stable preview URL. Deploy to the same name after each push; delete it when the pull request closes:

```sh
void deploy --platform cloudflare --preview pr-64 --json        # create or update
void project preview delete pr-64 --platform cloudflare         # remove
```

Deploy the site to production once, then configure the [Worker name and account](../reference/cli/deploy.md#void-deploy-preview) in CI. The token needs **Workers Scripts: Edit** and can also deploy production. Only run the preview job for trusted code; the workflow below skips fork and Dependabot pull requests.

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

Add the same `--dir` and `--spa` flags as your production deploy. Using npm, Yarn or Bun? Use the setup steps that `void init --github` writes. If `package.json` sets no pnpm version, copy both pnpm setup steps from the workflow that `void init --github` generates. If an earlier job builds the site, download its output and add `--skip-build`. Preview URLs are public; see [`void deploy --preview`](../reference/cli/deploy.md#void-deploy-preview) for the JSON output, naming rules and limits.

### Databases and secrets

For PostgreSQL and MySQL, supply `DATABASE_URL` to the deploy process. Void uses it for Hyperdrive and migrations without writing it to config. MySQL schema changes can partially apply before an error; see [failed MySQL migrations](../guide/database/mysql.md#failed-migrations).

Creating Hyperdrive requires an API token with Hyperdrive edit permission. Alternatively, create it in Cloudflare and add its ID to `cloudflare.hyperdrive`; an existing binding works with browser login.

Run `void db generate` and commit migrations before deploying schema changes. This includes Better Auth tables. Custom D1 migration directories, tables, and patterns are supported; deploy stops if the files to apply differ from the validated history.

Set production server values with `void secret put <NAME>`. Void preserves existing remote secrets and creates `BETTER_AUTH_SECRET` when an auth app needs one. Local `.env` values are never deployed.

### Atomic deployments

If you add, rename, or remove a Workflow or Durable Object class, Void may ask you to deploy the existing Worker atomically. Review the class changes first. The new version receives traffic before Void checks readiness. You cannot roll back across a Durable Object class migration.

If you set [`cloudflare.durable_objects.code_update_strategy`](../guide/durable-state.md#deploy-a-class-migration), Void warns you and uses Cloudflare's default for this deployment. You can leave your config unchanged.

```sh
void deploy --platform cloudflare --atomic
```

Void applies your strategy again on the next staged deploy. To deploy atomically every time, set [`deploy.cloudflare.mode`](../reference/config.md#deploy-cloudflare-mode) to `'atomic'`.

### Readiness and rollback

On a staged deploy, Void checks the uploaded version before sending it traffic. If the Worker has no public URL, because workers.dev is off and no route or Custom Domain is configured, Void activates it without a readiness check.

If readiness or trigger updates fail, Void restores the previous deployment. If trigger updates fail and the previous triggers can't be restored, such as after another tool's deployment or from an empty draft, the new version stays live. The error names the version serving traffic.

Finish or cancel gradual rollouts in Cloudflare before deploying through Void.

Void sends a publish to Cloudflare once. If Cloudflare answers with a server error, times out or drops the connection, the publish may or may not have gone live, so Void stops without retrying it or changing routes and triggers. Check `void project status` to see which version serves traffic, then run the deploy again.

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
- `--preview` works for static sites and SPAs only.
- Named Cloudflare environments aren't supported. Use a separate Void project config for each target.
- Sandbox requires Workers Paid, and deploying it builds the image with Docker. `vp dev` runs without Docker, but sandboxes need it locally. See [Sandbox requirements](../guide/sandboxes.md#requirements) for plan and token permissions.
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

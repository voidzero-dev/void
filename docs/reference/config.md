---
description: 'Configure routing, inference, output, and the deployment target in void.config.ts.'
outline: deep
---

# Config

## Config File Format

Use `void.config.ts` to configure your app. For a guided introduction, start with [What is Void?](../guide/).

Put `void.config.ts` at the project root and import `defineConfig` from `void/config`. All fields are optional. `void init`, `void deploy`, and `void migrate` can convert older Void and Cloudflare JSON config files, saving backups under `.void/config-migration/`. Commit `void.config.ts` and `void.lock.json` when Void creates the lock; it records resource IDs and migration history.

```ts
// void.config.ts
import { defineConfig } from 'void/config';

export default defineConfig({
  sourceDir: 'src',
  target: 'cloudflare',
  auth: { providers: ['email', 'github', 'google'] },
  routing: {
    revalidate: { '/': 60, '*': 30 },
    headers: {
      '/assets/*': ['Cache-Control: public, max-age=31536000, immutable'],
      '/*': ['X-Frame-Options: DENY', 'X-Content-Type-Options: nosniff'],
    },
  },
  inference: {
    bindings: { db: true, kv: false },
    appType: 'spa',
    outputDir: 'dist',
  },
  worker: {
    compatibility_date: '2025-12-01',
    compatibility_flags: ['nodejs_compat'],
  },
  cloudflare: {
    name: 'my-app',
    account_id: 'your-account-id',
  },
});
```

TypeScript provides editor completion and checks. Void validates the config again when it runs, including values computed at runtime.

Use relative imports or package names inside `void.config.ts`. TypeScript path aliases such as `@/lib/theme` are not supported.

Each command evaluates `void.config.ts` once, then again only when it or a file it imports or `require()`s by relative path changes. The dev server restarts to apply such a change. Restart it yourself in Nuxt apps, and after you change Cloudflare bindings in SvelteKit apps. It also evaluates the config again each time it restarts for another reason, such as after you edit `.env`. A config that reads `.env` or another file itself, for example with `parseEnv` or Vite's `loadEnv`, picks up the change then. Neither Vite nor Void loads `.env` into `process.env`, so `process.env` keeps the values the dev server started with. Read environment variables there, but don't assign them: an assignment runs once per evaluation, not each time Void reads the config. A change inside an imported package takes effect the next time you run a command.

The shorter JSON fragments below show individual fields to place inside `defineConfig({ ... })`.

## Fields

### `sourceDir`

Directory containing Void source conventions, relative to the project root.

When omitted, Void uses the existing project-root conventions: `pages/`, `routes/`, `middleware/`, `crons/`, `queues/`, `db/`, `auth.ts`, and `env.ts`.

When set, those conventions move under the configured directory:

```json
{ "sourceDir": "src" }
```

With `sourceDir: "src"`, Void reads pages from `src/pages`, routes from `src/routes`, and database files from `src/db/schema.ts` and `src/db/migrations`. Put `auth.ts` and `env.ts` in `src/` too. A second copy of a source convention at the root causes a build error. Keep `workflows/`, `public/`, `void.config.ts`, `vite.config.ts`, `package.json`, `tsconfig.json`, and the local-only `.env` at the project root.

### `ai`

Set `ai.gateway` to the Cloudflare AI Gateway used by `ai.provider().fetch()` on your own Cloudflare account. `ai.run()`, `ai.stream()`, and `ai.image()` use the Workers AI binding. On a Void platform, the platform selects the gateway.

```json
{ "ai": { "gateway": "my-gateway" } }
```

See [AI on your Cloudflare account](../integrations/cloudflare.md#ai-self-host).

### `apps`

The other apps this app calls with `callApp()` from `void/apps`. Each key is the name your code passes to `callApp()`. `project` is the project slug on a Void platform, or the other Worker's name on [native Cloudflare](../guide/deployment.md).

```ts
// dashboard/void.config.ts
import { defineConfig } from 'void/config';

export default defineConfig({
  apps: { inbox: { project: process.env.INBOX_PROJECT } },
});
```

| Field     | Type                  | Description                                                              |
| --------- | --------------------- | ------------------------------------------------------------------------ |
| `project` | `string \| undefined` | Project slug: lowercase letters, digits and `-`. Unset leaves no target. |

When `project` is unset, as when `INBOX_PROJECT` isn't set, the app still builds and `callApp('inbox', ...)` throws `AppCallError` with code `not_configured`. Names start with a letter and use letters, digits, `_` and `-`. Two names that differ only by case or `-` versus `_` are an error. `void prepare` and the dev server generate the `AppName` type from these keys, so `callApp()` rejects a name you haven't declared. `apps` and `callers` work in Void apps: deploying a framework app that sets either, such as Astro, TanStack Start or SvelteKit, fails, and so does building an app for [workerd](../integrations/workerd.md).

See [Calling Another App](../guide/calling-another-app.md) for both sides of a call, dev and tests.

### `auth`

High-level Better Auth configuration.

Use `auth.providers` to select which built-in auth providers Void should enable by default. Include `"email"` for email/password auth. Social providers read credentials from `AUTH_<PROVIDER>_CLIENT_ID` and `AUTH_<PROVIDER>_CLIENT_SECRET`. `cognito` also needs a domain, region, and user pool ID: set `AUTH_COGNITO_DOMAIN`, `AUTH_COGNITO_REGION`, and `AUTH_COGNITO_USER_POOL_ID`, or set them in `auth.ts`.

```json
{
  "auth": {
    "providers": ["email", "github", "google", "discord"]
  }
}
```

If `auth` is omitted but auth is active via imports, Void enables email/password only. For provider-specific options, scopes, plugins, or custom OAuth flows, use a root `auth.ts` with `defineAuth(...)`. On a Void platform, a protected project whose app sets neither `auth` nor an `auth.ts` signs visitors in with Cloudflare Access; see [Sign-in on a Void platform](../guide/auth.md#void-platform). Setting `auth.providers` keeps the app's own sign-in instead. To sign visitors in with Access, add [`cloudflareAccess()`](../guide/auth.md#cloudflare-access) to `auth.ts`.

Supported values for `auth.providers`:

- `email`
- `apple`
- `atlassian`
- `cognito`
- `discord`
- `dropbox`
- `facebook`
- `figma`
- `github`
- `gitlab`
- `google`
- `huggingface`
- `kakao`
- `kick`
- `line`
- `linear`
- `linkedin`
- `microsoft`
- `naver`
- `notion`
- `paybin`
- `paypal`
- `polar`
- `railway`
- `reddit`
- `roblox`
- `salesforce`
- `slack`
- `spotify`
- `tiktok`
- `twitch`
- `twitter`
- `vercel`
- `vk`
- `zoom`

### `callers`

The projects allowed to call this app, and the names its route files use for them. Each value is a project slug on a Void platform, or the calling Worker's name on native Cloudflare.

```ts
// inbox/void.config.ts
import { defineConfig } from 'void/config';

export default defineConfig({
  callers: { dashboard: 'dashboard-prod' },
});
```

A route file accepts calls from a caller by listing its name in `allowApps`. It covers every method the file exports:

```ts
// inbox/routes/api/notifications.ts
import { defineHandler } from 'void';
import type { AllowApps } from 'void';

export const allowApps: AllowApps = ['dashboard'];

export const GET = defineHandler((c) => c.json({ unread: 3 }));
```

Without `callers`, or in a route file without `allowApps`, the app accepts no calls from other apps. A call is checked against the route file the app's own router matches for its path and method, before any middleware or handler runs, so `allowApps` in a dynamic route such as `routes/api/items/[id].ts` doesn't open a static route beside it, such as `routes/api/items/archived.ts`. `allowApps` must be an array of string literals declared with `export const` in the route file; Void reads it at build time. It applies to route files under `routes/`, not to pages.

In a `.ws.ts` file, `allowApps` lets the listed apps open the WebSocket and [turns every other request away](../guide/calling-another-app.md#websockets), signed-in people included.

To revoke a project, remove it from `callers` and deploy. Route files that still name it don't need to change: the build ignores a name that isn't in `callers` and warns about each file that lists it. Annotating `allowApps` with `AllowApps` makes such a name a type error too, since `void prepare` and the dev server generate `CallerName` from the keys of `callers`. A value left unset, such as `process.env.DASHBOARD_PROJECT` when the variable isn't set, grants nothing, and the build treats that name as removed. Two names can't list the same project.

See [Calling Another App](../guide/calling-another-app.md) for what a route receives on a call, and `appCallUsers` for local accounts.

### `database`

Database backend. Omit for D1/SQLite (default). Set to `"pg"` or `"mysql"` for an external database through Hyperdrive.

```json
{
  "database": "pg"
}
```

| Value       | Description                                             |
| ----------- | ------------------------------------------------------- |
| _(omitted)_ | D1 (SQLite), fully managed by Void with no extra config |
| `"pg"`      | PostgreSQL via Hyperdrive; bring your own database      |
| `"mysql"`   | MySQL via Hyperdrive; bring your own database           |

Use an object to set database options:

```json
{
  "database": { "dialect": "pg", "casing": "snake_case" }
}
```

| Key               | Values                                  | Description                                                                                                                                                                                |
| ----------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `dialect`         | `"sqlite"` (default), `"pg"`, `"mysql"` | Database backend. `"sqlite"` is D1                                                                                                                                                         |
| `casing`          | `"snake_case"`, `"camelCase"`           | [Drizzle casing](https://orm.drizzle.team/docs/sql-schema-declaration#camel-and-snake-casing) for `void/db` queries and `void db` commands. Omit to use each key as its column name        |
| `readReplication` | `boolean` (optional)                    | D1 only. Enable (`true`) or disable (`false`) [read replication](../guide/database/d1.md#read-replication) on deployment. Omit to preserve existing settings; new databases default to off |
| `authDateType`    | `"timestamp"`, `"datetime"`             | MySQL only. Type used for generated [auth date columns](../guide/database/mysql.md#auth-date-columns). Omit to use `TIMESTAMP(3)`. New MySQL starters set `"datetime"`.                    |

When using an external database:

- Add `DATABASE_URL` to `.env` for local development
- Import schema helpers from `void/schema-pg` or `void/schema-mysql`
- `void/db` connects via Hyperdrive in production, direct connection locally
- `void gen model` generates dialect-appropriate table and column builders

### `email`

Configuration for the [email integration](../guide/email.md).

```json
{
  "email": {
    "from": "Acme <noreply@mail.acme.com>"
  }
}
```

| Field  | Type     | Description                                                                                                    |
| ------ | -------- | -------------------------------------------------------------------------------------------------------------- |
| `from` | `string` | Default sender for `sendEmail()`: one address, optionally with a display name (`Acme <noreply@mail.acme.com>`) |

During development, `email.from` is the default sender in the local inbox. On a Void platform, use your project's shared sender or registered domain.

For direct Cloudflare deployment, this address selects the mail domain and default sender. Use a zone or subdomain in your account; an existing mail provider's MX records are preserved. Without `email.from`, Void skips automatic setup and preserves authored `cloudflare.send_email` bindings and `cloudflare.addresses`; check their readiness yourself. `--require-email` still refuses deployment when automatic setup cannot be verified. See [Email setup](../guide/email/domains.md#your-own-cloudflare-account).

### `head`

Site-wide HTML `<head>` defaults for pages mode. Sets a title template, default meta tags, links, scripts, and HTML/body attributes. Per-page `head()` exports and middleware defaults merge on top of these with clear precedence: **page > middleware > config**.

| Field           | Type                     | Description                                                           |
| --------------- | ------------------------ | --------------------------------------------------------------------- |
| `title`         | `string`                 | Default page title, used as written when a page sets none             |
| `titleTemplate` | `string`                 | Wraps a page's title at `%s`. Page or middleware templates replace it |
| `meta`          | `Array<object>`          | Default `<meta>` tags (deduped by `name`/`property`, page wins)       |
| `link`          | `Array<object>`          | Default `<link>` tags (concatenated: config, middleware, page)        |
| `script`        | `Array<object>`          | Default `<script>` tags (concatenated: config, middleware, page)      |
| `htmlAttrs`     | `Record<string, string>` | Attributes on `<html>` (shallow merge, page wins)                     |
| `bodyAttrs`     | `Record<string, string>` | Attributes on `<body>` (shallow merge, page wins)                     |

```json
{
  "head": {
    "titleTemplate": "%s | My Site",
    "htmlAttrs": { "lang": "en" },
    "meta": [
      { "charset": "utf-8" },
      { "name": "viewport", "content": "width=device-width, initial-scale=1" }
    ],
    "link": [{ "rel": "icon", "href": "/favicon.svg" }]
  }
}
```

See [Head Management](../guide/pages-routing/head) for the full merge behavior, `HeadDescriptor` shape, and per-page usage.

### `csp`

A Content Security Policy for every page Void renders. `true` sends the default policy below. An object adjusts it. Omitted or `false`, the default, sends no policy, makes no nonce and serves no report endpoint.

```ts
csp?: boolean | CspConfig;

type CspConfig = {
  /** CSP directives in Hono's camelCase form. Each one you list replaces Void's baseline directive; `undefined` keeps it. */
  directives?: CspDirectives;
  /** Send the policy as Content-Security-Policy-Report-Only. Defaults to false. */
  reportOnly?: boolean;
  /** Where browsers send reports: true = '/_void/csp-report' (default), a path or URL, or false for none. */
  report?: boolean | string;
};
```

| Directive         | Default sources                             |
| ----------------- | ------------------------------------------- |
| `default-src`     | `'self'`                                    |
| `script-src`      | `'self' 'nonce-…' 'strict-dynamic'`         |
| `style-src`       | `'self' 'nonce-…'`                          |
| `style-src-attr`  | `'unsafe-inline'`                           |
| `img-src`         | `'self' data: blob:`                        |
| `font-src`        | `'self'`                                    |
| `connect-src`     | `'self'`                                    |
| `object-src`      | `'none'`                                    |
| `base-uri`        | `'none'`                                    |
| `frame-ancestors` | `'self'`                                    |
| `report-uri`      | `/_void/csp-report`, unless `report: false` |

Void adds the request's nonce to `script-src` and `style-src`, the Markdown copy button's hash to `script-src` when the app has Markdown pages, and the dev server's sources in `void dev`. A source with whitespace, `;` or `,`, a `'nonce-…'` source, or Hono's `NONCE` fails the build.

```ts
// void.config.ts
import { defineConfig } from 'void/config';

export default defineConfig({
  csp: {
    directives: {
      imgSrc: ["'self'", 'data:', 'blob:', 'https://avatars.githubusercontent.com'],
    },
    reportOnly: true,
  },
});
```

See [Content Security Policy](../guide/pages-routing/content-security-policy.md) for reports, per-request changes and `useNonce()`.

### `output`

Output mode. Controls the default rendering strategy for pages.

| Value                | Default prerender | Per-page override                | Prerender timing           |
| -------------------- | ----------------- | -------------------------------- | -------------------------- |
| `"server"` (default) | `false`           | `export const prerender = true`  | Deploy-time (platform ISR) |
| `"static"`           | `true`            | `export const prerender = false` | Build or deploy post-build |

When set to `"static"`, pages are prerendered to HTML in `dist/client/`. Individual pages can opt out with `export const prerender = false`. Dynamic pages need [`getPrerenderPaths()`](../guide/ssg.md#per-page-overrides) to be prerendered. Annotate its return type with [`PageParams`](./api/types.md#route-types) so TypeScript checks the param names.

When omitted or set to `"server"`, pages are server-rendered on request. Individual pages can opt into deploy-time prerendering with `export const prerender = true`, or opt out of server-rendered component HTML with `export const ssr = false`.

```json
{ "output": "static" }
```

### `precompress`

If your CDN already compresses your Node app's JavaScript and CSS, skip compression during the Void build.

```json
{ "target": "node", "precompress": false }
```

Node and Bun enable `precompress` by default. Void builds Brotli and gzip copies of compressible assets of at least 1 KiB under `dist/client/assets` and serves the encoding the browser accepts. Larger assets take longer to build. Only Node and Bun accept `precompress: true`. Cloudflare handles compression itself and Deno serves the original files.

### `remote`

Use a deployed Void project's D1, KV, and R2 resources during local development. Writes affect real data. See [Remote Development](../guide/remote-dev.md).

```json
{ "remote": true }
```

**Requirements:**

- Must be logged in (`void account login`)
- Must have a linked project (`void project link`)
- Only affects D1 (`DB`), KV (`KV`), and R2 (`STORAGE`) bindings

You can also enable remote mode via the `VOID_REMOTE=1` environment variable without modifying `void.config.ts`:

```bash
VOID_REMOTE=1 pnpm dev
```

### `sandbox`

Enable and configure Cloudflare Sandboxes. Importing from `void/sandbox` enables this automatically.

```json
{
  "sandbox": {
    "image": "./Dockerfile.sandbox",
    "platformImage": "registry.cloudflare.com/<account-id>/sandbox@sha256:<digest>",
    "instanceType": "standard-1"
  }
}
```

| Field               | Type                 | Default                     |
| ------------------- | -------------------- | --------------------------- |
| `binding`           | `string`             | `SANDBOX`                   |
| `className`         | `string`             | `SandboxV1`                 |
| `containerName`     | `string`             | `void-sandbox-v1`           |
| `image`             | `string`             | Packaged Node.js Dockerfile |
| `imageBuildContext` | `string`             | Directory of `image`        |
| `platformImage`     | `string`             | `cloudflare/debian-trixie`  |
| `images`            | `object`             | None                        |
| `instanceType`      | `string` or `object` | `lite`                      |

`images` lists up to nine more images by name, such as `{ "python": { "image": "./python.Dockerfile" } }`. Each takes `image`, which is required, `imageBuildContext` and `platformImage`. Code [picks one](../guide/sandboxes.md#images) with `getSandbox(id, { image: 'python' })`. The name `default` is the top-level `image`.

`instanceType` is the size of a Sandbox whose code doesn't [pick one](../guide/sandboxes.md#sizes): `lite`, `basic`, `standard-1` through `standard-4`, or your own numbers, such as `{ "vcpu": 1, "memoryMib": 8192, "diskMb": 10000 }`. The smallest is 0.0625 vCPU, 256 MiB and 2,000 MB. On a managed platform, the plan can limit it.

Native deploys build Dockerfiles with Docker; registry images must be digest-pinned references from the Cloudflare managed registry. Custom images must include the matching Sandbox SDK helper. For a local Dockerfile, supply `platformImage` when deploying to a managed platform. See [Sandboxes](../guide/sandboxes.md) for image setup and runtime examples.

Sandbox requires [Workers Paid](https://dash.cloudflare.com/?to=/:account/workers/plans) and Containers access. Managed runtime tokens need Account / Containers: Edit and Account / Cloudchamber: Edit. See [Sandbox deployment](../guide/sandboxes.md#deployment).

### `target`

Deploy target runtime. Defaults to `"cloudflare"`.

| Value          | Description                                                                                            |
| -------------- | ------------------------------------------------------------------------------------------------------ |
| `"cloudflare"` | Cloudflare Workers (default), with full platform features                                              |
| `"node"`       | Node.js, using `@hono/node-server`                                                                     |
| `"bun"`        | Bun, using `Bun.serve()`                                                                               |
| `"deno"`       | Deno, using `Deno.serve()`                                                                             |
| `"workerd"`    | Standalone [workerd](../integrations/workerd.md), on your own machine or in a container (experimental) |

The `"node"`, `"bun"`, and `"deno"` targets disable CF binding imports (`void/db`, `void/kv`, `void/auth`, `void/storage`, `void/ai`, `void/sandbox`, `void/flags`, `void/env`). Importing any of these with one of these targets produces a compile-time error. File-based routing, middleware, and `void/client` all work normally.

WebSocket route files (`*.ws.ts`) require the `"cloudflare"` or `"workerd"` target. The browser client can use `connect()` from `void/ws` with any server target.

The `"workerd"` target also writes a build to `.void/workerd/` for standalone workerd to serve. It supports a subset of the Cloudflare features. See [workerd](../integrations/workerd.md).

```json
{ "target": "node" }
```

### `storage.locationHint`

If most of your users are in Asia Pacific, you can ask Cloudflare to create your app’s R2 bucket near them. Set `locationHint` before the first deployment that uses R2. This works on both direct Cloudflare and Void platform deployments.

```json
{ "storage": { "locationHint": "apac" } }
```

Supported hints are `apac` (Asia Pacific), `eeur` (Eastern Europe), `enam` (Eastern North America), `weur` (Western Europe), `wnam` (Western North America), and `oc` (Oceania). Cloudflare treats these as [best-effort location hints](https://developers.cloudflare.com/r2/reference/data-location/), not data residency guarantees.

Void uses your project’s hint first, then the platform default. If neither is set, Cloudflare chooses the location. Changing the hint later leaves existing buckets where they are. Void creates a bucket only for apps that use R2.

### `worker`

Cloudflare Workers settings, including the `compatibility_date` pinned by `void init`. Put binding arrays such as `d1_databases`, `kv_namespaces`, and `r2_buckets` in [`cloudflare`](#cloudflare).

| Field                 | Type       | Description                            |
| --------------------- | ---------- | -------------------------------------- |
| `compatibility_date`  | `string`   | Cloudflare Workers compatibility date  |
| `compatibility_flags` | `string[]` | Cloudflare Workers compatibility flags |
| `vars`                | `object`   | Plain-text worker variables            |
| `limits`              | `object`   | Worker resource limit overrides        |

```json
{
  "worker": {
    "compatibility_date": "2025-12-01",
    "compatibility_flags": ["nodejs_compat"],
    "vars": {
      "PUBLIC_API_BASE": "https://api.example.com"
    }
  }
}
```

`worker.vars` values must be strings. Root `.env` values override them during local development only. Production builds do not load `.env`, and reject any `worker.vars` name declared as a server key in `env.ts`. Use `void secret put` for production server values.

Managed deployments include `worker.vars` as plain-text bindings. A remote secret with the same name takes precedence. To use the configured variable instead, remove that remote secret and deploy again. Secret deletion changes the running Worker immediately, so plan this migration during a maintenance window.

`worker.limits.cpu_ms` sets the CPU time limit per request, from 1 to 300000 ms. On a Void platform, deploy fails if the limit exceeds the account plan; lower it in `void.config.ts` before retrying. Rollback instead caps the old limit at the current plan ceiling. On direct deploys, [Cloudflare enforces the value](https://developers.cloudflare.com/workers/platform/limits/#cpu-time): Workers Free allows up to 10 ms and Workers Paid up to 300000 ms per request.

```json
{
  "worker": {
    "limits": {
      "cpu_ms": 30000
    }
  }
}
```

### `cloudflare`

The complete Cloudflare Worker configuration for direct Cloudflare builds and deployment. Put custom bindings, `name`, `account_id`, routes, services, vars, migrations, and any other Cloudflare fields here. Settings you edit here take precedence over values Void previously recorded in `void.lock.json`.

```ts
// Inside defineConfig({ ... })
cloudflare: {
  name: 'my-app',
  d1_databases: [{ binding: 'ANALYTICS', database_name: 'analytics', database_id: '...' }],
  vars: { PUBLIC_API_BASE: 'https://api.example.com' },
},
```

To [keep an existing Worker entrypoint](../integrations/cloudflare.md#keep-your-worker-entrypoint), set `cloudflare.main` to your module path. A detected framework or Void backend takes precedence.

On staged deployments directly to Cloudflare, [`cloudflare.durable_objects.code_update_strategy`](../guide/durable-state.md#deploy-updates-to-active-objects) controls when active objects switch to new code. In deferred mode, `max_delay` accepts 0 to 86400 seconds with millisecond precision. Void skips this setting on [atomic deployments](../guide/durable-state.md#deploy-a-class-migration).

On direct Cloudflare deployments, [`void/flags`](../guide/flags.md#deploy-directly-to-cloudflare) reads its Flagship app from `cloudflare.flagship`, as in `flagship: [{ binding: 'FLAGS', app_id: 'your-app-id' }]`. Name the binding `FLAGS` and use an app that already exists, because Void doesn't create one. `void deploy` checks the app, and `void flags set` writes to it. A Void platform provides its own app and refuses this key. To deploy to both, [set the key only for direct deploys](./cloudflare-platform-support.md#deploying-to-both).

Void writes a generated Cloudflare config for its tooling and records provisioned resource IDs and append-only migration history in `void.lock.json`. Commit the lock when it changes. Root `wrangler.jsonc` and `wrangler.json` are migrated on `void init` or `void deploy`; Void keeps backup copies under `.void/config-migration/`.

Void sets `assets.run_worker_first` itself for apps that use Void routing, static deploys and Void platforms, so `void.config.ts` can set it only for a framework app on `--platform cloudflare`. See [Static Assets](../guide/edge/static-assets.md#navigation-and-middleware).

A Void platform honors only some of these keys. [Cloudflare Keys on a Void Platform](./cloudflare-platform-support.md) lists each key's status. When the app sets a key the platform can't honor, `void deploy` stops before building and names it:

- When the app uses D1, KV, or R2, the platform binds each resource as `DB`, `KV`, or `STORAGE`, respectively, or uses the name in [`inference.bindings`](#inference-bindings). PostgreSQL and MySQL apps use `HYPERDRIVE`. Other binding names in `d1_databases`, `kv_namespaces`, `r2_buckets`, or `hyperdrive` stop the deploy.
- `browser` and `images` bind the platform's [Browser Run](../guide/image-generation.md) and [Images](../guide/images.md#void-platform) proxies when the platform enables them.
- [`analytics_engine_datasets`](../guide/analytics-engine.md#void-platform) and [`media`](../guide/video.md#void-platform) work when the platform enables them. Each project gets datasets of its own.
- [`void/ai`](../guide/ai.md) and a named [`ai` binding](../guide/ai.md#calling-the-binding-directly) both reach Workers AI through the platform proxy.
- `vars` merge with [`worker.vars`](#worker), and `limits.cpu_ms` works like `worker.limits.cpu_ms`. `limits.subrequests`, Smart Placement (`placement`) and `version_metadata` apply as written, within the platform plan's limits. The platform serves assets itself, so it skips `assets` and refuses `assets.run_worker_first`.
- The platform provides the Durable Objects defined in `durable-objects/`, WebSocket routes, live updates, and the sandbox, with their migrations and the sandbox's container. Other `durable_objects` bindings and `containers` stop the deploy.

Keys such as `mtls_certificates` or `services` work only with `void deploy --platform cloudflare`. A platform deploy skips keys that don't change what your code receives, such as `account_id`, `routes` and `observability`, and prints the platform's equivalent.

Bindings declared here are typed on `c.env` after `void prepare` or starting a dev server or build. See [Custom Binding Types](../guide/type-safety.md#custom-binding-types) for an example and RPC type overrides.

If you need to remove a value that Void previously generated, remove it from the `resolved` object in `void.lock.json`. Void refreshes the generated Cloudflare file on the next command. Put ongoing custom settings in `cloudflare` in `void.config.ts`.

### `deploy.cloudflare.readinessAttempts`

If a new Worker regularly needs more time to become ready, set the maximum number of checks in `void.config.ts`.

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  deploy: { cloudflare: { readinessAttempts: 25 } },
});
```

Use a positive integer. To try a different limit for one deploy, run `void deploy --platform cloudflare --readiness-attempts 30`.

### `deploy.cloudflare.mode`

Void uses `staged` for direct Cloudflare deploys and checks the new version before it serves traffic. If Cloudflare cannot stage a Worker with Durable Objects or Workflows, review the pending code and database changes. Set the mode to `atomic` to send traffic to the new version before the check.

```ts
// Inside defineConfig({ ... })
deploy: { cloudflare: { mode: 'atomic' } },
```

This setting applies to every subsequent `void deploy` run. For a single deployment, use `--atomic`. In either case, Void warns if you set `cloudflare.durable_objects.code_update_strategy` and uses [Cloudflare's default](../guide/durable-state.md#deploy-a-class-migration). You cannot roll back across a Durable Object class migration. Void keeps `deploy` out of Cloudflare's Worker config.

### `routing`

Routing and edge configuration for headers, redirects, rewrites, and caching.

#### `routing.alwaysUseHttps`

Redirect HTTP requests to HTTPS with a permanent `308` redirect. Omitted or `false` means off. Requires the Cloudflare or workerd target. `localhost` stays on HTTP. See [HTTP to HTTPS](../guide/edge/redirects#http-to-https) for where it works.

```ts
routing: {
  alwaysUseHttps: true,
}
```

#### `routing.subdomains`

Also answer every `<name>.<project>.<domain>`, one level below the project's own address, with the same routes, middleware and files. Omitted or `false` means off.

```ts
routing: {
  subdomains: true,
}
```

The names get the project's own protection: open on a public project, a Cloudflare Access sign-in on a protected one. The setting needs a Void platform with a domain and a certificate for these names. `void deploy` checks before it builds, and only warns when Cloudflare doesn't let the platform look up certificates. Other targets and direct Cloudflare deployments refuse the setting. See [Subdomains](../guide/edge/subdomains.md), above all [before you show pages nobody reviewed](../guide/edge/subdomains.md#unreviewed-pages).

#### `routing.trailingSlash`

Give Pages URLs a trailing slash and prerender them as directory indexes. For example, `/posts/` produces `posts/index.html`; `/posts` redirects to `/posts/`.

```ts
routing: {
  trailingSlash: true,
}
```

The default is `false`, which writes `posts.html`. API routes keep their URLs, and third-party frameworks use their own routing settings. See [Static Site Generation](../guide/ssg.md#trailing-slashes-and-directory-indexes) for hosting details.

#### `routing.typedRoutes`

Check URL strings against your app's routes in links, router methods, redirects, rewrites, island forms, cache revalidation, and stream clients. URLs that a [`routing.rewrites`](#routing-rewrites) source matches also count. This changes TypeScript checks only; navigation at runtime stays the same.

```ts
routing: {
  typedRoutes: true,
}
```

The default is `false`; `void init` enables it for new apps. See [Checked URL strings](../guide/type-safety#checked-url-strings) for accepted URLs and casts for values you validate at runtime. To check `routing.prerender`, [annotate its paths](#routing-prerender).

#### `routing.headers`

Custom response headers. Keys are URL patterns, values are arrays of `"Name: value"` strings. See [Custom Headers](../guide/edge/headers) for details.

```json
{
  "routing": {
    "headers": {
      "/assets/*": ["Cache-Control: public, max-age=31536000, immutable"],
      "/*": ["X-Frame-Options: DENY", "X-Content-Type-Options: nosniff"]
    }
  }
}
```

#### `routing.redirects`

URL redirects. Keys are source URL patterns, values are destination strings (302 default) or objects with `to` and optional `status` (`301`, `302`, `303`, `307`, `308`). See [Redirects](../guide/edge/redirects) for details.

```json
{
  "routing": {
    "redirects": {
      "/old": "/new",
      "/blog/*": { "to": "/posts/:splat", "status": 301 }
    }
  }
}
```

#### `routing.rewrites`

URL rewrites. Keys are source URL patterns, values are destination paths. Serves content from the destination without changing the browser URL. See [Rewrites](../guide/edge/rewrites) for details.

```json
{
  "routing": {
    "rewrites": {
      "/": "/en",
      "/docs/*": "/en/docs/:splat"
    }
  }
}
```

Destinations use the `RewriteDestination` shape — typed route patterns plus `string`, so known routes autocomplete while dynamic paths remain accepted. See [Programmatic rewrites](../guide/edge/rewrites#programmatic-rewrites-in-middleware).

#### `routing.fallbacks`

Fallback rewrites. Same shape as `rewrites`, but rules only fire when no static asset or route matched the request (i.e. the request would otherwise 404). Useful for SPA shells or default-locale catch-alls that shouldn't pre-empt real routes. See [Rewrites → Fallbacks](../guide/edge/rewrites#fallbacks) for details.

```json
{
  "routing": {
    "fallbacks": {
      "/*": "/index.html"
    }
  }
}
```

#### `routing.isr`

Boolean switch for Void's ISR caching. When omitted or `true`, Void infers caching from your revalidate and prerender settings. Setting it to `false` disables ISR and edge prerendering for the whole app, including per-page exports:

```json
{
  "routing": {
    "isr": false
  }
}
```

Build-time HTML generation with `output: "static"` is unaffected. Set `isr` to `true` to enable your configured cache policies again.

#### `routing.revalidate`

ISR revalidation TTL in seconds, either globally or per path. See [Revalidation](../guide/edge/revalidation.md) for details.

```json
{
  "routing": {
    "revalidate": {
      "/": 60,
      "/docs/*": 31536000,
      "*": 30
    }
  }
}
```

#### `routing.revalidateQueryAllowlist`

Query parameters to keep in ISR cache keys. Keys are source URL patterns, values are query parameter names to keep. The listed parameters are part of the cache key for every request to a matching path; all other query parameters are left out of the key. When omitted, ISR cache keys drop every incoming query parameter to avoid unbounded cache fanout.

```json
{
  "routing": {
    "revalidateQueryAllowlist": {
      "/search": ["q"],
      "/products/*": ["variant", "currency"],
      "*": []
    }
  }
}
```

#### `routing.prerender`

Paths to prerender as static HTML at deploy time. Each path must start with `/`. See [Edge Prerendering](../guide/edge/prerendering.md) for details.

```json
{
  "routing": {
    "prerender": ["/", "/about", "/pricing"]
  }
}
```

In `void.config.ts`, annotate the array with [`RouteUrl`](./api/types.md#route-types) so TypeScript checks the paths when [`routing.typedRoutes`](#routing-typedroutes) is on:

```ts
import type { RouteUrl } from 'void/routes';

prerender: ['/', '/about', '/pricing'] satisfies RouteUrl[],
```

#### `routing.notFound`

Override how the asset layer answers a request that matched no asset and no worker route. One of `"single-page-application"`, `"404-page"`, or `"none"`. If omitted, Void infers it — see [Static Assets](../guide/edge/static-assets.md#navigation-and-middleware).

```json
{
  "routing": {
    "notFound": "404-page"
  }
}
```

Use `"404-page"` for a generated static site with a `404.html`, `"single-page-application"` for a client router, or `"none"` to keep the Worker's own 404. API and middleware routing remain unchanged.

SvelteKit, Nuxt, Analog, and Astro use their own error pages and ignore this setting. For direct Cloudflare deployment with TanStack Start, React Router, or vinext, set a complete asset policy in your framework's Cloudflare config. See [Static Assets](../guide/edge/static-assets.md#navigation-and-middleware).

### `inference`

Configuration for build-time inference, including how Void detects your app type, bindings, and build process.

#### `inference.bindings`

Explicitly control inferred Cloudflare bindings. If omitted, bindings are [automatically inferred](./resource-inference.md) by scanning your source files for binding usage. Explicit values override the named bindings; omitted bindings are still inferred. Auth and checked-in migrations still require a database even when `db` is `false`.

Each binding accepts `true` (use default name), `false` (disable), or a string (custom binding name):

```json
{ "inference": { "bindings": { "db": true, "kv": false, "storage": "MY_BUCKET", "ai": "MY_AI" } } }
```

| Key       | Default Binding | Type          | Custom Name              |
| --------- | --------------- | ------------- | ------------------------ |
| `db`      | `DB`            | `D1Database`  | `"db": "MY_DB"`          |
| `kv`      | `KV`            | `KVNamespace` | `"kv": "MY_KV"`          |
| `storage` | `STORAGE`       | `R2Bucket`    | `"storage": "MY_BUCKET"` |
| `ai`      | `AI`            | `Ai`          | `"ai": "MY_AI"`          |
| `browser` | `BROWSER`       | `BrowserRun`  | `"browser": "RENDERER"`  |
| `email`   | —               | —             | Boolean only             |

Custom binding names work with `void/db`, `void/kv`, and `void/storage` during development and deployment. Custom AI names also work with `void/ai` on direct Cloudflare deploys; managed Workers AI uses the platform's proxy.

`browser` controls the Browser Run binding that [`void/image`](../guide/image-generation.md) renders with. Importing `void/image` enables it. Set it to `false` if your app renders images only with a [third-party renderer](../guide/image-generation.md#third-party-renderer). A `cloudflare.browser` binding takes precedence.

`email` is a boolean feature switch. Set it to `true` to enable [email](../guide/email.md) and the local email inbox without an import from `void/email`, or `false` to disable them. On a Void platform, sending uses the platform proxy. Direct Cloudflare setup records a `SEND_EMAIL` binding in `void.lock.json`; see [`email.from`](#email).

#### `inference.build`

Override the build command. Useful for frameworks with their own CLIs (Nuxt, Astro) or static apps with custom build scripts. If omitted, the CLI uses the detected default build command for the current app type. It applies to every app type, including `"void"` (where the default is `vite build`).

```json
{ "inference": { "build": "nuxt build --preset cloudflare-module" } }
```

The command is run through a shell from the project root, with the project's own `node_modules/.bin` on `PATH`, so bare binaries and `&&` chains work:

```json
{ "inference": { "build": "vitepress build && vite build" } }
```

That chain is how a static site generator and a Void backend ship together — see [Adding a backend to a static site](../guide/app-types.md#adding-a-backend-to-a-static-site).

#### `inference.scanDirs`

Override which directories are scanned for [binding inference](./resource-inference.md). Paths are relative to the project root. Replaces the default directories for the current mode.

```json
{ "inference": { "scanDirs": ["src", "lib", "workers"] } }
```

#### `inference.appType`

App type. If omitted, auto-detected on first deploy. See [Supported App Types](../guide/app-types.md).

- `"void"`: worker plus assets, including API routes, SSR, and jobs
- `"framework"`: a meta-framework app such as TanStack Start, React Router, SvelteKit, Nuxt, or Astro
- `"static"`: fully rendered HTML files from VitePress, plain HTML, or external tools. Non-matching paths return `404.html` or a 404 response.
- `"spa"`: static output with SPA fallback. Non-file paths fall back to `index.html` with a `200` status so client-side routing works out of the box.

#### `inference.framework`

Name a framework that Void can't detect from `package.json`. The only value is `"solid-start"`, for Solid 2's SSR start mode. The Vite plugin and every CLI command then treat the app as that framework, and the setting wins over a framework package in `package.json`. `inference.appType` must be `"framework"` or unset. See [Solid start mode](../integrations/frameworks/solid-start.md).

```json
{ "inference": { "framework": "solid-start" } }
```

#### `inference.outputDir`

Set this to the directory your build writes, relative to the project root, when `inference.appType` is `"spa"` or `"static"`. The default is `dist`. In an app that depends on `void`, the default is `dist/client`, where `voidPlugin()` builds the browser files.

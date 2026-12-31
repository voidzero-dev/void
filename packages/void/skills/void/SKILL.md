---
name: void
description: Build Void apps and use the Void CLI by loading the relevant bundled guides and references.
---

# Void

Use the app's installed `node_modules/void/docs/` so examples match its Void version.
For a globally linked skill, follow the symlink and use `../../docs/` from this file's
real directory. If the skill was copied without the package, use the [Void docs](https://void.cloud).

Choose the relevant page under that docs root.

- Start an app with `guide/quickstart.md`. For an existing app, follow its framework.
  Use `guide/pages-routing/` for Void Pages or `integrations/frameworks/` for framework integrations.
- Use `reference/api.md` for public `void` and `@void/*` imports and `reference/config.md`
  for authored settings. Feature guides live under `guide/`.
- See `guide/auth.md#4-sign-out` for how the Void auth client clears page data and reloads other Pages tabs after a session change.
- For live updates, read `guide/live.md`. Use `connectLiveStream()`'s `onStatus` for the shared stream and `subscribe()`'s `onStatus` for one topic.
  When a loader read the data, return `Date.now()` from before the first read and pass it as `since`, then refetch on `live` with `missed: true`.
  Subscribe once with the first time and keep that subscription across `router.refresh()`. Subscribing again after each refresh can refresh without end. In Svelte and Solid, read the topic's id through `$derived` or `createMemo`, or each refresh runs the effect again.
- For an existing Worker service or Secrets Store entry on a self-hosted platform, read
  `guide/platform/administration/operations.md#project-bindings`. Ask an admin for a project
  grant and redeploy. Prefer a service when the app should never read the credential.
- For one Void app calling another, read `guide/calling-another-app.md`. Use `callApp()` from
  `void/apps` with `apps` and `callers` in `void.config.ts`, not a public endpoint, a shared
  secret or an Access service token.
  A call is for the signed-in person only in the first 60 seconds of their request, and goes as
  the app alone after that. For longer work, have the page send a new request for each part.
  To let machines hold a WebSocket into a protected app, put a small public app in front and pass
  the connection on with `callApp()` and an `upgrade` header, to a `.ws.ts` file with `allowApps`.
  Connections close within an hour, so the client must reconnect.
  After removing or reassigning a WebSocket caller, rebuild the receiving app with `void deploy`
  so rooms enforce the change on existing connections.
  To show another app's live topics, relay them with `defineLiveStream({ relay })` rather than
  polling or copying them. For a separate upstream stream per viewer with their own credentials,
  see `forwardLiveStream` in `guide/live.md`.
- To keep an existing module Worker and its router on direct Cloudflare deploys, use `cloudflare.main` with no framework or Void backend. See `integrations/cloudflare.md`.
  For a custom Durable Object using Cloudflare's managed sandbox image, keep its container link and omit `images`.
- To run commands in an isolated container, use `getSandbox()` from `void/sandbox`. Pick a size for
  each one with `instanceType` and an image from `sandbox.images` with `image`, and handle
  `SandboxLimitError`. Files saved with `snapshotOnIdle` come back after a deploy, until
  `destroy()` or until the app asks for a different image. Renaming one counts as that. Read `guide/sandboxes.md`.
- For named RPC entrypoints in a Void Worker, use `worker.exports.ts` as described in `integrations/cloudflare.md`.
- For static files and Worker routing on Cloudflare, see `guide/edge/static-assets.md`.
  Void can serve copied public files directly. Use middleware or a route when server code must run.
  Direct Cloudflare and Void platform deploys default `text/*` assets, including `.txt` and `.md`, to UTF-8.
- To scope a global middleware file to a path or section, export a literal `paths` array. See `guide/server-routing.md#protecting-a-pages-section`.
- For tests, read `guide/testing.md`. Import `createTestEnv()` from `void/testing` for functions
  that need local bindings or a test user. Pass a fake binding in `vars` to test without the
  local one. For HTTP requests through middleware, routes,
  pages or Better Auth, run `vp build` first and use `createTestApp()` from `void/testing`.
  Use a Cloudflare Worker build, including Pages with prerendering. Supply required values
  in `vars`, including a test `DATABASE_URL` for PostgreSQL or MySQL. Read `app.url` and
  `app.env` again after each reset. Void doesn't migrate or reset external databases.
- To search an app's own content, read `guide/ai-search.md`. Declare
  `cloudflare.ai_search_namespaces` and open indexes with `openSearchInstance()` from
  `void/ai-search`. Keep `$in` filters to 40 values: above that a hybrid search silently drops
  its keyword matches. Check results against the database before showing private content.
- To compare embeddings from a model you choose, read `guide/vectorize.md`. Set `dimensions` and
  `metric` on `cloudflare.vectorize`, and Void creates the index. For text, prefer AI Search.
- To collect many events and get them back as files, read `guide/pipelines.md`. On a Void
  platform the files go to the project's storage under `pipelines/`, one `{ value }` per line.
- To limit how often a user can call a route, read `guide/rate-limiting.md`. Declare
  `cloudflare.ratelimits` and call `limit({ key })`. It works on Cloudflare and Void platforms.
- To record events, read `guide/analytics-engine.md`. For video thumbnails and clips, read
  `guide/video.md`. To search the web, read `guide/ai.md#web-search`.
- To run code a user or a model wrote, read `guide/dynamic-workers.md`. Always set
  `globalOutbound: null`, and never pass the code your whole `c.env`.
- Import Cloudflare types such as `KVNamespace` with `import type` from `void/cloudflare`. They are
  not global. See `guide/type-safety.md#cloudflare-types`, also for `HTMLRewriter`.
- For per-request state, read `guide/request-state.md`. Use `requestLocal()` from `void`, not
  `authContext` or a new `AsyncLocalStorage`. In a native Durable Object class, wrap the work in
  `beginRequest()` first. In a route, `beginRequest()` keeps the route's request and signed-in
  user. See `guide/durable-state.md#native-requests`. The top of a route file has no request, so
  read request state in the handler. A `fetch()` from `void/client` to the app itself is a request
  of its own.
- Global middleware and routes don't run for cron jobs or queue batches. Put their logging or
  timing in the handler. See `guide/jobs.md#logging-and-timing`.
- For work a response shouldn't wait for, use `waitUntil()` from `void`, which works on every
  target and in tests. See `guide/server-routing.md#background-work`.
- To answer names one level below a project's own on a Void platform, such as one per team or preview, read
  `guide/edge/subdomains.md` and set `routing.subdomains`. They get the project's own protection. If
  the app shows pages nobody reviewed, use a public project and answer those names in middleware
  before any other route.
- For a Content Security Policy, set `csp` in `void.config.ts` and pass `useNonce()` to inline
  `<style>` or `<script>` tags in components. See `guide/pages-routing/content-security-policy.md`.
- Before changing a column on a D1 table that other tables reference, read "Table rebuilds on D1" in
  `reference/cli/database.md`. Generate the migration with `void db generate`. Don't write the
  rebuild yourself: dropping a referenced table on D1 deletes rows in the tables below it. When Void
  refuses a pending migration for this, don't delete the file until you know no database applied it.
- To undo a bad migration on a deployed D1 database, read "void db restore" in
  `reference/cli/database.md`. It discards every write made after the point it restores, so ask the
  user first.
- After a schema change, run `void db generate`, then `void db status`. It exits with status 1 when
  deploy would refuse the migration files. See `reference/cli/database.md#void-db-status`.
- For a Durable Object class change on Cloudflare, follow `guide/durable-state.md#deploy-a-class-migration`.
  Leave `cloudflare.durable_objects.code_update_strategy` in place. Void skips it on atomic deploys and applies it again on staged deploys.
- Find the command group in `reference/cli.md` and read its page for syntax and target.
  Use the Void CLI for Cloudflare operations. See `guide/deployment.md` for app deploys.
  For a team platform, see `guide/self-hosted-platform.md` for the Void browser installer.
  In `guide/platform/installation/`, check `prerequisites.md` and `credentials.md` for either
  method. Use `cli.md` for terminal setup, `ci.md` for automation, and `maintenance.md` for recovery.

Respect the app's saved deployment destination. A Void platform requires an explicit
`void connect <url>`. Follow the documented one-time target workflow when deploying
elsewhere. Before building on a feature a platform may have off, such as AI Search, check
`void platform status <url> --json` for it under `features`. Before moving deployed Durable State,
native Durable Objects or WebSockets, use `void info` and the relevant guide to preserve resource
names and instance keys.
For platform changes, preview with `--plan` where supported and inspect status and
events before retrying an interrupted operation.

Findings from security audits are advice from an AI review. Resolve them or change their severity
only with a reason the user gave, and never bypass a scan before public without the user's explicit
request. Scans and `void project security check` cost money and send code to a model; run them only
when the user asks.

If invoked without a task, inspect the app's structure, config and saved deployment
destination, summarize its state briefly, and ask what the user wants to work on.

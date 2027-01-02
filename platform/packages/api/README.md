# @voidcloud/api

Control-plane API and administrator UI for a Void platform.

It owns platform auth, projects, deployments, domains, secrets, provisioning, rollback, usage/account enforcement, and Deploy-on-GitHub (GitHub App connect, push-triggered builds, GitHub Actions OIDC). The worker uses Hono plus Drizzle over PostgreSQL via Hyperdrive.

## Architecture

- **Platform DB**: PostgreSQL via `HYPERDRIVE.connectionString`
- **Public API**: CLI and dashboard-facing JSON routes
- **Internal API**: resource resolution and revalidation used by other platform workers
- **Application D1 replication**: provisioning applies explicit `database.readReplication` values from the deploy manifest: true enables replicas and false disables them. Omitted leaves existing replication unchanged; new databases default to off.
- **Admin UI**: React pages under `/admin/*`, server-rendered for first load and backed by a private Fate endpoint
- **Lifecycle status**: `/admin/status` and its GET JSON endpoint project display fields from the installer-owned PostgreSQL checkpoint. Maintenance admits these routes and administrator sign-in through normal Access and admin authentication. Keep the exception narrow, retain existing Sandbox drain operator access, and keep the Fate POST endpoint and administrator writes gated.
- New installations use a single-use setup code and the identity provider selected during installation to confirm the first platform administrator. Installations still using deployment-time authentication retain the GitHub bootstrap path. See [platform login methods](../../meta/design-docs/0080-platform-login-methods.md).
- **Background work**:
  - `scheduled()` for periodic usage enforcement and rollover checks
  - `queue()` for usage-event ingestion
- **Deploy on GitHub**: GitHub App install/connect, webhook-driven builds, and GitHub Actions OIDC. Builds run in a Cloudflare Container (default; one of two plan-sized DO classes, `BuildManager` or `BuildManagerLarge`) or via GitHub Actions, queued and concurrency-gated by the `BuildScheduler` Durable Object

## Source Layout

```text
src/
  index.ts                    # Hono app, Drizzle setup, scheduled(), queue()
  worker/index.ts             # Deploy entry: default handler and Durable Object exports only
  env.ts                      # Worker env types
  schema.ts                   # Drizzle schema
  db.ts                       # Query layer
  types.ts                    # Shared types including DeployManifest
  assets.ts                   # Static asset upload/session helpers
  routing.ts                  # Routing KV updates
  cf-api.ts                   # Cloudflare API helpers
  cron-scheduler.ts           # Durable Object for project crons
  usage-counter.ts            # Durable Object for per-user usage counters
  sandbox-concurrency-counter.ts # Trusted sandbox leases and server-clock metering
  usage-queue.ts              # Queue consumer logic
  usage-auth.ts               # Platform-only signing envelope and ROUTING key bootstrap
  plans.ts                    # Installation plan catalog and effective policy resolution
  tiers.ts                    # Built-in compatibility defaults and billing-period helpers
  build-scheduler.ts          # Durable Object: global build queue + per-tier concurrency
  build-manager.ts            # Durable Objects (extend @cloudflare/containers Container): BuildManager (free standard-3 = 2/8/16) + BuildManagerLarge (paid standard-4)
  build-namespace.ts          # buildManagerNamespace: maps builds.instance_type -> the BuildManager/BuildManagerLarge DO class
  build-types.ts              # BuildConfig, BuildLogLine
  github/                     # GitHub App crypto: app-jwt, installation-token, webhook-verify, oidc-verify
  provisioning/               # Worker/resource provisioning + cleanup
  migrations/                 # Validation + remote D1 migration runner
  auth/
    deploy-token.ts           # Mint short-lived project-scoped deploy JWT (aud: "deploy")
  analytics/visit-queries.ts  # Analytics Engine SQL and response shaping for visit analytics
  routes/
    auth.ts                   # OAuth login/callback (also backfills GitHub installation -> user)
    me.ts                     # Current user
    projects.ts               # Project CRUD, migrations, logs, PG DB ops
    deploy.ts                 # Deploy pipeline (accepts api- or deploy-scoped tokens)
    delete.ts                 # Project deletion
    github.ts                 # GitHub App install/connect + per-project connection routes
    webhooks.ts               # POST /webhooks/github (HMAC-verified push/installation/workflow_run)
    internal-github-webhook.ts # fixed optional ingress operation (proof + GitHub HMAC)
    auth-oidc.ts              # POST /auth/github-oidc (verify Actions OIDC, mint scoped token)
    revalidate.ts             # Dashboard/admin ISR revalidation
    internal-revalidate.ts    # Proxy -> API ISR revalidation
    internal-resolve-resource.ts
    internal-resolve-worker.ts
    secrets.ts
    domains.ts
    usage.ts
    project-analytics.ts      # Visit analytics read and per-project off switch
  admin/
    fate/                     # Admin-only Fate schema, data loaders, typed client, and SSR snapshots
    react/                    # React page components and Void page-router entry
    routes/                   # Admin page shells, audited form actions, and log polling
    middleware/auth.ts        # Admin cookie auth + same-origin guard on every write
container/
  Dockerfile                  # node:26.12.1-slim + pinned corepack + bun build image
  build-agent.mjs             # Downloads source tarball, installs deps, runs `npx void deploy`
drizzle/
  0000_*.sql                  # Append-only migrations, generated with `db:generate`
  ...
  compatibility.json          # Runtimes verified against the current schema
  meta/_journal.json          # Migration order
  meta/snapshot.json          # Newest schema snapshot; `db:generate` replaces it
```

## Main Route Groups

### Public API

- `GET /` — server-rendered welcome page with the platform name, CLI installation and connection instructions, and links to the administrator dashboard and Void quickstart.
- `GET /health`
- `GET /auth/login`
- `GET /auth/callback`
- `GET /me`
- `/projects/*`
  - CRUD
  - `GET /projects/choices` — list accessible projects for interactive selection without deployment or traffic summaries.
  - `GET /projects/resolve?slug=...` — look up one accessible project for deploy setup. Returns `{ "project": null }` when the slug does not exist or is not accessible.
  - deploys and rollbacks
  - migrations and logs
    - Managed D1 apply submits each migration's SQL and `_void_migrations` insert in one transactional query batch. Retries require a tracking row to establish success; an existing table or column alone is insufficient. Failures retain the confirmed committed prefix in project metadata. Reconcile older untracked schema changes explicitly before retrying.
  - secrets
    - Secret changes hold the project row lock through active-Worker propagation. A nonterminal deployment or rollback lease returns HTTP 409 before storage changes; retry after that operation completes. Propagation requests time out after 30 seconds so an unavailable upstream cannot hold the project fence indefinitely.
  - domains
  - usage
  - project tokens that deploy or set secrets (`GET|POST /projects/:id/tokens`,
    `POST /projects/:id/tokens/secrets`,
    `POST /projects/:id/tokens/:credentialId/renew`, and
    `DELETE /projects/:id/tokens/:credentialId`). Listing and renewing include
    tokens that set secrets only with `?scopes=deploy,secrets`, because older
    CLIs call every token a deploy token.
  - project members and invitations
  - project Zero Trust status and owner/admin overrides
  - PostgreSQL and MySQL project database provisioning/update
  - `POST /projects/:id/prerender-token` — mint a five-minute, project-scoped token accepted only by the remote-binding proxy
  - `/projects/:id/github` — connect/inspect/update/disconnect the GitHub repo (POST/GET/PATCH/DELETE; readers may inspect, owners and project administrators may mutate)
  - `/projects/:id/email/*` — monthly usage, and the verified-recipient list the project may send to (`GET|POST|DELETE`). Adding a recipient triggers a verification email; the address only becomes sendable once the recipient consents. See [Email](#email).
  - `GET /projects/:id/analytics` — visit analytics (readers): page views per bucket, the bot split, and top pages, referrers, countries, devices and browsers, read from the dispatch `void_requests` page-view fields (`src/analytics/visit-queries.ts`). Query `range` (`24h|7d|30d|90d`), `host` (one of the project's hosts), `path` and `traffic` (`human|bots|all`, top lists only; totals and series always count humans and bots); a bad value returns 400 before any Analytics Engine call. Paths and referrers are hidden (`null`) with `PLATFORM_RUNTIME_LOGS=minimal`, including rows stored before the switch. `enabled` is the setting dispatch acts on: true only while `projects.analytics_enabled` is true and the ROUTING marker `project-analytics-off:<id>` is absent. `settingPending: true` (with `enabled: false`) means the column is on but the marker is still there, because a settings change failed part way; new page views are not recorded until the setting is saved again. If the marker read fails, the response reports the column and `settingPending: false` rather than failing the read.
  - `PUT /projects/:id/analytics/settings` — `{ "enabled": boolean }` (owners and project administrators). Writes `projects.analytics_enabled` and the ROUTING marker `project-analytics-off:<id>` that dispatch reads, ordered so a failure leaves collection off: off puts the marker, then commits the column; on commits the column, then deletes the marker under the project row lock. A marker write that keeps failing returns 503 and sending the setting again repairs it; until then `GET` reports `settingPending`. Turning analytics off stops new page-view fields; stored rows stay until Analytics Engine retention drops them. Project deletion removes the marker.
- `GET /usage`

Project usage, account usage and visit analytics endpoints return HTTP 503 when upstream analytics are unavailable, so clients can distinguish missing data from zero usage.

Project authorization resolves the implicit owner from `projects.user_id` and
shared access from `project_members`. Readers can inspect, collaborators can
deploy and manage deploy prerequisites, project administrators additionally
manage domains, email, GitHub, and membership, and only the owner can delete.
The owner's plan, quota, and suspension state govern every role's work.

### Deploy on GitHub

- `GET /github/install-url` (auth) — start GitHub App installation
- `GET /github/installations` (auth) — installations accessible to the user
- `GET /github/callback` (public, HMAC-signed state) — App install callback
- `POST /webhooks/github` (public, HMAC-verified) — `push` queues a container build and pokes the scheduler; `installation`/`installation_repositories` sync access; `workflow_run` completes GitHub Actions builds
- `POST /auth/github-oidc` (public) — verify a GitHub Actions OIDC token, create the Actions build row, and mint a scoped `VOID_TOKEN` (`{ oidcToken, project }` -> `{ token, projectId, buildId }`)

The webhook and OIDC endpoints return `503` when the GitHub App secrets are unset,
so the worker runs without them. Do not add an Access `Everyone` or path bypass
policy to the API hostname. For an Access-protected source installation, deploy
the standalone `src/github-webhook-ingress.ts` Worker with
`wrangler.github-webhook-ingress.jsonc`. It validates the raw GitHub HMAC and
forwards only `POST /internal/github-webhook` over its `API` service binding with
a short-lived, body-bound proof. The API revalidates that proof and the GitHub
HMAC. See [Platform Development](../../meta/development/runtime.md#optional-github-webhook-ingress-for-access-protected-apis).

### Service-to-service API

- `POST /internal/github-webhook` — optional ingress only; requires the dedicated
  time-bounded ingress HMAC and the original valid GitHub signature
- `POST /internal/revalidate/:projectId`
- `POST /internal/resolve-resource/:projectId`
- `POST /internal/resolve-worker/:projectId` — resolve the active deployment's versioned worker; static active deployments report that no worker exists
- `POST /internal/verify-prerender-build/:projectId` — live-check that a prerender JWT's user, build, and deploy credential are still active
- `POST /internal/verify-owner/:projectId` — legacy URL that live-checks the caller's project deploy capability

`resolve-resource`, `resolve-worker` and `verify-prerender-build` authenticate
the proxy with its own key (`x-void-proxy-internal`) and do not accept project
tokens. `revalidate` checks the project token forwarded by the proxy against
the project's accept floor (see the proxy README).

### Operator API

`/operator/v1` exposes administrative operations as JSON. `POST /session`
explicitly exchanges a full API session for an administrator into a one-hour,
origin-bound `operator` bearer token. The database stores revocable session IDs;
every request verifies expiry, current role, and administrator suspension.
`POST /session/logout` revokes the current session. Browser cookies and project
deploy tokens cannot authenticate this API, including in development bypass mode.

Routes under `src/operator/` share user/project/access and operational services
with `src/admin/routes/`. Operational POSTs accept `dryRun: true` for validation
and a concrete preview without side effects. CLI and browser mutations persist an
audit intent before execution and its outcome afterward. `/system/events`
paginates those records. Audit targets contain JSON-encoded, action-specific
identifiers and bounded change arguments; unrelated request fields and
credentials are excluded. JSON errors use `{ error, message, details? }`;
partial external failures report completed work instead of silently retrying.
Requests are bounded to 32 KiB, list pages to 100 rows, and responses disable
caching.

`GET /operator/v1/email/projects/:project/logs` provides administrator access to
retained receipt and recipient outcomes, with `page` and `limit` pagination.
Accept a current project ID or slug; deleted projects remain inspectable by ID
until ledger retention expires. Responses exclude message content and credentials.

`POST /operator/v1/projects/:id/owner` previews or applies an ownership transfer through the
same service used by the browser admin UI. The database transaction updates the
owner and ownership periods atomically; usage counters and routing converge
afterward, and retries repair an already-committed transfer without moving its
billing boundary.

Managed Sandbox disablement uses `void platform system sandbox-drain`. The
preview inventories bounded pages of deployment manifests and container
resources without writing. Apply closes the activation gate, cancels active
Sandbox deployments, and deletes only container applications corroborated by a
managed dispatch binding. A leased PostgreSQL checkpoint advances each page and
requires two passes, so incomplete and concurrent runs resume without accepting
stale completion. A probe-authenticated installer preflight trusts that database
checkpoint; platform activation must remain closed until it reports complete.
Operator retries terminalize an abandoned ordinary cancellation after its
10-minute grace period. Protected cutovers wait 90 minutes before ownership is
fenced and external state is compensated; retryable rollback leases are adopted
through their database owner token and reconciled to the committed deployment.

Integration tests cover operator authentication, tenant operations, operational
parity, dry runs, and capability guards in `test/integration/operator-*.test.ts`.

User deletion, demotion, and manual suspension preserve at least one active
administrator. Short PostgreSQL transactions serialize the check and access
revocation before external cleanup. Deleting an administrator first demotes the
account; failed cleanup retains that revocation and reports it as a partial
result. Project teardown checkpoints still commit independently. Automatic quota
suspensions retain administrator access and cannot overwrite manual suspension.
The CLI and browser UI return the same last-administrator rejection, with no
recovery or promotion bypass.

### Admin UI

- `/admin/users`
- `/admin/projects`
- `/admin/builds/:id` — build detail page (live log panel for container builds; GitHub link for `github_actions`)
- `/admin/builds/:id/logs?since=N` — build-log poll endpoint backing the live tail; container builds front the `BuildManager`/`BuildManagerLarge` DO's read-only `GET /logs?since=N` (routed by `instance_type` via `buildManagerNamespace`), `github_actions` builds return the external `logs_url`
- `/admin/deployments`
- `/admin/email/:projectId` — per-project email usage, caps, inbound/outbound suspension, and destination list
- `/admin/signup-control`
- `/admin/config/plans` — installation plan catalog, reviewed edits and management actions, and resumable account updates

## Auth Flow

`GET /auth/login?redirect=...&provider=<connection-id>` starts an enabled
login method. Configurable installations read GitHub, Google, OIDC, or
Cloudflare Access connections from the database; older installations retain
their deployment-time GitHub/Google configuration. After callback, the API
validates the signed state and provider identity, then signs in the linked
account or applies the installation's signup policy to a new account. In a
configurable installation, a matching email address does not automatically
link another login method; users link it explicitly with `void account link` or
the optional dashboard's **Account** page.

A successful login signs a JWT and redirects back:

- dashboard redirects receive a short-lived `?code=...` for `POST /auth/exchange`
- new CLI redirects with `code_challenge_method=S256` receive a short-lived `?code=...` for `POST /auth/cli/token`
- the legacy deployment-time auth path also accepts localhost redirects without PKCE and returns `?token=...`. Configurable login requires PKCE

The CLI entrypoint is `void auth login`, not `void login`.

Dashboard auth uses the same JWT model, stored in the dashboard's `__Host-void_token` cookie. The admin dashboard stores its session in `__Host-admin_token`.

## Deploy Flow

`POST /projects/:id/deploy` handles both worker and static deploys. Before either branch runs, the deploy endpoint validates the manifest wire-shape — including `redirectRules` / `fallbackRules` structure and destination constraints (path-absolute, no embedded query on `status: 200` entries) — so malformed routing rules are rejected before any resources are provisioned. See [`src/routes/deploy.ts`](./src/routes/deploy.ts).

Queued deployment input uses the existing R2 staging marker
`deployment-inputs/<projectId>/<attemptId>/receipt-void-platform-<kind>`, where
`kind` is `spa` for SPA manifests, `worker` for apps with Worker modules, or
`static` for other apps without Worker modules. The marker
identifies prepared deployment attempts, including cached redeploys and attempts
that fail after staging; it does not attest admission or live publication.
Queue redelivery reuses the input without writing another marker. HTTP retries
can stage new input, and R2 retries can repeat a write for the same key.
Synchronous runtimes without `DEPLOYMENTS_QUEUE` do not stage these markers.
The object remains under its original input prefix, so cleanup also handles
older `receipt` markers. No additional R2 write or analytics binding is needed.

### Worker deploys

1. validate the actor's deploy capability and the owner's deploy limits
2. provision bindings and queues from the manifest
3. upload the Worker’s static assets through the Cloudflare asset upload session
4. verify the project-scoped R2 mirror and write the serving manifest to `ROUTING` for the [dispatch fallback](../../meta/design-docs/0066-wfp-asset-r2-fallback.md)
5. upload a versioned worker: `user-{slug}-{deploymentId}`
6. call `POST /__void/migrate` on that new worker, with each request bounded by the time left in a queued run
7. prewarm up to 1,000 ISR pages, skipping any page that takes over 30 seconds or is still waiting at the run deadline
8. update routing KV (with `assetManifestId`) and active domains only after migrations succeed
9. mark the deployment live and run retention cleanup (evicts mirrored assets + serving manifests for deployments dropped from the retention window). Evicted ISR entries are bulk-deleted after `done`

### Static/SPA deploys

1. content-address assets by hash
2. issue presigned uploads for missing project-scoped R2 objects and verify placement before publication
3. write a manifest to `ROUTING`
4. point routing at `staticDeploymentId` instead of a worker

## Deploy on GitHub

Connect a repo through a GitHub App; a `git push` then builds and deploys automatically.

- **Connect**: an owner or project administrator installs or joins the App (`/github/install-url` -> `/github/callback`) and links a repo they can access via `/projects/:id/github`. The connection records that authorizing user and is invalidated if they lose that level of project access. Installation-to-user mapping lives in `github_installations`; the OAuth callback backfills it on sign-in.
- **Trigger**: `POST /webhooks/github` verifies the HMAC signature, then on `push` writes a `builds` row and pokes the `BuildScheduler`.
- **Executors** (per `github_connections.build_executor`, default `container`):
  - **CF Container** — `BuildScheduler` (global, alarm-driven queue with per-plan concurrency from the installation catalog) atomically claims a build and starts its configured instance size: `BuildManager` (`standard-3` = 2 vCPU / 8 GiB / 16 GB) or `BuildManagerLarge` (`standard-4` = 4 vCPU / 12 GiB / 20 GB). The class is routed by the persisted `builds.instance_type` (`standard-3` / `standard-4`, captured from the effective plan at admission) via `buildManagerNamespace` in `build-namespace.ts`; cancel and reaper paths use the same picker, so they address the same class the build started on. `BuildManagerLarge` extends `BuildManager`, which extends `@cloudflare/containers` `Container`, enforces a timeout alarm, and persists status to Postgres via Hyperdrive.
  - **GitHub Actions** — `void init --github` scaffolds a workflow that calls `POST /auth/github-oidc`; the verified job runs `void deploy` and reports back via the `workflow_run` webhook.
- **Build mechanism**: both executors run the real `void deploy` CLI with a short-lived, project-scoped deploy token (`aud: "deploy"`, minted by `auth/deploy-token.ts`). There is no artifact-upload endpoint; `routes/deploy.ts` is unchanged. The container agent (`container/build-agent.mjs`) downloads the source tarball, installs deps, and runs `npx void deploy --project <slug>` with `VOID_TOKEN` + `VOID_API_URL`.
- **Check Run**: container builds publish a "Void Build" GitHub Check Run (head SHA = the build's `commit_sha`/webhook `after`), created `in_progress` at build start and finalized `success`/`failure`/`cancelled` at every terminal site. Best-effort — a Check Run API error never fails or perturbs a build/deploy. `details_url` is the application URL derived from the configured `SITE_DOMAIN` for the in-progress/success/failure states (omitted on cancel). The helper (`github/check-run.ts`) is executor-agnostic; Actions check-runs are deferred (the native workflow check already covers them) and the helper is ready for a future PR. Configure Checks write permission and the relevant webhook subscriptions when enabling this integration. `builds.check_run_id` has no index (nothing queries by it — deferred).
- **Build logs**: `BuildManager` pulls container stdout/stderr into the DO with a `pollLogs()` loop — a non-starting `getTcpPort().fetch()` against the agent's paged `GET /logs?since=N` (deliberately NOT `containerFetch`, which would auto-resurrect an exited container) on a ~1s cadence, advancing its cursor only after SQLite ingestion and feeding the SQLite `logs` table + WebSocket fan-out. On natural exit, the agent keeps its control server alive with an 8s idle deadline that resets only when the acknowledged cursor advances and a 120s non-resettable absolute cap. After a moving final page, the same pull callback sends one empty follow-up request so `since=<last ingested seq>` acknowledges durable ingestion without waiting another tick. Forced teardown instead single-flights the whole join, fresh bounded pull, liveness recheck, and signal sequence so concurrent callers cannot ingest after the termination marker. The DO also serves a read-only `GET /logs?since=N` -> `{ lines, lastSeq }`. The admin build views (below) consume this; `github_actions` builds have no DO log store and link out to their GitHub Actions run.

## Email

Projects send and receive mail through `void/email`. The API authorizes routing, consent, suspension, and quota reservations in PostgreSQL. The proxy submits outbound mail, and the dedicated email gateway authenticates inbound zone traffic and dispatches it to the active project worker.

### Sender identity is per-environment

The platform mail domain is a configured var, `EMAIL_SENDER_DOMAIN` — never a literal in code. Production and staging run different domains (`mail.void.cloud` / `mail.voidcloud.dev`), and the proxy builds its sender regex from the same var, so a hard-coded domain would make a staging send unroutable.

A project's sender address is `<slug>+noreply@<EMAIL_SENDER_DOMAIN>`. Deployed user workers receive the two halves as plain-text bindings:

- `__VOID_EMAIL_DOMAIN` — the value of `EMAIL_SENDER_DOMAIN`
- `__VOID_PROJECT_SLUG` — the project slug, injected for **every** project (it predates this feature but used to be sandbox-only)

The runtime defaults `from` from those two bindings and refuses to send when either is missing, rather than falling back to a baked-in domain.

### Who a project may send to

`email_destinations` records consent per project and recipient. Admission reads verified destinations, current ownership, and installation policy from PostgreSQL. The default shared-sender policy requires verified destinations; operators may allow exact external domains or all external recipients, for the platform or for one project (`email_project_controls.recipient_policy`). Destinations on the platform’s shared mail domain always require project consent. Custom senders may send externally when their domain and credential are ready, subject to transport capability, suspension, and quotas.

KV contains routing and policy hints; it cannot authorize a send. Cloudflare destination addresses are account-level, so upstream cleanup occurs only after the last project reference is removed.

### Quotas and outcomes

`emailProjectControls` holds suspension and per-project limits. Admission atomically records a deduplicated action, reserves quota in `emailMonthlyUsage`, and creates per-recipient states in `emailActionRecipients`. The defaults are 200 recipient attempts per UTC month and 10 per minute. Direct sends and inbound actions use the same ledger.

Only reservations that never started can be cancelled and refunded. Started or uncertain submissions retain their quota and are never automatically replayed. Suspension blocks new attempts; already-started submissions may finish. `emailReceipts` records inbound processing, and unresolved attempt records preserve the removal fence after detailed logs expire.

### Operator page

`/admin/email/:projectId` displays current-month recipient attempts and inbound receipts, effective limits, sender identity, verified destinations, and custom-domain readiness. Operators can suspend email, change monthly or burst limits, revoke destination consent, and manage domain operations. A blank limit restores the default.

Destinations are added through the owner/project-administrator `POST /projects/:id/email/destinations` consent flow. Operators cannot consent on a recipient’s behalf. Incomplete provider operations retain their operation ID and outcome for reconciliation or audited recovery; the page must not report them as completed.

Shared inbound recipient creation has the same explicit recovery boundary:
operators discover intents with `void platform email shared-recipients`, inspect
the exact provider resource, and use `shared-recipient-resolve --plan` before
applying an attested outcome. Recovery waits at least 24 hours, requires the
original execution to have ended, and pins the inspected identity and attempt.
Not-applied recovery requires provider-audit evidence as well as repeated
absence readback. Applied recovery records only the exact owned rule ID.
Recovery performs no provider writes and keeps deleting projects closed; normal
reconciliation or cleanup verifies the remaining work. Operator intents and
outcomes use the existing `operator_events` audit.

Allocate shared inbound rules only for the validated incoming manifest or an
active live deployment declaring `emailProtocolVersion: 1`. Project creation
and send-only apps must not allocate them. Scheduled repair filters eligible
deployments before its batch limit. Preserve existing ownership records for
rollback and deletion cleanup when a later deployment removes its handlers.

Every admin write is additionally same-origin checked in `admin/middleware/auth.ts` before authentication runs; a `POST` whose `Origin` (or, failing that, `Referer`) does not match the request host is rejected with `403`, as is one that carries neither.

## Usage and Plan Enforcement

- **Deploy/day limits** are checked from the platform Postgres database.
- **Request usage** is counted asynchronously through `USAGE_QUEUE` and the `UsageCounter` DO.
- **Usage provenance** is authenticated before accounting. The API health check
  creates a purpose-separated signing key in the private routing KV; dispatch
  and the API-owned sandbox lease counter sign every accepted queue envelope.
  The consumer resolves project ownership and the canonical slug from Postgres,
  validates finite nonnegative quantities, and acknowledges unsigned or invalid
  frames without applying them.
- **Sandbox runtime** comes from the API-owned lease clock at acquire, heartbeat,
  release, and stale-lease cleanup. Each lease generation publishes cumulative
  intervals, so reordered messages and retries count elapsed time once. Separate
  durable receipts are committed atomically with account totals and survive billing
  rollover. Signed intervals and receipts expire after eight days; expired usage
  cannot be replayed after its receipt has been pruned.
  Tenant Workers do not receive the usage queue producer or account identity
  bindings. Workers deployed by older platform versions may still have the
  dormant producer binding; their unsigned SDK frames are ignored. Redeploying
  removes those legacy bindings but is not required for trusted gate metering.
- **Scheduled rollover** advances each usage counter's billing period, lifts expired
  request suspensions and refreshes the counter's project set
  (`src/usage-rollover.ts`). Each slice spends at most 200 KV operations and 300
  subrequests and saves its cursor in platform settings. The hourly pass visits users
  suspended for request or sandbox usage. A counter with an AI or Browser Run block
  checks its billing period on its own alarm. Every user is visited once a day. A pass
  that does not fit the hourly slice keeps the two-minute tier armed until it finishes.
- **Per-request runtime limits** are carried in routing data and enforced by `dispatch`.
- **The two-minute cron is idle unless armed.** It returns before opening a
  database connection when the `fast-maintenance` marker is absent from routing
  KV, so an idle installation lets a scale-to-zero PostgreSQL suspend. A
  mutating API request, a deployment Queue delivery, or a tick that left work
  unfinished arms it for 30 minutes (`src/fast-maintenance.ts`). Work created
  any other way, such as a row written directly to the database, waits for the
  hourly cron. A new fast-tier step that must keep running past that window
  sets `fastTier.unfinished` in `scheduled()`, and only for work that ends by
  itself.

Build cancellation invalidates pending startup immediately. If container startup
has already begun, the manager stops any late producer before publishing final
log completion. Startup claims and recovery reads are bounded; terminal recovery
still releases container capacity when Postgres is unavailable.

## Admin UI

The admin surface is built into this worker under `/admin/*`. Use `@nkzw/design`
for controls and the shared views in `src/admin/react/views/` for cards, tables and
forms. The browser build includes the styles and fonts. Both Worker builds skip
the font imports when rendering the same components on the server.

For installed platforms, System Status probes the proxy through the private
`PLATFORM_PROXY` service binding while the installer separately verifies its public
URL. The binding is attached only during enabled cutover, after the proxy exists,
so API/proxy bootstrap does not introduce a circular provisioning dependency.
Older deployments without the binding retain the HTTP probe fallback.

Project Zero Trust verifies and reuses an existing exact dispatch `/health`
Access exception without taking ownership. Its saved application name differs
from the committed project-owned creation name; reconciliation never updates
that external application, and disabling project protection never deletes it.

The installer calls `/internal/platform/app-access` with its private probe proof
and a purpose-bound HMAC over the installation ID and request body, using a separate
setup secret that is never published as a Worker variable,
while app traffic is gated. A database receipt records the initial choice before
provider writes and marks it complete only after live Access verification. Completed
receipts make upgrade/retry calls preserve administrator changes. Public-only rules
use scoped bypass applications in Default-Deny accounts; their custom-domain rules
are managed with the same project reconciliation and ownership checks.

Uninstall calls `/internal/platform/app-access/turn-off` with the same probe proof
and setup secret under its own HMAC purpose. It runs the normal Zero Trust disable
only while no platform user exists, so an installation whose first administrator
never signed in can still be removed. First administrator setup does not wait
for it, so the route reports a user who appeared during the disable, and the CLI
then stops the uninstall. The CLI calls it before it takes the Zero Trust lock,
because the disable claims the same lock.

The browser uses `POST /admin/fate` for administrator page data. It runs under the
existing admin-cookie and same-origin middleware, while the CLI/operator API
stays on `/operator/v1`. First loads hydrate a request-scoped Fate snapshot into
the React adapter. Navigations reuse the page shell and read from the current
admin session's Fate cache. The freshness windows in `src/admin/fate/views.ts`
range from five seconds for build and deployment data to a minute for the plan
catalog and CLI versions. A visit after that window shows cached data while
Fate refreshes it. Form submissions reload the page with a fresh cache.

Typeahead searches and log polls use `retention: 'mounted'`. Hold each request
through `readView` and release it in `finally` so old search terms and log
cursors can be collected without evicting recently visited pages.

Hovering or focusing a link can fetch its shell and data before navigation.
Only add read-only destinations to `src/admin/react/prefetch.ts`. Some GETs
start operations or run external checks. Traffic analytics stay deferred until
the dashboard renders. If analytics or a project's security details fail to
load, the rest of the page remains available.

The Fate schema and loaders live in `src/admin/fate/`. The generated client is
`src/admin/fate/client.generated.ts`; rebuild it through
`scripts/build-admin-client.mjs` when changing Fate roots or types. Keep page
loaders restricted to their matching `/admin/*` paths. Pass the full Fate
resolver input to sources to preserve request limits and field errors.

Fate 3 uses native HTTP protocol 4. Send `Content-Type: application/json` on
POST requests. Define query arguments with Valibot in `args` and validate
direct reads by ID in the source, since they bypass the query schema.

Deploy the API Worker and its bundled admin assets together. When changing
protocol versions, update the `?fate=4` cache key on the client script and the
hand-written request fixtures. Refresh open admin tabs after an upgrade or
rollback. The dashboard keeps its cache in memory and has no offline write
queue to migrate.

`src/admin/fate/client.ts` registers the client schema before requests or
hydration, in both server rendering and the browser. It owns deployment-log
controls as per-deployment client fields; refetching server data preserves them
until the admin session/client ends. Memo fields derive typeahead suggestions
and formatted manifest JSON, sharing results across views until their selected
dependencies change. Child views must be spread into their parent views so
Fate can supply the corresponding masked refs. Health uses an observed request
to render cached results immediately while reporting background refresh errors.

Notable sections:

- user search, plan changes, suspension controls
- project and deployment inspection
- deployment log history and Live Tail. Switching between them cancels the previous read.
- per-project builds. The container build page polls the Fate `buildLogs` query and refreshes build details on status changes without resetting the log cursor. GitHub Actions builds link to their external logs.
- per-project email page (linked from the project detail view): usage, caps, inbound/outbound suspension, destinations
- signup restrictions and allowlists
- project Zero Trust page (saved state; the "Check with Cloudflare" link adds `?check=1` for a live Access check) with configure, reconcile, and disable, plus a Zero Trust section on the project detail page (saved state only) with protect, make public, and reconcile
- CLI version deployment history

Admin writes are same-origin guarded: `admin/middleware/auth.ts` rejects any non-`GET` request whose `Origin`/`Referer` host does not match the request host, before the cookie is even read.

## Local Setup and Secrets

From the repository root, with PostgreSQL and its client tools available:

```sh
vp run build:core
vp run --filter @voidcloud/api setup --admin-email dev@example.com
vp run --filter @voidcloud/api dev --local --enable-containers=false --host localhost --port 8787
```

Open `http://localhost:8787/admin/`. Setup creates the local database, applies
migrations, and seeds the administrator. It writes development-only configuration
to the ignored API `.dev.vars` and dashboard `.env` files. See
[Platform Development](../../meta/development/README.md) for local
frontend setup and installing a runtime built from a fork.

Use the platform installer for deployed configuration. The values below depend
on the capabilities and bindings enabled in that installation.

Secrets used at runtime:

- `CF_API_TOKEN`
- `CF_ACCOUNT_ID`
- `CF_ZONE_ID`
- `JWT_SECRET`
- `EMAIL_SIGNING_SECRET` (email-enabled installations)
- `PROJECT_SECRET_KEYS_JSON`
- `PROJECT_SECRET_ACTIVE_KEY_VERSION`
- `GITHUB_CLIENT_ID`
- `GITHUB_CLIENT_SECRET`
- `GOOGLE_CLIENT_ID`
- `GOOGLE_CLIENT_SECRET`

`PROJECT_SECRET_KEYS_JSON` is a JSON object mapping key-version strings to base64-encoded 32-byte AES keys. `PROJECT_SECRET_ACTIVE_KEY_VERSION` selects which version is used for new project-secret writes.

`GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` are the OAuth app used for **user sign-in**. They are distinct from the Deploy-on-GitHub App secrets below.

Optional vars:

- `AUTH_REDIRECT_URI`
- `DASHBOARD_URL` — optional frontend origin for project links
- `PLATFORM_DISPLAY_NAME` — name shown on onboarding pages and emails
- `EMAIL_FROM` — optional sender override for the `EMAIL` binding. Without it, an installation sends from `noreply@<EMAIL_SENDER_DOMAIN>` with `PLATFORM_DISPLAY_NAME` as the name
- `VOID_PROXY_SERVICE`
- `SITE_DOMAIN`
- `EMAIL_SENDER_DOMAIN` — platform mail domain for this environment (`mail.void.cloud` in production). Set on the proxy worker too, and handed to deployed user workers as `__VOID_EMAIL_DOMAIN`. See [Email](#email).
- `GITHUB_APP_ID` — Deploy-on-GitHub App identifier
- `GITHUB_APP_PRIVATE_KEY` — PKCS#8 PEM (convert GitHub's PKCS#1 with `openssl pkcs8 -topk8 -nocrypt`)
- `GITHUB_APP_SLUG` — App slug, used to build the install URL
- `GITHUB_WEBHOOK_SECRET` — HMAC secret for `POST /webhooks/github`
- `GITHUB_WEBHOOK_INGRESS_SECRET` — separate HMAC secret shared only by the API
  and optional standalone webhook ingress; required on both Workers when used

The GitHub App secrets are optional: when unset, `/webhooks/github` and `/auth/github-oidc` return `503` and the rest of the worker runs normally. They are the App for Deploy-on-GitHub, separate from the sign-in OAuth app above. The ingress secret is also optional and does not enable any route unless the standalone Worker and service binding are configured.

The core installer includes the email gateway and enables platform email when
both `VOID_EMAIL_SENDER_DOMAIN` and `VOID_EMAIL_SHARED_ZONE_ID` are configured.
It sets `AUTH_REDIRECT_URI` to the platform's OAuth callback URL, and it sets
`PLATFORM_DISPLAY_NAME` and `EMAIL_SENDER_DOMAIN`. Platform mail uses the origin
of `AUTH_REDIRECT_URI` for links and comes from
`noreply@<EMAIL_SENDER_DOMAIN>`; an installed platform does not default to Void
Cloud senders or dashboard links. Do not set these values or `EMAIL_FROM` on
installed Workers in the Cloudflare dashboard. The next lifecycle command stops
until the operator lets Void replace that change; see
[Platform Workers changed outside Void](../../../docs/guide/platform/installation/maintenance.md#workers-changed-outside-void).

Administrators manage access with `void platform signup` and `void platform invitation`. Signup eligibility comes from the installation's own allowlist and bootstrap administrator configuration.

## Tests

Unit coverage includes provisioning, JWT/auth helpers, deploy manifest validation, usage counters, cron scheduling, legacy D1 migration helpers, and Deploy-on-GitHub crypto (App JWT, installation token, webhook HMAC verification, OIDC verification) plus the scoped deploy-token minting.

Integration coverage includes:

- auth and `/me`
- project CRUD
- deploy/rollback/revalidation
- custom domains and secrets
- admin dashboard
- scheduled usage enforcement
- GitHub App connect/webhook/OIDC routes and the `BuildScheduler` queue/concurrency behavior

## Managed Durable Object classes

Every Durable Object class an app exports runs in its own stable dispatch Worker, `void-do-<project>-<hash>`, because each deployment uploads a new application Worker whose own namespaces would start empty. Manifest version 4 declares the classes in `durable-objects/`. `hostRoomAndLiveClasses` adds the WebSocket and `void/live` classes to them on the platform, so clients of any version get this. The Sandbox has its own controller Worker.

Clients supply class and binding names; namespace IDs are server-owned. The API records a project resource before provisioning its stable dispatch Worker, then verifies the project marker and pinned namespace before changing or deleting it. Tenant code stays inside the installation's dispatch namespace; each stable Worker's default fetch returns 404.

Cutover, rollback, and recovery reconcile class code under the project lock. Removed classes become inactive and retain storage until the class or the project is deleted. Deployment retention removes release bundles without removing these project resources. A project can have at most 32 classes.

Deleting a class takes two requests. `GET /projects/:id/durable-objects/:className/deletion` returns what would go and a `confirmation`, a digest of the storage's namespace, the version (`xmin`) of the class's row and the deployments that lose rollback. The row is updated before the class moves to a deployment, even if that move then fails, so a confirmation ends once a deploy or rollback used the class again. `DELETE /projects/:id/durable-objects/:className?confirmation=…` computes it again. Both call `authorizeClassDeletion` under the project lock, so a delete never acts on what was only true when someone looked.

The delete commits first: it removes the resource row, stops retaining the bound deployments, records the audit event and queues the cleanup. The database goes first because a resource row without its Worker stops every later deploy and rollback. `finishDurableObjectDeletion` then deletes the stable Worker, which deletes its storage. Its job ends only when Cloudflare answers that the Worker is gone, or when an earlier platform release has deployed the class again, which cancels the deletion. The hourly cleanup retries it, and a deploy that adds the class back finishes it first. All of them hold the project lock. The job has its own kind, so a platform rolled back to an earlier release leaves it alone.

A row without a `namespaceId` belongs to a class that a failed deploy never finished creating. It isn't listed or counted, and deleting it removes a Worker its upload may have left. A deployment retired with its class keeps its Worker for five minutes, because dispatch can still route to one that was just replaced. Until its job has run, no other cleanup removes that Worker.

Deployments from before rooms and live were hosted this way list no such classes and still hold their own. Rolling back to one leaves the stable Workers idle, and the next deployment returns to them. The stored manifest keeps `websocket.migrations` and `live.migrations` for one reason: a platform rolled back to such a release plans the next deployment's migrations from them.

Release modules and encrypted binding metadata are stored under the deployment's private `worker-bundles/` R2 prefix. Snapshot ciphertext is bound to the project and deployment; module hashes are checked before replay. Keep encryption key versions available for every retained snapshot. Publication reads the retained application Worker's current proxy token, and token rotation patches active class Workers before revoking the old generation. Setting or deleting a project secret updates the live application Worker, then the live release's snapshot, then its class Workers, so a class Worker moved back to that release keeps the change. Rollback changes code, never stored data.

A queued deployment moves the class Workers to the release after the application upload, four at a time, each from the release's module pack. The moves have their own deadline, 3.5 minutes past the run's upload deadline, so a long application upload can't leave them too little time. See [release module packs](../../meta/design-docs/0098-durable-object-release-packs.md#time-for-host-moves-in-a-queued-run).

## Connected apps

Registered confidential OAuth clients use code + S256 PKCE with identity-only grants. Each publish requires Void consent for an exact artifact and project, then uses an audience-separated, revocable credential and a durable deployment receipt. Admin registration/disablement lives at `/admin/connected-apps`; user disconnection lives at `/oauth/connections`. See [the design record](../../meta/design-docs/0091-connected-apps.md) and [operator guide](../../../docs/guide/platform/administration/connected-apps.md).

# @voidcloud/proxy

Shared proxy worker for platform-owned capabilities: AI metering, Browser Run Quick Actions, ISR revalidation, remote D1/KV/R2 access, and platform email submission. The dedicated email gateway owns inbound routing and reuses the proxy's admission and provider helpers.

## Architecture

- **AI traffic** goes through AI Gateway so usage cannot bypass platform metering.
- **Browser Run** reaches tenants only as a service binding to the `BrowserRun` entrypoint (`src/browser.ts`). The API fixes the project ID in the binding props at upload, so tenant code cannot claim another project. The entrypoint runs Quick Actions on the default browser with the account `BROWSER` binding and refuses Browser Sessions, the `json` action and alternate browser backends.
  - **Monthly allowance:** each call sends its `X-Browser-Ms-Used` time as a signed `proxy-browser` event to the usage queue. `UsageCounter` in the API totals it per account and writes `browser-block:<projectId>` to `ROUTING` when the plan allowance is reached. The same time goes to the requests dataset for usage pages. New projects and previews attach to the account counter at creation and inherit its current block. Before uploading a browser binding, the API confirms that the counter has published the project’s rate for its current plan. For projects that predate Browser Run, the first browser deployment publishes the rate even if the hourly reconciliation has not run yet.
  - **Rate limit:** each project gets one of the Quick Action rates Cloudflare gives an account. `BROWSER_RATE_LIMIT` allows 300 calls per 10 seconds (Workers Paid, 30 per second) and `BROWSER_RATE_LIMIT_FREE` allows 1 call per 10 seconds (Workers Free). The API publishes the project's rate to `browser-rate:<projectId>` in `ROUTING`: `1` selects the Free binding, `0` skips the limit, and `300` or a missing key selects the Paid binding. The rate is the project's own override (`void platform project browser-rate`) or its plan's `browserRequestsPer10Seconds`. It is published when a project is created, by `UsageCounter` on each scheduled `/init`, on a plan change and on a transfer, and when an operator sets the override. The bindings count per Cloudflare location and are approximate. Because their limits are fixed in `wrangler.jsonc` and `packages/platform/src/worker-config.ts`, a plan accepts only these rates; keep the period equal to `BROWSER_RATE_LIMIT_PERIOD_SECONDS`.
  - **Rollback:** roll the proxy and the API back together. An API that predates `proxy-browser` events acknowledges them without counting, and a proxy without the entrypoint breaks the tenant binding.
- **ISR revalidation** forwards to the API worker over a service binding.
- **Remote bindings** resolve the active deployment on every operation, then try its user worker via `DISPATCH` and `/__void/*`. Read operations can fall back to Cloudflare REST APIs when native dispatch is unavailable.
- **Resource resolution** happens through internal API endpoints, not direct DB reads inside the proxy.
- **Email** submissions use the API’s PostgreSQL admission ledger. Shared senders use the platform `send_email` binding; custom senders use scoped credential leases. Inbound mail enters through the dedicated email gateway, which resolves exact-domain authority through the API before dispatch. Tenant workers hold neither mail bindings nor customer credentials.

```text
Deployed user worker            Proxy                       Downstream
┌────────────────────┐         ┌────────────────────┐      ┌────────────────────┐
│ ai.run()           │────────▶│ /ai/*              │─────▶│ AI Gateway / AI    │
│ quickAction()      │────────▶│ BrowserRun (RPC)   │─────▶│ Browser Run        │
│ revalidate()       │────────▶│ /revalidate        │─────▶│ void-api           │
│ remote D1/KV/R2    │────────▶│ /d1/* /kv/* /r2/*  │─────▶│ user worker / CF   │
│ sendEmail()        │────────▶│ /email/send        │─────▶│ CF email service  │
└────────────────────┘         └────────────────────┘      └────────────────────┘
```

## Authentication

Project requests use these authentication paths:

| Path            | When               | Auth                                                                                                                                                                                               |
| --------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Service binding | Deployed Void apps | Project token (`aiToken`), checked against the project's accept floor; see [Project tokens](#project-tokens); requests use bare hosts (`https://ai-proxy`, `https://proxy`, `https://email-proxy`) |
| HTTPS           | Local development  | `Authorization: Bearer <session>`, a platform session (`void_s_…`) with deploy access to the project                                                                                               |
| HTTPS           | Managed prerender  | `Authorization: Bearer <credential>`, a project credential (`void_p_…`) with the `bindings` scope                                                                                                  |

The API checks bearers against its session and credential store.
Every bearer goes to the API's `POST /internal/authorize-proxy`, signed
with `x-void-proxy-internal` over the exact request body. The API answers with
a grant or a refusal `{ error, message }`, which the proxy relays with its
status (401 `invalid_token` or `session_revoked`; 403 `forbidden`,
`credential_revoked`, `deploy_build_inactive`, `parent_credential_inactive`,
`credential_scope_missing`, `credential_project_mismatch` or
`company_identity_required`; 503 `project_token_state_unavailable` when a
tenant token from before key rotation can't be checked). If the route cannot be
reached or answers anything else, the proxy fails closed with 503
`authorization_unavailable`.

HTTPS callers must send `Authorization: Bearer`. A request to a public hostname
without it gets 401 unread, and the bearer is checked (without a project)
before the body is read, so an invalid bearer never has its body buffered. The
proxy's origin goes with every check and is the Cloudflare Access audience when
the platform is protected; a `Cf-Access-Jwt-Assertion` header is forwarded.

Project-scoped POST routes require `projectId` in the JSON body. The public
`GET /health` route has no project body, and `/email/verify-receipt` checks a
separate internal proof. A credential grant names its project, and the proxy
refuses any other `projectId` with 403 `credential_project_mismatch`. A session is checked
again with the `projectId` for deploy access; long streamed responses repeat
that check as they deliver, so a removed member's stream ends. Credentials are
not valid at deployment or project-management APIs, and one minted for a
prerender stops working as soon as the build, session or credential it was
issued under ends.

Service-binding bodies are bounded before their project token is checked:
control routes accept up to 1 MiB, while `/ai/run`, `/ai/provider`,
`/ai/toMarkdown`, `/ai/toMarkdown-files`, `/kv/put`, and R2 put routes accept up to 8 MiB. Email sends
retain their 8 MiB envelope limit and receipt verification accepts up to 2 KiB.
A body times out when nothing arrives for five seconds. It also has a limit in
all: 60 seconds for a request with a bearer token, which is checked before the
body is read, and five seconds for a service-binding request, whose project
token is in the body. Non-email routes return 413 for oversized bodies and 408
for timeouts. The 413 from `/ai/toMarkdown-files` has
`maxFileBytes`, the size of the files that fit into the limit as base64.

### Keys

The proxy's `PLATFORM_PROXY_KEY` secret is `ProxyKeyring.serialize(root)`: the
three keys the proxy needs (`proxy-token`, `proxy-internal`, `ai-usage`),
each derived from the platform root (`JWT_SECRET`) by HKDF with its own salt
and info. New installations keep the root key on the API.

Existing hosted proxies can derive the same keys from their `JWT_SECRET`
binding until you [migrate the proxy](../../meta/operations.md#secrets).
A configured `PLATFORM_PROXY_KEY` always takes precedence. If it is invalid
or both bindings are missing, the proxy returns HTTP 503.

### Project tokens

Each deployed Worker holds its project token in the `__VOID_PROXY_TOKEN`
binding:

| Form          | Generation | Value                                                                                                                                                       |
| ------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<gen>.<mac>` | 1 and up   | `<mac>` = base64url `HMAC-SHA256(K, "void-proxy-token:" + projectId + ":" + gen)`, `K` = HKDF of `JWT_SECRET` (salt `void-proxy-token`, info `proxy-token`) |
| Legacy        | 0          | base64url `HMAC-SHA256(JWT_SECRET, projectId)`, no longer issued                                                                                            |

The ROUTING key `proxy-token:{projectId}` holds the project's accept floor,
`{"gen": N}`. A token is accepted when its MAC is valid and its generation is at
least `N`, and never below 1. Deleting a project sets its floor above every
issued generation, so none of its tokens work again. The
`projectId` must be a generated project id, and the MAC is checked before the
floor is read, so an invalid token never reads KV. A floor that cannot be read
or does not parse fails closed with 503 `project token state unavailable`. Each
isolate caches a floor for 15 seconds and reads KV with `cacheTtl: 30`, so with
KV propagation a raised floor rejects older tokens everywhere within about 105
seconds.

The proxy forwards generation-0 tokens to `authorize-proxy`, which accepts them
only while the project's floor is unset and a token rotation is pending. A
platform migration requests that rotation for every project that still has a
generation-0 Worker, so these tokens stop working once each project rotates.
This path will be removed on or after 2027-03-17.

Service-binding auth and `/email/verify-receipt` use this check. `/revalidate`
forwards the token, and the API checks it against the same floor.

When the proxy calls a tenant Worker's `/__void/*` handler, it sends the token
for the generation `resolve-worker` reports (`proxyTokenGen`): the generation
recorded on the active deployment (`deployments.proxy_token_gen`), which is
the token that Worker holds. For a generation-0 Worker the API sends the token
itself (`proxyToken`). It sends each call once. The Worker's own middleware runs
before its `/__void/*` handler checks the token, so a 403
`{"error":"unauthorized"}` is returned to the caller and never replayed with
another token. Cron fires and queue relays follow the same rule: each queue
entry and the cron scheduler hold the one token their Worker holds.

A rotation records a Worker's new generation, and updates its queue entries and
cron scheduler, only after Cloudflare confirms the PATCH. Until that step
commits, and while Cloudflare can still serve the Worker's previous version,
calls to it get a clean 403: proxy calls fail, cron fires are dropped with
`AUTH_DRIFT`, and queue batches are retried after 120 seconds.

The proxy authenticates its own `resolve-worker`, `resolve-resource` and
`authorize-proxy` calls with `x-void-proxy-internal`, an HMAC under the
`proxy-internal` key (salt `void-proxy-internal`, info `proxy-internal`) bound
to the route and project, or for `authorize-proxy` to the whole request body.
That value never leaves the platform.

## Endpoints

### AI

| Endpoint                    | Body                                                                             | Notes                                                                                                                           |
| --------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `POST /ai/run`              | `{ model, inputs?, options?, projectId, aiToken? }`                              | Cloudflare AI binding inference                                                                                                 |
| `POST /ai/provider`         | `{ provider, path, method?, headers?, body?, providerKey, projectId, aiToken? }` | Provider-native AI Gateway call                                                                                                 |
| `POST /ai/models`           | `{ inputs?, projectId, aiToken? }`                                               | List models                                                                                                                     |
| `POST /ai/toMarkdown`       | `{ inputs?, options?, projectId, aiToken? }`                                     | `AI.toMarkdown()` without files, through the project-tagged gateway                                                             |
| `POST /ai/toMarkdown-files` | `{ inputs, options?, projectId, aiToken? }`                                      | `AI.toMarkdown()` with files. `inputs` is one `{ name, blob: { __voidFile: true, type?, data } }` with base64 `data`, or a list |

`/ai/*` also checks `ROUTING` for `ai-block:{projectId}` before forwarding.

`/ai/run`, `/ai/provider`, `/ai/toMarkdown`, and `/ai/toMarkdown-files` read the project's AI Gateway
logging mode from `ROUTING` key `ai-logging:{projectId}` (`cacheTtl: 30`) after
the body is checked. The API publishes it; the proxy never asks the API.

| Value         | AI Gateway logging                                    |
| ------------- | ----------------------------------------------------- |
| missing       | inherit: the gateway's own setting, nothing is sent   |
| `off`         | no log entry                                          |
| `metadata`    | log entry without the request and response bodies     |
| `full`        | log entry with the request and response bodies        |
| anything else | 503 `ai_logging_policy_invalid`                       |
| read fails    | 503 `ai_logging_policy_unavailable`, `Retry-After: 5` |

Caller gateway logging options and `cf-aig-*` logging headers are always dropped,
so an app cannot change this. `/ai/models` does not read the key.

`/ai/provider` forwards to `AI.gateway("void").getUrl(provider)` plus the relative `path`. JSON, text, binary, and multipart bodies are serialized by the SDK and reconstructed before forwarding. OpenAI-style providers default to `Authorization: Bearer <providerKey>`; Google AI Studio uses `x-goog-api-key`. Non-JSON responses are returned without JSON coercion so provider-native binary and streaming responses can pass through.

### Remote bindings

| Endpoint                                            | Purpose             |
| --------------------------------------------------- | ------------------- |
| `POST /d1/query`                                    | Query a D1 binding  |
| `POST /d1/batch`                                    | Batch D1 statements |
| `POST /kv/get` / `put` / `delete` / `list`          | KV access           |
| `POST /r2/get` / `put` / `delete` / `list` / `head` | R2 access           |

The remote-binding path is:

1. resolve the active deployment's versioned worker or resource via internal API
2. try the deployed worker's native binding handler through `DISPATCH`
3. fall back to the Cloudflare REST API when the operation is safe to retry and the worker does not support `/__void/*`

`D1Database.batch()` has no REST fallback. It runs once through the active worker's native D1 binding, which preserves D1's atomic batch contract, or fails before executing any statement when that capability is unavailable. If a write dispatch fails after it may have committed, the proxy returns an unknown-result error and does not replay the operation through REST.

### ISR revalidation

| Endpoint           | Body                                                      |
| ------------------ | --------------------------------------------------------- |
| `POST /revalidate` | `{ paths?: string[], all?: boolean, projectId, aiToken }` |

The proxy forwards the request to `API.fetch("https://api/internal/revalidate/:projectId")` with the project token in `x-void-internal`. The API accepts it under the same floor as the proxy.

### Email

`POST /email/send` accepts authenticated project identity, envelope sender and recipients, MIME bytes, a request ID, and an optional idempotency key. The proxy validates the message and asks the internal API to reserve each permitted recipient. PostgreSQL checks project ownership, consent, installation policy, suspension, domain readiness, and quota atomically.

```text
Tenant send → proxy validation → API admission → per-recipient attempt start
  → platform binding (shared sender) or scoped send_raw (custom sender)
  → record accepted, failed, or unknown outcome

Cloudflare Email Routing → gateway (native or authenticated zone relay)
  → API exact-domain resolution → receipt claim → active tenant dispatch
  → validate handler actions → same API admission and outcome ledger
```

An idempotency key binds an action to its payload digest. Replays return recorded recipient states; a conflicting payload fails. An uncertain provider outcome is never automatically retried. Unstarted reservations can be cancelled and refunded; started attempts retain quota. Provider submissions wait at most 30 seconds. Direct sends share one 50-second proxy budget, with the final 5 seconds reserved for finish or cancellation; inbound handler action batches retain a 60-second budget.

The gateway resolves the active project worker and dispatch limits from the API. Tenant requests and framed responses have an absolute deadline, and a durable receipt prevents replay after dispatch may have started. Native ingress can forward or reply using the original Cloudflare message. Relayed replies select delivery by sender domain: the shared binding for platform addresses, or scoped `send_raw` for custom addresses. Relayed forwarding returns `UNSUPPORTED_ACTION` without consuming quota because REST resending does not preserve native forwarding semantics.

All handler actions are validated again at the platform boundary. MIME is capped at 5 MiB per message, replies at 8 MiB in aggregate, and action lists at 100 entries. The shared protocol bounds encoded response size, recipient counts, and headers. See `packages/platform/src/email-protocol.ts` and `../email-gateway/src/router.ts` for the wire limits. PostgreSQL records inbound receipts and outbound recipient outcomes; KV hints cannot authorize delivery.

#### Sender domain

`EMAIL_SENDER_DOMAIN` configures the shared mail domain for each installation. Deployed apps receive `__VOID_EMAIL_DOMAIN` and `__VOID_PROJECT_SLUG` to construct their default `<slug>+noreply@<domain>` sender. Missing configuration fails closed. Email-enabled installations provision the shared binding and verify gateway ingress before opening traffic.

### Health

`GET /health` returns binding presence for `ai`, `kv`, `proxyKey`, `api`, `sendEmail`,
`browser`, `images`, and `emailDomain`. `proxyKey` is `false` while the proxy derives
its keys from `JWT_SECRET` because `PLATFORM_PROXY_KEY` is not set; such a proxy still
needs [migrating](../../meta/operations.md#secrets).

## Source Layout

```text
src/
  index.ts        # Hono app, CORS, auth middleware, route mounting
  ai.ts           # Workers AI + AI Gateway endpoints
  revalidate.ts   # ISR revalidation forwarding to API
  dispatch.ts     # Dispatch-to-user-worker fast path for remote bindings
  resolve.ts      # Internal API resource resolution + in-memory cache
  d1.ts           # D1 remote access
  kv.ts           # KV remote access
  r2.ts           # R2 remote access
  email.ts        # Outbound /email/send
  types.ts        # Env types
  keyring.ts      # PLATFORM_PROXY_KEY parsing
  authorize.ts    # Bearer and generation-0 checks through the API
test/unit/
  proxy.test.ts
  dispatch.test.ts
  resolve.test.ts
  d1.test.ts
  kv.test.ts
  r2.test.ts
  email.test.ts
```

## Bindings

| Binding                | Type               | Purpose                                                      |
| ---------------------- | ------------------ | ------------------------------------------------------------ |
| `AI`                   | Workers AI         | Real inference binding                                       |
| `API`                  | Service binding    | Internal API calls (`revalidate`, resource resolution)       |
| `DISPATCH`             | Dispatch namespace | Fast path to deployed user workers                           |
| `ROUTING`              | KV                 | AI limit and logging keys, platform disabled marker          |
| `SEND_EMAIL`           | send_email         | Account-level outbound mail                                  |
| `PLATFORM_PROXY_KEY`   | Secret             | Proxy keys derived from the platform root; see [Keys](#keys) |
| `EMAIL_SIGNING_SECRET` | Secret             | Email request proofs, credential leases, and receipts        |
| `CF_ACCOUNT_ID`        | Secret             | Cloudflare account ID                                        |
| `CF_API_TOKEN`         | Secret             | Fallback REST API access                                     |

| Var                   | Purpose                                                   |
| --------------------- | --------------------------------------------------------- |
| `EMAIL_SENDER_DOMAIN` | Platform mail zone for this environment (no code default) |

## Deploy

```bash
vp run --filter @voidcloud/proxy deploy --env production
vp run --filter @voidcloud/proxy deploy --env staging
```

For a full hosted-platform deployment from the repository root, run
`vp run --filter @voidcloud/platform deploy` or
`vp run --filter @voidcloud/platform deploy:staging`. The commands above deploy
only the proxy Worker.

## Tests

- `test/unit/proxy.test.ts` — auth, CORS, AI routes, revalidation
- `test/unit/dispatch.test.ts` — dispatch fast path and fallback behavior
- `test/unit/resolve.test.ts` — internal resource resolution cache
- `test/unit/d1.test.ts` — D1 query and batch behavior
- `test/unit/kv.test.ts` — KV operations
- `test/unit/r2.test.ts` — R2 operations
- `test/unit/email.test.ts` — wrangler binding/var coverage per env, sender-domain threading, suspension gates, inbound dispatch limits

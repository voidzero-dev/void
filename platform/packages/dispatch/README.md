# @voidcloud/dispatch

Edge router for deployed Void apps. It routes requests to user workers, serves static deployments, manages ISR caching, applies redirect/rewrite/header rules, and records request usage.

## Request Flow

1. Extract slug from hostname or fall back to `domain:{hostname}` routing.
2. Read routing data from `ROUTING` KV.
3. Reject suspended projects with `429`.
4. Apply `redirectRules` (pre-asset) before any worker invocation. Redirects short-circuit with a `Location` header; status-200 entries are "force" rewrites that mutate `url.pathname` and continue.
5. Look the path up in the deployment's list of files ([`deployed-file.ts`](./src/deployed-file.ts)). A file answers here, before the page cache and the Worker, with the headers that the deploy stored for it. Paths in `assetConfig.run_worker_first` go to the app first, and so do WebSocket upgrades. A file below `hashedAssetsPrefix` that this deployment does not have is looked for in the project's other recent deployments; see the [cutover design](../../meta/design-docs/0096-deployment-asset-skew.md).
6. On a static site or SPA, a missing path is answered here too, with its `404.html`, its `index.html` or a plain `404`. So is a missing build file of an app. Storage reads get one delayed hedge within the existing 10-second request budget. An app waits at most 2 seconds for its list. After a failed read it answers its requests itself for 5 seconds.
7. Apply `fallbackRules` only when no file is at the path — instead of returning 404, match the pathname against fallback rules (status=200 only) and rewrite. Intended for SPA shells (`/* → /index.html`) and default-locale catch-alls. On static deployments, a matched fallback serves the resolved asset directly without dispatching to a user worker, so `X-Void-Original-URL` is never set, `c.originalUrl()` is unavailable, and the response is not ISR-cached (see the [fallback tests](./test/unit/fallback-rules.test.ts)).
8. For `/api/*`, forward to the user worker in the dispatch namespace with plan-specific CPU/subrequest limits. Foreground worker responses, including SSR and ISR cache misses, have no default wall-time deadline while the client remains connected.
9. For a page with `revalidate`, look in the edge cache and the [platform R2 store](../api/src/isr-store.ts). When the page has middleware, the copy goes to the app's Worker in a `POST` to `/__void/stored-page<path>`, and the app sends it after its middleware ran.
10. For WfP deploys, inspect worker and cache responses for the Cloudflare asset-dedupe-poisoning stub (`Assets have not yet been deployed to this script.`). On detection, purge any poisoned cache entry and re-serve from the platform-owned mirror (`STATIC_ASSETS`/`STATIC_ASSETS_R2`). If the mirror is unavailable or incomplete, return an attributed `503` instead of passing through and caching the known-bad `200` stub. See the [asset fallback design](../../meta/design-docs/0066-wfp-asset-r2-fallback.md).
11. Apply header rules and record usage in Analytics Engine. If `userId` is present on the routing entry, enqueue usage events as well. Platform-owned static storage failures carry a `failureKind`: they remain metered and queryable but are excluded from customer application-error emails.

Two rule lists exist so dispatch never has to reason about per-rule phase flags at the edge:

1. **`redirectRules` — pre-asset.** Evaluated on every request before static-asset resolution or worker invocation. Handles 3xx redirects (`status: 301|302|303|307|308`) and status-200 rewrites that pre-empt the asset pipeline (from `routing.rewrites` or `_redirects` `200!` entries).
2. **`fallbackRules` — post-asset.** Evaluated only when the static-asset resolver would otherwise 404. Always `status: 200` rewrites. Used for SPA shells and default-locale catch-alls.

## Static and ISR Storage

- **Static/SPA deploys**: manifest in `ROUTING`; new assets in project-scoped `STATIC_ASSETS_R2` objects. Historical deployments retain their recorded KV or R2 placement until [migrated](../../meta/design-docs/0084-scoped-r2-asset-migration.md).
- **WfP deploys with asset mirror**: same project-scoped storage and manifest format as static (manifest at `manifest:{deploymentId}`, assets at `assets/{projectId}/{hash}`). `RoutingEntry.assetManifestId` points at the manifest. CF's `ASSETS` binding remains primary — this mirror is only consulted when the CF stub is detected.
- **ISR cache**: packed responses stored under `isr-cache/` in `STATIC_ASSETS_R2`, with edge copies in `caches.default`. The old `ISR_CACHE` KV namespace participates only in purge and cleanup. Keys include project, deployment, hostname, pathname, and any rewrite or allowlisted query variant so a direct hit to `/en/docs` and a request rewritten from `/docs → /en/docs` live in distinct slots — user code can branch on `c.isRewritten()` / `c.originalUrl()` and the cache honors that. The variant suffix is derived from `X-Void-Original-URL` via the shared helpers in [`@void/isr`](../../../packages/isr/README.md); direct hits (no rewrite, no header) use the unsuffixed key.
- **ISR TTL resolution**: a request's TTL resolves route-aware — dispatch first-matches the path against the manifest's ordered `pages` table (`{ pattern, revalidate }`, in the framework's route order, **not** re-sorted) so a specific page shadows a broad catch-all, then falls back to the flat `revalidate` pattern→TTL map for deploys that predate `pages`. Only a positive-TTL, non-catch-all match is ISR-eligible; API routes and asset-extension paths that merely match a catch-all render live (`resolvePageTtl` / `isIsrEligiblePath` in `isr.ts`).
- **File bytes**: edge-cache entries keyed by project and content hash, so a file that did not change stays cached across deploys

## Queue Relay

The dispatch worker also exports `queue()`:

1. Cloudflare delivers a `MessageBatch`
2. Self-hosted dispatch checks the installation traffic gate before any app lookup; staging, disabled, and unreadable gate states retry the batch after five minutes
3. `queue:{queueId}` is resolved from `ROUTING` KV
4. The batch is serialized and forwarded to the active user worker at `/__void/queue`
5. Success acks the whole batch; failure retries the batch

Lifecycle retries preserve the batch only within the Queue consumer's configured retry count and Cloudflare's retention and dead-letter policy. A long disable can exhaust those limits; disabling the platform does not provide indefinite message storage.

## Source Layout

```text
src/
  index.ts        # Main fetch + queue handlers
  hostname.ts     # Hostname/slug extraction
  deployed-file.ts # Answers with a deployed file, or for a missing one
  asset-index.ts  # Reads a deployment's list of files
  static.ts       # Path resolution and content types, from `@void/edge`
  isr.ts          # ISR cache packing, platform store access, edge cache keys
  routing-rules.ts # Redirect and rewrite rule matching (applyRoutingRules)
  headers.ts      # Header rule application
  pattern.ts      # Shared path-pattern compiler (compilePattern, matchPattern, substituteParams)
  metering.ts     # Analytics Engine writes + usage queue events
  page-view.ts    # Decides whether a request is a page view (classifyPageView)
  analytics-setting.ts # Per-project analytics off switch, cached per isolate
  constants.ts
  env.ts
test/unit/
  index.test.ts
  hostname.test.ts
  deployed-file.test.ts
  asset-index.test.ts
  static.test.ts
  isr.test.ts
  routing-rules.test.ts
  fallback-rules.test.ts
  headers.test.ts
  pattern.test.ts
  metering.test.ts
  page-view.test.ts
```

## Metering

Any request that resolves to a routing entry and is not suspended records:

- project ID
- request type (`api`, `static`, `ssr`, `isr`)
- method
- status
- response bytes
- duration
- slug/hostname

Each request writes exactly **one** `void_requests` row; every usage query sums
`double1` per row, so a second row would double-bill. Every row has 18 blobs and
6 doubles. Blobs 7-15 hold page-view fields and are `''` on other rows, so each
slot means the same thing on every row:

| Slot      | Field                                                      | Notes                                              |
| --------- | ---------------------------------------------------------- | -------------------------------------------------- |
| index1    | project ID                                                 |                                                    |
| blob1-6   | project ID, type, method, status, slug\|host, failure kind | every row                                          |
| blob7     | view kind: `document` or `nav`                             | page views only                                    |
| blob8     | path before any rewrite, no query, max 512 bytes           | `''` with `PLATFORM_RUNTIME_LOGS=minimal`          |
| blob9     | request host, lowercase                                    | tells the platform host from the workers.dev alias |
| blob10    | external referrer host, `www.` removed                     | `''` when direct, same host, or minimal mode       |
| blob11    | country (`request.cf.country`)                             |                                                    |
| blob12-15 | device, browser, bot label, bot group                      | from `@void/edge/visit-analytics`                  |
| blob16    | raw `User-Agent` header, max 512 bytes                     | every row; `''` when missing or minimal mode       |
| blob17    | path before any rewrite, no query, max 512 bytes           | every row; `''` with minimal mode                  |
| blob18    | request host, lowercase, no port, max 256 bytes            | every row                                          |
| double1-3 | 1, response bytes, duration ms                             | every row                                          |
| double4   | always 0                                                   | the proxy's browser time uses this slot            |
| double5   | 1 for a page view                                          | the only view marker; old and non-view rows read 0 |
| double6   | 1 on every row this dispatch writes                        | old rows and a rolled-back dispatch read 0         |

Blobs 16-18 are request-log data. They follow `PLATFORM_RUNTIME_LOGS`, not the
per-project analytics switch, so a project with analytics off and a private
preview still get them. With minimal mode, blob16 and blob17 are `''` even
though double6 is 1. When a Pages `nav` view fetches `/_void/pages/*.json`,
blob8 is the page path and blob17 is the data file. Proxy Browser Run rows
(`blob2 = 'browser'`) keep their own 6-blob shape. A worst-case row stays under
3 KB of blobs.

`page-view.ts` counts a GET with a 2xx (not 204/206) or 304 response that is either an HTML
document load or a Void Pages client navigation on a `void` or `static` app:
an `X-VoidPages: true` request answered with page data (marked `X-VoidPages`)
or with a static HTML page, or a `/_void/pages/*.json` page-data file mapped back
to its page path. Prefetches (`Purpose`, `Sec-Purpose`, `X-Moz`, `X-Purpose`),
page-data fetches that follow an HTML answer (`X-VoidPages-Followup`), an HTML
answer to a page-data file (a fallback for a missing file), Pages
redirects (`X-VoidPages-Redirect`), previews and uptime monitors are not counted.

The per-project off switch is the `project-analytics-off:<projectId>` ROUTING key
(`projectAnalyticsOffKey`). Dispatch starts that read for GET requests right
after routing resolves and caches the answer for 60 seconds per isolate. A read
error, or a read that has not answered within one second
(`ANALYTICS_SETTING_DEADLINE_MS`), counts as off and is not cached. When the read
is still pending at `meter()` time, the row is written from `ctx.waitUntil`
instead; it is still the only row. The deadline keeps that write well inside the
30 seconds Workers allows `waitUntil` work after the response, so a stalled KV
read cannot drop the usage row.

Analytics Engine is the source for usage reporting. Dispatch also publishes
lightweight usage events to `USAGE_QUEUE` when the routing entry includes a
`userId`. Queue messages use a platform-only signing key read from `ROUTING`;
if the API health bootstrap has not created that key, dispatch reports a metering
error instead of emitting an unsigned compatibility frame. The API consumer
resolves account ownership and the canonical project slug from Postgres before
applying a valid event.

### Explaining a dispatch-generated 503

`DISPATCH_TIMEOUT_MS` optionally imposes a foreground worker response deadline. Without it, requests follow Cloudflare's client-connected lifetime; platform storage and background ISR revalidation retain their 10-second budgets. An explicitly configured deadline can cancel a worker after an external side effect has completed, so a timeout does not establish that a mutation failed.

A user worker cut at that configured budget never returns, so it emits no log of its own and its tail event records only `canceled` — the same outcome a real client hang-up produces. Dispatch is the only party that knows it was the one that hung up.

On those three worker-timeout paths, `recordPlatformLog` (`metering.ts`) writes one row into the `void_logs` dataset through the `LOGS` binding, so `void project logs` explains the 503 instead of showing nothing. The row uses the same seven-blob/two-double shape `packages/tail` writes, and is keyed by splitting `RoutingEntry.workerName` (`user-<slug>-dpl_<id>`) into `index1` and `blob7` exactly as the tail worker does — the read path in `GET /projects/:id/logs` selects on `index1`, so a differently-keyed row would be unreadable. Do not key it off the metering `slug`, which falls back to the hostname on a custom domain.

The write is best effort and swallows its own failures: every call site is already returning a 503, and a throw there would surface as a 500.

Because the failure is swallowed, the row must never be one Analytics Engine would drop. AE caps the **sum** of a data point's blobs at 16 KB (there is no per-blob limit), and this row would otherwise carry the request URL twice — raw in `blob4` and as the pathname inside the `blob2` message. The longest URL already recorded in `void_logs` is 6,703 bytes against a p99 of 195, so the exposure is real. `truncateUtf8` bounds the URL at 2048 bytes and the message pathname at 1024, which holds any blob set under ~3.5 KB. The budget is measured in UTF-8 bytes and cuts on a character boundary; a split sequence would decode to U+FFFD, which is itself 3 bytes. `index1` is deliberately **not** truncated — it is the read key, so a shortened one would be unselectable, which is worse than a dropped row.

## Edge Caching

The edge cache holds three things:

- **A file's bytes**, by project and content hash. The headers come from the deployment's list, so
  they are never cached with the bytes. Any request may use the entry, also one with `Cookie` or
  `Authorization`.
- **Where a file of another recent deployment was found**, by project and path. Only a fingerprinted
  file counts, because its name says what is in it. A file whose cutover is still in progress is not
  remembered, and is sent with `private, max-age=60`.
- **Stored pages** (HTML and the Pages protocol's JSON), backed by project-scoped R2 storage. Only a
  `GET` without credentials, `Range` or EventSource semantics uses them, and an answer that says
  `private`, `no-store` or `no-cache` is not stored.

A lookup that fails, or takes longer than half a second, counts as a miss. Names below a project's own
hostname skip all three, because anyone can make one up.

An answer that the router gives for a missing file, or for a missing page of a static site or SPA, is
`no-store` whatever the header rules say, because the next deploy can add it. An app's own `404` keeps its policy.

## Tests

- `test/unit/index.test.ts` — main routing behavior
- `test/unit/deployed-file.test.ts` — which file answers a path, and what it is sent with
- `test/runtime/file-routing.test.ts` — the SDK's table of who answers a URL, on built apps behind dispatch
- `test/runtime/stored-pages.test.ts` — middleware before a stored page, on built apps behind dispatch
- `test/unit/recent-deployment-assets.test.ts` — hashed assets across a cutover
- `test/runtime/built-files.test.ts` — a built Pages app behind dispatch, across a cutover
- `test/unit/static.test.ts` — which file a path resolves to
- `test/unit/isr.test.ts` — ISR cache packing and TTL behavior
- `test/unit/routing-rules.test.ts` — redirect and rewrite rule matching
- `test/unit/pattern.test.ts` — shared path-pattern compiler
- `test/unit/fallback-rules.test.ts` — post-asset fallback rewrite rules (static deployments)
- `test/unit/headers.test.ts` — header rule application
- `test/unit/hostname.test.ts` — slug extraction
- `test/unit/metering.test.ts` — Analytics Engine payload shape and signed usage envelopes
- `test/unit/page-view.test.ts` — which requests count as page views, path mapping and referrer hosts
- `test/unit/platform-log.test.ts` — `void_logs` row shape, and lockstep with `packages/tail`'s script-name split

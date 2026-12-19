# @voidcloud/dispatch

Edge router for deployed Void apps. It routes requests to user workers, serves static deployments, manages ISR caching, applies redirect/rewrite/header rules, and records request usage.

## Request Flow

1. Extract slug from hostname or fall back to `domain:{hostname}` routing.
2. Read routing data from `ROUTING` KV.
3. Reject suspended projects with `429`.
4. Apply `redirectRules` (pre-asset) before any worker invocation. Redirects short-circuit with a `Location` header; status-200 entries are "force" rewrites that mutate `url.pathname` and continue.
5. Serve hashed assets from edge cache when possible, honoring worker-first asset routing. A hashed asset the routed deployment does not have is served from another recent deployment of the project; see the [cutover design](../../meta/design-docs/0096-deployment-asset-skew.md).
6. For static sites and SPAs, resolve the asset from the serving manifest. New deployments use project-scoped `STATIC_ASSETS_R2` objects. Retained manifests may still point to KV or unscoped R2. Storage reads get one delayed hedge within the existing 10-second request budget.
7. Apply `fallbackRules` (post-asset) only when static asset resolution misses — instead of returning 404, match the pathname against fallback rules (status=200 only) and rewrite. Intended for SPA shells (`/* → /index.html`) and default-locale catch-alls. On static deployments, a matched fallback serves the resolved asset directly without dispatching to a user worker, so `X-Void-Original-URL` is never set, `c.originalUrl()` is unavailable, and the response is not ISR-cached (see the [fallback tests](./test/unit/fallback-rules.test.ts)).
8. For `/api/*`, forward to the user worker in the dispatch namespace with plan-specific CPU/subrequest limits. Foreground worker responses, including SSR and ISR cache misses, have no default wall-time deadline while the client remains connected.
9. For SSR with ISR enabled, use the edge cache and the [platform R2 store](../api/src/isr-store.ts) for stale-while-revalidate behavior.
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
- **Hashed assets**: immutable edge-cache entries keyed by host, rewritten asset path, and project ID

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
  static.ts       # Static manifest path resolution + content types
  isr.ts          # ISR cache packing, platform store access, edge cache keys
  routing-rules.ts # Redirect and rewrite rule matching (applyRoutingRules)
  headers.ts      # Header rule application
  pattern.ts      # Shared path-pattern compiler (compilePattern, matchPattern, substituteParams)
  metering.ts     # Analytics Engine writes + usage queue events
  content-class.ts # Content class of a request for the usage row (double7)
  page-view.ts    # Decides whether a request is a page view (classifyPageView)
  analytics-setting.ts # Per-project analytics off switch, cached per isolate
  constants.ts
  env.ts
test/unit/
  index.test.ts
  hostname.test.ts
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
`double1` per row, so a second row would double-bill. Every row this dispatch
writes is **row v2**: 19 blobs and 10 doubles, and each slot means the same thing
on every row. Blobs 7-10 hold page-view fields and are `''` on other rows.

| Slot      | Field                                                      | Notes                                                      |
| --------- | ---------------------------------------------------------- | ---------------------------------------------------------- |
| index1    | project ID                                                 |                                                            |
| blob1-6   | project ID, type, method, status, slug\|host, failure kind | every row                                                  |
| blob7     | view kind: `document` or `nav`                             | page views only                                            |
| blob8     | path before any rewrite, no query, max 512 bytes           | page views only; `''` with `PLATFORM_RUNTIME_LOGS=minimal` |
| blob9     | request host, lowercase                                    | page views only                                            |
| blob10    | external referrer host, `www.` removed                     | page views only; `''` when direct, same host, or minimal   |
| blob11    | country (`request.cf.country`)                             | every row (view rows only before row v2)                   |
| blob12-15 | device, browser, bot label, bot group                      | every row; from `@void/edge/visit-analytics`               |
| blob16    | raw `User-Agent` header, max 512 bytes                     | every row; `''` when missing or minimal mode               |
| blob17    | path before any rewrite, no query, max 512 bytes           | every row; `''` with minimal mode                          |
| blob18    | request host, lowercase, no port, max 256 bytes            | every row                                                  |
| blob19    | deploy ID (`routing.version`)                              | every row; `''` when the routing entry has none            |
| blob20    | free                                                       | kept free on purpose                                       |
| double1-3 | 1, response bytes, duration ms                             | every row                                                  |
| double4   | always 0                                                   | the proxy's browser time uses this slot                    |
| double5   | 1 for a page view                                          | the only view marker; old and non-view rows read 0         |
| double6   | row version: 2                                             | 1 for rows with blob16-18 only, 0 for older rows           |
| double7   | content class (below)                                      | 0 on rows before row v2                                    |
| double8   | cache status (below)                                       | 0 on rows before row v2                                    |
| double9   | 1 for a page view that starts a visit                      | page views only                                            |
| double10  | 1 for a preview request                                    | private previews and `preview-` slugs; else 0              |

Content class (double7) comes from the path the visitor asked for, then from the
response `Content-Type` when the last path segment has no known extension
([`content-class.ts`](./src/content-class.ts)). An `/api` path is always `api`.

| Code | Class    | Examples                                                         |
| ---- | -------- | ---------------------------------------------------------------- |
| 1    | page     | `.html`, an extensionless `text/html` answer                     |
| 2    | markdown | `.md`, `.mdx`, `text/markdown`                                   |
| 3    | llms     | `llms.txt`, `llms-full.txt`                                      |
| 4    | robots   | `robots.txt`, `sitemap*.xml`, `rss.xml`, `.atom`, RSS/Atom types |
| 5    | api      | `/api` and `/api/*`                                              |
| 6    | data     | `.json`, `.xml`, `.csv`, `.txt`, JSON/XML types, Pages page data |
| 7    | asset    | scripts, styles, images, fonts, media, `.wasm`, `.pdf`           |
| 8    | other    | no known extension and no telling type (redirects, websockets)   |

Cache status (double8) is set next to `requestType` in each cache branch of
`index.ts` (`CacheStatus` in [`metering.ts`](./src/metering.ts)):

| Code | Status  | Meaning                                                                                                        |
| ---- | ------- | -------------------------------------------------------------------------------------------------------------- |
| 0    | unknown | dispatch answered on its own, such as a redirect rule                                                          |
| 1    | dynamic | the app's Worker answered a path no Void cache holds (SSR without ISR, API)                                    |
| 2    | hit     | an edge cache entry answered: hashed asset, static cache, ISR HTML or JSON                                     |
| 3    | stale   | an expired ISR entry answered while it revalidates                                                             |
| 4    | miss    | a cache lookup missed and the app's Worker answered                                                            |
| 5    | bypass  | an ISR page skipped the cache: cookie, auth, Range or an old Pages client                                      |
| 6    | storage | Void storage (R2/KV) answered without the app: static deploy files, a fresh ISR entry, a recent deploy's asset |

A non-SSR Worker deploy looks every GET up in the static cache first, so its
first answer for a path is a `miss`, even for a websocket upgrade.

The visit flag (double9) is 1 for a view whose `Referer` is missing, not an
http(s) URL, or names a host other than the request host (`www.` ignored). The
routing entry carries no list of the project's hosts, so moving between two of a
project's own hosts also starts a visit. Readers that list referrers drop the
project's own hosts, as before.

Blobs 11-19 and doubles 6-8 and 10 are request data. They follow
`PLATFORM_RUNTIME_LOGS`, not the per-project analytics switch, so a project with
analytics off and a private preview still get them. The switch covers only the
page-view fields: blobs 7-10, double5 and double9. Minimal mode blanks blob8,
blob10, blob16 and blob17 and keeps the bounded labels, deploy ID, class, cache,
visit and preview fields. When a Pages `nav` view fetches `/_void/pages/*.json`,
blob8 is the page path and blob17 is the data file. Proxy Browser Run rows
(`blob2 = 'browser'`) keep their own 6-blob shape. A worst-case row stays under
3 KB of blobs.

Rows from before row v2 read 0 or `''` in the new slots, including double10, so
older preview traffic stays mixed in. Every visit query filters `double5 > 0`, so
labels on non-view rows do not change visit counts. Usage and billing counts do
not filter double10.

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

### People fields on the usage message

People analytics counts signed-in people per project, off by default
(`people.ts`). When a project has it on, the usage message of a request with a
verified Cloudflare Access `sub` carries up to three more signed fields. They
never go on the `void_requests` row or into a log line.

| Field              | Value                                                                           |
| ------------------ | ------------------------------------------------------------------------------- |
| `actor`            | 22 base64url characters: a one-way code of the `sub` per project and generation |
| `peopleGeneration` | the project's People generation, from the marker                                |
| `area`             | pages only: the app area, max 128 bytes                                         |

- **When.** Only for a request whose `sub` is not empty (a service token has an
  empty one), outside previews, and not with `PLATFORM_RUNTIME_LOGS=minimal`.
  The message itself is still sent only when the routing entry has a `userId`.
- **Switch.** The `project-people:<projectId>` ROUTING marker
  (`projectPeopleKey`) holds the generation while People is on. The code uses
  the root `__void:people-root:v1`, which the API writes; without it no field is
  sent. Dispatch caches the marker and the root for 60 seconds per isolate. The
  raw `sub`, the root and the project keys stay in dispatch.
- **Billing first.** The marker and root reads and the hash run next to the
  signing key read with a one-second deadline. A failed or slow read sends the
  message without People fields; it never fails or holds billing longer.
- **Area.** A GET with a page-view status (`isCountedStatus`) whose answer is
  HTML, Void Pages page data, or a static `/_void/pages/*.json` file (read as its
  page path). The area is the first `routing.pages` pattern that matches, unless
  it is a broad catch-all; else the first path segment (`/docs/intro` is
  `/docs`).

The API consumer parses these fields apart from billing: a bad People part
drops only itself. It removes them before the usage counter and writes the
person to Postgres after billing. The usage protocol version is unchanged: an
older consumer passes the extra keys to the usage counter, which ignores them,
and no People rows are written while it runs.

### Explaining a dispatch-generated 503

`DISPATCH_TIMEOUT_MS` optionally imposes a foreground worker response deadline. Without it, requests follow Cloudflare's client-connected lifetime; platform storage and background ISR revalidation retain their 10-second budgets. An explicitly configured deadline can cancel a worker after an external side effect has completed, so a timeout does not establish that a mutation failed.

A user worker cut at that configured budget never returns, so it emits no log of its own and its tail event records only `canceled` — the same outcome a real client hang-up produces. Dispatch is the only party that knows it was the one that hung up.

On those three worker-timeout paths, `recordPlatformLog` (`metering.ts`) writes one row into the `void_logs` dataset through the `LOGS` binding, so `void project logs` explains the 503 instead of showing nothing. The row uses the same seven-blob/two-double shape `packages/tail` writes, and is keyed by splitting `RoutingEntry.workerName` (`user-<slug>-dpl_<id>`) into `index1` and `blob7` exactly as the tail worker does — the read path in `GET /projects/:id/logs` selects on `index1`, so a differently-keyed row would be unreadable. Do not key it off the metering `slug`, which falls back to the hostname on a custom domain.

The write is best effort and swallows its own failures: every call site is already returning a 503, and a throw there would surface as a 500.

Because the failure is swallowed, the row must never be one Analytics Engine would drop. AE caps the **sum** of a data point's blobs at 16 KB (there is no per-blob limit), and this row would otherwise carry the request URL twice — raw in `blob4` and as the pathname inside the `blob2` message. The longest URL already recorded in `void_logs` is 6,703 bytes against a p99 of 195, so the exposure is real. `truncateUtf8` bounds the URL at 2048 bytes and the message pathname at 1024, which holds any blob set under ~3.5 KB. The budget is measured in UTF-8 bytes and cuts on a character boundary; a split sequence would decode to U+FFFD, which is itself 3 bytes. `index1` is deliberately **not** truncated — it is the read key, so a shortened one would be unselectable, which is worse than a dropped row.

## Edge Caching

- **Hashed assets**: `Cache-Control: public, max-age=31536000, immutable`
- **Versioned static assets**: `s-maxage=31536000, max-age=0, must-revalidate`
- **ISR HTML/JSON**: edge cache backed by project-scoped R2 storage

The deploy-versioned static cache accepts only uncredentialed GET requests. In
SSR deployments, a dotted URL is cached there only when the deployment's asset
manifest contains that exact path. Unknown legacy assets render through the
worker without entering this shared cache. Hashed assets use their earlier
content-addressed cache path.

Worker-backed paths covered by `assetConfig.run_worker_first` bypass both static
caches, including previously stored entries. Cloudflare-style `!` exclusions take
precedence regardless of rule order. Excluded paths and static-only deployments
retain asset caching. ISR follows its configured revalidation policies separately.

Not cached:

- `/api/*`
- non-GET requests
- requests with `Cookie`, `Authorization`, `Range`, Pages protocol, or EventSource semantics
- private/no-store/no-cache responses
- SSR pages without ISR

## Tests

- `test/unit/index.test.ts` — main routing behavior
- `test/unit/static.test.ts` — static path resolution and serving
- `test/unit/isr.test.ts` — ISR cache packing and TTL behavior
- `test/unit/routing-rules.test.ts` — redirect and rewrite rule matching
- `test/unit/pattern.test.ts` — shared path-pattern compiler
- `test/unit/fallback-rules.test.ts` — post-asset fallback rewrite rules (static deployments)
- `test/unit/headers.test.ts` — header rule application
- `test/unit/hostname.test.ts` — slug extraction
- `test/unit/metering.test.ts` — Analytics Engine payload shape and signed usage envelopes
- `test/unit/people.test.ts` — People marker and root reads, deadline, and the area rule
- `test/unit/page-view.test.ts` — which requests count as page views, path mapping, referrer hosts and the visit flag
- `test/unit/content-class.test.ts` — content class from the path and `Content-Type`
- `test/unit/platform-log.test.ts` — `void_logs` row shape, and lockstep with `packages/tail`'s script-name split

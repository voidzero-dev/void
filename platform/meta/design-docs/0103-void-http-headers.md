---
title: Void HTTP headers and trust levels
status: accepted
created: 2026-12-14
---

# Void HTTP headers and trust levels

Background: [project Zero Trust](./0083-project-zero-trust.md),
[cross-project Access token replay](./0102-cross-project-access-token-replay.md). This record
gives every header Void sets, reads or forwards a trust level that the name shows, declares them in
one registry, and enforces each level's filtering rule from that registry. It replaces the header
item in phase 16 of the employee-publishing record (0101), which planned to strip every client
`x-void-*` header. Code today: `platform/packages/dispatch/src/index.ts` (ingress and egress),
`packages/edge/src/access.ts` and `pages-protocol.ts` (constants),
`platform/packages/api/src/routes/previews.ts` (preview strip),
`packages/void/src/runtime/routing/index.ts` and `router/compile.ts` (runtime readers).

## Problem

Void uses about 70 header names across the runtime, dispatch, the proxy, the API, the email
gateway, the security scanner and the CLI. They grew one feature at a time.

- **The name doesn't say who may send it.** `x-void-internal` sounds trusted, but it carries 11
  different credentials, including a `CRON_SECRET` that any scheduler sends to a native Worker.
  `X-Void-Original-URL` is a trusted assertion that dispatch must strip, but it looks like
  `X-Void-CLI-Version`, which any client may send.
- **Filtering is per name and per site.** Dispatch deletes client copies of `X-Void-Original-URL`
  and the `void-access-` prefix. The private-preview hop deletes every `x-void-*`, which would
  also delete Pages headers once they become `X-Void-Pages-*`. Each Durable Object hop deletes its
  own header by hand. A new trusted header is forgeable until someone remembers to add a delete.
- **A list breaks under version skew.** Dispatch serves apps built with many SDK versions. A
  header added in a newer SDK is unknown to an older dispatch, so a strip list there can't remove
  it.
- **Constants are scattered.** Pages names live in four modules plus bare literals.
  `X-VoidPages-Followup` is defined twice. Scanner headers are duplicated between the API and the
  scanner. `x-void-internal` has no constant at all.

No header is forgeable today with high impact. The inventory found these:

| Finding                                                                                                             | Where                                                                        | Impact                                               |
| ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------- |
| `X-VoidPages-Prerender` is sent only by the build-time prerender runner, but any client can send it                 | `packages/void/src/pages/request-kind.ts:25`                                 | Low: deferred props resolve inline for that request  |
| `X-Void-Preview-URL` is trusted when present, on a route also served by the public API host                         | `platform/packages/api/src/routes/previews.ts:286`                           | Low: the caller still needs their own preview ticket |
| The `X-Void-Platform-Probe` token also authorizes cache purge, domain activation and email bootstrap                | `platform/packages/api/src/index.ts:240,443`, `platform-domain-preflight.ts` | Medium: one leaked probe token allows changes        |
| `X-Void-Auth-Setup` lets a request past the platform-disabled gate just by being present                            | `platform/packages/api/src/index.ts:257-261`                                 | Low: the handler still checks the HMAC               |
| Email action HMACs cover the body only, not the route or time                                                       | `platform/packages/api/src/routes/internal-email-actions.ts:86-91`           | Low: needs captured service-binding traffic          |
| Token comparisons use `===` rather than a constant-time compare                                                     | migration handlers, `binding-handler.ts:67`, `router/compile.ts:722`         | Low                                                  |
| `X-Void-No-Match` reaches browsers on native and Node                                                               | `packages/void/src/runtime/routing/index.ts:794`                             | Information only                                     |
| `x-void-page-data` from an upstream response is preferred over the page's embedded data when filling the JSON cache | `packages/isr/src/runtime.ts:381`, dispatch `index.ts:216`                   | Low: nothing in Void sets it anymore                 |
| `X-Health-Check: void-admin` lets any client make `/health` answer from dispatch                                    | dispatch `index.ts:782-788`                                                  | Low: installs without an installation ID             |
| Scanner runtime copies skip dispatch's strip, so scans can report spoofing that production prevents                 | `platform/packages/api/src/security/runtime-copy-sources.ts`                 | Scan accuracy                                        |
| Encoded `/__void/` paths reach internal routes                                                                      | dispatch `index.ts:830-837`                                                  | Fixed in #1290; every reached handler checks a token |

## Trust levels

Each level has its own prefix and one filtering rule.

| Level      | Prefix                                                   | Who may send it                                       | Filtering rule                                                                                                                                                                                    | Enforced in                                                                                                                                                                                            |
| ---------- | -------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Asserted   | `Void-`                                                  | Only a Void hop, after it verifies the fact           | Stripped from every request that enters Void from outside, and from every response that leaves Void                                                                                               | Dispatch ingress and egress; the runtime's entry and exit when no dispatch is in front; the public fetch handlers of the API, proxy and email gateway; the private-preview hop; scanner runtime copies |
| Credential | `X-Void-Auth-`                                           | A caller holding the named secret                     | Passed through to its one reader, which compares it in constant time and deletes it. Dispatch strips the prefix before forwarding to a project; the runtime deletes any left before app code runs | `takeVoidCredential()` in each reader; dispatch ingress; runtime entry                                                                                                                                 |
| Protocol   | `X-Void-` (any other)                                    | Anyone: Void's browser code, the CLI, Void components | Passed through unchanged. Never trusted on its own: the reader validates the value, and any authority comes from the request's credential                                                         | The reader                                                                                                                                                                                             |
| Standard   | none (`Purpose`, `Cf-Access-*`, `cf-connecting-ip`, ...) | Browsers or Cloudflare                                | Per header, stated in the registry. Not renamed                                                                                                                                                   | The reader                                                                                                                                                                                             |

An unregistered header that arrives from outside with a reserved prefix:

- `Void-*`: stripped. The rule is a prefix, so it also covers names a newer SDK adds behind an
  older dispatch.
- `X-Void-Auth-*`: stripped by dispatch before a project sees it; deleted by the runtime before app
  code.
- `X-Void-*`: passed through. Nothing reads it.

### Why a prefix per level

The alternative was keeping `x-void-*` everywhere with an explicit registry list driving every
strip. It needs no renames, but the name stops telling a reader what Void does with the header, and
an older dispatch can't strip a name it doesn't know yet. Of the two prefix shapes considered, the
`Void-` / `X-Void-` split needs the fewest renames: `Void-Access-*` (shipped in 1.15.0 and
documented) already follows it. Spelling the level out (`Void-Trusted-*`, `Void-Client-*`) would
rename every documented header for longer names. `X-Void-` keeps the convention that a client may
send an `X-` header. `X-Void-Auth-` sits inside it so that every credential name says "secret".

## Names after the change

Asserted (`Void-`):

| Today                                                         | After                                     | Direction        | Set by → read by                          |
| ------------------------------------------------------------- | ----------------------------------------- | ---------------- | ----------------------------------------- |
| `Void-Access-Email`, `-Sub`, `-Name`, `-Project`, `-Audience` | unchanged                                 | request          | dispatch → `getAccessIdentity()`          |
| `X-Void-Original-URL`                                         | `Void-Original-URL`                       | request          | dispatch, edge Worker → `c.originalUrl()` |
| `X-Void-Preview-URL`                                          | `Void-Preview-URL`                        | request          | dispatch → API preview route              |
| `x-void-auth-session`                                         | `Void-Session`                            | request          | Worker → WebSocket Durable Object         |
| `x-void-sandbox-port`                                         | `Void-Sandbox-Port`                       | request          | Worker → Sandbox Durable Object           |
| `x-void-test-connection`, `-route`, `-auth`                   | `Void-Test-Connection`, `-Route`, `-Auth` | request          | `createTestEnv()` → test Worker           |
| `X-Void-No-Match`                                             | `Void-No-Match`                           | response         | runtime → dispatch fallback               |
| `X-Void-Asset-Miss`                                           | `Void-Asset-Miss`                         | response         | runtime → dispatch retained assets        |
| `x-void-shared-cache-policy`                                  | `Void-Shared-Cache-Policy`                | response, stored | ISR and dispatch Cache API entries        |
| `x-void-test-error`                                           | `Void-Test-Error`                         | response         | test Worker → `createTestEnv()`           |

Credentials (`X-Void-Auth-`). The rule is one header per secret:

| Today                                                          | After                                                  | Secret                                                         |
| -------------------------------------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------- |
| `x-void-internal` (platform ↔ project, proxy → API revalidate) | `X-Void-Auth-Project`                                  | the project's `__VOID_PROXY_TOKEN`                             |
| `x-void-internal` (proxy → API verify-owner)                   | `X-Void-Auth-Owner`                                    | HMAC under `JWT_SECRET`                                        |
| `x-void-internal` (proxy, email gateway → API email routes)    | `X-Void-Auth-Email`                                    | HMAC under `EMAIL_SIGNING_SECRET`, now bound to route and time |
| `x-void-internal` (native framework `/__void/scheduled`)       | `X-Void-Auth-Cron`                                     | `CRON_SECRET`                                                  |
| `x-void-proxy-internal`                                        | `X-Void-Auth-Proxy`                                    | HMAC per route and project                                     |
| `X-Void-Platform-Probe`                                        | `X-Void-Auth-Probe`                                    | probe token, health checks only                                |
| `X-Void-Auth-Setup`                                            | unchanged                                              | setup HMAC                                                     |
| `X-Void-App-Access-Setup`                                      | `X-Void-Auth-App-Access`                               | app-access setup HMAC                                          |
| `X-Void-GitHub-Ingress-Proof` + `-Timestamp`                   | `X-Void-Auth-GitHub-Ingress` (`t=…,v1=…`)              | ingress HMAC                                                   |
| `x-void-dev-trigger`                                           | `X-Void-Auth-Dev`                                      | per-project dev token                                          |
| `x-void-restart`                                               | `X-Void-Auth-Restart`                                  | per-server dev token                                           |
| `X-Agent-Token`                                                | removed; the build agent already sends `Authorization` | per-build secret                                               |

Protocol (`X-Void-`): the Pages family becomes `X-Void-Pages`, `X-Void-Pages-Version`, `-Build`,
`-Redirect`, `-Preserved-Query`, `-Action-Result`, `-Action-Validation` and `-Followup`.
`x-isr-cache` becomes `X-Void-Cache`. Everything else keeps its name in canonical case:
`X-Void-Routing`, `X-Void-Timeout`, `X-Void-Storage-Error`, `X-Void-CLI-Version`,
`X-Void-Deploy-Idempotency-Key`, `X-Void-Deployment-Id`, the operator and audit response headers,
`X-Void-Dev-Asset-Request`, `X-Void-Email-Inbox`, `X-Void-R2-Object`, the email relay and receipt
headers, `X-Void-Probe-Challenge`/`-Generation`, the scanner `X-Void-Scan-*` and `X-Void-Copy*`
headers, and the outbound webhook headers `X-Void-Event`, `X-Void-Delivery` and `X-Void-Signature`.
Customers verify the webhook headers against these names, and the receiver isn't Void.

Removed:

- `X-VoidPages-Prerender`: `resolvesDeferredInline` uses the existing prerender context instead.
- `x-void-page-data`: delete the two readers. The legacy strip stays until 2.0.
- `X-Health-Check`: dispatch answers health checks only with `X-Void-Auth-Probe`.

Standard headers stay as they are, with their rule in the registry: `Purpose` and `Sec-Purpose`
(prefetch hints, untrusted), `Cf-Access-Jwt-Assertion` (verified, then kept from projects per
0102), `Cf-Access-Authenticated-User-Email` (never read), `CF-Access-Client-Id`/`-Secret` and
`cf-access-token` (origin-scoped outbound), `cf-connecting-ip` (Cloudflare overwrites it),
`Cloudflare-Workers-Version-Overrides` (any client can pin a version that's in the deployment)
and `x-revalidate` (documented app response header).

## The registry

`packages/edge/src/void-headers.ts`, exported from `@void/edge`. Dispatch, the proxy, the API, the
dashboard and the runtime already depend on `@void/edge`. It has no Node dependencies, and it
already holds the access and Pages constants. `@void/deploy-core` holds deploy contracts, and
dispatch doesn't depend on it directly. The email gateway gets `@void/edge` through
`@voidcloud/proxy`. The security scanner adds it as a dependency.

```ts
export const VoidHeader = defineVoidHeaders({
  AccessEmail: {
    name: 'Void-Access-Email',
    level: 'asserted',
    direction: 'request',
    setBy: ['dispatch'],
    readBy: ['runtime'],
    public: true,
  },
  OriginalUrl: {
    name: 'Void-Original-URL',
    level: 'asserted',
    direction: 'request',
    setBy: ['dispatch', 'edge'],
    readBy: ['runtime'],
    public: true,
    legacy: ['X-Void-Original-URL'],
  },
  CronAuth: {
    name: 'X-Void-Auth-Cron',
    level: 'credential',
    direction: 'request',
    setBy: ['user'],
    readBy: ['runtime'],
    public: true,
    legacy: ['x-void-internal'],
  },
  PagesBuild: {
    name: 'X-Void-Pages-Build',
    level: 'protocol',
    direction: 'both',
    setBy: ['browser', 'runtime'],
    readBy: ['runtime', 'dispatch'],
    public: false,
    legacy: ['X-VoidPages-Build'],
  },
  // ...
});
```

`defineVoidHeaders` checks the prefix against the level at the type level: `asserted` names must
match `` `Void-${string}` ``, `credential` names `` `X-Void-Auth-${string}` ``, and `protocol`
names `` `X-Void-${string}` `` but not `X-Void-Auth-`. `legacy` names are read and stripped like
the current name until 2.0.

Helpers take a registry entry, never a string:

- `readVoidHeader(headers, VoidHeader.PagesBuild)` reads the name, then each legacy name.
- `setVoidHeader(headers, entry, value)`.
- `takeVoidCredential(headers, VoidHeader.CronAuth, expected)` compares in constant time and
  deletes the header (and its legacy names).
- `stripAtVoidEdge(headers, 'request' | 'response')` deletes the `void-` prefix, the legacy names
  of asserted headers and, on requests, the `x-void-auth-` prefix.

## Enforcement

**Dispatch.** `stripAtVoidEdge(request.headers, 'request')` runs first in `dispatcher.fetch`, before
health, routing or Access. `stripAtVoidEdge(response.headers, 'response')` runs on every response,
replacing the per-name deletes. Dispatch then sets `Void-Access-*`, `Void-Original-URL` and
`Void-Preview-URL` as today.

**Runtime.** The Void Worker entry (`createWorkerFetch` in `runtime/routing/worker.ts`) and the Node
target strip requests on entry unless the Worker has the `__VOID_HEADER_BOUNDARY` binding. Only a
platform whose dispatch runs `stripAtVoidEdge` deploys that binding, so native Cloudflare, dev, Node,
build-time prerender and any older platform all strip. This generalizes `__VOID_ACCESS_IDENTITY`,
which covers only `void-access-`. A Worker with only that older binding keeps `Void-Access-*`, which
its dispatch already strips. The runtime doesn't strip responses: the `Void-*` response headers it
sets are signals for dispatch, which reads them and then strips every response. In phase 5, the
runtime also deletes any `x-void-auth-*` left after its own readers, so app code never sees a
credential.

Framework Workers, such as Astro and TanStack Start, have no Void entry on every request: the wrapper
from `cli/wrapper.ts` exists only for crons, queues, migrations, readiness or ISR. Behind a
platform, dispatch strips for them. On native Cloudflare they receive `Void-*` headers unchanged,
which the public headers page states.

**API, proxy and email gateway.** Each public `fetch` handler calls `stripAtVoidEdge`. Routes that
only another Void Worker may call, such as `/oauth/preview-serve/:id` and `/internal/*`, move to a
named `WorkerEntrypoint` that service bindings target and the public route can't reach.

**Preview hop and scanner copies.** `previews.ts` replaces its `x-void-*` strip with
`stripAtVoidEdge` plus its existing `Cookie`, `Authorization` and `cf-access-*` deletes. Pages
protocol headers now reach previews. Scanner runtime copies call `stripAtVoidEdge` so scans see
what production dispatch forwards.

**CI.** A test in `packages/edge` parses production sources in `packages/*/src`,
`platform/packages/*/src` and `platform/scripts` with the TypeScript parser. It fails when a string
or template literal outside `void-headers.ts` matches `/^x-void/i` or `/^Void-[A-Z]/`, or when a
lowercase `void-` literal is passed to a `Headers` method, `c.req.header()` or a `headers` object
key. Test files may use literals, but each must be a registered name or legacy name. During
migration a baseline file lists the files not yet migrated. Each phase shrinks it, and the last
phase deletes it. A second test checks that `docs/reference/headers.md` lists exactly the entries
marked `public`.

**App code is not affected.** The test scans Void's packages, not apps. Apps keep using
`c.req.header()` and `request.headers` for their own headers with no registration. They can still
read `Void-Access-Email` directly, and on the platform it's trustworthy. A `Void-*` header an app
sets on its response is stripped on the way out, which the reference page states.

## Migration and version skew

| Case                                            | What happens                                                                                                                                                                                                                                     |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Older SDK app behind a newer dispatch           | Dispatch reads and strips legacy names (`X-Void-No-Match`, `X-VoidPages`, …) and sets both `Void-Original-URL` and `X-Void-Original-URL`. The app keeps working without a redeploy.                                                              |
| Newer SDK app behind an older dispatch          | The CLI's `MIN_PLATFORM_VERSION` rises to the platform release that ships `stripAtVoidEdge`, so `void deploy` refuses the older platform. If a Worker reaches one anyway, it has no `__VOID_HEADER_BOUNDARY` binding and strips `Void-*` itself. |
| Browser tab on the old build after a deploy     | The old tab sends `X-VoidPages`. The runtime answers any legacy Pages request with the existing stale-build reload reply, so the tab reloads once. The server never answers in the old dialect.                                                  |
| Platform calls an older SDK Worker              | The API, dispatch and proxy send both `X-Void-Auth-Project` and `x-void-internal` until 2.0.                                                                                                                                                     |
| External scheduler on a native framework Worker | `x-void-internal` is still accepted as a legacy name for `X-Void-Auth-Cron` until 2.0, with a deprecation warning in logs.                                                                                                                       |
| Dev scripts                                     | `x-void-dev-trigger` is still accepted until 2.0. The printed curl uses the new name.                                                                                                                                                            |

Ordering matters for Pages: an older dispatch that sees `X-Void-Pages` treats the request as an
HTML request and could store a JSON answer under the HTML cache key. The `MIN_PLATFORM_VERSION`
gate is what prevents this, so the platform release ships before the SDK release that sends new
names.

Cache effects:

- No cache key includes a request header, so no shared cache key changes.
- Browser caches see new `Vary` names (`X-Void-Pages`, `X-Void-Pages-Version`) and miss once per
  URL.
- Cache API entries stamped `x-void-shared-cache-policy` stay valid, because the stamp check reads
  the legacy name. No cold cache after the upgrade.
- JSON entries stamped with `X-VoidPages-Build` are read through the legacy name.

Upgrade requirements: platform operators run `void platform upgrade`. Apps change nothing and pick
up new names on their next deploy. Removing legacy names is a 2.0 change.

## Docs

- New `docs/reference/headers.md`. It opens with the trust-level table, then lists every `public`
  entry: `Void-Access-*`, `Void-Original-URL`, `X-Void-Auth-Cron`, `X-Void-Auth-Dev`,
  `X-Void-Routing`, `X-Void-Pages` and `X-Void-Pages-Version` (for anyone running a CDN in front of
  a native deploy, which must vary on them), `X-Void-Deploy-Idempotency-Key`, the webhook headers,
  and the standard headers Void reads.
- Update `guide/jobs.md`, `guide/queues.md` and `guide/email/sending.md` for the renamed
  credentials. Update `guide/edge/revalidation.md`, whose cache-bypass list names two
  `Void-Access-*` headers while the code bypasses on the whole prefix. Link `zero-trust.md` and
  `rewrites.md` to the reference.

## Phases

One PR each, about 100 production lines, platform first.

1. Registry, helpers and the literal test with a full baseline. Reference page. No behavior change.
2. `stripAtVoidEdge` in dispatch, the runtime (with `__VOID_HEADER_BOUNDARY`), the preview hop
   and scanner copies. This replaces 0101 phase 16's strip.
3. The API, proxy and email gateway internal entrypoints. Probe token scoped to health. Email
   HMAC bound to route and time.
4. Asserted renames with legacy names. Delete the `x-void-page-data` readers and
   `X-VoidPages-Prerender`.
5. Credential split and `takeVoidCredential` everywhere.
6. Pages rename, the legacy reload reply, `MIN_PLATFORM_VERSION`.
7. Burn the baseline to zero.
8. 2.0: remove legacy names and `__VOID_ACCESS_IDENTITY`.

## Not doing

- An explicit allowlist of the headers dispatch forwards. It would break app headers. Void only
  owns its reserved prefixes.
- Signing asserted headers with an HMAC from dispatch. The binding plus prefix strip already proves
  the hop. Signing adds a secret on every project Worker for no new guarantee.
- Rejecting reserved prefixes in user `headerRules`. A `Void-*` rule is stripped anyway, and an
  `X-Void-*` rule affects only the app's own responses.
- Renaming `x-revalidate` or the webhook headers. Both are documented contracts with third-party
  readers.

---
title: Void HTTP headers and trust levels
status: accepted
created: 2026-12-14
updated: 2026-12-19
---

# Void HTTP headers and trust levels

Background: [project Zero Trust](./0083-project-zero-trust.md),
[cross-project Access token replay](./0102-cross-project-access-token-replay.md). This record
gives every header Void sets, reads or forwards a trust level that its name shows. It declares the
headers in one registry and enforces each level's filtering rule from that registry. It replaces the
header item in §9 of the employee-publishing record ([0101](./0101-employee-publishing-restrictions.md)),
which planned to strip every client `x-void-*` header.

An independent review on 2026-12-16 accepted the record with changes, which this version includes:

- credentials are taken by their reader before any strip;
- an installer credential replaces the probe token on installer routes;
- a rollback floor;
- two releases for the API entrypoints;
- a substring-aware literal check;
- no Pages rename and no new binding.

## Problem

Void uses about 70 header names across the runtime, dispatch, the proxy, the API, the email
gateway, the security scanner and the CLI. They grew one feature at a time.

- **The name doesn't say who may send it.**
  - `x-void-internal` sounds trusted, but it carries 11 different credentials. One of them is a
    `CRON_SECRET` that any scheduler sends to a native Worker.
  - `X-Void-Original-URL` is a trusted assertion that dispatch must strip, yet it looks like
    `X-Void-CLI-Version`, which any client may send.
- **Filtering is per name and per site.**
  - Dispatch deletes client copies of `X-Void-Original-URL` and of the `void-access-` prefix.
  - Each Durable Object hop deletes its own header by hand.
  - A new trusted header can be forged until someone remembers to add a delete.
- **A list breaks under version skew.** Dispatch serves apps built with many SDK versions. A
  header added in a newer SDK is unknown to an older dispatch, so a strip list there can't remove
  it.
- **Constants are scattered.**
  - Pages names live in four modules plus bare literals, and `X-VoidPages-Followup` is defined
    twice.
  - Scanner headers are duplicated between the API and the scanner.
  - `x-void-internal` has no constant at all.
  - Several credential readers live inside generated-code strings (`compileRouteTable`,
    `generateWrapperSource`).

No header can be forged with high impact today. The inventory found these:

| Finding                                                                                                                                                                                                             | Where                                                                            | Impact                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| The `X-Void-Platform-Probe` token also authorizes installer routes. These include `domain-activate` and `email-bootstrap`. `domain-preflight` tells the caller which zones the platform's Cloudflare token can see. | API `installerProbe` gate, `platformDomainActivation`, `platformDomainPreflight` | Medium: the probe token sits in three Workers, and one leak allows changes |
| `X-Void-Preview-URL` is trusted when present, on a route the public API host also serves                                                                                                                            | `previews.ts` preview-serve handler                                              | Low: the caller still needs their own preview ticket                       |
| `X-Void-Auth-Setup` lets a request past the paused-traffic gate just by being present                                                                                                                               | API `authenticationSetup` gate                                                   | Low: the handler still checks the HMAC                                     |
| Email action HMACs cover the body only, not the route or time                                                                                                                                                       | `internal-email-actions.ts`                                                      | Low: needs captured service-binding traffic                                |
| Token comparisons use `===` rather than a constant-time compare                                                                                                                                                     | migration handlers, `createBindingHandler`, `__voidTriggerUnauthorized`          | Low                                                                        |
| App global middleware runs before `/__void/scheduled`, `/__void/queue` and `/__void/*`, and sees `x-void-internal`                                                                                                  | `compileRouteTable`; the proxy's `dispatchToWorker` says so                      | Low: app code can read the project token                                   |
| `X-Health-Check: void-admin` makes dispatch answer `/health` for any client on an install with no installation ID                                                                                                   | `dispatcher.fetch`; hosted operator health sends it                              | Low                                                                        |
| `X-Void-No-Match` reaches browsers on native and Node                                                                                                                                                               | routing runtime                                                                  | Information only                                                           |
| `x-void-page-data` from an upstream response wins over the page's embedded data when filling the JSON cache                                                                                                         | `populateJsonEdgeCache` in `@void/isr`, dispatch                                 | Low: nothing in Void sets it anymore                                       |
| Scanner runtime copies skip dispatch's strip, so scans can report spoofing that production prevents                                                                                                                 | `security/runtime-copy-sources.ts`                                               | Scan accuracy                                                              |
| Encoded `/__void/` paths reach internal routes                                                                                                                                                                      | dispatch                                                                         | Fixed in #1290; every handler reached checks a token                       |

`X-VoidPages-Prerender` can be sent by any client, but that isn't a forgery: `Purpose: prefetch`
already resolves deferred props inline. Removing it is cleanup.

## Trust levels

Each level has its own prefix and one filtering rule.

| Level      | Prefix                                                                           | Who may send it                                       | Filtering rule                                                                                                                                                                                                                                                                            | Enforced in                                                                                                                                                              |
| ---------- | -------------------------------------------------------------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Asserted   | `Void-`                                                                          | Only a Void hop, after it verifies the fact           | Stripped from every request that enters Void from outside, and from every response that leaves Void                                                                                                                                                                                       | Dispatch ingress and egress; the runtime entry when no stripping dispatch is in front, and its exit when no dispatch is in front at all; the preview hop; scanner copies |
| Credential | `X-Void-Auth-`                                                                   | A caller holding the named secret                     | Checked, then stripped. Each edge first checks the credentials whose registry `readBy` names it, in constant time, and records the verdict on the request scope. Hops that forward to a project or to app code then strip the prefix and every registered credential name under `x-void-` | `checkVoidCredential()` at each edge's entry; dispatch ingress; runtime entry                                                                                            |
| Protocol   | `X-Void-` (any other), plus the existing `X-VoidPages*` family and `x-isr-cache` | Anyone: Void's browser code, the CLI, Void components | Passed through unchanged. Never trusted on its own: the reader validates the value, and any authority comes from the request's credential                                                                                                                                                 | The reader                                                                                                                                                               |
| Standard   | none (`Purpose`, `Cf-Access-*`, `cf-connecting-ip`, …)                           | Browsers or Cloudflare                                | Per header, stated in the registry. Not renamed                                                                                                                                                                                                                                           | The reader                                                                                                                                                               |

An unregistered header with a reserved prefix that arrives from outside:

- `Void-*`: stripped. The rule is a prefix, so it also covers names that a newer SDK adds behind an
  older dispatch.
- `X-Void-Auth-*`: no reader takes it, and dispatch and the runtime strip it before app code.
- `X-Void-*`: passed through. Nothing reads it.

### Why a prefix per level

The alternative was keeping `x-void-*` everywhere, with an explicit registry list driving every
strip. It needs no renames, but the name stops telling a reader what Void does with the header.
An older dispatch also can't strip a name it doesn't know yet.

Of the two prefix shapes considered, the `Void-` / `X-Void-` split needs the fewest renames:
`Void-Access-*` (shipped in 1.15.0 and documented) already follows it. Spelling out the level
(`Void-Trusted-*`, `Void-Client-*`) would rename every documented header and make it longer.
`X-Void-` keeps the convention that a client may send an `X-` header. `X-Void-Auth-` sits inside it
so that every credential name says "secret".

### Why credentials are taken before the strip

A strip that runs first would delete credentials before the code that reads them:

- dispatch, the proxy and the API answer `/health` with the probe;
- the installer CLI and GitHub call the API over public HTTPS with the setup, app-access, ingress
  and installer credentials;
- native Workers and the dev server authorize `/__void/scheduled` and dev triggers.

So each edge takes the credentials it reads, then strips. The runtime takes the project, cron and
dev credentials at its entry, before app middleware. The `/__void/*` handlers check the recorded
verdict, not the header, so app middleware never sees a credential.

Since 2026-12-19 a Void Worker also answers `/__void/*` before the app, as the framework wrapper
already did for its triggers. App middleware used to run first, and a site-wide sign-in redirect or a
catch-all route could answer a queue batch, a cron run or a binding call in place of its handler. Global
middleware therefore no longer runs for those calls, as on native Cloudflare. A framework Worker
has no binding handler, so its wrapper answers binding calls with 404 and the proxy uses the REST
API. Workers deployed earlier keep the old order, so the queue relay, the cron relay and the proxy don't
follow a redirect and treat it as a failure.

## Names after the change

Asserted (`Void-`):

| Today                                                         | After                      | Direction        | Set by → read by                                                       |
| ------------------------------------------------------------- | -------------------------- | ---------------- | ---------------------------------------------------------------------- |
| `Void-Access-Email`, `-Sub`, `-Name`, `-Project`, `-Audience` | unchanged                  | request          | dispatch → `getAccessIdentity()`                                       |
| `X-Void-Original-URL`                                         | `Void-Original-URL`        | request          | dispatch, edge Worker → `c.originalUrl()`                              |
| `X-Void-Preview-URL`                                          | `Void-Preview-URL`         | request          | dispatch → API preview entrypoint                                      |
| `x-void-auth-session`                                         | `Void-Session`             | request          | Worker → WebSocket Durable Object                                      |
| `x-void-sandbox-port`                                         | `Void-Sandbox-Port`        | request          | Worker → Sandbox Durable Object                                        |
| `X-Void-No-Match`                                             | `Void-No-Match`            | response         | runtime → dispatch fallback                                            |
| `X-Void-Asset-Miss`                                           | `Void-Asset-Miss`          | response         | runtime → dispatch retained assets                                     |
| `Void-Named-File`                                             | unchanged                  | request          | dispatch → runtime: a rule names the HTML file at this path            |
| `Void-Stored-Page`                                            | unchanged                  | both             | dispatch → runtime: a stored page's headers. Runtime → dispatch: used? |
| `Void-Page-Headers`                                           | unchanged                  | both             | dispatch asks, runtime lists the page's own headers                    |
| `Void-Page-Path`                                              | unchanged                  | both             | the page that a stored copy is of, after a rewrite in middleware       |
| `Void-Fallback-Path`                                          | unchanged                  | both             | the page that a stored copy is of, after a fallback rule               |
| `Void-Page-Overrides`                                         | unchanged                  | both             | the headers of middleware that the stored page replaced or removed     |
| `x-void-shared-cache-policy`                                  | `Void-Shared-Cache-Policy` | response, stored | ISR and dispatch Cache API entries                                     |

Credentials (`X-Void-Auth-`). The rule is one header per secret:

| Today                                                          | After                                                  | Secret                                                                            | Read by              |
| -------------------------------------------------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------- | -------------------- |
| `x-void-internal` (platform ↔ project, proxy → API revalidate) | `X-Void-Auth-Project`                                  | the project's `__VOID_PROXY_TOKEN`                                                | runtime, API         |
| `x-void-internal` (proxy → API verify-owner)                   | `X-Void-Auth-Owner`                                    | HMAC under `JWT_SECRET`                                                           | API entrypoint       |
| `x-void-internal` (proxy, email gateway → API email routes)    | `X-Void-Auth-Email`                                    | HMAC under `EMAIL_SIGNING_SECRET`, bound to route and time                        | API entrypoint       |
| `x-void-internal` (native `/__void/scheduled`)                 | `X-Void-Auth-Cron`                                     | `CRON_SECRET`                                                                     | runtime              |
| `x-void-proxy-internal`                                        | `X-Void-Auth-Proxy`                                    | HMAC per route and project                                                        | API                  |
| `X-Void-Platform-Probe`                                        | `X-Void-Auth-Probe`                                    | probe token, health checks only                                                   | dispatch, proxy, API |
| none                                                           | `X-Void-Auth-Installer`                                | installer HMAC, see [Installer credential](#installer-credential-and-probe-scope) | API                  |
| `X-Void-Auth-Setup`                                            | unchanged                                              | setup HMAC                                                                        | API                  |
| `X-Void-App-Access-Setup`                                      | `X-Void-Auth-App-Access`                               | app-access setup HMAC                                                             | API                  |
| `X-Void-GitHub-Ingress-Proof` + `-Timestamp`                   | `X-Void-Auth-GitHub-Ingress` (`t=…,v1=…`)              | ingress HMAC                                                                      | API                  |
| `x-void-dev-trigger`                                           | `X-Void-Auth-Dev`                                      | per-project dev token                                                             | runtime (dev)        |
| `x-void-restart`                                               | `X-Void-Auth-Restart`                                  | per-server dev token                                                              | dev server           |
| none                                                           | `X-Void-Auth-Dev-Module`                               | per-server dev token                                                              | runtime              |
| `X-Agent-Token`                                                | removed; the build agent already sends `Authorization` | per-build secret                                                                  | API                  |

Legacy credential names are taken like the current name until 2.0: read, compared in constant time
and deleted by the reader. Dispatch's ingress strip deletes every registered credential name,
legacy names included. Platform calls into projects go through the dispatch namespace binding, not
`dispatcher.fetch`, so that strip never removes a credential the platform sent.

Protocol (`X-Void-`) headers keep their names:

- the Pages family (`X-VoidPages`, `X-VoidPages-Version`, `-Build`, `-Redirect`,
  `-Preserved-Query`, `-Action-Result`, `-Action-Validation`, `-Followup`) and `x-isr-cache`. The
  registry type accepts `X-VoidPages*` and `x-isr-cache` as protocol names;
- `X-Void-Routing`, `X-Void-Timeout`, `X-Void-Storage-Error`, `X-Void-CLI-Version`,
  `X-Void-Deploy-Idempotency-Key`, `X-Void-Deployment-Id`;
- the operator and audit response headers;
- `X-Void-Dev-Asset-Request`, `X-Void-Email-Inbox`, `X-Void-R2-Object`, `x-void-kv-metadata`;
- the email relay and receipt headers, `X-Void-Probe-Challenge` and `-Generation`;
- the scanner `X-Void-Scan-*` and `X-Void-Copy*` headers;
- the outbound webhook headers `X-Void-Event`, `X-Void-Delivery` and `X-Void-Signature`. Customers
  verify these against their names, and the receiver isn't Void.

`x-void-test-connection`, `-route`, `-auth` and `-error` drive the local Worker that
`createTestEnv()` generates. No Void edge sits in front of that Worker, so they stay protocol
headers under their names.

Removed:

- `X-VoidPages-Prerender`: `resolvesDeferredInline` uses the existing prerender context instead.
- `x-void-page-data`: delete the two readers. The asserted strip removes it until 2.0.
- `X-Health-Check`: dispatch answers health checks only with the probe credential, after hosted has
  its own probe secret.

Standard headers keep their names, with their rule in the registry:

- `Purpose` and `Sec-Purpose`: prefetch hints, untrusted.
- `Cf-Access-Jwt-Assertion`: verified, then kept from projects per 0102.
- `Cf-Access-Authenticated-User-Email`: never read.
- `CF-Access-Client-Id`, `CF-Access-Client-Secret` and `cf-access-token`: origin-scoped outbound.
- `cf-connecting-ip`: Cloudflare overwrites it.
- `Cloudflare-Workers-Version-Overrides`: any client can pin a version that's in the deployment.
- `x-revalidate`: a documented app response header.

## The registry

`packages/edge/src/void-headers.ts` holds the registry. `@void/edge` has no Node dependencies,
already holds the access and Pages constants, and every Void Worker already depends on it. The
email gateway and the security scanner add it as a direct `workspace:*` dependency, which is not a
new npm package.

Exports are split by audience:

- The root `@void/edge` exports only entries that apps, the SDK runtime or Pages use: asserted
  headers, the project, cron and dev credentials, and the protocol headers the SDK sends.
- Platform-only entries live in `@void/edge/platform-headers`, a subpath documented as internal
  like `@void/edge/visit-analytics`. These are the scanner, email gateway, operator, installer and
  GitHub ingress entries.

```ts
export const VoidHeader = {
  AccessEmail: { name: 'Void-Access-Email', level: 'asserted', direction: 'request', public: true },
  OriginalUrl: {
    name: 'X-Void-Original-URL',
    next: 'Void-Original-URL',
    level: 'asserted',
    direction: 'request',
    public: true,
  },
  ProjectAuth: {
    name: 'x-void-internal',
    next: 'X-Void-Auth-Project',
    level: 'credential',
    direction: 'request',
    readBy: ['runtime', 'api'],
    public: true,
  },
  PagesBuild: {
    name: 'X-VoidPages-Build',
    level: 'protocol',
    direction: 'both',
    public: false,
  },
} as const;

/** The annotation checks every entry's name against its level. */
export const VOID_HEADER_SPECS: ReadonlyArray<VoidHeaderSpec> = Object.values(VoidHeader);
```

The type of `VOID_HEADER_SPECS` checks each name against its level:

- `asserted` names match `` `Void-${string}` ``;
- `credential` names match `` `X-Void-Auth-${string}` ``;
- `protocol` names match `` `X-Void-${string}` ``, `` `X-VoidPages${string}` `` or
  `x-isr-cache`.

An entry whose name doesn't fit yet carries its final name in `next` until the rename phase. After
a rename, the old name moves to `legacy`.

Helpers take a registry entry, never a string:

- `readVoidHeader(headers, VoidHeader.OriginalUrl)` reads the name, then each legacy name.
- `setVoidHeader(headers, entry, value)` sets the name, and during a rename the legacy name too.
- `checkVoidCredential(headers, entry, expected)` reads the credential and compares it in constant
  time. Hops that never forward (the API, the proxy) use it, since their request headers are
  immutable.
- The compare walks the presented value, wrapping around the secret, and folds the length mismatch
  in, so its time depends only on what the caller sent and reveals nothing about a secret the
  operator chose, such as `CRON_SECRET`, not even its length. It stays synchronous, unlike hashing
  both values with WebCrypto, so the runtime's entry does not become async.
- There is no `takeVoidCredential`. Each edge checks with `checkVoidCredential`, then strips, so the
  credentials that share `x-void-internal` until phase 8 are all checked before anything is deleted.
- `stripAtVoidEdge(headers, 'request' | 'response')` deletes the `void-` prefix and every name an
  asserted header has had. Phase 3 extends it, on requests, to the `x-void-auth-` prefix and every
  registered credential name under `x-void-`. `X-Agent-Token` stays: only the API reads it, no app
  edge stands in front of the API, and an app may use the name for its own callers. Only hops that forward to a project or app code call it on requests.
  It lives in the internal subpath `@void/edge/void-header-strip`, which dispatch and the SDK
  runtime import, so it stays off the public root.

## Enforcement

**Dispatch.** `dispatcher.fetch` handles each request in this order:

1. It checks the probe credential for `/health`.
2. It runs `stripAtVoidEdge(request.headers, 'request')` before routing or Access.
3. It sets `Void-Access-*`, `Void-Original-URL` and `Void-Preview-URL` as today.

`stripAtVoidEdge(response.headers, 'response')` runs on every metered response, replacing the
per-name deletes.

**Runtime: asserted headers.** The Void Worker entry (`createWorkerFetch`) and the Node target
strip `Void-*` and the legacy asserted names on entry. They skip this when the Worker's
`__VOID_ACCESS_IDENTITY` binding says that dispatch already did. The binding's value carries how
much dispatch strips:

- **absent:** native Cloudflare, dev, Node, build-time prerender. The runtime strips every asserted
  header.
- **`'1'`:** an older platform whose dispatch deletes client copies of `void-access-*` and
  `X-Void-Original-URL`, and sets both legitimately. The runtime strips every other asserted header
  and keeps those, so a newer SDK on an older platform keeps `getAccessIdentity()` and
  `c.originalUrl()`.
- **`'2'`:** a platform whose dispatch runs `stripAtVoidEdge`. The runtime strips nothing asserted.

Older SDKs only check that the binding is defined, so `'2'` keeps working for them, and no 2.0
removal step is needed. `hasPlatformAccess()` checks the same thing.

On exit, the runtime strips asserted response headers only when the binding is absent, so
`X-Void-No-Match` and `X-Void-Asset-Miss` no longer reach browsers on native, Node or in dev.
Under `'1'` and `'2'` they are signals that dispatch reads before it strips them, so the runtime
leaves them. An older dispatch deletes exactly those signals and the shared-cache stamp.

Every framework Worker (Astro, TanStack Start) that Void deploys runs the wrapper from
`generateWrapperSource` on each request: native deploys and both managed framework deploys set
`readiness`. The wrapper skips the asserted strip. Behind a platform, dispatch strips for them. On
native Cloudflare they receive `Void-*` headers unchanged, which the public headers page states.

**Runtime: credentials.** At its entry, before app middleware, the runtime:

1. checks `ProjectAuth` against `__VOID_PROXY_TOKEN`, `CronAuth` against `CRON_SECRET` and, on the dev
   server, `DevAuth` against the dev trigger token;
2. records the verdict on the request scope;
3. deletes the `x-void-auth-` prefix and every registered credential name.

This applies with or without the binding, because platform-to-project calls arrive with
credentials. `enterVoidRuntime` does all three for `createWorkerFetch`, the built Node server and
the Node dev server (one `__voidServeNode` entry). `/__void/scheduled`, `/__void/queue`, the
migration routes, the remote binding routes and the dev triggers check `hasRuntimeCredential`
instead of a header. The migration handlers take the verdict from their caller, and the binding
handler no longer authenticates on its own. A Void Worker's `/__void/scheduled` accepts the project
token only, as before. The dev inbox and restart routes belong to the Vite dev server, which reads
`DevAuth` and `RestartAuth` before the Worker and already compared them in constant time.

The framework wrapper always bundles the same entry as `__void_runtime_entry.mjs` and runs it on
every request before the framework, without the asserted strip. That matters even for an app with
no jobs, queues or migrations: the proxy sends binding operations to the project's Worker with the
project token, and the framework must not see it. Its `/__void/scheduled` keeps today's rule: the
project token when a platform set one, else `CRON_SECRET`. The framework dev trigger compares
through the same entry, and a dev server middleware deletes every credential from the other
requests before the framework sees them.

The built Node server passes the host's `c.env` through, including `@hono/node-server`'s
`incoming`, whose raw headers the entry does not rewrite. It stays: Hono's `getConnInfo` reads the
socket from it, and no Void hop sends a secret to a Node server, which has neither
`__VOID_PROXY_TOKEN` nor `CRON_SECRET` in its bindings.

**API, proxy and email gateway.** Each public handler takes the credentials its routes read. These
Workers never forward a request to a project or to app code, so their public handlers delete
`Void-*` but leave `X-Void-Auth-*` to the readers. Their readers compare in constant time: the probe through
`checkVoidCredential` (`hasInstallerProbe` in the API), the HMAC credentials through their
verifiers.

**Routes that move to a named `WorkerEntrypoint`** that service bindings target and the public
route can't reach:

- `/oauth/preview-serve/:id`;
- `/internal/email/*`;
- `/internal/revalidate`;
- `/internal/verify-owner`;
- `/internal/verify-prerender-build`;
- `/internal/resolve-resource` and `/internal/resolve-worker`.

These stay public:

- `/internal/platform/*`: the installer CLI calls these, under the installer credential.
- `/internal/github-webhook`: it has its own ingress HMAC.
- `/internal/ai-logging`: kept for 1.8.x proxies.

**Preview hop and scanner copies.** The preview request re-enters `dispatcher.fetch` through the
`PreviewDispatcher` entrypoint, so dispatch's own ingress and egress strips cover asserted headers
on that hop. `previews.ts` deletes `Cookie`, `Authorization` and `cf-access-*`, and runs
`stripAtVoidEdge` for credentials and asserted headers. Phase 3 replaced its blanket `x-void-*`
delete, so protocol headers now reach a preview as they reach production.
Scanner runtime copies strip both directions, so scans see what production dispatch forwards.

**CI.** A test in `packages/edge` parses production sources in `packages/*/src`,
`platform/packages/*/src` and `platform/scripts`, excluding `platform/scripts/fixtures/*` (app
code). It reports:

- any string or template literal outside the registry that contains a registered name, legacy name
  or `next` name anywhere in it, case-insensitively. This catches names inside generated-code
  strings;
- any `X-Void-…` or `x-void-…` token anywhere in a literal, or a `Void-` token followed by a
  capital letter and shaped like a header name (`Void-Word` or `Void-Word-Word`, not followed by
  `/`). Case-sensitivity and the `/` rule let prose such as `Void-managed` and the
  `Void-Security-Webhook/1` user agent through, so no allowlist is needed;
- a lowercase `void-` literal in a header position: a `Headers` method, `c.req.header()` or a key
  of a headers object.

Generated code interpolates registry names instead of spelling them. Test files may spell
registered names only.

During migration, a baseline file lists the files not yet migrated. Each phase shrinks it, and the
last phase deletes it. A second test checks that `docs/reference/headers.md` lists exactly the
entries marked `public`.

**App code is not affected.**

- The test scans Void's packages, not apps.
- Apps keep using `c.req.header()` and `request.headers` for their own headers, with no
  registration.
- They can still read `Void-Access-Email` directly, and on the platform it can be trusted.
- A `Void-*` header that an app sets on its response is stripped on the way out of the platform,
  which the reference page states.

## Installer credential and probe scope

The probe token answers health checks and nothing else. The routes the installer CLI calls over
the public internet move to `X-Void-Auth-Installer`:

- `domain-activate` and `domain-preflight`;
- `email-bootstrap` and `sandbox-drain`;
- `app-access` and `app-access/turn-off`;
- `/__void/platform/deployment-execution`.

`auth-initialize` keeps `X-Void-Auth-Setup`.

`X-Void-Auth-Installer` is an HMAC like setup's:

```http
X-Void-Auth-Installer: t=<unix seconds>,v1=<hex HMAC-SHA256(installerToken, "void-installer:v1\n<installation id>\n<METHOD>\n<path>\n<t>\n<sha256 hex of body>")>
```

- The installer derives `installerToken` from the manifest's ownership nonce, like the probe token.
- The API is the only Worker that gets it, as the `PLATFORM_INSTALLER_TOKEN` secret. The probe
  token sits in dispatch, the proxy and the API.
- The API accepts a timestamp within five minutes.

Rollout:

1. One release where the CLI sends both headers, and the API accepts the probe on the old routes
   with a logged deprecation warning. An old CLI against a new API keeps working.
   `MIN_PLATFORM_VERSION` guards only the other direction.
2. The next release stops accepting the probe on those routes.

Three places change together:

- the API's lifecycle gate (`installerProbe` in `api/src/index.ts`);
- the Access bypass in `middleware/platform-access.ts`;
- each handler's own check.

The setup gate lets a request through paused traffic only after the setup HMAC verifies, not just
because the header is present.

Hosted operator health sends `X-Health-Check` because hosted has no installation ID and no
`PLATFORM_HEALTH_PROBE_TOKEN` (`system-operations.ts`). Hosted deploys get their own probe secret
in dispatch, the proxy and the API first. Only then do dispatch and the operator drop
`X-Health-Check`.

## Migration and version skew

| Case                                            | What happens                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Older SDK app behind a newer dispatch           | Dispatch reads `X-VoidPages` and the other protocol headers as today. It strips only legacy asserted names (`X-Void-No-Match`, `X-Void-Original-URL`, …), after reading the response signals. During the asserted renames it sets both `Void-Original-URL` and `X-Void-Original-URL`. The app keeps working without a redeploy.                                                         |
| Newer SDK app behind an older dispatch          | The Worker's binding is `'1'` or absent, so the runtime strips asserted headers itself. Under `'1'` it keeps `Void-Access-*` and `X-Void-Original-URL`, which that dispatch strips and sets, so `getAccessIdentity()` and `c.originalUrl()` keep working. `MIN_PLATFORM_VERSION` doesn't need to rise, because the runtime's own strip under `'1'` or absent covers the older dispatch. |
| Platform calls an older SDK Worker              | The API, dispatch and proxy send both `X-Void-Auth-Project` and `x-void-internal` until 2.0.                                                                                                                                                                                                                                                                                            |
| Old CLI against a newer API                     | The API accepts the probe on installer routes for one release, with a warning.                                                                                                                                                                                                                                                                                                          |
| External scheduler on a native framework Worker | `x-void-internal` is accepted as a legacy name for `X-Void-Auth-Cron` until 2.0, with a deprecation warning in logs.                                                                                                                                                                                                                                                                    |
| Dev scripts                                     | `x-void-dev-trigger` is accepted until 2.0. The printed curl uses the new name.                                                                                                                                                                                                                                                                                                         |
| Rollback of dispatch below the strip release    | Refused (below). Otherwise Workers carrying `'2'` would trust a forged `Void-Original-URL`, and `c.originalUrl()` would return it.                                                                                                                                                                                                                                                      |

The invariant: the API provisions `__VOID_ACCESS_IDENTITY = '2'` only when dispatch already
strips. Hosted deploys dispatch before the API, and a self-hosted upgrade pauses traffic until the
whole runtime commits. So no Worker gets `'2'` while an older dispatch serves it. The rollback
floor keeps that true afterwards.

Cache effects:

- No cache key includes a request header, so no shared cache key changes.
- No `Vary` name changes, so browser caches don't miss.
- Cache API entries stamped `x-void-shared-cache-policy` stay valid, because the stamp check reads
  the legacy name. The cache isn't cold after the upgrade.

Upgrade requirements: platform operators run `void platform upgrade`. Apps change nothing and pick
up new names on their next deploy. Removing legacy names is a 2.0 change outside this record.

## Rollback floor

The release that ships the asserted strip and binding value `'2'` becomes the rollback floor.

- The runtime manifest's `safetyProtocols` gains `headerStrip: 0 | 1`, next to `sandboxDrain`.
  The floor release sets it to `1`. An upgrade whose installed `headerStrip` is below the
  runtime's takes the staged, traffic-paused path, which also pauses the API, because the API
  deploys before dispatch and would otherwise provision `'2'` while the old dispatch serves.
  Activation then records the runtime's value in the installation checkpoint, so the installed
  value means the live dispatch strips.
- `void platform rollback` and `void platform upgrade --runtime` refuse a runtime whose
  `headerStrip` is below the installed one, the same way they refuse an older `sandboxDrain`.
- A CLI from before the floor release doesn't know `headerStrip` and drops it when it rewrites the
  installation manifest, so it neither enforces nor keeps the floor. Rollback therefore checks the
  higher of the checkpoint and the verified source runtime (`installedProtocolLevel`), as it
  already did for the usage protocol, and now does for `sandboxDrain` too. `upgrade --runtime` has
  no verified source runtime and still reads the checkpoint, so the maintenance guide tells
  operators to update every CLI that manages the installation before the floor release.
- On hosted, deploys tag dispatch versions with the platform release, from the floor release on.
  Every earlier version is untagged, so `void platform worker rollback dispatch <version>` and
  `rollback-all` refuse an untagged dispatch version (`prepareWorkerRollback`). A version created
  by a secret change may be untagged too, and is refused to be safe.
- [Operations](../operations.md) notes the floor and the command to roll forward instead.

## Hosted deploy order

`platform/scripts/deploy-workers.ts` deploys the proxy, email gateway and tail, then dispatch, then
the API. A binding to a new API entrypoint would therefore deploy before the API exports it. The
entrypoints ship in two releases:

- **Release A:** the API exports the entrypoints and keeps its public routes.
- **Release B:**
  - callers bind to the entrypoints, and the public routes go;
  - email HMACs bind to route and time;
  - the API verifies both email HMAC forms for one release.

## Docs

- `docs/reference/headers.md` opens with the trust-level table. It says where Void deletes `Void-*`
  headers, including the framework exception for `Void-*` on native Cloudflare, and that credentials go everywhere. It lists every `public` entry: `Void-Access-*`,
  `X-Void-Auth-Cron`, `X-Void-Auth-Dev`, `X-Void-Routing`, `X-Void-Deploy-Idempotency-Key`, the
  webhook headers, and the standard headers Void reads.
- `docs/reference/headers.md` also says that a CDN in front of a native deploy must vary on
  `X-VoidPages` and `X-VoidPages-Version`.
- Update `guide/edge/revalidation.md`, whose cache-bypass list names two `Void-Access-*` headers
  while the code bypasses on the whole prefix.
- Update `guide/jobs.md`, `guide/queues.md` and `guide/email/sending.md` for the renamed
  credentials, with the legacy names and their 2.0 removal.
- Document the installer credential and the rollback refusal in the platform administration guide
  and the CLI reference.

## Phases

One draft PR each, platform first. Each PR's regression tests go through the real entry point and
fail on the code before it.

1. Registry with split exports, the substring-aware literal test with a baseline, and the reference
   page. No behavior change.
2. The asserted strip: dispatch ingress and egress, the runtime entry and exit under the binding
   values, the preview hop and scanner copies. Binding value `'2'`, the rollback floor and the
   operations note.
   - Tests: a `Void-Future` request header doesn't reach the project, and a `Void-Future` response
     header doesn't reach the client, both through `dispatcher.fetch` with a fake namespace.
     `/health` with the probe still answers. On native, a raw `c.req.header('Void-Access-Email')`
     echo returns nothing for a forged header, and a 404 carries no `X-Void-No-Match`. A
     rollback below the floor is refused.
3. Credential plumbing under today's names: take, then strip, at every edge. The runtime takes
   credentials before app middleware. Constant-time compares everywhere.
   - Tests: in workerd, `POST /__void/scheduled` returns 200 without running app global middleware,
     and app requests carry no `x-void-internal` or `x-void-auth-*`, in both native and wrapper
     builds.
4. The installer credential with dual acceptance, and the hosted probe secret. `X-Health-Check`
   goes after that.
   - Tests: the probe alone on `domain-activate` returns 404. `X-Void-Auth-Setup: x` while traffic
     is paused returns 503.
5. API entrypoints, release A.
6. API entrypoints, release B.
   - Test: a forged `X-Void-Preview-URL` on the public preview-serve route returns 404.
7. Asserted renames, set and read under both names. Delete the `x-void-page-data` readers and
   `X-VoidPages-Prerender`.
8. Credential renames, one per secret, sent and accepted under both names, with docs.
9. Burn the baseline, per package.

Removing legacy names belongs to 2.0 and isn't part of this record.

## Not doing

- Renaming the Pages headers to `X-Void-Pages-*`, or `x-isr-cache` to `X-Void-Cache`. Neither
  changes a trust level. Together they would carry the plan's largest skew cost: new `Vary` names,
  a browser cache miss on every URL, a legacy reload reply, a `MIN_PLATFORM_VERSION` bump, and JSON
  answers cached under the HTML key behind an older dispatch.
- A new `__VOID_HEADER_BOUNDARY` binding. A new value of `__VOID_ACCESS_IDENTITY` says the same
  thing without a binding to remove later.
- An explicit allowlist of the headers dispatch forwards. It would break app headers. Void only
  owns its reserved prefixes.
- Signing asserted headers with an HMAC from dispatch. The binding plus the prefix strip already
  prove the hop. Signing would add a secret to every project Worker for no new guarantee.
- Rejecting reserved prefixes in user `headerRules`. A `Void-*` rule is stripped anyway, and an
  `X-Void-*` rule affects only the app's own responses.
- Renaming `x-revalidate` or the webhook headers. Both are documented contracts with third-party
  readers.

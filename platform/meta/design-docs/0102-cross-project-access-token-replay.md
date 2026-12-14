---
title: Cross-project Access token replay
status: accepted
created: 2026-12-12
---

# Cross-project Access token replay

Background: [project Zero Trust](./0083-project-zero-trust.md). This record compares fixes and
chooses (b), dispatch keeping the token from the tenant Worker. (a) stays a later installation
option. Code: `platform/packages/dispatch/src/access.ts` (`forwardProjectAccess`),
`packages/edge/src/access.ts` (header names), `packages/void/src/runtime/auth/access-identity.ts` (`getAccessIdentity`), `packages/void/src/runtime/auth/cloudflare-access-identity.ts`.

## Problem

Every protected project's `<slug>.<project domain>` and workers.dev origin sit in one wildcard
Access application, so every Access application token issued for them carries the same `aud`.
Dispatch checks the token and then passes it, unchanged, to the tenant Worker. One project owner
can therefore record visitors' tokens in their own Worker and present them to another protected
project, which then sees the visitor's identity.

Access policies are installation-wide, so the visitor is usually allowed into the other project
anyway. The harm is impersonation: the other project acts on the visitor's `email`/`sub`, for
example showing that visitor's data or performing writes in their name.

## What reaches the tenant Worker today

Code path, `platform/packages/dispatch/src/index.ts`:

1. Cloudflare Access sits in front of the dispatch route and adds `Cf-Access-Jwt-Assertion`
   (the application token). Browser requests also carry the `CF_Authorization` cookie, which holds
   the same kind of token.
2. Dispatch resolves the route. If `routing.zeroTrust` is set, `projectAccessVerifier.verify`
   (`access.ts`) checks the assertion: RS256, `iss` = team domain, `aud` = the audience picked by
   `resolveAccessAudience` (exact custom-domain application first, then the wildcard), `exp`,
   `iat`, `type === 'app'`. Nothing ties the token to the project or hostname.
3. The only header dispatch removes on the way in is a client-sent `X-Void-Original-URL`
   (`rebuildRequest`). `worker.fetch(workerRequest)` then forwards every other request header.
   That includes `Cf-Access-Jwt-Assertion`, the complete `Cookie` header with `CF_Authorization`,
   any client-sent `cf-access-token`, and whatever identity headers Access adds.

`routingProtection` (`api/src/zero-trust/routing.ts`) lists every wildcard destination with the
single wildcard audience in each protected project's route. So a token issued on project A's slug
host passes dispatch on project B's slug host. Projects with custom domains have their own
application for those domains, but their slug and workers.dev hosts still accept the wildcard
audience.

Note: `api/src/project-access.ts` (project roles) and `api/src/operator/access-service.ts`
(platform signup allowlist) are unrelated to this. Provisioning lives in `api/src/zero-trust/`.
`cloudflare.ts` `applicationBody` sets no cookie attributes, so Void's applications use
Cloudflare's defaults.

### Token claims (public Cloudflare docs only)

From [application token](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/):
header `alg`, `kid`, `typ`; payload `aud`, `email`, `exp`, `iat`, `nbf`, `iss`, `type`,
`identity_nonce`, `sub`, `country`, optional `custom`. Service-token logins carry `common_name`
and an empty `sub`.

No claim names the hostname. `iss` is the team domain, and `aud` is the opaque tag of the Access
_application_. The docs' validation guidance
([validate JWTs](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/))
checks only `iss`, `aud`, `exp`, `nbf` and the signature. So the application is the smallest unit
a token can be bound to. A token can only be pinned to one project if that project has its own
application, or if the token never leaves the platform.

Related facts from the [authorization cookie](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/)
page:

- The application cookie is set per hostname. Within a multi-domain application, Access issues it
  on each domain without asking the user to log in again.
- `HttpOnly` on the application cookie is "turned off by default for new applications". Void does
  not set it, so a project's client-side JavaScript can read `CF_Authorization` too.
- An optional binding cookie (`CF_Binding`) "is stripped at Cloudflare's network and never
  forwarded to the origin". Access rejects a `CF_Authorization` cookie that arrives without it.
- Access also accepts a token in the `cf-access-token` request header. This is how
  `cloudflared access token` and
  [Linked App Tokens](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/linked-app-token/)
  work, and Linked App Tokens are scoped by issuing application.

Not verified, because it needs a test account (nothing in this record touched a real account):
whether the Access edge accepts host A's cookie on host B of the same application. The docs
suggest it does, since the cookie is per application and has no host claim. Even if it does not,
the `cf-access-token` path and dispatch's own check do not depend on cookie scope.

## Options

Footprint counts Void-managed Access applications against Cloudflare's default limit of 500
applications per account. Today: 1 wildcard + public projects + protected projects with custom
domains.

### (a) One Access application, and one audience, per protected project

Every protected project gets an exact application covering its slug host, its workers.dev origin,
any other hostname it serves (preview hosts), and its custom domains. This generalizes today's
custom-domain application. The wildcard stays as the fail-closed catch-all for unknown and new
hosts. Access matches the most specific application, as the public-project bypasses already rely
on. `routingProtection` stops listing the wildcard audience for a protected project's own
hostnames.

- **Security:** structural. A token from A carries `aud_A`, so B's Access application rejects it
  at the edge, and dispatch rejects it too. The raw token can keep reaching the tenant Worker
  because it is only valid for that project. This also blocks a sibling project from planting its
  own `CF_Authorization` cookie on the shared parent domain, because the audience would not match.
- **Footprint:** 1 + every project (each one has a bypass or an application). An installation
  hits the default limit at about 499 projects, and needs the limit raised beyond that. A project
  cannot be protected if creating its application fails, so new projects might have to be created
  public or fail.
- **Migration:** a new `configure` phase, under the existing lease, 100-project batch and
  fail-closed ordering. For each protected project: create the application, then publish routes
  that accept `aud_project` together with the wildcard audience, then drop the wildcard audience.
  Once the exact application exists, visitors' wildcard cookies stop working on that host, and
  they get a new token through a silent team-domain redirect. Rollback is the reverse. The
  status check and reconcile also cover the new applications.
- **Apps that verify the token themselves (Test App G):** keep working if they check `iss`, `aud` and
  `exp`. They must pin their own project's audience rather than the shared one. Void would expose
  it, for example as a binding refreshed on deploy and on reconcile. The audience changes only
  when Void recreates the application, which then needs a refresh.
- **UX:** one extra silent redirect per project per 12-hour session.
- **Size:** large. It touches Access provisioning, state, operations, routing, status, uninstall
  checks, limit handling and tests. It is similar in scope to the original custom-domain work.

### (b) Dispatch stops forwarding Access credentials and sets its own identity headers

On a protected route, after verification, dispatch:

- replaces `Cf-Access-Jwt-Assertion` with the placeholder `void-stripped`, and removes
  `Cf-Access-Token` and the `CF_Authorization` cookie (dropping `Cookie` if nothing is left);
- sets `Void-Access-Email` and `Void-Access-Sub` from the verified token, when they are
  printable ASCII, `Void-Access-Name` (percent-encoded) when the token carries a name, and
  `Void-Access-Project` with the project ID it verified the token for, and
  `Void-Access-Audience` with the AUD it verified.

On every route it deletes client-sent `Void-Access-*` headers, so a public project never sees a
forged identity. `Cf-Access-Authenticated-User-Email` passes through: it is not a credential, and
apps already treat it as unsigned.

The `void` SDK adds `getAccessIdentity(request)` (`void/auth/access-identity`), which reads those headers and returns
`null` unless `Void-Access-Project` matches the Worker's `__PROJECT_ID`. `cloudflareAccess()`
signs visitors in from them, but only on requests that carry `Void-Access-Project`, and only
when the verified AUD is in its `audience` list. Dispatch sets that header on every request to a
host whose Access it manages and on no other, so a project whose owner runs their own Access
application on a custom domain keeps the plugin's own token check there. On the dev server, `VOID_DEV_ACCESS_EMAIL` supplies
the identity; the dev routing module sets it, so production builds never contain it. Void's managed Access applications also set
`http_only_cookie_attribute: true`. Without that, a project's client-side JavaScript could still
read the cookie.

The headers need no signature. Workers for Platforms Workers cannot be reached except through
dispatch, and dispatch already owns `X-Void-Original-URL` the same way: it deletes the client's
copy and sets its own. A signed token only matters when an app forwards the identity to its own
services. If that need comes up, dispatch can add a short-lived signed header later
(`{ aud: "project:<projectId>", host, sub, email, exp }`), at the cost of a signing key in the
platform keyring, its rotation, and published verification keys.

The SDK trusts the headers only on a Worker that has the `__VOID_ACCESS_IDENTITY` binding. An
older dispatch passes client headers through, so a Worker built with the new SDK but deployed to an
older platform would otherwise accept a forged identity. The API deploys the binding with every
project Worker, and the installer switches the platform Workers as one set, so a Worker with the
binding runs behind a dispatch that owns the headers. Downgrading the platform breaks that: redeploy
protected projects after a downgrade.

- **Security:** closes the leak at the only place a tenant can observe it. A project only ever
  sees identity headers, which are worthless to send anywhere else because dispatch overwrites
  them. Remaining risks: (1) dispatch still accepts any wildcard-audience token for any protected
  project, so a token that leaks another way (support paste, browser extension) still replays;
  (2) a token issued before `HttpOnly` is set can be read in the browser until it expires (at most
  12 hours); (3) the fix depends on dispatch being the only path to tenant Workers, which holds for
  Workers for Platforms; (4) a sibling project can still plant its own cookie on the parent domain.
- **Footprint:** unchanged.
- **Migration:** no Access migration. Cloudflare's API turns `HttpOnly` on by default and Void
  never set it, so existing applications already have it unless someone turned it off. Void now
  sets it explicitly and reports an explicit `false` as drift, which
  `void platform zero-trust reconcile` repairs. An upgrade does not reconcile on its own. The tenant runtime treats the presence of `Cf-Access-Jwt-Assertion` as a
  credential: `@void/isr` `shouldBypassIsr` and the Better Auth `credentialed` check. Workers built
  with an older SDK lose that cache bypass if the header disappears. Dispatch must therefore keep a
  non-secret placeholder (`Cf-Access-Jwt-Assertion: void-stripped`) until those Workers are
  redeployed, and the new SDK adds the `Void-Access-*` headers to both checks. Dispatch's shared
  ISR bypass already decides on the original request.
- **Apps that verify the token themselves (Test App G):** break, and fail closed, because they no
  longer receive an Access token. They switch to `getAccessIdentity`. Exempting a project would
  put the risk back on that project's visitors, so the only exemption should be an installation
  administrator setting, not a project one.
- **Size:** medium. It needs the dispatch strip and headers, the SDK helper with cache bypass
  updates, the application attribute and its drift check, docs, and tests through a generated
  Worker.

### (c) Other approaches

- **Binding cookie on the shared application** (`CF_Binding`). Access strips it before the origin,
  so a recorded `CF_Authorization` cookie is rejected at the edge. It costs one attribute (small).
  But it is unverified whether Access enforces binding for tokens sent in `cf-access-token`.
  Dispatch cannot check binding itself, and non-browser clients (`cloudflared access` with curl)
  break. It works as an extra layer on (b), not as a fix on its own.
- **Hybrid:** (b) for everyone, plus (a) as an installation option where the application budget
  allows. This gives the strongest result but keeps both code paths.
- **Bind tokens to hostnames in dispatch:** not possible. Access issues the token and it has no
  host claim. A dispatch-side map of identities to projects would not help either: under
  installation-wide policies, the replayed visitor really is allowed into the other project.

## Decision

**(b), with `HttpOnly` on Void's applications and plain `Void-Access-*` headers set by
dispatch.** It closes the practical leak for every installation without spending the Access
application budget, migrating Access applications, or adding a signing key. A signed header can be
added later if an app needs to forward the identity.

(a) is the stronger fix, because a token stops working outside its own project even if it leaks
another way. It costs one Access application per project against the 500-application default
limit and needs a large migration, so it stays a later installation option for when the residual
risks of (b) matter, or once Cloudflare raises the limit by default.

## `__VOID_PROXY_TOKEN` as `plain_text`

What it authorizes:

- the tenant Worker's calls to the platform proxy as that project: AI (metered against the
  project), KV, D1 and R2 through the proxy, email send, flags, and ISR revalidation;
- dispatch, cron and queue relays into the Worker's internal `/__void/*` handlers (queue,
  scheduled, migrations, remote bindings). Dispatch blocks `/__void/*` from the internet, so only
  the platform can reach these.

So knowing a project's token lets someone act as that project at the proxy. It does not grant
anything across projects.

Who can read it: `plain_text` values are returned by the script settings and bindings API, and
the dashboard shows them, to anyone with Workers read access to the platform account. They are
never shown to other tenants or the public. The project's own code has it by design. The same
token is also stored in ROUTING KV queue entries (`QueueRoutingEntry.proxyToken`), which anyone
with KV read can see. Anyone with Workers edit can deploy code that reads a `secret_text` binding
anyway. The extra exposure is therefore limited to read-only account members.

The platform reads the binding back on purpose. Rollback and queue backfill
(`getDispatchWorkerProxyToken`, `cloudflare-api.ts`), cutover (`publish-worker.ts`) and token
rotation need the exact token a Worker was deployed with, because `JWT_SECRET` may have rotated
since. Switching to `secret_text` alone would break those paths, and the KV copy would still
expose the token.

Assessment: low severity. It is worth doing only as part of a change that stores each
deployment's token encrypted in PostgreSQL (platform credential keyring) for read-back, removes
the token from KV queue entries, and then switches the binding to `secret_text` (medium size).
Until then, document that Workers read access on the platform account amounts to acting as any
project at the proxy.

## Details

- Rollout is two releases. The first adds the identity headers, the binding, the SDK helper and
  the dev identity, and keeps forwarding the token and cookie, so apps can move to
  `getAccessIdentity` while their token checks still work. The second strips the token, cookie
  and `Cf-Access-Token`, adds the placeholder and sets `HttpOnly`. The replay stays open until
  the second release.
- Apps that verify the raw Access token themselves (Test App G) move to `getAccessIdentity`.
  There is no per-project exemption, because it would put the risk back on that project's
  visitors.
- The placeholder can go once no live deployment of a protected project was built with an SDK
  older than the release that added `hasAccessIdentityHeaders` to `shouldBypassIsr`.
  `shouldBypassIsr` keeps checking `Cf-Access-Jwt-Assertion` for native deploys behind Access.
- The binding cookie is not used. It breaks `cloudflared` clients, and it is unverified for tokens
  sent in `cf-access-token`.
- Moving per-deployment `__VOID_PROXY_TOKEN` values into PostgreSQL and switching to
  `secret_text` is separate work.

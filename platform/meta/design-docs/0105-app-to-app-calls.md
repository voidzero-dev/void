---
title: App-to-app calls with identity
status: accepted
created: 2026-12-15
---

# App-to-app calls with identity

Background: [project Zero Trust](./0083-project-zero-trust.md),
[cross-project Access token replay](./0102-cross-project-access-token-replay.md),
[private checkpoint previews](./0092-private-checkpoint-previews.md),
[app test harness](./0100-app-test-harness.md). No code has changed. Code is cited at
`4f6107957`. `api/src/` means `platform/packages/api/src/`, and `dispatch/src/` means
`platform/packages/dispatch/src/`.

Placeholders: a **dashboard app** (the caller) and an **inbox app** (the callee), two projects
on one installation with the same owner.

## Problem

Two apps on one installation want to work together. The dashboard wants to show a person's inbox
notifications, mark one read, and show their presence. The inbox wants to tell the dashboard when
a person's notifications change.

Today there is no way to do this server to server:

- A project Worker that fetches another project's hostname goes out through Cloudflare's front
  door like any internet client. On a protected project, Access sends it to sign-in, and dispatch
  rejects it (`dispatch/src/index.ts:917-928`).
- Void rejects Bypass and Service Auth policies, and rules that allow any service token
  (`docs/guide/platform/administration/zero-trust.md:22`). The guide's only advice for machine
  callers is to make the project public or split those endpoints into a public project
  (`zero-trust.md:144-151`).
- A platform deploy refuses `cloudflare.services`, so the two Workers can't be bound to each other
  (`packages/void/src/cli/managed-cloudflare-support.ts:301`).

The first request was browser-to-browser: per-route trusted origins, CORS preflights let through
Access, and service tokens. That approach is rejected (see
[Ideas we're not building](#ideas-were-not-building)). The direction is that the backends talk to
each other, and the call carries identity that Void vouches for.

If Void only told the callee which project is calling, the callee would have to take the caller's
word for which person the call is about. Any bug or compromise in the dashboard could then read
any person's inbox. This record closes that gap: the person on a call comes from Void, not from
the caller.

## What exists

- **Project identity in binding props.** Every project Worker already gets platform-injected
  service bindings to proxy entrypoints with `props: { projectId }` (`api/src/provisioning/provision.ts:221-260`).
  The proxy reads `ctx.props.projectId` (`platform/packages/proxy/src/images.ts:175`). The project
  code can call the binding but can't change its props. This is how the proxy knows which project
  is calling without trusting anything the project sends.
- **A dispatch entrypoint.** `PreviewDispatcher` (`dispatch/src/index.ts:2436`) is a named
  `WorkerEntrypoint` on dispatch that only the API binds. The internet can't reach it. It runs the
  same `dispatcher.fetch` as public traffic, with `privatePreview` set.
- **Calling a project's current deployment.** `getWorker` (`dispatch/src/index.ts:2609`) calls
  `env.DISPATCH.get(workerName, {}, { limits })` from a routing entry. `ROUTING.get(slug)` gives
  `workerName`, `projectId`, `zeroTrust`, `limits` and `suspended` (`api/src/routing-records.ts:22-55`).
  Preview routes use the same lookup under `preview:<slug>` (`dispatch/src/index.ts:852-862`).
- **The request checks dispatch runs.** In order: maintenance and platform-disabled
  (`index.ts:813-819`), the `/__void/*` block (`:828-844`), Access (`:917-928`), the
  `routing.suspended` 429 (`:956-964`), then metering of the response (`meter`, `:991`). Owner
  suspension is a separate ROUTING key, `project-suspended:<projectId>` (`index.ts:89-91`).
- **The person, verified by dispatch.** On a protected route dispatch verifies the Access token,
  keeps it from the Worker, and sets `Void-Access-Email`, `-Sub`, `-Name`, `-Project` and
  `-Audience` (`dispatch/src/access.ts:95-135`). `getAccessIdentity()` trusts them only on a Worker
  with `__VOID_ACCESS_IDENTITY` and a matching `__PROJECT_ID`
  (`packages/void/src/runtime/auth/dispatch-access.ts:66-101`). `cloudflareAccess()` takes that
  verdict through `resolveIdentitySource`
  (`packages/void/src/runtime/auth/cloudflare-access-identity.ts:235-257`).
- **What dispatch strips today.** Only client-sent `Void-Access-*` (`access.ts:95-108`) and
  `X-Void-Original-URL`, and only in the rebuild at `index.ts:966-980`. Every other header reaches
  the project Worker unchanged. The proposed headers record
  ([#1292](https://github.com/voidzero-dev/void/pull/1292)) would strip all `Void-*` and
  `X-Void-Auth-*` headers. This design does not depend on it landing (see
  [Headers dispatch owns](#headers-dispatch-owns)).
- **Users per project, keyed by email.** `cloudflareAccess()` finds or creates the Better Auth user
  by lowercased Access email (`packages/void/src/runtime/auth/cloudflare-access.ts:124-143`).
  WebSocket upgrades get an unsaved session for the connection, with no cookie (`:150-161`). Each
  app's users live in its own database, so the email is the key two apps share. Access policies
  are installation-wide (`api/src/zero-trust/project.ts:399`), so a person allowed into one
  protected project is allowed into every one.
- **Route exports the build already reads.** Route files export `GET`, `POST` and so on, and the
  build compiles them into the router (`packages/void/src/router/compile.ts`).
- **A purpose-scoped key dispatch can use.** Dispatch has no `JWT_SECRET`. The API derives a
  usage signing key from it and stores only the derivative in ROUTING, so dispatch can sign
  without the root secret (`api/src/usage-auth.ts:52-74`). Tenant Workers have no ROUTING access.
- **Not usable here.** The optional outbound Worker on the tail Worker gets no parameters, so it
  can't tell which project is calling. It also blocks `connect()` and skips Durable Object fetches
  (`packages/platform/src/worker-config.ts:113-140`, 0101 item 7).

## Proposal

A caller declares the apps it calls and calls them with `callApp()`. A callee names the projects
it accepts in `callers`, and each route file opts in with `allowApps`. The caller's Worker calls
through a platform-injected service binding to a new dispatch entrypoint. Dispatch knows the
calling project from the binding's props. When the caller's current request has a person Void
verified, dispatch knows that person from a short-lived grant it issued on that request. It runs
the same request checks as public traffic, then calls the callee's current deployment directly,
never through the public hostname.

Forwarding an identity and creating an account are separate things:

- **Forwarding is automatic.** A call made while the caller's request has a person Void verified
  carries that person, and the callee reads them with `getAccessIdentity()`. Forwarding never
  creates, changes or signs in a local account.
- **Local accounts are the callee's choice.** `getUser()` returns the callee's own matching user
  only when one exists and the callee allows app calls to use it. Creating an account from an app
  call is a separate, explicit opt-in.

The callee has three calls:

- `getCaller()` identifies the calling app: `{ app: 'dashboard' }`, or `null` on a browser request.
- `getAccessIdentity()` identifies the person, as Void verified them on the caller's request:
  `{ email, name, sub }`, or `null` on a call with no person.
- `getUser()` returns the callee's local user for that person, when one exists and the callee
  allows it. Otherwise `null`.

There are two kinds of call, and the callee tells them apart with `getAccessIdentity()`:

- A **call for a person** carries the person as Void verified them on the caller's own request.
- A **call as the app alone** carries no person: crons, queues, feeds, change signals.
  `getAccessIdentity()` and `getUser()` return `null`, and the route handles it like a
  signed-out visitor.

### What an app author writes

This API is a starting point, not a final design. It is clearer than earlier drafts but not
perfect, and it is open to refinement, including during implementation. The identity, transport
and checks underneath don't depend on its exact shape.

The inbox (callee):

```ts
// inbox/void.config.ts: the one place to grant or revoke a project
import { defineConfig } from 'void/config';

export default defineConfig({
  callers: { dashboard: 'dashboard-prod', feeds: 'feed-importer' },
});
```

Each key in `callers` is the name the inbox's routes use. Each value is the platform project
allowed to call. Neither is a hostname.

The inbox keys notifications by its own user ID, so it lets app calls use existing local users.
It doesn't opt in to creating accounts:

```ts
// inbox/auth.ts
import { defineAuth } from 'void/auth';
import { cloudflareAccess } from 'void/auth/cloudflare-access';

export default defineAuth(({ defaults }) => ({
  ...defaults,
  plugins: [
    cloudflareAccess({
      teamDomain: 'https://your-team.cloudflareaccess.com',
      audience: 'your-application-aud-tag',
      appCallUsers: 'existing', // or 'create'; omit it and getUser() is null on app calls
    }),
  ],
}));
```

```ts
// inbox/routes/api/notifications.ts
import { defineHandler, getAccessIdentity, getUser } from 'void';
import { listNotifications } from '../../src/notifications';

export const allowApps = ['dashboard']; // names from `callers`

export const GET = defineHandler(async (c) => {
  const person = getAccessIdentity(c.req.raw); // forwarded and verified, never an account
  const user = getUser(); // the inbox's own user for that person, if one exists
  if (!person) {
    return c.json({ error: 'sign in' }, 401); // a call with no person, like a cron
  }
  if (!user) {
    return c.json({ notifications: [] }); // they haven't used the inbox yet
  }
  return c.json(await listNotifications(user.id));
});
```

The dashboard (caller):

```ts
// dashboard/void.config.ts
import { defineConfig } from 'void/config';

export default defineConfig({
  apps: { inbox: { project: 'inbox-prod' } },
});
```

The key, `inbox`, is the name the dashboard's code passes to `callApp()`. `project` is the platform
project it calls. Neither is a hostname.

```ts
// dashboard/routes/api/inbox.ts
import { defineHandler } from 'void';
import { callApp } from 'void/apps';

// The person who opened the dashboard goes with the call.
export const GET = defineHandler(async (c) => {
  const res = await callApp('inbox', '/api/notifications');
  return c.json(await res.json());
});

export const POST = defineHandler(async (c) => {
  const { id } = await c.req.json<{ id: string }>();
  await callApp('inbox', `/api/notifications/${id}/read`, { method: 'POST' });
  return c.body(null, 204);
});
```

```ts
// dashboard/routes/api/badge.ts: a short signal keeps a slow inbox off the critical path
import { defineHandler } from 'void';
import { callApp } from 'void/apps';

export const GET = defineHandler(async (c) => {
  const res = await callApp('inbox', '/api/notifications/count', {
    signal: AbortSignal.timeout(1000),
  });
  return c.json(await res.json<{ unread: number }>());
});
```

The types:

```ts
// void/apps
/** `AppName` is generated from the caller's `apps` keys: here, 'inbox'. */
export function callApp(
  name: AppName,
  input: string | Request,
  init?: RequestInit, // Without a `signal`, the call aborts after 5 seconds.
): Promise<Response>;
export class AppCallError extends Error {
  readonly code: 'not_configured' | 'refused' | 'unavailable' | 'timeout';
}

// void
/** Null on a browser request. */
export function getCaller(): { app: CallerName } | null;
/** `CallerName` is generated from the callee's `callers` keys: here, 'dashboard' | 'feeds'. */
export type AllowApps = readonly CallerName[];
```

- **`allowApps`** is a route-file export, next to `GET` and `POST`. A route file without it takes no
  app calls. It covers every method the file exports. The build collects it from route files, the
  way it already reads route exports, into the manifest, and the API writes it into the callee's
  routing entry as `appCallers`. Void's generated route types give it the type `AllowApps`, so a
  name that isn't in `callers` fails type checking. The build ignores and warns about such a name
  rather than failing. That way, removing a project from `callers` revokes it everywhere in one
  edit, and type checking points at the route files left to tidy.
- **`getAccessIdentity()`** returns the forwarded person on a call for a person, with the same
  verified identity it would return for that person's browser request, and `null` on a call as
  the app alone. The trade-off: listing an app in `allowApps` trusts it to act for the people
  using it, on that route.
- **`getUser()`** returns the callee's local user for the forwarded person only when the callee
  allows it, with `cloudflareAccess({ appCallUsers })`:
  - omitted (the default): `null` on every app call;
  - `'existing'`: the user whose verified email matches, or `null` if there is none;
  - `'create'`: the same, and creates the account when no user has that email.

  An app call never signs the person in to a saved session, never sets a cookie, and never changes
  an existing account. See [local accounts](#local-accounts).

- **`getCaller()`** returns `{ app: 'dashboard' }` on an app call and `null` on a browser request.
  It is for routes that need to know which app called, for audit and rate limits.
- **`callApp(name, input, init?)`** returns a plain `Response`. There is no person flag. The call
  carries the person automatically when the current request has a verified person, and otherwise
  goes as the app alone. Calls from crons or queues, and calls made 60 seconds or more after the
  request began, as from late `waitUntil()` work, carry no person. That holds on every target.

The callee stays an ordinary route. The call is a plain `Request` and `Response`: JSON,
multipart with files, binary and streamed bodies all pass through unchanged. Dispatch passes
`request.body` and the response body as streams, so files up to 25 MB, including images, work
like any other body. Whether a service binding into dispatch and then into a dispatch-namespace
Worker streams without buffering is [open](#open-questions).

### How a call travels

1. **The person's request reaches the dashboard.** Dispatch runs its usual checks and verifies
   Access. Because the dashboard's production routing entry declares `apps`, dispatch also adds a
   person grant (see below) as `X-Void-Auth-Person`. The runtime takes it out of the request
   before app code runs and keeps it request-local.
2. **The dashboard calls `callApp('inbox', ...)`.** The SDK sends the request to the
   `__VOID_APP_INBOX` binding. If the current request has a grant that hasn't expired, the SDK
   attaches it. Otherwise the call goes as the app alone. It also attaches the current call depth
   (see [loops](#limits-and-loops)).
3. **The binding is a service binding to a new dispatch entrypoint, `AppCallDispatcher`.** The API
   injects one per declared app when it deploys the dashboard's production deployment, like the
   proxy bindings:
   `{ type: 'service', name: '__VOID_APP_INBOX', service: dispatch, entrypoint: 'AppCallDispatcher', props: { caller: dashboardId, target: { projectId: inboxId, slug: 'inbox-prod' } } }`.
   The deploy resolves `project: 'inbox-prod'` to the project's ID, so a slug that is later deleted
   and taken by another project fails closed instead of reaching the new owner
   ([Reused project names](#reused-project-names)).
4. **Dispatch checks the call** in the same order as public traffic, and answers any failure
   itself, so the inbox Worker never runs:
   - maintenance or platform disabled: `unavailable`;
   - the caller's owner suspended (`project-suspended:<caller>`): `refused`;
   - `ROUTING.get(target.slug)` missing, or its `projectId` not `target.projectId`: `unavailable`;
   - the inbox's `routing.suspended`: `unavailable`;
   - the caller not in the inbox's `appCallers`, a path under `/__void/` (or the legacy
     `/__scheduled` and `/__queue`), or a path not in a route file whose `allowApps` names it:
     `refused`;
   - a grant that fails its MAC, has expired, or names another project: `refused`;
   - depth past the limit: `refused`.
5. **Dispatch calls the inbox.** It applies the [header rule](#headers-dispatch-owns) to the
   caller's request, and also drops `Cookie`, `Cf-Access-*` and the client address headers
   (`stripAppCallRequestHeaders`, which the native entrypoint and the dev server use too), so
   nothing the dashboard sends can look like a browser session, an Access login or its client. It
   sets `Void-Caller-Target` (the inbox's project ID), `Void-Caller-App` (the key from `callers`),
   `Void-Caller-Depth` and, for a call for a person, `Void-Caller-Email`, `-Sub` and `-Name`. It
   changes only the URL's origin to the inbox's own host, keeping the path the router will read,
   and checks the route on that delivered request, then calls `getWorker` with the inbox's routing
   entry, so the call gets the inbox's current deployment and plan limits.
6. **The inbox's runtime** trusts `Void-Caller-*` only on a Worker with the platform binding that
   says dispatch sets them, and only when `Void-Caller-Target` matches `__PROJECT_ID`, as
   `getAccessIdentity()` does for `Void-Access-*`. For a call for a person, `getAccessIdentity()`
   returns the forwarded person. If the app's `cloudflareAccess()` sets `appCallUsers`, the auth
   layer then looks up the local user as [local accounts](#local-accounts) describes, and
   `getUser()` returns it with an unsaved session for this request and no cookie, as
   `cloudflareAccess()` already does for WebSocket upgrades. `getCaller()` returns the app.
7. **The response goes back** through dispatch. Dispatch deletes any `Void-*` header the inbox set,
   including `Void-App-Error`, and any `Set-Cookie`, so the caller can never receive an inbox
   session. It meters the call. It sets `Void-App-Error` on answers it produced itself in step 4,
   when the inbox Worker threw or exceeded its limits (`unavailable`), and when the inbox's route
   gate refused a call step 4 let through (`refused`, logged as `callee_route`). The SDK turns a
   response with `Void-App-Error` into an `AppCallError`, and returns every other response,
   whatever its status, as the inbox's own.

Production only: the API injects no `__VOID_APP_*` bindings into preview deployments, dispatch
issues no grants on preview routes (`previewRoute` at `index.ts:859`, and every
`PreviewDispatcher` request), and app calls always resolve the target's production routing key,
never `preview:<slug>`. Preview code runs as the same project, so anyone who could push a preview
could otherwise call production callees as that project, for anyone who opened the preview.

### Headers dispatch owns

This design owns its header rule rather than waiting for the headers record. A single strip at
the top of `dispatcher.fetch` runs on every request, before routing and before any branch. That
covers public traffic, `PreviewDispatcher`, and the API's preview serving, which goes through
`PreviewDispatcher`. It deletes every client-sent:

- `Void-Caller-*` and `Void-App-Error`;
- `X-Void-Auth-Person`, and every other `X-Void-Auth-*` header.

Today's strip runs only inside the conditional rebuild at `index.ts:966-980`. The new one is
unconditional. `AppCallDispatcher` applies the same strip to the caller's request before it sets
its own headers. It strips `Void-*` and `Set-Cookie` from the callee's response. Dispatch then adds
`X-Void-Auth-Person` only in step 1, and `Void-Caller-*` only in step 5. If the headers record
lands, its prefix rule replaces this list. Until then, this list is the rule.

### The person grant

The grant is how the caller proves "a person Void verified is making this request to me right
now", without a credential anyone else can use.

- **Issued by dispatch** on a production request it has verified with Access, only for projects
  whose routing entry declares `apps`. Payload: `{ v: 1, project: <caller project ID>, email, sub, name, iat, exp }`
  with `exp` 60 seconds after `iat`. That covers the request and the
  [`waitUntil()` work after it](https://developers.cloudflare.com/workers/runtime-apis/context/#waituntil),
  which Workers end about 30 seconds after the response. MAC: HMAC-SHA256.
- **Verified only by dispatch.** Since the same Worker issues and checks it, a symmetric key is
  enough, with no published verification keys. The key follows the usage signing key: the API
  derives it from `JWT_SECRET` with its own purpose label and stores only the derivative in
  ROUTING (`__void:person-grant-key:v1`), next to `__void:usage-signing-key:v1`.
- **Bound to the caller.** Dispatch accepts a grant only on a call whose binding props name the
  same project. The props come from the platform's binding, not from the request.
- **Long requests.** A call made more than 60 seconds into a request goes as the app alone: the
  SDK reads `exp` from the grant and leaves an expired grant off, and dispatch refuses one anyway.
  The callee then sees `getAccessIdentity()` and `getUser()` as `null`. An SSE stream or WebSocket
  that lives longer can't act for the person later. The pattern for live data: the callee sends a change signal (see
  [live updates](#live-updates)), the caller pushes it to the client, and the client refetches
  through a normal request, which carries a fresh grant.

Why it doesn't repeat 0102's replay problem. 0102's problem was an Access token that every
protected project accepted, reaching project code. Here:

- **Another project can't use a leaked grant.** Its calls carry its own project in the props, and
  the grant names the dashboard.
- **A browser can't use it.** A browser can't reach `AppCallDispatcher`: it is a named entrypoint
  with no route, like `PreviewDispatcher`. A grant sent to a public hostname is stripped.
- **The callee can't pass it on.** It receives plain headers, not the grant, and gets no grant of
  its own for an app call. Calls can't be chained: when the inbox calls a third app while handling
  a dashboard call, that call goes as the inbox alone. Calls for a person start only from a request
  the person made.
- **Lifetime.** The dashboard can't mint a grant for someone who isn't using it right now.
- **No session leaks back.** A local user on an app call gets an unsaved session and no cookie,
  and dispatch strips `Set-Cookie` from the response, so the caller never holds a callee session
  that would outlive the grant.

The remaining risk: for 60 seconds, the caller can act for that person at any callee that lists
it, on any route whose `allowApps` names it. That is the delegation each callee opted into.

Carrying the person automatically, rather than behind a flag, is the approved API. Every call from
a request a person made acts for that person, at a callee that listed the caller.

### Access

App calls never pass the public hostname, so they never meet Access. Access stays on every
protected hostname, unchanged, for browsers. There is no Bypass policy, no Service Auth policy, no
service token, and no CORS.

Going around Access is safe because the call still carries a verified identity, and the callee
chose to accept it:

- The project comes from binding props the platform sets at deploy.
- The person comes from a grant dispatch issued after it verified Access on the caller's request.
  Since Access policies are installation-wide, that person would pass Access on the callee too.
- Dispatch only delivers app calls to a callee whose current deployment lists the caller in
  `callers` and the route in `allowApps`. A Worker built before this feature, or one that doesn't
  declare `callers`, never receives a request that skipped Access.

### Who may call what

- **Default: none.** A project with no `callers`, or a route file with no `allowApps`, accepts no
  app calls.
- **Checked twice: early in dispatch, and for good in the callee.** Dispatch's check is a filter,
  so a refused call never runs the callee or counts as its request. The callee's own route gate is
  the authority, because only its router knows which handler runs. The first design checked in
  dispatch alone, against a model of the router, and three review rounds found the model drifting
  from Hono: a static route beside a granted dynamic one, then methods, Better Auth and routing
  rules, then `//host/path` URLs, a `/files/*` catch-all that Hono also runs for `/files`, and
  Void's own `/__void/*` endpoints. Each fix patched the model, and the next round found another
  gap. So the model now only filters, and the callee decides on Hono's actual match.
- **The callee's route gate** is the first middleware of an app with `callers`, before CSP,
  routing rules, Better Auth and app middleware. On a trusted app call it reads the handlers Hono
  matched for the request and finds the route handler that will answer. Unless that is a route
  file whose `allowApps` names the caller, it refuses the call before any handler or Better Auth
  endpoint runs. Better Auth, pages, `/__void/*`, and a request that only middleware or the
  not-found handler would answer are refused by default. The Worker entry hands an app call
  straight to the routed app, so Void's own endpoints, ISR and the HTTPS redirect can't answer it
  first. The gate covers every hop that delivers calls: dispatch, the native `VoidAppCall`
  entrypoint and the dev server.
- **After the gate admits a call**, it records that on the call's request scope, never in a
  header. A `c.rewrite()` in the admitted handler runs the gate again, which passes it: the
  destination is the callee's own choice. Routing rules (rewrites, redirects and fallbacks) skip
  the rest of the request, keyed on the request scope rather than the `Request`, so middleware
  that replaces `c.req.raw`, or a granted route that answers 404, can't hand the call to another
  route through a rule, as dispatch applies no rules to app calls either.
- **One refusal on every host.** The gate records its decision on the call's request scope, and
  the runtime's entry answers a refusal with `Void-App-Error: refused` after it strips the app's
  own `Void-*` response headers, so `callApp()` throws `AppCallError('refused')` on a native
  deploy, on `void dev` and in `createTestApp()` as it does on a platform. On a platform the
  entry strips nothing (dispatch does), so dispatch takes `refused` from a callee, answers the
  caller with its own `refused` and logs `callee_route`; the call stays metered, since the callee
  ran. A callee could set that header itself, which only refuses its own caller, so dispatch takes
  no other code from a callee.
- **Dispatch's early filter.** The callee's deploy resolves each `callers`
  value to a project ID. At cutover the API writes the result into the callee's routing entry as a
  new field, `appCallers: { [projectId]: app }`, beside `appCallRoutes: Array<{ pattern,
  methods?, apps }>`: the deployment's routes in the order its router tries them (Better Auth's
  first, then route files by specificity), each with the `callers` names its `allowApps` grants.
  Dispatch finds the first route that answers the method and path, which is the route that would
  run, and refuses an unlisted project or a call that route doesn't grant. Checking only the
  routes that grant a name would let `allowApps` on `[id].ts` open the static `secret.ts` beside
  it. Pages are registered after every route file and take no calls, so they aren't listed.
  Dispatch matches the path of the request it delivers, so the two checks read the same path.
  Where the model and the router still differ, the callee's gate refuses.
- **Patterns** come from the route files' paths, in Void's route syntax (`:param`, a catch-all),
  matched on the decoded path as dispatch decodes `/__void/` (`dispatch/src/index.ts:828-844`).
  A trailing `/*` (`files/[...].ts`) also matches the path without it (`/files`), as Hono runs
  it there. Only the app-call matcher reads it that way: `routing.revalidate` keys and ISR page
  patterns share `matchSegmentPattern` and keep its stricter meaning.
- **A deploy whose `callers` names an unknown project fails** and says which project to deploy
  first. Two apps that call each other need one extra deploy of the first.

**Guidance for routes that take calls with no person:** never key on a person the caller supplies.
A route that answers an app's call without a person, but takes an email from the request, trusts
that app with every person, which is the gap this record closes. With no person, keep to signals
and counts that aren't per person (a feed import, a total across all users), never content and
never a write on someone's behalf. Treat `getAccessIdentity()` returning `null` as a signed-out
visitor.

One accepted trade-off: a change signal may name a person, such as "person X's notifications
changed" or "person X's presence changed". It carries no content and only prompts the receiver to
refetch with a fresh grant. The guide states the rule and this exception.

### After the person's session ends

Decision: **a call for a person needs a live person at the caller, not a live session at the
callee.**

- The grant exists only while the person is using the dashboard: dispatch issues it on a request
  whose Access token it just verified, and it lasts 60 seconds. When the person opens the
  dashboard, it can read their inbox notifications even if their inbox session expired long ago.
- Requiring a live inbox session would add nothing. Access policies are installation-wide, so the
  inbox's Access would let this person straight back in. It would also mean a sign-in or a
  periodic reconnect, which requirement 10 rules out.
- **No standing delegation.** There is no refresh token and no offline grant. A cron or queue
  handler has no person, so its calls go as the app alone.

### Local accounts

Forwarding the person and giving them a local account are separate ([decision 3](#decisions)).
Forwarding always happens. What the callee does with its own accounts is up to the callee, and
is off unless it opts in.

- **No opt-in (the default).** `getUser()` is `null` on every app call. The route works from
  `getAccessIdentity()`, which is enough for anything keyed by email, such as a feedback app that
  takes reports from another app's users.
- **`appCallUsers: 'existing'`.** `getUser()` returns the local user whose email matches the
  forwarded person and is verified. Nothing is created or changed.
- **`appCallUsers: 'create'`.** As `'existing'`, and when no user has that email, the call creates
  one, as that person's first browser visit with `cloudflareAccess()` would. The privacy cost: the
  callee gets an account and the verified identity of someone who never opened it. That is why it
  takes an explicit opt-in, and any value but these two is an error.
- **An existing account with an unverified email** (for example, one created with an email and
  password that was never confirmed) is never matched by an app call: `getUser()` is `null`, and
  `'create'` doesn't make a second account for that email. It moves to Access authentication only
  when the person visits the callee directly. On that visit `cloudflareAccess()` signs them in to
  the account and marks the email verified, because Access has verified it. After that, app calls
  match it too. Today's `upsertUser`
  (`packages/void/src/runtime/auth/cloudflare-access.ts:124-143`) signs in to an existing account
  without marking it verified, so this is a small change there.
- **Apps that don't use `cloudflareAccess()`** have no `appCallUsers`, so `getUser()` is `null` on
  app calls. `getAccessIdentity()` still returns the verified person.

### Live updates

Live updates are change signals, sent as calls by the app alone. The inbox declares the dashboard
in `apps`, and the dashboard lists the inbox in `callers`:

```ts
// inbox/void.config.ts, alongside `callers`
apps: { dashboard: { project: 'dashboard-prod' } },

// dashboard/void.config.ts, alongside `apps`
callers: { inbox: 'inbox-prod' },
```

```ts
// inbox/src/notify.ts: called from a queue consumer, so no person goes with it
import { callApp } from 'void/apps';

export async function notificationsChanged(email: string) {
  await callApp('dashboard', '/api/hooks/inbox', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email }),
  });
}
```

```ts
// dashboard/routes/api/hooks/inbox.ts
import { defineHandler } from 'void';
import { live } from '../../../src/live';

export const allowApps = ['inbox'];

export const POST = defineHandler(async (c) => {
  const { email } = await c.req.json<{ email: string }>();
  await live.publish(`inbox:${email}`, { changed: true });
  return c.body(null, 204);
});
```

The signal names a person and carries nothing else, which is the stated exception to the guidance
above. The dashboard pushes it over its own `void/live` stream. Its client then refetches
`/api/inbox`, a normal request that carries a fresh grant and calls the inbox for the content.

When one app is the source of truth for data another shows live, such as presence or a people
directory, the other app subscribes instead (see [live subscriptions](#live-subscriptions)).
Cross-project rooms (shared presence) are not in v1. An app can open a WebSocket on another app, but
only as itself (see [WebSockets](#websockets)).

### Live subscriptions

Added after review, and approved with decision 10 as revised. The app that owns the data exposes
a `void/live` stream, and another app subscribes to its topics and relays them to its own tabs.

The dashboard's stream route takes subscriptions from the inbox through the same `allowApps` as
any route, and `onSubscribe` decides per topic:

```ts
// dashboard/routes/live.ts
export const allowApps: AllowApps = ['inbox'];
export const GET = defineHandler((c) => live.connect(c));
export const POST = defineHandler((c) => live.control(c));

// dashboard/src/live.ts
export const live = defineLiveStream({
  id: 'app',
  async onSubscribe(ctx) {
    if (getCaller()) {
      // Org-wide data, and per-person topics that only say "changed" (decision 5).
      if (ctx.topic === 'presence' || /^changed:[^:]+$/.test(ctx.topic)) return;
      return new Response('Forbidden', { status: 403 });
    }
    // ...the dashboard's own tabs
  },
});
```

The inbox relays them into its own stream, where its tabs subscribe as to any inbox topic:

```ts
// inbox/src/live.ts
export const live = defineLiveStream({
  id: 'app',
  // Inbox topics dashboard:presence and dashboard:changed:<email>.
  relay: { dashboard: { path: '/live', topics: ['presence', 'changed:*'] } },
  async onSubscribe(ctx) {
    if (ctx.topic === 'dashboard:presence') return;
    if (ctx.topic === `dashboard:changed:${ctx.user?.email}`) return;
    return new Response('Forbidden', { status: 403 });
  },
});
```

- **Topics and path.** The relay can't learn the dashboard's stream route, so `path` names it. In
  `topics`, a whole `*` segment matches one segment, and a `*` at the end matches the rest of the
  topic, so `'Person:*'` covers record topics whose ids contain `:`. (Changed in implementation:
  the approved sketch was `relay: { dashboard: [...] }` with `*` matching one segment only.)
- **One upstream per topic.** When the first inbox tab subscribes to a relayed topic, that topic's
  Durable Object opens one subscription to the dashboard: an SSE `callApp()` through
  `AppCallDispatcher`, with the usual checks. It fans each event out to every inbox tab on the
  topic, and closes the upstream when the last tab leaves.
- **The app alone, always.** A subscription outlives any request, and the 60-second grant can't
  cover it, so it never carries a person. Decision 5 decides what it may carry: org-wide data, and
  per-person change signals with no content. Per-person content still goes through a call for that
  person: the tab that receives `changed` refetches through its own request.
- **Transport.** SSE, the existing `void/live` protocol, as a streamed response. No WebSocket
  upgrade. The relay doesn't use `callApp()`'s 5-second default
  timeout.
- **Reconnects and revocation.** The relay reconnects with `void/live`'s backoff and resumes from
  its last cursor, passing `missed: true` on when it can't tell what it missed: its tabs get a
  `missed` event, and the client reports `live` with `missed: true` again. The first open counts
  too: tabs are live before the relay is, so what the dashboard published in between would
  otherwise be lost silently. (Added after a run on real Workers, where that took 160 to 320 ms.)
  Each such gap also moves the topic's cursor, so a tab that was away learns of it when it resumes.
  Every reconnect is checked again. The dashboard closes app subscriptions after 15 minutes, so removing the inbox from
  `callers` or `allowApps` takes effect within 15 minutes plus the routing cache. A refusal stops the
  relay: the gate refusing the call, a 401 or 403 from the dashboard on the stream or a subscribe
  (its middleware, `onConnect` or `onSubscribe`), or its limits. Each retry would be a
  request the dashboard pays for, and while a refusal can lift without a deploy (a temporary 403, a
  slot freed, a lifted suspension), it rarely does within seconds. So the topic stores when it was
  refused with its relay, and tries again on a subscribe once the refusal is 30 seconds old, and from
  its prune alarm once it's 15 minutes old, the timed close's period, so a refused relay costs the
  dashboard no more than an open one and tabs that stayed come back within 15 minutes, told they may
  have missed events. (Changed in review: a refusal first stopped the relay until any subscribe,
  which left stayed tabs stale indefinitely and let every page load retry.) The relay backs off only
  while the dashboard is unavailable, the stream dropped, or the dashboard's `onSubscribe` returned
  a 5xx or threw an error, and stops once its last tab leaves. (Changed later: a 5xx from
  `onSubscribe` first counted as a refusal, so a service that was temporarily down stopped the
  relay. A 401 or 403 is a refusal whether it's returned or thrown.)
- **What a topic relays is the stream's definition, not what it stored.** The definition reaches a
  topic with each subscribe, and the newest one wins: without `relay`, or with another `path`, the
  topic ends the old relay and forgets it. The stored row only lets a restarted topic object open the
  relay again for tabs that stayed, and remembers a refusal for its 30 seconds even when every tab
  leaves. A deploy ends every connection, so the alarm opens a relay again only once a connection of
  one of the topic's subscriptions, those in its parts included, answers that it's open. A check that
  fails doesn't count: the last tab may have left before a deploy that removed the relay. The alarm
  clears the row.
  (Changed in review: a removed relay came back from its stored row, and closing the last tab reset
  the 30 seconds.)
- **Limits.** The dashboard's `void/live` limits apply. One stream takes at most 1,000 open app
  subscriptions and 1,000 open connections from one calling app; past either it refuses with
  `SUBSCRIPTION_LIMIT`, the connection at connect. A Durable Object per stream and calling app
  counts both, since they're spread over one connection per relayed topic. (Added in
  implementation: the connection cap. Without it a listed caller could open connections with no
  subscriptions, each holding a dashboard Durable Object for 15 minutes. A relay is one connection
  with one subscription, so the same 1,000 never refuses a relay the subscription cap would allow.
  A connection gives its slot back when its stream ends, the 15-minute close included, and the
  counter asks the connections it holds which are gone once the cap is reached, at most once every
  5 seconds however many calls arrive at the cap.) A topic large
  enough to have parts keeps its root's prune alarm while it relays, since a part's last
  unsubscribe doesn't reach the root. Each upstream connection is metered as one `app` request to
  the dashboard when it opens, and its subscribe, a control request, as another.
- **Cost.** A relay holds an outgoing stream, so its Durable Object stays in memory while any tab
  is subscribed: one per relayed topic. The relay and the live client it subscribes through load
  with a dynamic `import()` when a topic first relays, so a stream without `relay` never loads
  them. The build still emits them as a separate module.
- **Tests.** `createTestApp().fetch('/live', { caller })` opens an app subscription through the
  built Worker. `testLiveApp()` from `void/testing` stands in for the dashboard's stream in
  `createTestEnv({ apps })`, and its `publish()` sends events to whatever subscribed through
  `callApp()`. `createTestApp()` takes no stand-in apps yet, so a built relay can't use it there.
- **Records.** Per-record topics relay as the app alone too. The relaying app checks each tab in its
  `onSubscribe`, which runs in the tab's request, with a `callApp()` that carries the tab's person.

### WebSockets

Added after v1, for a public app that lets machines into a protected one. `callApp()` with an
`Upgrade: websocket` header returns the callee's 101, and the caller returns that. The Workers
runtime joins the two sockets, so neither the caller nor dispatch runs code while it's open.

- **Entry points.** Only a `.ws.ts` file with `allowApps` takes one, and it takes the listed apps
  and nobody else, for any request: anyone who can sign in could otherwise pose as the app's client.
  The build stops when it finds an `onRequest` there, which never runs, and the room itself does when
  the hook comes from another file. A rewrite in the callee can't lead a call to any other room.
  Before this, `allowApps` in such a file was ignored.
- **Two checks, as for plain calls.** Dispatch matches `appCallSocketRoutes`, a routing-entry field of
  its own, since an older dispatch would read WebSocket routes in `appCallRoutes` as HTTP ones. The
  callee's route gate checks the handler its router matched.
- **Always the app alone.** Dispatch refuses an upgrade that carries a grant. The room stores the
  caller with the connection, so `getCaller()` and the depth count hold in every hook, also after
  hibernation.
- **What ends one.** The room closes it 45 to 60 minutes after it opened, from its Durable Object
  alarm. On every wake it closes the ones the running code wouldn't open, before the event reaches the
  app: an app that `callers` or `allowApps` no longer grants, and people from before the file had
  `allowApps`. The room asks the same of each new connection, since a Worker from before a deploy can
  reach a room from after it. The timer catches what that can't: a caller that was suspended or
  deleted. The class that replaces a removed room, on Cloudflare or a platform, closes them too when
  their timer or a message wakes it. The timer goes with the last connection.
- **1,000 per calling app and route.** An instance of the room's own class counts them, with one
  total per room, so clients that reconnect after a restart replace their own. A connection has its
  place from before its hooks run, and gives it back as soon as it closes, before `onClose` and
  whether or not the client answers. One that is still in `onBeforeConnect` after a minute loses it.
  A room that restarts can't say so, and its places stay taken until it's used again or its timer
  goes. All totals are one stored value, and each carries a rising number, so one that arrives late is
  ignored. `void/live`'s counter doesn't fit: it keeps a row per connection, reads them all when it
  wakes, and asks each connection's own object whether it's still there.
- **A caller that gives up** while the callee is accepting closes the socket when it arrives.
  A signal passed to the binding would stay attached to the open connection.

An older callee build lists no `appCallSocketRoutes`, so it takes none. A busy room can run such a
build for minutes after the Worker has the new one, and would take the app for a visitor. So the
Worker first asks the room, over an RPC that only newer rooms have, and answers 503 without it.
Manifest version 19 makes an older platform refuse the deploy, and the CLI stops before the build, or
after it when the build adds the first `allowApps`.

The build records `callers` and both route lists as it compiled them, beside the Worker. The manifest,
the platform check and the deploy summary read that record, since a build can write route files and put
them back. A platform deploy allows only the callers that the record and `callers` in the config both
give the same project, so removing one also works with `--skip-build`.

### Local dev and tests

- **Target unset.** In `void dev` an app with no target throws `AppCallError('not_configured')` on
  every call. The app runs standalone and handles the error like any other. A deploy can leave a
  target unset too: `project: process.env.INBOX_PROJECT` with the variable unset is skipped, as
  `undefined` Cloudflare keys already are (`docs/reference/cloudflare-platform-support.md:36-59`).
- **Pointing at another `void dev`.** `VOID_APP_INBOX_URL=http://localhost:5174` sends calls to the
  inbox's dev server over HTTP, with `Void-Caller-*` headers set by the caller's dev server. The
  person is the caller's dev identity, `VOID_DEV_ACCESS_EMAIL`, on calls in the first 60 seconds of
  an HTTP request. Crons, queues, Workflows, rooms, other Durable Objects and code at module scope
  call as the app alone, also when a cron or queue is started through `/__void/scheduled` or
  `/__void/queue`. The callee's dev server checks the calling project against its `callers`, strips
  the call as dispatch does (dev servers on one host share its cookies), then applies the same route
  gate and local-account rules as production. There is
  no dev credential. The dev person is a free-form variable, so a key would protect nothing. A
  browser can't send these headers cross-origin without a preflight that the dev server doesn't
  answer. As with `VOID_DEV_ACCESS_EMAIL`, this code is only in the dev route module, never in a
  production build.
- **Tests.** `void/testing` gets a stand-in caller in both harnesses:

  ```ts
  import { createTestApp, createTestEnv } from 'void/testing';

  // In the inbox's tests: through the built Worker, including allowApps.
  const inbox = await createTestApp();
  const res = await inbox.fetch('/api/notifications', {
    caller: { app: 'dashboard', person: { email: 'person@example.com' } },
  });

  // In the dashboard's tests: a stand-in inbox for callApp('inbox', ...).
  const env = await createTestEnv({
    apps: { inbox: () => Response.json({ unread: 3 }) },
  });
  ```

  `createTestApp` sends the caller through the test Worker's existing test-only channel, so it
  exercises the real route gate and local-account rules. `createTestEnv().run(fn, { caller })` stubs
  `getCaller()` and `getAccessIdentity()`, beside `run(fn, { user })` for `getUser()`.

### Native Cloudflare deploys

`void deploy --platform cloudflare` gets the same declarations as a service binding with props,
which Workers Free includes:

- The caller's `apps: { inbox }` entry becomes
  `services: [{ binding: '__VOID_APP_INBOX', service: 'inbox-prod', entrypoint: 'VoidAppCall', props: { caller: 'dashboard-prod' } }]`,
  where `inbox-prod` is the other app's Worker name.
- The callee's `callers` generate a `VoidAppCall` entrypoint that checks `ctx.props.caller`,
  the depth and that a WebSocket is for nobody, sets the caller and runs the app's
  `fetch`, where the route gate checks `allowApps` as on a platform.
- There is no dispatch, so no grant. The caller's runtime sends the person it signed in itself
  through `cloudflareAccess()`, which verifies the Access token on native deploys.
- The caller's runtime also ends that after `PERSON_GRANT_TTL_SECONDS`, as a grant does. The time
  counts from when the request entered the app, which can be earlier than when
  `cloudflareAccess()` verified the person. The callee doesn't check it: it trusts the Workers on
  its account for who the person is, and so for this too.
- **On native deploys, requirements 1 and 2 hold only as far as you trust every Worker on the
  account.** The `props` are set by the caller's own Wrangler config, so any Worker on the account
  can claim to be any caller, and claim any person. Whoever can deploy one Worker there can deploy
  them all. The native guide says this outright.
- An app without `apps` or `callers` emits no binding, no entrypoint and no extra code.

### Failures and timeouts

- `callApp()` never follows a redirect: the caller gets the 3xx on every host, whatever `redirect`
  says. On `void dev` a followed redirect sent the person's email to wherever it led, and through a
  binding one to another site called that site's path on the callee. The caller can't tell which
  redirects stay within the callee either, since it doesn't know the callee's hostname.
- Without a `signal`, `callApp()` aborts after 5 seconds with `AppCallError('timeout')`. A `signal`
  in `init` replaces the default. A `Request` input's own signal always applies as well, unlike in
  `fetch`, so work already cancelled never reaches the callee. The guide recommends a short
  `AbortSignal.timeout()` for calls on a page's critical path, such as rendering or a data read, so
  a slow callee degrades one part of the page instead of the whole request.
- Dispatch answers `unavailable` at once when the platform is in maintenance, the target has no
  deployment or is suspended, or its Worker throws or exceeds its limits. It answers `refused`
  when the caller or route isn't listed, and when the callee's route gate refuses a call dispatch
  let through.
- `callApp()` throws `unavailable` for any failure to deliver the call, such as a dev server that
  isn't running. The caller's own cancellation stays its own error.
- `not_configured` is thrown without a network call.
- Calls work from `waitUntil()`. They carry the person within the 60-second grant, and go as the
  app alone after it. Each call is one subrequest for the caller.

### Attribution, audit and limits

- `getCaller()` gives the callee the calling app's name, and `getAccessIdentity()` the person, for
  its own logs and rate-limit keys.
- Dispatch logs each app call with the caller's project ID, the target, the matched route, whether
  it carried a person, and the result, in the same place it logs request outcomes. It logs the
  person's `sub`, not their email.
- Rate limits are app code in v1, keyed on `getCaller()` and `getAccessIdentity()`. Platform deploys refuse
  tenant `ratelimits` bindings today (`managed-cloudflare-support.ts:286`), and a Void rate-limit
  helper is a wider question than app calls.

### Limits and loops

- **Metering.** An app call is metered as a request to the callee, through the same `meter` as
  public traffic, with a new request type `app` beside `api`, `static`, `ssr`, `isr` and
  `websocket` (`dispatch/src/metering.ts:5`). It counts against the callee's plan request limits,
  and reaching them sets `routing.suspended` like any other traffic. The caller's plan subrequest
  limits and the callee's CPU limits still apply.
- **Loops.** Change signals between two apps can recurse: the inbox signals the dashboard, whose
  hook calls the inbox, which signals again. Dispatch owns a depth counter. It sets
  `Void-Caller-Depth` on each delivered call (1 for a call from a browser request, cron or queue).
  The callee's runtime takes it before app code, and the SDK sends it on every app call made in
  that request. The server reads a streamed response after the handler returned, outside the
  request's async context, so the runtime wraps that body and reads it inside the request. Calls
  from a stream's `pull()` or an async generator then carry the counter too. It passes a partial compressed
  response through unread because workerd can't decompress part of a file. Dispatch refuses a call
  past depth 4 with `refused`. A caller can drop the counter only by bypassing the SDK. That protects
  against accidental loops, not deliberate ones, and metering bounds a deliberate loop like any other
  traffic. Workers' own limit on nested subrequests is [open](#open-questions).

### Reused project names

A deleted project's slug can be registered again by another account. If a routine deploy or a
rollback looked the slug up again, the dashboard would start sending its people's calls to that
account, or the inbox would start accepting that account's.

- **Stored with the deployment.** A production deploy resolves each slug in `apps` and `callers`
  once, at admission under the project lock, and stores the project ID beside it in the
  deployment's manifest. Upload, cutover, rollback and recovery use those IDs and never look a slug
  up again, so a rollback restores exactly the projects that deployment was deployed with.
- **Queued deploys.** The queued operation keeps the IDs from admission. When the queue runs it, a
  slug that no longer has its accepted project fails the deploy with `app_call_project_changed`,
  whoever owns the name now, since nobody chose the new project for this deploy. A client's retry of
  a deploy already accepted gets that deploy's receipt before anything is resolved again.
- **Why the manifest.** The IDs belong to the deployment and travel with it. A column would need a
  migration for the same result.
- **On the next deploy.** The deploy fails with `app_call_project_changed` when a slug now names a
  different project than the one it was last deployed with: the ID stored by the newest deployment
  that has one, among the live deployment and the deployments newer than it that went live
  (`deployed_at` set). Only a rollback leaves newer ones, so rolling back to a deployment without
  the entry doesn't accept the new owner. The exception is a project with the deploying project's
  owner, who has recreated their own app. The check compares slugs, so renaming an entry or
  pointing it at another slug still deploys.
- **Accepting the new project.** Removing the entry, deploying, and adding it back accepts it on
  purpose: deployments older than the live one don't count, or the name would stay blocked for
  good. The refusal says so.
- **Limit: an unset entry.** A deploy with the entry's project unset, such as an empty environment
  variable, stores the same manifest as one that removed the entry, so the deploy after it accepts
  whichever project has the name then. The platform can't tell the two apart.
- **New apps that name each other.** `app_call_project_not_found` says to create the project
  first with `void project link` (**Create new project**), since neither app can deploy before
  the other exists.
- **Clients can't send IDs.** The manifest allows only `project` in these entries, so an upload that
  carries a `projectId` is refused.

### Revocation and rotation

- Removing a project from `callers` and deploying stops its calls when the deployment goes live:
  the cutover writes `appCallers`, and dispatch reads it with the same 60-second routing cache as
  every other routing change. Route files that still name it in `allowApps` don't need to change
  for that. There is no secret to rotate.
- Suspending or deleting the calling project stops its calls: dispatch checks its owner's
  suspension, and a deleted project's Worker no longer runs.
- No secret lives in either app. The grant key is platform-held, and a grant expires in 60
  seconds. Changing the grant key (a new `v2` key name) only breaks grants issued in the last
  minute.
- Nobody has anything to do: no Access prompt, no reconnect, no token in either app's secrets.

## Requirements

| #   | Requirement                     | Where                                                                                                 |
| --- | ------------------------------- | ----------------------------------------------------------------------------------------------------- |
| 1   | Calling project comes from Void | Binding props set by the API ([how a call travels](#how-a-call-travels), step 3); native caveat below |
| 2   | Calls for a person, and alone   | [The person grant](#the-person-grant); `getAccessIdentity()` is the person or `null`                  |
| 3   | After the person's session ends | [After the person's session ends](#after-the-persons-session-ends)                                    |
| 4   | Who may call what, default none | `callers` and `allowApps`, checked in dispatch ([who may call what](#who-may-call-what))              |
| 5   | Plain `Request` and `Response`  | [What an app author writes](#what-an-app-author-writes); 25 MB streaming is [open](#open-questions)   |
| 6   | Live updates                    | [Live updates](#live-updates): change signals now, rooms not ruled out                                |
| 7   | Attribution, audit and limits   | [Attribution](#attribution-audit-and-limits); rate limiting is app code                               |
| 8   | Local dev and tests             | [Local dev and tests](#local-dev-and-tests)                                                           |
| 9   | Fast failure                    | [Failures and timeouts](#failures-and-timeouts)                                                       |
| 10  | Nothing for people to do        | No sign-in, no reconnect, no secrets                                                                  |
| 11  | Revocation and rotation         | [Revocation and rotation](#revocation-and-rotation)                                                   |

On native deploys, requirements 1 and 2 hold only as far as every Worker on the account is
trusted (see [native deploys](#native-cloudflare-deploys)).

## Decisions

All eleven decisions are approved. Decision 3 was revised after review and approved again. It narrows
what `getUser()` returns on app calls under decision 4.

1. **Platform-routed calls through a dispatch entrypoint** (approved), not HTTPS through the edge.
   Calls never meet Access, need no policy change, and reach the callee's current deployment.
2. **A call for a person needs a live, Access-verified request at the caller, not a session at the
   callee** (approved). The grant lasts 60 seconds. Calls can't be chained, and there's no offline
   delegation. Previews get no app bindings and no grants.
3. **Forwarding an identity and creating a local account are separate** (revised after review;
   approved). The verified identity is always forwarded, through
   `getAccessIdentity()`. `getUser()` is `null` on app calls unless the callee sets
   `cloudflareAccess({ appCallUsers: 'existing' })` to match existing users with a verified email,
   or `'create'` to also create accounts. An account with an unverified email moves to Access
   authentication only on a direct visit. This replaces the approved choice that an app call for a
   person the callee hasn't met creates their account, which mixed forwarding with account creation.
4. **The app author API** (approved): `callers` in `void.config.ts` as the one place to grant or
   revoke a project; `allowApps` in route files; `getUser()` on app calls (now as decision 3
   describes); `getCaller()` returns `{ app }`; and `callApp(name, input, init?)` from
   `void/apps`, which carries the person automatically and has a 5-second default timeout that any
   `signal` replaces. Route paths written out in config, a typed `apps.inbox` object and a general
   `fetch` were all rejected as harder to read. The approval is for this API as a starting point:
   it isn't final, and it may still change, including during implementation.
5. **Routes that take calls with no person never key on a person the caller supplies** (approved).
   The one exception is a change signal that names a person and carries no content.
6. **Platform state** (approved): a new `appCallers` field in `RoutingEntry`, written at cutover,
   and a new ROUTING key `__void:person-grant-key:v1` derived from `JWT_SECRET` like the usage
   signing key.
7. **Metering and loops** (approved): an app call is metered as an `app` request to the callee and
   honours maintenance, platform-disabled, suspension and the callee's request limits. Dispatch
   refuses calls past depth 4.
8. **Rate limiting is app code in v1** (approved), keyed on `getCaller()` and
   `getAccessIdentity()`. No platform ceiling per caller.
9. **Native deploys** (approved) use a service binding with props. There, requirements 1 and 2 hold
   only as far as you trust every Worker on the account.
10. **Live updates are change signals and app-alone subscriptions** (revised after review;
    approved). Change signals as first approved, plus [live subscriptions](#live-subscriptions):
    an app relays another app's `void/live` topics, gated by `callers` and `allowApps`, always
    as the app alone, closed after 15 minutes, at most 1,000 per calling app per stream. This
    replaces "subscriptions come later". Cross-project rooms still come later.
11. **[WebSockets](#websockets) through `callApp()`** (approved 2026-12-25): the public app checks a
    connection, passes it on and drops out of the middle. A protected app takes one only in a
    `.ws.ts` file with `allowApps`, from the listed apps and nobody else, not even signed-in people.
    It never acts for a person, and closes within an hour. `void deploy` lists every way in, plain
    calls included. No administrator approval for a public app that calls a protected one: a rule
    should cover every call, so it needs its own design.

## Open questions

These need a test account or a probe in the implementation PR. Nothing in this record touched a
real account.

- **Wrangler and `props`.** Does Wrangler, at Void's pinned version, accept `props` on `services`
  on Workers Free?
- **Streaming 25 MB.** Does a service binding into dispatch, and then `DISPATCH.get()` into the
  callee, stream a 25 MB request and response body without buffering it in either hop?
- **Nesting.** How deep can service binding and dispatch-namespace calls nest before Workers
  refuses them? Depth 4 is two Workers per hop (dispatch and the callee), so eight nested
  invocations.

## Known gaps

- **Calls for a person need an Access identity at the caller.** That means a protected project
  today. A caller that signs people in another way, such as GitHub through Better Auth, can only
  call as the app alone, because Void hasn't verified that person.
- **Durable Objects.** A room or other Durable Object in the caller calls as the app alone. It has
  no grant, because dispatch issues grants on requests, not on Durable Object messages.
- **Framework Workers.** Astro and TanStack Start Workers are not supported as callers or callees
  in v1. Both sides need Void's runtime for the grant, the depth counter and the local-account
  rules.
- **Rolling a callee back past WebSocket calls.** Code from before them reads an open connection as an
  anonymous visitor's and has no timer for it. The runtime drops the pending alarm with one log
  line. Suspending the caller doesn't close it. The guide says to remove the caller, deploy and wait
  an hour first. A Durable Object class of its own for these rooms would fix it, but adding
  `allowApps` would then make a room's storage look empty.
- **WebSockets across real deploys** are untested on a real account: whether an open connection
  survives a caller's deploy or a platform upgrade.
- **Page files.** `allowApps` is read from route files under `routes/` in v1, not from pages.
- **Renaming the callee.** The caller's binding names the callee by slug and ID. After the callee
  is renamed, calls fail closed with `unavailable` until the caller redeploys.
- **Who can read the grant key.** Anyone with KV read on the platform account can read
  `__void:person-grant-key:v1`, as they can the usage signing key and proxy tokens today (0102).
- **Per-project Access policies.** Requirement 3's reasoning relies on installation-wide policies.
  If projects ever get their own policies, dispatch must also check the callee's policy before it
  delivers a call for a person.

## Details

- **Size:** medium. It covers the strip, the `AppCallDispatcher` entrypoint, grants, metering and
  depth in dispatch; binding injection and `appCallers` in the API; collecting `allowApps` in the
  build; dispatch's matcher in `packages/edge`; the route gate in the runtime; `callApp()`, `getCaller()`, the forwarded identity and
  `appCallUsers` in the runtime; the native binding and entrypoint; the dev transport; and the test harness options.
- **Rollout:** one release. Nothing changes for an app without `apps` or `callers`. Dispatch issues
  grants only for production routes of projects that declare `apps`, and delivers app calls only
  to deployments that list the caller and route. A downgraded platform loses the entrypoint, so
  calls fail with `unavailable` until the platform is upgraded again.
- **Tests,** through a generated Worker on both sides:
  - refused before the callee runs: a project not in `callers`, a route file without `allowApps`
    or whose `allowApps` doesn't name the caller, a `/__void/*` path, a suspended caller owner, a
    suspended callee, a forged or another project's grant, and depth past the limit;
  - a granted trailing catch-all takes `/shared` as well as `/shared/a`, and an ungranted one
    refuses `/files` in dispatch;
  - refused by the callee's route gate, delivered straight to its Worker past dispatch's check:
    a route file without `allowApps`, a static route beside a granted dynamic one, a `/files/*`
    catch-all at `/files` beside a granted root catch-all, Better Auth, `/__void/ready`, and a
    method the granted route file doesn't answer, each answered with `Void-App-Error: refused`;
  - a call dispatch lets through on a routing entry out of step with the deploy is refused by the
    callee's gate, and the caller gets `AppCallError('refused')`, logged as `callee_route` and
    metered;
  - a `//host/path` URL is delivered with the path dispatch matched;
  - a granted handler's `c.rewrite()` runs its destination, while a fallback rule never answers a
    granted route's 404, also after middleware replaced the request;
  - a call from a request with a verified person gives the callee that person from
    `getAccessIdentity()`; a cron call, and a call after the grant expires, give `null`;
  - without `appCallUsers`, `getUser()` is `null` on an app call even when a local user exists;
  - with `'existing'`, a person with a verified local account gets it, and one without gets `null`
    and no account is created;
  - with `'create'`, a person the callee hasn't met gets a new account, and no `Set-Cookie` reaches
    the caller;
  - an account with an unverified email gets `null` on an app call under `'existing'` and
    `'create'`, no second account is created, and a direct visit marks it verified;
  - a route naming an app that was removed from `callers` refuses it, and the build warns;
  - the strip: a request with client-sent `Void-Caller-*`, `Void-App-Error`, `X-Void-Auth-Person`
    or another `X-Void-Auth-*` header reaches no project Worker with them. Covered on the public
    path, through `PreviewDispatcher`, and through the API's preview serving;
  - a caller's `Cookie`, `Cf-Access-*` and client address headers reach no callee, through
    dispatch, the native entrypoint or `void dev`, while the person still does;
  - a callee that sets `Void-App-Error` to anything but `refused` doesn't produce an `AppCallError`
    in the caller, and on a native deploy no route can set it at all;
  - previews: a preview deployment has no `__VOID_APP_*` binding, and a preview route request gets
    no grant;
  - an app call is metered as an `app` request to the callee;
  - a 25 MB multipart upload and a 25 MB binary response pass through unchanged;
  - a native deploy without the feature emits no binding.
- **Docs:** a new guide, "Calling another app", for both sides, dev and tests. It covers
  `allowApps`, forwarding versus local accounts and `appCallUsers`, the no-person guidance and its
  change-signal exception, the refetch pattern, short signals on the critical path, and the native
  trust caveat. Add the `apps` and `callers` config reference, and a section in the Zero Trust guide
  that sends machine callers here instead of a public project.

## Ideas we're not building

- **Subscriptions for a person.** The person would be fixed when the connection opens, as rooms
  do, but the caller's server would then hold a channel acting for someone after they leave, which
  breaks decision 2. Signals plus refetch give the same result.
- **WebSockets for subscriptions.** They flow one way, and SSE reuses `void/live`'s reconnect, resume
  and limits.
- **A relay in the caller for WebSockets.** It would keep one Durable Object awake per client and
  lose messages when it restarts.
- **Tabs subscribing to the other app directly.** Cross-origin to another Access-protected
  hostname means CORS and a second Access login, which this record avoids.
- **One upstream per tab.** 500 tabs would be 500 app connections and 500 pinned Durable Objects.

<details>
<summary>Browser cross-origin calls, edge HTTPS, service tokens, other API shapes, and more</summary>

- **Browser cross-origin trust (per-route `trustedOrigins`, CORS preflights through Access).** The
  first request. Rejected because it opens frontend cross-origin calls into protected projects.
  Every route that trusts another origin becomes reachable from any script running on it.
  Preflights would have to pass Access unauthenticated, and the browser would be the one
  asserting who is calling. The backends talking to each other keeps the browser out of it.
- **Access service tokens or Service Auth policies.** Void rejects them on project applications
  (`zero-trust.md:22`), because a service-token policy admits any holder of the token. They would
  also put a secret in the caller's environment that someone has to rotate, and a service token
  carries no person.
- **HTTPS through the edge with a signed assertion.** The caller fetches the callee's hostname
  with a platform-signed header. Access would still block the call on a protected callee, so it
  needs a Bypass path. The assertion becomes a bearer credential that crosses the internet and
  can be replayed until it expires, which is 0102's problem again. It also adds a round trip
  through the front door and the outbound deny list (0101 item 7).
- **Forwarding the person's Access token.** This is 0102's replay, made official. All protected
  projects share one audience, so the callee could replay the token anywhere.
- **Calls as the app alone with the person in a header or parameter the caller sets.** This is the
  gap requirement 2 closes. The callee would have to trust every caller with every person.
- **Route lists in config** (`person: ['GET /api/notifications', ...]`). Writing route paths out in
  config is counterintuitive: they drift from the route files, and the route file doesn't show who
  may call it. `allowApps` sits next to the handler it guards.
- **A typed `apps.inbox` object.** It reads like a property bag rather than a call, and hides that
  each use is a network request to another app.
- **`app(name).fetch()`.** The string reads like a hostname, and the two-step call adds a client
  object for nothing.
- **`fetch` from `void/apps`.** `fetch` is too general a name: it reads like the global `fetch`, so
  a call to another app doesn't stand out. `callApp` says what it does.
- **An explicit `person: true` flag.** Every call from a person's request should act for that person
  at a callee that listed the caller. A flag adds a way to forget, and the callee already handles a
  call without a person.
- **A separate `person` object on `getCaller()`.** `getAccessIdentity()` already returns the
  verified person for a browser request. Returning the forwarded person there keeps one shape for
  both, and leaves `getCaller()` to say which app called.
- **Creating the callee's account on every call for a person.** It was approved once, but it ties
  forwarding to account creation: every app a person's request touched would get an account for
  them. Forwarding is now automatic and account creation is an opt-in.
- **Matching an unverified account on an app call.** Someone else may have registered that email.
  Linking it to the verified person without them visiting the app could hand them an account they
  don't own, or hand its owner's data to them.
- **Asymmetric signed assertions with published keys** (a JWKS). They are only needed when
  someone outside dispatch verifies. Here dispatch both issues and checks, so an HMAC is enough,
  with no keyring, rotation schedule or verification endpoint.
- **A five-minute grant.** It was sized for `waitUntil()`, but Workers end that work about 30
  seconds after the response, so a longer grant only widens what a caller can do with it.
- **Route checks in the callee's runtime only.** That would run the callee's Worker for every
  refused call that dispatch's filter can catch first.
- **A dev credential between dev servers.** The dev person is a free-form environment variable,
  so a machine key would protect nothing.
- **The proxy as the hop.** Every Worker already has `__VOID_PROXY`, and its `dispatchToWorker`
  calls a project's Worker (`platform/packages/proxy/src/dispatch.ts:77-146`). But it resolves the
  Worker through a PostgreSQL lookup in the API on every call, and posts to `/__void/*` handlers.
  Dispatch already has routing, limits, metering, Access identity and header stripping.
- **The outbound Worker.** It sees every `fetch()`, but it gets no parameters naming the project,
  blocks `connect()`, skips Durable Objects, and is off by default.
- **Direct service bindings between tenant Workers.** Script names change with every deployment
  (`user-<project>-dpl_<id>`), so a binding would pin an old deployment and skip plan limits,
  metering and suspension.
- **Live subscriptions in v1.** A long-lived connection from the dashboard to the inbox needs
  reconnects and per-person fan-out, and its grant would expire. Change signals and a refetch
  cover the need. See [Live updates](#live-updates).
- **Standing (offline) delegation**, such as refresh tokens that let the dashboard act for a person
  from a cron. It turns a 60-second, request-bound grant into a long-lived credential. Nothing in
  the requirements needs it.

</details>

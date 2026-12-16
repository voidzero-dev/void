---
title: App-to-app calls with identity
status: proposed
created: 2026-12-15
---

# App-to-app calls with identity

Background: [project Zero Trust](./0083-project-zero-trust.md),
[cross-project Access token replay](./0102-cross-project-access-token-replay.md),
[Void HTTP headers](https://github.com/voidzero-dev/void/pull/1292) (proposed; this record uses
its `Void-` and `X-Void-Auth-` levels), [app test harness](./0100-app-test-harness.md). No code has
changed. Code is cited at `4f6107957`. `api/src/` means `platform/packages/api/src/`, and
`dispatch/src/` means `platform/packages/dispatch/src/`.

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
  `WorkerEntrypoint` on dispatch that only the API binds. The internet can't reach it.
- **Calling a project's current deployment.** `getWorker` (`dispatch/src/index.ts:2609`) calls
  `env.DISPATCH.get(workerName, {}, { limits })` from a routing entry. `ROUTING.get(slug)` gives
  `workerName`, `projectId`, `zeroTrust` and `limits` (`api/src/routing-records.ts:22-55`).
- **The person, verified by dispatch.** On a protected route dispatch verifies the Access token,
  keeps it from the Worker, and sets `Void-Access-Email`, `-Sub`, `-Name`, `-Project` and
  `-Audience` (`dispatch/src/access.ts:95-135`). `getAccessIdentity()` trusts them only on a Worker
  with `__VOID_ACCESS_IDENTITY` and a matching `__PROJECT_ID`
  (`packages/void/src/runtime/auth/dispatch-access.ts:66-101`).
- **Users per project, keyed by email.** `cloudflareAccess()` finds or creates the Better Auth user
  by lowercased Access email (`packages/void/src/runtime/auth/cloudflare-access.ts:124-143`). Each
  app's users live in its own database, so the email is the key two apps share. Access policies
  are installation-wide (`api/src/zero-trust/project.ts:399`), so a person allowed into one
  protected project is allowed into every one.
- **A purpose-scoped key dispatch can use.** Dispatch has no `JWT_SECRET`. The API derives a
  usage signing key from it and stores only the derivative in ROUTING, so dispatch can sign
  without the root secret (`api/src/usage-auth.ts:52-74`). Tenant Workers have no ROUTING access.
- **Not usable here.** The optional outbound Worker on the tail Worker gets no parameters, so it
  can't tell which project is calling. It also blocks `connect()` and skips Durable Object fetches
  (`packages/platform/src/worker-config.ts:113-140`, 0101 item 7).

## Proposal

A caller declares the apps it calls. A callee declares, per calling project, which routes accept
**person-bound** calls and which accept **project-only** calls. The caller's Worker calls through
a platform-injected service binding to a new dispatch entrypoint. Dispatch knows the calling
project from the binding's props and the person from a short-lived grant it issued on the caller's
own incoming request. It then calls the callee's current deployment directly, never through the
public hostname, and tells it who is calling in `Void-Caller-*` headers.

### What an app author writes

The dashboard (caller):

```ts
// dashboard/void.config.ts
import { defineConfig } from 'void';

export default defineConfig({
  apps: {
    inbox: { project: 'inbox' },
  },
});
```

```ts
// dashboard/routes/api/inbox.ts
import { defineHandler } from 'void';
import { app } from 'void/apps';

// Person-bound: the inbox sees the person who made this request.
export const GET = defineHandler(async (c) => {
  const res = await app('inbox').fetch('/api/notifications', { person: true });
  return c.json(await res.json());
});

// Person-bound, with a body.
export const POST = defineHandler(async (c) => {
  const { id } = await c.req.json<{ id: string }>();
  await app('inbox').fetch(`/api/notifications/${id}/read`, { method: 'POST', person: true });
  return c.body(null, 204);
});
```

```ts
// dashboard/src/badge.ts: project-only, for example from a cron
import { app } from 'void/apps';

export async function unreadCount(email: string): Promise<number> {
  const res = await app('inbox').fetch(`/api/counts?email=${encodeURIComponent(email)}`);
  const { unread } = await res.json<{ unread: number }>();
  return unread;
}
```

The inbox (callee):

```ts
// inbox/void.config.ts
import { defineConfig } from 'void';

export default defineConfig({
  callers: {
    dashboard: {
      project: 'dashboard',
      person: ['GET /api/notifications', 'POST /api/notifications/:id/read', 'GET /api/presence'],
      projectOnly: ['GET /api/counts'],
    },
    feeds: {
      project: 'feed-importer',
      projectOnly: ['POST /api/feed'],
    },
  },
});
```

```ts
// inbox/routes/api/notifications.ts
import { defineHandler, getCaller } from 'void';
import { listNotifications } from '../../src/notifications';

export const GET = defineHandler(async (c) => {
  const caller = getCaller();
  // Listed under `person`, so Void has already refused calls without one.
  const person = caller!.person!;
  return c.json(await listNotifications(person.user!.id));
});
```

The types:

```ts
// void/apps
export function app(name: AppName): AppClient; // AppName is generated from `apps`
export interface AppClient {
  fetch(input: string | Request, init?: AppRequestInit): Promise<Response>;
}
export interface AppRequestInit extends RequestInit {
  /** Carry the person from the current request. Throws `no_person` when there is none. */
  person?: boolean;
  /** Milliseconds. Default 10000. */
  timeout?: number;
}
export class AppCallError extends Error {
  readonly code:
    | 'not_configured'
    | 'no_person'
    | 'refused'
    | 'person_unknown'
    | 'unavailable'
    | 'timeout';
}

// void
export function getCaller(): AppCaller | null; // null on browser requests
export interface AppCaller {
  /** The key in `callers`, such as 'dashboard'. */
  name: string;
  project: { id: string; slug: string };
  /** Set on person-bound calls only. */
  person: AppCallerPerson | null;
}
export interface AppCallerPerson extends AccessIdentity {
  /** The callee's own Better Auth user for this email, when the app uses `void/auth`. */
  user: User | null;
}
```

`AccessIdentity` is the type `getAccessIdentity()` already returns (`email`, `name`, `sub`), so a
person-bound call carries the same identity the inbox would get from that person's browser.
`getUser()` stays `null` on app calls. A Better Auth session has a cookie, a sign-out and a
refresh, none of which apply to an app call, and keeping it `null` means a route only serves an
app when it reads `getCaller()`.

The callee stays an ordinary route. The call is a plain `Request` and `Response`: JSON,
multipart with files, binary and streamed bodies all pass through unchanged. Service bindings
stream both ways, and dispatch passes `request.body` without buffering, so 25 MB files and images
work like any other body.

### How a call travels

1. **The person's request reaches the dashboard.** Dispatch verifies Access as today. Because
   the dashboard's routing entry says it declares `apps`, dispatch also adds a person grant (see
   below) as `X-Void-Auth-Person`. The runtime takes it out of the request before app code runs
   and keeps it request-local, as the headers record does for every `X-Void-Auth-*` credential.
2. **The dashboard calls `app('inbox').fetch(...)`.** The SDK sends the request to the
   `__VOID_APP_INBOX` binding. With `person: true` it attaches the grant. Without it, the call is
   project-only.
3. **The binding is a service binding to a new dispatch entrypoint, `AppCallDispatcher`.** The API
   injects one per declared app when it deploys the dashboard, like the proxy bindings:
   `{ type: 'service', name: '__VOID_APP_INBOX', service: dispatch, entrypoint: 'AppCallDispatcher', props: { caller: dashboardId, target: { projectId: inboxId, slug: 'inbox' } } }`.
   The deploy resolves `project: 'inbox'` to the project's ID, so a slug that is later deleted and
   taken by another project fails closed instead of reaching the new owner.
4. **Dispatch checks the call.** It reads `ROUTING.get(target.slug)` and requires its `projectId`
   to be `target.projectId`. It requires the inbox's routing entry to list the caller's project
   ID in `appCallers`. It verifies the grant when there is one: valid MAC, not expired, and issued
   for `props.caller`. Any failure is answered by dispatch, and the inbox Worker never runs.
5. **Dispatch calls the inbox.** It strips every `Void-*` and `X-Void-Auth-*` header, plus
   `Cookie` and `Cf-Access-*`, so nothing the dashboard sends can look like a browser session or
   an Access login. It sets `Void-Caller-Target` (the inbox's project ID), `Void-Caller-Project`, `Void-Caller-Name` (the key from `callers`,
   from the routing entry) and, for a person-bound call, `Void-Caller-Email`, `-Sub` and `-Name`.
   It rewrites the URL to the inbox's own host, then calls `getWorker` with the inbox's routing
   entry, so the call gets the inbox's current deployment and plan limits.
6. **The inbox's runtime checks the route** before auth and before the app's middleware: the
   method and path must be listed for that caller under `person` (and the call must carry one) or
   `projectOnly`. For a person-bound call to an app that uses `void/auth`, it looks up the
   person's user by email and refuses `person_unknown` if there is none (see
   [after the session ends](#after-the-persons-session-ends)). `getCaller()` then returns the
   caller.
7. **The response goes back** through dispatch, which strips `Void-*` from it except
   `Void-App-Error`. The SDK turns a response with `Void-App-Error` into an `AppCallError` and
   returns every other response, whatever its status, as the inbox's own.

The runtime trusts `Void-Caller-*` the way it trusts `Void-Access-*` today: only on a Worker
with a platform binding that says dispatch sets them, and only when `Void-Caller-Target`
matches `__PROJECT_ID`. Only dispatch can reach a Workers for Platforms Worker, and dispatch strips
`Void-*` from everything else.

### The person grant

The grant is how the caller proves "a person Void verified is making this request to me right
now", without a credential anyone else can use.

- **Issued by dispatch** on a request it has verified with Access, only for projects whose routing
  entry declares `apps`. Payload: `{ v: 1, project: <caller project ID>, email, sub, name, iat, exp }`
  with `exp` five minutes after `iat`, which covers `waitUntil()` work after the response. MAC:
  HMAC-SHA256.
- **Verified only by dispatch.** Since the same Worker issues and checks it, a symmetric key is
  enough, with no published verification keys. The key follows the usage signing key: the API
  derives it from `JWT_SECRET` with its own purpose label and stores only the derivative in
  ROUTING (`__void:person-grant-key:v1`), next to `__void:usage-signing-key:v1`.
- **Bound to the caller.** Dispatch accepts a grant only on a call whose binding props name the
  same project. The props come from the platform's binding, not from the request.

Why it doesn't repeat 0102's replay problem. 0102's problem was an Access token that every
protected project accepted, reaching project code. Here:

- **Another project can't use a leaked grant.** Its calls carry its own project in the props, and
  the grant names the dashboard.
- **A browser can't use it.** A browser can't reach `AppCallDispatcher` at all: it is a named
  entrypoint with no route, like `PreviewDispatcher`. A grant sent to a public hostname is
  stripped as an `X-Void-Auth-*` header.
- **The callee can't pass it on.** It receives plain headers, not the grant, and gets no grant of
  its own for an app call. Calls can't be chained: the inbox can't call a third app on behalf of
  the person from a dashboard call. Person-bound calls start only from a request the person made.
- **Lifetime.** A grant lasts five minutes. The dashboard can't mint one for someone who isn't
  currently using it.

What the caller can still do: within those five minutes, call any app that lists it, on behalf of
that person, for any route listed under `person`. That is the delegation the callee opted into.

The person is optional per call (`person: true`) rather than automatic, so a person's identity
only reaches another app where the caller's code asks for it, and a missing `person: true` fails
closed at the callee instead of leaking.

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
  `appCallers`. A Worker built before this feature, or one that doesn't declare `callers`, never
  receives a request that skipped Access.

### Who may call what

- **Default: none.** A project with no `callers` accepts no app calls.
- **Projects are checked in dispatch.** The callee's deploy resolves each `callers.*.project` to a
  project ID. The API writes `appCallers: { [projectId]: name }` into the routing entry at
  cutover. An unlisted project gets `refused` from dispatch without running the callee.
- **Routes are checked in the callee's runtime.** They are compiled into the deployment and checked
  before auth middleware and app code (`packages/void/src/router/compile.ts:389-461`). Patterns use
  Void's route syntax (`:param`, a trailing `*`) with a method, matched on the decoded path as
  dispatch decodes `/__void/` (`dispatch/src/index.ts:828-844`). A route may be in both lists, and
  then `getCaller().person` tells the two apart.
- **Content only on person-bound calls.** The callee puts routes that return titles or names under
  `person` and count or change-signal routes under `projectOnly`. A project-only call to a `person`
  route is refused, so without a person the dashboard can only read counts.
- **A deploy that names an unknown project fails** and says which project to deploy first. Two
  apps that call each other need one extra deploy of the first.

### After the person's session ends

Decision: **a person-bound call needs a live person at the caller, not a live session at the
callee.**

- The grant exists only while the person is using the dashboard: dispatch issues it on a request
  whose Access token it just verified, and it lasts five minutes. When the person opens the
  dashboard, it can read their inbox notifications even if their inbox session expired long ago.
- Requiring a live inbox session would add nothing. Access policies are installation-wide, so the
  inbox's Access would let this person straight back in. It would also mean a sign-in or a
  periodic reconnect, which requirement 11 rules out.
- **Limit: the person must already be the callee's user.** When the inbox uses `void/auth`, Void
  looks up the person's Better Auth user by lowercased email, the same key `cloudflareAccess()`
  signs in with. If there is no user, Void refuses the call with `person_unknown` before app code
  runs, and the caller gets `AppCallError('person_unknown')`. So the dashboard can only act for
  people who have opened the inbox at least once. It can't create inbox accounts or state for
  people who never chose to use the inbox. An app call never creates a user.
- **No standing delegation.** There is no refresh token and no offline grant. A cron or queue
  handler has no person, so it can only make project-only calls.
- An inbox that doesn't use `void/auth` gets `person.user: null` and the verified identity, and
  decides for itself.

### Live updates

Live updates are project-only calls back. The inbox declares the dashboard in `apps`, and the
dashboard lists the inbox in `callers`:

```ts
// dashboard/void.config.ts, alongside `apps`
callers: {
  inbox: { project: 'inbox', projectOnly: ['POST /api/hooks/inbox'] },
},
```

```ts
// inbox/src/notify.ts
import { app } from 'void/apps';

export async function notificationsChanged(email: string, unread: number) {
  await app('dashboard').fetch('/api/hooks/inbox', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, unread }),
  });
}
```

```ts
// dashboard/routes/api/hooks/inbox.ts
import { defineHandler } from 'void';
import { live } from '../../../src/live';

export const POST = defineHandler(async (c) => {
  const { email, unread } = await c.req.json<{ email: string; unread: number }>();
  await live.publish(`inbox:${email}`, { unread });
  return c.body(null, 204);
});
```

The callback carries a change signal and a count, which fits a project-only call. The dashboard
trusts the email because the call comes from the inbox project, not because the inbox vouches for
a person. The dashboard then pushes the update over its own `void/live` stream.

A subscription, where the dashboard holds a connection open to the inbox, is not in v1. It needs
a long-lived connection between two Workers and a reconnect story, and the callback covers the
need. Cross-project rooms (shared presence) are not in v1 either, but nothing here rules them out:
an app call is a `Request` through a service binding, which can carry a WebSocket upgrade, and a
person-bound upgrade to a callee room would reuse the grant, the allowlist and `getCaller()`. v1
refuses upgrades on app calls with `refused`.

### Local dev and tests

- **Target unset.** In `void dev` an app with no target throws `AppCallError('not_configured')` on
  every call. The app runs standalone and handles the error like any other. A deploy can leave a
  target unset too: `project: process.env.INBOX_PROJECT` with the variable unset is skipped, as
  `undefined` Cloudflare keys already are (`docs/reference/cloudflare-platform-support.md:36-59`).
- **Pointing at another `void dev`.** `VOID_APP_INBOX_URL=http://localhost:5174` sends calls to the
  inbox's dev server over HTTP. The caller's dev server signs each call with a machine-local dev
  key (`~/.void/dev-app-calls.key`, mode 0600, created on first use) in `X-Void-Auth-Dev-App`,
  covering the caller name, person, method, path and a timestamp. The callee's dev server verifies
  it, then applies the same allowlist and `person_unknown` check as production. The person is the
  caller's dev identity, `VOID_DEV_ACCESS_EMAIL`. As with that variable, the dev code is only in
  the dev route module, never in a production build.
- **Tests.** `void/testing` gets a stand-in caller in both harnesses:

  ```ts
  import { createTestApp, createTestEnv } from 'void/testing';

  // In the inbox's tests: through the built Worker, including the allowlist.
  const inbox = await createTestApp();
  const res = await inbox.fetch('/api/notifications', {
    caller: { name: 'dashboard', person: { email: 'person@example.com' } },
  });

  // In the dashboard's tests: a stand-in inbox for app('inbox').
  const env = await createTestEnv({
    apps: { inbox: () => Response.json({ unread: 3 }) },
  });
  await env.run(() => unreadCount('person@example.com'));
  ```

  `createTestApp` sends the caller through the test Worker's existing test-only channel, so it
  exercises the real route check. `createTestEnv().run(fn, { caller })` stubs `getCaller()` like
  `run(fn, { user })` stubs `getUser()`.

### Native Cloudflare deploys

`void deploy --platform cloudflare` gets the same declarations as a service binding with props,
which Workers Free includes:

- The caller's `apps.inbox` becomes
  `services: [{ binding: '__VOID_APP_INBOX', service: 'inbox', entrypoint: 'VoidAppCall', props: { caller: 'dashboard' } }]`,
  where `inbox` is the other app's Worker name.
- The callee's `callers` generates a `VoidAppCall` entrypoint that checks `ctx.props.caller`
  against its list, checks the route, sets the caller and runs the app's `fetch`.
- There is no dispatch to issue grants. The caller's runtime sends the person it signed in itself
  through `cloudflareAccess()`, which verifies the Access token on native deploys, and the callee trusts that Worker for
  it. On one Cloudflare account that is the same trust boundary: whoever can deploy the dashboard
  can deploy the inbox. The native guide says so.
- An app without `apps` or `callers` emits no binding, no entrypoint and no extra code.

Verify in the implementation PR that Wrangler at Void's pinned version accepts `props` on
`services`.

### Failures and timeouts

- The SDK aborts a call after `timeout` (default 10 s) with `AppCallError('timeout')`. A caller can
  also pass its own `signal`.
- Dispatch answers at once with `unavailable` when the target has no deployment or is suspended,
  or when its Worker throws or exceeds its limits. It answers `refused` when the caller or route
  isn't listed.
- `no_person` is thrown in the caller before anything is sent. `not_configured` is thrown without
  a network call.
- Calls work from `waitUntil()`. The grant is request-local and lasts five minutes. Each call is
  one subrequest for the caller.

### Attribution, audit and limits

- `getCaller()` gives the callee the calling project's ID, slug and name, and the person's email
  and `sub`, for its own logs and rate-limit keys.
- Dispatch logs each app call with the caller's project ID, the target, the route, the kind of
  call and the result, in the same place it logs request outcomes. It logs the person's `sub`, not
  their email.
- Rate limits are app code in v1, keyed on `getCaller()`. Platform deploys refuse tenant
  `ratelimits` bindings today (`managed-cloudflare-support.ts:286`), and a Void rate-limit helper
  is a wider question than app calls. The caller's plan subrequest limits and the callee's plan
  CPU limits still apply.

### Revocation and rotation

- Removing a project from `callers` and deploying stops its calls when the deployment goes live:
  the cutover writes `appCallers`, and dispatch reads it with the same 60-second routing cache as
  every other routing change. There is no secret to rotate.
- Deleting or suspending the calling project stops its Worker, and with it the calls.
- No secret lives in either app. The grant key is platform-held, and a grant expires in five
  minutes. Changing the grant key (a new `v2` key name) only breaks grants issued in the last five
  minutes.
- Nobody has anything to do: no Access prompt, no reconnect, no token in either app's secrets.

## Requirements

| #   | Requirement                         | Where                                                                                                       |
| --- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 1   | Calling project comes from Void     | Binding props set by the API ([how a call travels](#how-a-call-travels), step 3); checked against `callers` |
| 2   | Person-bound and project-only calls | [The person grant](#the-person-grant); `person` and `projectOnly` lists; `getCaller().person`               |
| 3   | After the person's session ends     | [After the person's session ends](#after-the-persons-session-ends)                                          |
| 5   | Who may call what, default none     | [Who may call what](#who-may-call-what)                                                                     |
| 6   | Plain `Request` and `Response`      | [What an app author writes](#what-an-app-author-writes)                                                     |
| 7   | Live updates                        | [Live updates](#live-updates): callbacks now, rooms not ruled out                                           |
| 8   | Attribution, audit and limits       | [Attribution, audit and limits](#attribution-audit-and-limits); rate limiting is app code                   |
| 9   | Local dev and tests                 | [Local dev and tests](#local-dev-and-tests)                                                                 |
| 10  | Fast failure                        | [Failures and timeouts](#failures-and-timeouts)                                                             |
| 11  | Nothing for people to do            | No sign-in, no reconnect, no secrets                                                                        |
| 12  | Revocation and rotation             | [Revocation and rotation](#revocation-and-rotation)                                                         |

Requirement 4 (acting as the project) is folded into 2 as project-only calls.

## Decisions to approve

1. **Platform-routed calls through a dispatch entrypoint**, not HTTPS through the edge. Calls
   never meet Access, need no policy change, and reach the callee's current deployment.
2. **A person-bound call needs a live, Access-verified request at the caller, not a session at the
   callee.** Limits: a five-minute grant, the person must already be the callee's user (refused
   with `person_unknown`), no chaining, and no offline delegation. v1 has no option to accept
   unknown people. One can be added if an app needs it.
3. **The API:** `apps` and `callers` in `void.config.ts`, `person` and `projectOnly` route lists,
   `app(name).fetch(input, { person: true })` from `void/apps`, and `getCaller()` from `void`.
   `getUser()` stays `null` on app calls.
4. **Rate limiting is app code in v1**, with keys from `getCaller()`. No platform ceiling per
   caller.
5. **Native deploys** use a service binding with props, and the callee trusts the caller's Worker
   for the person, because one account is one trust boundary.
6. **Live updates are callbacks in v1.** Subscriptions and cross-project rooms come later, on the
   same path.

## Known gaps

- **Person-bound calls need an Access identity at the caller.** That means a protected project
  today. A caller that signs people in another way, such as GitHub through Better Auth, can only
  make project-only calls, because Void hasn't verified that person.
- **Durable Objects.** A room or other Durable Object in the caller can make project-only calls.
  It has no grant, because dispatch issues grants on requests, not on Durable Object messages.
- **Framework Workers.** Astro and TanStack Start Workers are not supported as callers or callees
  in v1. Both sides need Void's runtime for the grant and the route check.
- **Renaming the callee.** The caller's binding names the callee by slug and ID. After the callee
  is renamed, calls fail closed with `unavailable` until the caller redeploys.
- **Who can read the grant key.** Anyone with KV read on the platform account can read
  `__void:person-grant-key:v1`, as they can the usage signing key and proxy tokens today (0102).
- **Per-project Access policies.** Requirement 3's reasoning relies on installation-wide policies.
  If projects ever get their own policies, dispatch must also check the callee's policy before it
  delivers a person-bound call.

## Details

- **Size:** medium. It covers the `AppCallDispatcher` entrypoint and grant in dispatch, binding
  injection and `appCallers` in the API, the `void/apps` client, `getCaller()` and the route check
  in the runtime, the native binding and entrypoint, the dev transport, and the test harness
  options.
- **Rollout:** one release. Nothing changes for an app without `apps` or `callers`. Dispatch issues
  grants only for projects that declare `apps`, and delivers app calls only to deployments that
  list the caller. A downgraded platform loses the entrypoint, so calls fail with `unavailable`
  until the platform is upgraded again.
- **Tests:** go through a generated Worker on both sides. Test that an unlisted project, an
  unlisted route, a project-only call to a `person` route, an expired grant, another project's
  grant and an unknown person are each refused before app code runs. Test that a browser request
  carrying `X-Void-Auth-Person` or `Void-Caller-*` gets neither through. Test that a native deploy
  without the feature emits no binding.
- **Docs:** a new guide, "Calling another app", for both sides, dev and tests. Add the
  `apps`/`callers` reference, and a section in the Zero Trust guide that sends machine callers here
  instead of a public project.
- **Headers:** `Void-Caller-*` and `Void-App-Error` are asserted (`Void-`) headers, and
  `X-Void-Auth-Person` and `X-Void-Auth-Dev-App` are credentials (`X-Void-Auth-`), registered as in
  the headers record.

## Ideas we're not building

<details>
<summary>Browser cross-origin calls, edge HTTPS, service tokens, and other options</summary>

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
- **Project-only calls with the person in a header the caller sets.** This is the gap requirement 2
  closes. The callee would have to trust every caller with every person.
- **Asymmetric signed assertions with published keys** (a JWKS). They are only needed when
  someone outside dispatch verifies. Here dispatch both issues and checks, so an HMAC is enough,
  with no keyring, rotation schedule or verification endpoint.
- **The proxy as the hop.** Every Worker already has `__VOID_PROXY`, and its `dispatchToWorker`
  calls a project's Worker (`platform/packages/proxy/src/dispatch.ts:77-146`). But it resolves the
  Worker through a PostgreSQL lookup in the API on every call, and posts to `/__void/*` handlers.
  Dispatch already has routing, limits, Access identity and header stripping.
- **The outbound Worker.** It sees every `fetch()`, but it gets no parameters naming the project,
  blocks `connect()`, skips Durable Objects, and is off by default.
- **Direct service bindings between tenant Workers.** Script names change with every deployment
  (`user-<project>-dpl_<id>`), so a binding would pin an old deployment and skip plan limits and
  suspension.
- **Live subscriptions in v1.** A long-lived connection from the dashboard to the inbox needs
  reconnects and per-person fan-out. Callbacks cover the need. See [Live updates](#live-updates).
- **Standing (offline) delegation**, such as refresh tokens that let the dashboard act for a person
  from a cron. It turns a five-minute, request-bound grant into a long-lived credential. Nothing
  in the requirements needs it.

</details>

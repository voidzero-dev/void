---
title: App-to-app calls with identity
status: proposed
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
  (`packages/void/src/runtime/auth/dispatch-access.ts:66-101`).
- **What dispatch strips today.** Only client-sent `Void-Access-*` (`access.ts:95-108`) and
  `X-Void-Original-URL`, and only in the rebuild at `index.ts:966-980`. Every other header reaches
  the project Worker unchanged. The proposed headers record
  ([#1292](https://github.com/voidzero-dev/void/pull/1292)) would strip all `Void-*` and
  `X-Void-Auth-*` headers. This design does not depend on it landing (see
  [Headers dispatch owns](#headers-dispatch-owns)).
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
own incoming request. It runs the same request checks as public traffic, then calls the callee's
current deployment directly, never through the public hostname, and tells it who is calling in
`Void-Caller-*` headers.

### What an app author writes

The dashboard (caller):

```ts
// dashboard/void.config.ts
import { defineConfig } from 'void/config';

export default defineConfig({
  apps: {
    inbox: { project: 'inbox-prod' },
  },
});
```

The key, `inbox`, is the name the dashboard's code uses: it becomes the property `apps.inbox`.
`project` is the platform project it calls, here `inbox-prod`. Neither is a hostname.

```ts
// dashboard/routes/api/inbox.ts
import { defineHandler } from 'void';
import { apps } from 'void/apps';

// Person-bound: the inbox sees the person who made this request.
export const GET = defineHandler(async (c) => {
  const res = await apps.inbox.fetch('/api/notifications', { person: true });
  return c.json(await res.json());
});

// Person-bound, with a body.
export const POST = defineHandler(async (c) => {
  const { id } = await c.req.json<{ id: string }>();
  await apps.inbox.fetch(`/api/notifications/${id}/read`, { method: 'POST', person: true });
  return c.body(null, 204);
});
```

```ts
// dashboard/routes/api/badge.ts: the person's own unread count is per-person data, so it is
// person-bound too. A short signal keeps a slow inbox off the page's critical path.
import { defineHandler } from 'void';
import { apps } from 'void/apps';

export const GET = defineHandler(async (c) => {
  const res = await apps.inbox.fetch('/api/notifications/count', {
    person: true,
    signal: AbortSignal.timeout(1000),
  });
  return c.json(await res.json<{ unread: number }>());
});
```

The inbox (callee):

```ts
// inbox/void.config.ts
import { defineConfig } from 'void/config';

export default defineConfig({
  callers: {
    dashboard: {
      project: 'dashboard-prod',
      person: [
        'GET /api/notifications',
        'GET /api/notifications/count',
        'POST /api/notifications/:id/read',
        'GET /api/presence',
      ],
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
// Generated from the caller's `apps` config: one property per key, so a typo fails type checking.
// For `apps: { inbox: { project: 'inbox-prod' } }`, AppName is 'inbox'.
export const apps: { readonly [K in AppName]: AppClient };
export interface AppClient {
  fetch(input: string | Request, init?: AppRequestInit): Promise<Response>;
}
export interface AppRequestInit extends RequestInit {
  /** Carry the person from the current request. Throws `no_person` when there is none. */
  person?: boolean;
  // `signal` comes from RequestInit. Without one, the call aborts after 5 seconds.
}
export class AppCallError extends Error {
  readonly code: 'not_configured' | 'no_person' | 'refused' | 'unavailable' | 'timeout';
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
  /**
   * The callee's own Better Auth user for this email, when the app uses `void/auth`.
   * `null` without `void/auth`, or on a route that accepts unknown people.
   */
  user: User | null;
}
```

`AccessIdentity` is the type `getAccessIdentity()` already returns (`email`, `name`, `sub`), so a
person-bound call carries the same identity the inbox would get from that person's browser.
`getUser()` stays `null` on app calls. A Better Auth session has a cookie, a sign-out and a
refresh, none of which apply to an app call, and keeping it `null` means a route only serves an
app when it reads `getCaller()`.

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
2. **The dashboard calls `apps.inbox.fetch(...)`.** The SDK sends the request to the
   `__VOID_APP_INBOX` binding. With `person: true` it attaches the grant. Without it, the call is
   project-only. It also attaches the current call depth (see [loops](#limits-and-loops)).
3. **The binding is a service binding to a new dispatch entrypoint, `AppCallDispatcher`.** The API
   injects one per declared app when it deploys the dashboard's production deployment, like the
   proxy bindings:
   `{ type: 'service', name: '__VOID_APP_INBOX', service: dispatch, entrypoint: 'AppCallDispatcher', props: { caller: dashboardId, target: { projectId: inboxId, slug: 'inbox-prod' } } }`.
   The deploy resolves `project: 'inbox-prod'` to the project's ID, so a slug that is later deleted and
   taken by another project fails closed instead of reaching the new owner.
4. **Dispatch checks the call** in the same order as public traffic, and answers any failure
   itself, so the inbox Worker never runs:
   - maintenance or platform disabled: `unavailable`;
   - the caller's owner suspended (`project-suspended:<caller>`): `refused`;
   - `ROUTING.get(target.slug)` missing, or its `projectId` not `target.projectId`: `unavailable`;
   - the inbox's `routing.suspended`: `unavailable`;
   - the caller not in the inbox's `appCallers`, or the method and path not listed for it, or a
     project-only call to a `person` route: `refused`;
   - a grant that fails its MAC, is expired, or names another project: `no_person`;
   - depth past the limit: `refused`.
5. **Dispatch calls the inbox.** It applies the [header rule](#headers-dispatch-owns) to the
   caller's request, and also drops `Cookie` and `Cf-Access-*`, so nothing the dashboard sends can
   look like a browser session or an Access login. It sets `Void-Caller-Target` (the inbox's
   project ID), `Void-Caller-Project`, `Void-Caller-Name` (the key from `callers`),
   `Void-Caller-Depth`, `Void-Caller-Route` (the matched pattern) and, for a person-bound call,
   `Void-Caller-Email`, `-Sub` and `-Name`. It rewrites the URL to the inbox's own host, then calls
   `getWorker` with the inbox's routing entry, so the call gets the inbox's current deployment and
   plan limits.
6. **The inbox's runtime** trusts `Void-Caller-*` only on a Worker with the platform binding that
   says dispatch sets them, and only when `Void-Caller-Target` matches `__PROJECT_ID`, as
   `getAccessIdentity()` does for `Void-Access-*`. For a person-bound call to an app that uses
   `void/auth`, it looks up the person's user by email before auth middleware and app code. If
   there is none and the matched route doesn't accept unknown people, it answers 403 with
   `{ "error": "person_unknown" }` (see [after the session ends](#after-the-persons-session-ends)).
   `getCaller()` then returns the caller.
7. **The response goes back** through dispatch. Dispatch deletes any `Void-*` header the inbox
   set, including `Void-App-Error`, and meters the call. It sets `Void-App-Error` only on answers
   it produced itself in step 4, or when the inbox Worker threw or exceeded its limits
   (`unavailable`). The SDK turns a response with `Void-App-Error` into an `AppCallError` and
   returns every other response, whatever its status, as the inbox's own. A `person_unknown` 403 is
   the inbox's response, because only the inbox's runtime can see its users.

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
its own headers, and strips `Void-*` from the callee's response. Dispatch then adds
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
- **Long requests.** A person-bound call made more than 60 seconds into a request gets
  `no_person`. The SDK reads `exp` from the grant and throws before sending, and dispatch refuses
  an expired grant anyway. An SSE stream or WebSocket that lives longer can't act for the person
  later. The pattern for live data: the callee sends a project-only change signal (see
  [live updates](#live-updates)), the caller pushes it to the client, and the client refetches
  through a normal request, which carries a fresh grant.

Why it doesn't repeat 0102's replay problem. 0102's problem was an Access token that every
protected project accepted, reaching project code. Here:

- **Another project can't use a leaked grant.** Its calls carry its own project in the props, and
  the grant names the dashboard.
- **A browser can't use it.** A browser can't reach `AppCallDispatcher`: it is a named entrypoint
  with no route, like `PreviewDispatcher`. A grant sent to a public hostname is stripped.
- **The callee can't pass it on.** It receives plain headers, not the grant, and gets no grant of
  its own for an app call. Calls can't be chained: the inbox can't call a third app on behalf of
  the person from a dashboard call. Person-bound calls start only from a request the person made.
- **Lifetime.** The dashboard can't mint a grant for someone who isn't using it right now.

The remaining risk: for 60 seconds, the caller can use the grant at any callee that lists it, on
any route listed under `person`, for that person. That is the delegation each callee opted into.

The person is optional per call (`person: true`) rather than automatic, so a person's identity
only reaches another app where the caller's code asks for it. A missing `person: true` fails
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
- Dispatch only delivers app calls to a callee whose current deployment lists the caller and the
  route. A Worker built before this feature, or one that doesn't declare `callers`, never receives
  a request that skipped Access.

### Who may call what

- **Default: none.** A project with no `callers` accepts no app calls.
- **Checked in dispatch, before the callee runs.** The callee's deploy resolves each
  `callers.*.project` to a project ID. At cutover the API writes the lists into the callee's
  routing entry as a new field,
  `appCallers: { [projectId]: { name, person: AppRoute[], projectOnly: AppRoute[] } }`. Dispatch
  refuses an unlisted project, an unlisted route, and a project-only call to a `person` route.
  The matcher lives in `packages/edge`, so the native entrypoint and the dev server run the same
  code.
- **Patterns** use Void's route syntax (`:param`, a trailing `*`) with a method, matched on the
  decoded path as dispatch decodes `/__void/` (`dispatch/src/index.ts:828-844`). A route may be in
  both lists, and then `getCaller().person` tells the two apart.
- **A deploy that names an unknown project fails** and says which project to deploy first. Two
  apps that call each other need one extra deploy of the first.

**The rule for project-only routes:** a `projectOnly` route must not key on a person the caller
supplies. A project-only route that takes an email trusts the caller with every person, which is
the gap this record closes. Keep project-only routes to signals and counts that aren't per person
(a feed import, a total across all users), never content and never a write on someone's behalf.
The person's own count is per-person data, so it is a `person` route, as in the example above.

One accepted trade-off: a change-signal callback may name a person, such as "person X's
notifications changed" or "person X's presence changed". It carries no content and only prompts
the receiver to refetch with a fresh grant. The guide states the rule and this exception.

### After the person's session ends

Decision: **a person-bound call needs a live person at the caller, not a live session at the
callee.**

- The grant exists only while the person is using the dashboard: dispatch issues it on a request
  whose Access token it just verified, and it lasts 60 seconds. When the person opens the
  dashboard, it can read their inbox notifications even if their inbox session expired long ago.
- Requiring a live inbox session would add nothing. Access policies are installation-wide, so the
  inbox's Access would let this person straight back in. It would also mean a sign-in or a
  periodic reconnect, which requirement 10 rules out.
- **Limit: by default the person must already be the callee's user.** When the inbox uses
  `void/auth`, Void looks up the person's Better Auth user by lowercased email, the same key
  `cloudflareAccess()` signs in with. If there is none, the inbox's runtime answers 403
  `person_unknown` before app code runs. So the dashboard can only act for people who have opened
  the inbox at least once. An app call never creates a user or a session.
- **Opt-in for people the callee hasn't met** (a [decision to approve](#decisions-to-approve)). A
  feedback app accepts reports from another app's users, and many of them have never opened it. A
  route can opt in:

  ```ts
  callers: {
    dashboard: {
      project: 'dashboard-prod',
      person: [{ route: 'POST /api/feedback/:app', unknown: 'allow' }],
    },
  },
  ```

  `getCaller().person` then has the verified email, name and `sub`, with `user: null`, and no
  account or session is created. The privacy cost: the callee learns the verified identity of
  someone who never used it. The default stays refuse.

- **No standing delegation.** There is no refresh token and no offline grant. A cron or queue
  handler has no person, so it can only make project-only calls.
- An inbox that doesn't use `void/auth` gets `person.user: null` and the verified identity, and
  decides for itself.

### Live updates

Live updates are project-only change signals. The inbox declares the dashboard in `apps`, and the
dashboard lists the inbox in `callers`:

```ts
// inbox/void.config.ts, alongside `callers`
apps: {
  dashboard: { project: 'dashboard-prod' },
},
```

```ts
// dashboard/void.config.ts, alongside `apps`
callers: {
  inbox: { project: 'inbox-prod', projectOnly: ['POST /api/hooks/inbox'] },
},
```

```ts
// inbox/src/notify.ts
import { apps } from 'void/apps';

export async function notificationsChanged(email: string) {
  await apps.dashboard.fetch('/api/hooks/inbox', {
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

export const POST = defineHandler(async (c) => {
  const { email } = await c.req.json<{ email: string }>();
  await live.publish(`inbox:${email}`, { changed: true });
  return c.body(null, 204);
});
```

The callback names a person and carries nothing else. That is the stated exception to the
project-only rule. The dashboard pushes the signal over its own `void/live` stream. Its client
then refetches `/api/inbox`, a normal request that carries a fresh grant and makes a person-bound
call for the content.

A subscription, where the dashboard holds a connection open to the inbox, is not in v1. It needs
a long-lived connection between two Workers and a reconnect story. A grant would also expire under
it, and the callback covers the need. Cross-project rooms (shared presence) are not in v1 either,
but nothing here rules them out. An app call is a `Request` through a service binding, which can
carry a WebSocket upgrade. A person-bound upgrade to a callee room would reuse the allowlist and
`getCaller()`, with the person fixed when the connection opens, as rooms already fix
`onConnect`'s user. v1 refuses upgrades on app calls with `refused`.

### Local dev and tests

- **Target unset.** In `void dev` an app with no target throws `AppCallError('not_configured')` on
  every call. The app runs standalone and handles the error like any other. A deploy can leave a
  target unset too: `project: process.env.INBOX_PROJECT` with the variable unset is skipped, as
  `undefined` Cloudflare keys already are (`docs/reference/cloudflare-platform-support.md:36-59`).
- **Pointing at another `void dev`.** `VOID_APP_INBOX_URL=http://localhost:5174` sends calls to the
  inbox's dev server over HTTP, with `Void-Caller-*` headers set by the caller's dev server. The
  person is the caller's dev identity, `VOID_DEV_ACCESS_EMAIL`. The callee's dev server accepts
  those headers, then applies the same matcher and `person_unknown` check as production. There is
  no dev credential. The dev person is a free-form variable, so a key would protect nothing. A
  browser can't send these headers cross-origin without a preflight that the dev server doesn't
  answer. As with `VOID_DEV_ACCESS_EMAIL`, this code is only in the dev route module, never in a
  production build.
- **Tests.** `void/testing` gets a stand-in caller in both harnesses:

  ```ts
  import { createTestApp, createTestEnv } from 'void/testing';

  // In the inbox's tests: through the built Worker, including the route check.
  const inbox = await createTestApp();
  const res = await inbox.fetch('/api/notifications', {
    caller: { name: 'dashboard', person: { email: 'person@example.com' } },
  });

  // In the dashboard's tests: a stand-in inbox for apps.inbox.
  const env = await createTestEnv({
    apps: { inbox: () => Response.json({ unread: 3 }) },
  });
  ```

  `createTestApp` sends the caller through the test Worker's existing test-only channel, so it
  exercises the real matcher. `createTestEnv().run(fn, { caller })` stubs `getCaller()` like
  `run(fn, { user })` stubs `getUser()`.

### Native Cloudflare deploys

`void deploy --platform cloudflare` gets the same declarations as a service binding with props,
which Workers Free includes:

- The caller's `apps.inbox` becomes
  `services: [{ binding: '__VOID_APP_INBOX', service: 'inbox-prod', entrypoint: 'VoidAppCall', props: { caller: 'dashboard-prod' } }]`,
  where `inbox-prod` is the other app's Worker name.
- The callee's `callers` generates a `VoidAppCall` entrypoint that checks `ctx.props.caller` and
  the route with the shared matcher, sets the caller and runs the app's `fetch`.
- There is no dispatch, so no grant. The caller's runtime sends the person it signed in itself
  through `cloudflareAccess()`, which verifies the Access token on native deploys.
- **On native deploys, requirements 1 and 2 hold only as far as you trust every Worker on the
  account.** The `props` are set by the caller's own Wrangler config, so any Worker on the account
  can claim to be any caller, and claim any person. Whoever can deploy one Worker there can deploy
  them all. The native guide says this outright.
- An app without `apps` or `callers` emits no binding, no entrypoint and no extra code.

### Failures and timeouts

- Without a `signal`, the SDK aborts a call after 5 seconds with `AppCallError('timeout')`. A
  `signal` replaces the default. The guide recommends a short `AbortSignal.timeout()` for calls on
  a page's critical path, such as rendering or a data read, so a slow callee degrades one part of
  the page instead of the whole request.
- Dispatch answers `unavailable` at once when the platform is in maintenance, the target has no
  deployment or is suspended, or its Worker throws or exceeds its limits. It answers `refused`
  when the caller or route isn't listed.
- `no_person` is thrown in the caller before anything is sent when there is no grant or it has
  expired. `not_configured` is thrown without a network call.
- Calls work from `waitUntil()`, inside the 60-second grant for person-bound calls. Each call is
  one subrequest for the caller.

### Attribution, audit and limits

- `getCaller()` gives the callee the calling project's ID, slug and name, and the person's email
  and `sub`, for its own logs and rate-limit keys.
- Dispatch logs each app call with the caller's project ID, the target, the matched route, the
  kind of call and the result, in the same place it logs request outcomes. It logs the person's
  `sub`, not their email.
- Rate limits are app code in v1, keyed on `getCaller()`. Platform deploys refuse tenant
  `ratelimits` bindings today (`managed-cloudflare-support.ts:286`), and a Void rate-limit helper
  is a wider question than app calls.

### Limits and loops

- **Metering.** An app call is metered as a request to the callee, through the same `meter` as
  public traffic, with a new request type `app` beside `api`, `static`, `ssr`, `isr` and
  `websocket` (`dispatch/src/metering.ts:5`). It counts against the callee's plan request limits,
  and reaching them sets `routing.suspended` like any other traffic. The caller's plan subrequest
  limits and the callee's CPU limits still apply.
- **Loops.** Project-only callbacks between two apps can recurse: the inbox signals the dashboard,
  whose hook calls the inbox, which signals again. Dispatch owns a depth counter. It sets
  `Void-Caller-Depth` on each delivered call (1 for a call from a browser request, cron or queue).
  The callee's runtime takes it before app code and the SDK sends it on every app call made in
  that request. Dispatch refuses a call past depth 4 with `refused`. A caller can drop the counter
  only by bypassing the SDK. That protects against accidental loops, not deliberate ones, and
  metering bounds a deliberate loop like any other traffic. Workers' own limit on nested
  subrequests is [open](#open-questions).

### Revocation and rotation

- Removing a project from `callers` and deploying stops its calls when the deployment goes live:
  the cutover writes `appCallers`, and dispatch reads it with the same 60-second routing cache as
  every other routing change. There is no secret to rotate.
- Suspending or deleting the calling project stops its calls: dispatch checks its owner's
  suspension, and a deleted project's Worker no longer runs.
- No secret lives in either app. The grant key is platform-held, and a grant expires in 60
  seconds. Changing the grant key (a new `v2` key name) only breaks grants issued in the last
  minute.
- Nobody has anything to do: no Access prompt, no reconnect, no token in either app's secrets.

## Requirements

| #   | Requirement                         | Where                                                                                                         |
| --- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| 1   | Calling project comes from Void     | Binding props set by the API ([how a call travels](#how-a-call-travels), step 3); native caveat below         |
| 2   | Person-bound and project-only calls | [The person grant](#the-person-grant); `person` and `projectOnly` lists; the project-only rule; `getCaller()` |
| 3   | After the person's session ends     | [After the person's session ends](#after-the-persons-session-ends)                                            |
| 4   | Who may call what, default none     | [Who may call what](#who-may-call-what), checked in dispatch                                                  |
| 5   | Plain `Request` and `Response`      | [What an app author writes](#what-an-app-author-writes); 25 MB streaming is [open](#open-questions)           |
| 6   | Live updates                        | [Live updates](#live-updates): change signals now, rooms not ruled out                                        |
| 7   | Attribution, audit and limits       | [Attribution](#attribution-audit-and-limits); rate limiting is app code                                       |
| 8   | Local dev and tests                 | [Local dev and tests](#local-dev-and-tests)                                                                   |
| 9   | Fast failure                        | [Failures and timeouts](#failures-and-timeouts)                                                               |
| 10  | Nothing for people to do            | No sign-in, no reconnect, no secrets                                                                          |
| 11  | Revocation and rotation             | [Revocation and rotation](#revocation-and-rotation)                                                           |

On native deploys, requirements 1 and 2 hold only as far as every Worker on the account is
trusted (see [native deploys](#native-cloudflare-deploys)).

## Decisions to approve

1. **Platform-routed calls through a dispatch entrypoint**, not HTTPS through the edge. Calls
   never meet Access, need no policy change, and reach the callee's current deployment.
2. **A person-bound call needs a live, Access-verified request at the caller, not a session at the
   callee.** The grant lasts 60 seconds. Calls can't be chained, and there's no offline delegation.
   Previews get no app bindings and no grants.
3. **A verified person who isn't yet the callee's user.** Recommendation: refuse by default with
   `person_unknown`, and allow a route to opt in with `{ route, unknown: 'allow' }`.
   `getCaller().person` then has `user: null` with the verified email, and no account or session
   is created. The cost is privacy: the callee learns the verified identity of someone who never
   used it.
4. **The API:** `apps` and `callers` in `void.config.ts`, `person` and `projectOnly` route lists,
   `apps.inbox.fetch(input, { person: true })` from `void/apps`, `getCaller()` from `void`, and a
   5-second default timeout replaced by any `signal`. `getUser()` stays `null` on app calls.
   `apps` is a typed object that mirrors `apps: { inbox }` in `void.config.ts`, so where the name
   comes from is visible at a glance.
5. **Project-only routes never key on a person the caller supplies.** The one exception is a
   change signal that names a person and carries no content.
6. **Platform state:** a new `appCallers` field in `RoutingEntry`, written at cutover, and a new
   ROUTING key `__void:person-grant-key:v1` derived from `JWT_SECRET` like the usage signing key.
7. **Metering and loops:** an app call is metered as an `app` request to the callee and honours
   maintenance, platform-disabled, suspension and the callee's request limits. Dispatch refuses
   calls past depth 4.
8. **Rate limiting is app code in v1**, with keys from `getCaller()`. No platform ceiling per
   caller.
9. **Native deploys** use a service binding with props. There, requirements 1 and 2 hold only as
   far as you trust every Worker on the account.
10. **Live updates are change signals in v1.** Subscriptions and cross-project rooms come later, on
    the same path.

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

- **Person-bound calls need an Access identity at the caller.** That means a protected project
  today. A caller that signs people in another way, such as GitHub through Better Auth, can only
  make project-only calls, because Void hasn't verified that person.
- **Durable Objects.** A room or other Durable Object in the caller can make project-only calls.
  It has no grant, because dispatch issues grants on requests, not on Durable Object messages.
- **Framework Workers.** Astro and TanStack Start Workers are not supported as callers or callees
  in v1. Both sides need Void's runtime for the grant, the depth counter and `getCaller()`.
- **Renaming the callee.** The caller's binding names the callee by slug and ID. After the callee
  is renamed, calls fail closed with `unavailable` until the caller redeploys.
- **Who can read the grant key.** Anyone with KV read on the platform account can read
  `__void:person-grant-key:v1`, as they can the usage signing key and proxy tokens today (0102).
- **Per-project Access policies.** Requirement 3's reasoning relies on installation-wide policies.
  If projects ever get their own policies, dispatch must also check the callee's policy before it
  delivers a person-bound call.

## Details

- **Size:** medium. It covers the strip, the `AppCallDispatcher` entrypoint, grants, metering and
  depth in dispatch; binding injection and `appCallers` in the API; the shared matcher in
  `packages/edge`; the `void/apps` client, `getCaller()` and the person lookup in the runtime; the
  native binding and entrypoint; the dev transport; and the test harness options.
- **Rollout:** one release. Nothing changes for an app without `apps` or `callers`. Dispatch issues
  grants only for production routes of projects that declare `apps`, and delivers app calls only
  to deployments that list the caller. A downgraded platform loses the entrypoint, so calls fail
  with `unavailable` until the platform is upgraded again.
- **Tests,** through a generated Worker on both sides:
  - refused before the callee runs: an unlisted project, an unlisted route, a project-only call to
    a `person` route, a suspended caller owner, a suspended callee, and depth past the limit;
  - `no_person`: no grant, an expired grant, and another project's grant;
  - `person_unknown` for a person with no user, and `user: null` on an `unknown: 'allow'` route;
  - the strip: a request with client-sent `Void-Caller-*`, `Void-App-Error`, `X-Void-Auth-Person`
    or another `X-Void-Auth-*` header reaches no project Worker with them. Covered on the public
    path, through `PreviewDispatcher`, and through the API's preview serving;
  - a callee that sets `Void-App-Error` doesn't produce an `AppCallError` in the caller;
  - previews: a preview deployment has no `__VOID_APP_*` binding, and a preview route request gets
    no grant;
  - an app call is metered as an `app` request to the callee;
  - a 25 MB multipart upload and a 25 MB binary response pass through unchanged;
  - a native deploy without the feature emits no binding.
- **Docs:** a new guide, "Calling another app", for both sides, dev and tests. It covers the
  project-only rule and its change-signal exception, the refetch pattern, short signals on the
  critical path, and the native trust caveat. Add the `apps`/`callers` reference, and a section in
  the Zero Trust guide that sends machine callers here instead of a public project.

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
- **Project-only calls with the person in a header or parameter the caller sets.** This is the gap
  requirement 2 closes. The callee would have to trust every caller with every person.
- **Asymmetric signed assertions with published keys** (a JWKS). They are only needed when
  someone outside dispatch verifies. Here dispatch both issues and checks, so an HMAC is enough,
  with no keyring, rotation schedule or verification endpoint.
- **A five-minute grant.** It was sized for `waitUntil()`, but Workers end that work about 30
  seconds after the response, so a longer grant only widens what a caller can do with it.
- **Route checks in the callee's runtime only.** That would run the callee's Worker for every
  refused call. It would also let the callee's own code fake a refusal, so dispatch couldn't own
  `Void-App-Error`.
- **A dev credential between dev servers.** The dev person is a free-form environment variable,
  so a machine key would protect nothing.
- **`app(name)`, a function that takes the app name as a string.** The string reads like a
  hostname or a project name, and hides the link to the `apps` key in `void.config.ts`. A typed
  `apps` object shows that link.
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

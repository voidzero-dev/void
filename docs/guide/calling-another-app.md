---
description: 'Call another Void app from your server code, for the person using your app or as the app alone, without public endpoints, tokens or CORS.'
outline: deep
---

# Calling Another App

One Void app can call another app's routes with `callApp()`. The platform checks which app is calling, and the call carries the person using your app when Void verified who they are. Neither app stores a secret, and the call never goes through the public hostname, so it works between projects behind [Zero Trust](./platform/administration/zero-trust.md).

This guide follows one example: a dashboard shows the unread count from an inbox app.

## Let the Inbox Accept Calls

The app being called lists who may call it in `callers`. Each key is the name the app's routes use, and each value is the platform project allowed to call:

```ts [inbox/void.config.ts]
import { defineConfig } from 'void/config';

export default defineConfig({
  callers: { dashboard: 'dashboard-prod' },
});
```

Then each route file that takes calls lists the callers in `allowApps`. It covers every method the file exports:

```ts [inbox/routes/api/notifications/count.ts]
import { defineHandler, getAccessIdentity } from 'void';
import type { AllowApps } from 'void';
import { countUnread } from '../../../src/notifications';

export const allowApps: AllowApps = ['dashboard'];

export const GET = defineHandler(async (c) => {
  const person = getAccessIdentity(c.req.raw);
  if (!person) {
    return c.json({ error: 'sign in' }, 401);
  }
  return c.json({ unread: await countUnread(person.email) });
});
```

A project with no `callers`, and a route file with no `allowApps`, accept no calls. The platform refuses a call from anyone else before the inbox's code runs.

The inbox decides which route a call may run. Before any handler or middleware of yours runs, the inbox checks the route its own router matched for that path and method, and runs the call only when that route file's `allowApps` names the caller. `allowApps` in `routes/api/items/[id].ts` doesn't open `routes/api/items/archived.ts`, which answers `/api/items/archived` first, and `allowApps` in `routes/[...path].ts` doesn't open `routes/files/[...].ts`, which also answers `/files`. Better Auth's `/api/auth/*`, Void's own `/__void/*` endpoints and pages never take calls, even where a route file with `allowApps` would match the same path.

On Void Cloud the platform also checks the call before the inbox runs. Whichever check refuses it, `callApp()` throws `AppCallError` with the code `refused`, on Void Cloud, on a native Cloudflare deploy, on the dev server and in `createTestApp()`.

Rewrites, redirects and fallbacks from `routing` in `void.config.ts` don't apply to a call, so the route that's checked is the one that runs. A `c.rewrite()` in a handler that took the call is the inbox's own decision, so the route it rewrites to runs the call even without `allowApps`.

`getAccessIdentity()` returns the person the call is for, verified by Void exactly as on that person's own visit, or `null` on a call made by the app alone. Annotating `allowApps` with `AllowApps` makes a name that isn't in `callers` a type error, because `void prepare` and the dev server generate the names from your config.

## Call the Inbox From the Dashboard

The calling app declares the apps it calls in `apps`:

```ts [dashboard/void.config.ts]
import { defineConfig } from 'void/config';

export default defineConfig({
  apps: { inbox: { project: 'inbox-prod' } },
});
```

Both projects must exist before either app deploys. A deploy whose `callers` or `apps` names a project the platform doesn't have fails with `app_call_project_not_found`. To create a project without deploying it, run `void project link` in its app's directory and choose **Create new project**. Two apps that name each other can then both deploy.

Then call it by name from any server code:

```ts [dashboard/routes/api/badge.ts]
import { defineHandler } from 'void';
import { callApp } from 'void/apps';

export const GET = defineHandler(async (c) => {
  const res = await callApp('inbox', '/api/notifications/count');
  const { unread }: { unread: number } = await res.json();
  return c.json({ unread });
});
```

`callApp(name, input, init?)` takes a path or a `Request`, and returns the inbox's own `Response`, whatever its status. JSON, form data with files, binary and streamed bodies pass through as they are.

## Who the Call Is For

There's no flag to set. When the dashboard's request comes from a person Void verified through Cloudflare Access, every call made while handling it is for that person. Otherwise the call goes as the dashboard alone, and the inbox sees `getAccessIdentity()` return `null`. That's the case for:

- crons, queues, Workflows and rooms or other Durable Objects;
- calls made 60 seconds or more after the person's request began, such as late `waitUntil()` work or a response that's still streaming;
- a dashboard that signs people in some other way, such as GitHub through Better Auth;
- in an app that uses `void/auth`, a `POST` or other write, or a WebSocket connection, from another origin that isn't in [`trustedOrigins`](./auth.md#customization);
- a request that is itself a call from another app. Calls for a person don't chain: if the inbox calls a third app while it handles the dashboard's call, that call goes as the inbox alone.

The 60 seconds are the same on a Void platform, on [native Cloudflare](#native-cloudflare) and on the dev server. When work for a person takes longer, split it up and have the page send a new request for each part. Every request from the person starts a new 60 seconds.

A call for a person only needs the person to be using the dashboard right now. They don't need a session in the inbox, and they never see a sign-in prompt for it.

## Which App Called

`getCaller()` returns the calling app's name from your `callers`, or `null` on a browser request, cron or queue. Use it for logs and rate limits:

```ts [inbox/routes/api/notifications/count.ts]
import { defineHandler, getCaller } from 'void';

export const GET = defineHandler(async (c) => {
  const caller = getCaller(); // { app: 'dashboard' } or null
  console.log('unread count for', caller?.app ?? 'a browser');
  // ...
});
```

Listing an app in `allowApps` trusts it to act for the people using it, on that route.

## Local Users in the Called App

Forwarding the person and giving them an account in your app are separate. `getAccessIdentity()` always returns the forwarded person. `getUser()` returns null on a call from another app, unless your app uses [`cloudflareAccess()`](./auth.md) and opts in with `appCallUsers`:

```ts [inbox/auth.ts]
import { defineAuth } from 'void/auth';
import { cloudflareAccess } from 'void/auth/cloudflare-access';

export default defineAuth(({ defaults }) => ({
  ...defaults,
  plugins: [
    cloudflareAccess({
      teamDomain: 'https://your-team.cloudflareaccess.com',
      audience: 'your-application-aud-tag',
      appCallUsers: 'existing',
    }),
  ],
}));
```

| `appCallUsers` | `getUser()` on a call for a person                                    |
| -------------- | --------------------------------------------------------------------- |
| omitted        | `null`                                                                |
| `'existing'`   | The user whose verified email matches, or `null`. Nothing is created. |
| `'create'`     | The same, and a new user when nobody has that email.                  |

Any other value fails with an error, so a typo in an environment variable never creates accounts.

`'create'` gives your app an account, and the verified identity, of someone who never opened it. Use it only when your app needs its own user ID for everyone the caller sends.

A call never saves a session, never sets a cookie and never changes an existing account. An account whose email nobody verified, such as an email-and-password sign-up that was never confirmed, isn't matched, and `'create'` doesn't add a second one. The person's own visit through Access marks the email verified, after [ending what a stranger could have added](./auth.md#access-unverified-accounts), and calls match it from then on.

## Calls Without a Person

A call from a cron or queue has no person. A route that answers such a call should keep to signals and totals that aren't about one person, such as "a feed import finished" or a count across all users. Never take a person from the request body and act on it: a route that does trusts the caller with every person.

One exception is a change signal that names a person and carries nothing else. It only tells the receiver to fetch again for that person.

### Live Updates

Here the inbox tells the dashboard that someone's notifications changed. The inbox lists the dashboard in `apps`, and the dashboard lists the inbox in `callers`:

```ts [inbox/src/notify.ts]
import { callApp } from 'void/apps';

// Called from a queue consumer, so no person goes with it.
export async function notificationsChanged(email: string) {
  await callApp('dashboard', '/api/hooks/inbox', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email }),
  });
}
```

```ts [dashboard/routes/api/hooks/inbox.ts]
import { defineHandler } from 'void';
import type { AllowApps } from 'void';
import { live } from '../../../src/live';

export const allowApps: AllowApps = ['inbox'];

export const POST = defineHandler(async (c) => {
  const { email } = await c.req.json<{ email: string }>();
  await live.publish(`inbox:${email}`, { changed: true });
  return c.body(null, 204);
});
```

The dashboard pushes the signal to the browser over [`void/live`](./live.md). The browser then fetches `/api/badge` again, a normal request from the person, which calls the inbox for that person.

When the other app is the source of truth for live data, such as who's online, subscribe to its topics instead.

## Live Subscriptions

The dashboard knows who's online, and the inbox wants to show it. The dashboard already publishes `presence` on its own [`void/live`](./live.md) stream, so the inbox subscribes to that topic and relays it to its own tabs. As for live updates, the dashboard lists the inbox in `callers`, and the inbox lists the dashboard in `apps`.

### Let the Dashboard Take Subscriptions

The dashboard's stream route takes subscriptions from the inbox through `allowApps`, like any route:

```ts [dashboard/routes/live.ts]
import { defineHandler } from 'void';
import type { AllowApps } from 'void';
import { live } from '../src/live';

export const allowApps: AllowApps = ['inbox'];

export const GET = defineHandler((c) => live.connect(c));
export const POST = defineHandler((c) => live.control(c));
```

Its `onSubscribe` decides each topic. On a subscription from another app, `getCaller()` returns that app, the connection's owner is `app:inbox`, and `ctx.user` and `getAccessIdentity()` are `null`:

```ts [dashboard/src/live.ts]
import { getCaller } from 'void';
import { defineLiveStream } from 'void/live';

export const live = defineLiveStream({
  id: 'app',
  async onSubscribe(ctx) {
    if (getCaller()) {
      // Org-wide presence, and per-person signals that only say "changed".
      if (ctx.topic === 'presence' || /^changed:[^:]+$/.test(ctx.topic)) return;
      return new Response('Forbidden', { status: 403 });
    }
    // ...the dashboard's own tabs
  },
});
```

### Relay Them in the Inbox

The inbox names the dashboard's stream route and the topics to relay in `relay`:

```ts [inbox/src/live.ts]
import { defineLiveStream } from 'void/live';

export const live = defineLiveStream({
  id: 'app',
  relay: { dashboard: { path: '/live', topics: ['presence', 'changed:*'] } },
  async onSubscribe(ctx) {
    if (ctx.topic === 'dashboard:presence') return;
    if (ctx.topic === `dashboard:changed:${ctx.user?.email}`) return;
    return new Response('Forbidden', { status: 403 });
  },
});
```

Each relayed topic is an inbox topic named after the app: `dashboard:presence`, and `dashboard:changed:<email>`. The inbox's tabs subscribe to it like any other topic, and the inbox's `onSubscribe` still decides who may:

```ts [inbox/src/presence.ts]
import { connectLiveStream } from 'void/live/client';

const stream = connectLiveStream('/live');
await stream.subscribe<{ online: number }>({
  id: 'presence',
  topic: 'dashboard:presence',
  onEvent: (event) => console.log(event.data.online),
});
```

`path` is the dashboard route that calls both `live.connect()` and `live.control()`. In `topics`, a segment between colons that is `*` matches any one segment, and a `*` at the end matches the rest of the topic. So `'changed:*'` matches `changed:ada@example.com`, `'Person:*'` matches `Person:1` and `Person:org:1`, and `'changed:*:count'` matches `changed:a:count` but not `changed:a:b:count`. A topic that matches no pattern is an ordinary inbox topic.

When the first tab subscribes to `dashboard:presence`, that topic's Durable Object opens one subscription to the dashboard with `callApp()` and sends each event to every tab on the topic. It closes the subscription when the last tab leaves. A thousand tabs on the topic share one subscription.

Opening it takes a moment, and the tab's own subscription doesn't wait for it. So once the relay is open, the tabs already subscribed report `live` with `missed: true`, even if the dashboard published nothing.

If the connection drops, the relay reconnects with the live client's backoff and resumes where it left off. When it can't tell what it missed, because the dashboard published while it was away or the inbox's topic restarted, each tab's subscription reports `live` with `missed: true` again. Refetch each time, as for any [subscription status](./live.md#subscription-status).

### The App Alone

A call is for a person only during the [first 60 seconds](#who-the-call-is-for) of their request, and a subscription lasts much longer. So the relay always subscribes as the inbox alone, even when a person's subscribe started it, and the dashboard refuses an app subscription that carries a person.

That decides what a relayed topic may carry: org-wide data, such as presence or a people directory, and per-person change signals with no content. Per-person content still goes through a call for that person: when a tab receives `changed`, it fetches again through its own request, which calls the dashboard as that person.

### Topics Per Record

When the dashboard publishes a topic per record, such as `Person:<id>`, relay them all with one pattern, and check each tab in the inbox's `onSubscribe`. It runs in the tab's own subscribe request, so `callApp()` there carries that tab's person, and the dashboard can answer whether they may read the record:

```ts [inbox/src/live.ts]
import { callApp } from 'void/apps';
import { defineLiveStream } from 'void/live';

export const live = defineLiveStream({
  id: 'app',
  relay: { dashboard: { path: '/live', topics: ['Person:*'] } },
  async onSubscribe(ctx) {
    const record = /^dashboard:(Person:.+)$/.exec(ctx.topic);
    if (record) {
      const res = await callApp(
        'dashboard',
        `/api/can-read?topic=${encodeURIComponent(record[1])}`,
      );
      if (res.ok) return;
      // 403: the reader isn't allowed. Report anything else as a 503, so the client retries.
      if (res.status !== 403) return new Response(null, { status: 503 });
    }
    return new Response('Forbidden', { status: 403 });
  },
});
```

The dashboard allows the inbox the whole type in its stream's `onSubscribe`, with `ctx.topic.startsWith('Person:')`, and answers `/api/can-read` from `getAccessIdentity()` in a route whose `allowApps` names the inbox. That route returns `403` when the reader isn't allowed to read the record. The inbox reports any other status as a `503`, so the browser client [retries the topic](./live.md#retry-when-onsubscribe-fails). Allowing a type trusts the inbox with every record of it, as listing an app in `allowApps` trusts it on a route.

### Revocation, Limits and Cost

- **Revocation.** The dashboard closes an app subscription after 15 minutes. The relay reconnects within a second, and every reconnect goes through `callers`, `allowApps` and `onSubscribe` again. So removing the inbox from `callers` or `allowApps` takes effect within 15 minutes of the dashboard's deploy. A refusal stops the relay: the platform or the dashboard's route gate refusing the call, a `401` or `403` from the dashboard's middleware, `onConnect` or `onSubscribe`, or one of the limits below. Every retry would be a request to the dashboard, and a refusal rarely lifts within seconds, so the inbox's tabs stay subscribed and receive nothing for a while. A subscribe to the topic, such as a page load, tries again once the refusal is 30 seconds old, even when every tab left in between, and the topic tries again on its own once it's 15 minutes old, the same period as the dashboard's timed close. When the relay comes back, the tabs that stayed hear that they may have missed events. The inbox logs each refusal with what to check, and each retry. A restart of the topic's Durable Object keeps the refusal's time. While the dashboard is unavailable, or its `onSubscribe` throws or returns a `5xx`, the relay backs off and retries. A tab that closes without unsubscribing is noticed within 15 seconds, and the relay closes with the last one. Removing `relay` from the inbox's stream, or pointing it at another `path`, takes effect when you deploy the inbox.
- **One calling app's subscriptions and connections.** The dashboard's stream takes at most 1,000 open subscriptions from one calling app, across all its connections, and at most 1,000 open connections. Past either, it refuses with `SUBSCRIPTION_LIMIT`: a subscribe past the subscriptions, and the stream itself past the connections, with a message that names which. The relay logs the refusal and stops, and tries again as for any refusal. One relayed topic holds one connection with one subscription, so an inbox within its subscriptions always fits its connections. A connection gives its place back when it closes, including the dashboard's close after 15 minutes, and one that went away without closing is found and dropped when the limit is reached. The dashboard checks for those at most once every 5 seconds, so a burst at the limit costs one round of checks.
- **Durable Objects.** The relay holds an outgoing stream, so each relayed topic keeps its Durable Object in the inbox in memory, billed for duration, while any tab is subscribed. The dashboard holds one connection Durable Object per relayed topic, as it does for a browser tab.
- **Requests.** Opening the subscription counts as two requests to the dashboard against its plan, one for the stream and one for the subscribe, and so does each reconnect, at least every 15 minutes. Events on an open subscription cost no requests.

## WebSockets

An app can open a WebSocket on another app and hand it to its own client. Use it to let machines into an app that stays behind [Zero Trust](./platform/administration/zero-trust.md): a small public app checks who is connecting, and the protected app never opens a path to the internet.

::: warning Connections don't stay open for good
The app being called closes a connection 45 to 60 minutes after it opened, so permission is checked again, and Cloudflare closes long connections when it updates its own runtime. Write the client to reconnect. Give work that must not get lost an ID, have the other side confirm it, and send it again after reconnecting.
:::

In this example, build computers connect to `front-door`, which is public and small. `workshop` is where people work, and stays behind sign-in. As for any call, `workshop` lists `front-door` in `callers`, and `front-door` lists `workshop` in `apps`.

### The Door

An ordinary route checks the computer and opens the connection on `workshop`. The `upgrade` header asks for a WebSocket, as with Cloudflare's own `fetch()`:

```ts [front-door/routes/connect.ts]
import { defineHandler } from 'void';
import { AppCallError, callApp } from 'void/apps';
import { checkComputer } from '../src/computers';

export const GET = defineHandler(async (c) => {
  // Its signature, against the computers we approved.
  const computer = await checkComputer(c.req.raw);
  if (!computer) return c.text('Unknown computer', 401);

  try {
    // Opens it on workshop and joins the two.
    return await callApp('workshop', `/computers/${computer.id}`, {
      headers: { upgrade: 'websocket' },
    });
  } catch (error) {
    if (!(error instanceof AppCallError)) throw error;
    return c.text('Try again later', 503);
  }
});
```

Returning the response joins the two sides. From then on messages flow straight between the computer and `workshop`, and `front-door` runs no code and keeps nothing in memory. The example passes on only the computer's ID. To pass more, name it: with `callApp('workshop', new Request(url, c.req.raw))`, headers the client chose get through too.

### The Entry Point

`workshop` takes the connection in a [room](./websockets.md) whose file has `allowApps`:

```ts [workshop/routes/computers/[computer].ws.ts]
import type { AllowApps } from 'void';
import { defineRoom } from 'void/ws';
import { saveResult, type Job } from '../../src/jobs';
import { FromComputer, ToComputer } from '../../src/messages';

export const allowApps: AllowApps = ['front-door'];

export default defineRoom({
  messages: { client: FromComputer, server: ToComputer },
  async onMessage(ctx, result) {
    await saveResult(ctx.params.computer, result);
  },
  actions: {
    // Any workshop code can send this computer a job.
    async run(ctx, job: Job) {
      await ctx.room.broadcast({ type: 'run', job });
    },
  },
});
```

On a WebSocket file, `allowApps` means these apps and nobody else. A signed-in person who opens `/computers/build-mac-07`, as a page or as a WebSocket, gets a `403`, so nobody can pose as a computer. An `onRequest` in such a file never runs, and the build stops when it finds one. The build can't see into another file, so one that comes from there stops the Worker from starting instead, with the same message. That's different from an HTTP route, where `allowApps` adds apps to the people who can already use it. A room without `allowApps`, an HTTP route, a page and a live stream all refuse a WebSocket from another app, and a plain call to a WebSocket file is refused too.

Send a computer work from any `workshop` code with a [room action](./websockets.md#server-side-actions):

```ts
import { getRoom } from 'void/ws/server';

const computer = getRoom('/computers/[computer]', { params: { computer: 'build-mac-07' } });
await computer.actions.run(job);
```

### What the App Knows

`getCaller()` returns `{ app: 'front-door' }` in every hook. Void checked it. `getAccessIdentity()` and `getUser()` return `null`, even when a person's request opened the connection, because it would go on acting for them after they left.

Everything else is what `front-door` says: the path, so `ctx.params.computer` too, the headers and the messages. If `front-door` were taken over, it could claim to be any computer. When that risk is too high, pass the computer's own signature on and check it in `onBeforeConnect` as well.

### What Ends a Connection

If you remove `front-door` from `workshop`'s `callers` or point it at another project, run `void deploy` in `workshop` without `--skip-build`. The room checks existing connections against the permissions built into its Worker when it wakes up.

| When                                                   | What happens                                                                                                                                                                                                                                               |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| It has been open for 45 to 60 minutes                  | `workshop` closes it with `1012`. The computer reconnects, and every check runs again.                                                                                                                                                                     |
| `workshop` deploys or rolls back                       | A quiet connection stays open. A busy one drops within about 5 minutes.                                                                                                                                                                                    |
| `workshop` removes `front-door` and deploys            | New connections are refused within about a minute. An open one closes with `1008` before its next message is read, and within 5 minutes if it's busy. A quiet one that nobody uses closes within the hour. `onClose` still runs.                           |
| `workshop` adds `allowApps` to a file people use       | New people get a `403` within about a minute. Someone already connected is closed with `1008` when the room next wakes, before it reads or sends them anything, and within 5 minutes if it's busy. `onClose` still runs, and `getCaller()` returns `null`. |
| `workshop` removes the file                            | New connections are refused. An open one closes with `1012` when it next sends something or its time is up. `onClose` doesn't run, as its code is gone.                                                                                                    |
| Either project is suspended or `front-door` is deleted | New connections are refused. Open ones stay until their time is up.                                                                                                                                                                                        |
| The computer goes away                                 | `onClose` runs. If it left while connecting, the half-open side is closed too.                                                                                                                                                                             |

Have the client send `void:ping` every 30 seconds and reconnect when no `void:pong` comes back. That finds a dead connection, and doesn't wake the room.

::: warning Rolling back to an older build
A `workshop` built with a Void version from before WebSocket calls doesn't know these connections came from an app. It treats an open one as an anonymous visitor's, and never closes it on time. Suspending `front-door` doesn't close them either. Before you roll back that far, remove `front-door` from `callers`, deploy, and wait an hour.
:::

When people already use a file, give the apps a new one instead of adding `allowApps` to it. A deploy that adds it takes up to 5 minutes to reach a room that people keep busy, and until then `front-door` is refused there with a `403`, or a `503` when the deploy also updated Void from a version before WebSocket calls. [`connect()`](./websockets.md#reconnecting) in a page that's still open keeps trying to come back, and gets a `403` each time.

### Limits and Cost

- One app can hold 1,000 connections to each WebSocket file. The next one gets a `429` with `Retry-After`. A place is free as soon as its connection ends, before `onClose` runs. When a room restarts, such as after a deploy, a place can stay taken for up to an hour, unless the room is used again. When a message is over 32 MiB, the connection ends without `onClose`.
- Each connection counts as one request to each app. The room sleeps while nothing is said, so an idle connection isn't billed for duration.
- `callApp()` gives up after 5 seconds, or when your `signal` does. That covers opening only: a `signal` never closes an open connection. When `onBeforeConnect` takes over a minute, the connection is refused with a `503`.
- What `onBeforeConnect` answers instead comes back as the `Response`. When `onConnect` throws, or Void can't reach its count of open connections, that's a `500`, as when a route throws on a plain call. The door's `catch` sees none of these.
- A room with `allowApps` can't set a Durable Object alarm with `ctx.storage.setAlarm()`. Void uses it to close connections on time.
- A request to the door that doesn't ask for a WebSocket gets a `426`, after `workshop` has run its hooks for it and closed it again. To skip that, check `c.req.header('upgrade')` in the door first.

`void deploy` lists every way in for other apps, plain calls included, and [`void info`](../reference/cli/setup.md#void-info) prints the same list with each file, without deploying:

```text
Called by  front-door
           WebSocket  /computers/[computer]
           POST       /api/github
```

## Failures and Timeouts

`callApp()` throws `AppCallError` when the call didn't reach the inbox's code. Its `code` says why:

| `code`           | When                                                                                                                              |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `not_configured` | This app has no target for that name. Thrown without a network call.                                                              |
| `refused`        | The inbox doesn't list this app in `callers`, the route its router runs doesn't name it in `allowApps`, or calls nested too deep. |
| `unavailable`    | The platform is in maintenance, or the inbox has no deployment, is suspended, threw, ran past its limits or can't be reached.     |
| `timeout`        | A `signal` on the call timed out, or without one in its options, the inbox took over 5 seconds to send its headers.               |

Any response the inbox's code returns, including a 404 or 500, comes back as a `Response`.

That includes redirects: `callApp()` returns a `302` instead of following it, and a `redirect` option has no effect. Following one could send who the call is for to another site. When a redirect leads to another inbox route, call `callApp()` again with that path.

Without a `signal`, a call aborts if the inbox takes over 5 seconds to send its headers. The response body can then stream for as long as it needs, so a large download isn't cut off. An upload is different: most routes read the whole request body before they answer, so sending it counts toward those 5 seconds. Pass a longer `signal` for a large upload. A `signal` you pass replaces the default and covers the whole call, body included. A `Request` you pass as input keeps its own signal too: the call aborts on whichever comes first, that signal or the `signal` in the options (or the default). This differs from `fetch`, where a `signal` in the options replaces the request's own. Pass a shorter `signal` for calls on a page's critical path, so a slow inbox costs one part of the page instead of the whole request:

```ts
import { AppCallError, callApp } from 'void/apps';

let unread: number | null = null;
try {
  const res = await callApp('inbox', '/api/notifications/count', {
    signal: AbortSignal.timeout(1000),
  });
  const body: { unread: number } = await res.json();
  unread = body.unread;
} catch (error) {
  if (!(error instanceof AppCallError)) throw error;
}
```

Calls nest at most 4 deep: an app called by an app called by an app can't call a fifth. Calls that a response makes while it streams count too, for example in a `ReadableStream`'s `pull()` or in an async generator. Void passes partial compressed responses through unread, so calls made while streaming those responses don't count toward the limit. Each call counts as a request to the inbox against its plan, and as one subrequest for the dashboard.

## Local Development

In `vp dev`, an app has no target, so `callApp()` throws `not_configured` and your app runs on its own. With a target whose dev server isn't running, it throws `unavailable`. To call another app's dev server, set `VOID_APP_<NAME>_URL`, and tell the other dev server which project you are with `VOID_PROJECT`, the value its `callers` names. A linked project's slug works too:

```sh
# The inbox, with callers: { dashboard: 'dashboard-prod' }
cd inbox && vp dev --port 5174

# The dashboard
cd dashboard
VOID_APP_INBOX_URL=http://localhost:5174 VOID_PROJECT=dashboard-prod VOID_DEV_ACCESS_EMAIL=dev@example.com vp dev
```

The inbox's dev server checks the call against its `callers` and `allowApps`, as in production, and the person is the dashboard's `VOID_DEV_ACCESS_EMAIL`. As in production, calls are for that person for the first 60 seconds of a request. Crons, queues, Workflows, rooms and other Durable Objects call as the dashboard alone. This code exists only on the dev server.

To leave an app unset in a deploy, use an unset variable: `apps: { inbox: { project: process.env.INBOX_PROJECT } }` builds without a target when `INBOX_PROJECT` isn't set.

## Testing

[`void/testing`](./testing.md) stands in for the other side. In the inbox's tests, `createTestApp()` sends a call through your built Worker, so `callers`, `allowApps` and `appCallUsers` apply:

```ts [inbox/test/notifications.test.ts]
import { expect, test } from 'vitest';
import { createTestApp } from 'void/testing';

test('the dashboard reads the unread count', async () => {
  await using inbox = await createTestApp();
  const res = await inbox.fetch('/api/notifications/count', {
    caller: { app: 'dashboard', person: { email: 'person@example.com' } },
  });
  expect(res.status).toBe(200);
});
```

In the dashboard's tests, `createTestEnv()` takes a stand-in inbox, and `run()` can run code as a call from another app:

```ts [dashboard/test/badge.test.ts]
import { expect, test } from 'vitest';
import { callApp } from 'void/apps';
import { createTestEnv } from 'void/testing';

test('reads the badge from the inbox', async () => {
  await using env = await createTestEnv({
    apps: { inbox: () => Response.json({ unread: 3 }) },
  });
  const res = await env.run(() => callApp('inbox', '/api/notifications/count'));
  expect(await res.json()).toEqual({ unread: 3 });
});
```

`env.run(fn, { caller: { app: 'inbox', person } })` makes `getCaller()` and `getAccessIdentity()` return that caller inside `fn`. A stand-in that returns a response with a `Void-App-Error` header holding a code makes `callApp()` throw that `AppCallError`.

For [live subscriptions](#live-subscriptions), `testLiveApp()` stands in for the other app's stream. It accepts every topic at any path, and its `publish(topic, data)` sends an event to each subscription to that topic and returns how many it reached:

```ts [inbox/test/presence.test.ts]
import { expect, test } from 'vitest';
import { callApp } from 'void/apps';
import { createTestEnv, testLiveApp } from 'void/testing';

test('a subscription to the dashboard receives presence', async () => {
  const dashboard = testLiveApp();
  await using env = await createTestEnv({ apps: { dashboard } });
  await env.run(async () => {
    const connectionId = 'test-connection-1';
    await callApp('dashboard', `/live?connectionId=${connectionId}`);
    await callApp('dashboard', '/live', {
      method: 'POST',
      body: JSON.stringify({
        connectionId,
        operations: [{ kind: 'subscribe', id: 'presence', topic: 'presence' }],
      }),
    });
  });
  expect(dashboard.publish('presence', { online: 3 })).toBe(1);
});
```

Test the dashboard's side with `createTestApp().fetch('/live?connectionId=...', { caller: { app: 'inbox' } })`, which opens an app subscription through the built Worker.

To test a room that [other apps open](#websockets), connect as one: `t.room('/computers/[computer]', { params }).connect({ caller: { app: 'front-door' } })`. Anyone else gets the `403`.

## Native Cloudflare

With `void deploy --platform cloudflare`, `project` in `apps` and the values in `callers` are Worker names. The build gives the dashboard a service binding to the inbox Worker, and the inbox Worker checks `callers` and `allowApps` itself. The person is the one `cloudflareAccess()` verified on the dashboard's request, for calls in the first 60 seconds of that request, as on a platform.

There's no platform in between, so the inbox trusts the binding's claim of which Worker is calling, and of which person. Any Worker on the account can make that claim. On native deploys, who's calling and for whom are only as trustworthy as everyone who can deploy a Worker to that Cloudflare account.

## Limits

- Calls for a person need an Access identity at the caller, which means a project behind [Zero Trust](./platform/administration/zero-trust.md).
- Preview deployments can't call other apps, and requests to previews carry no person.
- `allowApps` is read from route files under `routes/`, not from pages.
- Framework apps, such as Astro, TanStack Start and SvelteKit, can't call or be called. Deploying one that sets `apps` or `callers` fails before the build.
- `createTestApp()` doesn't take stand-in apps, so a test can't point a built Worker's relay at `testLiveApp()`.
- After the inbox is renamed, the dashboard's calls fail with `unavailable` until the dashboard deploys again.
- If the inbox is deleted and another account later registers its project name, the dashboard's next deploy fails with `app_call_project_changed` instead of calling that project. The same goes for a project in `callers`. Void compares the name with the project the app was last deployed with, including after a rollback. A deploy that waited in the queue while the project was deleted or recreated fails the same way, whoever recreated it. If the new project is the one you mean, remove the entry from `apps` or `callers`, deploy, then add it back and deploy again. If you deleted and recreated the project yourself, deploys continue as normal. Rolling back restores the projects the earlier deployment used.
- A deploy with the entry's project unset, such as an empty `INBOX_PROJECT` variable, looks the same as one that removed the entry. The deploy after it accepts whichever project has the name then, even one another account registered.

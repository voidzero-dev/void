---
description: 'Subscribe a browser to several topics over one SSE connection, and publish events from routes, jobs, or queues.'
outline: deep
---

# Live Event Streams

When an editor changes a post’s title, readers who already have the post open can see the update. Give the post a topic, subscribe from the browser, and publish the new title after you save it.

`void/live` delivers events from routes, scheduled jobs, and queue consumers. A browser can follow several topics over one server-sent events (SSE) connection. For a stream produced by a single request, such as an AI response, use [`void/sse`](./sse.md).

## Define A Stream

Define a stream in a server-only module:

```ts
// src/live.ts
import { defineLiveStream } from 'void/live';

export const live = defineLiveStream({
  id: 'app',
  allowAnonymousControl: true,
});
```

This example accepts visitors who are not signed in. Without `onSubscribe`, any connection can subscribe to any topic, so read [Authorization](#authorization) before you publish private data.

Give each stream its own `id`. In a built Worker, a second definition with the same `id` throws when its module loads. Elsewhere, defining a stream again replaces it: the dev server, tests and Vite plugins evaluate an edited module again, and the newest definition handles new requests.

Void detects the Durable Objects your stream needs when it finds `void/live` in a [scanned directory](../reference/resource-inference.md#scanned-directories) such as `src/`. If you keep the stream elsewhere, include that directory and the defaults you use in [`inference.scanDirs`](../reference/resource-inference.md#custom-scan-directories).

Expose it from a normal route:

```ts
// routes/live.ts
import { defineHandler } from 'void';
import { live } from '../src/live';

export const GET = defineHandler((c) => live.connect(c));
export const POST = defineHandler((c) => live.control(c));
```

`GET` opens the SSE connection. `POST` accepts subscribe and unsubscribe control
operations for that connection.

## Subscribe From The Browser

Subscribe to updates for post 12 and log the new title when it changes.

```ts
import { connectLiveStream } from 'void/live/client';

const stream = connectLiveStream('/live');

const unsubscribePost = await stream.subscribe<{ title: string }>({
  id: 'post-card',
  topic: 'post:12',
  onEvent(event) {
    if (event.type === 'updated') {
      console.log(event.data.title);
    }
  },
});
```

Leave the subscription open while the reader is on the post. When they leave the page, clean it up:

```ts
await unsubscribePost();
stream.close();
```

If `unsubscribePost()` rejects, for example because the network dropped, the helper keeps the subscription and restores it on reconnect. Call it again to retry.

Subscription IDs are scoped to a connection. Reusing an ID replaces its subscription. After reconnecting, the helper restores active subscriptions and sends their latest `eventId` as `lastEventId`.

With [`routing.typedRoutes`](../reference/config.md#routing-typedroutes), TypeScript checks the URL against your routes. External `http://` and `https://` URLs also work. For a URL you validate at runtime, use `as RouteUrl` from `void/routes` to skip the type check.

## Publish

After saving the post, publish its new title to `post:12`. A reader subscribed in the previous example will see the title in their browser console.

```ts
import { live } from '../src/live';

await live.publish(
  'post:12',
  { title: 'A guide to wildflowers' },
  { type: 'updated', eventId: 'post-12-v8' },
);
```

Choose your own topic names and JSON payloads. Void includes `type` and `eventId` in the event envelope without interpreting or storing them. It doesn't use native SSE `id` fields.

If you are outside an active request/runtime context, pass env explicitly:

```ts
await live
  .withEnv(env)
  .publish('post:12', { title: 'A guide to wildflowers' }, { type: 'updated' });
```

## Authorization

With Void auth, the signed-in user owns the connection. Only that user can change its subscriptions. If you use another authentication system, use `identifyConnection` to return a stable owner ID from the verified session, or pass the same `owner` to `connect()` and `control()`.

If `identifyConnection` returns `null` or `undefined`, Void falls back to `user:${user.id}` for a signed-in user with a string ID. A request without an owner gets `403` unless you enable `allowAnonymousControl`.

Ownership alone allows a connection to subscribe to any topic. For private posts, check read permission in `onSubscribe` each time a reader subscribes. In this example, `canReadPost` is your app’s permission check. A reader can also subscribe to their own inbox. Return a `Response` to refuse everything else.

```ts
export const live = defineLiveStream({
  id: 'app',
  async onSubscribe(ctx) {
    const post = /^post:(.+)$/.exec(ctx.topic);
    if (post && (await canReadPost(ctx.env, ctx.user, post[1]))) return;
    const inbox = /^user:(.+):inbox$/.exec(ctx.topic);
    if (inbox && ctx.owner === `user:${inbox[1]}`) return;
    return new Response('Forbidden', { status: 403 });
  },
});
```

### Revoke Access

`onSubscribe` runs only when a reader subscribes. To take access away from a reader who is already subscribed, for example when you remove them from a shared document, update your permission data first and then call `revoke()` with the topic and the connection owner:

```ts
// src/members.ts
import { deleteMembership } from './db/members';
import { live } from './live';

export async function removeMember(docId: string, userId: string): Promise<void> {
  await deleteMembership(docId, userId); // 1. onSubscribe now refuses them
  await live.revoke(`doc:${docId}`, `user:${userId}`); // 2. end what they already have
}
```

`revoke()` removes every subscription that owner has to the topic, in every tab, and sends each one a `revoked` event. Their connection stays open for other topics. A publish that starts after `revoke()` resolves doesn't reach them.

The owner is `user:${user.id}` with Void auth, or the value `identifyConnection` returns. Anonymous connections have no owner, so they can't be revoked. Outside a request, use `live.withEnv(env).revoke(...)`.

Revoking isn't a ban. If the reader subscribes again, `onSubscribe` decides, so keep your permission check there:

```ts
// src/live.ts
import { defineLiveStream } from 'void/live';
import { isMember } from './db/members';

export const live = defineLiveStream({
  id: 'app',
  async onSubscribe(ctx) {
    const doc = /^doc:(.+)$/.exec(ctx.topic);
    if (doc && ctx.owner && (await isMember(ctx.env, doc[1], ctx.owner))) return;
    return new Response('Forbidden', { status: 403 });
  },
});
```

A subscribe that `onSubscribe` allowed just before the revoke could otherwise land just after it. For 5 minutes after a revoke, the topic refuses that owner's subscriptions that were checked before the revoke, with `REVOKED`.

`void/live/client` doesn't handle the `revoked` event yet. A revoked subscription stops receiving events without the client reporting it. When the client reconnects and subscribes again, `onSubscribe` decides.

## Limits

By default, a stream allows:

- `256` active subscriptions per browser connection
- `16,384` active subscriptions per topic
- `100` subscribe or unsubscribe operations per control request
- `100` queued events per connection
- `64 KiB` per encoded event envelope

Each topic name has its own limit. For example, `post:${postId}` gives each post up to 16,384 subscribers. A user with two open tabs counts twice.

The event envelope includes the topic's `cursor`, about 25 bytes. Void checks an event against the longest subscription ID among the topic's current subscribers, in every part, and refuses it before delivering to anyone if it doesn't fit.

### Large Topics

A topic's first 256 subscriptions share one Durable Object. Past 256, Void adds a Durable Object for each further 256 subscriptions, up to 64, and keeps the topic name. Your code doesn't change: `publish()` still makes one request, and Void forwards the event to each part. A new subscriber takes the first part with room. A place freed in a part is reused once the root learns of it, at the next publish or within a minute, so Void may add a part meanwhile. Once a topic has as many parts as its limit allows, a new subscriber tries each of them before it's refused.

Each publish costs one Durable Object request, plus one for each extra part, plus one for each connection that receives it. A post with 1,000 subscribers uses 4 parts, so one publish costs 1 + 3 + 1,000 = 1,004 requests. A topic under 256 subscribers costs the same as before. Workers Free includes 100,000 Durable Object requests a day, so check the cost of publishing often to a large topic.

You can lower limits per stream:

```ts
export const live = defineLiveStream({
  id: 'app',
  limits: {
    maxSubscriptionsPerTopic: 2_000,
  },
});
```

`maxSubscriptionsPerTopic` can be at most `16,384`. Past the limit, a subscribe fails with `TOPIC_FULL`. For larger broadcasts, use a dedicated realtime system.

A tab that closes without unsubscribing keeps its place until Void notices it's gone. A publish notices, and so does a check each topic runs every minute. Before a full topic refuses a subscriber, it also checks the 256 subscribers in its first Durable Object.

## Delivery Semantics

Events are ordered within a topic and delivered at most once. That holds for large topics too: Void sends each event to every part before it sends the next, so subscribers in different parts may receive an event a few milliseconds apart, each in publish order. Deploys, rollbacks, restarts, and reconnects can drop live state, so clients may miss events. A connection or part of a large topic that doesn't answer in time misses that event, and `publish()` still resolves: retrying would deliver it twice to everyone else. `revoke()` rejects instead when a part doesn't answer, because a revoke must hold, so call it again. Raw HTTP clients must resubscribe after reconnecting.

Each event carries a `cursor`. A raw HTTP client can resubscribe with `resume` set to the last cursor it saw. The result then has `missed: true` when the topic published since, or when Void can't tell, for example after the topic restarted. When `revoke()` removes a subscription, its connection receives a `revoked` event whose data is `{ subscriptionId, topic, code: 'REVOKED' }`. Each stream starts with a `ready` event whose data is `{ maxOperationsPerControlRequest }`, so a client can size its control requests to the stream's limit.

For replay, store events in your application and use `eventId` and `lastEventId` to resume. Void does not store events or manage client state.

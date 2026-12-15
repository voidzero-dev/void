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

## Limits

`void/live` is designed for small and medium fanout. By default, a stream allows:

- `256` active subscriptions per browser connection
- `256` active subscriptions per topic
- `100` subscribe or unsubscribe operations per control request
- `100` queued events per connection
- `64 KiB` per encoded event envelope

Each active topic supports up to 256 subscriptions, regardless of how many topic names your app uses. For example, `post:${postId}` gives each post its own subscriber limit. A user with two open tabs can count twice.

You can lower limits per stream:

```ts
export const live = defineLiveStream({
  id: 'app',
  limits: {
    maxSubscriptionsPerTopic: 64,
  },
});
```

`maxSubscriptionsPerTopic` cannot be raised above `256`. For larger broadcasts, split subscribers across application topics or use a dedicated realtime system.

## Delivery Semantics

Events are ordered within a topic and delivered at most once. Deploys, rollbacks, restarts, and reconnects can drop live state, so clients may miss events. Raw HTTP clients must resubscribe after reconnecting.

For replay, store events in your application and use `eventId` and `lastEventId` to resume. Void does not store events or manage client state.

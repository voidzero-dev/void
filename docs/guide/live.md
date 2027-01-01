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

Subscription IDs are scoped to a connection. Reusing an ID replaces its subscription. On the same topic, the old subscription keeps receiving events until the server accepts the new one. On another topic, a replacement that has to retry, such as for a full topic, releases the old one first, so two subscriptions can swap full topics. If the server refuses the replacement, the old subscription is gone too, and the new one reports `refused`.

To switch without a gap, start the replacement before calling the old `unsubscribe`. While the first request is in flight, the old `unsubscribe` leaves the replacement alone. If the replacement is waiting to retry, the old `unsubscribe` cancels it and its `subscribe()` rejects. Once the server accepts the replacement, the old `unsubscribe` has no effect, even if you reuse the ID again.

To cancel a pending replacement at any point, pass a `signal` to its `subscribe()` and abort it.

After reconnecting, the helper restores active subscriptions, sends their latest `eventId` as `lastEventId`, and reports whether they [missed events](#subscription-status).

With [`routing.typedRoutes`](../reference/config.md#routing-typedroutes), TypeScript checks the URL against your routes. External `http://` and `https://` URLs also work. For a URL you validate at runtime, use `as RouteUrl` from `void/routes` to skip the type check.

### Connection Status

Pass `onStatus` to `connectLiveStream()` to show one reconnect message for the whole stream. The first subscription starts the connection. The callback receives a `LiveConnectionStatus` from `void/live/client` each time the state changes.

```ts
const live = connectLiveStream('/live', {
  onStatus(status) {
    banner.hidden = status.state !== 'retrying';
    if (status.state === 'retrying') {
      banner.textContent = `Reconnecting at ${new Date(status.retryAt).toLocaleTimeString()}`;
    }
  },
});
```

The stream is `connecting` until it's ready for subscriptions (`open`). After a drop, `retrying` includes the next attempt time in milliseconds since the Unix epoch. While the stream waits for a hidden tab to become visible, it's `paused`. It becomes `closed` when you call `close()` or the last subscription ends, unless `keepOpen` keeps the idle connection open.

An open stream can have a topic that's still retrying or was refused. Use the subscription's own `onStatus` for those updates.

### Subscription Status

A subscription is always in one of five states. Pass `onStatus` to show it, and `signal` to clean it up:

| State        | When                                                                                                                                                                         |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `connecting` | The subscribe request is on its way.                                                                                                                                         |
| `live`       | The server accepted it. `missed` is `true` when events were published while it wasn't live or [after `since`](#changes-before-the-first-subscribe), or when Void can't tell. |
| `retrying`   | A temporary refusal or a lost connection. It tries again at `retryAt`.                                                                                                       |
| `paused`     | The tab is hidden. It released its connection after `releaseHiddenAfter` (a minute by default), or a retry is waiting for the tab.                                           |
| `refused`    | A permanent refusal. `error.code` says why. It doesn't retry.                                                                                                                |

`subscribe()` resolves when the subscription is `live`, stays pending while it's `retrying`, and rejects with a `LiveSubscriptionError` when it's `refused`. Aborting the `signal` removes the subscription, even while it retries, and rejects with `signal.reason`.

Open one connection per tab and share it between components:

```ts
// src/live-client.ts
import { connectLiveStream } from 'void/live/client';
import type { LiveClient } from 'void/live/client';

let stream: LiveClient | undefined;

export function liveStream(): LiveClient {
  return (stream ??= connectLiveStream('/live'));
}
```

When `missed` is true, fetch the title again. A live event can arrive while that request is in flight. Give each update a revision so a slow response can't overwrite a newer title.

```ts
// src/posts-client.ts, alongside your fetchTitle(postId) function
export function titleUpdates(
  postId: string,
  signal: AbortSignal,
  setTitle: (title: string) => void,
) {
  let revision = 0;
  return {
    set(title: string) {
      revision++;
      setTitle(title);
    },
    async refresh() {
      const request = ++revision;
      try {
        const title = await fetchTitle(postId);
        if (!signal.aborted && request === revision) setTitle(title);
      } catch (error) {
        if (!signal.aborted && request === revision) console.error(error);
      }
    },
  };
}
```

Create one `titleUpdates` per subscription and use `onStatus` to show the connection state. Effects run in the browser, so the `EventSource` stays closed during server rendering.

::: code-group

```tsx [React]
// pages/posts/PostTitle.tsx
import { useEffect, useState } from 'react';
import type { LiveSubscriptionStatus } from 'void/live/client';
import { liveStream } from '../../src/live-client';
import { titleUpdates } from '../../src/posts-client';
import { StatusPill } from './StatusPill';

export function PostTitle({ postId, initial }: { postId: string; initial: string }) {
  const [title, setTitle] = useState(initial);
  const [status, setStatus] = useState<LiveSubscriptionStatus>({ state: 'connecting' });

  useEffect(() => {
    const controller = new AbortController();
    const updates = titleUpdates(postId, controller.signal, setTitle);
    liveStream()
      .subscribe<{ title: string }>({
        id: `post-title:${postId}`,
        topic: `post:${postId}`,
        signal: controller.signal,
        onEvent: (event) => updates.set(event.data.title),
        onStatus: (next) => {
          setStatus(next);
          if (next.state === 'live' && next.missed) void updates.refresh();
        },
      })
      .catch(() => {}); // a refusal is already in `status`
    return () => controller.abort();
  }, [postId]);

  return (
    <h1>
      {title} <StatusPill status={status} />
    </h1>
  );
}
```

```ts [Vue]
// composables/usePostTitle.ts
import type { LiveSubscriptionStatus } from 'void/live/client';
import { onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import { liveStream } from '../src/live-client';
import { titleUpdates } from '../src/posts-client';

export function usePostTitle(postId: string, initial: string) {
  const title = ref(initial);
  const status = shallowRef<LiveSubscriptionStatus>({ state: 'connecting' });
  const controller = new AbortController();

  onMounted(() => {
    const updates = titleUpdates(postId, controller.signal, (value) => (title.value = value));
    liveStream()
      .subscribe<{ title: string }>({
        id: `post-title:${postId}`,
        topic: `post:${postId}`,
        signal: controller.signal,
        onEvent: (event) => updates.set(event.data.title),
        onStatus: (next) => {
          status.value = next;
          if (next.state === 'live' && next.missed) void updates.refresh();
        },
      })
      .catch(() => {});
  });
  onBeforeUnmount(() => controller.abort());

  return { title, status };
}
```

```svelte [Svelte]
<!-- pages/posts/PostTitle.svelte -->
<script lang="ts">
  import type { LiveSubscriptionStatus } from 'void/live/client';
  import { liveStream } from '../../src/live-client';
  import { titleUpdates } from '../../src/posts-client';
  import StatusPill from './StatusPill.svelte';

  let { postId, initial }: { postId: string; initial: string } = $props();
  let title = $state(initial);
  let status = $state<LiveSubscriptionStatus>({ state: 'connecting' });

  $effect(() => {
    const controller = new AbortController();
    const updates = titleUpdates(postId, controller.signal, (value) => (title = value));
    liveStream()
      .subscribe<{ title: string }>({
        id: `post-title:${postId}`,
        topic: `post:${postId}`,
        signal: controller.signal,
        onEvent: (event) => updates.set(event.data.title),
        onStatus: (next) => {
          status = next;
          if (next.state === 'live' && next.missed) void updates.refresh();
        },
      })
      .catch(() => {});
    return () => controller.abort();
  });
</script>

<h1>{title} <StatusPill {status} /></h1>
```

```tsx [Solid]
// pages/posts/PostTitle.tsx
import { createEffect, createSignal, onCleanup } from 'solid-js';
import type { LiveSubscriptionStatus } from 'void/live/client';
import { liveStream } from '../../src/live-client';
import { titleUpdates } from '../../src/posts-client';
import { StatusPill } from './StatusPill';

export function PostTitle(props: { postId: string; initial: string }) {
  const [title, setTitle] = createSignal(props.initial);
  const [status, setStatus] = createSignal<LiveSubscriptionStatus>({ state: 'connecting' });

  createEffect(() => {
    const postId = props.postId;
    const controller = new AbortController();
    const updates = titleUpdates(postId, controller.signal, setTitle);
    liveStream()
      .subscribe<{ title: string }>({
        id: `post-title:${postId}`,
        topic: `post:${postId}`,
        signal: controller.signal,
        onEvent: (event) => updates.set(event.data.title),
        onStatus: (next) => {
          setStatus(next);
          if (next.state === 'live' && next.missed) void updates.refresh();
        },
      })
      .catch(() => {});
    onCleanup(() => controller.abort());
  });

  return (
    <h1>
      {title()} <StatusPill status={status()} />
    </h1>
  );
}
```

:::

`StatusPill` is your own component. Suggested copy for each state:

| Status                                  | Label            | Detail                    |
| --------------------------------------- | ---------------- | ------------------------- |
| `connecting`                            | Connecting       | Updated 3 min ago         |
| `live`, `missed: false`                 | Live             | Updated just now          |
| `live`, `missed: true`                  | Live · refreshed | Latest changes loaded     |
| `paused`                                | Paused           | Tab hidden for 60 s       |
| `retrying` with `TOPIC_FULL`            | Retrying in 4 s  | Lots of readers right now |
| `retrying`, other codes                 | Retrying in 4 s  | Updates may be late       |
| `refused` with `REVOKED` or `FORBIDDEN` | Access removed   | No more updates           |

Count down to `retryAt` for the retry label, and reload your data before showing "Live · refreshed".

Each error code lands in one state:

| Code                                                                                                                   | State      | Retries                 |
| ---------------------------------------------------------------------------------------------------------------------- | ---------- | ----------------------- |
| `TOPIC_FULL`                                                                                                           | `retrying` | Yes                     |
| `INTERNAL_ERROR`, for example when [`onSubscribe` fails](#retry-when-onsubscribe-fails)                                | `retrying` | Yes                     |
| A failed request: a network error, a 5xx, or `CONNECTION_NOT_FOUND` (a 404, the server lost the connection)            | `retrying` | Yes, with the reconnect |
| `CONNECTION_CLOSED` (the stream dropped)                                                                               | `retrying` | Yes, with the reconnect |
| `FORBIDDEN` (from `onSubscribe`)                                                                                       | `refused`  | No                      |
| `REVOKED` (from [`live.revoke()`](#revoke-access))                                                                     | `refused`  | No                      |
| `SUBSCRIPTION_LIMIT`, `INVALID_TOPIC`, `INVALID_SUBSCRIPTION_ID`, `BAD_REQUEST`, `OWNER_MISMATCH`, `PAYLOAD_TOO_LARGE` | `refused`  | No                      |

Each retry and reconnect waits a random time up to `retryDelay` (default `1000` ms), and that limit doubles after each failure in a row, up to 30 seconds. The random wait keeps tabs that dropped together, such as after a deploy, from retrying together. With `retryDelay: 0` the limit starts at 1 ms and still doubles. When the browser comes back online, a reconnect that's waiting goes at once. `void/ws`'s `connect()` reconnects the same way. A failed request closes the stream too, because the client can't tell what the server applied. A dropped stream or a failed request waits for one reconnect, which restores every subscription in requests as large as the stream allows, and the delay starts over once that succeeds. Requests still out when the stream drops are cancelled, through the `signal` passed to `fetch`, so a slow answer never holds up the restore. One that reaches the server anyway, for example after a slow `onSubscribe`, is refused there, so it can't undo the restore. If a subscription was replaced while its request was out, its `subscribe()` rejects with `CONNECTION_CLOSED`, and the replacement goes out on the new stream. All of this needs the stream's `ready` event to name its generation. Until `ready` arrives, or with a Worker from an earlier Void version that doesn't send one, the server can't tell which stream a request was for, so the client waits for each answer before restoring, as earlier versions did. Subscriptions refused with `TOPIC_FULL` or `INTERNAL_ERROR` share one retry timer, so they retry together in one request. To try a refused subscription again, call `subscribe()` with the same `id`.

Earlier versions rejected `subscribe()` with `TOPIC_FULL`. It now stays pending and retries, so if your code caught `TOPIC_FULL` to retry or show a message, use `onStatus` instead.

### Changes Before The First Subscribe

The server reads a page's data, and the browser subscribes once the page has loaded. If someone saves the post in between, the page keeps the old title and no event tells it. To find out, pass `subscribe()` the time of the read as `since`.

Take the time in the page's [loader](./pages-routing/loaders.md), before the first read:

```ts
// pages/posts/[id].server.ts
import { defineHandler } from 'void';
import type { InferProps } from 'void';
import { getPost } from '../../src/posts';

export type Props = InferProps<typeof loader>;

export const loader = defineHandler(async (c) => {
  const readAt = Date.now(); // before the first read
  const post = await getPost(c.req.param('id') ?? '');
  return { post, readAt };
});
```

Then give `PostTitle` from [Subscription Status](#subscription-status) the time as a `readAt` prop, next to `initial={post.title}`, and pass it to `subscribe()`. When the topic published after that time, the first `live` has `missed: true`, and the component fetches the title again:

::: code-group

```tsx [React]
// pages/posts/PostTitle.tsx
import { useEffect, useState } from 'react';
import type { LiveSubscriptionStatus } from 'void/live/client';
import { liveStream } from '../../src/live-client';
import { titleUpdates } from '../../src/posts-client';
import { StatusPill } from './StatusPill';

type PostTitleProps = { postId: string; initial: string; readAt: number };

export function PostTitle({ postId, initial, readAt }: PostTitleProps) {
  const [since] = useState(readAt); // the first one, also after a refresh // [!code highlight]
  const [title, setTitle] = useState(initial);
  const [status, setStatus] = useState<LiveSubscriptionStatus>({ state: 'connecting' });

  useEffect(() => {
    const controller = new AbortController();
    const updates = titleUpdates(postId, controller.signal, setTitle);
    liveStream()
      .subscribe<{ title: string }>({
        id: `post-title:${postId}`,
        topic: `post:${postId}`,
        since, // [!code highlight]
        signal: controller.signal,
        onEvent: (event) => updates.set(event.data.title),
        onStatus: (next) => {
          setStatus(next);
          if (next.state === 'live' && next.missed) void updates.refresh();
        },
      })
      .catch(() => {}); // a refusal is already in `status`
    return () => controller.abort();
  }, [postId, since]);

  return (
    <h1>
      {title} <StatusPill status={status} />
    </h1>
  );
}
```

```ts [Vue]
// composables/usePostTitle.ts
import type { LiveSubscriptionStatus } from 'void/live/client';
import { onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import { liveStream } from '../src/live-client';
import { titleUpdates } from '../src/posts-client';

// Runs once for each component, so `since` stays the first one after a refresh.
export function usePostTitle(postId: string, initial: string, since: number) {
  const title = ref(initial);
  const status = shallowRef<LiveSubscriptionStatus>({ state: 'connecting' });
  const controller = new AbortController();

  onMounted(() => {
    const updates = titleUpdates(postId, controller.signal, (value) => (title.value = value));
    liveStream()
      .subscribe<{ title: string }>({
        id: `post-title:${postId}`,
        topic: `post:${postId}`,
        since, // [!code highlight]
        signal: controller.signal,
        onEvent: (event) => updates.set(event.data.title),
        onStatus: (next) => {
          status.value = next;
          if (next.state === 'live' && next.missed) void updates.refresh();
        },
      })
      .catch(() => {});
  });
  onBeforeUnmount(() => controller.abort());

  return { title, status };
}
```

```svelte [Svelte]
<!-- pages/posts/PostTitle.svelte -->
<script lang="ts">
  import { untrack } from 'svelte';
  import type { LiveSubscriptionStatus } from 'void/live/client';
  import { liveStream } from '../../src/live-client';
  import { titleUpdates } from '../../src/posts-client';
  import StatusPill from './StatusPill.svelte';

  type PostTitleProps = { postId: string; initial: string; readAt: number };
  let { postId, initial, readAt }: PostTitleProps = $props();
  const since = untrack(() => readAt); // the first one, also after a refresh // [!code highlight]
  const id = $derived(postId); // stays the same when a refresh brings an equal id // [!code highlight]
  let title = $state(initial);
  let status = $state<LiveSubscriptionStatus>({ state: 'connecting' });

  $effect(() => {
    const controller = new AbortController();
    const updates = titleUpdates(id, controller.signal, (value) => (title = value));
    liveStream()
      .subscribe<{ title: string }>({
        id: `post-title:${id}`,
        topic: `post:${id}`,
        since, // [!code highlight]
        signal: controller.signal,
        onEvent: (event) => updates.set(event.data.title),
        onStatus: (next) => {
          status = next;
          if (next.state === 'live' && next.missed) void updates.refresh();
        },
      })
      .catch(() => {});
    return () => controller.abort();
  });
</script>

<h1>{title} <StatusPill {status} /></h1>
```

```tsx [Solid]
// pages/posts/PostTitle.tsx
import { createEffect, createMemo, createSignal, onCleanup, untrack } from 'solid-js';
import type { LiveSubscriptionStatus } from 'void/live/client';
import { liveStream } from '../../src/live-client';
import { titleUpdates } from '../../src/posts-client';
import { StatusPill } from './StatusPill';

export function PostTitle(props: { postId: string; initial: string; readAt: number }) {
  const since = untrack(() => props.readAt); // the first one, also after a refresh // [!code highlight]
  const id = createMemo(() => props.postId); // stays the same when a refresh brings an equal id // [!code highlight]
  const [title, setTitle] = createSignal(props.initial);
  const [status, setStatus] = createSignal<LiveSubscriptionStatus>({ state: 'connecting' });

  createEffect(() => {
    const postId = id();
    const controller = new AbortController();
    const updates = titleUpdates(postId, controller.signal, setTitle);
    liveStream()
      .subscribe<{ title: string }>({
        id: `post-title:${postId}`,
        topic: `post:${postId}`,
        since, // [!code highlight]
        signal: controller.signal,
        onEvent: (event) => updates.set(event.data.title),
        onStatus: (next) => {
          setStatus(next);
          if (next.state === 'live' && next.missed) void updates.refresh();
        },
      })
      .catch(() => {});
    onCleanup(() => controller.abort());
  });

  return (
    <h1>
      {title()} <StatusPill status={status()} />
    </h1>
  );
}
```

:::

Subscribe once, with the first `readAt`, and keep that subscription when `router.refresh()` runs the loader again, as above. Each new subscription checks its `since` again, so `missed` can be `true` again. A page that calls `router.refresh()` when `missed` is `true` would then refresh again and again.

`since` is a number of milliseconds since 1970, from the server's clock. If you take it after the read, or with `Date.now()` in the browser, the page can miss a change. The client sends it until the subscription has been `live` once. After that, `missed` works as it does without `since`. Without `since`, the first `live` has `missed: false` unless the topic is [relayed](#relay-topics-from-another-app).

A topic keeps the time of its last publish in memory only, so `missed` isn't always exact:

- **A change can still be lost** if the topic's Durable Object restarts after the publish and within about 10 seconds of the read, for example during a deploy.
- **A page can refetch when nothing changed.** If the topic's Durable Object started about 10 seconds or more after the read, it can't tell, so `missed` is `true`. This happens to pages from a cache and pages that load slowly. Void also counts a publish up to one second before `since`, because servers' clocks differ a little.
- **The read has to return current data.** If it can be behind, such as a KV read, subtract the longest delay from `readAt`.

With a Worker from an earlier Void version, which doesn't know `since`, the first `live` always has `missed: true`.

### Hidden Tabs

Each open tab holds a connection Durable Object, billed for as long as the stream is open. When a tab has been hidden for 60 seconds, the client closes its connection and its subscriptions become `paused`. When the tab is visible again, the client reconnects and resubscribes. Subscriptions go back to `live` with `missed: true` if the topic published while the tab was away. Retries and reconnects also wait while a tab is hidden, unless `releaseHiddenAfter` is `false`. Either way, a reconnect that's waiting goes at once when the tab becomes visible. Earlier versions kept hidden tabs connected, so if your app relies on background tabs updating, set `releaseHiddenAfter` when you upgrade, as shown below.

A topic's Durable Object can restart while no one publishes, and then Void can't tell what a returning tab missed. So after a long absence, expect `missed: true` even on a quiet topic, and keep the reload cheap.

To keep background tabs updating, for example to show an unread count in the tab title, turn this off or wait longer:

```ts
// src/live-client.ts
// Keep background tabs updating (unread counts in the title):
connectLiveStream('/live', { releaseHiddenAfter: false });

// Or wait longer before releasing:
connectLiveStream('/live', { releaseHiddenAfter: 5 * 60_000 });
```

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

Ownership alone allows a connection to subscribe to any topic. For private posts, check read permission in `onSubscribe` each time a reader subscribes. In this example, `canReadPost` is your app’s permission check. A reader can also subscribe to their own inbox. Return a `Response` to refuse everything else. After a `403`, the client doesn't retry the topic. If `onSubscribe` can't check the permission, [let the client retry](#retry-when-onsubscribe-fails).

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

### Retry When `onSubscribe` Fails

`onSubscribe` can depend on a service that is temporarily down. If it returns a `5xx` or throws an error, the browser client retries that topic. In this example, the permission service returns `403` when the reader isn't allowed to read the topic:

```ts
// src/live.ts
import { defineLiveStream } from 'void/live';

export const live = defineLiveStream({
  id: 'app',
  async onSubscribe(ctx) {
    const query = new URLSearchParams({ topic: ctx.topic, reader: ctx.owner ?? '' });
    const response = await fetch(`https://permissions.example.com/check?${query}`, {
      signal: AbortSignal.timeout(2000),
    });
    if (response.ok) return;
    // 403: the reader isn't allowed. Report anything else as a 503, so the client retries.
    return new Response(null, { status: response.status === 403 ? 403 : 503 });
  },
});
```

`fetch` throws an error after the 2 second timeout, so the client retries then too.

Only that topic is `retrying`, with the code `INTERNAL_ERROR`. The other topics on the connection stay `live`.

`onSubscribe` runs again for each topic when a stream reconnects, so a topic that was `live` can become `retrying`. When it's `live` again, `missed` says whether to [refetch](#subscription-status).

The client receives the status of a `5xx` response, but not its body. For a thrown error it receives a fixed message. The dev server sends the error's message instead. Void logs the first failure of each request and the number of failures.

| `onSubscribe`                                    | Code             | State      |
| ------------------------------------------------ | ---------------- | ---------- |
| Returns nothing                                  | None             | `live`     |
| Responds with `401` or `403`                     | `FORBIDDEN`      | `refused`  |
| Responds with a `5xx`, or throws any other error | `INTERNAL_ERROR` | `retrying` |
| Responds with another status                     | `BAD_REQUEST`    | `refused`  |
| Returns any other value                          | `INTERNAL_ERROR` | `retrying` |

`onSubscribe` responds with a status when it returns a `Response`, throws a `Response`, or throws Hono's `HTTPException`. An `HTTPException` must be thrown. Any other return value, such as a returned `HTTPException`, `null` or `false`, is an error. The client retries the topic, and Void logs the error.

`ctx.user` is the signed-in user, or `null`. To allow only signed-in users, return a `401`:

```ts
if (!ctx.user) return new Response(null, { status: 401 });
```

Each visible tab retries all its `retrying` topics together, after a random delay. The maximum delay doubles with each attempt, up to 30 seconds. If new topics are waiting too, requests with retries and requests without them alternate.

#### Many Topics On One Page

The client subscribes to up to 100 topics in one request by default. Void calls `onSubscribe` for all of them at the same time, and responds when the last call finishes. Set a timeout in `onSubscribe`, because one slow call delays the other topics of its request.

If `onSubscribe` calls a service, one tab can start 100 calls at the same time. A Worker waits for [at most six responses at a time](https://developers.cloudflare.com/workers/platform/limits/#simultaneous-open-connections), and the other calls queue. If the service is slow, calls can time out in the queue. For pages with many topics, load the reader's permissions once per request with a [request cache](./request-state.md#a-request-cache), and use them for every topic.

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

`void/live/client` reports a revoked subscription as `refused` with `REVOKED` and stops calling its `onEvent`. Clients from earlier versions don't handle the `revoked` event: the subscription stops receiving events without the client reporting it, and when the client reconnects and subscribes again, `onSubscribe` decides.

## Forwarding A Stream

Use a [relay](#relay-topics-from-another-app) when the other app can share a subscription across viewers. If it needs to authorize and revoke each viewer separately, you can forward a stream per viewer using their credentials. Call `forwardLiveStream` from `void/live` for both GET and POST. Authenticate the viewer first. In this example, the app has already obtained a token for that viewer in Directory.

```ts
import { forwardLiveStream } from 'void/live';

function directoryStream(request: Request, token: string) {
  return forwardLiveStream(request, {
    authorize(topic) {
      if (topic !== 'announcements') {
        return new Response('Forbidden', { status: 403 });
      }
    },
    fetch(upstream) {
      const url = new URL('/live', 'https://directory.example');
      url.search = new URL(upstream.url).search;
      upstream.headers.set('authorization', 'Bearer ' + token);
      return fetch(new Request(url, upstream));
    },
  });
}
```

Keep the destination fixed. The helper builds a fresh request with the connection ID or the approved control operations. It omits the browser's headers and other query parameters. Directory still checks the connection owner and runs its own subscription policy. Revoke active subscriptions in Directory.

When your route has already decoded a control POST, pass the parsed JSON as `body`. Set `maxOperationsPerControlRequest` to match the upstream stream if it allows more than 100 operations.

## Limits

By default, a stream allows:

- `256` active subscriptions per browser connection
- `16,384` active subscriptions per topic
- `100` subscribe or unsubscribe operations per control request. `void/live/client` splits larger batches to fit the stream's limit. If the stream hasn't sent its limit within a second, the client sends at most 100 operations per request until it does.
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

`maxSubscriptionsPerTopic` can be at most `16,384`. Past the limit, a subscribe gets `TOPIC_FULL`, and the browser client [retries it](#subscription-status) until a place frees up. For larger broadcasts, use a dedicated realtime system.

A tab that closes without unsubscribing keeps its place until Void notices it's gone. A publish notices, and so does a check each topic runs every minute. Before a full topic refuses a subscriber, it also checks the 256 subscribers in its first Durable Object.

## Relay Topics From Another App

When another Void app owns live data, such as who's online, relay its topics into your stream instead of publishing copies. Name the app from `apps` in `void.config.ts`, the route that serves its stream, and the topics to relay:

```ts
// src/live.ts
import { defineLiveStream } from 'void/live';

export const live = defineLiveStream({
  id: 'app',
  relay: { dashboard: { path: '/live', topics: ['presence', 'Person:*'] } },
});
```

Your tabs subscribe to `dashboard:presence` or `dashboard:Person:1` like any topic, and `onSubscribe` still decides who may. A `*` segment matches one segment, and a `*` at the end matches the rest of the topic. Each relayed topic holds one subscription to the other app while any tab is subscribed, always as your app alone, and reconnects and resumes on its own. When it can't tell what it missed, its subscriptions report `live` with `missed: true` again. That includes the moment it first opens, so the first tab on a topic refetches once.

The other app has to allow it. [Live subscriptions](./calling-another-app.md#live-subscriptions) covers both sides, who a subscription is for, its limits and its cost.

## Delivery Semantics

Events are ordered within a topic and delivered at most once. That holds for large topics too: Void sends each event to every part before it sends the next, so subscribers in different parts may receive an event a few milliseconds apart, each in publish order. Deploys, rollbacks, restarts, and reconnects can drop live state, so clients may miss events. A connection or part of a large topic that doesn't answer in time misses that event, and `publish()` still resolves: retrying would deliver it twice to everyone else. `revoke()` rejects instead when a part doesn't answer, because a revoke must hold, so call it again. Raw HTTP clients must resubscribe after reconnecting.

Each event carries a `cursor`. A raw HTTP client can resubscribe with `resume` set to the last cursor it saw. The result then has `missed: true` when the topic published since, or when Void can't tell, for example after the topic restarted. For its first subscribe, the client can send [`since`](#changes-before-the-first-subscribe) instead, the time when the server read its data. If the operation has both, Void uses `resume`. If `since` isn't a number of at least 0, the result is `BAD_REQUEST`. If you sent `since` and the result has no `missed`, the Worker has an earlier Void version, so fetch the data again. When `revoke()` removes a subscription, its connection receives a `revoked` event whose data is `{ subscriptionId, topic, code: 'REVOKED' }`. When a relayed topic can't tell what it missed, each of its subscriptions receives a `missed` event whose data is `{ subscriptionId, topic }`. Each stream starts with a `ready` event whose data is `{ maxOperationsPerControlRequest, generation }`, so a client can size its control requests to the stream's limit. Send `generation` back in each control request body, next to `connectionId` and `operations`. A request for a stream that has since closed or reconnected is then refused with `CONNECTION_CLOSED` before it changes any subscription, so a slow request can't undo what the client subscribed to on the new stream. Without `generation`, the server applies the request to whichever stream is open when it arrives, so wait for its answer before you send requests on a new stream.

For replay, store events in your application and use `eventId` and `lastEventId` to resume. Void does not store events or manage client state.

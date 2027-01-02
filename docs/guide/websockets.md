---
description: 'Send typed messages between the server and connected clients. Each route keeps its state in a Durable Object.'
outline: deep
---

# WebSockets

Give each chat room a URL such as `/chat/lobby`. People connected to that URL can send each other typed messages, and each room keeps its own state in a Cloudflare Durable Object.

WebSocket routes require a native Void app targeting Cloudflare.

## Route files

Create WebSocket routes in `routes/` using `.ws.ts`, `.ws.tsx`, `.ws.js`, `.ws.jsx`, `.ws.mts`, or `.ws.mjs`:

```text
routes/
  chat/[room].ws.ts
  notifications.ws.ts
```

Use `.ws.tsx` or `.ws.jsx` when a handler contains JSX, such as rendering HTML fragments to send to connected clients. See [JSX handlers](./server-routing.md#jsx-handlers) for the JSX runtime.

Filename rules match regular server routes:

- `index.ws.ts` becomes the parent path
- `[id].ws.ts` adds a dynamic `[id]` segment
- `[...slug].ws.ts` becomes a catch-all
- route groups like `(marketing)/chat.ws.ts` are ignored in the URL
- `chat.dev.ws.ts` / `chat.prod.ws.ts` restrict the route to one environment

Place the environment suffix **before** `.ws`, as in `chat.dev.ws.ts`.

## `defineRoom()`

Use `defineRoom()` when clients should share a room or document identified by the route.

```ts
// routes/chat/[room].ws.ts
import * as v from 'valibot';
import { defineRoom } from 'void/ws';

const ClientMessage = v.variant('type', [
  v.object({ type: v.literal('chat.message'), text: v.string() }),
]);

const ServerMessage = v.variant('type', [
  v.object({
    type: v.literal('chat.message'),
    id: v.string(),
    text: v.string(),
    userId: v.string(),
  }),
  v.object({ type: v.literal('chat.joined'), userId: v.string() }),
]);

export default defineRoom({
  messages: {
    client: ClientMessage,
    server: ServerMessage,
  },
  onBeforeConnect(ctx) {
    if (!ctx.user) {
      return new Response('Unauthorized', { status: 401 });
    }
  },
  async onConnect(ctx) {
    await ctx.room.broadcast({ type: 'chat.joined', userId: ctx.user!.id }, [ctx.connection.id]);
  },
  async onMessage(ctx, event) {
    await ctx.room.broadcast({
      type: 'chat.message',
      id: crypto.randomUUID(),
      text: event.text,
      userId: ctx.user!.id,
    });
  },
});
```

`defineRoom()` adds room helpers to the hook context:

- `ctx.room.broadcast(event, excludeIds?)`: sends to every open connection. It skips connections that are closing, such as the one in `onClose`.
- `ctx.room.getConnections()`: returns every open connection. Like `broadcast`, it leaves out connections that are closing, even if the browser hasn't answered the close yet.
- `ctx.room.getConnection(id)`: returns the open connection with that ID, or `undefined`.
- `ctx.connection.send(event)`
- `ctx.connection.close(code?, reason?)`: closes the connection. `onMessage` gets nothing the client sends after that, including messages that were already on their way.
- `ctx.connection.setState(data)`

Add `actions` when other server code should reach the room. See [Server-side actions](#server-side-actions).

## `defineWebSocket()`

Use `defineWebSocket()` when each connection is handled independently instead of as a shared room.

```ts
// routes/notifications.ws.ts
import * as v from 'valibot';
import { defineWebSocket } from 'void/ws';

export default defineWebSocket({
  messages: {
    client: v.object({ type: v.literal('notifications.ack'), id: v.string() }),
    server: v.object({ type: v.literal('notifications.item'), title: v.string() }),
  },
  onBeforeConnect(ctx) {
    if (!ctx.user) {
      return new Response('Unauthorized', { status: 401 });
    }
  },
  async onConnect(ctx) {
    await ctx.socket.send({ type: 'notifications.item', title: 'Connected' });
  },
});
```

## Client

Use `connect()` from `void/ws` on the client:

```ts
import { connect } from 'void/ws';

const socket = connect('/chat/[room]', {
  params: { room: 'general' },
});

socket.on('message', (event) => {
  if (event.type === 'chat.message') {
    console.log(event.text);
  }
});

socket.send({ type: 'chat.message', text: 'hello' });
```

`connect()` resolves relative URLs against the current origin and automatically uses `ws:` or `wss:`. It also buffers messages until the socket opens and reconnects by default.

### Reconnecting

When the connection drops, `connect()` waits a random time up to `reconnectDelayMs` (default `1000`) and reconnects. Each failure in a row doubles that limit, up to 30 seconds. The random wait spreads clients out, so every open tab doesn't reconnect at the same moment after a deploy. When the browser comes back online or the tab becomes visible again, `connect()` reconnects at once instead of waiting.

```ts
const socket = connect('/chat/[room]', {
  params: { room: 'general' },
  reconnectDelayMs: 500, // first retry within half a second
  maxReconnectAttempts: 10, // give up after 10 failures in a row
});
```

Set `reconnect: false` to handle drops yourself. Earlier versions retried every `reconnectDelayMs` without the random wait.

`connect()` reconnects after every close, whatever its code. When a close should be final, such as a room closing a revoked session with `4001`, call `socket.close()` from your `close` listener:

```ts
socket.on('close', (event) => {
  if (event.code === 4001) {
    socket.close(); // signed out: don't reconnect
  }
});
```

### Connection status

Show people whether the chat is live. `socket.status` is where the socket stands now, and `socket.on('status', handler)` hears every change after that:

```ts
import { connect, type VoidSocketStatus } from 'void/ws';
// showBadge is your own UI function.
import { showBadge } from './badge';

const socket = connect('/chat/[room]', { params: { room: 'general' } });

function render(status: VoidSocketStatus) {
  switch (status.state) {
    case 'connecting':
      return showBadge('Connecting…');
    case 'open':
      return showBadge('Live');
    case 'retrying':
      return showBadge(`Retrying in ${Math.ceil((status.retryAt - Date.now()) / 1000)} s`);
    case 'paused':
      return showBadge('Paused');
    case 'closed':
      return showBadge('Offline');
  }
}

render(socket.status);
socket.on('status', render);
```

| State        | Meaning                                                                                                     |
| ------------ | ----------------------------------------------------------------------------------------------------------- |
| `connecting` | A socket is opening. `connect()` starts here, before you can add a listener, so read `socket.status` first. |
| `open`       | The socket is up.                                                                                           |
| `retrying`   | The socket dropped. It reconnects at `retryAt` (epoch milliseconds), and `close` is the drop.               |
| `paused`     | The tab is hidden, and the socket was [released](#hidden-tabs) or a reconnect waits for the tab.            |
| `closed`     | You called `close()`, or `maxReconnectAttempts` ran out.                                                    |

The states are similar to a [live subscription's status](./live.md#subscription-status), so one badge component can cover both. A socket is `open` where a subscription is `live`. A socket's `retrying` carries the `close` where a subscription's carries an `error`. A socket has no `refused`, and a subscription has no `closed`.

### Hidden tabs

By default a hidden tab keeps its socket. To free it while nobody's looking, set `releaseHiddenAfter` in milliseconds:

```ts
connect('/chat/[room]', { params: { room: 'general' }, releaseHiddenAfter: 60_000 });
```

Once the tab has been hidden that long, `connect()` closes its socket with code `1000`, and the status goes `paused`. The room's `onClose` runs, and `socket.on('close')` hears `{ code: 1000, reason: 'tab hidden' }`. Messages you `send()` while it's paused wait in the buffer. When the tab is visible again, `connect()` reopens the socket at once and sends them. With `releaseHiddenAfter` set, a socket that drops while the tab is hidden also waits for the tab before it reconnects. With `reconnect: false`, `connect()` never releases the socket, because nothing would reopen it.

### Heartbeat

After a laptop sleeps, its socket can be half-open: it still looks open, but nothing reaches the room, and messages you send are lost until the network notices, which can take minutes. Turn on the heartbeat to catch that:

```ts
// Ping when the tab becomes visible or the browser comes back online:
connect('/chat/[room]', { params: { room: 'general' }, heartbeat: 'wake' });

// Also ping every 30 seconds while the tab is visible:
connect('/chat/[room]', { params: { room: 'general' }, heartbeat: 30_000 });
```

If no pong arrives within 10 seconds, `connect()` treats the socket as dropped: `socket.on('close')` hears `{ code: 1006, reason: 'heartbeat timeout', wasClean: false }`, and the socket reconnects with the usual backoff. Messages sent after that wait for the new socket. Outside a browser, as in Node, there's no tab or `online` event, so only a numeric `heartbeat` pings.

Every room and `defineWebSocket()` route answers the ping in the Cloudflare runtime, using [WebSocket auto-response](https://developers.cloudflare.com/durable-objects/api/state/#setwebsocketautoresponse). The ping doesn't wake a hibernating room, doesn't run `onMessage`, and never reaches your message schema or `socket.on('message')`. Cloudflare's [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) doesn't charge duration for auto-responses, but it counts incoming WebSocket messages toward requests, at one request per 20 messages, so an interval of 30 seconds is about 144 requests a day for each tab that stays visible all day.

If you turn the heartbeat on against a server that isn't a Void room, that server must answer the raw text `void:ping` with `void:pong`.

### Custom sockets

`connect()` uses the global `WebSocket` by default. Supply `createWebSocket` to choose another implementation. For example, a Node client can send authentication headers when opening a socket. Browsers do not support custom headers on that request.

This Node client connects to an app behind Cloudflare Access with [undici](https://undici.nodejs.org/)'s `WebSocket`:

```ts
import { WebSocket } from 'undici';
import { connect } from 'void/ws';

const socket = connect('/notifications', {
  baseURL: 'https://app.example.com',
  createWebSocket: (url, protocols) =>
    new WebSocket(url, {
      protocols,
      headers: { 'cf-access-token': process.env.CF_ACCESS_TOKEN ?? '' },
    }),
});
```

`connect()` calls `createWebSocket` with the resolved `ws:` or `wss:` URL on every connect and reconnect, so read short-lived tokens inside it. The socket it returns must implement the standard WebSocket API.

If the factory throws on the first call, `connect()` throws. During reconnects, the socket reports the error to `socket.on('error', handler)` and retries with the same backoff and attempt limit.

## Typed messages

Define schemas for messages sent by the client and server:

- `messages.client` validates what the browser may send
- `messages.server` validates what the server may send
- `onMessage()` receives the parsed, validated client event
- `ctx.room.broadcast()`, `ctx.connection.send()`, and `ctx.socket.send()` are typed from `messages.server`
- `connect()` infers route params, outgoing client messages, and incoming server messages from generated route types

Messages are JSON events, or bytes when a schema accepts `Uint8Array` (see [Binary messages](#binary-messages)). Raw strings are not supported. The raw string `void:ping` is the [heartbeat](#heartbeat), which the runtime answers before your room sees it.

### Binary messages

Some data is already bytes, such as a CRDT update or an encoded cursor position. To send it without converting it to JSON, add `Uint8Array` to a message schema. The room and the client then exchange it as a binary WebSocket message, and JSON events keep working alongside it.

```ts
// routes/docs/[doc].ws.ts
import * as v from 'valibot';
import { defineRoom } from 'void/ws';

const Update = v.instance(Uint8Array);

export default defineRoom({
  messages: {
    client: v.union([Update, v.object({ type: v.literal('hello') })]),
    server: v.union([Update, v.object({ type: v.literal('joined'), userId: v.string() })]),
  },
  async onMessage(ctx, event) {
    if (event instanceof Uint8Array) {
      // Pass the update on to everyone else in the document.
      await ctx.room.broadcast(event, [ctx.connection.id]);
      return;
    }
    await ctx.room.broadcast({ type: 'joined', userId: ctx.user?.id ?? 'anonymous' });
  },
});
```

On the client, `send()` takes the bytes and `message` listeners receive them. Check with `instanceof` to tell them apart from JSON events:

```ts
import { connect } from 'void/ws';
// applyUpdate and localUpdate are your own document code.
import { applyUpdate, localUpdate } from './doc';

const socket = connect('/docs/[doc]', { params: { doc: 'readme' } });

socket.on('message', (event) => {
  if (event instanceof Uint8Array) {
    applyUpdate(event);
  } else {
    console.log(`${event.userId} joined`);
  }
});

socket.send({ type: 'hello' });
socket.send(localUpdate());
```

- `onMessage` receives a binary message as a `Uint8Array`. When the client schema doesn't accept one, the room closes the connection with `1007 Invalid message`, as it does for any message that fails validation.
- `ctx.room.broadcast()`, `ctx.connection.send()` and `ctx.socket.send()` send a `Uint8Array` as a binary message. Every other event is sent as JSON.
- `connect()` sets the socket's `binaryType` to `'arraybuffer'` and passes each binary message to `message` listeners as a `Uint8Array`. A [custom socket](#custom-sockets) must support `binaryType`.
- Other typed arrays, `ArrayBuffer` and `Blob` are not sent as bytes. Wrap them in a `Uint8Array`.
- In tests, [`t.room()`](./testing.md#rooms) connections send and receive bytes the same way.

Earlier versions decoded a binary message as UTF-8 JSON. A room whose client schema accepts no `Uint8Array` now closes it with `1007`.

## Authentication

When Void auth is enabled, every WebSocket hook receives the current user as `ctx.user`, or `null` for an anonymous connection. Use `onBeforeConnect` to reject unauthenticated clients.

Connections from another origin are anonymous unless that origin is in your auth `trustedOrigins`. If you read your own cookies from `ctx.request` in `onBeforeConnect`, check its `Origin` header yourself.

`ctx.user` identifies the user who opened the connection. If someone signs out or their role changes while the socket is open, that value still describes their original session. Check your current records in `onMessage` when a ban or role change matters. To disconnect the user, call `ctx.connection.close()` in a room or `ctx.socket.close()` in `defineWebSocket()`. `connect()` reconnects after any close, so pass a code your client [stops on](#reconnecting), such as `4001`.

To take connections from another Void app instead of from people, export `allowApps` from the route file. It then turns everyone else away, for every request that reaches the file, and closes the connections people already have. See [Calling Another App](./calling-another-app.md#websockets).

## Server-side actions

Suppose a user signs out while they have a WebSocket open in another tab. You can close that connection as soon as you revoke the session. Give the room a `revokeSession` action and save the authenticated session ID when each connection opens.

```ts
// routes/relay/[accountId].ws.ts
import * as v from 'valibot';
import { getSession } from 'void/auth';
import { defineRoom } from 'void/ws';

const ClientMessage = v.object({ type: v.literal('relay.ping') });
const ServerMessage = v.object({ type: v.literal('relay.message'), text: v.string() });

export default defineRoom({
  messages: { client: ClientMessage, server: ServerMessage },
  onConnect(ctx) {
    // The id comes from the authenticated session, never from client input.
    const session = getSession()?.session;
    if (session) {
      ctx.connection.setState({ sessionId: session.id });
    }
  },
  actions: {
    async revokeSession(ctx, sessionId: string, code: number) {
      let closed = 0;
      for (const connection of ctx.room.getConnections()) {
        const state = connection.state as { sessionId?: string } | undefined;
        if (state?.sessionId !== sessionId) continue;
        connection.close(code, 'session revoked');
        closed += 1;
      }
      return { closed };
    },
    async announce(ctx, text: string) {
      await ctx.room.broadcast({ type: 'relay.message', text });
    },
  },
});
```

Now call `revokeSession` from the code that revokes the user’s session. Use `getRoom()` from `void/ws/server` in a route, auth hook, queue consumer, or cron job.

```ts
import { getRoom } from 'void/ws/server';

// Better Auth's databaseHooks.session.delete.after, or any other server code
const room = getRoom('/relay/[accountId]', { params: { accountId } });
const { closed } = await room.actions.revokeSession(session.id, 4001);
```

The account ID selects the same room the browser joined with `connect()`, including any custom room `key`. The result tells you how many of that session’s connections were closed. The room drops anything they still send, even if a client ignores the close. To keep those clients from reconnecting, have them [call `socket.close()`](#reconnecting) when they hear `4001`.

Use the session ID from `getSession()` or your own records at both ends. A client can choose any ID in a URL or message. Trusting that ID could disconnect someone else.

- Annotate each action parameter. Arguments and results are typed from the definition, and an unannotated parameter is `never`.
- Actions receive `ctx.id`, `ctx.params`, `ctx.env`, `ctx.storage` and `ctx.room`. There is no `ctx.request` or `ctx.user`: other server code is the caller, so authorize the decision where you make it.
- `ctx.room.broadcast()` and connection `send()` accept any event inside an action. The server message schema still validates it at runtime.
- Arguments cross a Durable Object boundary, so pass structured-clone data, not callbacks or class instances.
- An unknown action name or a handler error rejects the call. An unknown route, a `defineWebSocket()` route or a missing param throws before any Durable Object is contacted.
- Do not call an action from the same room's own hooks. Use `ctx.room` there; a call from inside the room waits on the room itself.

`getRoom()` reads the current runtime env, so it works in any handler Void runs. Outside one, pass the bindings object you already hold:

```ts
getRoom('/relay/[accountId]', { params: { accountId }, env: bindings });
```

## Hooks

Both `defineRoom()` and `defineWebSocket()` support:

- `onBeforeConnect(ctx)`: return a `Response` to reject the upgrade
- `onConnect(ctx)`: runs after the socket is accepted
- `onMessage(ctx, event)`: receives the validated client event
- `onClose(ctx, details)`: receives `{ code, reason, wasClean }`
- `onRequest(ctx)`: handles ordinary HTTP requests to the same path

The upgrade, each message and each close run as separate [requests](./request-state.md#what-counts-as-a-request), so request locals start fresh in every hook call.

Void completes the WebSocket close handshake automatically. Use `onClose` for application cleanup;
you do not need to close the socket again in this hook.

In `onClose`, `ctx.room.getConnections()` doesn't include the connection that closed, so counting it
tells you how many are still connected. Earlier versions still included it in a deployed app. If your
`onClose` subtracts one from the count, remove that.

Every hook receives a context with:

- `ctx.id`: deterministic route instance id
- `ctx.params`: matched route params, percent-decoded. Void rejects a request whose params have a malformed escape, such as `/chat/100%`, with `400` before any hook runs.
- `ctx.user`: resolved auth user or `null`
- `ctx.request`: the HTTP request in `onBeforeConnect`, `onConnect`, and `onRequest`. In `onMessage` and `onClose`, it is a placeholder without headers, cookies, or query. To keep request data, save it in `onConnect` with `ctx.connection.setState()` in rooms or `ctx.socket.setState()` in `defineWebSocket()`. Read it later from `ctx.connection.state` or `ctx.socket.state`.
- `ctx.env`
- `ctx.storage`

`ctx.params` is a `Record<string, string>`. To read a route's params by name, cast it with `WebSocketParams` and the route's pattern:

```ts
// routes/hosts/[host].ws.ts
import * as v from 'valibot';
import { defineRoom, type WebSocketParams } from 'void/ws';

type Params = WebSocketParams<'/hosts/[host]'>; // { host: string }

export default defineRoom({
  messages: {
    client: v.object({ type: v.literal('ping') }),
    server: v.object({ type: v.literal('pong'), host: v.string() }),
  },
  async onMessage(ctx) {
    const { host } = ctx.params as Params;
    await ctx.connection.send({ type: 'pong', host });
  },
});
```

TypeScript reports a pattern that no WebSocket route uses, and a param name the route doesn't have.

Keep IDs and small flags in connection state. Cloudflare restores that state when a hibernating socket wakes up. The serialized attachment has a 16 KiB limit shared with the route params, user and session. Custom auth fields count toward it too. `setState()` throws if the total exceeds the limit.

For larger data, store a record in `ctx.storage` keyed by `ctx.connection.id` (`ctx.socket.id` in `defineWebSocket()`). Delete it in `onClose`. A room that restarts can drop its connections without running `onClose`, and its [storage lasts](#room-storage), so also delete records whose connection is no longer in `ctx.room.getConnections()`.

If a route does not define `onRequest()`, non-WebSocket requests return `426 Upgrade Required`.

## Room storage

`ctx.storage` is the room's own [Durable Object storage](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/), with key-value methods and SQLite through `ctx.storage.sql`. For example, a chat room can keep its history and send it to everyone who joins:

```ts
// routes/chat/[room].ws.ts, using the schemas from defineRoom() above
export default defineRoom({
  messages: { client: ClientMessage, server: ServerMessage },
  async onConnect(ctx) {
    const history = (await ctx.storage.get<v.InferOutput<typeof ServerMessage>[]>('history')) ?? [];
    for (const message of history) {
      await ctx.connection.send(message);
    }
  },
  async onMessage(ctx, event) {
    const message = {
      type: 'chat.message' as const,
      id: crypto.randomUUID(),
      text: event.text,
      userId: ctx.user?.id ?? 'anonymous',
    };
    const history = (await ctx.storage.get<v.InferOutput<typeof ServerMessage>[]>('history')) ?? [];
    await ctx.storage.put('history', [...history, message].slice(-50));
    await ctx.room.broadcast(message);
  },
});
```

A room keeps its storage through restarts, deploys and rollbacks, on your own Cloudflare account and on a Void platform. A rollback changes the code and leaves the data, so a room must be able to read what a newer or older version of it saved. When you use SQL, create tables with `CREATE TABLE IF NOT EXISTS`.

Inside `ctx.storage.transaction()`, query PostgreSQL or MySQL with `db` from `void/db`. [Create a `createDb()` client inside the callback](./durable-state.md#query-in-a-storage-transaction).

On a Void platform:

- Removing a route makes its rooms inactive. Adding it back with the same [name](#move-a-route-while-keeping-its-state) restores their data. To delete the data for good, [delete the class](./durable-state.md#delete-a-class-you-no-longer-use).
- A project can have 32 Durable Object classes. Each WebSocket route counts as one, as do [`void/live`](./live.md) and each class in [`durable-objects/`](./durable-state.md). Removed classes count until you [delete them](./durable-state.md#delete-a-class-you-no-longer-use).

::: warning Upgrading a Void platform
Earlier platform releases started every room empty on each deploy. After you upgrade the platform, the first deploy of an app does that one last time. Until the platform removes the previous deployment, you can [roll back](./deployment.md#logs-and-rollback) to it to reach its rooms.

People connected during that first deploy stay in the previous deployment's rooms. Their connections remain open but hear nothing from the new ones, so ask them to reload. The same happens if you roll back to a deployment from before the upgrade.

Before that deploy, check that:

- Your rooms don't rely on starting empty. A `CREATE TABLE` without `IF NOT EXISTS` succeeds on the first deploy and fails on the next.
- The app has at most 32 Durable Object classes. Earlier releases didn't count WebSocket routes, so an app with more could deploy. Now the deploy is refused, and the live app keeps running. Combine routes to get under the limit.
:::

### Open connections during a deploy

People stay in the same room when you deploy. A quiet room switches to the new code the next time it wakes, and its connections stay open. A busy room can keep running the old code for [up to five minutes](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/). Then it restarts, its connections drop, and `connect()` [reconnects](#reconnecting).

## Move a route while keeping its state

Before moving a deployed route, run `void info`. For `routes/chat/[room].ws.ts`, the output includes:

```text
To preserve this resource when moving its code, add this to 'defineRoom':
  name: "chat-room",
```

Add the displayed name to your existing definition:

```ts
export default defineRoom({
  name: 'chat-room',
  messages: { client: ClientMessage, server: ServerMessage },
  // Keep your existing hooks.
});
```

Move the file to `routes/rooms/[room].ws.ts`, update clients to connect to `/rooms/[room]`, and deploy normally. Keep the same parameter names and values: room `general` still uses its existing storage. The Worker class and binding stay the same on both Cloudflare and Void platform deployments, and so does the migration history on Cloudflare.

Both `defineRoom()` and `defineWebSocket()` accept optional `name`. Use a static string, inline or in a local `const`. Each route must produce a distinct Worker class; changing the name selects a different resource. If you already moved a route, `void info` also shows unmatched identities recorded in `void.lock.json`. Identify the original resource before adopting its suggested name; otherwise restore the original source and discover the name there.

### Rename a route parameter

By default, the instance key includes parameter names. `/chat/[room]` with `room: 'general'` uses `room=general`; a route without parameters uses `default`. Multiple parameters are joined in route order, for example `team=acme&room=general`. If a multi-parameter route has a value containing `&`, its key uses a versioned encoding to keep rooms separate.

If you also rename `[room]` to `[id]`, preserve the old key explicitly:

```ts
// routes/rooms/[id].ws.ts
export default defineRoom({
  name: 'chat-room',
  key: ({ params }) => `room=${params.id}`,
  messages: { client: ClientMessage, server: ServerMessage },
  // Keep your existing hooks.
});
```

Clients now connect to `/rooms/[id]` with `params: { id: 'general' }`. The key remains `room=general`, so `ctx.id` and storage stay the same. Returning only `params.id` would select a different instance.

`key` is optional on both WebSocket helpers. It must return a string synchronously and consistently for the same parameters. Preserve the complete old key when migrating multiple parameters. Keep the callback stable after deployment.

## Constraints

Each socket connects to one route instance. To switch rooms, close the current connection and open another. For publishing to multiple topics, see [Live Event Streams](./live.md).

## Testing {#testing}

To connect to a room from Vitest, use `t.room()` from `void/testing`. See [Rooms](./testing.md#rooms) in Testing.

## Deployment

WebSocket routes work on Cloudflare and Void platform deployments. Commit `void.lock.json` when Void adds a binding or migration. If you deploy to your own Cloudflare account, do not delete or reorder deployed migration steps.

On a Void platform, a deploy or rollback changes your rooms' code and [keeps their storage](#room-storage). Platform releases before this started rooms empty on every deploy, and the first deploy after you upgrade the platform does so one last time.

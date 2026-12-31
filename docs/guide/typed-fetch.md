---
description: 'Call your API from the client with a typed fetch that checks paths, request bodies, and response types.'
outline: deep
---

# Typed Fetch

Import `fetch` from `void/client` for route autocomplete, checked request bodies, and inferred response types.

## Basic Usage

```ts
import { fetch } from 'void/client';

// GET: return type inferred from your handler
const users = await fetch('/api/users');

// POST: body type-checked against your handler's validator
await fetch('/api/users', {
  method: 'POST',
  body: { name: 'Alice', email: 'alice@example.com' },
});

// Dynamic params interpolated from the route pattern
const user = await fetch('/api/users/[id]', {
  params: { id: '42' },
});
```

Route patterns use the same brackets as your filenames.

## What Gets Type-Checked

The client constrains every part of the request:

- **Paths:** only routes defined in `routes/` are accepted. Typos fail at compile time.
- **Methods:** only methods exported from the route file are allowed. If a file only exports `GET`, passing `method: "POST"` is an error.
- **Body, query, params:** when your handler uses [`defineHandler.withValidator()`](./server-routing.md#validation), validator schemas become the input types and the client enforces them at the call site.
- **Response type:** the return type matches what your handler returns after [JSON serialization](./type-safety.md#serialization).

Omitting `method` sends GET. For a route without a GET handler, specify a supported method, such as `{ method: 'POST' }`.

## Query Parameters

Pass `query` for GET requests with search parameters:

```ts
// routes/api/search.ts
export const GET = defineHandler.withValidator({
  query: z.object({ q: z.string(), page: z.string().optional() }),
})((c, { query }) => {
  return { results: [], term: query.q };
});

// Client: query is type-checked
const data = await fetch('/api/search', {
  query: { q: 'hello' },
});
// data: { results: never[]; term: string }
```

## Error Handling

Responses with a `4xx` or `5xx` status throw a `FetchError`:

```ts
import { fetch, FetchError } from 'void/client';

try {
  await fetch('/api/users/[id]', { params: { id: '999' } });
} catch (e) {
  if (e instanceof FetchError) {
    console.log(e.status); // 404
    console.log(e.data); // parsed response body
    console.log(e.response); // raw Response
  }
}
```

## Options

| Option    | Type                     | Description                                                |
| --------- | ------------------------ | ---------------------------------------------------------- |
| `method`  | `string`                 | HTTP method. Defaults to `"GET"`.                          |
| `body`    | `object`                 | Request body (auto-serialized as JSON).                    |
| `query`   | `Record<string, string>` | Query string parameters.                                   |
| `params`  | `Record<string, string>` | URL path parameters (`[id]` segments).                     |
| `headers` | `HeadersInit`            | Additional request headers.                                |
| `signal`  | `AbortSignal`            | Abort signal.                                              |
| `baseURL` | `string`                 | Base URL prepended to the path. Useful for external calls. |
| `retry`   | `number`                 | Number of retry attempts (default: 1 for GET).             |
| `timeout` | `number`                 | Request timeout in milliseconds.                           |

## Isomorphic Fetch During SSR

`fetch()` also works in server-side rendering and route handlers. Calls to your app run without an HTTP round-trip.

```ts
// src/main.ssr.tsx
import { fetch } from "void/client";
import { defineRender } from "void";

export default defineRender(async (c, assetTags) => {
  // This calls your API route directly with no HTTP request
  const data = await fetch("/api/users");

  const html = renderToString(<App users={data} />);
  return new Response(html, {
    headers: { "content-type": "text/html" },
  });
});
```

Server-side calls that a request makes to your app run as its visitor. Each of these headers that a call doesn't set comes from the incoming request: `cookie` and `authorization`, the `cf-access-jwt-assertion` header of [Cloudflare Access](./auth.md#cloudflare-access), and the `void-access-*` headers that a Void platform adds for a [visitor it verified](./platform/administration/zero-trust.md#what-your-app-receives). For an external `baseURL`, supply authentication headers explicitly.

A call that sets an Access header of another user gets none of the visitor's cookies or Access headers. It still gets the visitor's `authorization`, unless it sets its own. When Access signs a user in for a call, the sign-in lasts for that call only: it saves [no session](./auth.md#cloudflare-access), and ends none.

A call has no more rights than the request that made it. In an app that uses `void/auth`, a `POST` or other write, or a WebSocket connection, from another origin doesn't sign the visitor in. Its calls then forward no Access headers and no cookies, including your own cookies, because Void can't tell which ones sign someone in. To allow an origin, add it to [`trustedOrigins`](./auth.md#customization). Calls that your auth configuration makes before Void has decided who is signed in, such as in a `trustedOrigins` function, don't forward them either.

A [WebSocket room](./websockets.md), cron job or queue consumer has no request to forward, so its calls run without a user unless you set the headers.

Each call is a [request](./request-state.md#what-counts-as-a-request) of its own, also when it runs for the same visitor. It has its own `requestLocal()` values, and `getUser()` returns the user of the headers it was sent with. In the code that made the call, both stay as they were:

```ts
// routes/api/summary.ts
import { defineHandler } from 'void';
import { getUser } from 'void/auth';
import { fetch } from 'void/client';
import { env } from 'void/env';

export const GET = defineHandler(async () => {
  const reports = await fetch('/api/reports', {
    headers: { authorization: `Bearer ${env.REPORTS_TOKEN}` },
  });
  return { reports, name: getUser()?.name }; // still the visitor's name
});
```

This call sets only `authorization`, so it also sends the visitor's `cookie`. With Void's auth, `getUser()` in `/api/reports` is then the visitor too, and your own code checks the token.

To give a route a value from the caller, send it in the request. The call uses the same D1 session as its caller, and work that it passes to `waitUntil()` keeps running as long as the caller's own.

With PostgreSQL or MySQL, each call that queries opens its own database connection, even inside `db.transaction()`, and closes it when the call ends. It doesn't see what an open transaction of its caller wrote. A call that doesn't query opens none.

Opening a connection takes a few round trips to the database, so call a shared function instead of a route where that matters. A Worker can have [six connections open at once](https://developers.cloudflare.com/workers/platform/limits/#simultaneous-open-connections). Further calls wait for one to close. Don't make calls inside a transaction that make calls inside a transaction themselves: once six wait for each other, none can finish.

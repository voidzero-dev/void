---
description: 'Read and write JSON in Cloudflare Workers KV. Give each collection its own key prefix and value type.'
outline: deep
---

# Key-Value Storage

Store a public author profile in [Cloudflare Workers KV](https://developers.cloudflare.com/kv/) so your blog can look it up by username. A typed map gives every profile the same value type and a shared key prefix.

## Typed Maps

```ts
// src/authors.ts
import { kv } from 'void/kv';

type Author = { name: string; bio: string };
export const authors = kv.map<Author>('authors');
```

When an author saves their profile, write it under their username:

```ts
await authors.put('alice', { name: 'Alice', bio: 'I write about wildflowers.' });
```

The profile is stored as JSON under `authors:alice`. Read it from your author route:

```ts
// routes/api/authors/[username].ts
import { defineHandler } from 'void';
import { authors } from '../../../src/authors';

export const GET = defineHandler(async (c) => {
  const username = c.req.param('username');
  const author = username ? await authors.get(username) : null;
  return author ? c.json(author) : c.notFound();
});
```

Once the profile is available, `/api/authors/alice` returns Alice’s name and bio. An unknown username returns `404`. Use `authors.list()` to list usernames with the `authors:` prefix removed, or `authors.delete('alice')` to remove the profile.

## Basic Operations

### Put

For a one-off key, use `kv` directly. For example, cache the public author count for an hour:

```ts
import { kv } from 'void/kv';

await kv.put('stats:authors', 12, { ttl: 3600 });
```

`ttl` is a duration in seconds. To expire a key at a specific time, pass `expiration` as a Unix timestamp in seconds instead.

### Get

```ts
const count = await kv.get<number>('stats:authors');
```

A missing or expired key returns `null`. Void decodes JSON on read, so a stored number stays a number and a stored string such as `"123"` stays a string. If another client wrote plain text that isn’t valid JSON, Void returns the raw string.

### Get Many Keys

To show every commenter on a post, pass their usernames as an array. Void reads them in one KV call instead of one call per author:

```ts
const commenters = await authors.get(['alice', 'bob', 'carol']);
const alice = commenters.get('alice'); // Author | null
```

The result is a `Map` from each username to its profile. A missing username maps to `null`. `kv.get<T>()` takes an array the same way. Cloudflare reads up to 100 keys per call, so Void splits a longer list into 100-key calls and returns one `Map`. In [remote development](./remote-dev.md), the proxy still reads each key with its own request.

### Delete

```ts
await kv.delete('stats:authors');
```

### List

To page through author keys directly, use their full prefix. Pass the returned cursor to get the next page.

```ts
const page = await kv.list({ prefix: 'authors:', limit: 100 });
if (!page.list_complete) {
  const next = await kv.list({ prefix: 'authors:', limit: 100, cursor: page.cursor });
}
```

### Get with Metadata

Attach metadata on write if you need to know when a value was calculated:

```ts
await kv.put('stats:authors', 12, {
  ttl: 3600,
  metadata: { updatedAt: new Date().toISOString() },
});

const { value, metadata } = await kv.getWithMetadata<number, { updatedAt: string }>(
  'stats:authors',
);
```

`value` and `metadata` are both nullable. A typed map also accepts metadata. For `authors.getWithMetadata<M>()`, the map already supplies the value type, so you only pass the metadata type `M`.

For operations beyond this client, access the raw `KVNamespace` through `c.env.KV` in a route handler.

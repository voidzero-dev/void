---
description: 'Search your app’s own content by keyword and meaning with Cloudflare AI Search, and show each person only what they may read.'
outline: deep
---

# AI Search

Suppose people in your chat app want to find a message they half remember. [Cloudflare AI Search](https://developers.cloudflare.com/ai-search/) indexes the text you give it and finds it again by keyword, by meaning, or both. This guide builds that search, returning only messages from projects the person belongs to.

## Add the binding {#setup}

Declare a namespace in `void.config.ts`. It holds your app's indexes, which Cloudflare calls instances:

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  cloudflare: {
    ai_search_namespaces: [{ binding: 'SEARCH', namespace: 'chat' }],
  },
});
```

Run `void prepare` or start the dev server to generate the type for `c.env.SEARCH`.

## Open an index {#index}

`openSearchInstance()` returns an index and creates it the first time it's used:

```ts
// src/message-index.ts
import { openSearchInstance } from 'void/ai-search';
import type { AiSearchNamespace } from 'void/cloudflare';

export const openMessageIndex = (search: AiSearchNamespace) =>
  openSearchInstance(search, {
    id: 'messages',
    custom_metadata: [{ field_name: 'project', data_type: 'text' }],
  });
```

List every field you want to filter by in `custom_metadata`, up to five. The first use takes several seconds while Cloudflare creates the index. Later, changing this code doesn't change the index: call `index.update()`, which can index everything again.

Cloudflare can reuse the results of an earlier, similar search. It doesn't document whether that cache separates searches with different filters, so `openSearchInstance()` turns it off. Set `cache: true` only for an index everyone may read.

## Add a message {#add}

Give each message its own item, named after its thread:

```ts
// routes/api/messages.ts
import { defineHandler } from 'void';
import { openMessageIndex } from '../../src/message-index.ts';

export const POST = defineHandler(async (c) => {
  const message = await c.req.json<{ id: string; thread: string; project: string; text: string }>();
  const index = await openMessageIndex(c.env.SEARCH);
  await index.items.upload(`${message.thread}/${message.id}.md`, message.text, {
    metadata: { project: message.project },
  });
  return c.body(null, 202);
});
```

Names can have up to 128 characters. Uploading the same name again replaces the item, which is also how you change its metadata. Send every metadata value as a string, such as `String(count)`: Cloudflare refuses numbers and booleans, even for a `number` field.

Cloudflare indexes in the background and limits how fast you can add items. When we measured, one index refused more than about nine uploads a second with `You are being rate limited.` Upload from a [queue](./queues.md) when many arrive at once, so a refused upload is retried.

## Search what someone may read {#search}

Filter by the projects the signed-in person belongs to:

```ts
// routes/api/search.ts
import { defineHandler } from 'void';
import { requireAuth } from 'void/auth';
import { openMessageIndex } from '../../src/message-index.ts';
import { projectIdsFor } from '../../src/projects.ts';

export const GET = defineHandler(async (c) => {
  const user = requireAuth(c);
  const query = c.req.query('q');
  if (!query) {
    return c.json([]);
  }
  const index = await openMessageIndex(c.env.SEARCH);
  const { chunks } = await index.search({
    query,
    ai_search_options: {
      retrieval: {
        retrieval_type: 'hybrid',
        filters: { project: { $in: await projectIdsFor(user.id) } },
      },
    },
  });
  return c.json(chunks.map(({ item, text, score }) => ({ name: item.key, text, score })));
});
```

`retrieval_type` is `keyword`, `vector` or `hybrid`. Each chunk has the matching text, its score and the item's metadata. A search returns at most 50 chunks and has no further pages.

**Keep each `$in` list to 40 values.** Above that, Cloudflare refuses a keyword search, and a hybrid search silently returns only its vector matches. For someone in more projects, run one search for every 40 and merge the results. The whole filter must also be under 2,048 bytes of JSON.

**Never pass `undefined` or `null` in a filter.** Cloudflare can drop that condition and return everything. An empty `$in` list is safe: it matches nothing. Values can have up to 64 bytes. A longer stored value can match a filter for its first 64, so keep IDs shorter than that.

Compare a `number` or `text` field with a string, such as `{ seq: '5' }`. With a number, a keyword search finds nothing and gives no error. Ranges such as `$gte` accept numbers.

The index holds a copy of your data, and a change takes time to reach it. Check each result against your database before you show it.

See [filtering](https://developers.cloudflare.com/ai-search/configuration/retrieval/filtering/) for every operator, and the [binding reference](https://developers.cloudflare.com/ai-search/api/search/workers-binding/) for every option.

## Delete a thread {#delete}

`deleteSearchItems()` deletes every item whose name starts with a prefix. Cloudflare deletes one item at a time, so each call deletes at most 500 and tells you when it's done. Run it from a queue, and send the message again until it is:

```ts
// queues/deleted-threads.ts
import { defineQueue } from 'void';
import { deleteSearchItems } from 'void/ai-search';
import { queues } from 'void/queues';
import { openMessageIndex } from '../src/message-index.ts';

export default defineQueue<{ thread: string }>(async (batch, env) => {
  const index = await openMessageIndex(env.SEARCH);
  for (const message of batch.messages) {
    const { done } = await deleteSearchItems(index, { prefix: `${message.body.thread}/` });
    if (!done) {
      await queues['deleted-threads'].send(message.body, { delaySeconds: 30 });
    }
    message.ack();
  }
});
```

Cloudflare can list an item for a while after it's deleted. `done` stays `false` until it no longer does, so wait before calling again.

Stop adding messages to the thread first, because one added during a call can be missed. End the prefix with `/`, so deleting `thread-1` leaves `thread-10` alone. Cloudflare searches for the prefix anywhere in a name, so use thread IDs that aren't part of other names. If more than 5,000 names contain it, the call can fail. To delete everything, call `c.env.SEARCH.delete('messages')`. A running Worker that has already opened the index doesn't create it again, so call `c.env.SEARCH.create()` if you need it back at once.

## How soon a search finds it {#freshness}

Cloudflare indexes an upload in the background and publishes no delay for it. We measured short messages added to small indexes on Cloudflare in December 2026:

| Change                      | Keyword search   | Vector search        |
| --------------------------- | ---------------- | -------------------- |
| Find a new item             | About 25 seconds | About 2 minutes      |
| Stop finding old content    | About 25 seconds | 1½ minutes, up to 2½ |
| Stop finding a deleted item | About 3 seconds  | About 17 seconds     |

Larger indexes and bursts may take longer. Until a replacement is indexed, a search can return the item's old text and match its old metadata, which is why you check results before showing them. `index.items.uploadAndPoll()` waits until Cloudflare marks the item `completed`, but a vector search can still miss it for a while.

## Development {#development}

The dev server and [`createTestApp()`](./testing.md#built-app) use a local index, so you need no Cloudflare login. Adding, replacing and deleting items, metadata filters and keyword search all work, and new items are searchable at once. Dev items stay between restarts and are separate from deployed ones.

Some things need Cloudflare:

- A vector search throws, and a hybrid search returns only keyword matches.
- Only text can be indexed, and each item comes back whole instead of in chunks. Scores differ from Cloudflare's.
- `chatCompletions()`, query rewriting, reranking, and indexing a website, bucket or database throw.

The local index throws for a filter Cloudflare would refuse, drop or never match, and for a hybrid search with more than 40 `$in` values. Set `remote: true` on the binding to use the deployed namespace instead. `vp preview` always does.

## Deployment {#deployment}

`void deploy --platform cloudflare` creates the namespace if it doesn't exist. If you deploy with an API token, give it **Account → AI Search → Write**.

AI Search works on Workers Free and Workers Paid. An account can have 100 namespaces. Each index holds up to 100,000 items on Workers Free, or 500,000 with keyword search on Workers Paid. An account can have 100 indexes on Workers Free, or 5,000 on Workers Paid unless Cloudflare raises it. To go further, open more indexes and search up to 10 at once with `c.env.SEARCH.search()` and `instance_ids`.

Cloudflare bills for the text you index, storage and searches past a monthly allowance. See [limits and pricing](https://developers.cloudflare.com/ai-search/platform/limits-pricing/).

## Void platform {#void-platform}

A Void platform binds `cloudflare.ai_search_namespaces` once its administrator [turns AI Search on](/reference/cli/platform-installation#lifecycle-commands). Deploys to a platform without it fail before building. [`void platform status`](/reference/cli/platform#platform-features) shows whether yours has it.

Your project gets one namespace of its own, and the platform ignores `namespace`, so declare one binding. Your code doesn't change, and other projects can't reach your indexes. They stay in place when you deploy, roll back, rename or remove the binding, or transfer the project, and are deleted with it.

Up to 100 projects on a platform can use AI Search. All of them share the platform account's allowance and its limit on indexes, and plans set no AI Search limit. Indexing an R2 bucket or D1 database isn't available.

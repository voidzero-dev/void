---
description: 'Find similar products, documents or images by meaning, with embeddings stored in a Cloudflare Vectorize index.'
---

# Vectorize

Find things that are similar in meaning, such as products like the one someone is viewing. A model turns each product into a list of numbers, called an embedding. [Cloudflare Vectorize](https://developers.cloudflare.com/vectorize/) stores the embeddings and finds the closest ones.

To search text, start with [AI Search](./ai-search.md). It makes the embeddings for you and also matches exact words. Use Vectorize when you choose the model yourself or compare something other than text.

## Add an index {#setup}

```ts
// void.config.ts
import { defineConfig } from 'void/config';

export default defineConfig({
  cloudflare: {
    vectorize: [
      {
        binding: 'PRODUCTS',
        index_name: 'products',
        dimensions: 768,
        metric: 'cosine',
        metadata_indexes: { category: 'string' },
      },
    ],
  },
});
```

`dimensions` is how many numbers your model returns, from 32 to 1,536. This guide uses a model that returns 768. `metric` is how Cloudflare compares them: `cosine`, `euclidean` or `dot-product`. Your model's page lists both. `metadata_indexes` names up to 10 properties you want to filter by, each a `string`, `number` or `boolean`.

Several entries can bind the same index under different names. Give them the same settings, or leave the settings out of all but one, or the deploy stops.

An `index_name` has 2 to 64 lowercase letters, digits, hyphens and underscores. It starts with a letter and ends with a letter or digit.

Your next deploy creates the index. Run `void prepare` or start the dev server to generate the type for `c.env.PRODUCTS`.

## Add a product {#add}

```ts
// src/product-index.ts
import { ai } from 'void/ai';

export async function embed(text: string): Promise<Array<number>> {
  const { data } = (await ai.run('@cf/baai/bge-base-en-v1.5', { text: [text] })) as {
    data: Array<Array<number>>;
  };
  return data[0];
}
```

```ts
// routes/api/products.ts
import { defineHandler } from 'void';
import { embed } from '../../src/product-index.ts';

export const POST = defineHandler(async (c) => {
  const product = await c.req.json<{ id: string; description: string; category: string }>();
  await c.env.PRODUCTS.upsert([
    {
      id: product.id,
      values: await embed(product.description),
      metadata: { category: product.category },
    },
  ]);
  return { ok: true };
});
```

Cloudflare adds vectors in the background, so a new product takes a moment to appear in results.

## Find similar products {#query}

```ts
// routes/api/similar.ts
import { defineHandler } from 'void';
import { embed } from '../../src/product-index.ts';

export const GET = defineHandler(async (c) => {
  const { matches } = await c.env.PRODUCTS.query(await embed(c.req.query('q') ?? ''), {
    topK: 5,
    filter: { category: c.req.query('category') ?? 'shoes' },
  });
  return matches.map(({ id, score }) => ({ id, score }));
});
```

Results hold IDs and scores. Read the products from your [database](./database.md), and check there that the person may see them.

## Change an index {#change}

You can add a property to `metadata_indexes` at any time. Filters on it only find vectors added after your next deploy, so upsert the older ones again.

`dimensions` and `metric` can't change. If you switch models, set a new `index_name`, deploy, and add your vectors to the new index. A deploy that changes them under the same name stops, and your vectors stay as they are.

Removing an entry from `void.config.ts` doesn't delete its index.

## Development {#development}

Cloudflare has no local version, so in dev the binding throws until you connect it to a real index. Add `remote: true` to its entry:

```ts
{
  binding: 'PRODUCTS',
  index_name: 'products',
  remote: true,
  // …the settings above
},
```

The dev server then uses the index named `products` in your own Cloudflare account. Create it first, for example with a direct deploy, and sign in with `void cloudflare login`. **Vectors you add or delete in dev change that index**, so use a separate one if your deployed app shares the account.

In [tests](./testing.md) and while [prerendering pages](./edge/prerendering.md), calling the binding throws. Query it in a route or in a page that isn't prerendered.

## Deployment {#deployment}

`void deploy --platform cloudflare` creates the index if it's missing. If you deploy with an API token, give it **Account → Vectorize → Write**.

To manage an index yourself, leave out `dimensions`, `metric` and `metadata_indexes`. Void then binds the index and changes nothing about it.

Cloudflare charges for the [dimensions you store and query](https://developers.cloudflare.com/vectorize/platform/pricing/).

## Void platform {#void-platform}

A Void platform supports the same setting once its administrator [turns Vectorize on](/reference/cli/platform-installation#lifecycle-commands). Deploys to a platform without it fail before building. [`void platform status`](/reference/cli/platform#platform-features) shows whether yours has it.

`dimensions` and `metric` are required there, because the platform creates the index. An `index_name` can have up to 46 characters there. It's private to your project: another project can use the same name for an index of its own. Your indexes stay when you deploy, roll back or rename the binding, and are deleted with the project.

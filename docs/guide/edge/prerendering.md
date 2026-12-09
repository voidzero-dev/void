---
description: 'Prerender pages at deploy time so the first visitor receives cached HTML.'
outline: deep
---

# Edge Prerendering

Render a page during deployment and its first visitor can read the cached HTML immediately. Void already does this for two kinds of pages:

- [Markdown pages](../pages-routing/markdown.md) are auto-prerendered.
- [Island pages](../pages-routing/islands) with no companion loader and no dynamic params are also auto-prerendered.

## Static pages (no params)

To prerender your About page, export `prerender` from its companion `.server.ts` file.

```ts
// pages/about.server.ts
export const prerender = true;
```

## Dynamic pages (with params)

For a dynamic page, export `getPrerenderPaths()` to choose which paths to render. Annotate its return type with [`PageParams`](../../reference/api/types.md#route-types) so TypeScript checks the parameter names:

```ts
// pages/blog/[slug].server.ts
import type { PageParams } from 'void/routes';

export const prerender = true;

export async function getPrerenderPaths(): Promise<PageParams<'/blog/[slug]'>[]> {
  return [{ slug: 'hello-world' }, { slug: 'getting-started' }];
}
```

Return an object for each path, with every required parameter. Values can be strings or numbers; Void URL-encodes them. Use a catch-all page such as `pages/docs/[...slug]` for values containing `/`, for example `{ slug: 'guides/intro' }`.

## Custom SSR

For custom SSR, export `getPrerenderPaths()` from `src/main.ssr.ts` and return full paths:

```ts
// src/main.ssr.ts
export const prerender = true;

export async function getPrerenderPaths(): Promise<string[]> {
  return ['/', '/about', '/blog/hello-world'];
}
```

## Relationship to revalidation

Setting `routing.isr: false` in `void.config.ts` disables ISR and this edge-prerendering behavior, including per-page exports. It does not disable build-time HTML generation with `output: "static"`.

Prerendered pages default to a one-year revalidate TTL. Deploys clear the ISR cache.

Override the TTL per page:

```ts
// pages/about.server.ts
export const prerender = true;
export const revalidate = 3600;
```

If the cached page expires before your next deploy, the next request waits for a fresh render.

## Prerendering routes

Any `GET` handler under `routes/` (images, RSS/Atom feeds, JSON feeds, sitemaps, or binary assets) can opt into build-time prerendering by exporting `export const prerender = true`. Unlike pages, route prerendering is always opt-in and runs at build time in both `output: "server"` and `output: "static"`.

For a static route, export `prerender = true` next to `GET`:

```ts
// routes/feed.xml.ts
import { defineHandler } from 'void';

export const prerender = true;

export const GET = defineHandler(
  () =>
    new Response('<rss>...</rss>', {
      headers: { 'Content-Type': 'application/xml; charset=utf-8' },
    }),
);
```

For a dynamic route, also export `getPrerenderPaths()` and annotate it with [`RouteParams`](../../reference/api/types.md#route-types):

```ts
// routes/og/[slug].ts
import { defineHandler } from 'void';
import { html } from 'void/html';
import { OgImageResponse } from 'void/image';
import type { RouteParams } from 'void/routes';
import { getPost, getPostSlugs } from '../../src/posts.ts';

export const prerender = true;

export async function getPrerenderPaths(): Promise<RouteParams<'/og/[slug]'>[]> {
  return (await getPostSlugs()).map((slug) => ({ slug }));
}

export const GET = defineHandler(async (c) => {
  const { slug } = c.req.param() as RouteParams<'/og/[slug]'>;
  const post = await getPost(slug);
  if (!post) {
    return c.notFound();
  }
  return new OgImageResponse(html`<h1>${post.title}</h1>`);
});
```

Route prerendering behavior:

- **Static assets with headers:** Void saves the handler’s body and headers for `GET` requests and serves just the headers for `HEAD`. Global and per-route middleware still run on each request, so a request ID is fresh and an appended `Vary` header is applied once. During prerendering, the handler starts with its own response headers; use `c.set()` and `c.get()` to pass data from middleware.
- **Query strings:** prerendered routes match by URL pathname only; query strings are ignored when serving a prerendered entry.
- **Dynamic fallback and other methods:** paths not returned by `getPrerenderPaths()` and non-`GET` exports (`POST`, `PUT`, `DELETE`, etc.) in the same file continue running live on request.
- **Build-time bindings:** route prerenders run against local bindings (`void/db`, `void/kv`, `void/storage`) by default. Set `remote: true` in `void.config.ts` or `VOID_REMOTE=1` to read remote bindings during build-time prerendering. For `void/image` routes, see [Image Generation — Prerendering & caching](../image-generation.md) to configure `browser.remote`.
- **Build checks:** the build request must reach the `GET` handler. If middleware answers it without calling `next()`, there is no handler response to save. Non-`200` statuses, `Set-Cookie` headers, and stream rendering errors fail the build.

## Behavior details

- Prerender happens once per deployment, before traffic is routed to the new version. Prerendered pages are cached at the edge.
- Only paths with a positive revalidate TTL are prerendered (TTL `0` is skipped).
- Prerender failures are logged but never block the deploy. The page will render on the first request as usual.

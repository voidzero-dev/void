---
description: 'Prerender pages at deploy time and save GET route responses at build time.'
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

For custom SSR, export `getPrerenderPaths()` from `src/main.ssr.ts` and return an array of pathname strings, using the same format as [`routing.prerender`](../../reference/config.md#routing-prerender). A query string, fragment, or non-string entry fails path discovery.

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

## Behavior details

- Prerender happens once per deployment, before traffic is routed to the new version. Prerendered pages are cached at the edge.
- Only paths with a positive revalidate TTL are prerendered (TTL `0` is skipped).
- A page that fails to render while warming the edge cache, or takes longer than 30 seconds, is skipped with a warning and renders on its first request. Invalid path declarations fail discovery before warming starts.
- A deploy can prerender up to 1,000 pages with a positive revalidate TTL. A deploy with more fails before it starts; set `export const prerender = false` on some pages to render them on request.

## Build-time GET responses

Export `prerender = true` from a server route to save its `GET` response during the build. Use this for responses that can stay the same until the next build, such as sitemaps, feeds, or generated images. This works independently of `routing.isr` and `output: "static"`.

```ts
// routes/feed.xml.ts
export const prerender = true;

export function GET() {
  return new Response('<rss version="2.0"><channel><title>Example</title></channel></rss>', {
    headers: { 'Content-Type': 'application/rss+xml' },
  });
}
```

For a route with named params, also export `getPrerenderPaths()`:

```ts
// routes/downloads/[name].ts
import { defineHandler } from 'void';
import type { RouteParams } from 'void/routes';

export const prerender = true;

export function getPrerenderPaths(): RouteParams<'/downloads/[name]'>[] {
  return [{ name: 'welcome' }];
}

export const GET = defineHandler((c) => c.text(`Download: ${c.req.param('name')}`));
```

`GET` and `HEAD` requests to a saved pathname use the build-time response, regardless of query string. Middleware and input validation still run on each request. Paths you don't list and other HTTP methods run live.

The build fails if it cannot render a complete `200` response, or if the response sets cookies, varies by request header, or opts out of shared caching. Only prerender responses that are safe to reuse across requests.

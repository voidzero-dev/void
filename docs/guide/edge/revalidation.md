---
description: 'Cache rendered pages and refresh them in the background, so visitors keep reading while a new version renders.'
outline: deep
---

# Revalidation (ISR)

A public product page can serve the same HTML to several visitors. With [Incremental Static Regeneration (ISR)](https://vercel.com/docs/incremental-static-regeneration), you choose how long that HTML stays fresh. Once it’s stale, visitors can keep reading the cached page while Void renders the next version.

Use revalidation with [Void SSR](../ssr.md), [Pages mode](../pages-routing/overview), or a [supported SSR framework](../../integrations/frameworks/overview.md). In a framework app, Void caches public HTML documents. The framework handles its own data requests.

## Enabling revalidation

To keep a rendered page fresh for one minute, set `routing.revalidate` to `60` in `void.config.ts`. The value is in seconds.

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  routing: {
    revalidate: 60,
  },
});
```

Set the TTL to `0` to render on each request. To turn off ISR and edge prerendering across the app, set `routing.isr: false`. You can still generate [static HTML at build time](../ssg.md).

## Per-path revalidation

You can set different TTLs for different URL patterns using an object:

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  routing: {
    revalidate: {
      '/': 60,
      '/docs/*': 31536000,
      '/user/*': 0,
      '*': 30,
    },
  },
});
```

Rules are matched in order, and the first match wins. The `*` glob matches any characters including `/`.

Deploys clear the cache, including pages with a long TTL such as `31536000` (one year).

## Per-page revalidation (Pages mode)

In [Pages mode](../pages-routing/overview), you can export a `revalidate` value from a `.server.ts` file to override the global config for that page:

```ts
// pages/products/index.server.ts
export const revalidate = 120; // cache for 2 minutes

export const loader = defineHandler(async (c) => {
  // ...
});
```

Use a whole number such as `3600` directly in the export. Expressions such as `60 * 60` and re-exports are ignored with a warning.

A page's `revalidate` export also applies to `routes/` handlers whose URLs match the page pattern. For example, if `pages/[...slug].server.ts` exports `revalidate`, Void can also cache the `GET` response of `routes/now.ts`. Void never caches paths under `/api`. To keep a route handler's response out of the cache, set `x-revalidate: 0` on it. See [Per-response TTL override](#per-response-ttl-override).

## Precedence

When multiple sources set a revalidate TTL, the most specific wins:

1. `x-revalidate` response header (per-response)
2. `.server.ts` export (per-page, Pages mode only)
3. `void.config.ts` `routing.revalidate` path pattern match
4. `void.config.ts` `routing.revalidate` global number or `"*"` fallback

## How revalidation works

The first request renders and caches the page. While the cached page is fresh, visitors receive it immediately. Once it becomes stale, Void serves it while rendering an updated version in the background.

## Middleware and cached pages

A cached page only saves rendering it. Middleware that covers the page still runs for every visitor, and then Void sends the cached page instead of calling your loader. So a sign-in check, a log line or a header works the same for a cached page as for any other:

- Files in [`middleware/`](../server-routing.md#global-middleware) run on the paths they cover.
- Middleware of the page's own, as in `defineHandler(check, loader)`, runs too. A check inside the loader doesn't, because the loader isn't called.

Void stores the page as your loader and component made it, without the headers that middleware set. Middleware sets them again for each visitor. If the page replaced or removed one of them, a visitor who gets the cached page doesn't get middleware's value either.

Void doesn't store a page if:

- middleware sets a cookie, `Cache-Control: private` or `Vary` while the page renders, and the page doesn't remove it. The page is then for one visitor.
- the page extends a value that middleware set. For example, middleware sets `X-Robots-Tag: noindex`, and the page sets `noindex, nofollow`. The same goes for a page that adds a value with `c.header('X-Tags', 'page', { append: true })`. Void can't separate the page's part from middleware's, which can differ for each visitor.

In a cached page, use `c.header()`, and not `c.res.headers` or the last argument of `c.html(body, 200, headers)`. Void can miss such a change if middleware sets the header to another value for other visitors, or only for some.

A status that middleware sets with `c.status()` before `next()` isn't used for a cached page. The page keeps the status that it was stored with.

A page whose content depends on the visitor shouldn't be cached at all, so set its TTL to `0`.

On a Void platform, a cached page is sent without starting your app if no middleware covers it. If middleware covers the page, your app starts for every visitor. To keep pages fast, export [`paths`](../server-routing.md#global-middleware) from each middleware file and leave out what it doesn't need. `void deploy` prints how many cached pages and built files your middleware covers.

A Void platform that hasn't been upgraded still sends cached pages without running middleware. `void deploy` warns about it. Ask its administrator to run `void platform upgrade`, or set `revalidate` to `0` for pages and routes that need a check. A file in `public/` at the URL of a cached page is also affected.

`void deploy --skip-build` warns when an older version of Void made the build. A platform then sends its cached pages without running middleware. Deploy without `--skip-build` to build the app again.

If middleware replaces the page's body, a Void platform can't store the page, and it renders each time. Middleware that only reads the body, as in `await c.res.clone().text()`, doesn't prevent that. A direct Cloudflare deployment stores the page before middleware changes it. On a platform, a page behind a [fallback rule](./rewrites.md#fallbacks) isn't cached if middleware covers the requested path or the destination.

## Per-response TTL override

Route handlers can set the `x-revalidate` response header to override the TTL for a specific response:

```ts
export const GET = defineHandler(async (c) => {
  // Don't cache this particular response
  c.header('x-revalidate', '0');

  return c.html('...');
});
```

- `x-revalidate: 0`: skip caching for this response
- `x-revalidate: 300`: cache for 5 minutes instead of the default

Only complete `200` responses are cached. A response with `Cache-Control: private`,
`no-store`, or `no-cache`, or any `Set-Cookie` header, stays private to that request.
If a public page starts returning one of those headers, Void removes its cached response.
It also removes the cached response of a page that starts redirecting, so later visitors get the redirect.

Responses that vary by request headers, such as `Vary: Accept-Language` or `Vary: Origin`, are rendered live. `Vary: *` also disables shared caching. Pages stay cacheable because a full page load and a client navigation have separate cached responses. A client navigation reads the page data cached with the HTML, unless the loader [checks how it was requested](../pages-routing/loaders.md#client-navigations-and-prefetches). Then client navigations run the loader each time and the HTML stays cached.

## Cache bypass

Requests with `Cookie`, `Authorization`, Cloudflare Access's `Cf-Access-Jwt-Assertion` header, or any of a Void platform's [`Void-Access-*` headers](../../reference/headers.md#headers-your-app-can-read) bypass the ISR cache.

Requests for other formats, such as `Accept: text/event-stream` or `Accept: text/markdown`, run your handler on each request.

This also applies to the headers that middleware sets on the request. For example, middleware can set `Accept: text/markdown` for some visitors. They get Markdown from your handler, it isn't stored, and other visitors still get the cached HTML. If middleware removes one of these headers, the request still bypasses the cache.

A response whose Content Security Policy uses a nonce is never stored, because every visitor would get the same nonce. With [`csp`](../pages-routing/content-security-policy.md#cached-and-static-pages) set, pages render on every request, and `void build` lists the pages that set `revalidate`.

## Cache keys and rewrites

For a dispatch rewrite, the cache key includes both the destination and original pathname. A direct request to `/en/docs/foo` therefore uses a different entry from `/docs/foo` rewritten to that destination.

Query parameters are excluded by default. Add `routing.revalidateQueryAllowlist` when specific parameters should produce separate cached responses. Requests with other query parameters get the cached page. If nothing is cached yet, they render live and are not stored, so add every parameter a page reads to `routing.revalidateQueryAllowlist`. A `c.rewrite()` in middleware doesn't create another variant: the cached page keeps the pathname that the visitor asked for. If middleware sends the next visitor to a different page, such as one in another language, or to the same page with another query, that page renders live.

Write `routing.revalidate` for the destination, and purge the destination pathname with `revalidate({ paths })`. Purging `/docs/foo` leaves the copy. Purging `/en/docs/foo` clears both direct and rewritten variants.

## On-demand revalidation

You can purge ISR cache entries programmatically from a route handler:

```ts
import { defineHandler } from 'void';
import { revalidate } from 'void/isr';

export const POST = defineHandler(async (c) => {
  // ... update content in database ...

  // Purge specific pages
  await revalidate({ paths: ['/', '/blog/hello-world'] });

  // Or purge all cached pages
  await revalidate({ all: true });

  return c.json({ ok: true });
});
```

With [`routing.typedRoutes`](../../reference/config.md#routing-typedroutes), TypeScript checks each path against your routes. For a path you validate at runtime, use `as RouteUrl` from `void/routes` to skip the type check.

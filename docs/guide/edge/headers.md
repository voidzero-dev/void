---
description: 'Set custom response headers from void.config.ts. Match URL patterns to header names and values.'
outline: deep
---

# Custom Headers

To add security headers to every page, or to let browsers keep an image folder for a day, put header rules in [`void.config.ts`](../../reference/config). Each path pattern takes a list of headers.

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  routing: {
    headers: {
      '/*': ['X-Frame-Options: DENY', 'X-Content-Type-Options: nosniff'],
      '/images/*': ['Cache-Control: public, max-age=86400'],
    },
  },
});
```

## Rules

- **Pattern keys** start with `/`, and a rule applies on every hostname. `*` matches any characters including `/`, and `:name` matches one path segment.
- A name after `:` starts with a letter or `_`, and a pattern can use it once. The build stops at a rule such as `/time/12:30` or `/:id/:id`. To match a `:` or `*` in the URL, write `%3A` or `%2A`: `/time/12%3A30`.
- A pattern matches the path in the URL. `about.html` answers at `/about`, so use `/about` for the page. A rule for `/about.html` or `/*.html` applies to the redirect from `/about.html`.
- **Header values** use `Name: value` format. The value may contain colons.
- All matching rules are merged. When multiple rules set the same header name, the **last match wins**.
- User-defined `Cache-Control` overrides the built-in default, also for the hashed files of your build. The default still applies when no rule matches. A rule can't loosen a [`no-store` or `private`](#answers-with-no-store-or-private) that your app sets. Avoid a `Cache-Control` rule for `/*`: browsers would then ask for each script again on every visit.
- With [authentication](../auth.md), responses to requests with cookies or credentials stay private, and auth endpoints stay uncached. In a framework app on a [Void platform](../deployment.md#deploy-to-a-team-platform), header rules can replace those cache settings. Keep public cache rules away from signed-in pages and `/api/auth/*` there.
- Rules also apply to errors, such as a `401` from middleware or a `404`.
- When a [fallback](./rewrites.md#fallbacks) sends another page, that page's path decides which rules apply. This is the same when the page comes from the cache.
- After [`c.rewrite()`](./rewrites.md#programmatic-rewrites-in-middleware), the rules of both paths apply. If both set the same header, the requested path wins. A `no-store` or `private` of the destination stays.

### Answers with `no-store` or `private`

If your page, route or middleware sends `Cache-Control: no-store` or `private`, a header rule can't make that answer public. Your code knows who the answer is for, and a rule only knows the path. A rule can still be stricter, so `no-store` replaces `private`.

```ts
// void.config.ts
headers: { '/news/*': ['Cache-Control: public, max-age=60'] }

// pages/news/[id].server.ts
c.header('Cache-Control', 'private'); // stays private
```

Void also sends `no-store` in two cases, and a rule can't make those answers public either:

- A page with [`defer()`](../pages-routing/loaders.md#deferred-props) in an app with an `_error` or `_not-found` page. Such a page can still turn into an error after its status was sent.
- A signed-in page in an app with [authentication](../auth.md#caching-signed-in-responses). To let the browser revalidate it, set `private, no-cache` in the page. A rule with that value has no effect on a Void platform.

This doesn't apply to a framework app on a Void platform. Some frameworks send `no-store` for every page, and a rule is then the way to cache them.

On a platform that hasn't been upgraded, a rule still replaces the policy of your app. The same goes for an app that was deployed with an earlier CLI, until you deploy it again.

### Caching of a missing URL

- When nothing answers a URL, the answer gets `Cache-Control: no-store`, even if a rule sets another policy. Your next deploy can add what is missing.
- The same goes for `c.notFound()` in a loader, a route or middleware.
- When a route of yours returns a `404` in another way, such as `c.text('gone', 404)`, the header rules apply to it.
- In a framework app, a Void platform can't tell these apart. Any `404` keeps the policy that the app or its middleware sets.

This section and the one before it are about `Cache-Control`, `CDN-Cache-Control`, `Cloudflare-CDN-Cache-Control`, `Surrogate-Control` and `Expires`.

## Scope

Header rules apply to static assets, SSR pages, and API responses, also for hashed assets and [cached pages](./revalidation.md).

On a Void platform, a file keeps the headers of the version it was deployed with, also when a page from before a deploy asks for a file that only [an earlier version](./static-assets.md#void-platform-deployments) has.

The rules on this page apply to apps deployed with this version of the CLI. After a platform upgrade, an app that was deployed with an earlier CLI works as before until you deploy it again: `:name` is literal text, `Cache-Control` rules don't apply to its files, and header rules don't apply to its cached pages.

On a Void platform, a rule can't change how a file's bytes are described: `Content-Encoding`, `Content-Length`, `Content-Range`, `Accept-Ranges`, and `Transfer-Encoding`.

### Cookie headers

On a [Void platform](../deployment.md#deploy-to-a-team-platform), set cookies in your app's response. Header rules ignore `Set-Cookie`, remove `"cookies"` from `Clear-Site-Data`, and ignore `Clear-Site-Data` rules containing `"*"`. You can use directives such as `"cache"` and `"storage"` in header rules.

These limits apply on all of your app's hostnames, including custom domains, to protect cookies for other apps on the shared domain. Your app's own cookie headers can still affect those apps, so scope cookies carefully. See [Domains and Resources](../platform/installation/domains.md#adding-a-domain).

During local development, with `void deploy --platform cloudflare`, and on [other runtimes](../deployment.md#other-runtimes), header rules apply both headers as written.

## `_headers` files

On a Void platform, Void reads `_headers` files produced by supported frameworks. Your `routing.headers` rules run afterward, so they can override framework defaults.

In a Void app, `public/_headers` works like `routing.headers`, on every target. A `! Cache-Control` line takes the one-year default away from the hashed files that its pattern matches. A rule that names a host, such as `https://my-app.example.workers.dev/*`, stops the build. Set a header for one host in [middleware](../server-routing.md#global-middleware) instead. A direct Cloudflare build replaces the file in its output with the rules for your files, and keeps yours in it as comments.

For direct Cloudflare framework deployments, put `_headers` in your framework's public asset directory. Its rules apply to static files, including when a deployment preserves existing secrets. To set headers on Worker responses, use your framework's server code. To deploy without the file, list `_headers` in the asset directory's `.assetsignore`.

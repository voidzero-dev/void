---
description: 'Set custom response headers from void.config.ts. Match URL patterns to header names and values.'
outline: deep
---

# Custom Headers

To let browsers reuse versioned assets for a year while checking HTML for updates, put header rules in [`void.config.ts`](../../reference/config). Each path pattern takes a list of headers.

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  routing: {
    headers: {
      '/assets/*': ['Cache-Control: public, max-age=31536000, immutable'],
      '/*': ['X-Frame-Options: DENY', 'X-Content-Type-Options: nosniff'],
      '/*.html': ['Cache-Control: no-cache'],
    },
  },
});
```

## Rules

- **Pattern keys** start with `/`, and a rule applies on every hostname. `*` matches any characters including `/`. A Void platform reads `:name` as text. Everywhere else it matches one path segment.
- **Header values** use `Name: value` format. The value may contain colons.
- All matching rules are merged. When multiple rules set the same header name, the **last match wins**.
- User-defined `Cache-Control` overrides the built-in default. The default still applies when no rule matches.
- With [authentication](../auth.md), responses to requests with cookies or credentials stay private, and auth endpoints stay uncached, in development, on direct Cloudflare deployments, and on [other runtimes](../deployment.md#other-runtimes). On a [Void platform](../deployment.md#deploy-to-a-team-platform), header rules can replace those cache settings. Keep public cache rules away from signed-in pages and `/api/auth/*`.
- Rules also apply to errors, including 404s. When nothing answers a URL, the answer has `no-store`, whatever a rule says about caching. A `404` from a route of your own keeps its policy. In a framework app, a Void platform can't tell the two apart, so any `404` keeps a policy that the app or its middleware sets with `Cache-Control`, `CDN-Cache-Control`, `Cloudflare-CDN-Cache-Control`, `Surrogate-Control`, or `Expires`.

## Scope

Header rules apply to static assets, SSR pages, and API responses, including hashed assets served from cache.

You can add headers to hashed assets. On a Void platform, a rule can also replace their `Cache-Control` when your app answers first for its files. An app with Pages, SSR, middleware, or routes outside `/api` does. Other apps, such as static sites, get these files from the platform's cache. There, rules cannot replace `Cache-Control`, `Content-Type`, `Content-Encoding`, `Content-Length`, `Content-Range`, `Accept-Ranges`, or `Transfer-Encoding`.

Header rules do not apply to ISR cache responses.

### Cookie headers

On a [Void platform](../deployment.md#deploy-to-a-team-platform), set cookies in your app's response. Header rules ignore `Set-Cookie`, remove `"cookies"` from `Clear-Site-Data`, and ignore `Clear-Site-Data` rules containing `"*"`. You can use directives such as `"cache"` and `"storage"` in header rules.

These limits apply on all of your app's hostnames, including custom domains, to protect cookies for other apps on the shared domain. Your app's own cookie headers can still affect those apps, so scope cookies carefully. See [Domains and Resources](../platform/installation/domains.md#adding-a-domain).

During local development, with `void deploy --platform cloudflare`, and on [other runtimes](../deployment.md#other-runtimes), header rules apply both headers as written.

## `_headers` files

On a Void platform, Void reads `_headers` files produced by supported frameworks. Your `routing.headers` rules run afterward, so they can override framework defaults.

In a Void app, `public/_headers` works like `routing.headers`, on every target. A rule that names a host, such as `https://my-app.example.workers.dev/*`, stops the build. Set a header for one host in [middleware](../server-routing.md#global-middleware) instead. A direct Cloudflare build replaces the file in its output with the rules for your files, and keeps yours in it as comments.

For direct Cloudflare framework deployments, put `_headers` in your framework's public asset directory. Its rules apply to static files, including when a deployment preserves existing secrets. To set headers on Worker responses, use your framework's server code. To deploy without the file, list `_headers` in the asset directory's `.assetsignore`.

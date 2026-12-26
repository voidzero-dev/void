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

- **Pattern keys** start with `/`. `*` matches any characters including `/`.
- **Header values** use `Name: value` format. The value may contain colons.
- All matching rules are merged. When multiple rules set the same header name, the **last match wins**.
- User-defined `Cache-Control` overrides the built-in default. The default still applies when no rule matches.
- With [authentication](../auth.md), responses to requests with cookies or credentials stay private, and auth endpoints stay uncached, in development, on direct Cloudflare deployments, and on [other runtimes](../deployment.md#other-runtimes). On a [Void platform](../deployment.md#deploy-to-a-team-platform), header rules can replace those cache settings. Keep public cache rules away from signed-in pages and `/api/auth/*`.
- Rules also apply to errors, including 404s. Use immutable caching only for URLs that change with their content, so a missing file isn't cached under a permanent URL. When a `GET` asks for a hashed asset that doesn't exist, a Void platform sends `no-store` with the `404`, whatever the rule or your middleware says. A `404` from a route of your own keeps its policy. In a framework app, that is only the case for one the app sets itself, with `Cache-Control`, `CDN-Cache-Control`, `Cloudflare-CDN-Cache-Control`, `Surrogate-Control`, or `Expires`.

## Scope

Header rules apply to static assets, SSR pages, and API responses, including hashed assets served from cache.

You can add headers to hashed assets. On a Void platform, a rule can also replace their `Cache-Control` when your app answers first for its files. An app with Pages, SSR, middleware, or routes outside `/api` does. Other apps, such as static sites, get these files from the platform's cache. There, rules cannot replace `Cache-Control`, `Content-Type`, `Content-Encoding`, `Content-Length`, `Content-Range`, `Accept-Ranges`, or `Transfer-Encoding`.

In every app, a rule that sets another `Cache-Control` for a hashed asset keeps open tabs from [finding the file after a deploy](./static-assets#void-platform-deployments), even if a rule further down overrides it. The rules of the deployment that contains the file decide. A rule you add in a later deployment doesn't remove files that earlier ones still serve.

Header rules do not apply to ISR cache responses.

### Cookie headers

On a [Void platform](../deployment.md#deploy-to-a-team-platform), set cookies in your app's response. Header rules ignore `Set-Cookie`, remove `"cookies"` from `Clear-Site-Data`, and ignore `Clear-Site-Data` rules containing `"*"`. You can use directives such as `"cache"` and `"storage"` in header rules.

These limits apply on all of your app's hostnames, including custom domains, to protect cookies for other apps on the shared domain. Your app's own cookie headers can still affect those apps, so scope cookies carefully. See [Domains and Resources](../platform/installation/domains.md#adding-a-domain).

During local development, with `void deploy --platform cloudflare`, and on [other runtimes](../deployment.md#other-runtimes), header rules apply both headers as written.

## Framework `_headers` files

On a Void platform, Void reads `_headers` files produced by supported frameworks. Your `routing.headers` rules run afterward, so they can override framework defaults.

For direct Cloudflare framework deployments, put `_headers` in your framework's public asset directory. Its rules apply to static files, including when a deployment preserves existing secrets. To set headers on Worker responses, use your framework's server code. To deploy without the file, list `_headers` in the asset directory's `.assetsignore`.

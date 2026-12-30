---
description: 'Redirect requests from void.config.ts. Map a source pattern to a destination and an optional status code.'
outline: deep
---

# Redirects

If you move your blog from `/blog` to `/posts`, keep old links working with `routing.redirects` in [`void.config.ts`](../../reference/config). The rule below sends `/blog/hello` to `/posts/hello` with a permanent `301` redirect.

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  routing: {
    redirects: {
      '/old': '/new',
      '/blog/*': { to: '/posts/:splat', status: 301 },
    },
  },
});
```

## Rules

- **Source patterns** start with `/`. `*` matches any characters including `/`.
- **Destinations** can be strings (default `302`) or objects with `to` and optional `status`. Supported statuses: `301`, `302`, `303`, `307`, `308`.
- `:splat` in the destination is replaced with the portion of the path matched by `*` in the source pattern.
- By default, the destination keeps the incoming query. If both URLs set the same key, the destination’s value wins. End the destination with `?` to drop the incoming query.
- For redirects from a handler, loader, or middleware, use [`c.redirect()`](../../reference/api/rewrites.md#c-rewrite-destination).
- When multiple rules match, the **first match wins**. Put specific patterns before catch-all patterns.
- Redirects are evaluated **before** the request reaches the worker, so they short-circuit static asset serving, ISR, and SSR.

## Domain-level redirects

Prefix a source with `https://host` to redirect only requests to that domain:

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  routing: {
    redirects: {
      'https://www.example.com/*': 'https://example.com/:splat',
      'https://old-marketing.com/*': 'https://example.com/:splat',
    },
  },
});
```

The `_redirects` file accepts the same syntax:

```
https://www.example.com/*  https://example.com/:splat  301
```

Path-only sources apply to every domain on the project. Host-prefixed sources apply only to the named domain.

The source must use `https://` and a literal hostname without wildcards or a port. Add the domain to your project with `void domain add` before deploying the rule. A domain awaiting certificate verification starts redirecting once it becomes active.

The project's platform hostname, such as `my-app.example.app`, works without that step. To redirect it to a new domain, wait until the new domain is active, then deploy:

```ts [void.config.ts]
import { defineConfig } from 'void/config';

export default defineConfig({
  routing: {
    redirects: {
      'https://my-app.example.app/*': { to: 'https://www.example.com/:splat', status: 307 },
    },
  },
});
```

All requests to the old hostname are redirected, including API calls, webhooks and sign-in callbacks. Register the new callback URLs before you deploy. A `307` keeps the method and body of the request.

Users have to sign in again, because the new domain doesn't have their session cookies. In a protected project, visitors also sign in through Access on both hostnames.

## HTTP to HTTPS

Set `routing.alwaysUseHttps` to redirect HTTP requests to HTTPS:

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  routing: {
    alwaysUseHttps: true,
  },
});
```

Void returns a permanent `308` redirect that preserves the path, query string, and request method. The option defaults to `false`. Localhost and loopback addresses stay on HTTP for local development and previews.

This option requires the Cloudflare target and works for Void apps and static sites on either deployment platform.

For direct Cloudflare deployments, also enable [Always Use HTTPS](https://developers.cloudflare.com/ssl/edge-certificates/additional-options/always-use-https/) on your zone to cover assets served directly by Cloudflare.

For direct Cloudflare deployments of SvelteKit, Nuxt, Astro, Analog, TanStack Start, React Router, or vinext, configure HTTPS in the framework or your Cloudflare zone. Use `routing.alwaysUseHttps` only for their static builds, deployed with `--dir` or `inference.appType`.

## Framework `_redirects` files

Void reads `_redirects` files produced by supported frameworks. You can also place one in Vite's `publicDir`:

```text
/old-page  /new-page     301
/blog/*    /posts/:splat 301
```

Rules in `void.config.ts` take precedence over file rules. Use `200` for a fallback or `200!` for a [rewrite](./rewrites#redirects-file). Redirects don't need the `!` suffix.

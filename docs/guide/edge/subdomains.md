---
description: 'Serve one app on every subdomain of its hostname, for example for a team, a customer or a live preview.'
---

# Subdomains

A project on a Void platform has one hostname, such as `previews.example.app`. With `routing.subdomains`, it is also served on every subdomain one level below: `x7k2.previews.example.app`, `red-panda.previews.example.app` and any other. Use this to give each team, customer or preview a separate origin without creating a project for each.

The subdomains have the same protection as the project:

| Project   | Project hostname          | Subdomains                                                      |
| --------- | ------------------------- | --------------------------------------------------------------- |
| Public    | Public                    | Public                                                          |
| Protected | Cloudflare Access sign-in | Cloudflare Access sign-in, with the same policies and providers |

## Enable Subdomains

You need:

- A project on a [Void platform](../self-hosted-platform.md) with a domain.
- A certificate for `*.previews.example.app`. A platform administrator [orders it once](../platform/installation/domains.md#project-subdomains).

In your own Cloudflare account, this setting isn't supported. Use a separate domain for the app instead, such as `my-previews.dev`. Create proxied DNS records for `my-previews.dev` and `*.my-previews.dev`, and add the routes `my-previews.dev/*` and `*.my-previews.dev/*` to `cloudflare.routes`. Cloudflare's free certificate covers both.

Then add the setting and deploy:

```ts [void.config.ts]
import { defineConfig } from 'void/config';

export default defineConfig({
  routing: { subdomains: true },
});
```

`void deploy` checks both before it builds and shows an error if one is missing. After the deploy, it shows the subdomains:

```text
┌ https://previews.example.app
│ Subdomains  *.previews.example.app
│ Took        38s
```

If Cloudflare doesn't let the platform look up certificates, the deploy succeeds with a warning. The output then says `certificate not checked`. The subdomains only work if a certificate covers them, so open one to find out. If the browser reports a TLS or SSL error, ask an administrator to [order the certificate](../platform/installation/domains.md#project-subdomains). You don't need to deploy again.

HTTP requests are redirected to HTTPS, so the subdomains don't work over HTTP without a certificate either. Only paths under `/.well-known/acme-challenge/` and `/.well-known/pki-validation/` stay on HTTP, where certificate authorities look for them. A public app serves those paths without a certificate.

Void checks the certificate when a deploy or rollback enables the setting. Later deploys don't check it again or repeat the warning.

### Use a Separate Domain {#own-domain}

Browsers treat all subdomains of `example.app` as the same site, including the other apps on the platform. A platform administrator can [assign a separate domain](../platform/installation/domains.md#project-domain) to your project, such as `example-previews.dev`. You use the same setting, and nobody has to order a certificate:

```text
┌ https://example-previews.dev
│ Subdomains  *.example-previews.dev
│ Took        38s
```

The old subdomains of `previews.example.app` keep working until the new domain works over HTTPS. After that, they are redirected to the new domain, and your app gets requests for the new hostnames. If your app reads the subdomain from the hostname, deploy a version that accepts both before the administrator assigns the domain, as in the [example below](#handle-requests-to-a-subdomain).

If another app shows a subdomain in a frame, the frame is now on a different site:

- Cookies that your app sets in the frame need `SameSite=None; Secure; Partitioned`.
- The `frame-src` directive of the other app needs the new domain.

## Handle Requests to a Subdomain

The app's routes, middleware and files work the same on every subdomain. Read the subdomain from the request URL:

```ts [middleware/01.preview.ts]
import { defineMiddleware } from 'void';
import { loadPreview } from '../lib/previews';

// The second suffix is only for a project with a separate domain.
// On the dev server, subdomains end in `.localhost`.
const SUFFIXES = import.meta.env.DEV
  ? ['.localhost']
  : ['.previews.example.app', '.example-previews.dev'];

export default defineMiddleware(async (c, next) => {
  const { hostname } = new URL(c.req.url);
  const suffix = SUFFIXES.find((end) => hostname.endsWith(end));
  if (!suffix) {
    return next();
  }
  const subdomain = hostname.slice(0, -suffix.length);
  const page = await loadPreview(subdomain, c.req.path);
  return page ? c.html(page) : c.text('No such preview', 404);
});
```

`loadPreview` stands for your own code. Call `next()` for every other hostname, as above. The app is also served on the project hostname, custom domains and a `workers.dev` testing URL, and the build requests pages to prerender them.

Anyone can request any subdomain, so return 404 for the ones you don't know. The subdomains of a public project are public too. If not everyone may see a page, check the visitor in this middleware.

On the dev server, open `http://x7k2.localhost:5173`. This needs no setup.

### Protected Projects

Visitors sign in through Access on each subdomain. The app gets the same [identity](../platform/administration/zero-trust.md#what-your-app-receives) as on the project hostname. A visitor who is signed in on one subdomain is redirected through Access once for each new one, normally without a prompt.

These redirects don't work in a frame in every browser. If another app shows the subdomains in a frame, such as a preview next to its editor, use a public project that checks its visitors itself.

## Serve Untrusted Pages {#unreviewed-pages}

Untrusted pages are pages that you didn't write or review, such as generated code or pages written by users.

::: warning
The app's own routes also work on the subdomains. If the app serves untrusted pages, handle requests to subdomains before any other route, as the middleware above does. Otherwise an untrusted page can call the app's API on the same origin.

Use a public project for untrusted pages. In a protected project, the page has the visitor's Access sign-in. It can then call every route the app serves on that subdomain as that visitor.
:::

A Content Security Policy limits what an untrusted page can do. Set one policy for everything, with a `/*` rule in [`routing.headers`](./headers.md):

```ts [void.config.ts]
import { defineConfig } from 'void/config';

export default defineConfig({
  routing: {
    subdomains: true,
    headers: {
      '/*': [
        "Content-Security-Policy: sandbox allow-scripts; default-src 'self' 'unsafe-inline'; frame-src 'none'",
      ],
    },
  },
});
```

The rule applies to every response of the app: the previews, "No such preview", the error page when your code fails, redirects and files. It replaces a policy that your code sets. It also applies to the app's own pages, so an app with untrusted pages should serve nothing else.

A page can set cookies for the whole domain. The browser then sends them to your other apps under `example.app`. Only the `sandbox` directive prevents this, and it doesn't work for every page:

- **Pages that don't need storage or their origin,** such as generated static pages: use `sandbox allow-scripts`, as above. Their scripts can't use cookies or `localStorage`. Files they load with CORS, such as module scripts, need an `Access-Control-Allow-Origin` header.
- **Live development pages and apps that use storage:** they need `sandbox allow-scripts allow-same-origin`, and can set such cookies.
  - In your other apps on the domain, use cookie names that start with `__Host-`. A page on another subdomain can't set those.
  - Keep `'self'` out of `frame-src`, and don't add `allow-popups`. Cloudflare serves paths under `/cdn-cgi/` before Void, without your policy. The page could otherwise frame or open one of them to get around the policy.
  - Add `worker-src 'none'` unless the page needs workers. A service worker can create pages that have no policy.

Void adds a strict policy to the platform's own responses on the subdomains, such as errors and the reserved `/__void` paths.

Browsers treat subdomains of the same domain as the same _site_. An untrusted page can send requests to your other apps with the visitor's cookies, so those apps need their usual protection against cross-site requests. To put untrusted pages on a different site than your other apps, use [a separate domain](#own-domain). The subdomains of the separate domain are still the same site as each other.

Use a new random subdomain for each preview. Service workers and stored data of an old preview stay on its subdomain.

## Behavior

| Request                                                | Response                                                                                           |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `x7k2.previews.example.app`                            | The app. HTTP is redirected to HTTPS                                                               |
| `a.b.previews.example.app`                             | Usually a TLS error, because no certificate covers it. Only one level of subdomains is supported   |
| `x7k2.www.example.com`, a subdomain of a custom domain | Not served. Only the project hostname and [its separate domain](#own-domain) have subdomains       |
| Any subdomain after a deploy without the setting       | 404, within about a minute. On a platform that protects its projects, a 403 from Access right away |
| Any subdomain after the project is protected           | A sign-in, like the project hostname                                                               |
| Any subdomain after the project is deleted             | Blocked by Access or 404, within about a minute                                                    |

- **No shared cache.** Every request reaches the app. [Revalidation](./revalidation.md) and the edge cache for files only apply to the project hostname. On a separate domain, revalidated pages are cached and files are not.
- **Usage.** Requests to subdomains count toward the [plan](../platform/administration/plans.md) of the project's owner, like requests to the project hostname. On a plan with a monthly limit, many requests can use up the limit. Void then stops all of that owner's projects. To avoid this, use a separate owner for the project.
- **Analytics.** Requests appear in usage and logs. They aren't counted as page views.
- **Rollbacks.** The setting belongs to the deployment. Rolling back to a deployment without it disables the subdomains.
- **Private previews** that a connected app publishes can't use the setting.

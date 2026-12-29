---
description: 'Let one app answer every name one level below its own address, for example for a team, a customer or a live preview.'
---

# Subdomains

A project on a Void platform has one address, such as `previews.example.app`. With `routing.subdomains`, it also answers every name one level below it: `x7k2.previews.example.app`, `red-panda.previews.example.app` and any other. Use it to give each team, customer or preview an origin of its own, without a project for each.

The names get the same protection as the project:

| Project   | Its own address           | Its names                                                       |
| --------- | ------------------------- | --------------------------------------------------------------- |
| Public    | Open                      | Open                                                            |
| Protected | Cloudflare Access sign-in | Cloudflare Access sign-in, with the same policies and providers |

## Turn It On

Two things have to be in place:

- The project is on a [Void platform](../self-hosted-platform.md) with a domain. In your own Cloudflare account, create a proxied DNS record for `*.previews.example.com`, order a certificate for it, and add the route `*.previews.example.com/*` to `cloudflare.routes` instead.
- A certificate covers `*.previews.example.app`. A platform administrator [orders it once](../platform/installation/domains.md#project-subdomains).

Then add the setting and deploy:

```ts [void.config.ts]
import { defineConfig } from 'void/config';

export default defineConfig({
  routing: { subdomains: true },
});
```

`void deploy` checks both before it builds, and says what is missing. When it's done, it shows the names:

```text
┌ https://previews.example.app
│ Names   *.previews.example.app
│ Took    38s
```

When Cloudflare doesn't let the platform look up certificates, the deploy goes through with a warning, and the names say `certificate not checked`. They open only if a certificate covers them, so open one to find out. If the browser reports a TLS or SSL error, ask an administrator to [order the certificate](../platform/installation/domains.md#project-subdomains). You don't need to deploy again.

Plain HTTP redirects to HTTPS, so it doesn't open the names either. Only paths under `/.well-known/acme-challenge/` and `/.well-known/pki-validation/` stay on HTTP, where certificate authorities look for them. A public app answers those without a certificate.

Void checks when a deploy or rollback turns the setting on. Later deploys don't look again or repeat the warning.

## Answer a Name

The app's routes, middleware and files apply to every name, as they do to its own. Read the name from the request URL:

```ts [middleware/01.preview.ts]
import { defineMiddleware } from 'void';
import { loadPreview } from '../lib/previews';

// On `void dev`, the names end in `.localhost`.
const NAMES = import.meta.env.DEV ? '.localhost' : '.previews.example.app';

export default defineMiddleware(async (c, next) => {
  const { hostname } = new URL(c.req.url);
  if (!hostname.endsWith(NAMES)) {
    return next();
  }
  const name = hostname.slice(0, -NAMES.length);
  const page = await loadPreview(name, c.req.path);
  return page ? c.html(page) : c.text('No such preview', 404);
});
```

`loadPreview` stands for your own code. Match the names, as above, and let every other address through: the app also answers its own address, custom domains, a `workers.dev` testing URL, and the build when it prerenders pages.

Anyone can make up a name, so answer 404 for the ones you don't know. On a public project the names are public too, so check the visitor here if not everyone may see a page.

### In Development

On `void dev`, open `http://x7k2.localhost:5173`. It reaches the app without any setup. With `routing.subdomains`, requests for a subdomain go to your middleware, as they do once deployed. That includes `/src/main.tsx`, `/@vite/client` and WebSockets. [Redirect rules](./redirects.md) come before middleware, and paths under `/__void/` and `/cdn-cgi/` never reach it.

When your middleware calls `next()`, your app answers as it does on `localhost`. Vite's URLs and the modules that a page imports get Vite's files, even if a route such as `/*` or a page such as `pages/[...slug].tsx` matches them. [Header rules](./headers.md) such as `/*` apply to these files too. To show another dev server on a subdomain, forward requests to it from middleware, not from a route.

Your middleware also runs for every source module there. A small page can run it 40 times, so pages load more slowly on a subdomain than on `localhost`.

If a sign-in check redirects those modules too, the login page can't load its scripts. Leave out the folder of the build's files with [`paths`](../server-routing.md#global-middleware). On `void dev`, the check then also skips the files that Vite serves, such as the login page's modules and styles. It still runs for a file whose URL a [redirect](./redirects.md) or rewrite matches:

```ts [middleware/02.auth.ts]
import { defineMiddleware } from 'void';
import { isSignedIn } from '../lib/session';

export const paths = ['/**', '!/assets/**'];

export default defineMiddleware(async (c, next) => {
  if (c.req.path !== '/login' && !(await isSignedIn(c))) {
    return c.redirect('/login');
  }
  await next();
});
```

`isSignedIn` stands for your own code. If you set Vite's `build.assetsDir`, use that folder instead of `/assets`.

- Keep the sign-in check and the previews in separate files. Middleware that shows previews needs every request, so it should have no `paths`.
- Void can't see a check for `/assets/` in the code of your middleware. Without `paths`, let these URLs through yourself. This works for an app whose code is in `src/` and `pages/`:

  ```ts
  if (import.meta.env.DEV && /^\/(@|node_modules\/|src\/|pages\/)/.test(c.req.path)) {
    return next();
  }
  ```

Your app's own pages hot reload on a subdomain. Their WebSocket goes straight to Vite, and your middleware gets every other one. After you stop `void dev` and start it again, reload these pages yourself.

Vite still serves its own files, such as `/src/main.tsx`, before your middleware runs in these cases:

- The hostname isn't one level below `localhost` or your `server.host`. Examples are `a.b.localhost` and a hostname from `server.allowedHosts`.
- Your app uses `cloudflare.routes` instead of `routing.subdomains`.
- Your app has its own Worker in `cloudflare.main`.
- Your app uses a [framework](../../integrations/frameworks/overview.md) with its own dev server.

Some Vite plugins answer URLs themselves, such as an inspector that comes before `voidPlugin()` in your Vite config. On a subdomain, your app gets their `POST` requests, and their `GET` requests if a page or route such as `/*` matches. Use such a plugin on `localhost`.

### On a Protected Project

Visitors sign in through Access on each name, and the app gets the same [identity](../platform/administration/zero-trust.md#what-your-app-receives) as on its own address. A visitor who is signed in to one name is sent through Access once for each new one, normally without a prompt.

That trip doesn't work in a frame in every browser. If another app shows the names in a frame, such as a preview next to its editor, use a public project that checks its visitors itself.

## Before You Show Pages Nobody Reviewed {#unreviewed-pages}

::: warning
The app serves its own routes on these names too. If it shows pages nobody reviewed, such as generated code or something a user wrote, answer the names before any other route, as the middleware above does. Otherwise such a page can call the app's own API on its own origin.

Use a public project for such pages. On a protected one, a page runs with the visitor's Access sign-in on its own origin, so every route the app also serves there answers the page as that visitor.
:::

A content policy limits what such a page can do. Set one policy for everything, with a `/*` rule in [`routing.headers`](./headers.md):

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

The rule reaches every answer of the app: the previews, "No such preview", the error page when your code fails, redirects and files. It replaces a policy your code sets, and the app's own pages get it too, so an app with unreviewed pages should serve nothing else.

A page can set cookies for the whole domain, and the browser then sends them to your other apps under `example.app`. Only the `sandbox` directive stops that, and it isn't right for every page:

- **Pages that don't need storage or an origin of their own,** such as generated static pages: use `sandbox allow-scripts`, as above. Their scripts can't use cookies or `localStorage`, and files they load with CORS, such as module scripts, need an `Access-Control-Allow-Origin` header.
- **Live development pages and apps that use storage:** they need `sandbox allow-scripts allow-same-origin`, and can set such cookies. Give the cookies of your other apps on the domain names that start with `__Host-`, which a page on another name can't set. Keep `'self'` out of `frame-src`, and don't add `allow-popups`: Cloudflare answers paths under `/cdn-cgi/` before Void, without your policy, and the page could otherwise frame or open one of them to get around it. Add `worker-src 'none'` unless the page needs workers, because a service worker can make up pages that have no policy.

Void adds a strict policy to what the platform itself answers on these names, such as errors and the reserved `/__void` paths.

Names under the same domain are the same _site_ for a browser. A page on one of them can send requests to your other apps with the visitor's cookies, so those apps need their usual protection against cross-site requests. Use a new random name for each preview: a service worker or stored data from an old one stays with its name.

## How the Names Behave

| Address                                       | Answer                                                                                             |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `x7k2.previews.example.app`                   | The app. HTTP redirects to HTTPS                                                                   |
| `a.b.previews.example.app`                    | Usually doesn't open, because no certificate covers it. Names are one level deep                   |
| `x7k2.www.example.com`, below a custom domain | Nothing. Only the project's platform address has names                                             |
| Any name after a deploy without the setting   | 404, within about a minute. On a platform that protects its projects, a 403 from Access right away |
| Any name after the project is protected       | A sign-in, like the project's own address                                                          |
| Any name after the project is deleted         | Blocked by Access or 404, within about a minute                                                    |

- **No shared cache.** Every request reaches the app. [Revalidation](./revalidation.md) and the edge cache for files only apply to the project's own address.
- **Usage.** Requests to these names count toward the [plan](../platform/administration/plans.md) of the project's owner, like requests to its own address. On a plan with a monthly limit, a flood of requests can use it up, and Void then stops all of that owner's projects. Give the project an owner of its own to keep it apart.
- **Analytics.** Requests appear in usage and logs. They aren't counted as page views.
- **Rollbacks.** The setting belongs to the deployment. Rolling back to one without it closes the names, and going forward opens them again.
- **Private previews** that a connected app publishes can't use the setting.

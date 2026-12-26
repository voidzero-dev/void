---
description: 'Let one public app answer every name one level below its own address, for example for live previews.'
---

# Subdomains

A project on a Void platform has one address, such as `previews.example.app`. With `routing.subdomains`, it also answers every name one level below it: `x7k2.previews.example.app`, `red-panda.previews.example.app` and any other. Use it to give each preview, workspace or customer page an origin of its own, without a project for each.

## Turn It On

Three things have to be in place:

- The project is on a [Void platform](../self-hosted-platform.md) with a domain. In your own Cloudflare account, create a proxied DNS record for `*.previews.example.com`, order a certificate for it, and add the route `*.previews.example.com/*` to `cloudflare.routes` instead.
- The project is [public](../platform/administration/zero-trust.md#project-overrides). Cloudflare Access doesn't cover names two levels deep, so a protected project can't have them.
- A certificate covers `*.previews.example.app`. A platform administrator [orders it once](../platform/installation/domains.md#project-subdomains).

Then add the setting and deploy:

```ts [void.config.ts]
import { defineConfig } from 'void/config';

export default defineConfig({
  routing: { subdomains: true },
});
```

`void deploy` checks all three before it builds, and says what is missing. When it's done, it shows the names:

```text
┌ https://previews.example.app
│ Names   *.previews.example.app
│ Took    38s
```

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

Anyone can make up a name, so answer 404 for the ones you don't know. To decide who may see a preview, check the visitor here too: names are as public as the project.

On `void dev`, open `http://x7k2.localhost:5173`. It reaches the app without any setup.

## Before You Show Pages Nobody Reviewed {#unreviewed-pages}

::: warning
The app serves its own routes on these names too. If it shows pages nobody reviewed, such as generated code or something a user wrote, answer the names before any other route, as the middleware above does. Otherwise such a page can call the app's own API on its own origin.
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

| Address                                         | Answer                                                 |
| ----------------------------------------------- | ------------------------------------------------------ |
| `x7k2.previews.example.app`                     | The app. HTTP redirects to HTTPS                       |
| `a.b.previews.example.app`                      | 404. Names are one level deep                          |
| `x7k2.www.example.com`, below a custom domain   | Nothing. Only the project's platform address has names |
| Any name after a deploy without the setting     | 404, within about a minute                             |
| Any name after the project is protected/deleted | Blocked by Access or 404, both within about a minute   |

- **No shared cache.** Every request reaches the app. [Revalidation](./revalidation.md) and the edge cache for files only apply to the project's own address.
- **Usage.** Requests to these names count toward the [plan](../platform/administration/plans.md) of the project's owner, like requests to its own address. On a plan with a monthly limit, a flood of requests can use it up, and Void then stops all of that owner's projects. Give the project an owner of its own to keep it apart.
- **Analytics.** Requests appear in usage and logs. They aren't counted as page views.
- **Rollbacks.** The setting belongs to the deployment. Rolling back to one without it closes the names, and going forward opens them again.
- **Private previews** that a connected app publishes can't use the setting.

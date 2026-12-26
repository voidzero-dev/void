---
description: 'Let one public app answer every name one level below its own address, for example for live previews.'
---

# Subdomains

A project on a Void platform has one address, such as `previews.example.app`. With `routing.subdomains`, it also answers every name one level below it: `x7k2.previews.example.app`, `red-panda.previews.example.app` and any other. Use it to give each preview, workspace or customer page an origin of its own, without a project for each.

## Turn It On

Three things have to be in place:

- The project is on a [Void platform](../self-hosted-platform.md) with a domain. In your own Cloudflare account, use `cloudflare.routes` and a certificate instead.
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

const OWN = 'previews.example.app';

export default defineMiddleware(async (c, next) => {
  const { hostname } = new URL(c.req.url);
  if (hostname === OWN) {
    return next();
  }
  const name = hostname.split('.')[0];
  const page = await loadPreview(name, c.req.path);
  return page ? c.html(page) : c.text('No such preview', 404);
});
```

`loadPreview` stands for your own code. Anyone can make up a name, so answer 404 for the ones you don't know. To decide who may see a preview, check the visitor here too: names are as public as the project.

On `void dev`, open `http://x7k2.localhost:5173`. It reaches the app without any setup, but its hostname ends in `localhost`, so compare with that while you develop.

## Before You Show Pages Nobody Reviewed {#unreviewed-pages}

::: warning
The app serves its own routes on these names too. If it shows pages nobody reviewed, such as generated code or something a user wrote, answer the names before any other route, as the middleware above does. Otherwise such a page can call the app's own API on its own origin.
:::

A content policy limits what such a page can do. Set it in two places, because your code doesn't run for every answer:

- **What your code answers:** add the header in the middleware.
- **Files:** the platform sends the files of your build without running your code. Add a rule for them in [`routing.headers`](./headers.md). A `/*` rule reaches every file on these names, including `304` and `404` answers. It also replaces the same header on what your code answers, so use a pattern such as `/assets/*` if the two need different policies.

```ts [void.config.ts]
export default defineConfig({
  routing: {
    subdomains: true,
    headers: { '/*': ["Content-Security-Policy: default-src 'self'; frame-src 'none'"] },
  },
});
```

Void adds a strict policy to what the platform itself answers on these names, such as errors and the reserved `/__void` paths, so a page can't use one of those to get around yours. Cloudflare answers paths under `/cdn-cgi/` itself, before Void, and no policy of yours applies there. So don't let such a page frame its own origin or open it in a window: leave `'self'` out of `frame-src`, and add a `sandbox` directive without `allow-popups` if the page doesn't need them.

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

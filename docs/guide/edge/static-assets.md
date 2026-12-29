---
description: "Cache static assets on Cloudflare's edge. Hashed build files stay reusable across deploys."
outline: deep
---

# Static Assets Caching

When someone returns to your app after a deploy, their browser can reuse the scripts and styles that haven’t changed. Vite gives a changed file a new name so the browser knows to fetch it.

## Who answers a URL

Void looks for an answer in this order, in development, in preview and on every target:

1. Files in `middleware/` that cover the path.
2. A file, from `public/` or from the client build.
3. A route or page.

So `public/docs/logo.png` is served beside `pages/docs/[...slug].tsx`, and the page answers every other URL below `/docs/`. The build stops when a file and a route or page have the same path, such as `public/feed.xml` and `routes/feed.xml.ts`.

- An HTML file answers without its extension. `/about.html` redirects to `/about`, and `/docs/index.html` to `/docs/`.
- Names have to match exactly, including capitals.
- Files answer `GET` and `HEAD`. Other methods get `405`, also `OPTIONS`. See [Files for another origin](#files-for-another-origin).
- Anything missing in the build's own folder is a `404` that browsers don't keep, also if your build doesn't put hashes in file names. A page or route answers there only if it is in that folder, such as `pages/assets/[id].tsx`. One that matches every path, such as `pages/[...slug].tsx`, doesn't.

A page or route with a parameter can match a file's URL and have middleware of its own, as an argument of `defineHandler()` or in a `_middleware` file. That middleware runs first, and the file is sent when it lets the request through. So `pages/private/[name].server.ts` with `defineHandler(auth, loader)` also protects `public/private/report.pdf`. For a script of the build, only a page or route in the build's folder does this.

A check inside a loader, a handler or a layout doesn't cover files, because the file is sent instead of running it. The same goes for a function that wraps a handler:

```ts
// routes/private/[name].ts
export const GET = withAuth(handler); // doesn't cover public/private/report.pdf
export const GET = defineHandler(auth, handler); // does
```

The build warns when a file in `public/` is at the URLs of such a route. Pass the check to `defineHandler()`, put it in [`middleware/`](../server-routing.md#global-middleware), or keep the files out of `public/`.

In development, your project's source files belong to Vite, so a script or image tag can load them. In a framework app, the framework decides the order.

## Hashed assets

For example, Vite might write `assets/app-Ab3xK9.js`. The hash in the filename identifies its contents. Files with a hash in their name get this header so browsers and the edge can keep them for a year. The build writes them to `build.assetsDir` (default `assets/`).

```
Cache-Control: public, max-age=31536000, immutable
```

If a [rewrite or fallback](./rewrites.md) sends such a file at a URL without the hash, such as `/latest.js`, browsers check it on every visit. They then get the new file after your next deploy. A URL that ends with the file's whole path, such as `/app/assets/app-Ab3xK9.js`, is still kept for a year. To choose another policy, add a `Cache-Control` rule for the file in [`routing.headers`](./headers.md).

To change the directory for hashed assets, set `build.assetsDir`:

```ts
// vite.config.ts
import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    assetsDir: 'static', // hashed assets go to dist/client/static/
  },
});
```

With `build.assetsDir: ''`, hashed files sit beside your other files. They are still kept for a year, but a Void platform doesn't look for them in earlier versions.

If you turn the hash off, such as with `entryFileNames: 'assets/[name].js'`, browsers ask for these files again on every visit, as for [other files](#non-hashed-assets). The same is true for files you put in `public/assets/`.

Supported meta-frameworks use their own asset directories automatically.

### Void platform deployments

A tab that was open before a deploy can still load its scripts. If the current version doesn't have a file, the platform looks for it in up to five recent deployments of the project. The one that was just replaced is always one of them. It returns the file if its name has a hash and the platform still has it.

This needs a build by Void, which records the files that have a hash. For another tool's build, the platform returns only files of the current version, and browsers keep everything in the assets directory except HTML for a year.

A file of an earlier version keeps the headers it was deployed with. A header rule that you add in a later version doesn't change them, and doesn't stop the file from being found.

If `middleware/` covers the build's folder, let `void deploy` build every version. Don't run `vp build` yourself and deploy with `--skip-build`. Your app then answers first, and only a build by `void deploy` tells the platform which files are missing. Without it, an open tab gets a `404` for a script of an earlier version.

### Native Cloudflare deployments

For apps that use Void routing, `void deploy --platform cloudflare` keeps every fingerprinted file for a year. Files copied from `public/`, files with stable filenames, and rewritten URLs without the fingerprint keep normal revalidation, and explicit `Cache-Control` rules take precedence. Framework integrations use their own asset configuration and `_headers` file.

Use [Custom Headers](./headers) to choose a cache policy for other files. Apply immutable caching only to URLs that change whenever their content changes.

## Non-hashed assets

Browsers ask again for every other file, such as `index.html` and `favicon.ico`, and get a short `304` when it hasn't changed.

```
Cache-Control: public, max-age=0, must-revalidate
```

A Void platform keeps the bytes of each file at the edge, whichever policy the browser gets. They stay there across deploys until the file changes.

Only files are cached this way. A route or page that answers at a URL such as `/avatar.jpg` runs for every request, on every target. Use [Revalidation](./revalidation) to cache pages.

## ETags and 304 Not Modified

Browsers can revalidate a file using its `ETag`. An unchanged file returns `304 Not Modified`.

## Custom headers

On Cloudflare and Void platforms, Void adds `charset=utf-8` to `text/*` types by default. For example, a generated `/llms.txt` gets `text/plain; charset=utf-8` and `/docs/guide.md` gets `text/markdown; charset=utf-8`. You don't need `routing.headers` rules for these files.

Void doesn't add a charset to JSON, source maps, web manifests, XML, or SVG. This lets XML and SVG files declare their own encoding. A Void platform keeps explicit content types stored with existing assets, including any charset.

You can override caching headers or add your own for any static asset path using [Custom Headers](./headers).

## Files for another origin

To let another site read a file, add `Access-Control-Allow-Origin` in [`routing.headers`](./headers.md). That is enough for a simple request, such as `fetch(url)`.

With a header such as `Authorization`, the browser first sends an `OPTIONS` request, which a file refuses. Answer it with Hono's `cors()` in `middleware/`:

```ts
// middleware/01.cors.ts
import { cors } from 'hono/cors';

export const paths = ['/data/**'];

export default cors({ origin: 'https://app.example.com' });
```

Your app then starts for each request below `/data/`.

## Navigation and middleware

On a direct Cloudflare deployment and on a Void platform, a file is sent without starting your app, with the headers from your rules. The app starts first only for:

- paths that `middleware/` covers. A middleware file without `paths` covers every file, so export [`paths`](../server-routing.md#global-middleware) where you can, or leave out the build's folder with `['/**', '!/assets/**']`. With `paths`, a URL with a `%` in it also starts the app, so that no spelling of a path skips the check. The same goes for a doubled slash.
- files that a page or route with its own middleware also matches. When the build can't tell whether a handler has middleware, because another file or a helper makes it, it assumes so.
- on a direct Cloudflare deployment, the sources of redirects and rewrites.
- pages of a static build that have server code.
- the build's folder, when a page or route with a parameter is in it, such as `pages/assets/[id].tsx`. Its middleware or handler has to decide about URLs there, so every script starts the app. Keep such pages out of the folder.
- Void's own paths, `/__void/*` and `/.vite/*`.

On a direct Cloudflare deployment, [`routing.alwaysUseHttps`](./redirects.md#http-to-https) also starts the Worker for every file outside the build's folder. Cloudflare takes at most 100 of these paths and 100 header rules. The build warns when an app needs more, and every file then starts the Worker. To need fewer:

- Use one pattern for many paths: `/docs/*` in [redirects](./redirects.md) and [rewrites](./rewrites.md), or `/docs/**` in the `paths` of middleware.
- Put files into a folder, such as `public/docs/`. Files in the root of `public/` can need a path each, and those in a folder need one together.
- Give files in one folder the same headers, so that one rule covers them.
- Keep the build's files in a folder of their own with `build.assetsDir`.

Files with a header of more than 2,000 characters start it too, because Cloudflare would leave that header out. A redirect, such as the one from `/about.html` to `/about`, is sent without that header. If a rule for only some of these redirects would need more than 100 rules, a redirect can have the headers of the other files in its folder. It is never cached longer than your rules say.

On a direct Cloudflare deployment, the Worker answers where there is no file. That includes the shell of an SPA at a URL such as `/settings` and the 404 page of a static site. On the Workers Free plan these count towards the daily request limit, and Cloudflare answers them with `429` once it is reached. Files keep working.

SPAs serve `index.html` for a `GET` that no file, route or page answers, so client-side routing works. A browser that asks for a script, a style, an image or a `fetch()` gets a plain `404` instead. So does a request below `/api`, unless someone opens the URL in a browser. Caches never keep these answers, whatever a header rule says. A route that answers `404` itself keeps its answer. For a static site with a `404.html` page, set [`routing.notFound`](../../reference/config.md#routing-notfound):

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  routing: { notFound: '404-page' },
});
```

The `404.html` closest to the path answers, so `/docs/missing` gets `docs/404.html` when there is one. Choose `single-page-application`, `404-page`, or `none`. These settings preserve which requests reach middleware and API handlers. Intentional API `404` responses keep their status and body.

SvelteKit, Nuxt, Analog, and Astro handle their own error pages and ignore `routing.notFound`. For direct Cloudflare deployment with TanStack Start, React Router, or vinext, configure the asset binding, directory, and routing policy through the framework's Cloudflare config.

On direct Cloudflare deployments, SvelteKit, Nuxt, Analog, and Astro serve built files and prerendered pages without running the Worker. Other requests reach the framework.

Void sets Cloudflare's [`run_worker_first`](https://developers.cloudflare.com/workers/static-assets/binding/#run_worker_first) itself, so each path that needs the Worker reaches it first. Wherever Void writes these rules, `cloudflare.assets.run_worker_first` in `void.config.ts` stops with an error:

- In an app that uses Void routing, `void dev` and the build stop. To run server code before a path's asset, add a route or middleware for that path.
- A static deploy, including `void deploy --dir`, stops before it starts.
- A deploy to a Void platform stops before the build, because the platform serves assets itself.

Framework apps that deploy with `void deploy --platform cloudflare` still pass `run_worker_first` to Cloudflare.

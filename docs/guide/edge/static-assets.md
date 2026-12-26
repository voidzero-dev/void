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
- Files answer `GET` and `HEAD`. Other methods get `405`.
- Anything missing in the build's own folder is a `404` that browsers don't keep. A page or route answers there only if it is in that folder, such as `pages/assets/[id].tsx`. One that matches every path, such as `pages/[...slug].tsx`, doesn't.

A page or route with a parameter can match a file's URL and have middleware of its own, as an argument of `defineHandler()` or in a `_middleware` file. That middleware runs first, and the file is sent when it lets the request through. So `pages/private/[name].server.ts` with `defineHandler(auth, loader)` also protects `public/private/report.pdf`.

A check inside a loader, a handler or a layout doesn't cover files, because the file is sent instead of running it. Put such a check in [`middleware/`](../server-routing.md#global-middleware), or keep the files out of `public/`.

In development, your project's source files belong to Vite, so a script or image tag can load them. In a framework app, the framework decides the order.

## Hashed assets

For example, Vite might write `assets/app-Ab3xK9.js`. The hash in the filename identifies its contents. Files in `build.assetsDir` (default `assets/`) get this header so browsers and the edge can keep them for a year.

```
Cache-Control: public, max-age=31536000, immutable
```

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

Setting `build.assetsDir` to `""` disables directory-based immutable caching.

Supported meta-frameworks use their own asset directories automatically.

### Void platform deployments

A tab opened before a deploy may request a JavaScript chunk after the new version goes live. If the current deployment is missing that file, the platform serves its exact hashed URL from up to five recent deployments of the same project, provided the file was marked immutable and is still retained. The deployment that was just replaced is always one of them. A new version can change its bundles without immediately breaking those open tabs.

In an app with middleware or routes outside `/api`, but without Pages or SSR, the current deployment must be built with a version of Void that supports this. After a rollback to an older build, such an app doesn't find files from newer deployments.

A file of an earlier version keeps the headers it was deployed with. A header rule that you add in a later version doesn't change them, and doesn't stop the file from being found.

Such a tab gets `404` in an app with Pages, SSR, middleware or routes outside `/api` that you build with `vp build` and deploy with `void deploy --skip-build`, because that build doesn't mark missing files for the platform.

Your app still answers first for a path that runs it, so middleware can refuse a file from another deployment like any other.

### Native Cloudflare deployments

For apps that use Void routing, `void deploy --platform cloudflare` keeps every fingerprinted file for a year. Files copied from `public/`, files with stable filenames, and rewritten URLs keep normal revalidation, and explicit `Cache-Control` rules take precedence. Framework integrations use their own asset configuration and `_headers` file.

Use [Custom Headers](./headers) to choose a cache policy for other files. Apply immutable caching only to URLs that change whenever their content changes.

## Non-hashed assets

Other static files, such as `index.html` and `favicon.ico`, are cached at the edge until the next deploy.

```
Cache-Control: public, s-maxage=31536000, max-age=0, must-revalidate
```

Browsers revalidate these files on each request.

Static asset caching applies to complete `200` responses to `GET` requests:

- All paths in SPAs and static sites
- Paths with file extensions such as `.ico`, `.png`, or `.css` in SSR projects

Requests to `/api/*` and requests with `Cookie`, `Authorization`, or `Cf-Access-Jwt-Assertion` bypass the static asset cache. Use [Revalidation](./revalidation) to cache public SSR pages.

### Opting out

If your worker serves dynamic content at a URL that looks static (e.g., a dynamically generated image at `/avatar.jpg`), you can prevent caching by setting `Cache-Control: private` or `Cache-Control: no-store` in your response headers. Any response with `Cache-Control` containing `private`, `no-store`, or `no-cache`, or with a `Set-Cookie` header, bypasses the edge cache.

## ETags and 304 Not Modified

Browsers can revalidate a file using its `ETag`. An unchanged file returns `304 Not Modified`.

## Custom headers

On Cloudflare and Void platforms, Void adds `charset=utf-8` to `text/*` types by default. For example, a generated `/llms.txt` gets `text/plain; charset=utf-8` and `/docs/guide.md` gets `text/markdown; charset=utf-8`. You don't need `routing.headers` rules for these files.

Void doesn't add a charset to JSON, source maps, web manifests, XML, or SVG. This lets XML and SVG files declare their own encoding. A Void platform keeps explicit content types stored with existing assets, including any charset.

You can override caching headers or add your own for any static asset path using [Custom Headers](./headers).

## Navigation and middleware

On a direct Cloudflare deployment, Cloudflare sends a file without starting your Worker, with the headers from your rules. The Worker starts first only for:

- paths that `middleware/` covers. A middleware file without `paths` covers every file, so export [`paths`](../server-routing.md#global-middleware) where you can. With `paths`, a URL with a `%` in it also starts the Worker, so that no spelling of a path skips the check.
- files that a page or route with its own middleware also matches. When the build can't tell whether a handler has middleware, because another file or a helper makes it, it assumes so.
- the sources of redirects and rewrites.
- pages of a static build that have server code.

With [`routing.alwaysUseHttps`](./redirects.md#http-to-https), the Worker starts for every file outside the build's folder. Cloudflare takes at most 100 of these paths and 100 header rules. The build tells you when an app needs more, and every file then starts the Worker.

Where there is no file, the Worker answers. That includes the shell of an SPA at a URL such as `/settings` and the 404 page of a static site. On the Workers Free plan these count towards the daily request limit, and Cloudflare answers them with `429` once it is reached. Files keep working.

SPAs serve `index.html` for a `GET` that no file, route or page answers, so client-side routing works. A browser that asks for a script, a style, an image or a `fetch()` gets a plain `404` instead, and so does any path below `/api`. Caches never keep these answers, whatever a header rule says. For a static site with a `404.html` page, set [`routing.notFound`](../../reference/config.md#routing-notfound):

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

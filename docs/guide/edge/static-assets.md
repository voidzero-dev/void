---
description: "Cache static assets on Cloudflare's edge. Hashed build files stay reusable across deploys."
outline: deep
---

# Static Assets Caching

When someone returns to your app after a deploy, their browser can reuse the scripts and styles that haven’t changed. Vite gives a changed file a new name so the browser knows to fetch it.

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

A tab opened before a deploy may request a JavaScript chunk after the new version goes live. If the current deployment is missing that file, the platform serves its exact hashed URL from up to five recent deployments of the same project, provided the file was marked immutable and is still retained. Both deployments must be built with a version of Void that supports this, so for an app without Pages or SSR it starts with the second deploy after you upgrade. The deployment that was just replaced is always one of them. A new version can change its bundles without immediately breaking those open tabs.

When a [header rule](./headers) gives a hashed file another `Cache-Control`, the platform can't find that file in another deployment, and a tab that needs it gets `404`. This also happens in apps where the platform [keeps its own policy](./headers#scope) for the current file. The last matching rule decides, so `no-cache` for `/*` is safe when a later rule gives `/assets/*` the default `public, max-age=31536000, immutable` again.

The same happens when you build with `vp build` and deploy with `void deploy --skip-build`, because that build doesn't mark missing files for the platform.

For apps with Pages, SSR, middleware or routes outside `/api`, the platform serves hashed files without running your app. Its edge cache then holds them for everyone, including people signed in to the app or through Access. It checks Access before each request. Your code still sees these requests first when middleware or a route covers the path. See [Navigation and middleware](#navigation-and-middleware).

### Native Cloudflare deployments

For apps that use Void routing, `void deploy --platform cloudflare` gives fingerprinted JavaScript, CSS, fonts, and other emitted assets in `build.assetsDir` immutable caching. In static Pages builds, assets served directly beyond Cloudflare's 100-rule `_headers` limit keep normal revalidation. Files copied from `public/`, files with stable filenames, and rewritten URLs keep normal revalidation, and explicit `Cache-Control` rules take precedence. Framework integrations use their own asset configuration and `_headers` file.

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

Requests to `/api/*` and requests with `Cookie`, `Authorization`, or `Cf-Access-Jwt-Assertion` bypass this cache, except for hashed assets that [skip your app](#void-platform-deployments). Use [Revalidation](./revalidation) to cache public SSR pages.

### Opting out

If your worker serves dynamic content at a URL that looks static (e.g., a dynamically generated image at `/avatar.jpg`), you can prevent caching by setting `Cache-Control: private` or `Cache-Control: no-store` in your response headers. Any response with `Cache-Control` containing `private`, `no-store`, or `no-cache`, or with a `Set-Cookie` header, bypasses the edge cache.

## ETags and 304 Not Modified

Browsers can revalidate a file using its `ETag`. An unchanged file returns `304 Not Modified`.

## Custom headers

You can override caching headers or add your own for any static asset path using [Custom Headers](./headers).

## Navigation and middleware

Void serves static files directly unless application code needs to handle the request first. API requests reach your Worker. Apps with middleware, routes outside `/api`, Pages, or SSR run application code before serving fallback HTML.

On direct Cloudflare deployments with Void routing, Cloudflare can serve files like `public/favicon.ico`, `public/robots.txt`, and fingerprinted CSS, fonts, and images without starting your Worker. Void keeps matching routes, middleware, and redirect or header rules in control. Within Cloudflare’s 100 routing rules, fingerprinted chunks come first, then public files, then other fingerprinted files. Public files keep their normal cache policy.

Void platforms do the same for apps with Void routing. One rule covers each file type in `build.assetsDir`, so the number of files doesn't matter. Your app still answers requests for:

- Every file, when the app has middleware without `paths`.
- Every file in `build.assetsDir`, when a page, a route or middleware `paths` can match a path in that directory. A catch-all page such as `pages/[...slug].tsx` does.
- Files that aren't hashed but share a directory with the ones that are, such as files copied from `public/assets/`. Keep them in another directory, such as `public/images/`.
- Files with a `Cache-Control` [header rule](./headers) of your own, so your policy reaches the browser.

Each hashed file needs a rule of its own, up to 100, when your app decides about other URLs in that directory. This is the case for an SPA with server routes outside `/api`, an app with a [fallback rule](./rewrites), a `Cache-Control` rule that can give a file in `build.assetsDir` another policy, and a file type that unhashed files there share. A file from an earlier deployment then goes through your app first.

This needs a deploy that runs the build. `void deploy --skip-build`, [`prepareDeployArtifact`](/reference/api/deploy) and a platform that hasn't been upgraded keep sending these files through your app.

SPAs serve `index.html` for unmatched HTML navigation so client-side routing works. For a static site with a `404.html` page, set [`routing.notFound`](../../reference/config.md#routing-notfound):

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  routing: { notFound: '404-page' },
});
```

Choose `single-page-application`, `404-page`, or `none`. These settings preserve which requests reach middleware and API handlers. Intentional API `404` responses keep their status and body.

SvelteKit, Nuxt, Analog, and Astro handle their own error pages and ignore `routing.notFound`. For direct Cloudflare deployment with TanStack Start, React Router, or vinext, configure the asset binding, directory, and routing policy through the framework's Cloudflare config.

On direct Cloudflare deployments, SvelteKit, Nuxt, Analog, and Astro serve built files and prerendered pages without running the Worker. Other requests reach the framework.

Void sets Cloudflare's [`run_worker_first`](https://developers.cloudflare.com/workers/static-assets/binding/#run_worker_first) itself, so each path that needs the Worker reaches it first. Wherever Void writes these rules, `cloudflare.assets.run_worker_first` in `void.config.ts` stops with an error:

- In an app that uses Void routing, `void dev` and the build stop. To run server code before a path's asset, add a route or middleware for that path.
- A static deploy, including `void deploy --dir`, stops before it starts.
- A deploy to a Void platform stops before the build, because the platform serves assets itself.

Framework apps that deploy with `void deploy --platform cloudflare` still pass `run_worker_first` to Cloudflare.

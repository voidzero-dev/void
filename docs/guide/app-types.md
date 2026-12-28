---
description: 'Build a Void app, use your existing Vite framework, or deploy a static site. Void manages resources and deployment for each.'
outline: deep
---

# Supported App Types

If you’re starting with file-based routes and pages, build a [Void app](#void-apps). If you already use a Vite-based framework, keep its routing and add a [framework integration](#meta-frameworks). For a site that builds to a directory of HTML, CSS, and JavaScript, you can [deploy those files](#pre-built-static-sites) directly.

Void detects the app type from your project. You can also set it in [`void.config.ts`](../reference/config.md).

## Void Apps

In a Void app, Void handles server routing and deployment. Use React, Vue, Svelte, or Solid for server-rendered pages, or build a frontend with any library that works with Vite.

A Void app can be **API-only** (just `routes/`), a **SPA + API** (frontend in `src/` with API routes), or **full-stack with pages mode** (server-rendered pages in `pages/` with co-located data loading):

<VoidAppFileTree annotations />

Resources such as D1, KV, and R2 are [inferred from your code](../reference/resource-inference.md) and provisioned when you deploy.

Void apps can also use [`output: 'static'`](./ssg.md) to pre-render all pages at build time. That gives you a fully static site that can be deployed anywhere, with no Cloudflare Worker required.

**Deploy:** `void deploy` builds the app, provisions resources, applies migrations, and uploads it to your saved Cloudflare or Void target. See [Deployment](./deployment.md) for setup.

## Meta Frameworks

Keep your framework’s routing and rendering. Add `voidPlugin()` for resource bindings, typed database queries, migrations, and deployment. Follow the setup guide for [TanStack Start](../integrations/frameworks/tanstack-start.md), [React Router](../integrations/frameworks/react-router.md), [Solid start mode](../integrations/frameworks/solid-start.md), [SvelteKit](../integrations/frameworks/sveltekit.md), [Nuxt](../integrations/frameworks/nuxt.md), [Analog](../integrations/frameworks/analog.md), or [Astro](../integrations/frameworks/astro.md). See [feature support](../integrations/frameworks/overview.md#feature-support) for background jobs, caching, and authentication.

## Pre-built Static Sites

Deploy a directory of static files with `void deploy --dir <path>`. Point it at the build output, such as `dist`, or at a folder such as `public/` that holds only the site’s files. `void deploy` refuses the project root, which would publish your source and `package.json`, along with any folder that contains the project or sits inside `.void/deploy`. If your site’s `index.html` is in the project root, move the site’s files into a folder such as `public/` first.

Void publishes every file in the folder except:

- `.git`, `.env*` (including `.envrc`), `.dev.vars` and `.dev.vars.*`, `.npmrc`, `.yarnrc` and `.yarnrc.yml`, at any depth. They hold repository history or credentials, so no deploy uploads them, whatever the app type.
- `.DS_Store` files.
- `_headers` and `_redirects` at the top of the folder, which Void reads as [header](./edge/headers.md#headers-files) and [redirect](./edge/redirects.md#framework-redirects-files) rules instead of serving.
- `.assetsignore` itself. List other files to leave out in it, using `.gitignore` syntax. A `!` pattern there can’t bring back the private files above.

A symlink in the folder stops the deploy, because it could point at a file outside the folder.

**SPAs** (client-side single-page apps) serve `index.html` with a 200 status when a page is opened at a path that matches no file, so client-side routing works out of the box. Missing files under the hashed assets folder (`/assets/`) return 404 instead. Detected when `vite` is a dependency and no backend files exist.

**Static sites** (static site generators like VitePress, Docusaurus, or any pre-built directory) produce per-page HTML files. Detected when a known SSG is a dependency, or when using the `--dir` flag.

At the edge, the resolution order is:

1. Exact file path (`/styles.css` → `styles.css`)
2. Nested index (`/about` → `about/index.html`)
3. `404.html` with **status 404** (if the file exists)
4. Plain 404 response

## Adding a backend to a static site

If you add API routes to a static site generator, tell Void whether to deploy the backend too. Auto-detection sees both the SSG dependency and backend files, and stops until you set `inference.appType`.

To deploy both, set `appType` to `"void"` and build the static site before the Void app:

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  inference: {
    appType: 'void',
    build: 'vitepress build && vite build',
  },
});
```

```ts
// vite.config.ts
import { defineConfig } from 'vite';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [voidPlugin()],
  // The SSG's output becomes the static assets of the Void build.
  publicDir: '.vitepress/dist',
});
```

Add `voidPlugin()` only to the root `vite.config.ts`.

If your VitePress source directory is the project root (the default when you run `vitepress build` without setting `srcDir`), VitePress also loads the root `vite.config.ts`. Tell VitePress to skip this file so that only the Void build uses it:

```ts
// .vitepress/config.ts
import { defineConfig } from 'vitepress';

export default defineConfig({
  vite: { configFile: false },
});
```

If your site already uses options from the root `vite.config.ts`, such as `plugins` or `resolve.alias`, move them into this `vite` object. Options that your API routes also need belong in both files.

`vitepress dev` serves the pages without your API. To try both together, build them and start a preview:

```sh
npx vitepress build
npx vite build
npx vite preview
```

If `.vitepress/` is in a subfolder such as `docs/`, you don't need `configFile: false`, because VitePress looks for a Vite config in that folder. Use `vitepress build docs` in `void.config.ts` and the commands above, and set `publicDir` to `docs/.vitepress/dist`.

The Worker handles unmatched requests. Set [`routing.notFound`](../reference/config.md#routing-notfound) to serve the generator's `404.html` for those requests:

```ts
import { defineConfig } from 'void/config';

export default defineConfig({ routing: { notFound: '404-page' } });
```

To deploy only the static output, set:

```ts
import { defineConfig } from 'void/config';

export default defineConfig({ inference: { appType: 'static' } });
```

## Explicit Configuration

To lock the app type and skip auto-detection, set `inference.appType` in [`void.config.ts`](../reference/config.md):

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  inference: {
    appType: 'static',
    outputDir: '.vitepress/dist',
  },
});
```

- `inference.appType`: `"void"`, `"framework"`, `"spa"`, or `"static"`
- `inference.outputDir`: output directory for static app types (relative to project root). Defaults to `"dist"`. In an app with `voidPlugin()`, it defaults to the folder that the last build wrote the browser files to: `dist/client`, unless the Vite config moves it

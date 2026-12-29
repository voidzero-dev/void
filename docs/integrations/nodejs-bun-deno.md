---
description: 'Build a Void server for Node.js, Bun, or Deno, and run it on your own machine, in a container, or with another host.'
outline: deep
---

# Node.js, Bun, and Deno

Build a Void app for Node.js, Bun, or Deno and run it on your own machine, in a container, or with a hosting provider.

## Getting Started

### 1. Configure the target

In `void.config.ts`, set `target` to `node`, `bun`, or `deno` to match the server runtime.

```ts
import { defineConfig } from 'void/config';

export default defineConfig({ target: 'node' });
```

### 2. Install the server dependency (Node.js only)

Node.js requires `@hono/node-server` as an additional dependency. Bun and Deno use their built-in HTTP servers.

```bash
npm install @hono/node-server
```

### 3. Develop

```bash
npx vite dev
```

The development server reloads routes and pages when you edit them.

### 4. Build and run

```bash
npx vite build
node dist/ssr/index.js
```

For Bun:

```bash
bunx vite build
bun dist/ssr/index.js
```

For Deno:

```bash
deno run -A npm:vite build
deno run -A dist/ssr/index.js
```

Run these commands from your app directory. The server listens on `PORT` (env variable) or `3000` by default.

Deploy `dist/ssr` and `dist/client` together. A build for these targets always uses these folders. `outDir` in the Vite config doesn't move them.

## Build Output

The build produces two entry points:

```
dist/
  ssr/
    app.js       ← Hono app with static asset middleware (default export)
    index.js     ← imports app.js and starts the HTTP server
    void-files.js ← the files in client/ with their cache headers
  client/        ← static assets (pages mode only)
    .vite/manifest.json
    assets/
      ...
```

- **`app.js`:** exports the Hono app instance. Use it for programmatic embedding, testing, or custom server setups.
- **`index.js`:** imports `app.js` and starts the server. This is what you run in production.

For Node.js and Bun, the build stores Brotli and gzip copies of client assets in `dist/ssr/.void-precompressed`. Keep that directory when you deploy the server so it can send compressed assets to clients that accept them. If a CDN or reverse proxy already compresses responses, set [`precompress`](../reference/config.md#precompress) to `false` to skip this build step.

The server reads `void-files.js` when it starts and adds files that you put in `dist/client` after the build. Browsers keep hashed files for a year and ask again for others, which get `304` when they haven't changed. Files that no `middleware/` file covers skip your app.

`vite preview` also uses `app.js` to serve your built app locally.

Void bundles packages that depend on `void` into `dist/ssr`. If one of those packages loads a native addon or reads files from a dependency at runtime, add that dependency to your app’s `dependencies`. Match the version the package uses and deploy it alongside the server.

## What Works

These Void features work identically across all targets:

- [File-based routing](../guide/server-routing.md) (`routes/`, `middleware/`)
- [Pages mode](../guide/pages-routing/overview.md) with SSR (React, Vue, Svelte, Solid)
- [Typed fetch client](../guide/typed-fetch.md) (`void/client`)
- [Custom headers](../guide/edge/headers.md) (`routing.headers`)
- [Redirects](../guide/edge/redirects.md) (`routing.redirects`)
- [Static site generation](../guide/ssg.md)
- [Vite preview](https://vite.dev/guide/cli#vite-preview) for testing production builds locally

## What's Different

### Image generation

When using [`void/image`](../guide/image-generation.md), pass a renderer that supports your server runtime. The built-in Browser Run renderer requires a Cloudflare binding.

### Environment variables

Supply server values through your host's environment and read them with `process.env` in Node.js or Bun, or `Deno.env.get()` in Deno. The `void/env` schema and secret workflow requires Cloudflare.

For browser code, use Vite's `import.meta.env.VITE_*` values. These are embedded at build time and must not contain secrets.

### No Cloudflare bindings

The following imports are **not available** with a non-CF target and produce a compile-time error:

| Import         | CF Feature               |
| -------------- | ------------------------ |
| `void/db`      | D1 (SQL database)        |
| `void/kv`      | KV (key-value storage)   |
| `void/storage` | R2 (blob storage)        |
| `void/auth`    | Void-managed Better Auth |
| `void/ai`      | Workers AI               |
| `void/sandbox` | Cloudflare Sandboxes     |
| `void/flags`   | Cloudflare feature flags |
| `void/env`     | Typed environment schema |

If you need a database or storage, use an external provider and connect via standard Node.js libraries.

WebSocket route files (`*.ws.ts`) require Cloudflare. You can still use the `void/ws` browser client to connect to a separately hosted WebSocket server.

### No cron job runtime

To run [cron jobs](../guide/jobs.md) from `crons/`, call the exported `scheduled` handler from your hosting platform's scheduler, a systemd timer, or a library such as `node-cron`.

### No inbound email

[Inbound email handlers](../guide/email/receiving.md#inbound) and `sendEmail` require Cloudflare. Use an external mail provider on other targets.

### No prerendering

[Edge prerendering](../guide/edge/prerendering.md) requires Cloudflare. Build-time [static generation](../guide/ssg.md) is available on all targets.

### No `void deploy`

`void deploy` handles Cloudflare and Void platform deployments. For Node.js, Bun, or Deno, run `vite build` and deploy `dist/` using your hosting provider's workflow.

### Ignored config fields

Void warns and ignores these Cloudflare-specific `void.config.ts` fields on other targets:

- `inference.bindings`: Cloudflare binding configuration
- `remote`: remote binding proxy
- `worker`: Cloudflare-specific config
- `routing.revalidate`: edge caching, only on Cloudflare

If you enable auth through `void/auth`, `void/client`, or `auth.ts`, Void fails the build for non-CF targets. Use Better Auth directly for Node/Bun/Deno deployments.

## Programmatic Usage

Since `app.js` exports the Hono app, you can import it into a custom server:

```ts
import app from './dist/ssr/app.js';

// Use with any Node.js HTTP framework
const response = await app.fetch(new Request('http://localhost/api/hello'));
console.log(await response.json()); // { message: "Hello from Node.js!" }
```

This is useful for testing, embedding in Express/Fastify, or running in serverless environments that accept a `fetch` handler.

### Serving the client build from somewhere else

To embed your app in a [single executable](https://nodejs.org/api/single-executable-applications.html), pass an `ASSETS` object with a `fetch(request)` method to `app.fetch()`. Void uses it for the client manifest, scripts, styles, and public files instead of reading `dist/client`.

Your `ASSETS` object controls how the files are served. Set [`precompress`](../reference/config.md#precompress) to `false` when building an executable that supplies its own assets.

For Node.js, store assets under their URL paths, including `/.vite/manifest.json`, `/assets/…`, and files copied from `public/`:

```ts
import { getAsset } from 'node:sea';
import { serve } from '@hono/node-server';
import app from './dist/ssr/app.js';

const types: Record<string, string> = {
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
};

const ASSETS = {
  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    try {
      const type = types[pathname.slice(pathname.lastIndexOf('.'))] ?? 'application/octet-stream';
      return new Response(getAsset(pathname), { headers: { 'content-type': type } });
    } catch {
      return new Response('Not Found', { status: 404 });
    }
  },
};

serve({ fetch: (request, env) => app.fetch(request, { ...env, ASSETS }), port: 3000 });
```

Keep the server's existing `env` values when adding `ASSETS`, so `getConnInfo()` can read the incoming request.

For Bun, import each client file with `{ type: 'file' }` so `bun build --compile` embeds it as an asset. Generate this module after each `vite build`, since filenames change with the build. Don't list client scripts as build entry points; Bun would bundle them as executable code:

```ts
// client-files.ts, written after each `vite build`
import manifest from './dist/client/.vite/manifest.json' with { type: 'file' };
import pagesClient from './dist/client/assets/pages-client-BZk7n9j7.js' with { type: 'file' };

const files: Record<string, string> = {
  '/.vite/manifest.json': manifest,
  '/assets/pages-client-BZk7n9j7.js': pagesClient,
};
export default files;
```

Then serve them from the compiled executable, passing Bun's `Server` as `server` so `getConnInfo()` still works:

```ts
import files from './client-files.ts';
// server.ts, compiled with `bun build --compile server.ts --outfile server`
import app from './dist/ssr/app.js';

const ASSETS = {
  async fetch(request: Request): Promise<Response> {
    const path = files[new URL(request.url).pathname];
    return path ? new Response(Bun.file(path)) : new Response('Not Found', { status: 404 });
  },
};

Bun.serve({ fetch: (request, server) => app.fetch(request, { server, ASSETS }), port: 3000 });
```

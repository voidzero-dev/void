---
description: 'Build a Void app for standalone workerd and run it on your own machine or in a container, without deploying to Cloudflare.'
outline: deep
---

# workerd

Set `target` to `"workerd"` in `void.config.ts` to build an app that [workerd](https://github.com/cloudflare/workerd) serves on your own machine or in a container. workerd is the open source runtime of Cloudflare Workers. Nothing is deployed to Cloudflare, and you need no Cloudflare account.

::: warning Experimental
This target relies on workerd features that workerd itself marks as experimental. Its output can change between Void releases.
:::

## Getting Started

### 1. Configure the target

```ts
// void.config.ts
import { defineConfig } from 'void/config';

export default defineConfig({ target: 'workerd' });
```

### 2. Install workerd

Void already installs workerd for local development. Add the same version to your app, so that your project has a single copy and `vite preview` runs the same workerd as the `workerd` command:

```bash
npm ls workerd                     # prints the version that Void installed
npm install -D workerd@<version>
```

### 3. Build

```bash
npx vite build
```

The build writes `dist/` as usual, and `.void/workerd/` for workerd.

### 4. Run

```bash
npx workerd serve --experimental .void/workerd/
```

workerd listens on `http://localhost:8787`. To listen elsewhere, add `--socket-addr http=127.0.0.1:3000`. The `--experimental` flag is required, because workerd marks features that this target relies on, such as static assets and KV, as experimental.

Ctrl+C stops workerd immediately. To let it finish open requests first, send it `SIGTERM`.

You can also run the build with `npx vite preview`, as described in [Development](#development).

## Build Output

```
.void/workerd/
  wrangler.json   ← the config workerd reads
  worker/         ← the Worker
  assets/         ← static assets
  .cloudflare/    ← your app's data, written by workerd
```

Each build replaces `wrangler.json`, `worker/`, and `assets/`. As in a [deployment](../guide/app-types.md#pre-built-static-sites), `assets/` leaves out the files that hold repository history or credentials, such as `.git` and `.env`.

## Data

workerd keeps your app's data in `.void/workerd/.cloudflare/`: Durable Objects, KV, R2, the messages that wait in a queue, and the instances of your Workflows. A build leaves this directory alone, so the data is still there after you rebuild and start workerd again. Delete the directory to start with no data.

To keep the data elsewhere, add `--data-dir <directory>`. A build empties directories in `.void/`, `.cloudflare/`, and each [`build.outDir`](https://vite.dev/config/build-options#build-outdir) of your Vite config (`dist/` by default), so choose a directory outside these. The build cannot warn you: it only looks for data that `.void/workerd/` holds or links to.

The data stays with your app when you rename the app or add [`cloudflare`](../reference/config.md#cloudflare) settings to `void.config.ts`, such as the ID of a KV namespace.

The pages that [revalidation](../guide/edge/revalidation.md) caches are part of this data. A build serves only the pages that were cached with the same Worker and config. A build that changes neither keeps the cache, for example when only a file in `public/` changed. A build that changes either does not serve the pages of the build before it. Those stay in the directory, and a later build with the earlier Worker and config serves them again.

Nothing is rendered ahead of time, because nothing deploys the build. A page with [prerendering](../guide/edge/prerendering.md) renders on its first request and is cached after that.

## What Works

- [API routes](../guide/server-routing.md) (`routes/`)
- [Pages mode](../guide/pages-routing/overview.md) with SSR
- [Static assets](../guide/edge/static-assets.md)
- [Revalidation](../guide/edge/revalidation.md) (`routing.revalidate`, `void/isr`)
- [Durable State](../guide/durable-state.md) (`void/durable`)
- [Key-value storage](../guide/kv.md) (`void/kv`)
- [Object storage](../guide/storage.md) (`void/storage`)
- [Environment variables](../guide/env-vars.md) (`void/env`), with the differences in [Environment Variables](#environment-variables)
- [Cron jobs](../guide/jobs.md) (`crons/`)
- [Queues](../guide/queues.md) (`queues/`, `void/queues`)
- [Workflows](../guide/workflows.md) (`workflows/`, `void/workflows`)
- [WebSocket routes](../guide/websockets.md) (`*.ws.ts`)
- [Live event streams](../guide/live.md) (`void/live`)

## What Is Not Supported Yet

The target does not support these features yet. The build fails when an app uses one of them:

- A database: `void/db`, a `db/` directory, or PostgreSQL or MySQL
- [Auth](../guide/auth.md) (`void/auth`)
- [Email](../guide/email.md) (`void/email`, `email/`)
- [Calls between apps](../guide/calling-another-app.md) (`apps`, `callers`)
- Workers AI, image generation with Browser Run, and Sandboxes
- [Your own Worker entrypoint](./cloudflare.md#keep-your-worker-entrypoint) (`cloudflare.main`) and [named Worker exports](./cloudflare.md#named-worker-exports) (`worker.exports.ts`)
- [Meta frameworks](./frameworks/overview.md) and [`output: "static"`](../reference/config.md#output)

The error names the feature. For Workers AI, Browser Run, and Sandboxes, it names the field that the feature adds to the Worker config: `ai`, `browser`, or `containers`.

The build also fails when `void.config.ts` has a setting that the target does not support yet, such as `worker.limits`, the `schedules` of a Workflow, or a binding in [`cloudflare`](../reference/config.md#cloudflare) of a kind that this page does not list, such as a service binding. The error names the field. [`routing.subdomains`](../reference/config.md#routing-subdomains) needs a Void platform, so `vite dev` does not start with it either.

workerd does not evaluate [feature flags](../guide/flags.md). Your app builds, and `void/flags` returns the fallback that `defineFlags` declares for every flag, as in [local development](../guide/flags.md#try-it-locally).

### No `void deploy`

`void deploy` stops with an error for this target. Build the app and run `.void/workerd/` with workerd yourself.

## Environment Variables

Declare the values your app needs in [`env.ts`](../guide/env-vars.md) and read them from `void/env`, as with the Cloudflare target.

When you run the build yourself, workerd takes each server value from its own environment. The variable has the name of the value, in upper case:

```bash
STRIPE_KEY=sk_live_example npx workerd serve --experimental .void/workerd/
```

The build prints these variables and marks the required ones. It writes no value to its output.

Use upper-case names in `env.ts`. For a value named `path`, workerd reads `PATH`, which your system sets for itself, so your app receives that text instead of its default.

workerd starts even when a required value is not set. Your Worker then returns `500` for every request it handles, including `/__void/ready`, and the output of workerd names the missing value.

A value that is optional or has a default can stay unset. For each one, workerd prints a line at startup such as `env.REGION: REGION is not set; "REGION" is not found`.

`vite dev` and `vite preview` take the values from `.env` and the shell under their own names, such as `STRIPE_KEY`, as described in [Local development](../guide/env-vars.md#local-development). For a value named `path`, both look for `path`, not `PATH`.

Two things differ from the Cloudflare target:

- Your app receives only the server values that `env.ts` declares, and the secrets that `secrets.required` lists in the [`cloudflare`](../reference/config.md#cloudflare) settings.
- Read server values while your app handles a request or an event. They are not available at the top level of a module or in the constructor of a Durable Object class.

## Cron Jobs, Queues, and Workflows

[Cron jobs](../guide/jobs.md), [queues](../guide/queues.md), and [Workflows](../guide/workflows.md) run in the workerd process that serves your app. They need no other service.

- **Cron jobs** run on their schedule while workerd runs. When the time of a job passes while workerd is stopped, the job runs once as soon as workerd starts again. To run a job manually, use the [trigger of the dev server](../guide/jobs.md#local-development). A build has no manual trigger.
- **Queued messages** and **Workflow instances** are part of your app's [data](#data). After a restart, workerd delivers the messages that waited, and a sleeping Workflow resumes.
- **Queue batches** are delivered at the same time. For a queue that sets [`maxConcurrency`](../guide/queues.md#consumer-options), workerd delivers one batch at a time, also when the limit is higher.

## Development

`vite dev` runs your app with hot module replacement, as with the Cloudflare target, and keeps its own data. When the app uses a feature that this target does not support yet, the dev server still starts, and prints a warning that says why `vite build` would fail.

`vite preview` serves the last build with workerd, as `workerd serve --experimental .void/workerd/` does, so it uses the same data in `.void/workerd/.cloudflare/`. It needs no workerd of your own: it runs the workerd that Void installs. Run `vite build` first. Options such as `--port`, `--host`, `--open`, [`preview.https`](https://vite.dev/config/preview-options#preview-https), and [`preview.proxy`](https://vite.dev/config/preview-options#preview-proxy) work as usual, and stopping the preview stops workerd.

### Differences from `vite dev`

Some code that works in `vite dev` behaves differently on workerd:

- **Requests to your own machine or network fail.** A `fetch()` to `localhost` or to a private address throws `Network connection failed: connecting to <address> is not allowed`. Requests to public addresses work.
- **Less is known about the client.** `request.cf` has only `clientIp`, the address and port of the client. It has no location fields such as `country`, and a request has no `CF-Connecting-IP` header.
- **A `Range` request for a static file returns the whole file**, with status `200`.
- **Cron jobs run on their own.** `vite dev` runs a job only when you call its trigger. workerd runs each job on its schedule, in `vite preview` too.
- **Queue batches are delivered at the same time.** `vite dev` delivers one batch of a queue at a time. On workerd, a consumer handles several batches at once, unless the queue sets [`maxConcurrency`](../guide/queues.md#consumer-options).
- **A Workflow has a different name.** `event.workflowName` is the name of the Workflow's binding, such as `WORKFLOW_PUBLISH_POST`. In `vite dev` it starts with the name of your app, as it does on Cloudflare.

`vite preview` runs your app on workerd, so use it to check code that depends on one of these.

One option of Vite differs too: when the `bypass` function of a [`preview.proxy`](https://vite.dev/config/preview-options#preview-proxy) rule returns a path for an HTTP request, `vite preview` sends the request to your app under that path, but in `vite dev` only a static file answers under it, not a route.

## Run in a Container

To run your app on a server, put the build and workerd into a container image. Your app needs `workerd` in its `devDependencies`, as in [Getting Started](#_2-install-workerd).

```dockerfile
# Dockerfile
# The slim Node.js image lacks the build tools that `npm ci` runs for a Void app.
FROM node:24-bookworm AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npx vite build
RUN cp "$(node -p "require('workerd').default")" /usr/local/bin/workerd

FROM debian:bookworm-slim
# workerd does not start without CA certificates.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY --from=build /usr/local/bin/workerd /usr/local/bin/workerd
COPY --from=build /src/.void/workerd /app
EXPOSE 8080
VOLUME /data
CMD ["workerd", "serve", "--experimental", "--socket-addr", "http=*:8080", "--data-dir", "/data", "/app"]
```

Add a `.dockerignore` file. Without it, the image contains the data of your local runs from `.void/`, and your local `.env` is copied into the build stage:

```
# .dockerignore
node_modules
dist
.void
.cloudflare
.void-wrangler.jsonc
.env
```

Build the image and run it:

```bash
docker build -t my-app .
docker run -p 8080:8080 -v my-app-data:/data -e STRIPE_KEY=sk_live_example my-app
```

- **Data:** workerd keeps your app's data in `/data`. Mount a volume there, or the data is lost when the container is removed. To back the data up, stop the container and copy the volume. Back it up before you deploy a build made with a newer Void, which can bring a newer workerd.
- **One container:** run one container for your app, with a volume of its own. Each container runs every cron job of your app, so with more containers, each job runs once per container.
- **Server values:** pass each one with `-e`, under the name in [Environment Variables](#environment-variables).
- **Health check:** `GET /__void/ready` returns `200` once your app can serve requests.
- **Stopping:** `docker stop` lets workerd finish open requests. workerd also waits while a client holds a WebSocket or a live event stream open, at most until Docker's stop timeout.

### HTTPS

workerd serves plain HTTP. To serve HTTPS, put a reverse proxy in front of the container. The proxy must pass the `Host` header on and set `X-Forwarded-Proto`, as Caddy's `reverse_proxy` does by default. Your app then sees `https://` URLs, and [`routing.alwaysUseHttps`](../reference/config.md#routing-alwaysusehttps) redirects only requests that came over HTTP.

Your app trusts `X-Forwarded-Proto` from any client, so make sure that only the proxy can reach the container.

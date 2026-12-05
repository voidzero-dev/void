# Void on workerd

A Void app that runs on [workerd](https://github.com/cloudflare/workerd), the open source runtime of Cloudflare Workers, on your own machine. Nothing is deployed to Cloudflare, and no Cloudflare account is needed.

`target: "workerd"` in [`void.config.ts`](./void.config.ts) makes `vp build` also write `.void/workerd/`, a directory that workerd serves as it is.

> [!WARNING]
> The `workerd` target is experimental. It relies on workerd features that workerd itself marks as experimental, and it is not intended for production use.

The app has a server-rendered page (`@void/react`), static files in `public/`, API routes with validated input, a Durable Object (`void/durable`), KV (`void/kv`), R2 (`void/storage`), a queue (`void/queues`), a Workflow (`void/workflows`) and a cron job.

## Run it

Build the packages once from the repository root:

```sh
vp install
vp run build
```

Then run the commands below in this directory, `playground/workerd-app`.

### 1. Build

```sh
vp build
```

The build ends with `Wrote .void/workerd/`. The directory holds the config that workerd reads, the Worker and the static assets:

```
.void/workerd/
├── wrangler.json
├── worker/
└── assets/
```

### 2. Start

```sh
vp run start
```

The script runs `workerd serve --experimental .void/workerd/` with the `workerd` of this playground's dev dependencies. workerd prints `Listening on http://localhost:8787`. Check first that no other process uses port 8787.

### 3. Send requests

In another terminal:

```sh
# API routes
curl -i http://localhost:8787/api/health
curl 'http://localhost:8787/api/echo/alice?q=1'

# Server-rendered page, and a static file from public/
curl http://localhost:8787/
curl -i http://localhost:8787/hello.txt

# Durable Object: each request adds 1 to the counter named "visits"
curl -X POST http://localhost:8787/api/counter/visits
curl -X POST http://localhost:8787/api/counter/visits

# KV
curl -X PUT -H 'content-type: application/json' -d '{"text":"hello","n":1}' http://localhost:8787/api/kv/greeting
curl http://localhost:8787/api/kv/greeting

# R2
curl -X PUT -H 'content-type: text/plain' --data-binary 'file body' http://localhost:8787/api/files/notes.txt
curl http://localhost:8787/api/files/notes.txt

# Queue: send a job, then read what the consumer stored about it a second later
curl -X POST http://localhost:8787/api/jobs/report
curl http://localhost:8787/api/jobs/report

# Workflow: start an instance that sleeps for 30 seconds, then read its status by the ID in the answer
curl -X POST -H 'content-type: application/json' -d '{"name":"Ada","seconds":30}' http://localhost:8787/api/greetings
curl http://localhost:8787/api/greetings/<id>

# Cron job: the number of minutes that have begun since workerd started
curl http://localhost:8787/api/counter/heartbeat
```

The second `POST /api/counter/visits` answers `{"name":"visits","count":2}`.

The job answers `{"id":"report","done":true,"attempts":1,…}` once the queue has delivered it. A job sent with `?retryAfter=2` fails its first delivery, and the queue delivers it again two seconds later, so its answer has `"attempts":2`.

The Workflow instance answers `"status":"waiting"` while it sleeps, and `"status":"complete"` with its greeting afterwards.

### 4. Stop

Press Ctrl-C in the terminal that runs workerd. Ctrl-C stops workerd at once. To let it finish open requests first, send it `SIGTERM` instead (`kill -TERM <pid>`); it then exits with code 0.

### 5. Rebuild and start again

```sh
vp build
vp run start
```

The data is still there:

```sh
curl -X POST http://localhost:8787/api/counter/visits
curl http://localhost:8787/api/kv/greeting
curl http://localhost:8787/api/files/notes.txt
```

The counter answers `{"name":"visits","count":3}`, and the KV entry and the R2 object have the values stored before. A Workflow instance that slept when workerd stopped goes on: `GET /api/greetings/<id>` still answers for it.

workerd keeps the data of the Durable Object, KV, R2, the queue and the Workflow in `.void/workerd/.wrangler/`. A build replaces `wrangler.json`, `worker/` and `assets/` and leaves that directory alone. Delete `.void/workerd/.wrangler/` to start again with no data.

To run an app like this one on a server, see [Run in a Container](../../docs/integrations/workerd.md#run-in-a-container).

## Development

`vp dev` runs the app on the local Cloudflare runtime that Void starts, with hot module replacement and data of its own in `.void/`. If the app uses a feature that a build for this target refuses (see [Unsupported features](#unsupported-features)), `vp dev` still starts, and prints a warning that names the feature.

`vp preview` serves the last build with workerd, as `vp run start` does, on the port that Vite prints (4173 unless you pass `--port`). It uses the same data in `.void/workerd/.wrangler/`:

```sh
vp build
vp preview
```

```sh
# In another terminal: the counter goes on from the value that `vp run start` left
curl -X POST http://localhost:4173/api/counter/visits
```

Stopping the preview stops workerd.

Some code behaves differently in `vp dev` than on workerd, such as a `fetch()` to `localhost`. The cron job is one case: workerd runs it every minute, in `vp preview` too, and `vp dev` only when you call the trigger that it prints at startup. See [Differences from `vite dev`](../../docs/integrations/workerd.md#differences-from-vite-dev).

## Environment variables

This app has no `env.ts`. An app that declares server values there gets them from the environment of workerd, where the variable of `API_TOKEN` is `WORKERD_SECRET_API_TOKEN`:

```sh
WORKERD_SECRET_API_TOKEN=... vp run start
```

`vp dev` and `vp preview` read `API_TOKEN` itself from `.env` and the shell. See [workerd](../../docs/integrations/workerd.md#environment-variables).

## Supported features

| Feature               | In this app                                                  |
| --------------------- | ------------------------------------------------------------ |
| API routes            | `routes/api/health.ts`, `routes/api/echo/[name].ts`          |
| Server-rendered pages | `pages/index.tsx`                                            |
| Static assets         | `public/`, and the client files of the build                 |
| Durable Objects       | `durable-objects/counter.ts`, `routes/api/counter/[name].ts` |
| KV                    | `routes/api/kv/`                                             |
| R2                    | `routes/api/files/`                                          |
| Queues                | `queues/jobs.ts`, `routes/api/jobs/[id].ts`                  |
| Workflows             | `workflows/greet.ts`, `routes/api/greetings/`                |
| Cron jobs             | `crons/heartbeat.ts`                                         |

## Unsupported features

A build of an app that uses one of these fails with a message that names the feature:

- A database: `void/db`, a `db/` directory, or a PostgreSQL or MySQL database
- Void-managed auth (`void/auth`)
- Email (`void/email`, `email/`)
- Workers AI, image generation with Browser Run, and Sandboxes
- Framework apps and `output: "static"`

Other features, such as WebSocket routes, `void/live` and revalidation, have not been tried on workerd.

`void deploy` does not deploy an app with this target: you run the build yourself.

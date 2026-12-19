---
description: 'Inspect deployments, logs, and platform health, and preview changes before applying them.'
outline: deep
---

# Platform Operations {#operator-deployments}

Use your administrator session for these commands. See [Platform Management](./platform.md#operator-commands) for platform selection, previews, and confirmation.

Find a deployment, inspect its manifest, or request cancellation:

```sh
void platform deployment list [--project <id-or-slug>] [--status <status>] [--search <text>] [--page <n>] [--limit <n>]
void platform deployment show <id>
void platform deployment cancel <id>
void platform deployment migrate-assets <id> [--cursor <cursor>] [--plan|--yes]
```

Cancellation applies while a deployment is pending, uploading, migrating, or prerendering, and can be requested again while it is canceling. A deployment that has begun switching traffic, is compensating for a failure, or has finished cannot be canceled through this command.

`migrate-assets` copies a deployment's legacy assets to scoped R2 storage without changing application traffic. Use `--plan` to preview and `--cursor` to resume from a successful batch. Original assets remain in place.

Read its runtime logs with:

```sh
void platform deployment logs <id> [--since <time>] [--cursor <cursor>] [--limit <n>] [--follow]
```

The default is the last hour, oldest first, with up to 100 records. `--since` accepts a duration such as `10m`, `2h`, or `1d`, an ISO date, or epoch milliseconds. Set `--limit` from 1 to 500 and pass the response's `nextCursor` as `--cursor` to read another page. Without `--json`, log and exception messages keep their colors, tabs and line breaks; other terminal escape sequences are removed, as in `void logs`.

`--follow` reads the remaining pages and checks for new logs every two seconds until you press Ctrl+C. It checks a five-minute overlap for delayed records and suppresses replayed rows. Records that arrive later may need a subsequent historical query. Following stops with an error if a window exceeds 10,000 records; use a narrower historical query in that case.

## Builds {#operator-builds}

Inspect a build or read its output:

```sh
void platform build show <id>
void platform build logs <id> [--since <sequence>] [--limit <n>] [--follow]
```

Build logs start at sequence `0` and return up to 500 lines. Use the returned `lastSeq` as `--since` to continue; `--limit` accepts 1 to 500. Container log retrieval requires managed builds to be enabled. GitHub Actions builds return an external log URL. Without `--json`, log lines keep their colors; other terminal escape sequences are removed, as in `void build logs`.

Following waits for the final logs after the build becomes terminal. If completion cannot be confirmed within two minutes, the command exits with an error.

## System {#operator-system}

Inspect activity, check service health, or review administrative changes:

```sh
void platform system overview
void platform system health
void platform system cli-versions
void platform system asset-migrations [--page <n>] [--limit <n>]
void platform system events [--page <n>] [--limit <n>]
void platform system backfill-queue-tokens [--cursor <opaque-cursor>]
void platform system sandbox-drain [--cursor <opaque-cursor>]
void platform system materialize-durable-snapshots [--cursor <opaque-cursor>]
void platform system rotate-proxy-tokens [--project <id> | --all]
```

`overview` shows platform totals and recent activity. `health` checks the configured services and database, and exits with a nonzero status if a check fails. `cli-versions` reports the CLI versions used by deployments.

`asset-migrations` inventories stored deployment assets and reports `needsMigration` and `invalid` counts. Use the response's pagination fields to read all entries.

`events` shows the administrator, target, and outcome of changes. A pending event means the outcome has not been recorded. Previews and session login/logout do not create these events. `backfill-queue-tokens` repairs queue entries an older platform wrote: it adds missing authentication tokens and sets each queue's plan CPU and subrequest limits where they are missing or out of date. `--plan` lists the entries that would get new limits in `limitUpdates`. Run it once after [upgrading](/guide/platform/installation/maintenance#upgrade-the-platform) from a release that did not apply limits to queues. Each run examines up to 200 queue entries; when the result is not `complete`, pass its `nextCursor` as `--cursor` to continue.

`sandbox-drain` removes legacy tenant-owned Sandbox resources. Use `--plan` to preview and `--yes` to apply, then pass `nextCursor` as `--cursor` to continue. Application traffic stays paused during cleanup.

`materialize-durable-snapshots` copies the code saved for each custom Durable Object release back to the layout that platform releases before the shared Worker module store read. Run it before rolling the platform back to such a release, or rollbacks and cutovers onto Durable Object releases saved since the upgrade fail. Use `--plan` to preview and `--yes` to apply, then pass `nextCursor` as `--cursor` until `complete` is true. Each run copies for up to about four minutes. A release it does not finish, or that R2 failed to read or write, continues on the next run. A release is reported and skipped when its saved code is missing or does not match its recorded digest, or when its copy location already holds other bytes, since running again with `--cursor` cannot fix it. Run it again without `--cursor` to retry every reported release from the start.

Use `rotate-proxy-tokens` to replace a project’s platform credentials without redeploying its code. It updates the live Worker and retained rollback Workers whose author can still deploy. Other retained Workers keep the old credentials.

1. Select `--project <id>` or `--all` and preview with `--plan`.
2. Apply with `--yes`. The platform starts a batch and finishes outstanding work in the background. Each project usually takes about six minutes, longer during an active deploy. Its live Worker gets a new version and WebSockets reconnect once.
3. Check progress with `--plan` alone until there are no pending or failed rotations. Applying again while one is in progress schedules another rotation. The previous credentials stop working when rotation finishes.

Use the [platform lifecycle commands](./platform-installation.md#lifecycle-commands) to maintain your installation's Workers.

## People Analytics {#operator-people}

Erase one person's [People analytics](../../guide/analytics.md#people) rows by their Cloudflare Access user ID:

```sh
void platform people erase <access-user-id> [--project <id>]
```

Preview with `--plan` to count the rows, then apply with `--yes`. Without `--project`, it erases in every project that ever had People on. The result gives `projects`, the number of projects that held rows, and `rows`. The ID is sent in the request body, and the event log names only the project or `all`. An ID must be 1 to 320 printable characters without spaces. If the platform cannot read its People key from KV, the command fails without changes; try again. See [Erase one person's People data](../../guide/platform/administration/projects.md#erase-people-data) for where to find the ID.

## Hosted Workers {#operator-workers}

The following commands manage the Workers of the hosted Void Cloud platform.
They are unavailable on a self-hosted installation; use the
[lifecycle commands](./platform-installation.md#lifecycle-commands) there instead.

```sh
void platform worker list [--environment <production|staging>]
void platform worker show <worker-name> [--environment <production|staging>]
void platform worker rollback <worker-name> <version-id> [--environment <production|staging>]
void platform worker rollback-all [--environment <production|staging>]
void platform worker events [batch-id] [--environment <production|staging>]
```

Use a name from `worker list`, such as `api` or `proxy`. `show` lists its
versions and current deployment. Preview either rollback with `--plan`, then
apply it interactively or with `--yes` in a script. `events` lists worker
operation events or inspects one batch by ID.

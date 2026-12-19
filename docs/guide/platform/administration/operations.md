---
description: 'Preview platform changes, follow logs, and check health from an administrator session.'
outline: deep
---

# Operations

## Previewing Changes

Commands that change the platform show the affected objects before asking for confirmation. To inspect a change without applying it, add `--plan`:

```sh
void platform user suspend <user-id> --reason "Investigating unexpected traffic" --plan
```

The preview shows which account will be suspended and the effect on its projects. Run the command again without `--plan` to confirm interactively, or use `--yes` when the change is ready to apply:

```sh
void platform user suspend <user-id> --reason "Investigating unexpected traffic" --yes
```

Scripts must use `--yes` to apply these changes. The `void platform auth` session commands run directly and do not use `--plan` or `--yes`; changes under `void platform config auth` do use previews and confirmation. After a change, `void platform system events` shows the administrator, affected objects, and recorded outcome.

Changes can take longer when an account owns many resources. Requests that change the platform allow five minutes by default; use `--timeout` to set a different limit in seconds:

```sh
void platform user delete <user-id> --timeout 600 --plan
```

If a request times out or loses its connection, some work may already have finished. Check the affected objects and `system events` before retrying. Void reports partial results when it can and does not automatically repeat the change.

## Following Logs

To investigate a deployment, find its ID and follow its runtime logs:

```sh
void platform deployment list --project <project-id>
void platform deployment logs <deployment-id> --since 10m --follow
```

Runtime logs include application messages, exceptions, and HTTP status codes. Without `--follow`, the command reads a page of historical logs. Use `--since` to choose a duration, an ISO date, or a timestamp in milliseconds.

Logs can become available after a request finishes. Following checks a five-minute overlap to pick up delayed records without printing them again. Records delayed longer than that may need a later historical query.

A deployment that fails with "The deployment ran out of time…" or "reached its time limit…" kept the live deployment serving. Each deployment has 10 minutes for its Worker upload and the steps before it. If the app has custom Durable Object classes, they then move to the new release, up to four at a time, by a deadline 3.5 minutes later. Each group of moves keeps half of the time it has left to undo itself if the deploy fails, so up to four classes fit even when the Worker upload uses all 10 minutes. The message names the step that ran out of time. Deploy again. If it fails at the same step again, the app's Worker bundle is too large to upload in time: reduce the number of server modules, such as language grammars or icon sets that each become their own chunk.

Build logs use the build's ID:

```sh
void platform build logs <build-id> --follow
```

Following waits for the final logs before stopping, including diagnostics written after the build's status changes. For a GitHub Actions build, the command gives you the URL of its logs.

## Checking the Platform

### Health checks

Use the overview to see recent activity, or run a health check to test the platform's services and database:

```sh
void platform system overview
void platform system health
```

Health checks use the services configured for the selected platform. An unhealthy result exits with a nonzero status, so the same command can be used in a script.

The dashboard’s **System Status** page refreshes health checks every 30 seconds and shows errors beside the affected service.

### Insights

The platform builds each project's [analytics reports](/guide/analytics#reports) on a schedule. A scheduler reads the raw request data from Cloudflare Analytics Engine and stores rollups in the platform database, so reading a report or the project list makes no Cloudflare call.

| Data                                      | Self-hosted default | Kept    |
| ----------------------------------------- | ------------------- | ------- |
| Request totals, errors and response times | every 15 min        | 91 days |
| Top pages, sources, audience and bots     | every hour          | 91 days |

The scheduler has its own Cloudflare read allowance of 150 reads per 5 minutes. It never takes reads from the 300 that live views such as `void project analytics --path` and `void project requests` share. Custom report previews may use at most 100 of those 300. When Cloudflare rate-limits the account, the platform is busy, or Analytics Engine keeps failing, the scheduler slows down and reports show `stale` with the time of their last update. A missed span shows up as a gap right away. The scheduler fills it in later when it is less than 24 hours old; older missing spans stay gaps. After a production deploy, the scheduler refreshes that project's failing and slow paths every 15 minutes for 2 hours. It refreshes only as many projects at once as **Deploy boost calls per 5 min** can serve, 15 at the default of 10; a deploy past that gets no extra refresh, and the platform logs it.

[People analytics](/guide/analytics#people), for projects that turn it on, comes from the usage queue instead and makes no Cloudflare read. The scheduler rebuilds its counts from the platform database every hour, also while Insights is paused, and its lists once a day after 01:00 UTC. The hourly maintenance deletes each person's day rows after 120 days, their first and last day 13 months after their last visit, and erase times after 15 days, and clears the rows of projects that turned People off. To erase one person, see [Erase one person's People data](./projects.md#erase-people-data).

The admin dashboard's **Insights** page shows the scheduler: its last run, how far the data lags, the next runs, shards, the slow-down step, gaps and the backlog. Its capacity meter compares the reads of the last 5 minutes with the scheduled allowance and marks the planned peak. Below it you can change the allowance, how often each part runs, the deploy refresh, auto-approval of custom reports, and pause Insights. The next run uses the new settings. If the scheduler does not answer the save, the page says so: the settings are saved, but the scheduler keeps the old ones until its hourly check, up to 60 minutes. Save again to retry. A project's admin page shows when its data was last updated and how many rollup rows it stores.

In the user dashboard, the project list's request counts and sparklines come from the same rollups and can be 5 to 15 minutes old. The first upgrade to a runtime with Insights pauses traffic briefly; see [platform maintenance](/guide/platform/installation/maintenance#resume-repair-recover-and-upgrade).

#### Custom reports

Project members can save their own SQL reports and have the scheduler run them. [Custom reports](/guide/analytics#custom-reports) Each report runs as one Analytics Engine read. Custom reports only get the reads that Insights, the deploy refresh and 10 spare reads leave in each 5-minute window: at most 60 by default, which is 30 per scheduler run, and 10,000 a day. A report is approved only when its runs fit the runs already planned at the same times, so approved reports run on time; Insights is never slowed down for them.

When a member submits a report, the scheduler first estimates how much data it reads. On Void Cloud a report starts at once when it fits the platform's share and any limits you set for the owner's plan. On a self-hosted platform it waits for your approval under **Insights**, **Custom reports** in the admin dashboard, unless you turn on auto-approval on the **Insights** page. The queue shows each report's SQL, what the platform compiled from it, the estimate and the owner's usage. Approving binds to the version you reviewed: if the owner edits the report meanwhile, the approval is refused and the new version waits in the queue. When you approve, you set how often it runs, its window and its row cap. A rejection sends your note to the owner.

You can pause any report from the queue page or the project's admin page. An owner can't resume a report an administrator paused. Reports whose own query fails 5 runs in a row pause themselves: Analytics Engine refuses the SQL, the result is too large, or the query runs out of time (Analytics Engine's own limit, or no answer within 25 seconds). Runs that fail because Analytics Engine is down or busy are recorded but never pause a report. When an owner's plan no longer covers their reports, the newest ones pause until there is room.

Void sets no per-owner limits on custom reports. To add them, use the **Insights caps** section of the **Plans** page. It sets limits per plan, counted across all of an owner's projects: how many reports may run, how often (`5m` to `1d`), runs per day, and previews and submits per hour. Leave a number empty or enter 0 for no limit. The section shows each plan's current limits. The platform-wide share above applies either way. It is planned first come, first served: when approved reports fill it, new reports wait until there is room, whoever owns them. Runs within the share take turns by owner. Results are kept for 91 days. With [minimal runtime logs](/guide/platform/installation/cli#runtime-logs), results that read paths, referrers or user agents are hidden and their stored rows cleared within an hour.

Use `void platform upgrade`, `repair`, `disable`, and `enable` to maintain your platform. See [platform maintenance](/guide/platform/installation/maintenance#resume-repair-recover-and-upgrade).

During an upgrade or rollback, the admin UI shows progress at `/admin/status`. See [Follow upgrade and rollback progress](/guide/platform/installation/maintenance#follow-upgrade-and-rollback-progress).

For backups and restores, see [Prepare for disaster recovery](/guide/platform/installation/maintenance#prepare-for-disaster-recovery).

## Outbound network policy {#outbound-network-policy}

By default, project code can send `fetch()` requests to any host. If anyone in your company can publish, you can stop projects from reaching internal hostnames or address ranges. Turn on the outbound network policy with a deny list:

```sh
void platform upgrade --outbound-deny intranet.example.com,10.0.0.0/8 --plan
void platform upgrade --outbound-deny intranet.example.com,10.0.0.0/8 --yes
```

The plan shows `Outbound policy: On, denying intranet.example.com, 10.0.0.0/8`. After the upgrade, a project's `fetch('https://wiki.intranet.example.com/')` gets a `403` response, and the request never leaves the platform. Requests to other hosts are sent unchanged.

Each entry is one of:

- a hostname, which also covers its subdomains, such as `intranet.example.com`
- an IP address, such as `192.0.2.10`
- a CIDR range, such as `10.0.0.0/8` or `fd00::/8`

Addresses and ranges match only URLs that name an IP address, such as `http://10.1.2.3/`. A hostname that resolves to a denied address is not refused, so list internal hostnames as well.

The policy always refuses the platform's own API, proxy and dashboard hostnames, including their workers.dev hostnames, even with an empty list. Use `--outbound on` to turn on only that.

`--outbound-deny` replaces the whole list. Other upgrades keep the current setting. To clear your entries, pass an empty list. To turn the policy off, use `--outbound off`:

```sh
void platform upgrade --outbound-deny "" --yes
void platform upgrade --outbound off --yes
```

While the policy is on:

- Each `fetch()` subrequest from a project runs one more Worker request on the platform account, so subrequest-heavy projects cost more.
- Projects cannot open TCP sockets with `connect()`, so database drivers that connect directly fail. [Hyperdrive](https://developers.cloudflare.com/hyperdrive/) bindings keep working.
- Bindings such as KV, R2, D1, Queues and AI are not subrequests, and the policy does not apply to them.
- `fetch()` calls made inside a project's own Durable Object classes are not checked.
- Sandboxes cannot use the internet. See [Sandboxes](#outbound-sandboxes).
- `void platform rollback` refuses a runtime that does not support the policy. Run `void platform upgrade --outbound off` first.

### Sandboxes {#outbound-sandboxes}

The deny list cannot be applied inside a container, so the policy turns off Sandbox internet access instead:

- A Sandbox started with `enableInternet: true` is refused. The app's Sandbox call rejects with `SandboxUnavailableError`: "Sandbox internet access is off on this Void platform. Start the Sandbox without enableInternet."
- Sandboxes in deployments made before the platform enforced this are refused until their project redeploys. Their app sees "Managed Sandbox is unavailable", and `void project status` tells the project owner to redeploy.
- Sandboxes already running when you upgrade to a platform that enforces this stop within about 30 seconds.

The upgrade plan repeats this on every upgrade while the policy is on. Ask project owners with Sandboxes to redeploy after the upgrade. `void platform status --check` does not list the affected projects.

## Using Scripts

Add `--json` to read a command's result from another program:

```sh
void platform user list --page 1 --limit 50 --json
void platform system health --json
```

Results go to standard output. Command errors go to standard error as JSON and exit with a nonzero status. With `--follow`, each log response is a separate JSON line.

Operator tokens expire after one hour. For CI, mint a new operator token at the start of each job from a valid full API login session belonging to an active administrator. Choose the platform explicitly, inject the full session as `VOID_TOKEN` from your secret manager, and capture the exchange output directly into the protected job environment:

```sh
export VOID_API_URL=https://platform.example.com
VOID_OPERATOR_TOKEN="$(
  printf '%s' "$VOID_TOKEN" | void platform auth token --token-stdin
)" || exit 1
export VOID_OPERATOR_TOKEN
unset VOID_TOKEN
void platform system health --json
unset VOID_OPERATOR_TOKEN
```

An administrator's `VOID_TOKEN` in CI is a full administrator credential. Keep it out of deploy pipelines, which should use a [project deploy token](../installation/first-deployment.md) instead.

Disable shell tracing for the exchange and do not write either token to logs or plaintext files. A full API login session expires after the platform's [session length](./access.md#session-length) and can be revoked sooner; renew it through the normal authenticated login flow and update the protected CI secret. A job that runs longer than one hour must repeat the exchange while its full API session is still valid. An expired operator token cannot refresh itself, and Void does not issue permanent service tokens for administrator automation.

`auth login --token-stdin` performs the same elevation and saves the one-hour operator token in the system keychain for interactive use. See [operator authentication](../../../reference/cli/platform.md#operator-authentication) for the full command syntax.

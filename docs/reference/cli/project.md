---
description: 'Link a directory to a hosted project, then inspect deployments, logs, access, and rollbacks.'
outline: deep
---

# Projects {#project-commands}

## `void project status [name]` {#void-project-status-name}

Show deployments for the configured target.

- Void targets show recent hosted deployments; `[name]` looks up a project by slug and otherwise the linked project is used.
- Cloudflare targets list Worker Versions, identify the active version, and show the recorded migration count. A project name is not accepted because the Worker name comes from `cloudflare.name` in `void.config.ts`.
- Owners and admins also see a warning when the platform cannot finish [replacing the project's credentials](../../guide/project-collaboration.md#change-or-remove-access).
- On a platform with [security audits](../../guide/platform/administration/security-audits.md), a `Security` line shows how many urgent findings are open, for example `Security  2 urgent open · 3 leads`. It is left out when scans are off.

## `void project link [name]` {#void-project-link-name}

Link current directory to an existing hosted Void project by slug, or select interactively if omitted. State is stored in `.void/project.json`. Direct Cloudflare apps use `cloudflare.name` in `void.config.ts` and do not need linking.

## `void project list` {#void-project-list}

List all accessible hosted projects (slug, role, type, URL). Shared projects are included and the role column distinguishes them from projects you own. For a saved Cloudflare target, this displays the current Worker's versions instead because there is no Void project registry.

## `void project team` {#void-project-team}

Manage access to a project hosted on a Void platform:

```sh
void project team list [--project <slug>]
void project team invite <email> --role <reader|collaborator|admin> [--project <slug>]
void project team invitations [--project <slug>]
void project team role <user-id> <reader|collaborator|admin> [--project <slug>]
void project team remove <user-id> [--project <slug>]
void project team revoke <invitation-id> [--project <slug>]
void project team leave [--project <slug>]
void project team pending
void project team accept <invitation-id>
void project team decline <invitation-id>
```

Project-scoped commands use `--project`, then `VOID_PROJECT`, then the linked project. Invitations can target only an email address already registered to a user on that platform; they do not create accounts or grant signup access. Only the invited account can accept or decline its invitation. `list` shows the same credential warning as `void project status`.

Readers can view the project but cannot deploy. Collaborators can deploy and manage deploy prerequisites. Project administrators can additionally manage domains, email destinations, GitHub configuration, and the project team. The owner alone can delete the project. See [Project Collaboration](../../guide/project-collaboration.md) for the full role boundaries.

Project-scoped team management commands are not available for projects deployed
directly to Cloudflare. The account-scoped `pending`, `accept`, and `decline`
commands use the active connection selected by `void connect <url>`, regardless
of the current project's link or deploy target. `VOID_API_URL` takes precedence;
an unscoped `VOID_TOKEN` selects Void Cloud. These commands display their
platform, and accepting an invitation leaves directory links intact. To link
the invited application, run `void project link` in an unlinked checkout of
that application.

## `void project zero-trust` {#void-project-zero-trust}

Inspect or override protection for a project on a Void platform:

```sh
void project zero-trust status [--project <slug>]
void project zero-trust protect [--project <slug>]
void project zero-trust public [--project <slug>]
void project zero-trust bypass --reason "<text>" [--yes] [--project <slug>]
void project zero-trust reconcile [--project <slug>]
void project zero-trust enable-oauth [--project <slug>]
void project zero-trust disable-oauth [--project <slug>]
```

`enable-oauth` turns on Cloudflare Access [Managed OAuth](/guide/platform/administration/zero-trust#managed-oauth)
so MCP clients and CLIs can sign users in. Only a protected project can turn it
on, and making the project public turns it off.

Project selection follows `--project`, then `VOID_PROJECT`, then the linked
project.

Readers can inspect the state. The owner or a project administrator can protect
the project, make it public, or repair drift. `public` does not change the
platform default for future projects. Deploys and rollbacks wait until a
protection change is finished; if one is refused, the owner or a project
administrator can run `void project zero-trust reconcile` before you retry.
These commands do not apply to direct Cloudflare deployments.

When the platform requires an installation administrator to approve public
projects, `public` opens a request instead, and the project stays protected until
an administrator approves it. When the platform scans before a project goes public,
`public` does not make the project public at once either. The project stays protected, and the command prints why
and what to do next. It exits successfully, because the request was saved.
`status` shows the open request and the last bypass:

```text
Public request: Waiting for a security scan of dpl_a3f0 before acme-web goes public. It stays protected by Zero Trust until the scan passes.
Last bypass: Nov 17, by a project admin ("Launch today; scanner is down.")
```

A request waits for a scan, is held by urgent findings (resolve them, there is no bypass), has no usable scan result, or needs a new deploy. Running `public` again asks for a new scan. `protect` cancels the request and keeps the project protected. With `--json`, a held request prints the saved state with `"held": true`.

`bypass` skips the scan and makes the project public. The owner or a project administrator can run it (platform administrators use `void platform security bypass`) while the request is waiting, has no result, or needs a deploy. It needs a `--reason` of up to 4,000 characters and asks for confirmation unless you pass `--yes`; `--json` and non-interactive shells require `--yes`. Every bypass is recorded and emailed to the platform administrators. A bypass never skips an open urgent finding: it is refused, and the message lists the findings to resolve first. With `--json`, a refusal prints the platform error code, such as `security_public_request_has_urgent_findings` with the findings under `blockers`, or `public_request_closed` when someone protected the project or the request finished first. See [Scan before a project goes public](../../guide/platform/administration/security-audits.md#scan-before-public).

## `void project security` {#void-project-security}

Review security audit findings for a project on a Void platform that has security audits turned on:

```sh
void project security status
void project security list [--urgent] [--state open|resolved|all] [--severity <level>] [--leads] [--format sarif]
void project security show <F-id>
void project security comment <F-id> "<text>"
void project security resolve <F-id>... --reason fixed|false-positive|accepted-risk --comment "<text>"
void project security reopen <F-id> --comment "<text>"
void project security severity <F-id> <critical|high|medium|low|informational|scan> --comment "<text>"
void project security scans [--limit <n>]
void project security scan [--client-assets] [--yes]
void project security check [<check-id>] [--yes] [--no-wait]
void project security model [<id> | --default] [--accept-provider-notice]
void project security budget [--usd <amount> | --off]
void project security open
```

Every command takes `--project <slug>` (then `VOID_PROJECT`, then the linked project) and `--json`.

Text that starts with `-` needs an `=` after an option, as in `--comment="-1 was wrong"`, or `--` before a positional argument, as in `void project security comment F-12 -- "-1 was wrong"`.

| Command                                                                | Who can run it                                                        |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `status`, `list`, `open`                                               | Any project member. Readers see finding ids, severity and state only. |
| `show`                                                                 | Any project member. Collaborators and up see title, file and details. |
| `comment`                                                              | Collaborators, admins and the owner.                                  |
| `resolve`, `reopen`, `severity`, `scan`, `model` (set), `budget` (set) | Project admins and the owner.                                         |
| `scans`, `check`, `budget` (show)                                      | Collaborators, admins and the owner.                                  |

### Review a finding

List urgent findings, then open one by its ID:

```sh
void project security list --urgent
void project security show F-12
```

Use `--leads` to include unconfirmed leads. To export findings to a code scanning tool, run `void project security list --format sarif > void-security.sarif`. The [SARIF 2.1.0](https://docs.oasis-open.org/sarif/sarif/v2.1.0/sarif-v2.1.0.html) file marks resolved findings as suppressed. CLI notes go to stderr.

If the issue is fixed, use `resolve --reason fixed --comment "<what changed>"`. You can resolve several IDs together. For an open, confirmed finding, use `severity` to adjust the rating. Both commands require a comment of up to 4,000 characters. Reopen a resolved finding before changing its severity.

Your severity override persists across scans. Lowering a high or critical finding to medium or below removes it from the urgent count and from the findings holding a public request. If you then resolve it as false positive or accepted risk, a change to the affected file can reopen it. A higher severity from a later scan alone won’t reopen it. Set the severity to `scan` to use the scanner’s rating again.

### Check local changes or scan a deployment

Run `check` from the app directory to review code before deploying. Run `scan` to review the live deployment. While a large app is still reviewed in parts, `scan` without `--client-assets` reviews its next part, up to 25 files. A static or SPA site has no source code, so both commands refuse it.

```sh
void project security check
void project security scan
```

Both commands show the model and [spend limit per scan](/guide/platform/administration/security-audits#scan-spend-limit) before asking for confirmation. Pass `--yes` with `--json` or in a non-interactive shell. Monthly caps still apply.

- **Local changes.** `check` lists the Git-tracked files it will send, including uncommitted edits. Untracked files, secret-like files such as `.env*`, keys and `.npmrc`, lockfiles, binaries, and media stay local. The limit is 10,000 files and 32 MB per check. For a larger repository, run it in the app’s subdirectory.
- **Live deployment.** Add `--client-assets` to review the original sources of browser bundles. Deploy the source map next to the bundle (for example, `app.js.map`) or reference it with `sourceMappingURL`. Without a map, Void reviews the bundle. Sending the additional code can increase the cost.

By default, `check` waits for a result. Use `--no-wait` to return while the check is queued, then read it with `void project security check <check-id>` for up to 30 days. If the model refuses the check or it finishes without a result, the command fails. A local check does not update the project’s findings, send notification emails, or affect a pending request to go public.

### Project settings and browser access

- Use `model` to choose a provider. For a third-party model, read the notice and rerun the command with `--accept-provider-notice`.
- Use `budget --usd` to set a cap within the platform limit. Use `--off` to clear the project’s own cap.
- Use `open` to get a browser link valid for 15 minutes. In a terminal it also opens the page. The page uses your project role for comments, resolutions, model and budget changes, and [requests to go public](#void-project-zero-trust).

These commands require security audits on a Void platform. If your installation doesn’t support them, ask its administrator to upgrade.

## `void project token <create|list|renew|revoke>` {#void-project-token-create-list-renew-revoke}

Manage revocable tokens for one Void platform project. Use one instead of your
own login in CI. Only the project's owner can manage them. A token's value
starts with `void_p_` so secret scanners can recognize it. See
[Token format](/guide/platform/administration/access#token-format).

```sh
void project token create --name github-actions --expires-in 30
void project token create --name secrets-job --secrets --expires-in 90
void project token list
void project token renew <credential-id> --expires-in 30
void project token revoke <credential-id>
```

A token does one of two things, which `void project token list` shows in the
`can` column:

| Created with | `can`     | What it can do                                                                                                          |
| ------------ | --------- | ----------------------------------------------------------------------------------------------------------------------- |
| No option    | `deploy`  | Call the endpoints used by `void deploy`. It can't set secrets, delete the project, or reach other projects             |
| `--secrets`  | `secrets` | Set this project's secrets with `void secret put` and `void secret sync`. It can't read, list or delete them, or deploy |

Pass `--project <name>` outside a linked project. A token lasts 30 days unless
you pass `--expires-in` with 1 to 90 days. That applies to `renew` too, whatever
the old token's lifetime was. Create and renew display the token once. A renewed
token can do the same as the old one. Replace the stored token immediately after
renewal, because the old one stops working at once. Tokens also stop working
when the project is deleted or gets another owner, and while the owner is
suspended. Turning off a login method doesn't revoke them.

`--secrets` needs a platform that supports it. On an older platform the command
fails without creating a token, and names the command that upgrades it. After a
rollback to such a platform, these tokens stop working, and you can't list,
renew or revoke them until you upgrade again.

An older CLI leaves these tokens out of its list without saying so. If you renew
one with it, the command fails and says to update Void, and the token keeps
working. An older CLI can revoke one by its ID. See
[Set secrets from CI](/guide/platform/installation/first-deployment#set-secrets-from-ci).

Store the printed `VOID_TOKEN` and `VOID_API_URL` in the CI secret manager. The
Access pair passes the perimeter; the project token authorizes only what the
table above lists. When prerendering or remote proxy bindings are
used on an Access-protected platform, store `VOID_ACCESS_CREDENTIALS` as an
origin-keyed JSON secret containing both exact HTTPS origins, even if both use
the same service-token pair:

```json
{
  "https://void-company-api.example.workers.dev": {
    "CF_ACCESS_CLIENT_ID": "<service-token client ID>",
    "CF_ACCESS_CLIENT_SECRET": "<service-token client secret>"
  },
  "https://void-company-proxy.example.workers.dev": {
    "CF_ACCESS_CLIENT_ID": "<service-token client ID>",
    "CF_ACCESS_CLIENT_SECRET": "<service-token client secret>"
  }
}
```

`VOID_ACCESS_ORIGIN` scopes a pair to one origin, so selecting only the API
origin is insufficient for a workflow that calls the proxy. Use distinct pairs
in the two entries when the Access policies require them.

## `void project durable-objects` {#void-project-durable-objects}

See which Durable Object classes a Void platform stores for a project, and permanently delete ones the app no longer uses:

```sh
void project durable-objects list [--project <name>] [--json]
void project durable-objects delete <class> [--yes] [--project <name>] [--json]
```

A project can have 32 classes: one for each WebSocket route, one for `void/live`, and one for each class in `durable-objects/`. A class you remove keeps its data and its place until you delete it. [Walkthrough](../../guide/durable-state.md#delete-a-class-you-no-longer-use)

`list` marks each class `in use` or `unused` by the live deployment. **Last deployed** is when a deployment with the class last went live, or `never` if every deploy with it failed. **Rollback targets** counts the older deployments you give up by deleting it. Any project member can run it.

`delete` permanently deletes a class and all its data. Older deployments that use the class can no longer be rolled back to. It requires the owner or project administrator role, and asks you to type the class name. Scripts and `--json` need `--yes`. Project deploy credentials can't delete classes.

Void deletes only what you confirmed. If a deploy or rollback used the class again while the prompt was open, even one that failed, nothing is deleted and the prompt shows you the new state. With `--yes`, the command stops instead, so run it again.

Void refuses to delete a class while:

- The live deployment uses it. Remove it from the app and deploy first.
- A deploy or rollback is running.
- An unfinished Workflow run is on an older deployment that uses it. A run that just finished can still count for up to two hours.

`list` leaves out a class whose deploy failed before Cloudflare created it. It holds no data and doesn't count toward the 32. Deploying it again creates it, and `delete` with its name removes anything the failed deploy left behind.

If Cloudflare fails to delete the data, the class still stops counting toward the 32, and the platform tries again every hour. With `--json`, `storage` is then `"pending"` instead of `"deleted"`.

If the project doesn't record which deployment is live, both commands stop and name the `void platform project normalize` command for a platform operator to run.

These commands are hosted-only. On your own Cloudflare account, delete a class with a [Durable Object migration](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/).

## `void project logs` {#void-project-logs}

```
void project logs [--level <level>] [--filter <text>] [--range <duration>] [--deployment <id>]
```

Show runtime logs from the deployed target. Hosted Void targets query retained log history. Cloudflare targets open a live tail for the Worker named in `void.config.ts`; they do not provide historical log storage.

| Flag                 | Purpose                                                                                                                                                                                                                                          | Default |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------- |
| `--range <duration>` | How far back to look. Format: `<number><unit>` (m/h/d). Max 7d.                                                                                                                                                                                  | `1h`    |
| `--level <level>`    | Filter by log level. One of `error`, `warn`, `info`, `log`, `debug`, `all`. `error` also includes uncaught exceptions, requests Cloudflare stopped (such as `exceededCpu`), and any 5xx response, even when the Worker neither threw nor logged. | `all`   |
| `--filter <text>`    | Case-insensitive **substring** match against log message text and exception name/message — not a level filter. Shows the full request entry on any hit.                                                                                          | none    |
| `--deployment <id>`  | Filter logs to a specific deployment ID.                                                                                                                                                                                                         | none    |

Output shows one line per request (`HH:MM:SS METHOD URL STATUS`) with indented console log and exception lines beneath. Errors and exceptions are colored red, warnings yellow.

A request that ended without a status shows how it ended instead. `canceled` and `responseStreamDisconnected` mean the connection closed early, usually because the visitor left the page or closed a WebSocket. `--level error` lists those requests only if they also logged an error, threw, or answered 5xx.

Examples:

```
void project logs --level error --range 12h
void project logs --level error --filter websocket
```

Logs include top-level `console.*` calls and uncaught errors captured by Cloudflare Tail. If you catch an error and save it only to your database, it won't appear here. Also log it with `console.error()` or `logger.error()` from `void/log`. On hosted Void targets, pass the `Error` object itself to `console.error()`, as in `console.error('Save failed:', error)`, to see its stack trace under the log line. Logging only `error.message` shows no stack.

Entries that start with `[void/sandbox]` come from your app's [Sandboxes](../../guide/sandboxes.md#logs). On hosted Void targets they have no deployment, so `--deployment` leaves them out.

For errors that never reach your Worker, such as edge routing errors or static site requests, use `void project requests --status 5xx`.

On a direct Cloudflare target, `--filter` becomes Cloudflare's live search, `--deployment` selects a Worker Version, and `--level error` selects error invocations. Other individual console levels cannot be filtered, and `--range` does not select history. `void project requests` is hosted-only.

## `void project requests` {#void-project-requests}

```
void project requests [--status <filter>] [--range <duration>] [--limit <n>] [--json]
```

Show recent requests for the linked project, including static assets and edge errors that do not appear in Worker logs.

| Flag                 | Purpose                                                                                       | Default |
| -------------------- | --------------------------------------------------------------------------------------------- | ------- |
| `--status <filter>`  | Filter by status: a class (`2xx`, `3xx`, `4xx`, `5xx`) or an exact 3-digit code (e.g. `500`). | none    |
| `--range <duration>` | How far back to look. Format: `<number><unit>` (m/h/d). Max 7d.                               | `1h`    |
| `--limit <n>`        | Show up to this many of the newest requests in the range, from 1 to 500.                      | `200`   |
| `--json`             | Print the request rows as JSON, for scripts.                                                  | off     |

Each line shows the time, method, status, type, duration, host and path, and user agent. The path has no query string, and a long user agent is cut to fit the terminal. `--json` prints each row in full, with `host`, `path` and `userAgent` fields. An empty string means the value was not recorded.

```text
17:01:14 GET  200 static   11ms  oxc.rs/docs/guide  Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) …
```

On a platform with [minimal runtime logs](/guide/platform/installation/cli#runtime-logs), lines show the host but no path or user agent.

Examples:

```
void project requests --status 5xx
void project requests --range 24h --limit 500
void project requests --range 1d --json
```

To count views per page or user agent over days instead of listing single requests, use [`void project analytics --by`](#void-project-analytics).

## `void project analytics` {#void-project-analytics}

```
void project analytics [--range <range>] [--host <host>] [--path <path>] [--traffic <kind>] [--project <name>] [--json]
void project analytics --by <path|ua|path,ua> [--limit <n>] [--range <range>] [--host <host>] [--path <path>] [--traffic <kind>] [--project <name>] [--json]
void project analytics <on|off> [--project <name>] [--json]
```

To see where visitors to your pricing page came from this month, run the command from your linked project.

```sh
void project analytics --path /pricing --range 30d
```

On a Void platform, the report shows views over time, referrers, countries, devices, browsers, and bot traffic. A direct Cloudflare project reads page loads from its zone. [What counts as a page view](/guide/analytics#what-counts-as-a-page-view)

| Flag               | Purpose                                                                                                     | Default        |
| ------------------ | ----------------------------------------------------------------------------------------------------------- | -------------- |
| `--range <range>`  | Time range: `24h`, `7d`, `30d`, or `90d`.                                                                   | `7d`           |
| `--host <host>`    | Count only views of one of the project's hosts, such as its custom domain.                                  | all hosts      |
| `--path <path>`    | Count only views of one page, such as `/pricing`.                                                           | all pages      |
| `--traffic <kind>` | What the top lists count: `human`, `bots`, or `all`. The totals and trend line always show humans and bots. | `human`        |
| `--by <columns>`   | List views per `path`, per user agent (`ua`), or per pair (`path,ua`) instead of the report.                | report         |
| `--limit <n>`      | Rows of the `--by` list, from 1 to 1000.                                                                    | `100`          |
| `--project <name>` | Read a project other than the linked one.                                                                   | linked project |
| `--json`           | Print the data as JSON, for scripts.                                                                        | off            |

Counts are estimates and are marked with `≈`. The numbers refresh at most once a minute.

`--by` lists the most viewed paths, user agents, or pairs, with the same filters as the report. To see which clients read your guide this week, including bots:

```sh
void project analytics --by path,ua --path /docs/guide --traffic all
```

`--by ua` uses up to 512 bytes of the `User-Agent` header. A missing value appears as `(not recorded)`. Platforms with minimal runtime logs return no rows for `--by`.

If the CLI reports a truncated list, narrow it with `--path` or `--host`. Results are limited to about 96 KB and can stop before `--limit`. In JSON output, check `truncated`.

On a busy platform the report includes the age of the cached data. In a script, read `stale.cachedAt` for the timestamp and wait `stale.retryAfterSeconds` before requesting fresh data. If there is no cached report, the CLI tells you when to retry.

`void project analytics off` stops collecting page views for the project, and `on` starts again. Page views already collected stay until they age out after about 90 days. Any project member can read analytics; the owner and project administrators can turn it on or off.

When the project's saved deploy target is Cloudflare, the command reads your Cloudflare zone analytics for the app's custom domains and zone routes:

| What         | Void platform                    | Direct Cloudflare deploy                                                |
| ------------ | -------------------------------- | ----------------------------------------------------------------------- |
| Views        | Page loads and client-side moves | Page loads only                                                         |
| Referrers    | Shown                            | Not shown                                                               |
| `--range`    | `24h`, `7d`, `30d`, `90d`        | `24h`, `7d`, `30d`                                                      |
| `--traffic`  | Filters the top lists            | `human` drops only bots Cloudflare verifies; `bots` shows only those    |
| `--by`       | Views per path and user agent    | Page loads per path and user agent                                      |
| `on` / `off` | Start or stop collecting         | Not available: zone analytics are always on                             |
| `--project`  | Read another project             | Not available                                                           |
| Needs        | A hosted project                 | A custom domain or zone route; a login or token that can read analytics |

Zone counts cover the whole host, including paths served by other Workers. For an app served only on `workers.dev`, add a custom domain to use zone analytics. The token needs **Zone → Analytics → Read** and **Zone → Zone → Read**. [Direct Cloudflare deploys](/guide/analytics#direct-cloudflare-deploys)

When an app spans several zones, `--by` combines the top 1,000 rows from each. Rows outside a zone’s top 1,000 can be missing or undercounted. The CLI flags a partial report. In JSON output, check `partial`.

## `void project rollback [deployId]` {#void-project-rollback-deployid}

```
void project rollback [deployId] [--platform cloudflare]
```

Roll back to a previous deployment or Worker Version.

- If `[deployId]` is omitted, shows an interactive select menu of retained deployments
- If the target deployment has fewer applied migrations than the current one, a warning is shown listing the migration diff before confirmation

On a Void platform, you can select a retained deployment. On Cloudflare, use a complete Worker Version ID or an unambiguous prefix. Void activates that version at 100%. When both versions have complete trigger snapshots, it also restores the selected version's schedules, queues, workflows, routes, and custom domains. Otherwise, rollback keeps the current triggers and restores the code, including versions originally deployed outside Void.

Pass `--platform cloudflare` to roll back a one-off Cloudflare deployment.

Rolling back a Worker leaves the database at its current schema. Void asks you to confirm if the earlier code may expect a different schema. If you also need to restore D1, use the restore point printed during deployment. See [`void db restore`](./database.md#void-db-restore).

## `void project preview delete <name>` {#void-project-preview-delete-name}

```
void project preview delete <name> [--platform cloudflare]
```

Delete a [Cloudflare Preview](./deploy.md#void-deploy-preview) and all its deployments. Use the same Worker name and account you deployed it to. Production stays live.

- Exit code 0: the preview was deleted, or it did not exist. A cleanup job can run more than once.
- Exit code 1: the Worker was not found in the account, or Cloudflare returned another error.

Pass `--platform cloudflare` unless the project's saved platform is Cloudflare.

## `void project cancel [deployId]` {#void-project-cancel-deployid}

```
void project cancel [deployId]
```

Cancel an active deployment.

- If `[deployId]` is omitted, targets the linked project's active deployment
- If `[deployId]` is provided, targets that deployment; it must still be active

Void asks for confirmation before it requests cancellation.

This command is hosted-only. Direct Cloudflare deploys are local operations and do not expose a remote build to cancel.

## `void project delete [name]` {#void-project-delete-name}

Permanently delete a hosted Void project and all its resources (databases, KV namespaces, R2 buckets and [the files in them](../../guide/storage.md#deleting-a-project), deployments). Requires typing the project slug to confirm; `--force` (`-f`) skips the prompt.

After deletion, the slug and any email alias are [held for 30 days](../../guide/platform/administration/projects.md#deleted-project-names): only you or a platform administrator can reuse them.

Omit the name to delete the linked project. In scripts, quote the name as in `void project delete "$NAME"` so Void stops if the variable is empty.

For direct Cloudflare targets this command refuses to run. Inferred resources can be shared, so Void never performs automatic teardown; verify ownership and remove resources explicitly with Cloudflare tooling.

## `void project purge-cache` {#void-project-purge-cache}

```
void project purge-cache [--project <name>]
```

Purge all cached pages for the linked project. The edge cache will clear within seconds.

If `--project` is provided, purges that project's cache instead of the linked project.

This command is hosted-only. For direct Cloudflare targets, redeploy or purge the configured ISR KV namespace yourself.

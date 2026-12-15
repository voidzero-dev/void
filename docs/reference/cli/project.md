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
```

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

Manage revocable deploy credentials for one Void platform project. Use one
instead of your own login in CI. The credential can only call the endpoints
used by `void deploy`; it cannot access operator, account, secret-writing,
project-deletion, or other projects' routes. Its value starts with `void_p_`
so secret scanners can recognize it. See [Token format](/guide/platform/administration/access#token-format).

```sh
void project token create --name github-actions --expires-in 30
void project token list
void project token renew <credential-id> --expires-in 30
void project token revoke <credential-id>
```

Pass `--project <name>` outside a linked project. Expiry is bounded to 1–90
days. Create and renew display the bearer value once; replace the stored secret
immediately after renewal because the previous credential is revoked in the
same operation. Project deletion and owner suspension also stop its use. Login
method disablement does not revoke these independent deploy credentials.

Store the printed `VOID_TOKEN` and `VOID_API_URL` in the CI secret manager. The
Access pair passes the perimeter; the scoped Void credential authorizes only
this project's deploy workflow. When prerendering or remote proxy bindings are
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

## `void project logs` {#void-project-logs}

```
void project logs [--level <level>] [--filter <text>] [--range <duration>] [--deployment <id>]
```

Show runtime logs from the deployed target. Hosted Void targets query retained log history. Cloudflare targets open a live tail for the Worker named in `void.config.ts`; they do not provide historical log storage.

| Flag                 | Purpose                                                                                                                                                                                                         | Default |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `--range <duration>` | How far back to look. Format: `<number><unit>` (m/h/d). Max 7d.                                                                                                                                                 | `1h`    |
| `--level <level>`    | Filter by log level. One of `error`, `warn`, `info`, `log`, `debug`, `all`. `error` also includes uncaught exceptions, non-`ok` outcomes, and any 5xx response — even when the worker neither threw nor logged. | `all`   |
| `--filter <text>`    | Case-insensitive **substring** match against log message text and exception name/message — not a level filter. Shows the full request entry on any hit.                                                         | none    |
| `--deployment <id>`  | Filter logs to a specific deployment ID.                                                                                                                                                                        | none    |

Output shows one line per request (`HH:MM:SS METHOD URL STATUS`) with indented console log and exception lines beneath. Errors and exceptions are colored red, warnings yellow.

Examples:

```
void project logs --level error --range 12h
void project logs --level error --filter websocket
```

Logs include top-level `console.*` calls and uncaught errors captured by Cloudflare Tail. If you catch an error and save it only to your database, it won't appear here. Also log it with `console.error()` or `logger.error()` from `void/log`. On hosted Void targets, pass the `Error` object itself to `console.error()`, as in `console.error('Save failed:', error)`, to see its stack trace under the log line. Logging only `error.message` shows no stack.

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
void project analytics --report <name> [--range <range>] [--host <host>] [--traffic <kind>] [--project <name>] [--json]
void project analytics <on|off> [--project <name>] [--json]
void project analytics people <on|off> [--project <name>] [--json]
```

To see where visitors to your pricing page came from this month, run the command from your linked project.

```sh
void project analytics --path /pricing --range 30d
```

On a Void platform, the overview shows views over time, referrers, countries, devices, browsers, and bot traffic. `--report` prints one of nine reports: `traffic`, `pages`, `sources`, `audience`, `bots`, `errors`, `performance`, `deploys` or `people`. [Reports](/guide/analytics#reports) A direct Cloudflare project reads page loads from its zone. [What counts as a page view](/guide/analytics#what-counts-as-a-page-view)

| Flag               | Purpose                                                                                                     | Default                                    |
| ------------------ | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `--range <range>`  | Time range: `24h`, `7d`, `30d`, or `90d`. `--report people` takes `7d`, `30d` or `90d`.                     | `7d`                                       |
| `--host <host>`    | Count only views of one host. Not used with `--report errors`, `performance`, `deploys` or `people`.        | all hosts                                  |
| `--path <path>`    | Count only views of one page, such as `/pricing`. Not used with `--report`.                                 | all pages                                  |
| `--traffic <kind>` | What the top lists count: `human`, `bots`, or `all`. The totals and trend line always show humans and bots. | `human`; with `--report`, the report's own |
| `--by <columns>`   | List views per `path`, per user agent (`ua`), or per pair (`path,ua`) instead of the report.                | report                                     |
| `--limit <n>`      | Rows of the `--by` list, from 1 to 1000.                                                                    | `100`                                      |
| `--report <name>`  | Print one report instead of the overview. Not used with `--by`.                                             | overview                                   |
| `--project <name>` | Read a project other than the linked one.                                                                   | linked project                             |
| `--json`           | Print the data as JSON, for scripts.                                                                        | off                                        |

A report takes `--host` and `--traffic` only where it has the data to split them, and refuses them otherwise. [Report filters](/guide/analytics#reports)

Counts are estimates and are marked with `≈`, except in `people`, whose counts are exact. The overview and the reports come from stored rollups; the first line says when they were updated. Request totals, `traffic`, `errors`, `performance` and `deploys` refresh every 5 minutes. Top lists, `pages`, `sources`, `audience` and `bots` refresh every hour. A self-hosted platform refreshes every 15 minutes by default. `people` refreshes every hour and its lists every day after 01:00 UTC. In JSON output, read `generatedAt`, `dataThrough`, `nextUpdateAt` and `gaps`.

`--path` and `--by` stay live: they read the raw requests each time and refresh at most once a minute.

`--by` lists the most viewed paths, user agents, or pairs, with the same filters as the report. To see which clients read your guide this week, including bots:

```sh
void project analytics --by path,ua --path /docs/guide --traffic all
```

`--by ua` uses up to 512 bytes of the `User-Agent` header. A missing value appears as `(not recorded)`. Platforms with minimal runtime logs return no rows for `--by`.

If the CLI reports a truncated list, narrow it with `--path` or `--host`. Results are limited to about 96 KB and can stop before `--limit`. In JSON output, check `truncated`.

On a busy platform a live read (`--path` or `--by`) includes the age of the cached data. When the platform holds back the Insights schedule, the overview and reports also carry `stale`. In a script, read `stale.cachedAt` for the timestamp and wait `stale.retryAfterSeconds` before requesting fresh data. If there is no cached report, the CLI tells you when to retry.

`void project analytics off` stops collecting page views for the project, and `on` starts again. Page views already collected stay until they age out after about 90 days. Any project member can read analytics; the owner and project administrators can turn it on or off.

`void project analytics people on` starts counting the people who sign in to the project through Cloudflare Access, and `people off` stops it. It is off by default, and `on` and `off` do not change it. Off deletes the stored people rows in the background, and turning it on again starts new codes. Only the owner and project administrators can switch it. Platforms with minimal runtime logs do not offer it. [People](/guide/analytics#people)

When the project's saved deploy target is Cloudflare, the command reads your Cloudflare zone analytics for the app's custom domains and zone routes:

| What         | Void platform                    | Direct Cloudflare deploy                                                |
| ------------ | -------------------------------- | ----------------------------------------------------------------------- |
| Views        | Page loads and client-side moves | Page loads only                                                         |
| Referrers    | Shown                            | Not shown                                                               |
| `--range`    | `24h`, `7d`, `30d`, `90d`        | `24h`, `7d`, `30d`                                                      |
| `--traffic`  | Filters the top lists            | `human` drops only bots Cloudflare verifies; `bots` shows only those    |
| `--by`       | Views per path and user agent    | Page loads per path and user agent                                      |
| `--report`   | Nine reports                     | Not available: use the Cloudflare dashboard                             |
| `on` / `off` | Start or stop collecting         | Not available: zone analytics are always on                             |
| `people`     | Count signed-in people           | Not available: needs a Void platform                                    |
| `--project`  | Read another project             | Not available                                                           |
| Needs        | A hosted project                 | A custom domain or zone route; a login or token that can read analytics |

Zone counts cover the whole host, including paths served by other Workers. For an app served only on `workers.dev`, add a custom domain to use zone analytics. The token needs **Zone → Analytics → Read** and **Zone → Zone → Read**. [Direct Cloudflare deploys](/guide/analytics#direct-cloudflare-deploys)

When an app spans several zones, `--by` combines the top 1,000 rows from each. Rows outside a zone’s top 1,000 can be missing or undercounted. The CLI flags a partial report. In JSON output, check `partial`.

## `void project reports` {#void-project-reports}

```
void project reports [list] [--project <name>] [--json]
void project reports show <name> [--project <name>] [--json]
void project reports create <name> --file <query.sql> [--tier <tier>] [--window <window>] [--project <name>] [--json]
void project reports edit <name> [--file <query.sql>] [--tier <tier>] [--window <window>] [--rename <name>] [--project <name>] [--json]
void project reports check --file <query.sql> [--window <window>] [--project <name>] [--json]
void project reports preview <name> [--window <window>] [--project <name>] [--json]
void project reports <submit|pause|resume> <name> [--project <name>] [--json]
void project reports delete <name> --yes [--project <name>] [--json]
void project reports export <name> [--format csv|json] [--out <path>] [--run <id>] [--project <name>]
```

Save a SQL query over your project's requests and run it on a schedule. To see which crawlers read your docs pages each hour, write the query to `agent-files.sql` and run:

```sh
void project reports create agent-files --file agent-files.sql
void project reports preview agent-files
void project reports submit agent-files
```

| Command   | What it does                                                                                      |
| --------- | ------------------------------------------------------------------------------------------------- |
| `list`    | Lists reports with their state, schedule and last result, and your plan's limits. The default.    |
| `show`    | Prints the SQL, the schedule, the estimate, an administrator's note and the latest result.        |
| `create`  | Saves a new report as a draft. The SQL must compile.                                              |
| `edit`    | Saves a new draft or renames the report. The approved version keeps running until you submit.     |
| `check`   | Compiles a file and lists its columns, without reading data.                                      |
| `preview` | Runs the draft once and prints at most 100 rows. Counts toward a preview limit, if one is set.    |
| `submit`  | Sends the draft for an estimate. The platform then starts it or asks an administrator to approve. |
| `pause`   | Stops the scheduled runs. `resume` starts them again if your plan still has room.                 |
| `delete`  | Deletes the report and its stored results. Needs `--yes`.                                         |
| `export`  | Prints the latest result as CSV (default) or JSON, or writes it with `--out`.                     |

| Flag                | Purpose                                                                          | Default            |
| ------------------- | -------------------------------------------------------------------------------- | ------------------ |
| `--file <path>`     | The `.sql` file, at most 8 KiB.                                                  |                    |
| `--tier <tier>`     | How often it runs: `5m`, `15m`, `30m`, `1h` or `1d`. An admin may allow fewer.   | `1h`               |
| `--window <window>` | Rows it reads, such as `24h` or `30d`, up to `90d`. A preview reads up to `24h`. | `7d`, preview `1h` |
| `--rename <name>`   | `edit`: the new name.                                                            |                    |
| `--format <format>` | `export`: `csv` or `json`.                                                       | `csv`              |
| `--out <path>`      | `export`: write the file instead of printing it.                                 | stdout             |
| `--run <id>`        | `export`: one earlier run, from `--json` output.                                 | latest result      |
| `--project <name>`  | Use a project other than the linked one.                                         | linked project     |
| `--json`            | Print the platform's answer as JSON.                                             | off                |

Running the preview again within 5 minutes, without editing the report and with the same `--window`, prints the stored answer and its age. It makes no new read and doesn't count toward the preview limit. In JSON output, it has `reused: true`.

Report names use letters, digits, `-`, `_` and `.`. A CSV export marks text cells that start with `=`, `+`, `-`, `@`, a tab or a carriage return with a leading `'`, so a spreadsheet does not run them. For the query language, the columns and the limits, see [Custom reports](/guide/analytics#custom-reports). Custom reports need a project hosted on a Void platform.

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

Permanently delete a hosted Void project and all its resources (databases, KV namespaces, R2 buckets, deployments). Requires typing the project slug to confirm; `--force` (`-f`) skips the prompt.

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

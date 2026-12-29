---
description: 'Commands for creating a project, deploying it, and managing databases, secrets, domains, and a platform.'
outline: [2, 3]
---

<script setup>
import LegacyDocRedirect from "../.vitepress/theme/LegacyDocRedirect.vue";
import links from "../.vitepress/redirects/reference-cli.json";
</script>

<LegacyDocRedirect page="reference/cli.md" :links="links" />

# CLI Reference {#cli}

`void` is a local binary from the installed `void` package.

Use this page as a command reference. If you are setting up a project for the first time, start with [Quickstart](../guide/quickstart.md) and come back here when you need exact command behavior or flags.

## Command Groups

| Command group                              | Reference                                                     |
| ------------------------------------------ | ------------------------------------------------------------- |
| `init`, `prepare`, `info`, `migrate`       | [Project setup](./cli/setup.md)                               |
| `connect`, `auth`, `account`, `cloudflare` | [Connections and authentication](./cli/auth.md)               |
| `project`                                  | [Projects, teams, logs, and rollback](./cli/project.md)       |
| `deploy`                                   | [Deployment](./cli/deploy.md)                                 |
| `db`                                       | [Database](./cli/database.md)                                 |
| `gen`                                      | [Code generation](./cli/generate.md)                          |
| `secret`, `env`                            | [Secrets and environment](./cli/secrets.md)                   |
| `flags`                                    | [Feature flags](./cli/flags.md)                               |
| `github`, `build`                          | [GitHub and builds](./cli/github.md)                          |
| `domain`                                   | [Custom domains](./cli/domains.md)                            |
| `email`                                    | [Email](./cli/email.md)                                       |
| `platform`                                 | [Platform installation and administration](./cli/platform.md) |

## Color Output {#color}

`void` colors its output in a terminal and in CI. Pass `--no-color` or set `NO_COLOR=1` to turn color off. Pass `--color` or set `FORCE_COLOR=1` to keep color when you redirect the output. `NO_COLOR` wins over `--color`. The choice also applies to the commands `void` runs for you, such as your app's build.

## Cheat Sheet {#cheat-sheet}

| Command                                                    | Purpose                                                                       |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `void deploy`                                              | Build and deploy to the configured platform                                   |
| `void deploy --skip-migrations`                            | Deploy code without applying application or authentication SQL migrations     |
| `void deploy --platform cloudflare --preview <name>`       | Deploy a static site or SPA to a Cloudflare Preview; production is unchanged  |
| `void project preview delete <name> --platform cloudflare` | Delete a Cloudflare Preview                                                   |
| `void prepare`                                             | Generate `.void` artifacts without starting Vite                              |
| `void info [--json]`                                       | Inspect persistent resource names before moving their code                    |
| `void gen model <name> [cols...]`                          | Scaffold a Drizzle table and API routes                                       |
| `void gen route <path>`                                    | Create an API route                                                           |
| `void db push`                                             | Apply schema directly without migration files                                 |
| `void db generate`                                         | Generate SQL migrations from schema changes                                   |
| `void db status`                                           | Check migrations as deploy does, and show which are applied                   |
| `void db reset`                                            | Drop and re-apply all migrations                                              |
| `void db seed`                                             | Reset + seed local database                                                   |
| `void db execute <sql>`                                    | Run SQL against the database (--remote for deployed)                          |
| `void db studio`                                           | Open Drizzle Studio (--remote for a deployed external database)               |
| `void db restore --bookmark <b>`                           | Restore the deployed D1 database to a restore point                           |
| `void secret put <name=value>`                             | Set a production secret                                                       |
| `void secret list`                                         | List production secrets                                                       |
| `void secret sync <file>`                                  | Bulk upload secrets from dotenv file                                          |
| `void flags set <key> <value>`                             | Create a feature flag or change its live default                              |
| `void env check [--remote]`                                | Validate env.ts schema                                                        |
| `void env types`                                           | Regenerate .void/env.d.ts from env.ts                                         |
| `void auth login`                                          | Authenticate with the project’s saved destination, or choose one              |
| `void account login`                                       | Authenticate with a Void platform                                             |
| `void cloudflare login`                                    | Authenticate with Cloudflare through Void                                     |
| `void platform install`                                    | Install a company Void platform in Cloudflare                                 |
| `void platform security`                                   | Administer security audits: scan mode, models, caps, findings, and alerts     |
| `void connect <url>`                                       | Connect the CLI to a Void platform; hostnames default to HTTPS                |
| `void project link`                                        | Link directory to a project                                                   |
| `void project logs`                                        | Show runtime logs from deployed project                                       |
| `void project analytics`                                   | Show page views, top pages, referrers, and AI & bot traffic (`on`/`off`)      |
| `void project requests`                                    | Show recent requests (status, timing, path, user agent)                       |
| `void project rollback`                                    | Roll back to a previous deployment                                            |
| `void project cancel`                                      | Cancel an active deployment                                                   |
| `void project durable-objects`                             | List Durable Object classes and delete unused ones (Void platform)            |
| `void project zero-trust`                                  | Inspect or override project Zero Trust protection, or bypass a security scan  |
| `void project security`                                    | Review findings and scans, set model and budget, scan, check code pre-deploy  |
| `void project purge-cache`                                 | Purge all cached pages (Void platform)                                        |
| `void build logs`                                          | Stream, tail, or download build logs                                          |
| `void email status`                                        | Show email readiness on your own Cloudflare account (`--platform cloudflare`) |
| `void email setup`                                         | Set email up on your own Cloudflare account, without deploying                |
| `void email usage`                                         | Show monthly recipient attempts, inbound receipts, and quota                  |
| `void email logs`                                          | Show recent email delivery activity                                           |
| `void email destinations`                                  | List verified recipient addresses                                             |
| `void email allow <address>`                               | Add a recipient and send a verification email                                 |
| `void email disallow <address>`                            | Remove a recipient from the allowlist                                         |
| `void email alias [name]`                                  | Show the shared mail address, or give it a shorter permanent name             |
| `void email domain`                                        | Send and receive at your own domain on a Cloudflare zone                      |
| `void init`                                                | Set up a new or existing project, including coding agents                     |
| `void migrate`                                             | Update project configuration                                                  |

For platform administration, see [plans and account limits](../guide/platform/administration/plans.md), [users and projects](./cli/platform-users.md), and [AI logging](./cli/platform-users.md#ai-gateway-logging).

## Binary Invocation {#binary-invocation}

The docs use `void` for brevity. Outside package scripts, run it with your package manager: `npx void`, `pnpm void`, `yarn void`, `bunx void`, or `vpx void`.

The CLI needs Node.js 24.22+ or 26.12+. `npx`, `bunx` and package scripts use the `node` on your `PATH`; `vpx` uses the version in `.node-version`. `void init` writes this range to `engines.node` in the `package.json` of a new app. It leaves out the range in a workspace member, and when the app or a folder above it already selects a Node.js version.

Alternatively, you can add `./node_modules/.bin` to your `PATH` so that you can invoke `void` directly when you are in the root directory of your app.

:::warning ⚠️ Prefer local install
Install `void` in your project so the CLI and runtime use the same version.
:::

## Help {#help}

```
void --help
void help
void help <command>
void help <group> <command>
void <command> --help
void <group> <command> --help
void <group> help <command>
```

Use `void --help` for the command list, or `void deploy --help` for a specific command. Help is available without signing in or setting up a project.

A group run without a command, such as `void db`, opens a menu of its commands in a terminal and prints the group's help otherwise.

## Options and Errors {#errors}

Options take a value as `--name value` or `--name=value`. If an option is repeated, the last value wins. A repeat is an error where it is likely a mistake: for options such as `void deploy --project`, and for every option of `void project team`, `void project zero-trust`, `void project security`, `void project analytics`, `void platform config` and the platform operator commands. Free text may start with `-`, as in `--reason "-scanner down"` or `void flags set beta -off`, and so may negative numbers. Any other value that starts with `-` needs the `=` form, as in `--output=-x`; put `--` before such an argument. An empty argument, such as an unset variable in `void project delete "$NAME"`, is an error rather than a missing one, except where the argument is free text, as in `void flags set label ""`.

`void` prints error messages on stderr and exits with status 1. A failed `void deploy` build exits with the build's own status instead, and interrupting `void deploy` while it follows a Void platform deploy exits with 130. With `--json` anywhere on the command line, a mistake in the command line is one JSON object on stderr, and so is a failure of a command that has JSON output, so scripts can read it. A command without JSON output rejects `--json` the same way. Progress and warnings may also appear on stderr; the error is its last line. One exception remains: `void deploy --preview --json` prints some deploy failures as text, so read its exit status.

```json
{ "error": "invalid_command", "message": "db: Unknown option '--bogus'." }
```

API errors keep their own `error` code and add details such as `status`.

## Environment variables {#environment-variables}

| Variable       | Purpose                                                                   | Default |
| -------------- | ------------------------------------------------------------------------- | ------- |
| `VOID_TOKEN`   | Auth token override instead of saved config                               | none    |
| `VOID_PROJECT` | Default project slug for deploy, secret, domain, and cache purge commands | none    |

## All Commands {#commands}

Every command with its usage and options, generated from the CLI's own command definitions. The pages linked under [Command Groups](#command-groups) explain when to use each one.

<!-- cli-reference:start -->

### `void init` {#void-init}

Set up Void in a new or existing project.

```
void init [options]
```

| Option               | Description                                                        |
| -------------------- | ------------------------------------------------------------------ |
| `--tsconfig`         | Update tsconfig.json and set up coding agents                      |
| `--no-install`       | Skip installing dependencies after setup                           |
| `--git`              | Initialize a Git repository without prompting                      |
| `--no-git`           | Skip Git repository initialization                                 |
| `--framework <name>` | Scaffold with react, vue, svelte, or solid                         |
| `--starter <name>`   | Scaffold the sqlite, postgresql, mysql, or static starter          |
| `--deploy <target>`  | Deploy to cloudflare, void, or none                                |
| `--github`           | Create the GitHub Actions deploy workflow and set up coding agents |

### `void migrate` {#void-migrate}

Update project configuration.

```
void migrate
```

### `void info` {#void-info}

Inspect persistent resource names in this project, and the routes other apps can call, without deploying.

```
void info [--json]
```

| Option   | Description                     |
| -------- | ------------------------------- |
| `--json` | Write structured JSON to stdout |

### `void connect` {#void-connect}

Connect this project to Cloudflare or an existing Void platform. Platform hostnames default to HTTPS.

```
void connect [url] [--platform <cloudflare|void>] [--no-login]
```

| Option                          | Description                                   |
| ------------------------------- | --------------------------------------------- |
| `--platform <cloudflare\|void>` | Choose the deployment destination             |
| `--no-login`                    | Save a Void connection without authenticating |

### `void deploy` {#void-deploy}

Build and deploy. Offers to link an existing Cloudflare Worker when no destination is configured.

```
void deploy [options]
```

| Option                          | Description                                                                                                                 |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `--project <name>`              | Deploy target project name                                                                                                  |
| `--dir <path>`                  | Deploy a static directory and skip build                                                                                    |
| `--spa`                         | Use SPA mode for static deploys                                                                                             |
| `--skip-build`                  | Skip the build step and use existing output (static deploys on Cloudflare)                                                  |
| `--skip-migrations`             | Deploy without applying application or authentication database migrations                                                   |
| `--platform <cloudflare\|void>` | Override the platform saved by void init                                                                                    |
| `--require-email`               | Fail instead of deploying without email when the mail domain is not set up (with --platform cloudflare)                     |
| `--provision`                   | Run resource provisioning again even when every resource exists (with --platform cloudflare)                                |
| `--atomic`                      | Publish a Worker with Durable Objects or Workflows before checking readiness (Cloudflare only)                              |
| `--readiness-attempts <count>`  | Maximum /__void/ready probe attempts before failing or rolling back (Cloudflare only)                                       |
| `--preview <name>`              | Deploy a static site or SPA to a Cloudflare Preview with its own URL; production is unchanged (needs --platform cloudflare) |
| `--json`                        | With --preview, print one JSON object on stdout; everything else goes to stderr                                             |
| `--debug`                       | Show the build's output and mirror the deploy log to stderr (both saved in ~/.void/logs)                                    |

### `void auth` {#void-auth}

Authenticate with this project’s saved Cloudflare or Void destination. Without one, choose interactively or pass --platform.

#### `void auth login` {#void-auth-login}

Sign in to the selected destination.

```
void auth login [--platform <cloudflare|void>]
```

| Option                          | Description                       |
| ------------------------------- | --------------------------------- |
| `--platform <cloudflare\|void>` | Choose the destination explicitly |

#### `void auth status` {#void-auth-status}

Show the selected destination’s identity.

```
void auth status [--platform <cloudflare|void>]
```

| Option                          | Description                       |
| ------------------------------- | --------------------------------- |
| `--platform <cloudflare\|void>` | Choose the destination explicitly |

#### `void auth logout` {#void-auth-logout}

Sign out of the selected destination.

```
void auth logout [--platform <cloudflare|void>]
```

| Option                          | Description                       |
| ------------------------------- | --------------------------------- |
| `--platform <cloudflare\|void>` | Choose the destination explicitly |

### `void account` {#void-account}

Manage your Void platform account.

#### `void account login` {#void-account-login}

Log in with an enabled platform login method.

```
void account login
```

#### `void account link` {#void-account-link}

Sign in again, then verify and link another login method to your existing account.

```
void account link [connection-id]
```

#### `void account logout` {#void-account-logout}

Log out and remove credentials.

```
void account logout [--everywhere]
```

| Option         | Description                                                     |
| -------------- | --------------------------------------------------------------- |
| `--everywhere` | Also end every other session: browsers, CLIs and connected apps |

#### `void account whoami` {#void-account-whoami}

Show the logged-in username.

```
void account whoami
```

#### `void account token` {#void-account-token}

Copy auth token to clipboard.

```
void account token
```

### `void platform` {#void-platform}

Install Void platforms and administer users, projects, access, and operations. Use `void connect` to join one.

#### `void platform auth login` {#void-platform-auth-login}

Sign in as a platform administrator.

```
void platform auth login [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--provider <value>`         | OAuth provider                                                                      |
| `--token-stdin`              | Read a full API session from stdin for explicit operator session exchange           |

#### `void platform auth logout` {#void-platform-auth-logout}

Revoke the current operator session and remove its local credential.

```
void platform auth logout [--connection <slug-or-url>] [--json]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |

#### `void platform auth status` {#void-platform-auth-status}

Inspect operator identity, expiry, and capabilities.

```
void platform auth status [--connection <slug-or-url>] [--json]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |

#### `void platform auth token` {#void-platform-auth-token}

Print an operator token; exchange an API session with --token-stdin.

```
void platform auth token [--connection <slug-or-url>] [--json] [--token-stdin]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--token-stdin`              | Read a full API session from stdin for explicit operator session exchange           |

#### `void platform user list` {#void-platform-user-list}

List users.

```
void platform user list [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--limit <number>`           | Maximum 100 records per page                                                        |
| `--page <number>`            | One-based page number                                                               |
| `--search <value>`           | Search login or email                                                               |

#### `void platform user show` {#void-platform-user-show}

Inspect a user, usage, and projects.

```
void platform user show <id> [--connection <slug-or-url>] [--json]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |

#### `void platform user role` {#void-platform-user-role}

Grant or remove platform administrator access.

```
void platform user role <id> <admin|user> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform user plan` {#void-platform-user-plan}

Change a user plan.

```
void platform user plan <id> <plan> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform user suspend` {#void-platform-user-suspend}

Suspend a user and their projects.

```
void platform user suspend <id> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |
| `--reason <value>`           | Reason for suspension                                                               |

#### `void platform user sign-out` {#void-platform-user-sign-out}

End every login session of a user.

```
void platform user sign-out <id> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform user restore` {#void-platform-user-restore}

Restore a suspended user.

```
void platform user restore <id> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform user delete` {#void-platform-user-delete}

Delete a user and all owned resources.

```
void platform user delete <id> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform project list` {#void-platform-project-list}

List tenant projects.

```
void platform project list [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--limit <number>`           | Maximum 100 records per page                                                        |
| `--page <number>`            | One-based page number                                                               |
| `--user <value>`             | Owner user ID                                                                       |
| `--search <value>`           | Search projects                                                                     |

#### `void platform project show` {#void-platform-project-show}

Inspect a project, its resources, and its effective AI Gateway logging.

```
void platform project show <id> [--connection <slug-or-url>] [--json]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |

#### `void platform project audit-log` {#void-platform-project-audit-log}

Read a project's audit log: who changed its team, secrets, security settings, or deleted it.

```
void platform project audit-log <id> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--limit <number>`           | Maximum 100 records per page                                                        |
| `--page <number>`            | One-based page number                                                               |

#### `void platform project delete` {#void-platform-project-delete}

Delete a project and its resources.

```
void platform project delete <id> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform project normalize` {#void-platform-project-normalize}

Verify and normalize legacy project deployment and queue identities.

```
void platform project normalize <id> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform project ai-logging` {#void-platform-project-ai-logging}

Set AI Gateway logging (inherit, off, metadata, or full); new AI requests normally follow it within 2 minutes.

```
void platform project ai-logging <project-id> <inherit|off|metadata|full> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform project browser-rate` {#void-platform-project-browser-rate}

Set the Browser Run requests an app may make in 10 seconds (inherit, 0 for unlimited, 1, or 300); applies within 2 minutes.

```
void platform project browser-rate <project-id> <inherit|0|1|300> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform project owner` {#void-platform-project-owner}

Transfer project ownership to another registered user.

```
void platform project owner <id> <userId> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform zero-trust status` {#void-platform-zero-trust-status}

Inspect saved platform Zero Trust configuration and project state counts.

```
void platform zero-trust status [--connection <slug-or-url>] [--json] [--check]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--check`                    | Also check the saved settings against Cloudflare Access (several API calls)         |

#### `void platform zero-trust requests` {#void-platform-zero-trust-requests}

List the requests to make a project public that wait for a platform administrator.

```
void platform zero-trust requests [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--limit <number>`           | Maximum 100 records per page                                                        |
| `--page <number>`            | One-based page number                                                               |

#### `void platform zero-trust configure` {#void-platform-zero-trust-configure}

Configure and reconcile project Zero Trust protection.

```
void platform zero-trust configure [options]
```

| Option                                    | Description                                                                         |
| ----------------------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>`              | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                                  | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                                  | Validate and preview without changing anything                                      |
| `--yes`                                   | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`                     | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |
| `--identity-providers <value>`            | Comma-separated Access identity provider IDs                                        |
| `--policies <value>`                      | Comma-separated reusable Access policy IDs                                          |
| `--existing-projects <protected\|public>` | Required when enabling: protected or public for existing projects                   |
| `--public-approval <admin\|project>`      | Who turns a project public: admin (platform administrators) or project              |
| `--token-stdin`                           | Read the Access management API token from stdin                                     |
| `--protect-new-projects`                  | Protect newly created projects (the default for a first configuration)              |
| `--public-new-projects`                   | Make newly created projects public                                                  |
| `--public-apps`                           | Manage public app rules without identity policies                                   |

#### `void platform zero-trust reconcile` {#void-platform-zero-trust-reconcile}

Repair platform and project Access configuration drift.

```
void platform zero-trust reconcile [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform zero-trust disable` {#void-platform-zero-trust-disable}

Remove Void-managed Access applications and make projects public.

```
void platform zero-trust disable [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform zero-trust project-status` {#void-platform-zero-trust-project-status}

Inspect one project Zero Trust override and effective state.

```
void platform zero-trust project-status <id> [--connection <slug-or-url>] [--json]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |

#### `void platform zero-trust project-protect` {#void-platform-zero-trust-project-protect}

Protect one project, overriding the platform default.

```
void platform zero-trust project-protect <id> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform zero-trust project-public` {#void-platform-zero-trust-project-public}

Make one project public, overriding the platform default.

```
void platform zero-trust project-public <id> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform zero-trust project-reconcile` {#void-platform-zero-trust-project-reconcile}

Repair Access configuration drift for one project.

```
void platform zero-trust project-reconcile <id> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform security status` {#void-platform-security-status}

Inspect capability, last probe, policy, queue depth, running scans and month totals.

```
void platform security status [--connection <slug-or-url>] [--json]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |

#### `void platform security probe` {#void-platform-security-probe}

Run the entitlement probe (checks Containers, Workers AI and model hosts).

```
void platform security probe [--connection <slug-or-url>] [--json] [--timeout <seconds>]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform security policy` {#void-platform-security-policy}

Set the scan mode (disabled, public, all or selected), or one project’s own scan rule.

```
void platform security policy <disabled|public|all|selected> [options]
void platform security policy --project <project-id> <inherit|always|never> [options]
```

| Option                       | Description                                                                                                                 |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection                                         |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                                                           |
| `--plan`                     | Validate and preview without changing anything                                                                              |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts                                                       |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                                                               |
| `--project <value>`          | Project id whose own rule to set: inherit follows the mode, always scans it (and selects it under selected), never skips it |

#### `void platform security models` {#void-platform-security-models}

Set the default model, block or unblock models, or save your own OpenAI or Anthropic key.

```
void platform security models [--default <id>] [--block <id,…>] [--unblock <id,…>] [--accept-provider-notice] [options]
void platform security models --provider <openai|anthropic> (--key-stdin | --remove-key) [options]
```

| Option                           | Description                                                                         |
| -------------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>`     | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                         | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                         | Validate and preview without changing anything                                      |
| `--yes`                          | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`            | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |
| `--default <value>`              | Default model id                                                                    |
| `--block <value>`                | Comma-separated model ids to block                                                  |
| `--unblock <value>`              | Comma-separated model ids to unblock                                                |
| `--provider <openai\|anthropic>` | openai or anthropic: the provider whose key --key-stdin or --remove-key changes     |
| `--accept-provider-notice`       | Accept the current provider notice (needed for a third-party model)                 |
| `--key-stdin`                    | Read your own provider API key from stdin; scans with that provider bill to it      |
| `--remove-key`                   | Remove your saved provider key; scans go back to Unified Billing credits            |

#### `void platform security limits` {#void-platform-security-limits}

Set scan limits: concurrent scans, the time one scan may run, its input and output tokens, its model calls and its spend limit.

```
void platform security limits [options]
```

| Option                         | Description                                                                            |
| ------------------------------ | -------------------------------------------------------------------------------------- |
| `--connection <slug-or-url>`   | Choose a registered connection; otherwise use VOID_API_URL or the active connection    |
| `--json`                       | Write structured JSON to stdout (JSON Lines while following logs)                      |
| `--plan`                       | Validate and preview without changing anything                                         |
| `--yes`                        | Apply after preview without prompting; required in unattended scripts                  |
| `--timeout <seconds>`          | Mutation deadline (default 300 seconds; maximum 3600 seconds)                          |
| `--concurrency <value>`        | Scans that run at once (1 to 10)                                                       |
| `--scan-timeout <value>`       | Minutes one scan may run (5 to 60)                                                     |
| `--scan-input-tokens <value>`  | Input tokens one scan may send, cached ones included (50000 to 20000000)               |
| `--scan-output-tokens <value>` | Output tokens one scan may receive (5000 to 200000)                                    |
| `--scan-calls <value>`         | Model calls one scan may make (10 to 500)                                              |
| `--scan-usd <value>`           | Spend limit of one scan in USD (0.01 to 12), or auto to price it from the token limits |

#### `void platform security budget` {#void-platform-security-budget}

Show the monthly caps and this month’s spend, or set the platform cap, the default project cap or one project’s limit.

```
void platform security budget [--platform-usd <n> | --platform-off] [--project-default-usd <n>] [--project-caps <on|off>] [--project <project-id> (--usd <n> | --clear)] [options]
```

| Option                          | Description                                                                         |
| ------------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>`    | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                        | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                        | Validate and preview without changing anything                                      |
| `--yes`                         | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`           | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |
| `--platform-usd <value>`        | Platform cap in USD per month (turns the cap on)                                    |
| `--project-default-usd <value>` | Default project cap in USD per month (turns project caps on)                        |
| `--project-caps <on\|off>`      | on applies the saved default to every project; off removes it                       |
| `--project <value>`             | Project id whose limit to change (use with --usd or --clear)                        |
| `--usd <value>`                 | That project’s limit in USD per month, any amount                                   |
| `--platform-off`                | Turn the platform cap off                                                           |
| `--clear`                       | Remove the project’s limit (the default applies again)                              |

#### `void platform security findings` {#void-platform-security-findings}

List findings across projects, oldest first.

```
void platform security findings [options]
```

| Option                                                    | Description                                                                         |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>`                              | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                                                  | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--limit <number>`                                        | Maximum 100 records per page                                                        |
| `--page <number>`                                         | One-based page number                                                               |
| `--project <value>`                                       | Project id or slug                                                                  |
| `--state <open\|resolved\|all>`                           | open, resolved or all                                                               |
| `--severity <critical\|high\|medium\|low\|informational>` | critical, high, medium, low or informational                                        |
| `--format <sarif>`                                        | sarif prints every matching finding as a SARIF 2.1.0 log                            |
| `--urgent`                                                | Only open critical or high findings that are confirmed                              |

#### `void platform security show` {#void-platform-security-show}

Show findings of a project, by comma-separated finding ids.

```
void platform security show <project-id> <finding-id,…> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |

#### `void platform security resolve` {#void-platform-security-resolve}

Resolve findings as an installation admin.

```
void platform security resolve <project-id> <finding-id,…> --reason <fixed|false-positive|accepted-risk> --comment <text> [options]
```

| Option                                            | Description                                                                         |
| ------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>`                      | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                                          | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                                          | Validate and preview without changing anything                                      |
| `--yes`                                           | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`                             | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |
| `--reason <fixed\|false-positive\|accepted-risk>` | fixed, false-positive or accepted-risk                                              |
| `--comment <value>`                               | Why (required)                                                                      |

#### `void platform security reopen` {#void-platform-security-reopen}

Reopen resolved findings as an installation admin.

```
void platform security reopen <project-id> <finding-id,…> --comment <text> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |
| `--comment <value>`          | Why (required)                                                                      |

#### `void platform security comment` {#void-platform-security-comment}

Add a comment to findings as an installation admin.

```
void platform security comment <project-id> <finding-id,…> <text> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform security model` {#void-platform-security-model}

Set one project’s scan model, or go back to the platform default.

```
void platform security model <project-id> <model-id|--default> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |
| `--default`                  | Use the platform default model                                                      |
| `--accept-provider-notice`   | Accept the current provider notice (needed for a third-party model)                 |

#### `void platform security scans` {#void-platform-security-scans}

List scans across projects, newest first, with month totals.

```
void platform security scans [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--limit <number>`           | Maximum 100 records per page                                                        |
| `--page <number>`            | One-based page number                                                               |
| `--project <value>`          | Project id or slug                                                                  |
| `--status <value>`           | Scan status, such as failed, refused or running                                     |
| `--trigger <gate>`           | gate for public-request scans                                                       |

#### `void platform security rescan` {#void-platform-security-rescan}

Scan the live deployment, or its next part while it is reviewed in parts (asks first; it can cost real money).

```
void platform security rescan <id> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |
| `--client-assets`            | Also read the sources of the client bundles from their source maps                  |

#### `void platform security backfill` {#void-platform-security-backfill}

Scan every live deployment that was never scanned (asks first; it can cost real money).

```
void platform security backfill [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform security sweeps` {#void-platform-security-sweeps}

Turn scheduled full sweeps of every live app on or off.

```
void platform security sweeps <on|off> [--every-days <n>] [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |
| `--every-days <value>`       | Days between two sweeps of one project (7 to 90, default 30)                        |

#### `void platform security fallback` {#void-platform-security-fallback}

Re-scan once on the @cf default after a third-party scan is refused, fails or times out.

```
void platform security fallback <on|off> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform security digest` {#void-platform-security-digest}

Turn the weekly security summary email to installation admins on or off.

```
void platform security digest <on|off> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform security webhook` {#void-platform-security-webhook}

Send signed security events (ids and counts only) to an https URL, or turn it off.

```
void platform security webhook <https-url|off> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform security cancel` {#void-platform-security-cancel}

Cancel a waiting or running scan.

```
void platform security cancel <sid> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform security public-gate` {#void-platform-security-public-gate}

Turn “Scan before a project goes public” on or off.

```
void platform security public-gate <on|off> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform security public-requests` {#void-platform-security-public-requests}

List public requests across projects, longest waiting first.

```
void platform security public-requests [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--limit <number>`           | Maximum 100 records per page                                                        |
| `--page <number>`            | One-based page number                                                               |
| `--project <value>`          | Project id or slug                                                                  |
| `--state <value>`            | open, closed, all or one request state                                              |

#### `void platform security bypass` {#void-platform-security-bypass}

Bypass the gate scan of a project’s public request.

```
void platform security bypass <id> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |
| `--reason <value>`           | Why the scan is skipped (required, up to 4,000 characters)                          |

#### `void platform security bypasses` {#void-platform-security-bypasses}

List bypass records, newest first.

```
void platform security bypasses [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--limit <number>`           | Maximum 100 records per page                                                        |
| `--page <number>`            | One-based page number                                                               |
| `--project <value>`          | Project id or slug                                                                  |

#### `void platform deployment list` {#void-platform-deployment-list}

List tenant deployments.

```
void platform deployment list [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--limit <number>`           | Maximum 100 records per page                                                        |
| `--page <number>`            | One-based page number                                                               |
| `--project <value>`          | Project ID                                                                          |
| `--search <value>`           | Search deployments                                                                  |
| `--status <value>`           | Deployment status                                                                   |

#### `void platform deployment show` {#void-platform-deployment-show}

Inspect a deployment.

```
void platform deployment show <id> [--connection <slug-or-url>] [--json]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |

#### `void platform deployment cancel` {#void-platform-deployment-cancel}

Cancel a deployment.

```
void platform deployment cancel <id> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform deployment migrate-assets` {#void-platform-deployment-migrate-assets}

Copy and verify legacy deployment assets in scoped R2 storage.

```
void platform deployment migrate-assets <id> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |
| `--cursor <value>`           | Resume from the last successful asset migration cursor                              |

#### `void platform deployment logs` {#void-platform-deployment-logs}

Read runtime logs (JSON follow emits one object per line).

```
void platform deployment logs <id> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--limit <number>`           | Maximum 500 log records                                                             |
| `--since <value>`            | Duration or ISO timestamp                                                           |
| `--cursor <value>`           | Opaque continuation cursor                                                          |
| `--follow`                   | Poll new logs until interrupted or the build ends                                   |

#### `void platform build show` {#void-platform-build-show}

Inspect a managed build.

```
void platform build show <id> [--connection <slug-or-url>] [--json]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |

#### `void platform build logs` {#void-platform-build-logs}

Read build logs (JSON follow emits one object per line).

```
void platform build logs <id> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--limit <number>`           | Maximum 500 log records                                                             |
| `--since <value>`            | Last received sequence number                                                       |
| `--follow`                   | Poll new logs until interrupted or the build ends                                   |

#### `void platform bindings list` {#void-platform-bindings-list}

Show approved resources and grant IDs.

```
void platform bindings list [--connection <slug-or-url>] [--json]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |

#### `void platform bindings enable` {#void-platform-bindings-enable}

Allow admins to grant approved resources.

```
void platform bindings enable [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform bindings disable` {#void-platform-bindings-disable}

Disable bindings and revoke all grants.

```
void platform bindings disable [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform bindings grant` {#void-platform-bindings-grant}

Bind an approved resource on the next production deploy.

```
void platform bindings grant <resourceId> <projectId> <alias> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform bindings revoke` {#void-platform-bindings-revoke}

Stop future calls through a grant on all deployments.

```
void platform bindings revoke <grantId> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform signup show` {#void-platform-signup-show}

Inspect signup restrictions and allowlist.

```
void platform signup show [--connection <slug-or-url>] [--json]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |

#### `void platform signup restrict` {#void-platform-signup-restrict}

Restrict signup to the allowlist.

```
void platform signup restrict [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform signup open` {#void-platform-signup-open}

Open public signup.

```
void platform signup open [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform signup allow` {#void-platform-signup-allow}

Add a GitHub, email, or exact login identity grant.

```
void platform signup allow <github|email> <pattern> [options]
void platform signup allow identity <connection-id> <subject> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |
| `--note <value>`             | Allowlist note                                                                      |

#### `void platform signup disallow` {#void-platform-signup-disallow}

Remove a GitHub, email, or exact login identity grant.

```
void platform signup disallow <github|email> <pattern> [options]
void platform signup disallow identity <connection-id> <subject> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform signup remove` {#void-platform-signup-remove}

Remove a GitHub or email allowlist pattern (compatibility alias).

```
void platform signup remove <type> <pattern> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform invitation list` {#void-platform-invitation-list}

List invitations.

```
void platform invitation list [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--limit <number>`           | Maximum 100 records per page                                                        |
| `--page <number>`            | One-based page number                                                               |

#### `void platform invitation send` {#void-platform-invitation-send}

Send invitations to comma-separated email addresses.

```
void platform invitation send <emails> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform invitation revoke` {#void-platform-invitation-revoke}

Revoke an invitation.

```
void platform invitation revoke <id> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform system overview` {#void-platform-system-overview}

Inspect platform usage and capacity.

```
void platform system overview [--connection <slug-or-url>] [--json]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |

#### `void platform system health` {#void-platform-system-health}

Check platform health.

```
void platform system health [--connection <slug-or-url>] [--json]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |

#### `void platform system cli-versions` {#void-platform-system-cli-versions}

Inspect CLI version adoption and deployment statistics.

```
void platform system cli-versions [--connection <slug-or-url>] [--json]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |

#### `void platform system asset-migrations` {#void-platform-system-asset-migrations}

Inventory legacy assets in active and retained deployments.

```
void platform system asset-migrations [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--limit <number>`           | Maximum 100 records per page                                                        |
| `--page <number>`            | One-based page number                                                               |

#### `void platform system events` {#void-platform-system-events}

List operator audit events.

```
void platform system events [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--limit <number>`           | Maximum 100 records per page                                                        |
| `--page <number>`            | One-based page number                                                               |

#### `void platform system backfill-queue-tokens` {#void-platform-system-backfill-queue-tokens}

Repair queue entries: missing authentication tokens and plan limits.

```
void platform system backfill-queue-tokens [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |
| `--cursor <value>`           | Opaque cursor returned by the previous run                                          |

#### `void platform system materialize-durable-snapshots` {#void-platform-system-materialize-durable-snapshots}

Copy Durable Object releases back to the layout older platforms read.

```
void platform system materialize-durable-snapshots [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |
| `--cursor <value>`           | Opaque cursor returned by the previous run                                          |

#### `void platform system sandbox-drain` {#void-platform-system-sandbox-drain}

Drain and verify managed Sandbox container applications.

```
void platform system sandbox-drain [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |
| `--cursor <value>`           | Opaque cursor returned by --plan                                                    |

#### `void platform system rotate-proxy-tokens` {#void-platform-system-rotate-proxy-tokens}

Rotate project proxy tokens on tenant Workers.

```
void platform system rotate-proxy-tokens [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |
| `--project <value>`          | Project ID                                                                          |
| `--all`                      | Rotate every project                                                                |

#### `void platform custom-domains verified-zones` {#void-platform-custom-domains-verified-zones}

Show the zones whose custom hostnames need a TXT record.

```
void platform custom-domains verified-zones [--connection <slug-or-url>] [--json]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |

#### `void platform custom-domains verified-zones-set` {#void-platform-custom-domains-verified-zones-set}

Set the zones whose custom hostnames need a TXT record (comma-separated, or none).

```
void platform custom-domains verified-zones-set <zones|none> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform custom-domains approve` {#void-platform-custom-domains-approve}

Let a project add a hostname in a verified zone without its TXT record.

```
void platform custom-domains approve <project-id> <hostname> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform email policy` {#void-platform-email-policy}

Show the recipient policy for the shared sender.

```
void platform email policy [--connection <slug-or-url>] [--json]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |

#### `void platform email policy-set` {#void-platform-email-policy-set}

Set the recipient policy: verified, domains, or any.

```
void platform email policy-set <mode> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |
| `--domains <value>`          | Comma-separated recipient domains for mode=domains                                  |

#### `void platform email settings` {#void-platform-email-settings}

Show platform email settings.

```
void platform email settings [--connection <slug-or-url>] [--json]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |

#### `void platform email settings-set` {#void-platform-email-settings-set}

Set who manages email domains: self-serve or admin.

```
void platform email settings-set [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |
| `--domains <value>`          | self-serve or admin                                                                 |

#### `void platform email limit` {#void-platform-email-limit}

Set a project's monthly and burst recipient submission caps.

```
void platform email limit <project> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |
| `--monthly <value>`          | Recipient submissions per UTC calendar month                                        |
| `--burst <value>`            | Recipient submissions per rolling 60-second window                                  |

#### `void platform email logs` {#void-platform-email-logs}

Inspect retained email receipt and recipient outcomes for a project.

```
void platform email logs <project> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--limit <number>`           | Maximum 100 records per page                                                        |
| `--page <number>`            | One-based page number                                                               |

#### `void platform email attempts` {#void-platform-email-attempts}

List unresolved email send attempts awaiting operator reconciliation.

```
void platform email attempts [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--limit <number>`           | Maximum 100 records per page                                                        |
| `--page <number>`            | One-based page number                                                               |
| `--project <value>`          | Project id or slug                                                                  |

#### `void platform email attempt-resolve` {#void-platform-email-attempt-resolve}

Resolve a stopped send as outcome unknown and release its cleanup fence.

```
void platform email attempt-resolve <id> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |
| `--reason <value>`           | Audit reason without recipient or message content                                   |
| `--ended`                    | Attest that the original provider execution has ended                               |

#### `void platform email operation-resolve` {#void-platform-email-operation-resolve}

Resolve an ended ambiguous email setup write with operator attestation.

```
void platform email operation-resolve <id> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |
| `--outcome <value>`          | Provider outcome: applied or not-applied                                            |
| `--reason <value>`           | Audit reason for the verified provider outcome                                      |
| `--ended`                    | Attest that the original provider execution has ended                               |

#### `void platform email shared-recipients` {#void-platform-email-shared-recipients}

Inspect shared inbound recipient rules and interrupted creation intents.

```
void platform email shared-recipients [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--limit <number>`           | Maximum 100 records per page                                                        |
| `--page <number>`            | One-based page number                                                               |
| `--project <value>`          | Project id or slug, including a project awaiting deletion                           |

#### `void platform email shared-recipient-resolve` {#void-platform-email-shared-recipient-resolve}

Resolve an ended ambiguous shared recipient creation after provider inspection.

```
void platform email shared-recipient-resolve <id> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |
| `--outcome <value>`          | Provider outcome: applied or not-applied                                            |
| `--reason <value>`           | Audit reason for the verified provider outcome                                      |
| `--ended`                    | Attest that the original provider execution has ended                               |

#### `void platform email domains` {#void-platform-email-domains}

List email domains registered on this platform.

```
void platform email domains [--connection <slug-or-url>] [--json] [--project <value>]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--project <value>`          | Project id or slug                                                                  |

#### `void platform email domain-add` {#void-platform-email-domain-add}

Register an email domain for a project with the platform credential.

```
void platform email domain-add <domain> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |
| `--project <value>`          | Project id or slug                                                                  |
| `--token-stdin`              | Read a scoped Cloudflare API token from stdin                                       |
| `--outbound-only`            | Send only; leave the MX records and inbound mail with the current provider          |

#### `void platform email domain-status` {#void-platform-email-domain-status}

Inspect an email domain's setup, credential and relay.

```
void platform email domain-status <domain> [--connection <slug-or-url>] [--json]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |

#### `void platform email domain-sync` {#void-platform-email-domain-sync}

Reconcile an email domain with its Cloudflare setup.

```
void platform email domain-sync <domain> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform email domain-rotate-secret` {#void-platform-email-domain-rotate-secret}

Rotate an email domain's ingress secret.

```
void platform email domain-rotate-secret <domain> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform email domain-remove` {#void-platform-email-domain-remove}

Remove an email domain and its Cloudflare setup.

```
void platform email domain-remove <domain> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |
| `--token-stdin`              | Read a replacement Cloudflare token for blocked project cleanup from stdin          |

#### `void platform worker list` {#void-platform-worker-list}

List hosted platform workers.

```
void platform worker list [options]
```

| Option                                | Description                                                                         |
| ------------------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>`          | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                              | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--limit <number>`                    | Maximum 100 records per page                                                        |
| `--page <number>`                     | One-based page number                                                               |
| `--environment <production\|staging>` | production or staging                                                               |

#### `void platform worker show` {#void-platform-worker-show}

Inspect hosted worker versions.

```
void platform worker show <id> [--connection <slug-or-url>] [--json] [--environment <production|staging>]
```

| Option                                | Description                                                                         |
| ------------------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>`          | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                              | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--environment <production\|staging>` | production or staging                                                               |

#### `void platform worker rollback` {#void-platform-worker-rollback}

Roll back a hosted worker to a version.

```
void platform worker rollback <id> <versionId> [options]
```

| Option                                | Description                                                                         |
| ------------------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>`          | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                              | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                              | Validate and preview without changing anything                                      |
| `--yes`                               | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`                 | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |
| `--environment <production\|staging>` | production or staging                                                               |

#### `void platform worker rollback-all` {#void-platform-worker-rollback-all}

Roll back all hosted workers to their previous versions.

```
void platform worker rollback-all [options]
```

| Option                                | Description                                                                         |
| ------------------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>`          | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                              | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                              | Validate and preview without changing anything                                      |
| `--yes`                               | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`                 | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |
| `--environment <production\|staging>` | production or staging                                                               |

#### `void platform worker events` {#void-platform-worker-events}

List hosted worker events or inspect a batch.

```
void platform worker events [batchId] [options]
```

| Option                                | Description                                                                         |
| ------------------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>`          | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                              | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--limit <number>`                    | Maximum 100 records per page                                                        |
| `--page <number>`                     | One-based page number                                                               |
| `--environment <production\|staging>` | production or staging                                                               |

#### `void platform config auth` {#void-platform-config-auth}

Manage login methods and independent platform protection. Without a command, opens interactive configuration.

```
void platform config auth [--connection <slug-or-url>] [--json]
void platform config auth [command]
```

| Option                       | Description                  |
| ---------------------------- | ---------------------------- |
| `--connection <slug-or-url>` | Select a registered platform |
| `--json`                     | Print structured output      |

#### `void platform config auth list` {#void-platform-config-auth-list}

List configured login methods and platform protection.

```
void platform config auth list [--connection <slug-or-url>] [--json]
```

| Option                       | Description                  |
| ---------------------------- | ---------------------------- |
| `--connection <slug-or-url>` | Select a registered platform |
| `--json`                     | Print structured output      |

#### `void platform config auth show` {#void-platform-config-auth-show}

Inspect a login method without displaying secrets.

```
void platform config auth show <id> [--connection <slug-or-url>] [--json]
```

| Option                       | Description                  |
| ---------------------------- | ---------------------------- |
| `--connection <slug-or-url>` | Select a registered platform |
| `--json`                     | Print structured output      |

#### `void platform config auth initialize` {#void-platform-config-auth-initialize}

Import existing login settings before first configuration.

```
void platform config auth initialize [options]
```

| Option                       | Description                   |
| ---------------------------- | ----------------------------- |
| `--connection <slug-or-url>` | Select a registered platform  |
| `--plan`                     | Validate and preview a change |
| `--yes`                      | Apply without prompting       |
| `--json`                     | Print structured output       |

#### `void platform config auth add` {#void-platform-config-auth-add}

Configure a new login method: github, google, oidc, or cloudflare-access.

```
void platform config auth add <kind> [options]
```

| Option                       | Description                                         |
| ---------------------------- | --------------------------------------------------- |
| `--connection <slug-or-url>` | Select a registered platform                        |
| `--id <id>`                  | Name a new OIDC or Access connection                |
| `--file <path>`              | Read nonsecret configuration from JSON              |
| `--client-secret-env <name>` | Read the client secret from an environment variable |
| `--plan`                     | Validate and preview a change                       |
| `--yes`                      | Apply without prompting                             |
| `--json`                     | Print structured output                             |

#### `void platform config auth configure` {#void-platform-config-auth-configure}

Stage an update to a login method.

```
void platform config auth configure <id> [options]
```

| Option                       | Description                                         |
| ---------------------------- | --------------------------------------------------- |
| `--connection <slug-or-url>` | Select a registered platform                        |
| `--file <path>`              | Read nonsecret configuration from JSON              |
| `--client-secret-env <name>` | Read the client secret from an environment variable |
| `--plan`                     | Validate and preview a change                       |
| `--yes`                      | Apply without prompting                             |
| `--json`                     | Print structured output                             |

#### `void platform config auth test` {#void-platform-config-auth-test}

Verify a login configuration in the browser.

```
void platform config auth test <id> [options]
```

| Option                       | Description                   |
| ---------------------------- | ----------------------------- |
| `--connection <slug-or-url>` | Select a registered platform  |
| `--plan`                     | Validate and preview a change |
| `--yes`                      | Apply without prompting       |
| `--json`                     | Print structured output       |

#### `void platform config auth enable` {#void-platform-config-auth-enable}

Enable a successfully tested configuration.

```
void platform config auth enable <id> [options]
```

| Option                       | Description                   |
| ---------------------------- | ----------------------------- |
| `--connection <slug-or-url>` | Select a registered platform  |
| `--test-id <id>`             | Use a completed test          |
| `--plan`                     | Validate and preview a change |
| `--yes`                      | Apply without prompting       |
| `--json`                     | Print structured output       |

#### `void platform config auth disable` {#void-platform-config-auth-disable}

Disable a method and revoke its human sessions.

```
void platform config auth disable <id> [options]
```

| Option                       | Description                   |
| ---------------------------- | ----------------------------- |
| `--connection <slug-or-url>` | Select a registered platform  |
| `--plan`                     | Validate and preview a change |
| `--yes`                      | Apply without prompting       |
| `--json`                     | Print structured output       |

#### `void platform config auth link` {#void-platform-config-auth-link}

Explicitly link a tested identity to your account.

```
void platform config auth link <id> [options]
```

| Option                       | Description                   |
| ---------------------------- | ----------------------------- |
| `--connection <slug-or-url>` | Select a registered platform  |
| `--test-id <id>`             | Use a completed test          |
| `--plan`                     | Validate and preview a change |
| `--yes`                      | Apply without prompting       |
| `--json`                     | Print structured output       |

#### `void platform config auth admission` {#void-platform-config-auth-admission}

Choose invited, company-approved, or public signup.

```
void platform config auth admission [options]
```

| Option                       | Description                            |
| ---------------------------- | -------------------------------------- |
| `--connection <slug-or-url>` | Select a registered platform           |
| `--file <path>`              | Read nonsecret configuration from JSON |
| `--plan`                     | Validate and preview a change          |
| `--yes`                      | Apply without prompting                |
| `--json`                     | Print structured output                |

#### `void platform config auth session` {#void-platform-config-auth-session}

Set how long new login sessions last, such as 7d or 12h.

```
void platform config auth session --lifetime <duration> [options]
```

| Option                       | Description                                    |
| ---------------------------- | ---------------------------------------------- |
| `--connection <slug-or-url>` | Select a registered platform                   |
| `--lifetime <duration>`      | Minutes, hours or days, such as 30m, 12h or 7d |
| `--plan`                     | Validate and preview a change                  |
| `--yes`                      | Apply without prompting                        |
| `--json`                     | Print structured output                        |

#### `void platform config auth protection enable` {#void-platform-config-auth-protection-enable}

Create or connect Access protection and revoke human sessions.

```
void platform config auth protection enable [options]
```

| Option                       | Description                                                   |
| ---------------------------- | ------------------------------------------------------------- |
| `--connection <slug-or-url>` | Select a registered platform                                  |
| `--installation <id>`        | Select recovery authority for protection or provider recovery |
| `--file <path>`              | Read the Access application configuration from JSON           |
| `--plan`                     | Validate and preview a change                                 |
| `--yes`                      | Apply without prompting                                       |
| `--json`                     | Print structured output                                       |

#### `void platform config auth protection disable` {#void-platform-config-auth-protection-disable}

Remove Access protection, keep its applications, and revoke human sessions.

```
void platform config auth protection disable [options]
```

| Option                       | Description                                                   |
| ---------------------------- | ------------------------------------------------------------- |
| `--connection <slug-or-url>` | Select a registered platform                                  |
| `--installation <id>`        | Select recovery authority for protection or provider recovery |
| `--plan`                     | Validate and preview a change                                 |
| `--yes`                      | Apply without prompting                                       |
| `--json`                     | Print structured output                                       |

#### `void platform config auth protection show` {#void-platform-config-auth-protection-show}

Print the live protection settings as JSON.

```
void platform config auth protection show [--connection <slug-or-url>] [--json]
```

| Option                       | Description                  |
| ---------------------------- | ---------------------------- |
| `--connection <slug-or-url>` | Select a registered platform |
| `--json`                     | Print structured output      |

#### `void platform config auth recover` {#void-platform-config-auth-recover}

Recover an existing administrator using installation authority.

```
void platform config auth recover <id> [options]
```

| Option                       | Description                                                   |
| ---------------------------- | ------------------------------------------------------------- |
| `--connection <slug-or-url>` | Select a registered platform                                  |
| `--installation <id>`        | Select recovery authority for protection or provider recovery |
| `--file <path>`              | Read nonsecret configuration from JSON                        |
| `--client-secret-env <name>` | Read the client secret from an environment variable           |
| `--plan`                     | Validate and preview a change                                 |
| `--yes`                      | Apply without prompting                                       |
| `--json`                     | Print structured output                                       |

#### `void platform config plans` {#void-platform-config-plans}

Manage plans and limits. Without a command, opens interactive configuration.

```
void platform config plans [--connection <slug-or-url>] [--json]
void platform config plans [command]
```

| Option                       | Description                  |
| ---------------------------- | ---------------------------- |
| `--connection <slug-or-url>` | Select a registered platform |
| `--json`                     | Print structured output      |

#### `void platform config plans show` {#void-platform-config-plans-show}

Show the catalog or one plan and its account count.

```
void platform config plans show [id] [--connection <slug-or-url>] [--json]
```

| Option                       | Description                  |
| ---------------------------- | ---------------------------- |
| `--connection <slug-or-url>` | Select a registered platform |
| `--json`                     | Print structured output      |

#### `void platform config plans add` {#void-platform-config-plans-add}

Copy an existing plan with a new stable ID.

```
void platform config plans add <id> [options]
```

| Option                                | Description                                                                       |
| ------------------------------------- | --------------------------------------------------------------------------------- |
| `--connection <slug-or-url>`          | Select a registered platform                                                      |
| `--copy <id>`                         | Copy this plan when adding a new one                                              |
| `--name <name>`                       | Set the display name when adding or editing                                       |
| `--file <path>`                       | Read plan settings, partial limits, aiLogging, and securityCap from JSON          |
| `--security-cap <usd\|none\|inherit>` | Monthly security scan cap for each project on the plan (inherit = policy default) |
| `--plan`                              | Preview the change and affected accounts                                          |
| `--yes`                               | Apply without prompting                                                           |
| `--json`                              | Print structured output                                                           |

#### `void platform config plans set` {#void-platform-config-plans-set}

Edit a plan name, limits, build size, AI Gateway logging default, or security scan cap.

```
void platform config plans set <id> [options]
```

| Option                                | Description                                                                       |
| ------------------------------------- | --------------------------------------------------------------------------------- |
| `--connection <slug-or-url>`          | Select a registered platform                                                      |
| `--name <name>`                       | Set the display name when adding or editing                                       |
| `--file <path>`                       | Read plan settings, partial limits, aiLogging, and securityCap from JSON          |
| `--security-cap <usd\|none\|inherit>` | Monthly security scan cap for each project on the plan (inherit = policy default) |
| `--plan`                              | Preview the change and affected accounts                                          |
| `--yes`                               | Apply without prompting                                                           |
| `--json`                              | Print structured output                                                           |

#### `void platform config plans reset` {#void-platform-config-plans-reset}

Restore a built-in plan’s original limits and build size.

```
void platform config plans reset <id> [options]
```

| Option                       | Description                              |
| ---------------------------- | ---------------------------------------- |
| `--connection <slug-or-url>` | Select a registered platform             |
| `--plan`                     | Preview the change and affected accounts |
| `--yes`                      | Apply without prompting                  |
| `--json`                     | Print structured output                  |

#### `void platform config plans archive` {#void-platform-config-plans-archive}

Keep current accounts while stopping new assignments.

```
void platform config plans archive <id> [options]
```

| Option                       | Description                              |
| ---------------------------- | ---------------------------------------- |
| `--connection <slug-or-url>` | Select a registered platform             |
| `--plan`                     | Preview the change and affected accounts |
| `--yes`                      | Apply without prompting                  |
| `--json`                     | Print structured output                  |

#### `void platform config plans restore` {#void-platform-config-plans-restore}

Allow assignments to an archived plan again.

```
void platform config plans restore <id> [options]
```

| Option                       | Description                              |
| ---------------------------- | ---------------------------------------- |
| `--connection <slug-or-url>` | Select a registered platform             |
| `--plan`                     | Preview the change and affected accounts |
| `--yes`                      | Apply without prompting                  |
| `--json`                     | Print structured output                  |

#### `void platform config plans remove` {#void-platform-config-plans-remove}

Remove an unused plan or move its accounts to a replacement.

```
void platform config plans remove <id> [options]
```

| Option                       | Description                                          |
| ---------------------------- | ---------------------------------------------------- |
| `--connection <slug-or-url>` | Select a registered platform                         |
| `--replacement <id>`         | Move accounts and any default before removing a plan |
| `--plan`                     | Preview the change and affected accounts             |
| `--yes`                      | Apply without prompting                              |
| `--json`                     | Print structured output                              |

#### `void platform config plans default` {#void-platform-config-plans-default}

Choose the plan new accounts receive.

```
void platform config plans default <id> [options]
```

| Option                       | Description                              |
| ---------------------------- | ---------------------------------------- |
| `--connection <slug-or-url>` | Select a registered platform             |
| `--plan`                     | Preview the change and affected accounts |
| `--yes`                      | Apply without prompting                  |
| `--json`                     | Print structured output                  |

#### `void platform config plans sync` {#void-platform-config-plans-sync}

Continue pending account limit and AI logging updates.

```
void platform config plans sync [options]
```

| Option                       | Description                              |
| ---------------------------- | ---------------------------------------- |
| `--connection <slug-or-url>` | Select a registered platform             |
| `--plan`                     | Preview the change and affected accounts |
| `--yes`                      | Apply without prompting                  |
| `--json`                     | Print structured output                  |

#### `void platform list` {#void-platform-list}

List installed and connected platforms.

```
void platform list
```

#### `void platform use` {#void-platform-use}

Select the default Void platform by installation slug, name, saved ID, or API URL.

```
void platform use [id]
```

#### `void platform status` {#void-platform-status}

Inspect a platform, its health and its optional features.

```
void platform status [id] [--check] [--json]
```

| Option    | Description                                                                                             |
| --------- | ------------------------------------------------------------------------------------------------------- |
| `--check` | Also check the saved installation in Cloudflare, such as signup grants that still name GitHub usernames |
| `--json`  | Print structured output                                                                                 |

#### `void platform discover` {#void-platform-discover}

Recover owned platform installations from Cloudflare.

```
void platform discover [--account <id>] [--installation <id-or-name>]
```

| Option                        | Description                                         |
| ----------------------------- | --------------------------------------------------- |
| `--account <id>`              | Cloudflare account id                               |
| `--installation <id-or-name>` | Recover only one installation from a shared account |

#### `void platform domain` {#void-platform-domain}

Add an application domain while keeping existing workers.dev URLs, or assign a separate domain to a project. Without a command, asks for the application domain.

```
void platform domain
void platform domain [command]
```

#### `void platform domain set` {#void-platform-domain-set}

Set up DNS and verify HTTPS before making an application domain canonical. Rerun to resume.

```
void platform domain set <domain> [options]
```

| Option                | Description                                                  |
| --------------------- | ------------------------------------------------------------ |
| `--installation <id>` | Choose an installed platform; otherwise select interactively |
| `--zone <domain>`     | Containing Cloudflare zone; detected when it already exists  |
| `--dedicated-zone`    | Add catch-all routes for a zone dedicated to this platform   |
| `--plan`              | Preview without making changes                               |
| `--yes`               | Apply without an interactive confirmation                    |

#### `void platform domain add` {#void-platform-domain-add}

Serve a project and its subdomains on a separate domain. Shows the changes first. To continue an unfinished setup, check the changes with --plan, then run it again.

```
void platform domain add <domain> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--project <name>`           | The project to assign the domain to (required)                                      |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform domain remove` {#void-platform-domain-remove}

Stop serving a project on its separate domain, then delete the DNS records and Workers routes. The domain stays in the Cloudflare account.

```
void platform domain remove <domain> [options]
```

| Option                       | Description                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `--connection <slug-or-url>` | Choose a registered connection; otherwise use VOID_API_URL or the active connection |
| `--json`                     | Write structured JSON to stdout (JSON Lines while following logs)                   |
| `--plan`                     | Validate and preview without changing anything                                      |
| `--yes`                      | Apply after preview without prompting; required in unattended scripts               |
| `--timeout <seconds>`        | Mutation deadline (default 300 seconds; maximum 3600 seconds)                       |

#### `void platform install` {#void-platform-install}

Install or resume a Void platform with a domain, or workers.dev for testing.

```
void platform install [options]
```

| Option                                    | Description                                                                                                                                             |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--auth-config <path>`                    | Read login methods and signup policy from nonsecret JSON with environment secret references                                                             |
| `--login-methods <methods>`               | Comma-separated github, google, oidc, or cloudflare-access login methods                                                                                |
| `--access-protection`                     | Protect platform UI and APIs with Cloudflare Access                                                                                                     |
| `--no-access-protection`                  | Skip Cloudflare Access protection                                                                                                                       |
| `--app-access <public\|platform\|custom>` | Choose public apps, reuse platform Access, or select separate app policies                                                                              |
| `--hyperdrive <create\|id>`               | Create Hyperdrive or use the specified existing configuration                                                                                           |
| `--name <slug>`                           | Installation name                                                                                                                                       |
| `--workers-dev`                           | Use workers.dev for testing. Add a domain later.                                                                                                        |
| `--display-name <name>`                   | Human-readable platform name                                                                                                                            |
| `--account <id>`                          | Cloudflare account id                                                                                                                                   |
| `--application-domain <domain>`           | Base domain for applications                                                                                                                            |
| `--zone <domain>`                         | Cloudflare zone containing the app domain                                                                                                               |
| `--dedicated-zone`                        | Allow zone-wide application catch-all routes                                                                                                            |
| `--no-dedicated-zone`                     | Skip zone-wide application catch-all routes                                                                                                             |
| `--custom-domains`                        | Let projects use their own domains. Not available with --workers-dev                                                                                    |
| `--security-audits`                       | Allow security audits. Needs Cloudflare Containers and Workers AI; it turns nothing on until an administrator sets a scan mode                          |
| `--images`                                | Let projects bind Cloudflare Images, metered by plan                                                                                                    |
| `--artifacts`                             | Give each project its own Cloudflare Artifacts namespace. Needs Account → Artifacts → Write on the runtime token                                        |
| `--ai-search`                             | Let up to 100 projects bind Cloudflare AI Search, unmetered. Needs Account → AI Search → Write on the runtime token                                     |
| `--analytics-engine`                      | Let projects write to Analytics Engine datasets of their own, unmetered                                                                                 |
| `--media`                                 | Let projects bind Cloudflare Media Transformations, unmetered                                                                                           |
| `--web-search`                            | Let projects search the web through the platform AI Gateway, unmetered                                                                                  |
| `--dynamic-workers`                       | Let projects load code as Dynamic Workers, unmetered                                                                                                    |
| `--vectorize`                             | Give projects Vectorize indexes of their own, unmetered. Needs Account → Vectorize → Write on the runtime token                                         |
| `--pipelines`                             | Let up to 20 projects send events to files in their own storage with Basin Pipelines, unmetered. Needs Account → Pipelines → Write on the runtime token |
| `--control-plane-domain <domain>`         | Optional API hostname                                                                                                                                   |
| `--no-control-plane-domain`               | Use the default workers.dev API hostname                                                                                                                |
| `--dashboard-url <origin>`                | HTTPS origin of a separately deployed dashboard                                                                                                         |
| `--plan`                                  | Print the exact plan without changing Cloudflare                                                                                                        |
| `--resume`                                | Resume the matching local installation                                                                                                                  |
| `--runtime <path>`                        | Deploy an integrity-checked runtime directory instead of the package                                                                                    |
| `--runtime-logs <full\|minimal>`          | minimal keeps request URLs, console and exception messages out of runtime logs                                                                          |
| `--yes`                                   | Acknowledge changes without an interactive prompt                                                                                                       |
| `--storage-location <hint\|automatic>`    | Default R2 location hint for new project buckets (apac, eeur, enam, weur, wnam, oc)                                                                     |

#### `void platform upgrade` {#void-platform-upgrade}

Upgrade an installed platform without deleting resources.

```
void platform upgrade [id] [options]
```

| Option                                 | Description                                                                                                                                 |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `--plan`                               | Print the exact plan without making changes                                                                                                 |
| `--runtime <path>`                     | Deploy an integrity-checked runtime directory instead of the package                                                                        |
| `--dashboard-url <origin>`             | Configure a separately deployed dashboard; omission keeps its saved origin                                                                  |
| `--custom-domains`                     | Turn on project custom domains; omission keeps the saved setting                                                                            |
| `--security-audits`                    | Allow security audits (needs Containers and Workers AI); omission keeps the saved setting                                                   |
| `--images`                             | Let projects bind Cloudflare Images; omission keeps the saved setting                                                                       |
| `--artifacts`                          | Give each project its own Cloudflare Artifacts namespace; omission keeps the saved setting                                                  |
| `--ai-search`                          | Let up to 100 projects bind Cloudflare AI Search, unmetered; omission keeps the saved setting                                               |
| `--analytics-engine`                   | Let projects write to Analytics Engine datasets of their own; omission keeps the saved setting                                              |
| `--media`                              | Let projects bind Cloudflare Media Transformations; omission keeps the saved setting                                                        |
| `--web-search`                         | Let projects search the web through the platform AI Gateway; omission keeps the saved setting                                               |
| `--dynamic-workers`                    | Let projects load code as Dynamic Workers; omission keeps the saved setting                                                                 |
| `--vectorize`                          | Give projects Vectorize indexes of their own; omission keeps the saved setting                                                              |
| `--pipelines`                          | Let up to 20 projects send events to files in their own storage with Basin Pipelines; omission keeps the saved setting                      |
| `--control-plane-domain <hostname>`    | Use the first Custom Domain attached to the API Worker as its login and API origin                                                          |
| `--runtime-logs <full\|minimal>`       | minimal keeps request URLs, console and exception messages out of runtime logs; omission keeps the saved setting                            |
| `--bindings <file>`                    | Replace the approved project binding catalog from a JSON file. Use [] to remove all resources.                                              |
| `--outbound <on\|off>`                 | Send project fetch() subrequests through the outbound network policy and turn off Sandbox internet access; omission keeps the saved setting |
| `--outbound-deny <list>`               | Comma-separated hostnames, IP addresses and CIDR ranges the policy refuses; turns the policy on, "" clears the list                         |
| `--storage-location <hint\|automatic>` | Default R2 location hint for new project buckets; automatic clears it, omission keeps it                                                    |
| `--yes`                                | Acknowledge non-interactive Cloudflare changes                                                                                              |

#### `void platform rollback` {#void-platform-rollback}

Restore a compatible earlier runtime without reversing database migrations. If apps on the platform use Sandboxes, first read
https://void.cloud/guide/platform/installation/maintenance#sandboxes

```
void platform rollback [id] --runtime <earlier-path> [options]
```

| Option                  | Description                                                         |
| ----------------------- | ------------------------------------------------------------------- |
| `--runtime <path>`      | Earlier compatible runtime to restore                               |
| `--from-runtime <path>` | Current installed runtime when it differs from the packaged runtime |
| `--plan`                | Print the exact plan without making changes                         |
| `--yes`                 | Acknowledge non-interactive Cloudflare changes                      |

#### `void platform repair` {#void-platform-repair}

Reconcile drift using the installation ownership manifest, or change the login settings while first administrator setup is pending.

```
void platform repair [id] [options]
```

| Option                     | Description                                                                                                            |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `--plan`                   | Print the exact plan without making changes                                                                            |
| `--runtime <path>`         | Deploy an integrity-checked runtime directory instead of the package                                                   |
| `--dashboard-url <origin>` | Configure a separately deployed dashboard; omission keeps its saved origin                                             |
| `--custom-domains`         | Turn on project custom domains; omission keeps the saved setting                                                       |
| `--security-audits`        | Allow security audits (needs Containers and Workers AI); omission keeps the saved setting                              |
| `--images`                 | Let projects bind Cloudflare Images; omission keeps the saved setting                                                  |
| `--artifacts`              | Give each project its own Cloudflare Artifacts namespace; omission keeps the saved setting                             |
| `--ai-search`              | Let up to 100 projects bind Cloudflare AI Search, unmetered; omission keeps the saved setting                          |
| `--analytics-engine`       | Let projects write to Analytics Engine datasets of their own; omission keeps the saved setting                         |
| `--media`                  | Let projects bind Cloudflare Media Transformations; omission keeps the saved setting                                   |
| `--web-search`             | Let projects search the web through the platform AI Gateway; omission keeps the saved setting                          |
| `--dynamic-workers`        | Let projects load code as Dynamic Workers; omission keeps the saved setting                                            |
| `--vectorize`              | Give projects Vectorize indexes of their own; omission keeps the saved setting                                         |
| `--pipelines`              | Let up to 20 projects send events to files in their own storage with Basin Pipelines; omission keeps the saved setting |
| `--auth-config <path>`     | While first administrator setup is pending, replace its login settings (install file format)                           |
| `--yes`                    | Acknowledge non-interactive Cloudflare changes                                                                         |

#### `void platform disable` {#void-platform-disable}

Disable platform traffic without deleting data.

```
void platform disable [id] [--plan] [--yes]
```

| Option   | Description                                    |
| -------- | ---------------------------------------------- |
| `--plan` | Print the exact plan without making changes    |
| `--yes`  | Acknowledge non-interactive Cloudflare changes |

#### `void platform enable` {#void-platform-enable}

Restore configured traffic for a disabled platform.

```
void platform enable [id] [--plan] [--runtime <path>] [--yes]
```

| Option             | Description                                                          |
| ------------------ | -------------------------------------------------------------------- |
| `--plan`           | Print the exact plan without making changes                          |
| `--runtime <path>` | Deploy an integrity-checked runtime directory instead of the package |
| `--yes`            | Acknowledge non-interactive Cloudflare changes                       |

#### `void platform uninstall` {#void-platform-uninstall}

Safely remove installer-owned platform resources.

```
void platform uninstall [id] [options]
```

| Option              | Description                                                                                                            |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `--plan`            | Print the exact deletion and retention plan                                                                            |
| `--yes`             | Acknowledge changes without an interactive prompt                                                                      |
| `--purge-data`      | Delete installer-owned data even when it contains apps                                                                 |
| `--purge-resources` | Delete every resource the installation created (includes --purge-data); keeps zones, adopted resources, and PostgreSQL |

### `void cloudflare` {#void-cloudflare}

Manage Cloudflare authentication used by Void.

#### `void cloudflare login` {#void-cloudflare-login}

Sign in again or switch Cloudflare users with browser OAuth.

```
void cloudflare login
```

#### `void cloudflare status` {#void-cloudflare-status}

Show Cloudflare identity, authentication, accessible accounts, and the pinned deployment account.

```
void cloudflare status
```

#### `void cloudflare logout` {#void-cloudflare-logout}

Remove the local browser session.

```
void cloudflare logout
```

### `void project` {#void-project}

Manage Void projects and deployments.

#### `void project status` {#void-project-status}

Show deployments for a project.

```
void project status [name]
```

#### `void project link` {#void-project-link}

Link this directory to a Void project.

```
void project link [name]
```

#### `void project list` {#void-project-list}

List your projects.

```
void project list
```

#### `void project token create` {#void-project-token-create}

Create a token that can only deploy, or only set secrets.

```
void project token create [options]
```

| Option                | Description                                |
| --------------------- | ------------------------------------------ |
| `--project <name>`    | Project name override                      |
| `--name <label>`      | Token label                                |
| `--secrets`           | The token can only set secrets, not deploy |
| `--expires-in <days>` | Expiry from 1 to 90 days (default: 30)     |
| `--json`              | Print machine-readable output              |

#### `void project token list` {#void-project-token-list}

List project tokens and what each can do.

```
void project token list [--project <name>] [--json]
```

| Option             | Description                   |
| ------------------ | ----------------------------- |
| `--project <name>` | Project name override         |
| `--json`           | Print machine-readable output |

#### `void project token renew` {#void-project-token-renew}

Replace a token with a new one; the old one stops working.

```
void project token renew <credential-id> [--project <name>] [--expires-in <days>] [--json]
```

| Option                | Description                            |
| --------------------- | -------------------------------------- |
| `--project <name>`    | Project name override                  |
| `--expires-in <days>` | Expiry from 1 to 90 days (default: 30) |
| `--json`              | Print machine-readable output          |

#### `void project token revoke` {#void-project-token-revoke}

Revoke a token now.

```
void project token revoke <credential-id> [--project <name>] [--json]
```

| Option             | Description                   |
| ------------------ | ----------------------------- |
| `--project <name>` | Project name override         |
| `--json`           | Print machine-readable output |

#### `void project team list` {#void-project-team-list}

List project members and roles.

```
void project team list [--project <name>]
```

| Option             | Description           |
| ------------------ | --------------------- |
| `--project <name>` | Project name override |

#### `void project team invite` {#void-project-team-invite}

Invite an existing Void platform user by registered email address.

```
void project team invite <email> --role <role> [--project <name>]
```

| Option             | Description                    |
| ------------------ | ------------------------------ |
| `--role <role>`    | reader, collaborator, or admin |
| `--project <name>` | Project name override          |

#### `void project team invitations` {#void-project-team-invitations}

List invitations sent for a project.

```
void project team invitations [--project <name>]
```

| Option             | Description           |
| ------------------ | --------------------- |
| `--project <name>` | Project name override |

#### `void project team role` {#void-project-team-role}

Change a member's role to reader, collaborator, or admin.

```
void project team role <user-id> <role> [--project <name>]
```

| Option             | Description           |
| ------------------ | --------------------- |
| `--project <name>` | Project name override |

#### `void project team remove` {#void-project-team-remove}

Remove a member from the project.

```
void project team remove <user-id> [--project <name>]
```

| Option             | Description           |
| ------------------ | --------------------- |
| `--project <name>` | Project name override |

#### `void project team revoke` {#void-project-team-revoke}

Revoke a pending project invitation.

```
void project team revoke <invitation-id> [--project <name>]
```

| Option             | Description           |
| ------------------ | --------------------- |
| `--project <name>` | Project name override |

#### `void project team leave` {#void-project-team-leave}

Leave a shared project.

```
void project team leave [--project <name>]
```

| Option             | Description           |
| ------------------ | --------------------- |
| `--project <name>` | Project name override |

#### `void project team pending` {#void-project-team-pending}

List invitations on the active platform connection (VOID_API_URL overrides it).

```
void project team pending
```

#### `void project team accept` {#void-project-team-accept}

Accept your invitation on the active platform connection, preserving project links.

```
void project team accept <invitation-id>
```

#### `void project team decline` {#void-project-team-decline}

Decline your invitation on the active platform connection (VOID_API_URL overrides it).

```
void project team decline <invitation-id>
```

#### `void project zero-trust status` {#void-project-zero-trust-status}

Show desired and effective Zero Trust protection and any open public request.

```
void project zero-trust status [--project <name>] [--json]
```

| Option             | Description                   |
| ------------------ | ----------------------------- |
| `--project <name>` | Project name override         |
| `--json`           | Print machine-readable output |

#### `void project zero-trust protect` {#void-project-zero-trust-protect}

Protect the project with the platform Access policy.

```
void project zero-trust protect [--project <name>] [--json]
```

| Option             | Description                   |
| ------------------ | ----------------------------- |
| `--project <name>` | Project name override         |
| `--json`           | Print machine-readable output |

#### `void project zero-trust public` {#void-project-zero-trust-public}

Make the project public with a managed Access bypass. When the platform scans projects before they go public, the project stays protected until the scan passes.

```
void project zero-trust public [--project <name>] [--json]
```

| Option             | Description                   |
| ------------------ | ----------------------------- |
| `--project <name>` | Project name override         |
| `--json`           | Print machine-readable output |

#### `void project zero-trust bypass` {#void-project-zero-trust-bypass}

Skip the security scan for the open public request and make the project public. Not allowed while urgent findings are open. Platform admins are emailed with your reason, and the bypass is recorded.

```
void project zero-trust bypass --reason "<text>" [--yes] [options]
```

| Option             | Description                                 |
| ------------------ | ------------------------------------------- |
| `--reason <text>`  | Why the scan is skipped (required)          |
| `--yes`            | Skip the confirmation prompt (needed in CI) |
| `--project <name>` | Project name override                       |
| `--json`           | Print machine-readable output               |

#### `void project zero-trust reconcile` {#void-project-zero-trust-reconcile}

Repair Cloudflare Access configuration drift for the project.

```
void project zero-trust reconcile [--project <name>] [--json]
```

| Option             | Description                   |
| ------------------ | ----------------------------- |
| `--project <name>` | Project name override         |
| `--json`           | Print machine-readable output |

#### `void project security status` {#void-project-security-status}

Show urgent findings, policy, model, budget and last scan.

```
void project security status [--project <name>] [--json]
```

| Option             | Description                   |
| ------------------ | ----------------------------- |
| `--project <name>` | Project name override         |
| `--json`           | Print machine-readable output |

#### `void project security list` {#void-project-security-list}

List findings.

```
void project security list [options]
```

| Option                   | Description                                                             |
| ------------------------ | ----------------------------------------------------------------------- |
| `--urgent`               | Only urgent findings                                                    |
| `--state <state>`        | open, resolved or all (default: open)                                   |
| `--severity <level>`     | critical, high, medium, low or informational                            |
| `--leads`                | Include leads that need a human look                                    |
| `--format <text\|sarif>` | sarif prints a SARIF 2.1.0 file for code scanning tools (default: text) |
| `--project <name>`       | Project name override                                                   |
| `--json`                 | Print machine-readable output                                           |

#### `void project security show` {#void-project-security-show}

Show one finding with its history.

```
void project security show <F-id> [--project <name>] [--json]
```

| Option             | Description                   |
| ------------------ | ----------------------------- |
| `--project <name>` | Project name override         |
| `--json`           | Print machine-readable output |

#### `void project security comment` {#void-project-security-comment}

Add a comment (collaborator or higher).

```
void project security comment <F-id> <text> [--project <name>] [--json]
```

| Option             | Description                   |
| ------------------ | ----------------------------- |
| `--project <name>` | Project name override         |
| `--json`           | Print machine-readable output |

#### `void project security resolve` {#void-project-security-resolve}

Resolve findings with --reason and --comment.

```
void project security resolve <F-id...> --reason <reason> --comment <text> [options]
```

| Option              | Description                                       |
| ------------------- | ------------------------------------------------- |
| `--reason <reason>` | fixed, false-positive or accepted-risk (required) |
| `--comment <text>`  | Why (required, up to 4,000 characters)            |
| `--project <name>`  | Project name override                             |
| `--json`            | Print machine-readable output                     |

#### `void project security reopen` {#void-project-security-reopen}

Reopen a resolved finding with --comment.

```
void project security reopen <F-id> --comment <text> [options]
```

| Option             | Description                            |
| ------------------ | -------------------------------------- |
| `--comment <text>` | Why (required, up to 4,000 characters) |
| `--project <name>` | Project name override                  |
| `--json`           | Print machine-readable output          |

#### `void project security severity` {#void-project-security-severity}

Set the severity of an open finding with --comment. Pass scan as the level to use the scan value again.

```
void project security severity <F-id> <level|scan> --comment <text> [options]
```

| Option             | Description                            |
| ------------------ | -------------------------------------- |
| `--comment <text>` | Why (required, up to 4,000 characters) |
| `--project <name>` | Project name override                  |
| `--json`           | Print machine-readable output          |

#### `void project security scans` {#void-project-security-scans}

Show scan history.

```
void project security scans [--limit <n>] [--project <name>] [--json]
```

| Option             | Description                   |
| ------------------ | ----------------------------- |
| `--limit <n>`      | How many scans, 1 to 100      |
| `--project <name>` | Project name override         |
| `--json`           | Print machine-readable output |

#### `void project security scan` {#void-project-security-scan}

Scan the live deployment, or its next part while it is reviewed in parts (asks first; it costs money).

```
void project security scan [options]
```

| Option             | Description                                              |
| ------------------ | -------------------------------------------------------- |
| `--yes`            | Start without the prompt                                 |
| `--client-assets`  | Also review client bundle sources from their source maps |
| `--project <name>` | Project name override                                    |
| `--json`           | Print machine-readable output                            |

#### `void project security check` {#void-project-security-check}

Scan the git-tracked code in this folder before you deploy (asks first; uploads it), or show an earlier check.

```
void project security check [check-id] [options]
```

| Option             | Description                         |
| ------------------ | ----------------------------------- |
| `--yes`            | Start without the prompt            |
| `--no-wait`        | Queue it and return without waiting |
| `--project <name>` | Project name override               |
| `--json`           | Print machine-readable output       |

#### `void project security model` {#void-project-security-model}

Show or set the scan model.

```
void project security model [id] [options]
```

| Option                     | Description                            |
| -------------------------- | -------------------------------------- |
| `--default`                | Use the platform default model         |
| `--accept-provider-notice` | Accept the third-party provider notice |
| `--project <name>`         | Project name override                  |
| `--json`                   | Print machine-readable output          |

#### `void project security budget` {#void-project-security-budget}

Show or set this project's monthly scan budget.

```
void project security budget [options]
```

| Option             | Description                   |
| ------------------ | ----------------------------- |
| `--usd <amount>`   | Monthly cap in dollars        |
| `--off`            | Clear this project's own cap  |
| `--project <name>` | Project name override         |
| `--json`           | Print machine-readable output |

#### `void project security open` {#void-project-security-open}

Open the read-only security page (link works for 15 minutes).

```
void project security open [--project <name>] [--json]
```

| Option             | Description                   |
| ------------------ | ----------------------------- |
| `--project <name>` | Project name override         |
| `--json`           | Print machine-readable output |

#### `void project durable-objects list` {#void-project-durable-objects-list}

List classes, show which are unused, and how many the project can have.

```
void project durable-objects list [--project <name>] [--json]
```

| Option             | Description                   |
| ------------------ | ----------------------------- |
| `--project <name>` | Project name override         |
| `--json`           | Print machine-readable output |

#### `void project durable-objects delete` {#void-project-durable-objects-delete}

Permanently delete a class the live deployment does not use, with all its data. Older deployments that use it can no longer be rolled back to. There is no undo.

```
void project durable-objects delete <class> [--yes] [--project <name>] [--json]
```

| Option             | Description                                 |
| ------------------ | ------------------------------------------- |
| `--yes`            | Skip the confirmation prompt (needed in CI) |
| `--project <name>` | Project name override                       |
| `--json`           | Print machine-readable output               |

#### `void project logs` {#void-project-logs}

Show runtime logs from the deployed project.

```
void project logs [options]
```

| Option              | Description                                                        |
| ------------------- | ------------------------------------------------------------------ |
| `--filter <text>`   | Substring search over log messages                                 |
| `--level <level>`   | Filter by level: error\|warn\|info\|log\|debug\|all (default: all) |
| `--range <range>`   | Time range to query (default: 1h)                                  |
| `--deployment <id>` | Limit logs to one deployment                                       |

#### `void project analytics` {#void-project-analytics}

Show page views for a project hosted on a Void platform: totals, a trend line, top pages, referrers, countries, devices, browsers, and AI & bots. `--by` instead lists views per path, user agent, or both. `on` and `off` start or stop collecting page views. For a direct Cloudflare deploy it reads your zone analytics instead: page loads only, no referrers, up to 30d, and only for custom domains and zone routes. There, `--traffic human` drops only bots Cloudflare verified from the top lists, and `bots` shows only those; the human count also leaves out bots Void recognizes by user agent.

```
void project analytics [options]
void project analytics [command]
```

| Option             | Description                                                           |
| ------------------ | --------------------------------------------------------------------- |
| `--range <range>`  | Time range: 24h\|7d\|30d\|90d (default: 7d; 90d is Void hosting only) |
| `--host <host>`    | Only count views of one of the project hosts                          |
| `--path <path>`    | Only count views of one page, such as /pricing                        |
| `--traffic <kind>` | Top lists count human\|bots\|all (default: human); totals show both   |
| `--by <columns>`   | List views per path\|ua\|path,ua instead of the report                |
| `--limit <n>`      | Rows of the --by list, 1-1000 (default: 100)                          |
| `--project <name>` | Project name override                                                 |
| `--json`           | Print machine-readable output                                         |

#### `void project analytics on` {#void-project-analytics-on}

Start collecting page views.

```
void project analytics on [--project <name>] [--json]
```

| Option             | Description                   |
| ------------------ | ----------------------------- |
| `--project <name>` | Project name override         |
| `--json`           | Print machine-readable output |

#### `void project analytics off` {#void-project-analytics-off}

Stop collecting page views.

```
void project analytics off [--project <name>] [--json]
```

| Option             | Description                   |
| ------------------ | ----------------------------- |
| `--project <name>` | Project name override         |
| `--json`           | Print machine-readable output |

#### `void project requests` {#void-project-requests}

Show recent requests, newest last: time, method, status, type, duration, host and path, and user agent. Surfaces 5xx that the edge router generated itself and requests to static/SPA projects that never invoke a worker — neither of which appears in `project logs`.

```
void project requests [options]
```

| Option              | Description                                                  |
| ------------------- | ------------------------------------------------------------ |
| `--status <filter>` | Filter by status: a class like 5xx or an exact code like 500 |
| `--range <range>`   | Time range to query (default: 1h, max 7d)                    |
| `--limit <n>`       | Show up to n of the newest requests, 1-500 (default: 200)    |
| `--json`            | Print the request rows as JSON                               |

#### `void project rollback` {#void-project-rollback}

Roll back to a previous deployment.

```
void project rollback [deployId] [--platform <cloudflare>]
```

| Option                    | Description                                                       |
| ------------------------- | ----------------------------------------------------------------- |
| `--platform <cloudflare>` | Roll back the Cloudflare Worker after a one-off Cloudflare deploy |

#### `void project preview delete` {#void-project-preview-delete}

Delete a Cloudflare Preview made with void deploy --preview, and all its deployments. Production is unchanged.

```
void project preview delete <name> [--platform <cloudflare>]
```

| Option                    | Description                                 |
| ------------------------- | ------------------------------------------- |
| `--platform <cloudflare>` | Delete it after a one-off Cloudflare deploy |

#### `void project cancel` {#void-project-cancel}

Cancel an active deployment.

```
void project cancel [deployId]
```

#### `void project delete` {#void-project-delete}

Delete a project and all its resources.

```
void project delete [name] [--force]
```

| Option        | Description                 |
| ------------- | --------------------------- |
| `--force, -f` | Delete without confirmation |

#### `void project purge-cache` {#void-project-purge-cache}

Purge all cached pages for a Void platform project.

```
void project purge-cache [--project <name>]
```

| Option             | Description           |
| ------------------ | --------------------- |
| `--project <name>` | Project name override |

### `void secret` {#void-secret}

Manage production secrets for Void projects.

#### `void secret list` {#void-secret-list}

List project secrets.

```
void secret list [--project <name>]
```

| Option             | Description           |
| ------------------ | --------------------- |
| `--project <name>` | Project name override |

#### `void secret put` {#void-secret-put}

Set a project secret.

```
void secret put <name> [--project <name>]
```

| Option             | Description           |
| ------------------ | --------------------- |
| `--project <name>` | Project name override |

#### `void secret delete` {#void-secret-delete}

Delete a project secret.

```
void secret delete <name> [--project <name>]
```

| Option             | Description           |
| ------------------ | --------------------- |
| `--project <name>` | Project name override |

#### `void secret sync` {#void-secret-sync}

Sync secrets from a dotenv file.

```
void secret sync <file> [--project <name>] [--yes]
```

| Option             | Description                                                   |
| ------------------ | ------------------------------------------------------------- |
| `--project <name>` | Project name override                                         |
| `--yes`            | Skip confirmation (required in CI and non-interactive shells) |

### `void flags` {#void-flags}

Manage feature flags on the saved deployment destination.

#### `void flags set` {#void-flags-set}

Set a boolean, string, number, or JSON flag default.

```
void flags set <key> <value> [--replace-definition]
```

| Option                 | Description                                                                              |
| ---------------------- | ---------------------------------------------------------------------------------------- |
| `--replace-definition` | Add a missing variation by replacing the full flag. Concurrent edits can be overwritten. |

### `void domain` {#void-domain}

Configure custom domains for Void projects.

#### `void domain add` {#void-domain-add}

Add a custom domain.

```
void domain add <hostname> [--project <name>]
```

| Option             | Description           |
| ------------------ | --------------------- |
| `--project <name>` | Project name override |

#### `void domain delete` {#void-domain-delete}

Remove a custom domain.

```
void domain delete <hostname> [--project <name>]
```

| Option             | Description           |
| ------------------ | --------------------- |
| `--project <name>` | Project name override |

#### `void domain list` {#void-domain-list}

List custom domains and status.

```
void domain list [--project <name>]
```

| Option             | Description           |
| ------------------ | --------------------- |
| `--project <name>` | Project name override |

#### `void domain status` {#void-domain-status}

Check domain verification status. Prints a rolled-up state with a one-line diagnostic.

```
void domain status <hostname> [--project <name>] [--verbose]
```

| Option             | Description                                    |
| ------------------ | ---------------------------------------------- |
| `--project <name>` | Project name override                          |
| `--verbose`        | Also print the raw multi-line status breakdown |

### `void email` {#void-email}

Inspect email activity, manage verified recipients, and send and receive at your own domain.

#### `void email usage` {#void-email-usage}

Show monthly outbound/inbound counts and quota.

```
void email usage [--project <name>]
```

| Option             | Description           |
| ------------------ | --------------------- |
| `--project <name>` | Project name override |

#### `void email logs` {#void-email-logs}

Show recent email delivery activity.

```
void email logs [--project <name>] [--limit <n>]
```

| Option             | Description                                 |
| ------------------ | ------------------------------------------- |
| `--project <name>` | Project name override                       |
| `--limit <n>`      | How many entries to show (positive integer) |

#### `void email destinations` {#void-email-destinations}

List verified recipient addresses.

```
void email destinations [--project <name>]
```

| Option             | Description           |
| ------------------ | --------------------- |
| `--project <name>` | Project name override |

#### `void email allow` {#void-email-allow}

Add a recipient and trigger a Cloudflare verification email.

```
void email allow <address> [--project <name>]
```

| Option             | Description           |
| ------------------ | --------------------- |
| `--project <name>` | Project name override |

#### `void email disallow` {#void-email-disallow}

Remove a recipient from the verified allowlist.

```
void email disallow <address> [--project <name>]
```

| Option             | Description           |
| ------------------ | --------------------- |
| `--project <name>` | Project name override |

#### `void email alias` {#void-email-alias}

Show the project address on the shared mail domain, or give it a shorter name. The alias is permanent; the slug address keeps working.

```
void email alias [name] [--project <name>] [--yes]
```

| Option             | Description                                         |
| ------------------ | --------------------------------------------------- |
| `--project <name>` | Project name override                               |
| `--yes`            | Set the alias without asking (it cannot be changed) |

#### `void email domain add` {#void-email-domain-add}

Register a Cloudflare zone apex you own for sending and receiving.

```
void email domain add <domain> [--project <name>]
```

| Option             | Description           |
| ------------------ | --------------------- |
| `--project <name>` | Project name override |

#### `void email domain status` {#void-email-domain-status}

Show inbound, outbound, management, and operation readiness.

```
void email domain status <domain> [--project <name>]
```

| Option             | Description           |
| ------------------ | --------------------- |
| `--project <name>` | Project name override |

#### `void email domain list` {#void-email-domain-list}

List registered email domains.

```
void email domain list [--project <name>]
```

| Option             | Description           |
| ------------------ | --------------------- |
| `--project <name>` | Project name override |

#### `void email domain sync` {#void-email-domain-sync}

Reconcile the zone connection and refresh readiness.

```
void email domain sync <domain> [--project <name>]
```

| Option             | Description           |
| ------------------ | --------------------- |
| `--project <name>` | Project name override |

#### `void email domain rotate-secret` {#void-email-domain-rotate-secret}

Rotate the shared zone ingress secret and verify the deployed generation.

```
void email domain rotate-secret <domain> [--project <name>]
```

| Option             | Description           |
| ------------------ | --------------------- |
| `--project <name>` | Project name override |

#### `void email domain remove` {#void-email-domain-remove}

Disable the domain assignment and reconcile shared resources.

```
void email domain remove <domain> [--project <name>]
```

| Option             | Description           |
| ------------------ | --------------------- |
| `--project <name>` | Project name override |

#### `void email status` {#void-email-status}

Show the email setup state and address map. Exit 1 when not ready.

```
void email status --platform cloudflare
```

| Option                          | Description                                                                         |
| ------------------------------- | ----------------------------------------------------------------------------------- |
| `--platform <cloudflare\|void>` | Your own Cloudflare account (required; on the Void platform use `void email usage`) |

#### `void email setup` {#void-email-setup}

Set up Email Sending on your own Cloudflare account, plus Email Routing when the app has email/ handlers. Save the binding, sender, and handler addresses in the Cloudflare config managed by Void. Asks once before changing the account.

```
void email setup --platform cloudflare
```

| Option                          | Description                                                              |
| ------------------------------- | ------------------------------------------------------------------------ |
| `--platform <cloudflare\|void>` | Your own Cloudflare account (required; the Void platform needs no setup) |

### `void github` {#void-github}

Connect a GitHub repository for automatic deploys.

#### `void github install` {#void-github-install}

Open the GitHub App install page in your browser.

```
void github install
```

#### `void github installations` {#void-github-installations}

List your GitHub App installations.

```
void github installations
```

#### `void github connect` {#void-github-connect}

Connect a repository to a project for automatic deploys.

```
void github connect [project] [options]
```

| Option                | Description                                                                                                                   |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `--project <name>`    | Project name (alias for positional)                                                                                           |
| `--installation <id>` | GitHub App installation ID                                                                                                    |
| `--repo <owner/repo>` | Repository full name (owner/repo)                                                                                             |
| `--branch <name>`     | Branch to deploy from (required in non-interactive mode)                                                                      |
| `--executor <type>`   | Build executor: container (default) \| github_actions; prompted interactively when omitted                                    |
| `--workflow <path>`   | Authorized deploy workflow file (default .github/workflows/void-deploy.yml); prompted interactively when using github_actions |

#### `void github update` {#void-github-update}

Update an existing connection's branch, build executor, or deploy workflow.

```
void github update [project] [options]
```

| Option              | Description                                                                                                    |
| ------------------- | -------------------------------------------------------------------------------------------------------------- |
| `--project <name>`  | Project name (alias for positional)                                                                            |
| `--branch <name>`   | New branch to deploy from                                                                                      |
| `--executor <type>` | New build executor: container \| github_actions; prompted interactively when omitted                           |
| `--workflow <path>` | New authorized deploy workflow file under .github/workflows/; prompted interactively when using github_actions |

#### `void github status` {#void-github-status}

Show a project's GitHub connection (repo, branch, executor, workflow).

```
void github status [project] [--project <name>]
```

| Option             | Description                         |
| ------------------ | ----------------------------------- |
| `--project <name>` | Project name (alias for positional) |

#### `void github disconnect` {#void-github-disconnect}

Disconnect a project from its GitHub repository.

```
void github disconnect [project] [--project <name>] [--yes]
```

| Option             | Description                                                       |
| ------------------ | ----------------------------------------------------------------- |
| `--project <name>` | Project name (alias for positional)                               |
| `--yes, -y`        | Skip the confirmation prompt (required in non-interactive shells) |

#### `void github link` {#void-github-link}

Link your GitHub account to Void.

```
void github link
```

#### `void github join` {#void-github-join}

Join your organization's shared GitHub App installations.

```
void github join
```

### `void build` {#void-build}

Inspect remote builds.

#### `void build logs` {#void-build-logs}

Stream, tail, or download logs for a build.

```
void build logs [build] [--follow] [--output <file>] [--project <slug>]
```

| Option                 | Description                                 |
| ---------------------- | ------------------------------------------- |
| `--follow, -f`         | Live-tail until the build finishes          |
| `--output <file>, -o`  | Write logs to a file instead of stdout      |
| `--project <slug>, -p` | Target project (else linked / VOID_PROJECT) |

### `void db` {#void-db}

Manage local and remote database state.

#### `void db push` {#void-db-push}

Push schema to the development database without migration files.

```
void db push
```

#### `void db generate` {#void-db-generate}

Generate SQL migrations from schema changes.

```
void db generate
```

#### `void db status` {#void-db-status}

Check migrations as deploy does, and show which are applied.

```
void db status
```

#### `void db reset` {#void-db-reset}

Reset local DB and re-run migrations.

```
void db reset [--yes]
```

| Option  | Description                                               |
| ------- | --------------------------------------------------------- |
| `--yes` | Skip the prompt for a non-local PostgreSQL/MySQL database |

#### `void db seed` {#void-db-seed}

Reset local DB, run migrations, and seed.

```
void db seed [--file <path>] [--yes]
```

| Option          | Description                                               |
| --------------- | --------------------------------------------------------- |
| `--file <path>` | Seed from a specific file                                 |
| `--yes`         | Skip the prompt for a non-local PostgreSQL/MySQL database |

#### `void db execute` {#void-db-execute}

Run SQL against the database (local by default; use --remote for the deployed database).

```
void db execute <sql>
void db execute --file <path>
```

| Option          | Description                                                                        |
| --------------- | ---------------------------------------------------------------------------------- |
| `--file <path>` | Run SQL from a file instead                                                        |
| `--remote`      | Run against the deployed database (D1 via proxy; PostgreSQL via direct connection) |
| `--yes`         | Skip the confirmation prompt for --remote                                          |
| `--json`        | Write each statement's results to stdout as JSON                                   |

#### `void db migrate` {#void-db-migrate}

Apply pending migrations.

```
void db migrate [--remote]
```

| Option     | Description                  |
| ---------- | ---------------------------- |
| `--remote` | Apply to the remote database |

#### `void db studio` {#void-db-studio}

Open Drizzle Studio against the database (local by default; use --remote for the deployed PostgreSQL or MySQL database).

```
void db studio [--remote]
```

| Option     | Description                                                            |
| ---------- | ---------------------------------------------------------------------- |
| `--remote` | Open Studio against the deployed PostgreSQL or MySQL database (not D1) |

#### `void db export` {#void-db-export}

Export local database as SQL.

```
void db export [options]
```

| Option            | Description                        |
| ----------------- | ---------------------------------- |
| `--output <path>` | Export to a specific file path     |
| `--no-data`       | Schema only (no INSERT statements) |
| `--no-schema`     | Data only (no CREATE TABLE)        |
| `--table <name>`  | Export a single table              |

#### `void db connect` {#void-db-connect}

Connect or provision an external PostgreSQL/MySQL database.

```
void db connect [connection-string]
void db connect --provider <name-or-module> [options]
```

| Option                        | Description                       |
| ----------------------------- | --------------------------------- |
| `--provider <name-or-module>` | Provision with an adapter         |
| `--name <name>`               | Provider project/database name    |
| `--region <region>`           | Provider region identifier        |
| `--local-only`                | Do not sync a linked Void project |

#### `void db set-url` {#void-db-set-url}

Update the external database connection string for deployment.

```
void db set-url
```

#### `void db restore` {#void-db-restore}

Restore the deployed D1 database to an earlier point. Discards every later write.

```
void db restore --bookmark <bookmark> [options]
void db restore --timestamp <iso-time> [options]
```

| Option                   | Description                                                         |
| ------------------------ | ------------------------------------------------------------------- |
| `--bookmark <bookmark>`  | Restore point printed by deploy or migrate --remote                 |
| `--timestamp <iso-time>` | Time with Z or an offset (7 days back on Workers Free, 30 on Paid)  |
| `--project <slug>`       | Project on a Void platform (else VOID_PROJECT, then the linked one) |
| `--platform cloudflare`  | Restore after a one-off deploy with --platform cloudflare           |
| `--yes`                  | Skip the confirmation prompt (required without a TTY)               |

#### `void db rename-migrations` {#void-db-rename-migrations}

Rename migrations to timestamp format.

```
void db rename-migrations
```

### `void env` {#void-env}

Validate env.ts and generate environment types.

#### `void env check` {#void-env-check}

Validate local .env or required remote secret names.

```
void env check [--remote]
```

| Option     | Description                                  |
| ---------- | -------------------------------------------- |
| `--remote` | Check required server keys as remote secrets |

#### `void env types` {#void-env-types}

Regenerate .void/env.d.ts from env.ts.

```
void env types
```

### `void gen` {#void-gen}

Scaffold routes, models, background jobs, and framework entries.

#### `void gen model` {#void-gen-model}

Scaffold a Drizzle table, list/create/get API routes, and database types.

```
void gen model <name> [columns...]
```

#### `void gen migration` {#void-gen-migration}

Generate an empty migration file.

```
void gen migration <name>
```

#### `void gen route` {#void-gen-route}

Generate a route with handler exports.

```
void gen route <path> [--methods <list>]
```

| Option             | Description                            |
| ------------------ | -------------------------------------- |
| `--methods <list>` | Comma-separated methods (default: get) |

#### `void gen middleware` {#void-gen-middleware}

Generate a numbered middleware file.

```
void gen middleware <name>
```

#### `void gen ssr` {#void-gen-ssr}

Generate SSR entry, client, and App component.

```
void gen ssr [options]
```

| Option     | Description |
| ---------- | ----------- |
| `--react`  | Use React   |
| `--vue`    | Use Vue     |
| `--svelte` | Use Svelte  |
| `--solid`  | Use Solid   |

#### `void gen cron` {#void-gen-cron}

Generate a cron job file.

```
void gen cron <name>
```

#### `void gen queue` {#void-gen-queue}

Generate a queue consumer file.

```
void gen queue <name>
```

### `void prepare` {#void-prepare}

Generate .void artifacts without starting Vite.

```
void prepare
```

<!-- cli-reference:end -->

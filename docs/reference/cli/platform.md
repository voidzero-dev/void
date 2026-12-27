---
description: 'Select a platform, confirm changes, and run operator commands against that installation.'
outline: deep
---

# Platform Management {#platform-management}

Void-managed projects deploy to an explicitly selected platform. Join one with [`void connect`](./auth.md#connect). Connections are stored per API origin, and credentials are scoped to that origin.

## Connection commands {#connection-commands}

```sh
void platform list
void platform use [id]
void platform status [id] [--check] [--json]
```

`list` shows the currently selected platform first, followed by other saved platforms. For a platform with local installation records, its installation slug appears beside its name, such as `Cloudflare Void (cloudflare)`. Select it with `void platform use cloudflare`. For a connected platform without a local installation slug, use its printed API URL.

`use` and `status` accept an installation slug, display name, saved ID, or API URL. If a slug or name matches several platforms, use the API URL to choose one. Without one, they take the only configured platform; with multiple platforms they show a picker interactively and require an explicit selector in non-interactive use. `use` makes the platform the default. `status` only looks at it, so checking another platform leaves your default alone. A project with a recorded platform URL keeps using that platform when the global default changes.

For a self-hosted installation, `status <installation-id>` prints locally saved
lifecycle progress before checking the live API. The saved checkpoint may be out
of date. If live discovery fails during maintenance, the command still shows that
checkpoint and exits with an error; it does not confirm current availability.

`status --check` also reads the saved installation in your Cloudflare account and reports settings an upgrade could not fix on its own. It lists signup allowlist entries that still name a GitHub username, which someone else can claim after a rename, with the commands to grant each account instead. It needs the installation saved on this machine and a Cloudflare credential that can read it.

### See which features a platform has {#platform-features}

`void platform status` ends with the platform's optional features. Anyone who connected to the platform can run it, also without signing in to it, so you can check for AI Search before you build on it. Here the platform was released before Vectorize and Basin Pipelines:

```txt
Features   AI                      on
           Custom domains          off
           Email                   off
           GitHub Actions          off
           Managed builds          off
           Sandboxes               on
           Security audits         off
           Feature flags           off
           Images                  off
           Artifacts               off
           AI Search               on
           Analytics Engine        off
           Media Transformations   off
           Web Search              off
           Dynamic Workers         off
           Vectorize               unknown
           Basin Pipelines         unknown
```

- **off:** the platform has the feature turned off. An administrator can turn most of them on with [a flag of `void platform upgrade`](./platform-installation.md#lifecycle-commands).
- **unknown:** the platform is older than the feature, so it can't say. Ask its administrator to upgrade.

A feature that is newer than your copy of Void isn't in the list, so update `void` to see it.

The list leaves out sign-in methods and what every platform of a version supports, such as `routing.subdomains`. If your app needs one of those and the platform is too old, `void deploy` stops before it builds and says so.

With `--json`, `features` has `true`, `false`, or `null` for unknown, so a script can check one:

```sh
void platform status https://platform.example.com --json | jq -e .features.aiSearch
```

`traffic` is `live`, `disabled` when an administrator paused the platform, or `unknown` when an installation has no API address yet. `features` is `null` unless it's `live`. If the platform doesn't answer, the command exits with an error. `--json` can't be combined with `--check`, and needs an explicit platform when you saved several.

## Operator commands {#operator-commands}

Use `void platform` to administer the users and apps on your selected platform. Start with the [Platform Administration guide](../../guide/platform-administration.md) for signing in, giving people access, and investigating deployments.

Every command below accepts `--connection <slug-or-url>` to select a registered platform and `--json` for structured output. Display names and saved IDs also work. Without `--connection`, Void uses `VOID_API_URL` if set, then the active platform connection. Application project files do not change this selection.

### Making Changes {#making-changes}

Commands that change users, projects, signup access, invitations, or Workers show a preview before asking for confirmation:

```sh
void platform user plan <user-id> pro --plan
void platform user plan <user-id> pro --yes
```

`--plan` validates the change and prints its effect without applying it. `--yes` applies the change without prompting, which is required in scripts. Use one or the other; they cannot be combined. These flags also apply to deployment cancellation and maintenance commands, but not to authentication commands.

Each preview and apply request allows five minutes. Set `--timeout <seconds>` to an integer from 1 to 3600 to change that limit. Read requests and individual log polls allow 30 seconds.

Void does not automatically retry changes. If a request loses its connection or times out, inspect the affected objects and `void platform system events` before repeating it. Partial results describe the work that completed and exit with a nonzero status.

### Authentication {#operator-authentication}

Sign in, inspect your session, or sign out:

```sh
void platform auth login [--provider <connection-id>] [--token-stdin]
void platform auth status
void platform auth logout
void platform auth token [--token-stdin]
```

Browser login offers the platform's enabled methods; `--provider <connection-id>` selects one. Login saves a one-hour administrator session in your system keychain. Logout revokes that session and removes its local credential. If the keychain is locked or unavailable, logout fails with a keychain error. For a session from `VOID_OPERATOR_TOKEN`, it revokes the session and warns that the keychain couldn't be checked for a separately saved one.

`auth token` prints your current operator token. With `--token-stdin`, it exchanges a full administrator API login session from standard input for a new operator token. `auth login --token-stdin` saves the exchanged token to the keychain instead of printing it.

For automation, supply `VOID_OPERATOR_TOKEN` with an explicit `VOID_API_URL` or `--connection`. Operator tokens are stored separately from application deployment credentials. The API checks your current administrator access on every request. See [Using Scripts](../../guide/platform/administration/operations.md#using-scripts) for an example.

## Pagination and JSON {#pagination-and-json}

User, project, deployment, invitation, and event lists default to page `1` with 20 items. `--limit` accepts 1 to 100 for these lists. Their JSON responses include the page, limit, and total count.

With `--json`, results go to standard output and command errors go to standard error as JSON. Errors and partial failures exit with a nonzero status. An unhealthy `system health` result stays on standard output and also exits nonzero. Log following writes one JSON object per response, including each page and empty responses.

## Platform Command Groups

- [Installation and maintenance](./platform-installation.md)
- [Plans and authentication configuration](./platform-config.md)
- [Users, projects, and signup access](./platform-users.md)
- [Project Zero Trust](./platform-zero-trust.md)
- [Security audits](./platform-security.md)
- [Deployments, builds, and system operations](./platform-operations.md)
- [Email administration](./platform-email.md)

---
description: 'Install a Void platform from the CLI, set its domain, and run its lifecycle commands.'
outline: deep
---

# Platform Installation {#void-platform-install}

Use `void platform install` to [install from your terminal](../../guide/platform/installation/cli.md). For guided setup with Cloudflare Access, use the [Void browser installer](../../guide/self-hosted-platform.md#two-ways-to-install). If you installed in the browser, [restore your recovery files](../../guide/platform/installation/maintenance.md#browser-installations) before running lifecycle commands.

```sh
void platform install [options] [--yes]
```

| Option                                    | Purpose                                                                                                              |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `--name <slug>`                           | Installation name used in `void-<name>-<role>` resource names; choose an unused name                                 |
| `--display-name <name>`                   | Human-readable platform name                                                                                         |
| `--account <id>`                          | Cloudflare account id                                                                                                |
| `--auth-config <path>`                    | Login methods, signup policy, and environment references for provider secrets                                        |
| `--login-methods <methods>`               | Comma-separated `github`, `google`, `oidc`, or `cloudflare-access` login methods                                     |
| `--access-protection`                     | Protect the platform UI and APIs with Cloudflare Access                                                              |
| `--no-access-protection`                  | Skip Cloudflare Access protection                                                                                    |
| `--app-access <public\|platform\|custom>` | Public apps, the platform's Access policy, or separately selected app policies                                       |
| `--hyperdrive <create\|id>`               | Create Hyperdrive or use the specified existing configuration                                                        |
| `--application-domain <domain>`           | Base domain for deployed apps                                                                                        |
| `--workers-dev`                           | Explicit testing mode; add an application domain later                                                               |
| `--zone <domain>`                         | Cloudflare zone containing the application domain                                                                    |
| `--dedicated-zone`                        | Add zone-wide catch-all routes; valid only when the app domain is the whole zone                                     |
| `--no-dedicated-zone`                     | Skip zone-wide application catch-all routes                                                                          |
| `--custom-domains`                        | Let projects use their own domains. Not available with `--workers-dev`                                               |
| `--security-audits`                       | Allow [security audits](./platform-security.md#enable); needs Containers and Workers AI                              |
| `--images`                                | Let projects bind [Images](../../guide/images.md#void-platform), metered by plan                                     |
| `--artifacts`                             | Give each project [Artifacts](../../guide/artifacts.md#void-platform) namespaces                                     |
| `--ai-search`                             | Let up to 100 projects bind [AI Search](../../guide/ai-search.md#void-platform)                                      |
| `--analytics-engine`                      | Let projects write to [Analytics Engine](../../guide/analytics-engine.md#void-platform) datasets of their own        |
| `--media`                                 | Let projects bind [Media Transformations](../../guide/video.md#void-platform)                                        |
| `--web-search`                            | Let projects [search the web](../../guide/ai.md#web-search) through the platform's AI Gateway                        |
| `--dynamic-workers`                       | Let projects load code as [Dynamic Workers](../../guide/dynamic-workers.md#void-platform)                            |
| `--vectorize`                             | Give projects [Vectorize](../../guide/vectorize.md#void-platform) indexes of their own                               |
| `--pipelines`                             | Let up to 20 projects send events to files in their storage with [Pipelines](../../guide/pipelines.md#void-platform) |
| `--runtime-logs <full\|minimal>`          | `minimal` keeps request URLs and log and exception messages out of runtime logs                                      |
| `--storage-location <hint\|automatic>`    | Default location hint for new project R2 buckets; `automatic` clears it                                              |
| `--control-plane-domain <domain>`         | Optional API custom hostname; defaults to `workers.dev`                                                              |
| `--no-control-plane-domain`               | Use the default `workers.dev` API hostname                                                                           |
| `--dashboard-url <origin>`                | HTTPS origin of an optional dashboard deployed separately                                                            |
| `--plan`                                  | Preview Cloudflare changes and save installation choices locally                                                     |
| `--resume`                                | Continue the matching checkpointed installation                                                                      |
| `--runtime <path>`                        | Deploy a locally built, integrity-checked runtime directory                                                          |
| `--yes`                                   | Acknowledge Cloudflare changes in non-interactive use                                                                |

Use a dedicated empty PostgreSQL database and [choose a login method](../../guide/platform/installation/cli.md#choose-login-methods). Unattended installs default to GitHub.

Use `--workers-dev` to try the platform before setting up a domain. Omit `--application-domain`, `--zone`, and `--dedicated-zone` in this mode. For a separately deployed dashboard, pass its HTTPS origin with `--dashboard-url` to allow login callbacks.

Cloudflare browser login works for read-only plans and workers.dev installs with the default API hostname. To create a zone or write DNS, supply a management token interactively or through `CLOUDFLARE_API_TOKEN` or `CF_API_TOKEN`. The installed platform needs its own runtime token. See [Credentials](../../guide/platform/installation/credentials.md) and [Install from CI](../../guide/platform/installation/ci.md) for the required permissions and variables.

For login configuration, use `--auth-config` or `--login-methods` with the Access protection flags. Set the default access for new apps with [`--app-access`](../../guide/platform/installation/cli.md#choose-who-can-access-apps). To enable email, set both `VOID_EMAIL_SENDER_DOMAIN` and `VOID_EMAIL_SHARED_ZONE_ID`.

Use `--plan` to preview resources and credentials. Run `void platform install` to select a saved plan. To continue an interrupted installation, including one waiting for DNS delegation, run:

```sh
void platform install --resume --name <installation-id>
```

## `void platform domain set` {#void-platform-domain-set}

```sh
void platform domain set <domain> [--installation <id>] [--zone <domain>] [--dedicated-zone] [--plan] [--yes]
```

Add an application domain to a workers.dev test platform. Domain-based installations remain the recommended default. The command detects the zone when possible, creates missing DNS and routes after confirmation, and checks HTTPS and project Zero Trust protection before making the domain canonical. If DNS, certificates, or protection are pending, rerun the same command to resume. `--plan` is read-only; non-interactive mutations require `--yes`.

Existing workers.dev URLs remain available, and the platform API origin, OAuth callback, projects, and deployments stay unchanged. The command verifies the running runtime token's Cache Purge permission for the new zone. A disabled platform stays disabled. Use the database URL from the original installation when administering from another machine. Replacing an already configured application domain is not supported. See [Adding a Domain](../../guide/platform/installation/domains.md#adding-a-domain).

## `void platform domain add` {#void-platform-domain-add}

```sh
void platform domain add <domain> --project <name> [--plan] [--yes] [--json] [--connection <slug-or-url>] [--timeout <seconds>]
```

Assign a separate domain to a project. The project is then served on the domain. If its deployment has [`routing.subdomains`](../../guide/edge/subdomains.md), it is also served on the subdomains. The domain has to be active in the platform's Cloudflare account.

The command needs an [operator login](./platform.md#operator-commands), but no Cloudflare token. It shows the changes and asks for confirmation. Both are on stderr. The result is on stdout. `--plan` only shows the changes, on stdout. With `--json` and `--yes`, the changes aren't shown.

Before you run the command again, use `--plan`. Check which project has the domain and what would change. Someone can have removed the domain or assigned it to another project in the meantime.

The command fails with `preview_changed` if the project changed after the command showed the changes. For example, a deployment enabled `routing.subdomains`. Nothing is assigned. Review the current changes with `--plan`.

If the old subdomains will be redirected, the command also tells you to first deploy a version of the app that accepts both suffixes. With `--json`, `preparation` has this text.

If a step fails, the command exits with code 1. It also does if another administrator starts the setup again while the command runs. The error code is then `setup_restarted`. If Cloudflare is still issuing the certificate, it exits with code 0 and says that the domain is not active yet. With `--json`, `active` is then `false` and `waiting` has the reason. In both cases, check the changes with `--plan` later, then run the command again to finish. The old subdomains keep working until the domain has passed the HTTPS check. After that, they are redirected to the new domain.

See [Separate Domain for a Project](../../guide/platform/installation/domains.md#project-domain) for the required token permissions.

## `void platform domain remove` {#void-platform-domain-remove}

```sh
void platform domain remove <domain> [--plan] [--yes] [--json] [--connection <slug-or-url>] [--timeout <seconds>]
```

Remove the separate domain of a project. The project is no longer served on the domain. Void then deletes the DNS records and Workers routes that it created. The domain stays in the Cloudflare account.

The command shows the changes and asks for confirmation, like `domain add`. It fails with `preview_changed` if the domain was assigned again in the meantime. It also fails if a deployment or the HTTPS check changed what happens to the old subdomains. The domain then stays assigned. Review the current changes with `--plan`.

If the response is lost, for example after a timeout, the domain may already be removed. Don't repeat the command with `--yes`: if another project has the domain by then, the command removes it from that project. Use `--plan` first. It shows which project has the domain.

If deleting them fails, the platform tries again automatically. If no project uses the domain, the command fails with `domain_not_found`. Deleting a project also removes its domain.

## Lifecycle commands {#lifecycle-commands}

Use these commands to recover, update, pause, or remove an installation:

```sh
void platform discover [--account <id>] [--installation <id-or-name>]
void platform upgrade [id] [--runtime <path>] [--control-plane-domain <hostname>] [--dashboard-url <origin>] [--custom-domains] [--security-audits] [--images] [--artifacts] [--ai-search] [--analytics-engine] [--media] [--web-search] [--pipelines] [--vectorize] [--dynamic-workers] [--runtime-logs <full|minimal>] [--bindings <file>] [--outbound <on|off>] [--outbound-deny <list>] [--storage-location <hint|automatic>] [--plan] [--yes]
void platform rollback [id] --runtime <earlier-path> [--from-runtime <current-path>] [--plan] [--yes]
void platform repair [id] [--runtime <path>] [--dashboard-url <origin>] [--custom-domains] [--security-audits] [--images] [--artifacts] [--ai-search] [--analytics-engine] [--media] [--web-search] [--pipelines] [--vectorize] [--dynamic-workers] [--auth-config <path>] [--plan] [--yes]
void platform disable [id] [--plan] [--yes]
void platform enable [id] [--runtime <path>] [--plan] [--yes]
void platform uninstall [id] [--plan] [--purge-data | --purge-resources] [--yes]
```

If apps on the platform use Sandboxes, see [Rolling back a platform with Sandboxes](/guide/platform/installation/maintenance#sandboxes) before you run `rollback`.

`discover --installation` limits recovery and endpoint verification to one installation in a shared Cloudflare account. If Cloudflare Access protects the platform's API, `discover` signs in to Access. See [Manage an installation from another machine](../../guide/platform/installation/maintenance.md#manage-an-installation-from-another-machine).

Without `--runtime`, `upgrade`, `repair`, `enable` and `install --resume` fail when the platform runs a [newer version of Void than the CLI](/guide/platform/installation/maintenance#upgrade-the-platform). `install --resume` also fails when a newer version ran the unfinished install last.

Use `upgrade --control-plane-domain <hostname>` to move an installed API from workers.dev to its [first custom hostname](/guide/platform/installation/domains#other-domain-options).

Use the installation slug shown beside its name in `void platform list`. Installation IDs and saved connection IDs also work. Lifecycle commands require local installation records; use `discover` to restore them on another machine. Omit `id` when only one installation is configured, or choose from the interactive picker. Non-interactive commands need a slug or ID when several installations exist. Commands that make changes also require `--yes`; `--plan` only previews changes.

`upgrade --images` or `repair --images` lets projects bind [Cloudflare Images](../../guide/images.md#void-platform), except `draw()`, `text()` and `hosted`. Transformations run on the platform account and share its allowance: Images Free includes 5,000 unique transformations a month for all projects together. For more, [upgrade to Images Paid](https://developers.cloudflare.com/images/pricing/). Each plan sets a monthly [transformation limit](../../guide/platform/administration/plans.md). Once on, Images stays on.

`upgrade --artifacts` or `repair --artifacts` lets projects bind [Cloudflare Artifacts](../../guide/artifacts.md#void-platform). Each binding gets its own namespace per project, so projects can't see each other's repositories, and the app needs no Cloudflare API token. The runtime token needs **Account → Artifacts → Write**: the platform uses it to delete a project's repositories when the project is deleted and to revoke their tokens when it changes owner. Set `VOID_PLATFORM_RUNTIME_CLOUDFLARE_API_TOKEN` to the runtime token so the command can check first that the token reaches Artifacts. The check can't tell Read from Write, so confirm the token has Write. Repositories use the platform account's allowance, shared by all projects, and plans set no Artifacts limit yet. Workers Free includes only 1,000 operations a day, so turn Artifacts on for a platform on Workers Paid. Once on, Artifacts stays on.

`upgrade --ai-search` or `repair --ai-search` lets projects bind [Cloudflare AI Search](../../guide/ai-search.md#void-platform). Each project that uses it gets its own namespace. A Cloudflare account has 100, so at most 100 projects can use AI Search, fewer if the account uses namespaces for anything else. After that, deploys of further projects that bind it fail. The runtime token needs **Account → AI Search → Write** to create and delete the namespaces; see [Enable AI Search](../../guide/platform/installation/credentials.md#enable-ai-search). Projects share the platform account's allowance, [Cloudflare bills past it](https://developers.cloudflare.com/ai-search/platform/limits-pricing/), and plans set no AI Search limit, so a busy project can run up the bill. They also share the account's limit of 5,000 indexes on Workers Paid, or 100 on Workers Free. A project that binds AI Search can also [use any AI Gateway in the account](../../guide/platform/installation/credentials.md#enable-ai-search), outside its AI limit. Once on, AI Search stays on.

`upgrade` and `repair` also take these. Cloudflare charges the platform's account, plans set no limits, and once on they stay on:

- **`--analytics-engine`** lets projects write to [Analytics Engine](../../guide/analytics-engine.md#void-platform) datasets named after the project's ID. Projects can't read them, because that takes a token for every dataset in the account, including the platform's request data. Deleting a project leaves its events until they expire after three months. Cloudflare [doesn't charge for Analytics Engine yet](https://developers.cloudflare.com/analytics/analytics-engine/pricing/).
- **`--media`** lets projects bind [Media Transformations](../../guide/video.md#void-platform). It's free while the binding is in beta. After that, it shares the account's Images allowance.
- **`--web-search`** adds `websearch()` to the [Workers AI binding](../../guide/ai.md#web-search). It needs AI Gateway credits or a search provider's key on the platform's gateway. A thousand searches cost $0.25 to $7, depending on the provider the app picks. Projects can't use another gateway or name a stored key. The gateway doesn't show which project made a search, and searches don't count toward a project's AI limit. Cloudflare always stores the text of a search in the gateway's log, so projects whose [AI logging](../../guide/platform/administration/projects.md#ai-logging) is `off` or `metadata` can't search.
- **`--dynamic-workers`** lets projects load code as [Dynamic Workers](../../guide/dynamic-workers.md#void-platform). The account's Workers Paid plan includes 1,000 a month, then each costs $0.002 a day. The [outbound network policy](../../guide/platform/administration/operations.md#outbound-network-policy) checks their requests too.
- **`--vectorize`** gives projects [Vectorize](../../guide/vectorize.md#void-platform) indexes of their own. The runtime token needs [**Account → Vectorize → Write**](../../guide/platform/installation/credentials.md#enable-vectorize). An account can have 50,000 indexes on Workers Paid. Projects share the account's allowance, and Cloudflare [bills past it](https://developers.cloudflare.com/vectorize/platform/pricing/).
- **`--pipelines`** gives up to 20 projects a [pipeline](../../guide/pipelines.md#void-platform) that writes their events to their own storage. An account can have 20 streams, 20 sinks and 20 pipelines, and each project takes one of each. The runtime token needs [**Account → Pipelines → Write**](../../guide/platform/installation/credentials.md#enable-pipelines). Workers Paid includes 50 GB a month, then [$0.03 per GB](https://developers.cloudflare.com/basin-pipelines/platform/pricing/).

`upgrade --runtime-logs <full|minimal>` changes what runtime logs record; without it, upgrades keep the current setting. See [Choose what runtime logs record](../../guide/platform/installation/cli.md#runtime-logs).

`upgrade --bindings <file>` replaces the approved list of services and Secrets Store entries for [project bindings](../../guide/platform/administration/operations.md#project-bindings). Omit the flag to keep the list. Use a JSON file containing `[]` to clear it.

`upgrade --outbound <on|off>` turns the outbound network policy on or off, and `upgrade --outbound-deny <list>` replaces its deny list and turns it on. The policy also turns off Sandbox internet access. Without them, upgrades keep the current setting. See [Outbound network policy](../../guide/platform/administration/operations.md#outbound-network-policy).

`upgrade --storage-location <hint|automatic>` changes the default location hint for new project R2 buckets. Omission keeps the current setting; `automatic` clears it. Existing buckets stay in place. See [Choose a default storage location](../../guide/platform/installation/cli.md#choose-a-default-storage-location).

To add or explicitly change a separately deployed dashboard after installation,
use `repair --dashboard-url <origin>` or `upgrade --dashboard-url <origin>`.
Preview with `--plan` first. Existing Access protection must cover the configured
dashboard origin before maintenance can proceed. See [Optional Dashboard](../../guide/platform/installation/domains.md#optional-dashboard).

While first administrator setup is pending, `repair --auth-config <path>` replaces
the login settings from a file in the install format and prints a new setup code.
Interactive repair offers the same change with the saved values filled in. Login
methods and Access protection stay as installed. Run it on the computer that
installed the platform. See [First administrator sign-in fails](../../guide/platform/installation/maintenance.md#first-administrator-sign-in-fails).

After discovery on another machine, set `VOID_PLATFORM_DATABASE_URL`. See [Manage an installation from another machine](../../guide/platform/installation/maintenance.md#manage-an-installation-from-another-machine) for the secrets needed to recreate a missing Worker.

| Command     | Behavior                                                                                                    |
| ----------- | ----------------------------------------------------------------------------------------------------------- |
| `discover`  | Verifies remote ownership and restores local installation records without downloading secrets               |
| `repair`    | Recreates missing resources owned by the installer                                                          |
| `upgrade`   | Deploys the selected runtime and supported pending migrations                                               |
| `rollback`  | Restores a declared-compatible earlier runtime without reversing PostgreSQL migrations                      |
| `disable`   | Blocks app traffic and the platform API without removing data; only admin status and sign-in stay available |
| `enable`    | Redeploys and verifies the platform Workers, then restores traffic                                          |
| `uninstall` | Blocks traffic and removes eligible resources, retaining data by default                                    |

Repair and upgrade keep a disabled platform paused.

Replacing platform Worker configuration changed outside Void requires interactive approval. Follow [Platform Workers changed outside Void](../../guide/platform/installation/maintenance.md#workers-changed-outside-void) if maintenance asks for it.

The CLI uses its packaged runtime by default. To select a [custom build](https://github.com/voidzero-dev/void/blob/main/platform/meta/development/runtime.md#deploying-your-runtime), pass its directory with `--runtime`. Relative paths resolve from your current directory.

Platform migrations only move forward. Void checks compatibility before updating the database and tells you if an intermediate release is needed.

An upgrade completes after the new Workers pass health checks. If rollout fails, Void attempts to restore the previous Workers. Retrying does not repeat completed migrations.

For rollback, pass the earlier runtime directory with `--runtime`. If the installed version is a custom build, also supply its files with `--from-runtime`. Rollback refuses a runtime that would remove a safety guarantee the installation has, such as dispatch deleting forged [`Void-` headers](../headers.md#trust-levels); roll forward instead.

Preview uninstall with `--plan`. By default, uninstall retains data. Use `--purge-data` to remove eligible data resources, or `--purge-resources` to remove installer-owned infrastructure as well. Zones, adopted resources, and external PostgreSQL are retained. The legacy `--keep-zone` flag has no effect.

See [Disable and Uninstall](../../guide/platform/installation/uninstall.md#remove-retained-resources) for the full removal policy and the cleanup order.

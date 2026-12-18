---
description: 'Turn security audits on, choose a scan mode and model, set monthly spending caps, and handle findings and public requests from an administrator session.'
outline: deep
---

# Platform Security Audits {#operator-security}

Use your administrator session for these commands. See [Platform Management](./platform.md#operator-commands) for platform selection, previews, and confirmation. Projects are named by id; `--project` filters also accept a slug.

## Turn security audits on {#enable}

Security audits need Cloudflare Containers and Workers AI on the platform's Cloudflare account. Allow them when you install or upgrade:

```sh
void platform install --security-audits [options]
void platform upgrade [id] --security-audits
void platform repair [id] --security-audits
```

Install with a runtime token that has the [Containers permissions](../../guide/platform/installation/credentials.md#runtime-token-permissions) listed for security audits. Once the scanner is installed, choose which projects to scan. Uninstall removes the scanner, container applications, scan copies, and copied scanner images.

Then check the account and choose a mode:

```sh
void platform security probe
void platform security policy <disabled|public|all|selected> [--plan] [--yes]
void platform security policy --project <project-id> <inherit|always|never> [--plan] [--yes]
void platform security status
```

`probe` checks that the account can run scans and reports each missing requirement. `policy` selects which projects are scanned, and `--plan` shows how many projects the change reaches. Turning the mode on runs the probe first and refuses when it fails.

To scan a protected project on every deployment while the rest of your platform scans public projects, set its rule to `always`. To use the platform mode again, set it to `inherit`.

```sh
void platform security policy --project <project-id> always
```

To scan only the projects you choose, give each one the `always` rule and set the mode to `selected`. Other projects, including new ones, are not scanned, except the scan before going public when that is on. A static or SPA site is never scanned, and its rule cannot be `always`.

```sh
void platform security policy --project <project-id> always
void platform security policy selected
```

The `never` rule skips deploy scans, rescans, sweeps, backfill, and local checks. A [scan before going public](/guide/platform/administration/security-audits#scan-before-public) still applies. Project rules take effect while the platform scan mode is on. Use `status` to see overrides or `rescan` to scan a project immediately.

## Models, limits, and spending {#models-limits-budget}

```sh
void platform security models [--default <id>] [--block <id,...>] [--unblock <id,...>] [--accept-provider-notice] [--plan] [--yes]
void platform security models --provider <openai|anthropic> (--key-stdin | --remove-key) [--plan] [--yes]
void platform security limits [--concurrency <n>] [--scan-timeout <minutes>] [--scan-input-tokens <n>] [--scan-output-tokens <n>] [--scan-calls <n>] [--scan-usd <usd|auto>] [--plan] [--yes]
void platform security budget [--platform-usd <n> | --platform-off] [--project-default-usd <n> | --project-caps <on|off>] [--plan] [--yes]
void platform security budget --project <project-id> (--usd <n> | --clear) [--plan] [--yes]
void platform security model <project-id> <model-id|--default> [--accept-provider-notice] [--plan] [--yes]
```

**Models.** Accept the provider notice with `--accept-provider-notice` when choosing a third-party model. To bill your own OpenAI or Anthropic account, pipe the key from your password manager to `models --provider <name> --key-stdin --yes`. Void saves it after a successful test call. Use `--remove-key` to switch back. See [Use your own provider key](/guide/platform/administration/security-audits#own-provider-key).

| Scan limit             | What it controls                                                                                                             |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `--concurrency`        | Scans running at once. Each Cloudflare model runs one at a time.                                                             |
| `--scan-timeout`       | Minutes per scan: 5–60 (default 60).                                                                                         |
| `--scan-input-tokens`  | Input tokens per scan, including cached tokens: 50,000–20,000,000 (default 10,000,000).                                      |
| `--scan-output-tokens` | Output tokens per scan: 5,000–200,000 (default 120,000).                                                                     |
| `--scan-calls`         | Model calls per scan: 10–500 (default 500).                                                                                  |
| `--scan-usd`           | [Spend limit per scan](/guide/platform/administration/security-audits#scan-spend-limit). Use `auto` for model-based pricing. |

**Budget.** Run `void platform security budget` to see this month’s spend and caps. Use `--platform-usd` to enable a platform cap or `--project-default-usd` to enable default project caps. Turn off the default with `--project-caps off`.

To set the most a project admin can budget for one project, pass `--project <id> --usd <n>`. A lower cap chosen by the project admin still applies. Use `--clear` to remove the project-specific limit. Void then uses the [owner’s plan cap](./platform-config.md#plans), followed by the platform’s default project cap.

## Findings and scans {#findings-scans}

```sh
void platform security findings [--project <id-or-slug>] [--urgent] [--state <open|resolved|all>] [--severity <level>] [--format sarif]
void platform security show <project-id> <finding-id,...>
void platform security resolve <project-id> <finding-id,...> --reason <fixed|false-positive|accepted-risk> --comment "<text>" [--yes]
void platform security reopen <project-id> <finding-id,...> --comment "<text>" [--yes]
void platform security comment <project-id> <finding-id,...> "<text>" [--yes]
void platform security scans [--project <id-or-slug>] [--status <status>] [--trigger gate]
void platform security rescan <project-id> [--client-assets] [--yes]
void platform security backfill [--plan] [--yes]
void platform security sweeps <on|off> [--every-days <n>] [--plan] [--yes]
void platform security fallback <on|off> [--plan] [--yes]
void platform security cancel <scan-id> [--yes]
```

Use `--page` and `--limit` (up to 100) to page through findings, oldest first. For code scanning tools, `findings --format sarif` exports up to 10,000 matching findings across projects in a single SARIF 2.1.0 file. Omit pagination flags for this export.

To update several findings together, separate their IDs with commas. Void checks every ID before applying the change.

`rescan` reviews the live deployment and shows the model and [spend limit](/guide/platform/administration/security-audits#scan-spend-limit) before starting. Add `--client-assets` to review client code from deployed source maps. While a large app is still reviewed in parts (it has no successful scan yet, or the scan of its live deployment left files in its backlog), a rescan without `--client-assets` reviews the next part, up to 25 files, instead of the whole app. Project admins can run the same scan with `void project security scan`. Monthly caps apply.

Use `backfill --plan` to see how many existing deployments need a first scan and the total of their spend limits. Run `backfill` for up to 50 projects at a time. If the platform no longer has the code, it reports that deployment and scans the project on its next deploy.

`sweeps on` schedules deeper, full reviews of eligible live apps. Set `--every-days` to the number of days since the last full scan (7–90, default 30). A few sweeps start each hour. If the live source is unavailable, the project becomes eligible again after a new deploy.

Sweeps are off by default. Each sweep costs more than a deploy scan and counts toward the monthly caps.

`fallback on` retries a refused, unreadable or timed-out third-party scan once with the default `@cf` model. The retry reviews the same changes on Cloudflare. A scan that began with an `@cf` model stays there. Fallback is off by default, and the extra scan counts toward the monthly caps.

## Alerts, summary, and webhook {#alerts}

```sh
void platform security digest <on|off> [--plan] [--yes]
void platform security webhook <https-url|off> [--plan] [--yes]
```

When three scans of a project in a row do not succeed for a project reason (refused, unreadable output, timed out, or incomplete), the project owner, its admins, and every installation admin get one email for that run of failures. When more than 20% of the scans in the last 24 hours fail for a platform reason (no AI credits, a scanner error, or a long queue), installation admins get one email that day.

`digest on` sends installation admins a weekly email each Monday with the counts for the week before: scans, new and resolved findings, urgent findings still open, and public requests. It is off by default.

Register an HTTPS endpoint with `webhook` and save the signing secret printed by the CLI. Setting the URL again rotates the secret. Each event has a JSON body with IDs and counts. Void delivers webhooks even if platform email is off.

| Header             | How to use it                                                                              |
| ------------------ | ------------------------------------------------------------------------------------------ |
| `X-Void-Event`     | Identify the event, such as `security.findings`.                                           |
| `X-Void-Delivery`  | Recognize a retry of the same delivery.                                                    |
| `X-Void-Signature` | Verify `t=<seconds>,v1=<hex>` using HMAC-SHA256 over `<t>.<body>` with the signing secret. |

Return a 2xx response within 10 seconds. Void retries a failed delivery twice.

## Scan before a project goes public {#public-gate}

With [project Zero Trust](./platform-zero-trust.md) on, you can hold a project's change from protected to public until a scan passes:

```sh
void platform security public-gate <on|off> [--plan] [--yes]
void platform security public-requests [--project <id-or-slug>] [--state <open|closed|all>]
void platform security bypass <project-id> --reason "<text>" [--yes]
void platform security bypasses [--project <id-or-slug>]
```

`public-gate on` is refused while platform Zero Trust is off. A bypass skips the scan, never an open urgent finding, and is recorded with its reason.

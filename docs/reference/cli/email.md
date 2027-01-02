---
description: 'Inspect email usage and choose the recipients a project is allowed to send to.'
outline: deep
---

# Email {#email}

Inspect email usage and manage the recipients a project is allowed to send to. See [Email](../../guide/email.md) for the runtime API.

Project resolution for email commands follows the same order as deploy (`--project`, `VOID_PROJECT`, linked project). `void email setup` and `void email status --platform cloudflare` are the exception: they act on your own Cloudflare account through your Cloudflare sign-in (`void cloudflare login`) and need no Void project.

## `void email usage` {#void-email-usage}

```
void email usage [--project <name>]
```

Show the current month's recipient attempts and inbound receipts, the monthly attempt limit, and how much of it is left. Reserved submissions count toward the limit; started attempts remain charged even if delivery fails or its outcome is unknown. A suspended project is flagged in the output.

## `void email logs` {#void-email-logs}

```
void email logs [--limit <n>] [--project <name>]
```

Show recent email operation metadata retained for 30 days: timestamp, direction, operation ID, recipient, and state. `--limit` accepts 1–100. Subjects, bodies, and attachments are not stored. Provider acceptance does not confirm mailbox delivery; inspect unknown outcomes before retrying.

## `void email destinations` {#void-email-destinations}

```
void email destinations [--project <name>]
```

Show the recipient policy that applies to the project, and list its recipient addresses with their state (`verified`, `pending`, or `failed`):

```
Recipient policy: verified destinations only (the platform's policy)
```

The policy decides who mail from the project's shared address can reach. A platform administrator sets it for the platform or [for one project](../../guide/platform/administration/email.md#project-recipient-policy). Under the default policy, that mail is delivered only to verified addresses. On a platform from before project policies, the command leaves this line out.

## `void email allow` {#void-email-allow}

```
void email allow <address> [--project <name>]
```

Add one recipient to the project's destination list. Cloudflare emails that address a verification link — the recipient clicks it, with no Void or Cloudflare account required. Then run `void email destinations`: the listing is what records the click, and until it has, a send to that address returns `UNVERIFIED_DESTINATION` for that recipient. If the link did not arrive or has expired, run `void email allow <address>` again while the address is still pending — the CLI re-sends the link, or tells you how to get a fresh one.

The project owner's email is added automatically when the project is created, so it skips this step but not the verification: unless Cloudflare already had it verified for an earlier project of yours, click the link it mailed and run `void email destinations`; until then a send to yourself returns `UNVERIFIED_DESTINATION` for that recipient.

## `void email disallow` {#void-email-disallow}

```
void email disallow <address> [--project <name>]
```

Remove one recipient from the project's destination list. New sends to that address are refused immediately; previously admitted attempts may finish. No deploy is involved.

## `void email alias` {#void-email-alias}

```
void email alias [--project <name>]
void email alias <name> [--yes] [--project <name>]
```

With no name, show the project's address on the platform's shared mail domain and whether inbound mail reaches it.

As the project owner, run `void email alias acme` to send and receive at `acme@<mail domain>` and `acme+<tag>@<mail domain>`. Choose an available name that follows the project slug rules. Names of five characters or fewer require a plan that allows short names.

An alias is permanent. When the project is deleted, the alias is [held for its former owner for 30 days](../../guide/platform/administration/projects.md#deleted-project-names). The original slug address keeps working. The CLI asks for confirmation; use `--yes` in scripts and CI.

Before sharing the alias, redeploy with the current Void version so handlers receive the expected `message.to` address. Inbound mail starts when the project's `email/` handlers and recipient rule are ready; run `void email alias` to check.

## `void email domain` {#void-email-domain}

```
void email domain <add|status|list|sync|rotate-secret|remove> [<domain>] [--project <name>]
```

Send and receive at your own domain on a Cloudflare zone you own, registered to the project. Void platform only — on your own Cloudflare account the mail domain comes from `email.from` instead (see `void email setup`). The walkthrough is [Your own domain on the platform](../../guide/email/domains.md#your-own-domain-on-the-platform).

### `void email domain add` {#void-email-domain-add}

```
void email domain add <domain> [--project <name>]
```

Register an exact domain with the project using a scoped Cloudflare API token. The CLI opens a token template, accepts a masked paste or newly copied token, and asks you to confirm account and zone restrictions. Credentials are encrypted for the zone connection. Custom inbound email requires a Cloudflare zone apex because its catch-all does not cover subdomains. Foreign MX records and catch-alls are preserved; use another zone apex or the platform shared mail address when the apex already receives mail. Each custom apex belongs to one project. Setup returns an operation ID so an interrupted request can be checked without restarting the operation.

### `void email domain status` {#void-email-domain-status}

```
void email domain status <domain> [--project <name>]
```

Show the recorded inbound, outbound, and management readiness, observation times, and latest operation. Use `sync` to reconcile setup and refresh readiness.

### `void email domain list` {#void-email-domain-list}

```
void email domain list [--project <name>]
```

List the project's registered email domains and readiness.

### `void email domain sync` {#void-email-domain-sync}

```
void email domain sync <domain> [--project <name>]
```

Reconcile the domain connection and refresh readiness. Sync does not rotate its secret. A blocked or uncertain operation exits unsuccessfully and names the operation to inspect.

### `void email domain rotate-secret` {#void-email-domain-rotate-secret}

```sh
void email domain rotate-secret <domain> [--project <name>]
```

Rotate the connection secret shared by this domain and other domains on the same zone. Inbound delivery must be ready; run `void email domain sync <domain>` first if setup is incomplete. Inspect an uncertain result before retrying.

### `void email domain remove` {#void-email-domain-remove}

```
void email domain remove <domain> [--project <name>]
```

Disable the domain assignment and record cleanup. Zone resources used by another domain remain available. Unfinished or uncertain cleanup remains recorded until it can be reconciled safely.

## `void email status` {#void-email-status}

```
void email status --platform cloudflare
```

Use this command to check whether the domain in `email.from` is ready to send. It checks your permissions and email binding. If the app has `email/` handlers, it also checks routing and handler addresses. An incomplete or unverifiable setup gives a nonzero exit status.

On Workers Free, an app with inbound handlers can be ready to send to verified recipients. A sending-only app needs a domain onboarded for Email Sending. After upgrading to Workers Paid, run `void email setup --platform cloudflare`.

`void email status` reads only your own Cloudflare account, so `--platform cloudflare` is required. On the Void platform, use `void email usage` and `void email destinations`.

## `void email setup` {#void-email-setup}

```
void email setup --platform cloudflare
```

Set up email before deploying from CI. Requires `email.from` in `void.config.ts`, an interactive terminal, and Cloudflare email permissions.

Void shows the planned changes and asks before applying them. Apps without `email/` handlers configure sending only; routing and plus addressing are left alone. Commit `void.lock.json`, then run `void deploy --platform cloudflare --require-email` in CI.

On Workers Free, apps with `email/` handlers keep inbound mail and sends to verified recipients. Sending-only apps need Email Sending, which requires Workers Paid. Run this command again after upgrading to Workers Paid to enable arbitrary recipients. See [Email setup](../../guide/email/domains.md#your-own-cloudflare-account).

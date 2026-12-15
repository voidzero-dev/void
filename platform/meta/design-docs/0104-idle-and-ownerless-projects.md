---
title: Projects nobody uses and projects whose owner left
status: proposed
created: 2026-12-15
---

# Projects nobody uses and projects whose owner left

Background: [employee publishing restrictions](https://github.com/voidzero-dev/void/pull/1253)
(0101, proposed), [installation plans](./0090-installation-plans.md),
[project teams and ownership](./0080-project-teams.md),
[project Zero Trust](./0083-project-zero-trust.md), [email](./0078-email-cf-native.md).
No code has changed. Code is cited at `8dbf405c9`; `api/src/` means `platform/packages/api/src/`.
The login re-check is cited from open PR [#1272](https://github.com/voidzero-dev/void/pull/1272)
at `6f5cd567f`.

## Problem

On an installation where any employee can publish, projects pile up. Nothing deletes a project
except a person, so prototypes nobody opens keep their Worker scripts, Access applications,
custom hostnames and storage. When an owner leaves the company, nothing tells anyone: their
projects keep serving, and the obvious administrator action, deleting the departed account,
deletes every project they own, including ones a team still uses.

This record decides how the platform notices both cases, who it tells, and what it may do.
Nothing destructive happens by default.

## Today

### Deletion

- Deletion is always a person's action: `void project delete` (`docs/reference/cli/project.md:373`),
  the project route (`api/src/routes/delete.ts:13-48`), or a platform administrator through the
  dashboard or `void platform project delete <id>` (`api/src/operator/tenant-service.ts:1233-1265`).
  All three call `teardownProject` (`api/src/provisioning/cleanup.ts:1020-1125`), which cancels
  builds and scans, removes Cloudflare resources, the project's Access applications
  (`cleanup.ts:1081`), and then the rows.
- Deleting the row holds its slug and email alias for the former owner for 30 days, in the same
  transaction (`api/src/db/projects.ts:81-112`, table `held_project_names`,
  `api/src/schema.ts:430-438`). Data is gone; there is no undo.
- The one automatic deletion is for connected-app preview projects past `preview_expires_at`,
  reaped by the hourly cron (`cleanup.ts:1128-1159`, called at `api/src/index.ts:968`). It is the
  precedent for a scheduled lifecycle job: claim the row, then run the normal teardown.

### Suspension

- Suspension is per account, not per project. `void platform user suspend` stamps every owned
  project's routing entry and `project-suspended:<id>` key, which stops requests, cron and queue
  delivery (`api/src/operator/tenant-service.ts:1141-1187`, `api/src/suspension.ts:22-28`,
  `api/src/routing.ts:421`). Data stays. Restore clears it (`tenant-service.ts:1189-1231`).
- Dispatch answers any non-quota suspension with HTTP 429 `usage limit exceeded`
  (`platform/packages/dispatch/src/index.ts:956-963`), which is wrong for anything but a quota.

### Transfer and departure

- Only a platform administrator can transfer a project
  (`api/src/operator/tenant-service.ts:890-984`). The former owner becomes a project admin
  (`tenant-service.ts:980`), CI deploy credentials are revoked, and the new owner's plan and
  `maxProjects` apply (`docs/guide/platform/administration/projects.md`, "Transferring Project
  Ownership").
- #1272 re-checks admission at every login. A refused login revokes the account's sessions and the
  CI deploy credentials it issued (`api/src/auth/identities.ts:250-262` at `6f5cd567f`). But a
  person who left never tries to sign in, so the re-check never runs for them. Nothing is recorded
  on the account either way. The admission preview can name accounts a policy change will refuse,
  except "those who left a company login's groups or domain, which only the sign-in can see"
  (`identities.ts:132-137`). See [Identity sources](#identity-sources).
- Until then the departed person's projects keep serving, and CI credentials they issued keep
  deploying. Their platform sessions last until expiry, unless company admission through Access is
  on, which ties each session to a live Access identity (`api/src/schema.ts:286-288`).
- The administrator's tools for a departed account are all account-wide: suspending it stops every
  project it owns, and deleting it tears them all down, eight per request
  (`tenant-service.ts:1270-1344`). Neither looks at whether a project has other members.

### Identity sources

- Login methods are `github`, `google`, `oidc` and `cloudflare-access`
  (`packages/platform/src/authentication.ts:4`). Separately, an installation can put a Cloudflare
  Access company gate in front of the API and dashboards
  (`docs/guide/platform/administration/access.md:88-100`).
- Only OIDC and Access logins can require a group
  (`packages/platform/src/authentication.ts:312-314`). The platform asks for the `groups` scope
  and reads the claim from the token at sign-in, and only then
  (`api/src/auth/oidc.ts:142-147,214-230`). GitHub and Google logins carry no group.
- Nothing in the platform speaks SCIM, and no login method pushes deprovisioning. Every identity
  fact the platform has is from the person's last sign-in.
- Cloudflare Zero Trust accepts SCIM 2.0 from any SAML or OIDC identity provider
  ([SCIM provisioning](https://developers.cloudflare.com/cloudflare-one/team-and-resources/users/scim/)).
  With **Enable user deprovisioning**, removing a user "revokes their active Access sessions", and
  it can also revoke sessions after group changes. Access still decides logins from the token, not
  from SCIM groups. So on an installation with an Access gate and SCIM into Cloudflare, a departed
  person loses the gate within minutes, but the platform isn't told: their account, CI credentials
  and projects are unchanged.
- Cloudflare's API lists an identity provider's SCIM users with an `active` field
  ([List SCIM User resources](https://developers.cloudflare.com/api/resources/zero_trust/subresources/identity_providers/subresources/scim/subresources/users/methods/list/),
  generally available). It filters by username, email or ID, not by `active`, and returns no
  groups. The
  [population viewer](https://developers.cloudflare.com/cloudflare-one/team-and-resources/users/scim-population-viewer/)
  warns that `active` "does not indicate ... whether the latest provisioning request succeeded".
  Not verified against an account: whether a SCIM user's `id` or `externalId` equals the `sub`
  of that person's Access token. Matching the two may need the email.

### What the platform knows about use

- **Last deploy:** `deployments.deployed_at` and `projects.active_deployment_id`
  (`api/src/schema.ts:398,703`). Kept.
- **Requests:** one Analytics Engine row per dispatched request in `void_requests`, indexed by
  project ID, with bot labels on page views only (`platform/packages/dispatch/src/metering.ts:38-89`,
  written at `dispatch/src/index.ts:1022-1035`). Kept three months.
- **Every invocation:** one tail Worker row per tenant event in `void_logs`, including cron, queue
  and email, indexed by `user-<slug>` (`platform/packages/tail/src/index.ts:66-87,117-137`).
  Kept three months.
- **Owner's last sign-in:** `platform_login_identities.last_authenticated_at`
  (`api/src/schema.ts:254`). Kept.
- **Ownership history and team:** `project_ownership_periods`, `project_members`
  (`api/src/schema.ts:494-584`). Kept.

Nothing stores a project's last request in PostgreSQL, so "no requests for a year" can't be
answered today: Analytics Engine keeps three months. Requests to a protected project reach dispatch
only after Access admits the visitor, so on protected projects every counted request is a person
or service token. Public projects also count crawlers.

### Notifications

- Platform email is optional: `sendEmail` throws when the installation has no `EMAIL` binding
  (`api/src/email.ts:127-136`). Existing mails are invitations, deploy failures, error alerts and
  security notices.
- `resolveProjectAdminRecipients` (owner and project admins) and
  `resolveInstallationAdminRecipients` already exist (`api/src/security/recipients.ts:98,217`).
  Suspended and email-less users are skipped (`recipients.ts:33-41`).

### What an idle project costs

An idle project has no request or CPU charges. What it still holds, from Cloudflare's public
limits pages (not checked against an account):

- **Worker scripts.** Each deployment is its own script, `user-<slug>-<deploymentId>`
  (`api/src/naming.ts:5-7`), and up to `retainedDeployments` are kept. Workers for Platforms
  bills scripts beyond an included count.
- **Access applications.** With Zero Trust on, each public project has a public exception and each
  project with managed custom domains has its own application
  (`docs/guide/platform/administration/zero-trust.md:184-193`). The account default is 500. This
  is the scarce one: past it, new public projects and custom domains fail.
- **Custom hostnames.** Billed beyond an included count. Slug hostnames share one wildcard DNS record
  (`docs/guide/platform/installation/domains.md:146`), so there's no per-project DNS cost.
- **D1, KV, R2, Durable Objects.** Storage billed by size above each product's included amount.
  An empty prototype costs close to nothing; a forgotten one with data does not. The platform
  doesn't measure sizes; [#1288](https://github.com/voidzero-dev/void/pull/1288) removes
  the unenforced storage limits.
- **Plan slots.** Every project counts against the owner's `maxProjects`.

So per idle project the bill is small. The real costs are the Access application budget, plan
slots, and stale apps that keep serving old code under the company's domain with nobody to patch
them.

## 1. Finding unused projects

A project is **idle** when, for the whole window, it had no live deploy, no request, and no other
invocation (cron, queue, email). Default window: 90 days, the most Analytics Engine can answer on
day one.

- A daily step in the hourly cron runs one grouped Analytics Engine query per dataset for the last
  two days (`max(timestamp)` per index) and writes `last_active_at` per project to PostgreSQL. It
  goes through the existing Cloudflare read budget. Persisting it lets the window exceed three
  months later.
- `last_active_at` is the latest of: live deploy, request, invocation, and a project admin choosing
  **Keep** (below). The first run backfills from 90 days of data. A project created less than one
  window ago is never idle.
- Bot traffic counts as activity. That errs toward keeping a project, which is the safe direction:
  a public project only crawlers visit stays unflagged. Excluding bots needs bot labels on every
  row, not only page views; it can come later if installations ask.
- **Keep** resets the clock. It's the only exemption: a quarterly report's owner clicks it once a
  quarter, and nobody maintains a list of pinned projects.

## 2. Owners who leave

A project's owner is **gone** when the account is suspended by an administrator, deleted,
refused at sign-in, or deactivated in the identity provider. The platform learns of it from:

- **The identity provider**, through SCIM (section 3). The only source that doesn't wait for the
  person to come back.
- **Refusal at sign-in** (#1272): record `admission_refused_at` on the account when it is refused,
  and clear it if it is admitted again. Today the refusal leaves no trace.
- **A policy change**: the admission preview already names accounts the new policy refuses. Applying
  the change marks them refused too.
- **An administrator** suspending or removing the account.

Not signing in is not a departure: CI deploys and a busy app need no sign-in. "Owner hasn't signed
in for 180 days" is shown next to the owner in the admin dashboard, but it marks nothing.

Without SCIM, a departure in the identity provider stays invisible until the person tries to sign
in. Those installations can suspend the account from their offboarding process with
`void platform user suspend`; the docs say so.

**Who becomes responsible.** The project's team stays as it is. The admin dashboard proposes the
longest-standing project admin as the new owner, and a platform administrator applies it with the
existing transfer. With no project admin, the project lands on the platform administrators' list.
Transfer stays administrator-only: it moves plan limits and billing attribution, and it can be refused
by `maxProjects`.

**Account removal stops destroying team projects.** `void platform user delete` and suspension list
owned projects that have other members. Deletion refuses while any exist, until they are transferred
or the operator passes `--include-shared-projects`. Suspension of a gone owner suggests transferring
those projects first.

## 3. Hearing about departures from the identity provider (SCIM)

### Options

**(a) A SCIM 2.0 endpoint on the platform API.** The identity provider (Okta, Entra ID, Google
Workspace through SAML, or any SCIM client) pushes Users to
`https://<api>/scim/v2/<connection-id>/`.

- Works with every SCIM provider, whatever login method the installation uses, with or without
  Zero Trust. Changes arrive within the provider's push delay.
- Costs a new public surface: a bearer token per SCIM connection, the SCIM details providers
  disagree on (Entra's PATCH shapes, filter syntax), and, when the company gate is on, an Access
  Bypass application for the `/scim/` path, because the provider can't sign in to Access.

**(b) Read `active` from Cloudflare's SCIM users API.** For installations whose provider already
pushes SCIM to Cloudflare Zero Trust, the hourly cron lists the identity provider's SCIM users
with the Zero Trust token the platform already holds and marks accounts whose user is inactive or
gone.

- No new endpoint, no new secret in the provider, nothing for the provider's administrators to set
  up if SCIM into Cloudflare exists.
- Only for installations that use Cloudflare Zero Trust with SCIM. Polling, so up to an hour late.
  No groups. Matching probably needs the email (see [Identity sources](#identity-sources)), and
  `active` isn't proof the last push succeeded. A user removed from the provider's scope may vanish
  rather than turn inactive, so absence must count as departure, which turns any listing bug into
  a mass departure.

**(c) Poll each identity provider's directory API** (Okta Users, Microsoft Graph, Google
Directory). One integration and one credential per provider, each with its own rate limits and
paging. Rejected: (a) gets the same facts in one standard protocol.

**Decision: (a).** It is the only option that works for every installation, and SCIM is what
identity providers already use to tell applications someone left. (b) stays an idea for
Access-only installations; both would write the same record, so it can be added later without
changing anything downstream.

### The endpoint

- **Setup.** `void platform config scim create --login <connection-id>` creates a SCIM connection
  tied to one login method and prints the base URL and a bearer token once. The platform stores
  only the token's hash. `rotate` issues a second token and `--revoke-previous` ends the first;
  `delete` removes the connection and its directory records. The admin dashboard's **People →
  Access** page shows each connection's last push and the counts of matched, unmatched and inactive
  users.
- **Auth.** `Authorization: Bearer <token>`, compared by hash, scoped to that connection's path. A
  token can't read or change another connection, accounts, or projects.
- **Minimum resources.** Users only: `GET /Users` with `filter=userName eq "..."` (providers look
  up before creating), `GET /Users/{id}`, `POST /Users`, `PUT` and `PATCH /Users/{id}` (at least
  `replace active`), `DELETE /Users/{id}`, and a static `GET /ServiceProviderConfig`. No Groups, no
  bulk, no sorting, no `/Me`.
- **What it stores.** A `directory_users` row per SCIM user: connection, SCIM `id` (the platform's),
  `externalId`, `userName`, primary email, `active`, the matched platform account (nullable), and
  `deactivated_at`. A SCIM `POST` for someone with no platform account stores the row and creates
  no account; accounts are still created at first sign-in, which then matches the row.
- **Matching.** A row matches the account that has an identity on the connection's login method
  whose subject equals `externalId`, or, if the connection is set to match by email, whose verified
  email equals the SCIM primary email. Creating the connection previews both and shows how many
  accounts each would match before anything is enforced.
- **Idempotency.** Every write is keyed by the SCIM `id` or, on `POST`, by `externalId` and
  `userName`: a repeated `POST` returns the existing row with 200 rather than 409, and a repeated
  deactivate changes nothing. `deactivated_at` keeps the first time. Side effects run in the same
  transaction as the state change, so a retried push never repeats them.

### What `active: false` does

`PATCH active=false`, `PUT` with `active: false`, and `DELETE` all mean the same thing. For a
matched account, in one transaction:

1. Record the departure (`deactivated_at`, source `scim`). The account is **gone** for section 2:
   its projects appear on the ownerless list and the owner-transfer flow starts, with project
   admins and platform administrators notified.
2. Revoke the account's login sessions (and with them OAuth grants and operator sessions), as a
   #1272 refusal does.
3. Revoke the CI deploy credentials the account issued, also as a refusal does (open decision 8).
4. Refuse its sign-in while the row is inactive, whatever the login method says.

It suspends nothing and deletes nothing: suspending the account would stop every project it owns.
The account's role on other people's projects stays until an administrator removes it, so a
returning contractor keeps their memberships.

`active: true` clears `deactivated_at` and lets the person sign in again. Sessions and credentials
stay revoked. An unmatched row does nothing until an account matches it.

### How it fits with admission (#1272)

SCIM deactivation is one more reason admission refuses, checked at sign-in like the others, and it
is the only one that also acts without a sign-in. A person removed from a required group but still
active in the directory is unchanged: #1272 refuses them at their next sign-in, as today. Pushing
Groups would close that gap, but it means implementing Group resources and member PATCH operations
for one narrower case, so it waits until an installation needs it (see ideas).

## 4. Telling someone

| When                                       | Who                                     | How                                                                       |
| ------------------------------------------ | --------------------------------------- | ------------------------------------------------------------------------- |
| Project becomes idle                       | Owner and project admins                | Email, project page banner, notice on `void deploy` / `void project list` |
| 7 days before any configured action        | Owner and project admins                | Email and banner, with the date and a **Keep** button                     |
| Owner gone (any source, including SCIM)    | Project admins; platform administrators | Email; admin dashboard                                                    |
| Weekly, when anything is idle or ownerless | Platform administrators                 | One digest email                                                          |

- Recipients reuse `resolveProjectAdminRecipients` and `resolveInstallationAdminRecipients`, so a
  gone owner is skipped automatically.
- Without platform email, the dashboard banner, CLI notices and the admin list are the only
  channels, and no action that stops a project may be configured: `void platform config lifecycle`
  refuses `--idle-action suspend` without email, so nobody is suspended unwarned.
- The admin dashboard gets a **Lifecycle** view: idle and ownerless projects with last activity,
  owner (avatar, last sign-in, state), members, Access applications held, and the scheduled action.
  `void platform project list --idle` and `--ownerless` print the same.

## 5. What happens next

| Action      | Serves | Data      | Name                              | Frees                                       | Undo                                         |
| ----------- | ------ | --------- | --------------------------------- | ------------------------------------------- | -------------------------------------------- |
| **Flag**    | Yes    | Kept      | Owned                             | Nothing                                     | Activity or **Keep**                         |
| **Suspend** | No     | Kept      | Owned                             | Request and CPU; stops stale code serving   | **Resume**, a deploy, or **Keep**: immediate |
| **Archive** | No     | Kept      | Owned                             | Access applications, hostnames, old scripts | Redeploy, re-validate domains                |
| **Delete**  | No     | Destroyed | Held 30 days for the former owner | Everything, including the plan slot         | None                                         |

- **Flag** is the default for new and existing installations. It changes nothing a visitor sees.
- **Suspend** is new per-project suspension with reason `idle`. The routing entry and
  `project-suspended:<id>` key already work per project; only the account-wide caller is new.
  Dispatch answers with a 503 page that says the project is paused and whom to ask, instead of the
  429 quota body. Cron and queues pause as for account suspension, so queue messages expire after
  their retries; the 7-day warning says so. Any project admin resumes it. Opt-in per installation.
- **Archive** is not built. What it would free beyond suspension is small (a few scripts) or
  costly to undo (custom hostnames need re-validation). Deleting scripts also risks Durable Object
  data, which lives with the classes the scripts define. See ideas below.
- **Delete** runs the existing `teardownProject` after the project has been suspended for a
  configured number of days, with emails at suspension and 7 days before. The 30-day name hold
  starts at deletion, so the name stays with the former owner. Off by default; turning it on is an
  explicit operator choice and the CLI states that data can't be recovered.

A gone owner alone never suspends or deletes: a busy team app whose owner left must keep serving.
It only flags and notifies. If the project is also idle, the idle policy applies.

Operator setting, one place:

```sh
void platform config lifecycle --idle-after 90d --idle-action flag
void platform config lifecycle --idle-action suspend --delete-suspended-after 60d
void platform config lifecycle --delete-suspended-after off
```

Defaults for new and existing installations: `--idle-after 90d --idle-action flag
--delete-suspended-after off`. An upgrade only starts recording activity and showing flags.

## Open decisions

1. **Default action.** Recommended: flag only, everywhere, on upgrade and for new installations.
   Alternative: suspend by default on new installations; rejected because a wrong guess takes down
   a working app with no one watching.
2. **Persisted data.** Recommended: a `project_activity` table (`project_id`, `last_active_at`,
   `last_active_kind`, `idle_since`, `kept_by`, `notified_at`, `scheduled_action_at`) and
   `users.admission_refused_at`. Alternative: columns on `projects`; rejected to keep the daily
   write off the hot project row.
3. **Window.** Recommended: 90 days, configurable. Shorter windows flag seasonal tools; longer ones
   can't be answered until the platform has stored more than three months.
4. **Account deletion with shared projects.** Recommended: refuse until they're transferred or
   `--include-shared-projects` is passed. This changes an existing command's behavior for
   operators who script it.
5. **Automatic deletion.** Recommended: possible only after suspension, opt-in, at least 30 days
   suspended, with two emails. Never directly from idle.
6. **Who resumes and keeps.** Recommended: any project admin and the owner. Collaborators can
   deploy, and a deploy resumes, so they can too in effect.
7. **SCIM endpoint over Cloudflare's SCIM API.** Recommended: (a), the platform's own endpoint,
   for every installation. Alternative: (b) first, since it needs no new endpoint; rejected because
   it only covers installations with Zero Trust SCIM and must treat a missing user as departed.
8. **Can SCIM deactivation alone revoke a person's CI tokens?** Recommended: yes, the same as a
   refusal at sign-in. A departed person's token deploying to a team's project is the risk SCIM is
   meant to close; the team sees which tokens were revoked and creates new ones. Alternative:
   revoke sessions only and list the tokens for an administrator, which leaves them working until
   someone acts.
9. **How SCIM users match accounts.** Recommended: `externalId` equals the login subject by default,
   email as an explicit per-connection choice, with a preview before enforcement. Email is what most
   providers can send without mapping, but the platform doesn't link accounts by email elsewhere.
10. **Does SCIM create accounts?** Recommended: no. Accounts still start at first sign-in, so plan
    defaults, admission and project limits keep one entry point. SCIM only records and deactivates.
11. **Does an inactive directory row block sign-in?** Recommended: yes, whatever the login method
    says. Otherwise a person removed from the directory but still able to use, for example, a
    personal GitHub login keeps their account.

## Phases

Each is a later PR with docs in `administration/projects.md` and the CLI reference.

1. **Activity record.** `project_activity`, the daily Analytics Engine step with backfill, "Last
   active" on the admin project list and project page, `void platform project list --idle`. No
   notifications, no actions.
2. **Owners who leave.** `admission_refused_at` from #1272 and from applied policy changes,
   the ownerless list, the proposed new owner in the transfer preview, and the shared-project guard
   on account deletion and suspension.
3. **SCIM deprovisioning.** SCIM connections with `void platform config scim` and the
   admin page, the Users endpoint, `directory_users`, matching with its preview, and `active: false`
   feeding the gone-owner record, session and credential revocation, and sign-in refusal. The
   Access path bypass when the company gate is on. Docs in `administration/access.md` with setup
   steps for Okta and Entra ID.
4. **Notifications and Keep.** Idle and ownerless emails, the weekly digest, the banner and CLI
   notices, the **Keep** action, and the Lifecycle view.
5. **Project suspension.** Reason `idle`, the 503 page (and a correct body for administrator
   suspensions), resume, and `void platform config lifecycle --idle-action suspend`.
6. **Opt-in deletion.** `--delete-suspended-after`, reusing `teardownProject` from the cron the
   way preview reaping does.

<details>
<summary>Ideas we're not building</summary>

- **Archive** (release Access applications, hostnames and old scripts, keep data). Reconsider if
  installations hit the Access application limit; the cheap version is dropping a suspended public
  project's public exception and recreating it on resume.
- **SCIM Groups**, so leaving a required group acts without a sign-in. Add when an installation
  scopes logins by group but doesn't deactivate departed users in the directory.
- **Reading Cloudflare's SCIM users API** (option b) for Access-only installations that already
  push SCIM to Cloudflare. It would write the same `directory_users` record.
- **Polling identity provider directories** (option c).
- **SCIM-provisioned accounts** and role or plan assignment from the directory.
- **Automatic ownership transfer** to a project admin. Transfer moves plan limits and can fail on
  `maxProjects`; an administrator should see it.
- **Storage-size thresholds** ("idle and holding over 1 GB"). Needs the per-resource size reads
  that 0101 deferred to its own record.
- **Excluding bot traffic from activity.** Needs bot labels on every request row.
- **Per-project exemption lists.** **Keep** covers it without a second concept.
- **Charging back idle cost to owners.** Plans don't bill users.

</details>

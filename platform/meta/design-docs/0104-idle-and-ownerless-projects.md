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
  (`identities.ts:132-137`). There is no SCIM or identity-provider sync.
- Until then the departed person's projects keep serving, and CI credentials they issued keep
  deploying. Their platform sessions last until expiry, unless company admission through Access is
  on, which ties each session to a live Access identity (`api/src/schema.ts:286-288`).
- The administrator's tools for a departed account are all account-wide: suspending it stops every
  project it owns, and deleting it tears them all down, eight per request
  (`tenant-service.ts:1270-1344`). Neither looks at whether a project has other members.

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

A project's owner is **gone** when the account is suspended by an administrator, deleted, or
refused at sign-in. The platform learns of it from:

- **Refusal at sign-in** (#1272): record `admission_refused_at` on the account when it is refused,
  and clear it if it is admitted again. Today the refusal leaves no trace.
- **A policy change**: the admission preview already names accounts the new policy refuses. Applying
  the change marks them refused too.
- **An administrator** suspending or removing the account.

Not signing in is not a departure: CI deploys and a busy app need no sign-in. "Owner hasn't signed
in for 180 days" is shown next to the owner in the admin dashboard, but it marks nothing.

Groups or domain changes that happen in the identity provider stay invisible until the person tries
to sign in. Installations that need same-day detection can suspend the account from their offboarding
process with `void platform user suspend`; the docs say so.

**Who becomes responsible.** The project's team stays as it is. The admin dashboard proposes the
longest-standing project admin as the new owner, and a platform administrator applies it with the
existing transfer. With no project admin, the project lands on the platform administrators' list.
Transfer stays administrator-only: it moves plan limits and billing attribution, and it can be refused
by `maxProjects`.

**Account removal stops destroying team projects.** `void platform user delete` and suspension list
owned projects that have other members. Deletion refuses while any exist, until they are transferred
or the operator passes `--include-shared-projects`. Suspension of a gone owner suggests transferring
those projects first.

## 3. Telling someone

| When                                       | Who                                     | How                                                                       |
| ------------------------------------------ | --------------------------------------- | ------------------------------------------------------------------------- |
| Project becomes idle                       | Owner and project admins                | Email, project page banner, notice on `void deploy` / `void project list` |
| 7 days before any configured action        | Owner and project admins                | Email and banner, with the date and a **Keep** button                     |
| Owner gone                                 | Project admins; platform administrators | Email; admin dashboard                                                    |
| Weekly, when anything is idle or ownerless | Platform administrators                 | One digest email                                                          |

- Recipients reuse `resolveProjectAdminRecipients` and `resolveInstallationAdminRecipients`, so a
  gone owner is skipped automatically.
- Without platform email, the dashboard banner, CLI notices and the admin list are the only
  channels, and no action that stops a project may be configured: `void platform config lifecycle`
  refuses `--idle-action suspend` without email, so nobody is suspended unwarned.
- The admin dashboard gets a **Lifecycle** view: idle and ownerless projects with last activity,
  owner (avatar, last sign-in, state), members, Access applications held, and the scheduled action.
  `void platform project list --idle` and `--ownerless` print the same.

## 4. What happens next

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

## Phases

Each is a later PR with docs in `administration/projects.md` and the CLI reference.

1. **Activity record.** `project_activity`, the daily Analytics Engine step with backfill, "Last
   active" on the admin project list and project page, `void platform project list --idle`. No
   notifications, no actions.
2. **Owners who leave.** `admission_refused_at` from #1272 and from applied policy changes,
   the ownerless list, the proposed new owner in the transfer preview, and the shared-project guard
   on account deletion and suspension.
3. **Notifications and Keep.** Idle and ownerless emails, the weekly digest, the banner and CLI
   notices, the **Keep** action, and the Lifecycle view.
4. **Project suspension.** Reason `idle`, the 503 page (and a correct body for administrator
   suspensions), resume, and `void platform config lifecycle --idle-action suspend`.
5. **Opt-in deletion.** `--delete-suspended-after`, reusing `teardownProject` from the cron the
   way preview reaping does.

<details>
<summary>Ideas we're not building</summary>

- **Archive** (release Access applications, hostnames and old scripts, keep data). Reconsider if
  installations hit the Access application limit; the cheap version is dropping a suspended public
  project's public exception and recreating it on resume.
- **SCIM or identity-provider sync** to learn of departures the day they happen. Large, and
  provider-specific; offboarding scripts can call `void platform user suspend` today.
- **Automatic ownership transfer** to a project admin. Transfer moves plan limits and can fail on
  `maxProjects`; an administrator should see it.
- **Storage-size thresholds** ("idle and holding over 1 GB"). Needs the per-resource size reads
  that 0101 deferred to its own record.
- **Excluding bot traffic from activity.** Needs bot labels on every request row.
- **Per-project exemption lists.** **Keep** covers it without a second concept.
- **Charging back idle cost to owners.** Plans don't bill users.

</details>

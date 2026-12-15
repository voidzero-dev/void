---
title: What happens to unused projects and projects whose owner left
status: proposed
created: 2026-12-15
---

# What happens to unused projects and projects whose owner left

Background: [employee publishing restrictions](https://github.com/voidzero-dev/void/pull/1253)
(0101, proposed), [installation plans](./0090-installation-plans.md),
[project teams and ownership](./0080-project-teams.md),
[project Zero Trust](./0083-project-zero-trust.md). No code has changed.

## The problem

On an installation where any employee can publish, projects pile up. Only a person can delete a
project, so prototypes nobody opens keep running, keep their storage, and keep counting against
limits. The tightest of those is Cloudflare's default of 500 Access applications per account,
which public projects and custom domains use up.

When an owner leaves the company, nothing notices. The login re-check in #1272 only runs when
someone signs in, and a person who left never does. Their projects keep serving and the CI tokens
they created keep deploying. An administrator who deletes the departed account deletes every
project it owns, including the ones a team still uses.

We want the platform to notice both cases, tell the people who can act, and never destroy anything
unless an operator asked for it.

## What we'd build

### Notice projects nobody uses

A project is idle when it has had no deploy, no request and no other invocation (cron, queue or
email) for 90 days.

The platform already records all of this. Deploys are in PostgreSQL. Every request and every
invocation is written to Analytics Engine, which keeps data for three months. A daily job reads the
last two days from Analytics Engine and saves each project's last activity in PostgreSQL, so later
we can use windows longer than three months. The first run backfills from the full three months.
New projects are never idle in their first 90 days.

Bot traffic counts as activity, so a public project only crawlers visit stays unflagged. That errs
on the safe side.

Project admins get a **Keep** button that counts as activity. It is the only exemption: a tool used
once a quarter needs one click a quarter, and nobody maintains a list of pinned projects.

### Notice when an owner leaves

An owner is gone when their account is deactivated in the identity provider (next section),
refused at sign-in by #1272, or suspended or deleted by an administrator. Today a refusal leaves no
trace on the account, so we'll record it. When an administrator changes the admission policy, the
accounts its preview says it will refuse are marked too.

Not signing in doesn't count. CI deploys and busy apps need no sign-in. The admin dashboard shows
"hasn't signed in for 180 days" next to an owner, but that marks nothing.

The project's team stays as it is. The admin dashboard suggests the longest-standing project admin
as the new owner, and a platform administrator applies the existing transfer. Projects with no
project admin go to the platform administrators' list. Transfer stays with administrators because
it moves plan limits and can be refused by the new owner's project limit.

Account removal stops destroying team projects. Deleting an account is refused while it owns
projects that have other members, until those are transferred or the operator passes
`--include-shared-projects`. Suspending such an account suggests transferring first, because
suspension stops every project the account owns.

### Hear about departures from the identity provider

Only the identity provider knows someone left before they try to sign in. We'll add a SCIM 2.0 endpoint to the platform API that providers such as Okta and Entra ID
push users to.

An operator creates a SCIM connection for one login method:

```sh
void platform config scim create --login <connection-id>
```

This prints the endpoint URL and a bearer token once. The platform stores only the token's hash,
and a token reaches only its own connection. The admin dashboard shows each connection's last push
and how many users matched an account.

We implement only the Users resource: look up by `userName`, create, replace, update `active`, and
delete, plus the static service provider configuration. No Groups and no bulk operations. Every
write is keyed by the SCIM ID, so a provider retrying a push changes nothing the second time.

A SCIM user matches the account that signed in through that login method with the same subject as
the user's `externalId`. A connection can be set to match by email instead. Before anything is
enforced, creating the connection shows how many accounts each rule would match.

When a provider sets `active: false` or deletes a user, the platform:

- records the departure, which starts the owner flow above;
- ends the person's sessions;
- revokes the CI tokens they created;
- refuses their sign-in while the user stays inactive.

It doesn't suspend or delete anything, because suspending the account would stop every project it
owns. Setting `active: true` again lets the person sign in, and their old sessions and tokens stay
revoked. SCIM doesn't create accounts: people still start at their first sign-in.

When the company Access gate is on, the provider can't sign in to Access, so the platform adds an
Access Bypass application for the endpoint's path.

SCIM fits into admission as one more reason to refuse, and the only one that acts without a
sign-in. Someone removed from a required group but still active in the directory is still caught at
their next sign-in, as #1272 does today. Supporting SCIM Groups would close that gap, and we'll add
it when an installation needs it.

We considered two other ways to hear about departures:

- Reading the `active` flag from Cloudflare's SCIM API, for installations that already push SCIM to
  Zero Trust. It needs no new endpoint, but only covers those installations, is up to an hour late,
  and has to treat a user missing from the list as departed. A listing bug would then look like
  everyone leaving.
- Polling each provider's directory API (Okta, Microsoft Graph, Google). That's one integration and
  one credential per provider for facts SCIM already delivers in one standard.

### Tell the people who can act

| When                                     | Who                                     | How                                           |
| ---------------------------------------- | --------------------------------------- | --------------------------------------------- |
| A project becomes idle                   | Owner and project admins                | Email, banner on the project page, CLI notice |
| 7 days before a suspension or deletion   | Owner and project admins                | Email and banner, with the date and **Keep**  |
| An owner is gone                         | Project admins, platform administrators | Email and the admin dashboard                 |
| Weekly, if anything is idle or ownerless | Platform administrators                 | One digest email                              |

The CLI notice appears on `void deploy` and `void project list`. The admin dashboard gets a
lifecycle view of idle and ownerless projects, with last activity, the owner's avatar and state,
members, Access applications held, and any scheduled action.
`void platform project list --idle` and `--ownerless` show the same list.

Platform email is optional. Without it, only the dashboard and CLI can tell anyone, so the platform
refuses to turn on suspension and nobody is suspended without warning.

### What the platform does about it

| Action      | Keeps serving | Data      | Project name                      | Undo                                      |
| ----------- | ------------- | --------- | --------------------------------- | ----------------------------------------- |
| **Flag**    | Yes           | Kept      | Kept                              | Any activity or **Keep**                  |
| **Suspend** | No            | Kept      | Kept                              | **Resume**, a deploy or **Keep**, at once |
| **Delete**  | No            | Destroyed | Held 30 days for the former owner | None                                      |

Flagging changes nothing a visitor sees.

Suspension is opt-in. It stops one project, where suspension today stops every project of an
account. The routing data already works per project. Visitors see a page saying the project is paused and whom to ask, instead of today's
"usage limit exceeded". Cron and queues pause, so queue messages expire after their retries run
out, and the 7-day warning says so. Any project admin can resume it.

Deletion is a separate opt-in that only applies to projects already suspended for a set number of
days. It runs the same teardown as `void project delete`. The 30-day name hold starts then, so the
name stays with the former owner. Data can't be recovered, and the CLI says so when it's turned on.

An owner leaving never suspends or deletes a project on its own. A busy team app must keep
serving. If the project is also idle, the idle setting applies.

### Settings and defaults

New and existing installations start with these settings, so an upgrade only starts recording
activity and showing flags:

```sh
void platform config lifecycle --idle-after 90d --idle-action flag --delete-suspended-after off
```

An operator opts in with `--idle-action suspend` and, separately, `--delete-suspended-after 60d`.
SCIM stays off until an operator creates a connection.

## Open decisions

1. **Default action.** Recommended: flag only, for new installations and on upgrade. Suspending by
   default could take down a working app nobody is watching.
2. **Stored data.** Recommended: a `project_activity` table, a `directory_users` table for SCIM
   users, and a refusal time on accounts. Activity stays off the `projects` row because a daily job
   writes it.
3. **Idle window.** Recommended: 90 days, configurable. Shorter flags seasonal tools; longer can't
   be answered until we've stored more than three months.
4. **Deleting an account with shared projects.** Recommended: refuse unless they're transferred or
   `--include-shared-projects` is passed. This changes a command operators may script.
5. **Automatic deletion.** Recommended: opt-in, only after at least 30 days suspended, with two
   emails. Never straight from idle.
6. **Who can resume and keep.** Recommended: the owner and project admins. Collaborators can deploy,
   and a deploy resumes, so in effect they can too.
7. **How to hear from the identity provider.** Recommended: our own SCIM endpoint rather than
   Cloudflare's SCIM API, because it works on every installation.
8. **Can SCIM deactivation alone revoke someone's CI tokens?** Recommended: yes, as a refusal at
   sign-in already does. Otherwise a departed person's token keeps deploying until an administrator
   acts.
9. **Matching SCIM users to accounts.** Recommended: by `externalId` and login subject, with email
   as a per-connection choice. The platform doesn't link accounts by email anywhere else.
10. **Does SCIM create accounts?** Recommended: no, so admission and plan limits keep one entry
    point.
11. **Does an inactive SCIM user block sign-in?** Recommended: yes, whatever the login method says.
    Otherwise someone removed from the directory could keep signing in with, say, GitHub.

## How it works today

**Deleting.** `void project delete`, the admin dashboard and `void platform project delete` all
run the same teardown, which also removes the project's Access applications. The only automatic
deletion is for expired connected-app previews, removed by the hourly cron. Scheduled cleanup
would follow that pattern.

**Suspending.** Account suspension stops requests, cron and queues for every project the account
owns and keeps their data. Visitors get HTTP 429 "usage limit exceeded", whatever the reason.

**Signing in.** Only OIDC and Cloudflare Access logins can require a group, and groups are read from
the token at sign-in. Sessions of someone who left last until they expire, unless the company
Access gate is on. Cloudflare Zero Trust accepts SCIM and ends a deprovisioned person's Access
sessions, but it doesn't tell the platform. We haven't checked against an account whether a
Cloudflare SCIM user's ID matches the subject in that person's Access token.

**Activity.** Dispatch writes a row per request, with bot labels on page views only, and the tail
Worker writes a row per invocation. Requests to protected projects only reach dispatch after Access
lets the visitor in, so there every counted request is a person or a service token.

**Cost of an idle project.** No request or CPU cost. It still holds a Worker script per retained
deployment, an Access application if it's public or has custom domains, its custom hostnames, its
stored data (which the platform doesn't measure), and a slot in its owner's project limit.

## Phases

Each is a later PR with its docs.

1. **Activity record.** Save each project's last activity, show "last active" in the admin
   dashboard, and add `void platform project list --idle`. No notifications or actions.
2. **Owners who leave.** Record refusals, show the ownerless list and the suggested new owner, and
   guard account deletion and suspension.
3. **SCIM.** SCIM connections, the Users endpoint, matching with its preview, and what deactivation
   does. Setup guides for Okta and Entra ID.
4. **Notifications and Keep.** Emails, the weekly digest, the banner and CLI notices, **Keep**, and
   the lifecycle view.
5. **Project suspension.** Per-project suspension, the paused page (and a correct message for
   administrator suspensions), resume, and `--idle-action suspend`.
6. **Opt-in deletion.** `--delete-suspended-after`, run from the hourly cron like preview cleanup.

<details>
<summary>Ideas we're not building</summary>

- **Archiving**, which would release Access applications, hostnames and old scripts but keep data.
  It frees little beyond suspension and risks Durable Object data. If installations hit the Access
  application limit, a suspended public project could drop its Access application until resumed.
- **SCIM Groups**, until an installation scopes logins by group but doesn't deactivate people.
- **Creating accounts or assigning roles from SCIM.**
- **Automatic ownership transfer**, which moves plan limits and can fail.
- **Thresholds on storage size**, which need the size reads 0101 left for a later record.
- **Excluding bot traffic from activity**, which needs bot labels on every request.
- **Charging idle cost back to owners.** Plans don't bill users.

</details>

## Code references

Cited at `8dbf405c9`. `api/` is `platform/packages/api/src/`. #1272 is cited at `6f5cd567f`.

Deleting:

- teardown: `api/provisioning/cleanup.ts:1020-1125`
- name hold: `api/db/projects.ts:81-112`
- preview cleanup from the hourly cron: `api/provisioning/cleanup.ts:1128-1159`, `api/index.ts:968`

Suspending:

- account suspension: `api/operator/tenant-service.ts:1141-1187`
- per-project routing key: `api/suspension.ts:22-28`
- 429 for every suspension: `platform/packages/dispatch/src/index.ts:956-963`
- account deletion deletes all owned projects: `api/operator/tenant-service.ts:1270-1344`

Owners leaving:

- transfer: `api/operator/tenant-service.ts:890-984`
- refusal ends sessions and CI tokens (#1272): `api/auth/identities.ts:250-262`
- sessions tied to the Access identity: `api/schema.ts:286-288`

Identity providers:

- login methods and group support: `packages/platform/src/authentication.ts:4,312-314`
- groups read at sign-in: `api/auth/oidc.ts:214-230`
- Cloudflare [SCIM provisioning](https://developers.cloudflare.com/cloudflare-one/team-and-resources/users/scim/)
  and [SCIM users API](https://developers.cloudflare.com/api/resources/zero_trust/subresources/identity_providers/subresources/scim/subresources/users/methods/list/)

Knowing a project is used:

- request rows: `platform/packages/dispatch/src/metering.ts:38-89`
- invocation rows: `platform/packages/tail/src/index.ts:66-87`
- last deploy: `api/schema.ts:703`
- one script per deployment: `api/naming.ts:5-7`
- Access applications per project: `docs/guide/platform/administration/zero-trust.md:184-193`

Email:

- optional platform email: `api/email.ts:127-136`
- recipients: `api/security/recipients.ts:98,217`

---
title: Restrictions for installations where any employee can publish
status: proposed
created: 2026-12-13
---

# Restrictions for installations where any employee can publish

Background: [project Zero Trust](./0083-project-zero-trust.md),
[installation plans](./0090-installation-plans.md),
[platform login](./0080-platform-login-methods.md),
[security audits](./0095-security-audits.md). Cross-project Access token replay and
`__VOID_PROXY_TOKEN` are covered by the
[0102 cross-project Access token replay](./0102-cross-project-access-token-replay.md) record.
No code has changed. Code is cited at `f431ee36d`. `api/src/` means `platform/packages/api/src/`;
`administration/` and `installation/` mean the folders under `docs/guide/platform/`.

## Problem

A common setup is one installation for a company's internal apps, where any employee can sign in
and publish without approval. Data isolation between apps holds (see
[Already restricted](#already-restricted)). The defaults and approvals do not: any employee can
publish to the internet, spend without limits, and take over names and hostnames others still
point at.

Each item is an **operator setting today** (works now; document it), a **new operator setting**
(code and a setting), or a **code fix** (a gap with no setting). Items are in priority order.

## 1. Going public needs a platform administrator

Today:

- New projects are public unless the operator passed `--protect-new-projects`
  (`administration/zero-trust.md:42`).
- Any project admin or owner can set `protected:false`; the route checks only the `settings`
  capability (`api/src/routes/project-zero-trust.ts:148-150`, `api/src/project-access.ts:14-19`).
- "Scan before a project goes public" is optional. With it on, a project admin or owner can still
  bypass the scan (`api/src/routes/project-zero-trust.ts:213-215`; skippable states in
  `api/src/security/public-gate-judge.ts:165-191`) and resolve their own urgent findings to clear
  the gate (`api/src/routes/project-security.ts:237-239`).

Proposal:

- **New operator setting** `zeroTrust.publicApproval: 'project' | 'admin'`. With `admin`, a
  request from anyone but a platform administrator to make a project public opens a public
  request (the record the scan gate already uses) instead of applying it. A platform administrator
  approves or rejects it in the admin dashboard or the CLI. Operators set it with
  `void platform zero-trust configure --public-approval admin|project` or the matching control on
  the admin dashboard's Zero Trust page. The setting also makes gate bypass and resolving or
  downgrading an urgent finding platform-administrator only.
- **Code fix**, new default: every `void platform zero-trust configure` run sends
  `protectNewProjects: flags.has('protect-new-projects')`
  (`packages/void/src/cli/operator-args.ts:922`), so a rerun without the flag makes new projects
  public again. `--protect-new-projects` and a new `--public-new-projects` set the value; with
  neither, a saved configuration keeps its value and a first configuration protects new projects.

Defaults: new installations that enable Zero Trust get protected new projects and `admin`
approval. Existing installations keep their saved `protectNewProjects`, and a missing
`publicApproval` reads as `project`, so nothing changes on upgrade.
`void platform zero-trust status --check` recommends both. Without Zero Trust every project is
public; the docs say so and recommend enabling it for internal installations.

Docs: `administration/zero-trust.md`, `administration/security-audits.md`.

## 2. Bounded quotas by default

Today:

- Self-hosted installations give new accounts the `custom` plan (`api/src/auth/identities.ts:187`,
  `api/src/plans.ts:72-77`). Its limits are all 0, meaning unlimited
  (`packages/platform/src/plans.ts:145-166`): AI, Images, Sandbox, Browser Run, CPU, retained
  deployments, builds.
- There is no per-account project limit, and the manifest accepts any number of D1, KV and R2
  bindings (`packages/deploy-core/src/validate.ts:196-204`).
- `d1StorageBytes`, `r2StorageBytes` and `kvStorageBytes` are shown on the admin user page, but
  nothing enforces them and the plans guide omits them.

Proposal:

- **Operator setting today**: copy a plan, set limits, and make it the signup default
  (`administration/plans.md`). Document this as the first step for an employee installation.
- **Code fix**: a built-in `standard` plan with `pro` limits, used as the initial self-hosted
  default instead of `custom`.
- **New operator setting** (plan limit) `maxProjects`, checked at project creation and ownership
  transfer. 0 is unlimited; `standard` uses 20.
- **New operator setting** (plan limit) `resourcesPerProject`: D1, KV, R2 and Queue resources a
  project may provision, counted from `resources` rows at deploy admission. 0 is unlimited;
  `standard` uses 20. It lives in the platform, not `deploy-core`, so native Cloudflare deploys
  don't change.
- **Code fix**: remove the three storage limits from the plan type, catalog parser and admin page.
  Enforcing them needs periodic size reads for every resource and deserves its own record. Saved
  catalogs that contain them still parse.

Defaults: `initialPlanDefaultFor` decides the signup default until a catalog is saved
(`api/src/plans.ts:61-77`), so changing it would silently move an existing installation's signup
default. The same PR adds a migration that saves the catalog with `custom` as default for any
installation that has accounts and no saved catalog. Existing accounts keep their plan. Projects
already above a new limit keep working; only new creates and new resources are refused.

Docs: `administration/plans.md`, `administration/projects.md`.

## 3. Plan CPU and subrequest limits on every entry point

**Code fix.** Fetch applies the routing entry's `limits`
(`platform/packages/dispatch/src/index.ts:2602-2610`), as do Workflows
(`api/src/managed-workflow-bridge.ts:26`), email
(`platform/packages/email-gateway/src/router.ts:300-302`), cron since
[#1235](https://github.com/voidzero-dev/void/pull/1235) (`api/src/cron-fires-queue.ts:57-59`, read
from the routing entry at line 178) and proxy since
[#1237](https://github.com/voidzero-dev/void/pull/1237)
(`platform/packages/proxy/src/dispatch.ts:111-113`). Three paths still run tenant code with no
limits:

- the queue relay (`platform/packages/dispatch/src/index.ts:2321`);
- the deploy's readiness probe and migration capability probe
  (`api/src/deploy/migrate-worker.ts:111,181`);
- the prerender prewarm, which renders the app's pages (`api/src/deploy/publish-worker.ts:338`).

A `queue:` routing entry holds the Worker name, project ID, queue name and proxy token
(`platform/packages/dispatch/src/index.ts:2296-2305`), with no slug or route key that leads to
the project's main entry. So each `queue:` entry carries the project's `limits` itself, and
every writer sets them: the publish-worker queue write, proxy-token rotation, and
`republishProjectOwnerState` on plan, ownership or suspension changes. The relay reads them at
delivery time, so messages already in a queue are limited once their entry carries limits. On
existing installations, `void platform system backfill-queue-tokens` also fills in missing limits
from the database. Until an entry is backfilled or rewritten by the next deploy or plan change, the
relay treats it as unlimited.

The deploy-time probes and prewarm run before the routing switch, so they compute the same limits
it does: `computeDispatchLimits` from the owner's plan and the manifest
(`api/src/deploy/publish-worker.ts:485-490`). Regression test: a project with `cpuMsPerRequest`
set gets its `limits` on each of these paths.

Deploy-time migrations stay exempt: the app migration and its reconcile, the auth migration and
legacy `/__void/migrate` (`api/src/deploy/migrate-worker.ts:229,270,282`). A migration killed
partway leaves the app in a state its owner can't diagnose. It is one call per deploy, and the
plan already bounds deploys.

## 4. Names

Today deleting a project hard-deletes the row (`api/src/db/resources.ts:178`), and the slug check
sees only live rows (`api/src/routes/projects.ts:3622-3624`). The next person to claim the name
gets its traffic, the OAuth callbacks registered for it, and mail to `<slug>@`. The reserved list
is static (`api/src/project-names.ts:21-63`) and does not follow the installation's configured API,
dashboard or proxy hostnames. Only five names are reserved as mailboxes
(`api/src/reserved-slugs.ts:28-34`).

Proposal:

- **Code fix**: deletion records the slug and email alias with the former owner for 30 days.
  Until then only the former owner or a platform administrator can claim them.
- **Code fix**: refuse a slug equal to the first label of a configured platform hostname under
  the application domain.
- **Code fix**: add role names (`it`, `hr`, `finance`, `legal`, `payroll`, `people`, `helpdesk`,
  `ceo`) to `RESERVED_SLUGS`, which applies to new projects. Not to `EMAIL_RESERVED_SLUGS`, which
  would stop mail for existing projects with those names.
- **Operator setting today**: to hold any other name, a platform administrator creates a
  placeholder project with that slug. No new setting: the derived labels and role names cover the
  common cases, and the docs describe the placeholder.

Defaults: all apply to new installations and on upgrade. Existing projects keep their names;
quarantine covers deletions after the upgrade.

Landed: the quarantine in [#1271](https://github.com/voidzero-dev/void/pull/1271), and the
hostname labels and role names in [#1274](https://github.com/voidzero-dev/void/pull/1274). For a
deeper hostname such as `api.internal.apps.example.com`, #1274 reserves the label directly under
the application domain (`internal`), which is the label a project slug would take.

Docs: `administration/projects.md`, `administration/email.md`.

## 5. Custom domains in company zones need a TXT record

A CNAME to the SaaS zone alone proves hostname ownership. This is a documented trade-off
(`api/src/provisioning/activate-domain.ts:59-71`). Anyone with project `settings` can add a
hostname (`api/src/routes/domains.ts:74-100`), so any employee can claim a leftover or wildcard
company CNAME.

Proposal: **new operator setting** `domains.verifiedZones`, empty by default. A hostname equal to
or under a listed zone needs a TXT record at `_void-challenge.<hostname>` with a per-domain token,
checked before Void creates the custom hostname. A platform administrator can approve one without
the record. Other hostnames keep today's behavior. Off for new and existing installations;
existing domains are never re-checked.

Landed in [#1276](https://github.com/voidzero-dev/void/pull/1276).

Docs: `installation/domains.md`.

## 6. Sign-in and sessions

Today:

- Admission is checked only when an account is created (`api/src/auth/identities.ts:139-179`).
  Removing someone from an allowlist doesn't stop their existing account.
- Sessions last 30 days. `platform_auth_settings.session_seconds` accepts 300 to 2,592,000
  (`api/src/schema.ts:174-185`), but nothing writes it. Users can't revoke all their sessions.
- An administrator's `api` session exchanges for an operator session without signing in again
  (`api/src/operator/auth.ts:78-121`).
- Company admission refuses GitHub, unrestricted Google and, since
  [#1238](https://github.com/voidzero-dev/void/pull/1238), an OIDC login without a required group
  (`packages/platform/src/authentication.ts:494-499`). Sign-in refuses new accounts through a
  saved policy that still trusts one (`api/src/auth/identities.ts:152-161`).

Proposal:

- **Operator setting today**: use company admission through Cloudflare Access, Google restricted
  to the company domain, or an OIDC login with a required group (`administration/access.md`).
  Document it as the recommended setup.
- **Code fix**, being built in [#1272](https://github.com/voidzero-dev/void/pull/1272): re-check
  admission at every login in `restricted` and `company` modes. Accounts
  admitted by an invitation or signup grant stay admitted while the grant exists. A refused login
  revokes the account's sessions. The existing administrator recovery path stays.
- **New operator setting**: `void platform config auth session --lifetime <duration>` writes the
  existing column. New installations default to 7 days; existing ones keep their stored 30 days.
- **Code fix**: "Sign out everywhere" for users, and the same action per user for administrators.
- **Dropped**: requiring a recent login for operator sessions. Interactive
  `void platform auth login` already signs in fresh, and the dashboard never creates operator
  sessions. The rule would only block `void platform auth token --token-stdin`, the documented
  and only headless path for administrator automation, which the daily staging security smoke
  also uses. Deploy pipelines should hold project deploy tokens, not an administrator's session.
- **Done in #1238**: company admission requires an OIDC login to have a required group, with no
  issuer deny list, and the Access page names a saved group-less login. #1238 covers only new
  accounts. Existing accounts that sign in through
  such a login stay admitted until an administrator fixes the policy, and the Access page notice
  keeps showing meanwhile. Logins that have a group get the re-check above at every login.

Defaults: on upgrade, existing accounts through a saved group-less OIDC login keep signing in
while the notice shows. Logins with a group are re-checked from the first login after the upgrade.
Accounts admitted by an invitation or signup grant stay admitted while the grant exists.

Docs: `administration/access.md`.

## 7. Outbound network policy

The dispatch namespace has no outbound Worker; tenant Worker metadata sets none
(`api/src/deploy/upload-worker.ts:664-673`). Sandbox containers have internet access.

Proposal: **new operator setting** `network.outbound`, off by default for new and existing
installations. When on, Void deploys an outbound Worker and passes it on every `DISPATCH.get`
that runs tenant code (every path in item 3). It refuses hosts and CIDRs on an operator deny list,
which always includes the installation's own API and internal hostnames. The same setting turns
off Sandbox internet access. Every subrequest becomes an extra Worker invocation, so it stays
opt-in.

Landed in [#1275](https://github.com/voidzero-dev/void/pull/1275) for project Workers, set with
`void platform upgrade --outbound-deny`. The handler is a `fetch` export on the existing tail
Worker rather than a new Worker, and it is set on each platform Worker's `DISPATCH` binding rather
than per `DISPATCH.get`. Sandbox internet access is still to do.

Docs: new section in `administration/operations.md`.

## 8. Shared cookie domain

Apps on one application domain can set cookies their siblings receive, and with a nested domain,
cookies for the parent (`installation/domains.md:29`). The installer refuses
an API hostname under the app wildcard only when app access isn't public
(`packages/void/src/cli/platform-plan.ts:268-279`). The platform cookies `admin_token`
(`api/src/auth/login.ts:788`), `void_oauth_user` (`api/src/routes/oauth.ts:43`) and the dashboard's
`void_token` (`platform/packages/dashboard/pages/auth/callback.server.ts:34`) have no `__Host-`
prefix, so an app on a shared parent domain can plant one.

Proposal:

- **Code fix**: rename them with the `__Host-` prefix. For one maximum session lifetime, read both
  names, write only the new one, and delete the old one at login, so sessions survive the upgrade.
- **Code fix**: the installer warns, in every access mode, when the API or dashboard shares a
  registrable domain with the application domain.

Docs: `installation/domains.md`.

## 9. Smaller items

- **Code fix**: dispatch strips a client-sent `X-Void-Original-URL` and, since
  [#1194](https://github.com/voidzero-dev/void/pull/1194), client-sent `Void-Access-*` identity
  headers (`platform/packages/dispatch/src/index.ts:961-976`); the preview path strips `x-void-*`
  and `cf-access-*`. Phase 16 strips every other client `x-void-*` too, a prefix
  `Void-Access-*` does not match. `cf-access-*` stays with the token replay record. No exploit is
  known. Status: replaced by [record 0103](./0103-void-http-headers.md), which strips by trust
  level. Dispatch strips every `Void-*` header in both directions, and a Void Worker strips them
  itself when no stripping dispatch is in front. Credentials are stripped after their reader takes
  them. Framework Workers on native Cloudflare aren't covered, since Void has no entry on each of
  their requests. Protocol `X-Void-*` headers such as `X-VoidPages` pass by design.
- **Code fix**: deleting a project loses its history. Deployments are deleted
  (`api/src/db/resources.ts:176`), `project_access_events` cascade (`api/src/schema.ts:579-581`),
  and secret writes (`api/src/db/secrets.ts`) record no actor. Add `project_audit_events`, with no
  foreign key to `projects`, recording deletion, secret writes (names only), member and protection
  changes, each with its actor. Status: landed in
  [#1296](https://github.com/voidzero-dev/void/pull/1296) as one project audit log.
- **Operator setting today**: keep the email recipient policy at `verified`
  (`administration/email.md:41-47`). The proxy checks the `From:` address but not its display name
  (`platform/packages/proxy/src/email.ts:233-236`). Document that an app can show any name.

## Phases

One PR each, in this order, aiming for about 100 production lines. Every setting phase tests the
upgrade of an existing installation. No phase changes native Cloudflare deploys. Each phase that
has a PR names it.

| #   | Phase                                                                    | Kind                  |
| --- | ------------------------------------------------------------------------ | --------------------- |
| 1   | Employee installation guide (landed, #1282)                              | Docs                  |
| 2   | Limits on the queue relay, deploy probes and prewarm (landed, #1293)     | Code fix              |
| 3a  | `zeroTrust.publicApproval`, CLI flag and admin control (landed, #1279)   | New operator setting  |
| 3b  | `admin` covers gate bypass and urgent findings (landed, #1285)           | New operator setting  |
| 4   | Protect new projects by default (landed via #1285, which carried #1289)  | Code fix              |
| 5   | `standard` initial plan with the catalog migration (landed, #1273)       | Code fix              |
| 6   | `maxProjects` (landed, #1280; dry-run fix in #1324)                      | New operator setting  |
| 7   | `resourcesPerProject`; remove storage limits (landed, #1288)             | New setting, code fix |
| 8   | Name quarantine (landed, #1271)                                          | Code fix              |
| 9   | Derived hostname labels and role names (landed, #1274)                   | Code fix              |
| 10  | `domains.verifiedZones` (landed, #1276)                                  | New operator setting  |
| 11  | Admission re-check at login, except group-less OIDC (being built, #1272) | Code fix              |
| 12  | Session lifetime and sign out everywhere (being built, #1277)            | New setting, code fix |
| 13  | ~~Recent login for operator sessions~~ (dropped; see item 6)             | Dropped               |
| 14  | Outbound Worker and deny list (landed, #1275; Sandbox open)              | New operator setting  |
| 15  | `__Host-` cookies and installer warning (being built, #1286)             | Code fix              |
| 16  | Audit log (landed, #1296); header stripping (record 0103)                | Code fix              |

## Already restricted

- Per-project resources are resolved from `resources` rows, never from manifest names.
- Durable Object namespaces are bound only after Void verifies them.
- Tenant Workers run in an untrusted dispatch namespace.
- Platform secrets are never bound to tenant Workers.
- Logs are scoped to the project.
- ISR and asset storage keys include the project ID.
- Admin and dashboard writes check `Origin`.
- CI tokens are scoped to one project.

## Decisions

Accepted as recommended:

1. Existing installations keep `publicApproval: project` on upgrade; `status --check` recommends
   `admin`.
2. `standard` is `pro` (`packages/platform/src/plans.ts:101-122`) plus 20 projects and 20
   resources per project. Per account per month: 100M requests, 500,000 AI neurons, 200 Sandbox
   hours, 20 Browser Run hours, 50,000 image transformations. Per request: 50 ms CPU by default,
   30 s maximum, 1,000 subrequests. Also 3,000 deploys a day, 25 retained deployments,
   10 concurrent Sandboxes, 3 concurrent builds of up to 15 minutes.
3. The unenforced storage limits are removed, not enforced.
4. Name quarantine lasts 30 days.
5. New installations default to 7-day sessions; existing ones keep their stored lifetime.
6. The admission re-check revokes the sessions of accounts no longer admitted. Existing accounts
   on a group-less OIDC login trusted by a saved company policy stay admitted until an
   administrator fixes the policy, with the Access page notice shown meanwhile.

Approved by @sebmck: skip phase 13 and keep the --token-stdin CI recipe.

Approved by @sebmck: exempt deploy-time migrations from per-request plan limits.
